import * as vscode from 'vscode';
import { aliasNodes, applyNarration, type Narration } from '../shared/narration';
import { extractDocComment, offlineNarration } from '../shared/offline';
import type { FlowGraph } from '../shared/types';
import { buildCallGraph, definitionOf, fromLoc, prepareAt, type BuildOptions } from './callGraph';
import type { CodebaseIndex, RouteRef } from './codebaseIndex';
import { allTerms, routeQuality, scoreTerms, searchTerms, verbBonus, type SearchTerms } from '../shared/keywords';
import { findCandidates, symbolName, type Candidate } from './entryPoints';
import { LlmError, parseJsonObject, type Llm } from './llm';
import { linkFinder, routeAt, routeFlow } from './nestFlow';
import { BUSY_SERVER_MESSAGE, languageServerTimeouts } from './languageServer';
import { readSource, sourceCache } from './source';

/** How long to keep trying entry points before telling the user the language server is busy. */
const ENTRY_POINT_BUDGET_MS = 40_000;

/** An error whose message is meant for the user, not a bug. */
export class UserError extends Error {}

export type Report = (message: string) => void;

/** One run of a command: the chosen model (if any), progress reporting, and warnings to show. */
export interface Session {
  llm?: Llm;
  report: Report;
  token: vscode.CancellationToken;
  notes: string[];
  /** Codebase index, for NestJS routes/events. Optional: flows work without it. */
  index?: CodebaseIndex;
}

export function buildOptions(s: Pick<Session, 'index'>): BuildOptions {
  const c = vscode.workspace.getConfiguration('codeglass');
  return { maxDepth: c.get('maxDepth', 5), maxNodes: c.get('maxNodes', 60), links: linkFinder(s.index) };
}

