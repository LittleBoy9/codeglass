// The codebase map: workspace → folders → files → functions → flows.
// Each level is built only when the user opens it, structure first (instant, no AI),
// then the chosen AI fills in one-line descriptions in the background.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { aliasNodes } from '../shared/narration';
import { extractDocComment, offlineNarration } from '../shared/offline';
import type { FlowEdge, FlowGraph, FlowNode } from '../shared/types';
import { buildCallGraph, prepareAt, toLoc } from './callGraph';
import { EXCLUDE_GLOB, indexFiles, indexOne, Resolver, SOURCE_GLOB, type FileInfo } from './indexer';
import { LlmError, parseJsonObject, type Llm } from './llm';
import { buildLevel, fileUri } from './overview';
import { explainGraph, type Session } from './flow';

const MAX_FILE_SYMBOLS = 80;
const MAX_FILE_NEIGHBOURS = 8;
const CONCURRENCY = 8;

// ---------------------------------------------------------------------------
// Index: built once on first use, then kept current from file-system events.

export class CodebaseIndex implements vscode.Disposable {
  private files?: Map<string, FileInfo>;
  private resolver?: Resolver;
  private building?: Promise<Map<string, FileInfo>>;
  private readonly watcher: vscode.FileSystemWatcher;
  /** Bumped on every change, so cached views know they're stale. */
  version = 0;

  constructor() {
    this.watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    const update = async (uri: vscode.Uri, deleted = false) => {
      if (!this.files || !this.resolver || /[\\/](node_modules|dist|build|out|\.next|\.git)[\\/]/.test(uri.fsPath)) return;
      const p = uri.fsPath;
      if (deleted) {
        this.files.delete(p);
        this.resolver.removeFile(p);
      } else {
        this.resolver.addFile(p);
        const info = await indexOne(p, this.resolver);
        if (info) this.files.set(p, info);
      }
      this.version++;
    };
    this.watcher.onDidChange((u) => update(u));
    this.watcher.onDidCreate((u) => update(u));
    this.watcher.onDidDelete((u) => update(u, true));
  }

  get(): Promise<Map<string, FileInfo>> {
    if (this.files) return Promise.resolve(this.files);
    this.building ??= Promise.resolve(
      vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CodeFlow: indexing imports' }, async (progress) => {
        const uris = await vscode.workspace.findFiles(SOURCE_GLOB, EXCLUDE_GLOB, 60_000);
        const paths = uris.filter((u) => u.scheme === 'file').map((u) => u.fsPath);
        const packages = await findWorkspacePackages();
        this.resolver = new Resolver(new Set(paths), packages);
        const files = await indexFiles(paths, packages, {
          resolver: this.resolver,
          onProgress: (done) => progress.report({ message: `${done}/${paths.length} files` }),
        });
        this.files = files;
        this.version++;
        return files;
      }),
    ).catch((err) => {
      this.building = undefined;
      throw err;
    });
    return this.building;
  }

  dispose() {
    this.watcher.dispose();
  }
}

/** Monorepo packages: name → directory, so `import "@acme/core"` points inside the workspace. */
async function findWorkspacePackages(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uris = await vscode.workspace.findFiles('**/package.json', '**/node_modules/**', 2000);
  await Promise.all(
    uris.map(async (u) => {
      try {
        const json = JSON.parse(await fs.promises.readFile(u.fsPath, 'utf8')) as { name?: string };
        if (json.name) out.set(json.name, path.dirname(u.fsPath));
      } catch {
        // not JSON
      }
    }),
  );
  return out;
}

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
    let graph = await this.build(target, s);
    // "server" containing only "src/modules": go straight in, the breadcrumb still shows the path.
    for (let i = 0; i < 4; i++) {
      const only = graph.nodes.filter((n) => !n.external);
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
        console.error('[CodeFlow]', err);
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
    } else if (target.startsWith('folder:')) {
      const dir = target.slice('folder:'.length);
      graph = buildLevel(files, [dir], { title: path.basename(dir), roots: roots() });
    } else if (target.startsWith('file:')) {
      graph = await this.fileView(target.slice('file:'.length), s);
    } else if (target.startsWith('fn:')) {
      graph = await functionView(target.slice('fn:'.length), s);
    } else {
      throw new Error(`Unknown view: ${target}`);
    }
    return { ...graph, viewId: target, crumbs: crumbsFor(target, graph) };
  }

  /** Functions in one file and the calls between them, plus the files it calls into. */
  private async fileView(abs: string, s: Session): Promise<FlowGraph> {
    const cached = this.fileViews.get(abs);
    if (cached && cached.version === this.index.version) return cached.graph;

    const uri = vscode.Uri.file(abs);
    s.report(`Reading ${path.basename(abs)}…`);
    const doc = await vscode.workspace.openTextDocument(uri);
    const lines = doc.getText().split(/\r?\n/);
    const symbols = (await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri)) ?? [];

    // Top-level functions, class methods, and variables holding functions.
    const picked: { sym: vscode.DocumentSymbol; label: string; kind: string }[] = [];
    const holdsFn = (sym: vscode.DocumentSymbol) => /=>|function\b/.test(doc.getText(sym.range).slice(0, 300));
    for (const sym of symbols) {
      if (sym.kind === vscode.SymbolKind.Function) picked.push({ sym, label: sym.name, kind: 'function' });
      else if ((sym.kind === vscode.SymbolKind.Variable || sym.kind === vscode.SymbolKind.Constant) && holdsFn(sym)) picked.push({ sym, label: sym.name, kind: 'function' });
      else if (sym.kind === vscode.SymbolKind.Class) {
        for (const m of sym.children) {
          if (m.kind === vscode.SymbolKind.Method || m.kind === vscode.SymbolKind.Constructor || (m.kind === vscode.SymbolKind.Property && holdsFn(m))) {
            picked.push({ sym: m, label: `${sym.name}.${m.name}`, kind: m.kind === vscode.SymbolKind.Constructor ? 'constructor' : 'method' });
          }
        }
      }
    }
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
          const calls =
            (await Promise.resolve(vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item)).then(
              (c) => c ?? [],
              () => [],
            )) ?? [];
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
            } else if (call.to.uri.scheme === 'file' && !call.to.uri.path.includes('/node_modules/') && vscode.workspace.getWorkspaceFolder(call.to.uri)) {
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

/** A function's call flow, offline first (the AI narration comes later). */
async function functionView(ref: string, s: Session): Promise<FlowGraph> {
  const m = /^(.*)#(\d+):(\d+)$/.exec(ref);
  if (!m) throw new Error(`Bad function reference: ${ref}`);
  const uri = vscode.Uri.parse(m[1]);
  const roots = await prepareAt(uri, new vscode.Position(Number(m[2]), Number(m[3])));
  if (!roots.length) throw new Error('The language server could not find this function.');
  s.report(`Following calls from ${roots[0].name}…`);
  const c = vscode.workspace.getConfiguration('codeflow');
  const graph = await buildCallGraph(roots, { maxDepth: c.get('maxDepth', 4), maxNodes: c.get('maxNodes', 60) }, s.token);
  const offline = (await explainGraph(graph, `What happens when ${roots[0].name} runs?`, { ...s, llm: undefined }, { offlineFallback: true }))!;
  return { ...offline, title: roots[0].name, view: 'flow' };
}

/** Breadcrumbs: Codebase › server › src › auth › auth.service.ts › login */
function crumbsFor(target: Target, graph: FlowGraph): { label: string; target: string }[] {
  const crumbs = [{ label: vscode.workspace.name ?? 'Codebase', target: 'root' }];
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
