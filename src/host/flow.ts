import * as vscode from 'vscode';
import { aliasNodes, applyNarration, type Narration } from '../shared/narration';
import { extractDocComment, offlineNarration } from '../shared/offline';
import type { FlowGraph } from '../shared/types';
import { buildCallGraph, fromLoc, prepareAt, type BuildOptions } from './callGraph';
import { findCandidates, keywordsFromQuery, symbolName, type Candidate } from './entryPoints';
import { LlmError, parseJsonObject, type Llm } from './llm';

/** An error whose message is meant for the user, not a bug. */
export class UserError extends Error {}

export type Report = (message: string) => void;

/** One run of a command: the chosen model (if any), progress reporting, and warnings to show. */
export interface Session {
  llm?: Llm;
  report: Report;
  token: vscode.CancellationToken;
  notes: string[];
}

function buildOptions(): BuildOptions {
  const c = vscode.workspace.getConfiguration('codeflow');
  return { maxDepth: c.get('maxDepth', 4), maxNodes: c.get('maxNodes', 60) };
}

/** Ask the model for JSON. Failures become a note and `undefined`, so the caller can fall back. */
async function askJson<T>(s: Session, prompt: string): Promise<T | undefined> {
  if (!s.llm) return undefined;
  try {
    const text = await s.llm.complete(prompt, s.token);
    const parsed = parseJsonObject<T>(text);
    if (!parsed && !s.token.isCancellationRequested) addNote(s, `${s.llm.label} did not return valid JSON.`);
    return parsed;
  } catch (err) {
    if (s.token.isCancellationRequested) return undefined;
    addNote(s, err instanceof LlmError ? err.message : `${s.llm.label} failed: ${String(err)}`);
    if (!(err instanceof LlmError)) console.error('[CodeFlow]', err);
    return undefined;
  }
}

function addNote(s: Session, note: string) {
  if (!s.notes.includes(note)) s.notes.push(note);
}

/** "How does authentication work?" → entry points → call graph → explained flow. */
export async function explainFeature(question: string, s: Session): Promise<FlowGraph> {
  const { llm, report } = s;

  report('Searching for relevant code…');
  let keywords = keywordsFromQuery(question);
  // Slow providers (CLI agents) skip this optional call; the built-in keyword list is good enough.
  if (llm?.fast) {
    const r = await askJson<{ keywords?: unknown }>(s, keywordPrompt(question));
    const fromModel = Array.isArray(r?.keywords) ? r.keywords.filter((k): k is string => typeof k === 'string') : [];
    keywords = [...new Set([...fromModel, ...keywords])].slice(0, 20);
  }
  const candidates = await findCandidates(keywords);
  if (!candidates.length) {
    throw new UserError(
      `No functions matching "${keywords.slice(0, 8).join(', ')}" were found. Use words that appear in your function names, or right-click a function → "Show Flow From Here".`,
    );
  }

  let chosen = fallbackEntryPoints(candidates);
  if (llm) {
    report(`Picking the entry point with ${llm.label}…`);
    const r = await askJson<{ entryPoints?: unknown }>(s, entryPointPrompt(question, candidates));
    const picked = Array.isArray(r?.entryPoints)
      ? r.entryPoints.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < candidates.length)
      : [];
    if (picked.length) chosen = [...new Set(picked)].slice(0, 3).map((i) => candidates[i]);
  }

  let roots = (await Promise.all(chosen.map((c) => prepareCandidate(c)))).flat();
  // If none of the picks resolve, fall through the rest of the ranked list.
  for (const c of candidates.slice(0, 15)) {
    if (roots.length) break;
    if (!chosen.includes(c)) roots = await prepareCandidate(c);
  }
  if (!roots.length) throw new UserError('Could not build a call hierarchy for the matching functions.');

  report('Following calls…');
  const graph = await buildCallGraph(roots, buildOptions(), s.token);
  return explain(graph, question, s);
}

