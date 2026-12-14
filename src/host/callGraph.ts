import * as vscode from 'vscode';
import { ask, askWithin } from './languageServer';
import { cleanSymbolName, LIBRARY_PATH, RUNTIME_NOISE } from './langs';
import { sourceCache } from './source';
import { pruneRoots } from '../shared/graph';
import type { FlowEdge, FlowGraph, FlowNode, Loc } from '../shared/types';

export interface BuildOptions {
  maxDepth: number;
  maxNodes: number;
  /** Extra links the call hierarchy can't see (interface implementations, events, queues). */
  links?: LinkFinder;
  /** Stop following calls after this long (ms) and show what was found. */
  budgetMs?: number;
}

/** On a huge repo the language server can be slow; a flow shows what it has after this long. */
export const DEFAULT_FLOW_BUDGET_MS = 45_000;

export interface ExtraLink {
  to: vscode.CallHierarchyItem;
  kind: NonNullable<FlowEdge['kind']>;
  label?: string;
  site?: Loc;
  /** Role tag for the target node, e.g. "Event handler". */
  badge?: string;
}

export type LinkFinder = (item: vscode.CallHierarchyItem, token: vscode.CancellationToken) => Promise<ExtraLink[]>;

/** Parallel language-server requests per level. Keeps tsserver responsive. */
const CONCURRENCY = 8;

const KIND_NAMES: Partial<Record<vscode.SymbolKind, string>> = {
  [vscode.SymbolKind.Function]: 'function',
  [vscode.SymbolKind.Method]: 'method',
  [vscode.SymbolKind.Constructor]: 'constructor',
  [vscode.SymbolKind.Class]: 'class',
  [vscode.SymbolKind.Variable]: 'variable',
  [vscode.SymbolKind.Constant]: 'constant',
  [vscode.SymbolKind.Property]: 'property',
  [vscode.SymbolKind.File]: 'module',
  [vscode.SymbolKind.Module]: 'module',
};

export function toLoc(uri: vscode.Uri, range: vscode.Range): Loc {
  return {
    uri: uri.toString(),
    startLine: range.start.line,
    startChar: range.start.character,
    endLine: range.end.line,
    endChar: range.end.character,
  };
}

export function fromLoc(loc: Loc): { uri: vscode.Uri; range: vscode.Range } {
  return {
    uri: vscode.Uri.parse(loc.uri),
    range: new vscode.Range(loc.startLine, loc.startChar, loc.endLine, loc.endChar),
  };
}

const itemId = (item: vscode.CallHierarchyItem) =>
  `${item.uri.toString()}#${item.selectionRange.start.line}:${item.selectionRange.start.character}`;

/** Standard-library and runtime typings: calls into these are noise (map, push, console.log, print…). */
function isNoise(uri: vscode.Uri): boolean {
  return RUNTIME_NOISE.test(uri.path);
}

/** Library code: outside the workspace, not a file (jdt://, decompiled metadata…), or a dependency folder. */
export function isExternal(uri: vscode.Uri): boolean {
  return uri.scheme !== 'file' || LIBRARY_PATH.test(uri.path) || !vscode.workspace.getWorkspaceFolder(uri);
}

function toNode(item: vscode.CallHierarchyItem): FlowNode {
  return {
    id: itemId(item),
    name: cleanSymbolName(item.name),
    detail: item.detail || undefined,
    kind: KIND_NAMES[item.kind] ?? 'symbol',
    file: vscode.workspace.asRelativePath(item.uri, false),
    loc: toLoc(item.uri, item.selectionRange),
    body: toLoc(item.uri, item.range),
    external: isExternal(item.uri) || undefined,
  };
}

/** Call hierarchy item at a position. `timeoutMs` for optional extras that shouldn't hold up a flow. */
export async function prepareAt(uri: vscode.Uri, position: vscode.Position, timeoutMs?: number): Promise<vscode.CallHierarchyItem[]> {
  const items = timeoutMs
    ? await askWithin<vscode.CallHierarchyItem[]>(timeoutMs, 'vscode.prepareCallHierarchy', uri, position)
    : await ask<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', uri, position);
  if (items?.length) return items;
  // No call hierarchy from this language's extension (PHP with Intelephense, for one):
  // build the item from the file's outline instead.
  const own = await functionAt(uri, position, timeoutMs);
  return own ? [own] : [];
}

