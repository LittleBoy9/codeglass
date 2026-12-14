// NestJS-aware flows: request pipelines (guards → interceptors → pipes → handler),
// interface → implementation hops for DI by token/interface, and events/queues/messages
// linked to their handlers.
import * as vscode from 'vscode';
import { ask, askWithin } from './languageServer';
import type { FlowEdge, FlowGraph, FlowNode } from '../shared/types';
import { buildCallGraph, isExternal, prepareAt, toLoc, type BuildOptions, type ExtraLink, type LinkFinder } from './callGraph';
import type { CodebaseIndex, RouteRef } from './codebaseIndex';
import { findEmits, handlerMatches } from './nest';
import { isBodyless, langOf } from './langs';
import { sourceCache } from './source';

const MAX_IMPLEMENTATIONS = 3;
/**
 * "Find implementations" searches the whole program: fast on an app, many seconds per
 * request on a repo the size of VS Code. Bound how many a flow makes, and how long each may take.
 */
const MAX_IMPLEMENTATION_LOOKUPS = 8;
const IMPLEMENTATION_TIMEOUT_MS = 8_000;
const MAX_HANDLERS_PER_EMIT = 4;

/** Links the call hierarchy can't see. Works without an index (implementations only). */
export function linkFinder(index?: CodebaseIndex): LinkFinder {
  const read = sourceCache();
  let lookups = 0;
  return async (item, token) => {
    if (isExternal(item.uri)) return [];
    const text = (await read(item.uri)).get(item.range);
    const links: ExtraLink[] = [];

    // A declaration without a body (interface or abstract method): follow to the implementations.
    // This is how DI by interface/token (`@Inject(USER_REPO) repo: UserRepository`) gets resolved.
    if (isBodyless(text, item.uri.fsPath)) {
      if (++lookups > MAX_IMPLEMENTATION_LOOKUPS) return links;
      const raw =
        (await askWithin<(vscode.Location | vscode.LocationLink)[]>(IMPLEMENTATION_TIMEOUT_MS, 'vscode.executeImplementationProvider', item.uri, item.selectionRange.start)) ?? [];
      const locs = raw
        .map((l) => ('targetUri' in l ? { uri: l.targetUri, range: l.targetSelectionRange ?? l.targetRange } : l))
        .filter((l) => !isExternal(l.uri) && !(l.uri.toString() === item.uri.toString() && l.range.start.line === item.selectionRange.start.line))
        .slice(0, MAX_IMPLEMENTATIONS);
      for (const l of locs) {
        if (token.isCancellationRequested) break;
        const [impl] = await prepareAt(l.uri, l.range.start, IMPLEMENTATION_TIMEOUT_MS);
        if (impl) links.push({ to: impl, kind: 'implementation', label: 'implemented by', badge: 'Implementation' });
      }
      return links;
    }

    // Events emitted, jobs queued, messages sent → their @OnEvent / @Process / @MessagePattern handlers (NestJS, so JS/TS only).
    if (!index || langOf(item.uri.fsPath) !== 'js') return links;
    const emits = findEmits(text);
    if (!emits.length) return links;
    const handlers = await index.handlers();
    for (const e of emits) {
      const matches = handlers.filter((h) => handlerMatches(h.handler, e)).slice(0, MAX_HANDLERS_PER_EMIT);
      for (const h of matches) {
        if (token.isCancellationRequested) break;
        const [target] = await prepareAt(vscode.Uri.file(h.file), new vscode.Position(h.handler.line, h.handler.char), IMPLEMENTATION_TIMEOUT_MS);
        if (!target) continue;
        const line = item.range.start.line + e.line;
        const label = e.kind === 'queue' ? `job ${e.key || e.receiver}` : e.kind === 'message' ? `message ${e.key}` : `event ${e.key}`;
        const badge = h.handler.kind === 'queue' ? 'Queue worker' : h.handler.kind === 'message' ? 'Message handler' : 'Event listener';
        links.push({ to: target, kind: h.handler.kind, label, badge, site: toLoc(item.uri, new vscode.Range(line, 0, line, 0)) });
      }
    }
    return links;
  };
}

/** If this position is a Nest route handler, its route. */
export async function routeAt(index: CodebaseIndex | undefined, uri: vscode.Uri, line: number): Promise<RouteRef | undefined> {
  if (!index || uri.scheme !== 'file') return undefined;
  const routes = await index.routes();
  return routes.find((r) => r.file === uri.fsPath && r.route.line === line);
}

interface Step {
  item?: vscode.CallHierarchyItem;
  /** For library pieces we can't open (e.g. ValidationPipe): a stand-in node. */
  pseudo?: FlowNode;
  badge: string;
}