/** Right-click → "Show Flow From Here". */
export async function flowFromPosition(uri: vscode.Uri, position: vscode.Position, s: Session): Promise<FlowGraph> {
  const roots = await prepareAt(uri, position);
  if (!roots.length) throw new UserError('Put the cursor on a function or method name, then try again.');

  s.report('Following calls…');
  const graph = await buildCallGraph(roots, buildOptions(), s.token);
  return explain(graph, `What happens when ${roots[0].name} runs?`, s);
}

/** Model narration when available; otherwise (or if it fails) the offline explanation. */
async function explain(graph: FlowGraph, question: string, s: Session): Promise<FlowGraph> {
  return (await explainGraph(graph, question, s, { offlineFallback: true }))!;
}

/**
 * Explain an existing call graph. With `offlineFallback: false`, returns undefined
 * when the model fails (the caller keeps what it already shows).
 */
export async function explainGraph(
  graph: FlowGraph,
  question: string,
  s: Session,
  opts: { offlineFallback: boolean },
): Promise<FlowGraph | undefined> {
  // Start from the bare graph: offline step numbers would block the model's own.
  const bare: FlowGraph = {
    ...graph,
    nodes: graph.nodes.map(({ step: _s, title: _t, explanation: _e, ...n }) => n),
    narrated: false,
    explainedBy: undefined,
  };
  let result: FlowGraph | undefined;
  if (s.llm) {
    s.report(`Explaining the flow with ${s.llm.label}…`);
    const narrated = await narrate(s, bare, question);
    if (narrated.narrated) result = { ...narrated, explainedBy: s.llm.label };
    else if (!s.token.isCancellationRequested && opts.offlineFallback) addNote(s, `${s.llm.label} could not explain this flow, so this is the offline view.`);
  }
  if (!result) {
    if (!opts.offlineFallback && s.llm) return undefined;
    const { docs, signatureOnly } = await collectOfflineHints(bare);
    result = offlineNarration(bare, docs, signatureOnly);
  }
  return { ...result, notes: s.notes.length ? [...s.notes] : undefined };
}

/** Doc comments above each function, and which nodes are declarations without a body. */
async function collectOfflineHints(graph: FlowGraph): Promise<{ docs: Map<string, string>; signatureOnly: Set<string> }> {
  const docs = new Map<string, string>();
  const signatureOnly = new Set<string>();
  const lines = new Map<string, string[]>();
  for (const n of graph.nodes) {
    if (n.external) continue;
    let ls = lines.get(n.body.uri);
    if (!ls) {
      try {
        ls = (await vscode.workspace.openTextDocument(vscode.Uri.parse(n.body.uri))).getText().split(/\r?\n/);
      } catch {
        ls = [];
      }
      lines.set(n.body.uri, ls);
    }
    const doc = extractDocComment(ls, n.body.startLine);
    if (doc) docs.set(n.id, doc);
    // `json(data: unknown): void;` in an interface: there's no code to step into.
    const decl = ls.slice(n.body.startLine, n.body.endLine + 1).join('\n');
    if (!decl.includes('{') && !decl.includes('=>') && decl.trim().endsWith(';')) signatureOnly.add(n.id);
  }
  return { docs, signatureOnly };
}

function fallbackEntryPoints(candidates: Candidate[]): Candidate[] {
  const best = candidates[0].score;
  return candidates.filter((c) => c.score === best).slice(0, 3);
}

/**
 * Workspace symbols point at the whole declaration (often starting at `export`),
 * but the call hierarchy needs a position on the name.
 */
async function prepareCandidate(c: Candidate): Promise<vscode.CallHierarchyItem[]> {
  const { uri, range } = c.symbol.location;
  const doc = await vscode.workspace.openTextDocument(uri);
  const idx = doc.getText(range).indexOf(symbolName(c.symbol));
  if (idx >= 0) {
    const items = await prepareAt(uri, doc.positionAt(doc.offsetAt(range.start) + idx));
    if (items.length) return items;
  }
  return prepareAt(uri, range.start);
}

