// The codebase map: workspace → folders → files → functions → flows.
// Each level is built only when the user opens it, structure first (instant, no AI),
// then the chosen AI fills in one-line descriptions in the background.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ask, BUSY_SERVER_MESSAGE, languageServerTimeouts } from './languageServer';
import { aliasNodes } from '../shared/narration';
import { extractDocComment } from '../shared/offline';
import type { FlowEdge, FlowGraph, FlowNode } from '../shared/types';
import { isExternal, outgoingCalls, prepareAt, toLoc } from './callGraph';
import { cleanSymbolName } from './langs';
import type { CodebaseIndex } from './codebaseIndex';
import { LlmError, parseJsonObject, type Llm } from './llm';
import { buildLevel, fileUri } from './overview';
import { explainGraph, flowAt, type Session } from './flow';

const MAX_FILE_SYMBOLS = 80;
const MAX_FILE_NEIGHBOURS = 8;
const CONCURRENCY = 8;

// ---------------------------------------------------------------------------
// Navigation

const roots = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);

export type Target = string; // "root" | "folder:<abs>" | "file:<abs>" | "fn:<uri>#<line>:<char>"

/** Builds views for targets, caches them, and fills in AI descriptions in the background. */
export class Navigator {
  /** AI text per target, kept across visits so going back doesn't re-ask the model. */
  private readonly described = new Map<Target, FlowGraph>();
  private readonly fileViews = new Map<string, { version: number; graph: FlowGraph }>();
  private enrich?: vscode.CancellationTokenSource;
  current?: Target;

  constructor(private readonly index: CodebaseIndex) {}

  /** Build the structural view for a target (no AI). Single-part folders are skipped through. */
  async view(target: Target, s: Session): Promise<FlowGraph> {
    this.enrich?.cancel();
    s = { ...s, index: this.index };
    let graph = await this.build(target, s);
    // "server" containing only "src/modules": go straight in, the breadcrumb still shows the path.
    for (let i = 0; i < 4; i++) {
      const only = graph.nodes.filter((n) => !n.external && n.kind !== 'routes');
      if (graph.view !== 'overview' || only.length !== 1 || !only[0].drill?.startsWith('folder:')) break;
      target = only[0].drill;
      graph = await this.build(target, s);
    }
    this.current = target;
    const cached = this.described.get(target);
    if (cached && sameNodes(cached, graph)) return cached;
    return graph;
  }

  /** Ask the model to describe the view, then call `onUpdate` if the user is still looking at it. */
  enrichInBackground(graph: FlowGraph, llm: Llm | undefined, onUpdate: (g: FlowGraph) => void): FlowGraph {
    const target = graph.viewId!;
    if (!llm || graph.narrated || graph.explainedBy === llm.label) return graph;
    this.enrich?.cancel();
    const cts = (this.enrich = new vscode.CancellationTokenSource());
    const pending = { ...graph, pending: `${llm.label} is describing this view…` };

    void (async () => {
      const s: Session = { llm, token: cts.token, notes: [...(graph.notes ?? [])], report: () => {} };
      let result: FlowGraph | undefined;
      try {
        result = graph.view === 'overview' ? await describeLevel(graph, s) : await explainGraph(graph, graph.title, s, { offlineFallback: false });
      } catch (err) {
        console.error('[CodeGlass]', err);
      }
      if (cts.token.isCancellationRequested || this.current !== target) return;
      const final: FlowGraph = result ? { ...result, viewId: target, crumbs: graph.crumbs, pending: undefined } : { ...graph, notes: s.notes, pending: undefined };
      if (result) this.described.set(target, final);
      onUpdate(final);
    })();
    return pending;
  }

  private async build(target: Target, s: Session): Promise<FlowGraph> {
    const files = await this.index.get();
    let graph: FlowGraph;
    if (target === 'root') {
      const r = roots();
      if (!r.length) throw new Error('Open a folder first.');
      graph = buildLevel(files, r, { title: vscode.workspace.name ?? 'Codebase', roots: r });
      if (this.index.limitNote) graph = { ...graph, notes: [...(graph.notes ?? []), this.index.limitNote] };
    } else if (target.startsWith('folder:')) {
      const dir = target.slice('folder:'.length);
      graph = buildLevel(files, [dir], { title: path.basename(dir), roots: roots() });
    } else if (target.startsWith('file:')) {
      graph = await this.fileView(target.slice('file:'.length), s);
    } else if (target.startsWith('fn:')) {
      graph = await functionView(target.slice('fn:'.length), s);
    } else if (target.startsWith('routes:')) {
      graph = await this.routesView(target.slice('routes:'.length).split('|'));
    } else if (target.startsWith('controller:')) {
      graph = await this.controllerView(target.slice('controller:'.length));
    } else {
      throw new Error(`Unknown view: ${target}`);
    }
    return { ...graph, viewId: target, crumbs: crumbsFor(target, graph) };
  }