/** Flow from a function; for a NestJS route handler, the whole request pipeline first. */
export async function flowAt(uri: vscode.Uri, position: vscode.Position, s: Session): Promise<FlowGraph | undefined> {
  const roots = await prepareAt(uri, position);
  if (!roots.length) return undefined;
  const route = await routeAt(s.index, uri, roots[0].selectionRange.start.line).catch(() => undefined);
  if (route && s.index) {
    s.report(`Following ${route.route.verb} ${route.fullPath}…`);
    return routeFlow(route, s.index, buildOptions(s), s.token);
  }
  s.report('Following calls…');
  return buildCallGraph(roots, buildOptions(s), s.token);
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
    if (!(err instanceof LlmError)) console.error('[CodeGlass]', err);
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
  let terms = searchTerms(question);
  // Slow providers (CLI agents) skip this optional call; the built-in synonyms are good enough.
  if (llm?.fast) {
    const r = await askJson<{ keywords?: unknown }>(s, keywordPrompt(question));
    const fromModel = Array.isArray(r?.keywords) ? r.keywords.filter((k): k is string => typeof k === 'string').slice(0, 12) : [];
    terms = searchTerms(question, fromModel);
  }
  const candidates = mergeRouteCandidates(await findCandidates(terms), await routeCandidates(s, terms));
  if (!candidates.length) {
    throw new UserError(
      `No functions matching "${allTerms(terms).slice(0, 8).join(', ')}" were found. Use words that appear in your function names, or right-click a function → "Show Flow From Here".`,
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

  // A NestJS route was picked: show its whole request pipeline.
  const route = chosen.find((c) => c.route)?.route;
  if (route && s.index) {
    report(`Following ${route.route.verb} ${route.fullPath}…`);
    return explain(await routeFlow(route, s.index, buildOptions(s), s.token), question, s);
  }

  const started = Date.now();
  let roots = (await Promise.all(chosen.map((c) => prepareCandidate(c)))).flat();
  // If none of the picks resolve, fall through the rest of the ranked list, a few at a time.
  // On a repo with many tsconfig projects, the first request into each one can take ~20 s
  // while tsserver loads it, so give up after a while rather than trying all of them.
  const rest = candidates.slice(0, 15).filter((c) => !chosen.includes(c));
  for (let i = 0; !roots.length && i < rest.length && Date.now() - started < ENTRY_POINT_BUDGET_MS && !s.token.isCancellationRequested; i += 3) {
    roots = (await Promise.all(rest.slice(i, i + 3).map((c) => prepareCandidate(c)))).flat().slice(0, 1);
  }
  if (!roots.length) {
    throw new UserError(
      Date.now() - started >= ENTRY_POINT_BUDGET_MS
        ? 'The TypeScript language server is still loading this part of the project. Try again in a moment, or right-click a function → "Show Flow From Here".'
        : 'Could not build a call hierarchy for the matching functions.',
    );
  }

  report('Following calls…');
  const graph = await buildCallGraph(roots, buildOptions(s), s.token);
  return explain(graph, question, s);
}

/** Ranked places where a feature may start (routes first), without asking a model. For agents. */
export async function rankEntryPoints(question: string, s: Session): Promise<Candidate[]> {
  const terms = searchTerms(question);
  return mergeRouteCandidates(await findCandidates(terms), await routeCandidates(s, terms));
}

/** The flow starting at one candidate (a route's whole request pipeline, or its call graph), offline. */
export async function flowFromCandidate(c: Candidate, s: Session): Promise<FlowGraph> {
  if (c.route && s.index) return explain(await routeFlow(c.route, s.index, buildOptions(s), s.token), c.route.fullPath, { ...s, llm: undefined });
  const roots = await prepareCandidate(c);
  if (!roots.length) throw new UserError(`Could not follow calls from ${symbolName(c.symbol)}.`);
  const graph = await buildCallGraph(roots, buildOptions(s), s.token);
  return explain(graph, `What happens when ${graph.title} runs?`, { ...s, llm: undefined });
}

/** Right-click → "Show Flow From Here". */
export async function flowFromPosition(uri: vscode.Uri, position: vscode.Position, s: Session): Promise<FlowGraph> {
  const timeoutsBefore = languageServerTimeouts();
  const graph = await flowAt(uri, position, s);
  if (!graph) throw new UserError(languageServerTimeouts() > timeoutsBefore ? BUSY_SERVER_MESSAGE : 'Put the cursor on a function or method name, then try again.');
  return explain(graph, `What happens when ${graph.title} runs?`, s);
}

/** NestJS routes whose path or handler matches the question. Routes are where requests start. */
async function routeCandidates(s: Session, terms: SearchTerms): Promise<Candidate[]> {
  if (!s.index) return [];
  const routes = await s.index.routes().catch(() => [] as RouteRef[]);
  const out: Candidate[] = [];
  for (const r of routes) {
    const score = scoreTerms(terms, routeQuality(r.fullPath, r.route.className, r.route.method));
    if (!score) continue;
    const uri = vscode.Uri.file(r.file);
    const pos = new vscode.Position(r.route.line, r.route.char);
    const symbol = new vscode.SymbolInformation(r.route.method, vscode.SymbolKind.Method, r.route.className, new vscode.Location(uri, pos));
    out.push({ symbol, score: score + 2.5 + verbBonus(terms, r.route.verb), route: r });
  }
  return out;
}

function mergeRouteCandidates(symbols: Candidate[], routes: Candidate[]): Candidate[] {
  const routeKeys = new Set(routes.map((c) => `${c.route!.file}#${c.route!.route.line}`));
  const rest = symbols.filter((c) => !routeKeys.has(`${c.symbol.location.uri.fsPath}#${c.symbol.location.range.start.line}`));
  return [...routes, ...rest].sort((a, b) => b.score - a.score).slice(0, 50);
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
  const notes = [...new Set([...(graph.notes ?? []), ...s.notes])];
  return { ...result, notes: notes.length ? notes : undefined };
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
        ls = (await readSource(vscode.Uri.parse(n.body.uri))).lines;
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
  const doc = await readSource(uri);
  // The name where it's declared (followed by "(" / "<" / ":" / "="), not a mention in a doc comment above.
  const text = doc.get(range);
  const name = symbolName(c.symbol).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const decl = new RegExp(`\\b${name}\\s*[(<:=]`).exec(text);
  const idx = decl ? decl.index : text.indexOf(symbolName(c.symbol));
  let items = idx >= 0 ? await prepareAt(uri, doc.positionAt(doc.offsetAt(range.start) + idx)) : [];
  if (!items.length) items = await prepareAt(uri, range.start);
  // C/C++: a declaration in a header; start from the definition in the .c/.cpp file instead.
  if (items[0] && /\.(h|hh|hpp|hxx)$/.test(items[0].uri.path)) {
    const def = await definitionOf(items[0].uri, items[0].selectionRange.start);
    if (def && def.uri.toString() !== items[0].uri.toString()) {
      const atDef = await prepareAt(def.uri, def.range.start);
      if (atDef.length) items = atDef;
    }
  }
  return items;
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
  const read = sourceCache();

  const sections: string[] = [];
  for (const n of graph.nodes) {
    const header = `### ${aliasOf.get(n.id)}: ${n.name}${n.detail ? ` (${n.detail})` : ''} [${n.kind}]${n.badge ? ` {${n.badge}}` : ''} ${n.file}:${n.loc.startLine + 1}`;
    if (n.external) {
      sections.push(`${header}\n(library code, not shown)`);
      continue;
    }
    const { uri, range } = fromLoc(n.body);
    let code = (await read(uri)).get(range);
    if (code.length > perNode) code = code.slice(0, perNode) + '\n…';
    sections.push(`${header}\n\`\`\`\n${code}\n\`\`\``);
  }

  // Non-call links are spelled out, so the model knows a guard runs before the handler or an event reaches a listener.
  const edges = graph.edges
    .map((e) => (e.kind && e.kind !== 'call' ? `${aliasOf.get(e.from)} -[${e.label ?? e.kind}]-> ${aliasOf.get(e.to)}` : `${aliasOf.get(e.from)} -> ${aliasOf.get(e.to)}`))
    .join(', ');
  const roots = graph.roots.map((id) => aliasOf.get(id)).join(', ');

  return `You are helping a developer understand how a feature works in their TypeScript/JavaScript codebase. They may not have written this code themselves.

Question: "${question}"

Static analysis found the call graph below, starting from ${roots}. Links: ${edges || '(none)'}
(Plain arrows are direct calls. Labelled arrows: "then" = request pipeline order in NestJS (guards, interceptors, pipes run before the handler), "implemented by" = interface method resolved to its implementation, "event …" / "job …" / "message …" = handled asynchronously by a listener, queue worker or microservice handler. Nodes in {braces} have that role.)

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
      const route = c.route ? `${c.route.route.verb} ${c.route.fullPath} → ` : '';
      return `${i}. ${route}${s.containerName ? `${s.containerName}.` : ''}${symbolName(s)} [${c.route ? 'HTTP route' : vscode.SymbolKind[s.kind]}] ${file}:${s.location.range.start.line + 1}`;
    })
    .join('\n');

  return `A developer asks about their TypeScript/JavaScript codebase: "${question}"

These functions match. Pick the 1 to 3 where the flow STARTS: the highest-level entry point, such as a route handler, controller action, UI event handler or exported API function, rather than a helper it calls.

${list}

Reply with ONLY a JSON object: {"entryPoints": [index, ...]}`;
}