/**
 * A route's request pipeline, then everything the handler calls:
 * guards (and the Passport strategy behind AuthGuard) → interceptors → pipes → handler.
 */
export async function routeFlow(ref: RouteRef, index: CodebaseIndex, opts: BuildOptions, token: vscode.CancellationToken): Promise<FlowGraph> {
  const { route } = ref;
  const uri = vscode.Uri.file(ref.file);
  const [handler] = await prepareAt(uri, new vscode.Position(route.line, route.char));
  if (!handler) throw new Error(`The language server could not find ${route.className}.${route.method}.`);

  const steps: Step[] = [];
  const handlerLoc = toLoc(uri, handler.selectionRange);
  const pseudo = (name: string, badge: string): Step => ({
    badge,
    pseudo: { id: `lib:${name}`, name, kind: 'library', file: '(library)', loc: handlerLoc, body: handlerLoc, external: true, badge },
  });

  for (const guard of route.guards) {
    const direct = /^AuthGuard\(\s*['"`]([^'"`]+)['"`]\s*\)$/.exec(guard)?.[1];
    const strategyName = direct ?? (await index.guardStrategy(guard));
    if (!direct) {
      // A guard class with its own canActivate (also when it extends AuthGuard and adds logic).
      const own = await classMethod(index, guard, 'canActivate');
      if (own) steps.push({ item: own, badge: 'Guard' });
      else if (!strategyName) steps.push(pseudo(guard, 'Guard (library)'));
    }
    if (strategyName) {
      const strat = await index.strategy(strategyName);
      const validate = strat ? await classMethod(index, strat.className, 'validate', strat.file) : undefined;
      steps.push(validate ? { item: validate, badge: `Passport "${strategyName}" strategy` } : pseudo(`AuthGuard('${strategyName}')`, 'Guard (library)'));
    }
  }
  for (const name of route.interceptors) {
    const m = await classMethod(index, name, 'intercept');
    steps.push(m ? { item: m, badge: 'Interceptor' } : pseudo(name, 'Interceptor (library)'));
  }
  for (const name of route.pipes) {
    const m = await classMethod(index, name, 'transform');
    steps.push(m ? { item: m, badge: 'Pipe' } : pseudo(name, 'Pipe (library)'));
  }

  const items = [...steps.map((s) => s.item).filter((i): i is vscode.CallHierarchyItem => !!i), handler];
  const graph = await buildCallGraph(items, opts, token);

  // Stand-ins for library pieces, badges, and the pipeline chain step → step → handler.
  const id = (item: vscode.CallHierarchyItem) => `${item.uri.toString()}#${item.selectionRange.start.line}:${item.selectionRange.start.character}`;
  const chain: string[] = [];
  for (const s of steps) {
    const nodeId = s.item ? id(s.item) : s.pseudo!.id;
    if (s.pseudo && !graph.nodes.some((n) => n.id === nodeId)) graph.nodes.unshift(s.pseudo);
    const node = graph.nodes.find((n) => n.id === nodeId);
    if (node) node.badge = s.badge;
    if (!chain.includes(nodeId)) chain.push(nodeId);
  }
  const handlerId = id(handler);
  const handlerNode = graph.nodes.find((n) => n.id === handlerId);
  if (handlerNode) handlerNode.badge = `${route.verb} ${ref.fullPath}`;
  chain.push(handlerId);

  const pipelineEdges: FlowEdge[] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    pipelineEdges.push({ from: chain[i], to: chain[i + 1], callSites: [], kind: 'pipeline', label: 'then' });
  }
  return {
    ...graph,
    // Pipeline edges last: each step's own work (a guard's strategy, say) is numbered before the next step starts.
    edges: [...graph.edges.filter((e) => !pipelineEdges.some((p) => p.from === e.from && p.to === e.to)), ...pipelineEdges],
    roots: [chain[0]],
    title: `${route.verb} ${ref.fullPath}`,
  };
}

/** Find `Class.method` in the workspace and prepare it for the call hierarchy. */
async function classMethod(index: CodebaseIndex, className: string, method: string, fileHint?: string): Promise<vscode.CallHierarchyItem | undefined> {
  const file = fileHint ?? (await index.fileExporting(className));
  if (!file) return undefined;
  const uri = vscode.Uri.file(file);
  const symbols = (await ask<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri)) ?? [];
  const cls = symbols.find((s) => s.kind === vscode.SymbolKind.Class && s.name === className);
  const m = cls?.children.find((c) => c.name === method || c.name.startsWith(`${method}(`));
  if (!m) return undefined;
  const [item] = await prepareAt(uri, m.selectionRange.start);
  return item;
}
