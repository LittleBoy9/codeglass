import * as vscode from 'vscode';
import { ask, askWithin } from './languageServer';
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

/** Standard-library and runtime typings: calls into these are noise (map, push, console.log…). */
function isNoise(uri: vscode.Uri): boolean {
  const p = uri.path;
  return (
    /\/typescript\/lib\/lib\.[^/]*\.d\.ts$/.test(p) ||
    p.includes('/node_modules/@types/node/') ||
    p.includes('/node_modules/@types/react/') ||
    p.includes('/node_modules/@types/react-dom/')
  );
}

function isExternal(uri: vscode.Uri): boolean {
  return (
    uri.scheme !== 'file' ||
    uri.path.includes('/node_modules/') ||
    !vscode.workspace.getWorkspaceFolder(uri)
  );
}

function toNode(item: vscode.CallHierarchyItem): FlowNode {
  return {
    id: itemId(item),
    name: item.name,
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
  return items ?? [];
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
        batch.map(async (item) => (await ask<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item)) ?? []),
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