// ---------------------------------------------------------------------------
// Narration: the model trims the graph and explains each step. Every id it
// returns is checked against the real graph, so a click always lands on real code.

async function narrate(s: Session, graph: FlowGraph, question: string): Promise<FlowGraph> {
  const { alias, aliasOf } = aliasNodes(graph);
  const prompt = await narrationPrompt(s.llm!, graph, question, aliasOf);
  const r = await askJson<Narration>(s, prompt);
  return applyNarration(graph, r, alias);
}

async function narrationPrompt(
  llm: Llm,
  graph: FlowGraph,
  question: string,
  aliasOf: Map<string, string>,
): Promise<string> {
  const internal = graph.nodes.filter((n) => !n.external);
  const perNode = Math.max(400, Math.floor(llm.contextChars / Math.max(1, internal.length)));
  const docs = new Map<string, vscode.TextDocument>();

  const sections: string[] = [];
  for (const n of graph.nodes) {
    const header = `### ${aliasOf.get(n.id)}: ${n.name}${n.detail ? ` (${n.detail})` : ''} [${n.kind}] ${n.file}:${n.loc.startLine + 1}`;
    if (n.external) {
      sections.push(`${header}\n(library code, not shown)`);
      continue;
    }
    const { uri, range } = fromLoc(n.body);
    let doc = docs.get(uri.toString());
    if (!doc) {
      doc = await vscode.workspace.openTextDocument(uri);
      docs.set(uri.toString(), doc);
    }
    let code = doc.getText(range);
    if (code.length > perNode) code = code.slice(0, perNode) + '\n…';
    sections.push(`${header}\n\`\`\`\n${code}\n\`\`\``);
  }

  const edges = graph.edges.map((e) => `${aliasOf.get(e.from)} -> ${aliasOf.get(e.to)}`).join(', ');
  const roots = graph.roots.map((id) => aliasOf.get(id)).join(', ');

  return `You are helping a developer understand how a feature works in their TypeScript/JavaScript codebase. They may not have written this code themselves.

Question: "${question}"

Static analysis found the call graph below, starting from ${roots}. Calls: ${edges || '(none)'}

${sections.join('\n\n')}

Reply with ONLY a JSON object, no prose:
{
  "title": "short name for this flow, e.g. 'Email and password login'",
  "summary": "2-3 plain-English sentences describing the flow end to end",
  "steps": [{ "node": "n1", "title": "short action phrase, max 6 words", "explanation": "1-2 sentences: what this step does and why it matters" }],
  "keep": ["n1", "n2"]
}

Rules:
- "steps" are in execution order and cover the parts needed to understand the flow.
- "keep" lists every node worth showing: all step nodes plus important supporting calls. Leave out logging, formatting, trivial getters and generic helpers.
- Use only node ids from the list above. Never invent functions.`;
}

function keywordPrompt(question: string): string {
  return `A developer asks about their TypeScript/JavaScript codebase: "${question}"

List 6 to 12 short identifier fragments likely to appear in the names of functions, methods or classes that implement this. Example for "how does authentication work": login, signIn, auth, authenticate, token, jwt, session, password, verify.

Reply with ONLY a JSON object: {"keywords": ["..."]}`;
}

function entryPointPrompt(question: string, candidates: Candidate[]): string {
  const list = candidates
    .map((c, i) => {
      const s = c.symbol;
      const file = vscode.workspace.asRelativePath(s.location.uri, false);
      return `${i}. ${s.containerName ? `${s.containerName}.` : ''}${symbolName(s)} [${vscode.SymbolKind[s.kind]}] ${file}:${s.location.range.start.line + 1}`;
    })
    .join('\n');

  return `A developer asks about their TypeScript/JavaScript codebase: "${question}"

These functions match. Pick the 1 to 3 where the flow STARTS: the highest-level entry point, such as a route handler, controller action, UI event handler or exported API function, rather than a helper it calls.

${list}

Reply with ONLY a JSON object: {"entryPoints": [index, ...]}`;
}