  /** NestJS controllers in an area, each with its routes. */
  private async routesView(scope: string[]): Promise<FlowGraph> {
    const controllers = await this.index.controllers(scope);
    const routes = await this.index.routes(scope);
    const nodes: FlowNode[] = controllers.map(({ controller, file }) => {
      const mine = routes.filter((r) => r.file === file && r.route.className === controller.className);
      const loc = { uri: fileUri(file), startLine: controller.line, startChar: controller.char, endLine: controller.line, endChar: controller.char };
      const common = commonPrefix(mine.map((r) => r.fullPath));
      return {
        id: `${file}#${controller.className}`,
        name: controller.className,
        kind: 'controller',
        file: vscode.workspace.asRelativePath(file, false),
        loc,
        body: loc,
        drill: `controller:${file}#${controller.className}`,
        meta: `${mine.length} route${mine.length === 1 ? '' : 's'}${common ? ` · ${common}` : ''}`,
        explanation: mine.slice(0, 6).map((r) => `${r.route.verb} ${r.fullPath}`).join(', ') + (mine.length > 6 ? '…' : ''),
      };
    });
    return {
      title: 'API routes',
      summary: `${routes.length} HTTP routes in ${controllers.length} controllers. Click a controller to see its routes, then a route to see everything that runs for it: guards, interceptors, pipes, the handler and what it calls.`,
      nodes,
      edges: [],
      roots: [],
      truncated: false,
      narrated: false,
      view: 'overview',
    };
  }

  /** One controller's routes. Clicking a route opens its full request flow. */
  private async controllerView(ref: string): Promise<FlowGraph> {
    const hash = ref.lastIndexOf('#');
    const file = ref.slice(0, hash);
    const className = ref.slice(hash + 1);
    const routes = (await this.index.routes()).filter((r) => r.file === file && r.route.className === className);
    const nodes: FlowNode[] = routes.map((r) => {
      const loc = { uri: fileUri(file), startLine: r.route.line, startChar: r.route.char, endLine: r.route.line, endChar: r.route.char };
      const extras = [
        r.route.guards.length ? `Guards: ${r.route.guards.join(', ')}` : '',
        r.route.interceptors.length ? `Interceptors: ${r.route.interceptors.join(', ')}` : '',
        r.route.pipes.length ? `Pipes: ${r.route.pipes.join(', ')}` : '',
      ].filter(Boolean);
      return {
        id: `${file}#${r.route.line}`,
        name: `${r.route.verb} ${r.fullPath}`,
        kind: 'route',
        file: vscode.workspace.asRelativePath(file, false),
        loc,
        body: loc,
        drill: `fn:${fileUri(file)}#${r.route.line}:${r.route.char}`,
        meta: `${className}.${r.route.method}`,
        badge: r.route.guards.length ? `guarded` : undefined,
        explanation: extras.join(' · ') || undefined,
      };
    });
    return {
      title: className,
      summary: `${routes.length} route${routes.length === 1 ? '' : 's'}. Click one to see its request flow.`,
      nodes,
      edges: [],
      roots: [],
      truncated: false,
      narrated: false,
      view: 'overview',
    };
  }

  /** Functions in one file and the calls between them, plus the files it calls into. */
  private async fileView(abs: string, s: Session): Promise<FlowGraph> {
    const cached = this.fileViews.get(abs);
    if (cached && cached.version === this.index.version) return cached.graph;

    const uri = vscode.Uri.file(abs);
    s.report(`Reading ${path.basename(abs)}…`);
    const doc = await vscode.workspace.openTextDocument(uri);
    const lines = doc.getText().split(/\r?\n/);
    const symbols = (await ask<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri)) ?? [];