const FUNCTION_KINDS = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);

/** The innermost function or method in the outline that contains a position, as a call hierarchy item. */
async function functionAt(uri: vscode.Uri, position: vscode.Position, timeoutMs = 15_000): Promise<vscode.CallHierarchyItem | undefined> {
  if (uri.scheme !== 'file') return undefined;
  const outline = (await askWithin<vscode.DocumentSymbol[]>(timeoutMs, 'vscode.executeDocumentSymbolProvider', uri)) ?? [];
  let best: vscode.DocumentSymbol | undefined;
  const walk = (list: vscode.DocumentSymbol[]) => {
    for (const d of list) {
      if (!d.range.contains(position)) continue;
      if (FUNCTION_KINDS.has(d.kind)) best = d;
      walk(d.children);
    }
  };
  walk(outline);
  return best && new vscode.CallHierarchyItem(best.kind, best.name, best.detail, uri, best.range, best.selectionRange);
}

/** Where a symbol at a position is defined (first result). */
export async function definitionOf(uri: vscode.Uri, position: vscode.Position, timeoutMs = 8_000): Promise<vscode.Location | undefined> {
  const raw = (await askWithin<(vscode.Location | vscode.LocationLink)[]>(timeoutMs, 'vscode.executeDefinitionProvider', uri, position)) ?? [];
  const first = raw[0];
  if (!first) return undefined;
  return 'targetUri' in first ? new vscode.Location(first.targetUri, first.targetSelectionRange ?? first.targetRange) : first;
}

/**
 * Outgoing calls of a function. Uses the language server's call hierarchy; when that gives
 * nothing (C# and PHP extensions don't provide outgoing calls), finds the call sites in the
 * body ("name(") and follows each with Go to Definition.
 */
export async function outgoingCalls(item: vscode.CallHierarchyItem): Promise<vscode.CallHierarchyOutgoingCall[]> {
  const calls = await ask<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item);
  if (calls?.length) return calls;
  return callsByDefinition(item);
}

const NOT_CALLS = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'return', 'function', 'fn', 'func', 'def', 'sizeof', 'typeof', 'nameof', 'await', 'using', 'lock', 'fixed', 'match', 'elseif', 'isset', 'empty', 'unset', 'array', 'list', 'echo', 'print', 'when', 'with', 'yield', 'throw', 'new', 'super', 'this', 'base', 'self', 'parent', 'static']);
const MAX_DEFINITION_CALLS = 30;
const readCached = sourceCache();

async function callsByDefinition(item: vscode.CallHierarchyItem): Promise<vscode.CallHierarchyOutgoingCall[]> {
  if (item.uri.scheme !== 'file') return [];
  let src;
  try {
    src = await readCached(item.uri);
  } catch {
    return [];
  }
  // Some servers (C#) give an item whose range is just the name: take the body from the outline.
  let range = item.range;
  if (range.isSingleLine || range.isEqual(item.selectionRange)) {
    const own = await functionAt(item.uri, item.selectionRange.start);
    if (own && own.range.contains(item.selectionRange)) range = own.range;
  }
  const start = src.offsetAt(range.start);
  // Skip the signature: calls start after the selection range (the function's own name).
  const bodyStart = Math.max(src.offsetAt(item.selectionRange.end), start);
  const body = src.text.slice(bodyStart, src.offsetAt(range.end));
  const sites: { name: string; offset: number }[] = [];
  const seen = new Set<string>();
  for (const m of body.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*\(/g)) {
    const name = m[1];
    if (NOT_CALLS.has(name) || seen.has(name)) continue;
    seen.add(name);
    sites.push({ name, offset: bodyStart + m.index! });
    if (sites.length >= MAX_DEFINITION_CALLS) break;
  }
  const out: vscode.CallHierarchyOutgoingCall[] = [];
  let next = 0;
  const worker = async () => {
    while (next < sites.length) {
      const site = sites[next++];
      const pos = src.positionAt(site.offset);
      const def = await definitionOf(item.uri, pos);
      if (!def || (def.uri.toString() === item.uri.toString() && range.contains(def.range.start))) continue;
      const [to] = await prepareAt(def.uri, def.range.start, 8_000);
      if (to) out.push(new vscode.CallHierarchyOutgoingCall(to, [new vscode.Range(pos, pos.translate(0, site.name.length))]));
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, sites.length) }, worker));
  return out;
}

