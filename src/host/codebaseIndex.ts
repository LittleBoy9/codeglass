import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ask } from './languageServer';
import { EXCLUDE_GLOB, indexFiles, indexOne, makeExcluder, Resolver, SOURCE_EXT, SOURCE_GLOB, type FileInfo } from './indexer';
import { MANIFEST_GLOB, readManifest } from './langs';
import { joinPath, parseConstants, PATH_REF_RE, type NestController, type NestHandler, type NestRoute } from './nest';

export interface RouteRef {
  route: NestRoute;
  /** Path including the app's global prefix, e.g. /api/auth/login. */
  fullPath: string;
  file: string;
}

export interface HandlerRef {
  handler: NestHandler;
  file: string;
}

export interface ControllerRef {
  controller: NestController;
  file: string;
}

/** Most files the map indexes. Beyond this, a note says the map is partial. */
const MAX_FILES = 100_000;
/** File events are applied in batches, after things go quiet for this long (git checkout, npm install…). */
const WATCH_DEBOUNCE_MS = 400;
const WATCH_CONCURRENCY = 16;

/** Import index of the workspace (plus NestJS facts), built once, kept current from file events. */
export class CodebaseIndex implements vscode.Disposable {
  private files?: Map<string, FileInfo>;
  private resolver?: Resolver;
  private building?: Promise<Map<string, FileInfo>>;
  private readonly disposables: vscode.Disposable[] = [];
  /** File events waiting to be applied: a source file changed or was deleted, or a whole folder went away. */
  private readonly pending = new Map<string, 'changed' | 'deleted' | 'folder-deleted'>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private excluders = new Map<string, (rel: string) => boolean>();
  /** Bumped on every change, so cached views know they're stale. */
  version = 0;
  /** Set when the workspace has more files than the index holds. */
  limitNote?: string;

  private watching = false;