    // Functions and methods at any depth inside namespaces, modules, classes, structs and
    // Rust impl blocks; variables/properties holding functions (JS/TS arrows, Python lambdas).
    const picked: { sym: vscode.DocumentSymbol; label: string; kind: string }[] = [];
    const holdsFn = (sym: vscode.DocumentSymbol) => /=>|function\b|lambda\b/.test(doc.getText(sym.range).slice(0, 300));
    const K = vscode.SymbolKind;
    // Not interfaces: their members are signatures with no code to show.
    const TYPES = new Set([K.Class, K.Struct, K.Object, K.Enum]);
    const SCOPES = new Set([K.Namespace, K.Module, K.Package]);
    // "impl Display for Order" / "impl<T> Repo<T>" → "Order" / "Repo<T>"
    const typeName = (s: vscode.DocumentSymbol) => cleanSymbolName(s.name.replace(/^impl\b(<[^>]*>)?\s*/, '').replace(/^.*\s+for\s+/, ''));
    const walk = (list: vscode.DocumentSymbol[], owner: string | undefined, depth: number) => {
      for (const sym of list) {
        if (picked.length > MAX_FILE_SYMBOLS * 2 || depth > 6) return;
        const label = owner ? `${owner}.${cleanSymbolName(sym.name)}` : cleanSymbolName(sym.name);
        if (sym.kind === K.Function || sym.kind === K.Method) picked.push({ sym, label, kind: owner ? 'method' : 'function' });
        else if (sym.kind === K.Constructor) picked.push({ sym, label, kind: 'constructor' });
        else if ((sym.kind === K.Variable || sym.kind === K.Constant) && !owner && holdsFn(sym)) picked.push({ sym, label, kind: 'function' });
        else if (sym.kind === K.Property && owner && holdsFn(sym)) picked.push({ sym, label, kind: 'method' });
        else if (TYPES.has(sym.kind) || /^impl\b/.test(sym.name)) walk(sym.children, typeName(sym), depth + 1);
        else if (SCOPES.has(sym.kind)) walk(sym.children, owner, depth + 1);
      }
    };
    walk(symbols, undefined, 0);
    const truncated = picked.length > MAX_FILE_SYMBOLS;
    const chosen = picked.slice(0, MAX_FILE_SYMBOLS);

    const idOf = (line: number, ch: number) => `${uri.toString()}#${line}:${ch}`;
    const nodes: FlowNode[] = chosen.map(({ sym, label, kind }) => ({
      id: idOf(sym.selectionRange.start.line, sym.selectionRange.start.character),
      name: label,
      kind,
      file: vscode.workspace.asRelativePath(uri, false),
      loc: toLoc(uri, sym.selectionRange),
      body: toLoc(uri, sym.range),
      drill: `fn:${idOf(sym.selectionRange.start.line, sym.selectionRange.start.character)}`,
      meta: `${sym.range.end.line - sym.range.start.line + 1} lines`,
      explanation: extractDocComment(lines, sym.range.start.line),
    }));
    const byLine = new Map(nodes.map((n) => [n.loc.startLine, n]));

    // Outgoing calls of each function, via the language server (bounded concurrency).
    s.report(`Following calls in ${path.basename(abs)}…`);
    const edges = new Map<string, FlowEdge>();
    const neighbours = new Map<string, { weight: number; site: vscode.Location }>();
    for (let i = 0; i < chosen.length && !s.token.isCancellationRequested; i += CONCURRENCY) {
      await Promise.all(
        chosen.slice(i, i + CONCURRENCY).map(async ({ sym }) => {
          const from = byLine.get(sym.selectionRange.start.line)!;
          const [item] = await prepareAt(uri, sym.selectionRange.start);
          if (!item) return;
          const calls = await outgoingCalls(item);
          for (const call of calls) {
            const site = new vscode.Location(uri, call.fromRanges[0] ?? item.selectionRange);
            if (call.to.uri.toString() === uri.toString()) {
              const to = byLine.get(call.to.selectionRange.start.line);
              if (to && to.id !== from.id) {
                const key = `${from.id}->${to.id}`;
                const e = edges.get(key);
                if (e) e.weight = (e.weight ?? 1) + 1;
                else edges.set(key, { from: from.id, to: to.id, callSites: [toLoc(uri, site.range)], weight: 1 });
              }
            } else if (!isExternal(call.to.uri)) {
              const key = `${from.id}=>${call.to.uri.fsPath}`;
              const n = neighbours.get(key);
              if (n) n.weight++;
              else neighbours.set(key, { weight: 1, site });
            }
          }
        }),
      );
    }

