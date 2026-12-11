import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { EXCLUDE_GLOB, indexFiles, indexOne, Resolver, SOURCE_GLOB, type FileInfo } from './indexer';
import { joinPath, type NestController, type NestHandler, type NestRoute } from './nest';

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

/** Import index of the workspace (plus NestJS facts), built once, kept current from file events. */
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
      vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CodeGlass: indexing imports' }, async (progress) => {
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
    return (await this.controllers(scope)).flatMap(({ controller, file }) => {
      const prefix = prefixes.find((p) => isUnder(file, p.appRoot))?.prefix;
      return controller.routes.map((route) => ({ route, file, fullPath: joinPath(prefix, route.path) }));
    });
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
    this.watcher.dispose();
  }
}

const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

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
