import * as vscode from 'vscode';
import { aliasNodes, applyNarration, type Narration } from '../shared/narration';
import type { FlowGraph } from '../shared/types';
import { buildCallGraph, fromLoc, prepareAt, type BuildOptions } from './callGraph';
import { findCandidates, keywordsFromQuery, symbolName, type Candidate } from './entryPoints';
import { Llm } from './llm';

/** An error whose message is meant for the user, not a bug. */
export class UserError extends Error {}

export type Report = (message: string) => void;

function buildOptions(): BuildOptions {
  const c = vscode.workspace.getConfiguration('codeflow');
  return { maxDepth: c.get('maxDepth', 4), maxNodes: c.get('maxNodes', 60) };
}

/** "How does authentication work?" → entry points → call graph → narrated flow. */
export async function explainFeature(
  question: string,
  report: Report,
  token: vscode.CancellationToken,
): Promise<FlowGraph> {
  const llm = await Llm.pick();

  report('Searching for relevant code…');
  let keywords = keywordsFromQuery(question);
  if (llm) {
    const r = await llm.askJson<{ keywords?: unknown }>(keywordPrompt(question), token);
    const fromModel = Array.isArray(r?.keywords) ? r.keywords.filter((k): k is string => typeof k === 'string') : [];
    keywords = [...new Set([...fromModel, ...keywords])].slice(0, 15);
  }
  const candidates = await findCandidates(keywords);
  if (!candidates.length) {
    throw new UserError(
      `No functions matching "${keywords.join(', ')}" were found. Open a TS/JS file so the language server loads the project, or try "Show Flow From Here" on a function.`,
    );
  }

  report('Picking the entry point…');
  let chosen = fallbackEntryPoints(candidates);
  if (llm) {
    const r = await llm.askJson<{ entryPoints?: unknown }>(entryPointPrompt(question, candidates), token);
    const picked = Array.isArray(r?.entryPoints)
      ? r.entryPoints.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < candidates.length)
      : [];
    if (picked.length) chosen = [...new Set(picked)].slice(0, 3).map((i) => candidates[i]);
  }

  const roots = (await Promise.all(chosen.map((c) => prepareCandidate(c)))).flat();
  if (!roots.length) throw new UserError('Could not build a call hierarchy for the matching functions.');

  report('Following calls…');
  const graph = await buildCallGraph(roots, buildOptions(), token);
  if (!llm) return graph;

  report(`Explaining the flow with ${llm.name}…`);
  return narrate(llm, graph, question, token);
}

/** Right-click → "Show Flow From Here". */
export async function flowFromPosition(
  uri: vscode.Uri,
  position: vscode.Position,
  report: Report,
  token: vscode.CancellationToken,
): Promise<FlowGraph> {
  const roots = await prepareAt(uri, position);
  if (!roots.length) throw new UserError('Put the cursor on a function or method name, then try again.');

  report('Following calls…');
  const graph = await buildCallGraph(roots, buildOptions(), token);

  const llm = await Llm.pick();
  if (!llm) return graph;
  report(`Explaining the flow with ${llm.name}…`);
  return narrate(llm, graph, `What happens when ${roots[0].name} runs?`, token);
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

async function narrate(llm: Llm, graph: FlowGraph, question: string, token: vscode.CancellationToken): Promise<FlowGraph> {
  const { alias, aliasOf } = aliasNodes(graph);
  const prompt = await narrationPrompt(llm, graph, question, aliasOf);
  const r = await llm.askJson<Narration>(prompt, token);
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