    // The files this one calls into most, as dimmed nodes you can click into.
    const perFile = new Map<string, number>();
    for (const [key, v] of neighbours) perFile.set(key.split('=>')[1], (perFile.get(key.split('=>')[1]) ?? 0) + v.weight);
    const topFiles = new Set([...perFile].sort((a, b) => b[1] - a[1]).slice(0, MAX_FILE_NEIGHBOURS).map(([f]) => f));
    for (const f of topFiles) {
      nodes.push({
        id: f,
        name: path.basename(f),
        kind: 'file',
        file: vscode.workspace.asRelativePath(f, false),
        loc: { uri: fileUri(f), startLine: 0, startChar: 0, endLine: 0, endChar: 0 },
        body: { uri: fileUri(f), startLine: 0, startChar: 0, endLine: 0, endChar: 0 },
        drill: `file:${f}`,
        meta: 'other file',
        external: true,
      });
    }
    for (const [key, v] of neighbours) {
      const [fromId, f] = key.split('=>');
      if (topFiles.has(f)) edges.set(key, { from: fromId, to: f, callSites: [toLoc(uri, v.site.range)], weight: v.weight });
    }

    const graph: FlowGraph = {
      title: path.basename(abs),
      summary: `${chosen.length} function${chosen.length === 1 ? '' : 's'}${truncated ? ` (of ${picked.length})` : ''}, ${lines.length} lines. Arrows are calls; dimmed boxes are other files it calls. Click a function to see its flow.`,
      nodes,
      edges: [...edges.values()],
      roots: [],
      truncated,
      narrated: false,
      view: 'overview',
    };
    this.fileViews.set(abs, { version: this.index.version, graph });
    return graph;
  }
}

/** A function's call flow (a route's whole request pipeline), offline first; the AI narration comes later. */
async function functionView(ref: string, s: Session): Promise<FlowGraph> {
  const m = /^(.*)#(\d+):(\d+)$/.exec(ref);
  if (!m) throw new Error(`Bad function reference: ${ref}`);
  const uri = vscode.Uri.parse(m[1]);
  const timeoutsBefore = languageServerTimeouts();
  const graph = await flowAt(uri, new vscode.Position(Number(m[2]), Number(m[3])), s);
  if (!graph) throw new Error(languageServerTimeouts() > timeoutsBefore ? BUSY_SERVER_MESSAGE : 'The language server could not find this function.');
  const offline = (await explainGraph(graph, `What happens when ${graph.title} runs?`, { ...s, llm: undefined }, { offlineFallback: true }))!;
  return { ...offline, title: graph.title, view: 'flow' };
}