/**
 * Breadth-first walk of outgoing calls from the roots, using the language server
 * VS Code already runs (tsserver for TS/JS). Nothing is indexed ahead of time.
 */
export async function buildCallGraph(
  roots: vscode.CallHierarchyItem[],
  opts: BuildOptions,
  token: vscode.CancellationToken,
): Promise<FlowGraph> {
  const nodes = new Map<string, FlowNode>();
  const edges = new Map<string, FlowEdge>();
  let truncated = false;

  let frontier: vscode.CallHierarchyItem[] = [];
  for (const r of roots) {
    const n = toNode(r);
    if (!nodes.has(n.id)) {
      nodes.set(n.id, n);
      frontier.push(r);
    }
  }

  const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_FLOW_BUDGET_MS);
  let outOfTime = false;
  for (let depth = 0; depth < opts.maxDepth && frontier.length && !token.isCancellationRequested && !outOfTime; depth++) {
    const next: vscode.CallHierarchyItem[] = [];

    for (let i = 0; i < frontier.length; i += CONCURRENCY) {
      if (Date.now() > deadline) {
        outOfTime = true;
        next.push(...frontier.slice(i));
        break;
      }
      const batch = frontier.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        batch.map((item) => outgoingCalls(item)),
      );
      if (token.isCancellationRequested) break;

      const extras = opts.links
        ? await Promise.all(batch.map((item) => opts.links!(item, token).catch(() => [] as ExtraLink[])))
        : batch.map(() => [] as ExtraLink[]);
      if (token.isCancellationRequested) break;

      const addTarget = (from: vscode.CallHierarchyItem, to: vscode.CallHierarchyItem, edge: Omit<FlowEdge, 'from' | 'to'>, badge?: string) => {
        const fromId = itemId(from);
        const toId = itemId(to);
        if (toId === fromId) return;
        if (!nodes.has(toId)) {
          if (nodes.size >= opts.maxNodes) {
            truncated = true;
            return;
          }
          const n = toNode(to);
          if (badge) n.badge = badge;
          nodes.set(toId, n);
          if (!n.external) next.push(to);
        }
        const key = `${fromId}->${toId}`;
        if (!edges.has(key)) edges.set(key, { from: fromId, to: toId, ...edge });
      };

      batch.forEach((item, b) => {
        // Order children by where they are called, so the graph reads like the code.
        const calls = results[b]
          .filter((c) => !isNoise(c.to.uri))
          .sort((a, z) => (a.fromRanges[0]?.start.line ?? 0) - (z.fromRanges[0]?.start.line ?? 0));
        for (const call of calls) addTarget(item, call.to, { callSites: call.fromRanges.map((r) => toLoc(item.uri, r)) });
        for (const link of extras[b]) {
          addTarget(item, link.to, { callSites: link.site ? [link.site] : [], kind: link.kind, label: link.label }, link.badge);
        }
      });
    }

    frontier = next;
  }
  if (frontier.length) truncated = true; // depth limit reached with calls left to follow

  const edgeList = [...edges.values()];
  const rootIds = pruneRoots(roots.map(itemId), edgeList);
  return {
    title: rootIds.map((id) => nodes.get(id)!.name).join(', '),
    nodes: [...nodes.values()],
    edges: edgeList,
    roots: rootIds,
    truncated,
    narrated: false,
    notes: outOfTime
      ? [`Stopped following calls after ${Math.round((opts.budgetMs ?? DEFAULT_FLOW_BUDGET_MS) / 1000)} seconds because the TypeScript language server is slow on this project. Start from a deeper function to see more.`]
      : undefined,
  };
}