  /**
   * Watch for changes, from the first `get()` on: nothing is watched (or queued) for
   * someone who never opens the map. Started before the first scan, so changes made
   * during the scan are kept and applied once it finishes.
   */
  private startWatching() {
    if (this.watching) return;
    this.watching = true;
    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    // Folders: deleting or moving one often raises a single event for the folder, none for its files.
    const folders = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
    const queue = (uri: vscode.Uri, event: 'changed' | 'deleted' | 'folder-deleted') => {
      if ((!this.files && !this.building) || uri.scheme !== 'file' || this.isExcluded(uri)) return;
      this.pending.set(uri.fsPath, event);
      if (this.files) this.scheduleFlush();
    };
    const isSource = (uri: vscode.Uri) => SOURCE_EXT.includes(path.extname(uri.fsPath));
    this.disposables.push(
      watcher,
      folders,
      watcher.onDidChange((u) => queue(u, 'changed')),
      watcher.onDidCreate((u) => queue(u, 'changed')),
      watcher.onDidDelete((u) => queue(u, 'deleted')),
      folders.onDidDelete((u) => {
        if (!isSource(u)) queue(u, 'folder-deleted');
      }),
      folders.onDidCreate(async (u) => {
        if (isSource(u) || u.scheme !== 'file' || this.isExcluded(u)) return;
        const stat = await vscode.workspace.fs.stat(u).then(
          (st) => st,
          () => undefined,
        );
        if (!stat || !(stat.type & vscode.FileType.Directory)) return;
        for (const f of await vscode.workspace.findFiles(new vscode.RelativePattern(u, SOURCE_GLOB), EXCLUDE_GLOB, 20_000)) queue(f, 'changed');
      }),
      // New excludes or workspace folders: rebuild from scratch the next time the map opens.
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('files.exclude') || e.affectsConfiguration('search.exclude') || e.affectsConfiguration('codeglass.exclude')) this.reset();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset()),
    );
  }

  get(): Promise<Map<string, FileInfo>> {
    if (this.files) return Promise.resolve(this.files);
    this.startWatching();
    this.building ??= Promise.resolve(
      vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CodeGlass: indexing imports' }, async (progress) => {
        this.excluders.clear();
        const uris = await vscode.workspace.findFiles(SOURCE_GLOB, EXCLUDE_GLOB, MAX_FILES + 1);
        const kept = uris.filter((u) => u.scheme === 'file' && !this.isExcluded(u));
        this.limitNote = uris.length > MAX_FILES ? `This workspace has more than ${MAX_FILES.toLocaleString()} source files, so the map shows only part of it. Add generated or vendored folders to "codeglass.exclude".` : undefined;
        const paths = kept.slice(0, MAX_FILES).map((u) => u.fsPath);
        const packages = await findWorkspacePackages();
        const resolver = new Resolver(new Set(paths), packages);
        const files = await indexFiles(paths, packages, {
          resolver,
          onProgress: (done) => progress.report({ message: `${done}/${paths.length} files` }),
        });
        this.resolver = resolver;
        this.files = files;
        this.version++;
        if (this.pending.size) this.scheduleFlush();
        return files;
      }),
    ).catch((err) => {
      this.building = undefined;
      throw err;
    });
    return this.building;
  }

  /** Forget the index; the next `get()` scans again. */
  private reset() {
    if (!this.files) return;
    this.files = undefined;
    this.resolver = undefined;
    this.building = undefined;
    this.pending.clear();
    this.excluders.clear();
    this.version++;
  }

  private isExcluded(uri: vscode.Uri): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return true;
    let excluded = this.excluders.get(folder.uri.fsPath);
    if (!excluded) {
      const globs = (section: string) =>
        Object.entries(vscode.workspace.getConfiguration(section, folder.uri).get<Record<string, unknown>>('exclude') ?? {})
          .filter(([, on]) => on === true)
          .map(([glob]) => glob);
      excluded = makeExcluder([
        ...globs('files'),
        ...globs('search'),
        ...vscode.workspace.getConfiguration('codeglass', folder.uri).get<string[]>('exclude', []),
      ]);
      this.excluders.set(folder.uri.fsPath, excluded);
    }
    return excluded(path.relative(folder.uri.fsPath, uri.fsPath));
  }

  private scheduleFlush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), WATCH_DEBOUNCE_MS);
  }

  /** Apply queued file events with bounded concurrency, then bump the version once. */
  private async flush() {
    const files = this.files;
    const resolver = this.resolver;
    if (!files || !resolver || !this.pending.size) return;
    const batch = [...this.pending];
    this.pending.clear();
    const goneFolders: string[] = [];
    for (const [p, event] of batch) {
      if (event === 'changed') resolver.addFile(p);
      else if (event === 'deleted') {
        files.delete(p);
        resolver.removeFile(p);
      } else goneFolders.push(p + path.sep);
    }
    if (goneFolders.length) {
      for (const p of [...files.keys()]) {
        if (goneFolders.some((dir) => p.startsWith(dir))) {
          files.delete(p);
          resolver.removeFile(p);
        }
      }
    }
    const changed = batch.filter(([, e]) => e === 'changed').map(([p]) => p);
    let next = 0;
    const worker = async () => {
      while (next < changed.length) {
        const p = changed[next++];
        const info = await indexOne(p, resolver);
        // The index may have been reset while reading.
        if (this.files !== files) return;
        if (info) files.set(p, info);
        else files.delete(p);
      }
    };
    await Promise.all(Array.from({ length: WATCH_CONCURRENCY }, worker));
    if (this.files === files) this.version++;
  }

  // -------------------------------------------------------------------------
  // NestJS

  async controllers(scope?: string[]): Promise<ControllerRef[]> {
    const files = await this.get();
    const out: ControllerRef[] = [];
    for (const f of files.values()) {
      if (!f.nest?.controllers.length || (scope && !scope.some((d) => isUnder(f.path, d)))) continue;
      for (const controller of f.nest.controllers) out.push({ controller, file: f.path });
    }
    return out.sort((a, b) => a.controller.className.localeCompare(b.controller.className));
  }

  async routes(scope?: string[]): Promise<RouteRef[]> {
    const prefixes = await this.globalPrefixes();
    const routes = (await this.controllers(scope)).flatMap(({ controller, file }) => {
      const prefix = prefixes.find((p) => isUnder(file, p.appRoot))?.prefix;
      return controller.routes.map((route) => ({ route, file, fullPath: joinPath(prefix, route.path) }));
    });
    // Paths written as constants (`@Controller(RouteKey.Asset)`): fill in their string values.
    const names = new Set<string>();
    for (const r of routes) for (const m of r.fullPath.matchAll(PATH_REF_RE)) names.add(m[1]);
    if (!names.size) return routes;
    const values = await this.constants([...names]);
    for (const r of routes) {
      r.fullPath = r.fullPath.replace(PATH_REF_RE, (whole, a: string, b?: string) => values.get(b ? `${a}.${b}` : a) ?? whole).replace(/\/{2,}/g, '/');
    }
    return routes;
  }

  private constantCache = { version: -1, values: new Map<string, Map<string, string>>() };

  /** String values of constants used in route paths, from the file that declares each one. */
  private async constants(names: string[]): Promise<Map<string, string>> {
    if (this.constantCache.version !== this.version) this.constantCache = { version: this.version, values: new Map() };
    const out = new Map<string, string>();
    for (const name of names) {
      let values = this.constantCache.values.get(name);
      if (!values) {
        values = new Map();
        // The index keeps only a few export names per file, so fall back to the language server.
        const files = new Set<string>();
        const exporting = await this.fileExporting(name);
        if (exporting) files.add(exporting);
        else {
          const symbols = (await ask<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', name)) ?? [];
          for (const sym of symbols) if (sym.name === name && sym.location.uri.scheme === 'file' && !sym.location.uri.path.includes('/node_modules/')) files.add(sym.location.uri.fsPath);
        }
        for (const f of [...files].slice(0, 3)) {
          try {
            for (const [k, v] of parseConstants(await fs.promises.readFile(f, 'utf8'), name)) values.set(k, v);
          } catch {
            // unreadable: leave the placeholder
          }
          if (values.size) break;
        }
        this.constantCache.values.set(name, values);
      }
      for (const [k, v] of values) out.set(k, v);
    }
    return out;
  }

  async handlers(): Promise<HandlerRef[]> {
    const files = await this.get();
    const out: HandlerRef[] = [];
    for (const f of files.values()) for (const handler of f.nest?.handlers ?? []) out.push({ handler, file: f.path });
    return out;
  }

  /** Passport strategy class for a name like "jwt". */
  async strategy(name: string): Promise<{ className: string; file: string } | undefined> {
    for (const f of (await this.get()).values()) {
      const s = f.nest?.strategies.find((x) => x.name === name);
      if (s) return { className: s.className, file: f.path };
    }
    return undefined;
  }

  /** "JwtAuthGuard" → "jwt" when the guard just extends AuthGuard('jwt'). */
  async guardStrategy(guard: string): Promise<string | undefined> {
    for (const f of (await this.get()).values()) {
      const name = f.nest?.guardStrategies[guard];
      if (name) return name;
    }
    return undefined;
  }

  /** The file that exports a class, e.g. "RolesGuard". */
  async fileExporting(name: string): Promise<string | undefined> {
    for (const f of (await this.get()).values()) if (f.exports.includes(name)) return f.path;
    return undefined;
  }

  /** setGlobalPrefix('api') applies to the app around the file that calls it. */
  private async globalPrefixes(): Promise<{ appRoot: string; prefix: string }[]> {
    const out: { appRoot: string; prefix: string }[] = [];
    for (const f of (await this.get()).values()) {
      if (!f.nest?.globalPrefix) continue;
      const dir = path.dirname(f.path);
      out.push({ appRoot: path.basename(dir) === 'src' ? path.dirname(dir) : dir, prefix: f.nest.globalPrefix });
    }
    // Most specific app first.
    return out.sort((a, b) => b.appRoot.length - a.appRoot.length);
  }

  dispose() {
    clearTimeout(this.flushTimer);
    for (const d of this.disposables) d.dispose();
  }
}

const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * Named roots that imports point into: npm workspace packages (package.json "name"),
 * Go modules (go.mod), Rust crates (Cargo.toml) and PHP PSR-4 prefixes (composer.json).
 */
async function findWorkspacePackages(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uris = await vscode.workspace.findFiles(MANIFEST_GLOB, EXCLUDE_GLOB, 5000);
  await Promise.all(
    uris.map(async (u) => {
      try {
        const text = await fs.promises.readFile(u.fsPath, 'utf8');
        for (const [key, dir] of readManifest(u.fsPath, text, path.dirname(u.fsPath), path.join)) if (!out.has(key)) out.set(key, dir);
      } catch {
        // unreadable
      }
    }),
  );
  return out;
}