/** Breadcrumbs: Codebase › server › src › auth › auth.service.ts › login */
function crumbsFor(target: Target, graph: FlowGraph): { label: string; target: string }[] {
  const crumbs = [{ label: vscode.workspace.name ?? 'Codebase', target: 'root' }];
  if (target.startsWith('routes:')) {
    const dirs = target.slice('routes:'.length).split('|');
    const base = dirs.length === 1 ? crumbsFor(`folder:${dirs[0]}`, graph) : crumbs;
    return [...base, { label: 'API routes', target }];
  }
  if (target.startsWith('controller:')) {
    const file = target.slice('controller:'.length, target.lastIndexOf('#'));
    const root = roots().find((d) => file.startsWith(d + path.sep));
    const routesTarget = `routes:${root ?? path.dirname(file)}`;
    return [...crumbsFor(routesTarget, graph), { label: graph.title, target }];
  }
  let abs: string | undefined;
  if (target.startsWith('folder:') || target.startsWith('file:')) abs = target.slice(target.indexOf(':') + 1);
  else if (target.startsWith('fn:')) abs = vscode.Uri.parse(target.slice(3).replace(/#\d+:\d+$/, '')).fsPath;
  if (!abs) return crumbs;

  const r = roots();
  const root = r.find((d) => abs === d || abs!.startsWith(d + path.sep));
  if (!root) return crumbs;
  // With one workspace folder, the "Codebase" crumb already is that folder.
  let cur = root;
  if (r.length > 1) crumbs.push({ label: path.basename(root), target: `folder:${root}` });
  for (const seg of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    const isFile = cur === abs && !target.startsWith('folder:');
    crumbs.push({ label: seg, target: isFile ? `file:${cur}` : `folder:${cur}` });
  }
  if (target.startsWith('fn:')) crumbs.push({ label: graph.title, target });
  return crumbs;
}

function commonPrefix(paths: string[]): string {
  if (!paths.length) return '';
  const parts = paths.map((p) => p.split('/'));
  const out: string[] = [];
  for (let i = 0; i < parts[0].length; i++) {
    if (parts.every((p) => p[i] === parts[0][i] && !p[i]?.startsWith(':'))) out.push(parts[0][i]);
    else break;
  }
  return out.join('/') || '';
}

const sameNodes = (a: FlowGraph, b: FlowGraph) => a.nodes.length === b.nodes.length && a.nodes.every((n, i) => n.id === b.nodes[i].id);

// ---------------------------------------------------------------------------
// AI descriptions for a map level: one call, one line per part.

async function describeLevel(graph: FlowGraph, s: Session): Promise<FlowGraph | undefined> {
  const llm = s.llm!;
  const { alias, aliasOf } = aliasNodes(graph);
  const where = (graph.crumbs ?? []).map((c) => c.label).join(' › ');
  const parts = graph.nodes
    .map((n) => `${aliasOf.get(n.id)}: ${n.name} [${n.kind}${n.external ? ', outside' : ''}] ${n.meta ?? ''}${n.explanation ? ` — ${n.explanation}` : ''}`)
    .join('\n');
  const arrows = graph.edges
    .slice(0, 150)
    .map((e) => `${aliasOf.get(e.from)} -> ${aliasOf.get(e.to)}${e.weight && e.weight > 1 ? ` (${e.weight})` : ''}`)
    .join(', ');

  // At file level, the code itself is the best context.
  let code = '';
  const fileCrumb = graph.crumbs?.at(-1);
  if (fileCrumb?.target.startsWith('file:')) {
    try {
      code = fs.readFileSync(fileCrumb.target.slice(5), 'utf8').slice(0, llm.contextChars);
    } catch {
      // ignore
    }
  }

  const prompt = `You are helping a developer get oriented in a codebase they did not write.
They are looking at: ${where || graph.title}

Parts shown (id: name [kind] size — what it defines):
${parts}

${graph.edges.length ? `Arrows (imports or calls between parts, with counts): ${arrows}` : 'There are no arrows between these parts.'}
${code ? `\nThe file's code:\n\`\`\`\n${code}\n\`\`\`\n` : ''}
Reply with ONLY a JSON object:
{
  "summary": "2-3 plain-English sentences: what this area is for and how the parts fit together",
  "nodes": [{ "id": "n1", "title": "what it is, max 5 words", "explanation": "one sentence: what this part is responsible for" }]
}
Describe every part listed. If something is unclear, say what it most likely does based on its names. Use only the ids above.`;

  let text: string;
  try {
    text = await llm.complete(prompt, s.token);
  } catch (err) {
    if (!s.token.isCancellationRequested) s.notes.push(err instanceof LlmError ? err.message : `${llm.label} failed: ${String(err)}`);
    return undefined;
  }
  const r = parseJsonObject<{ summary?: unknown; nodes?: unknown }>(text);
  if (!r || !Array.isArray(r.nodes)) {
    s.notes.push(`${llm.label} did not return valid JSON.`);
    return undefined;
  }
  const nodes = graph.nodes.map((n) => ({ ...n }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const d of r.nodes as { id?: unknown; title?: unknown; explanation?: unknown }[]) {
    const node = typeof d?.id === 'string' ? byId.get(alias.get(d.id) ?? '') : undefined;
    if (!node) continue;
    if (typeof d.title === 'string' && d.title.trim()) node.title = d.title.trim();
    if (typeof d.explanation === 'string' && d.explanation.trim()) node.explanation = d.explanation.trim();
  }
  return {
    ...graph,
    nodes,
    summary: typeof r.summary === 'string' && r.summary.trim() ? r.summary.trim() : graph.summary,
    explainedBy: llm.label,
    notes: s.notes.length ? s.notes : undefined,
  };
}
