// Lightweight codebase index: for every source file (JS/TS, Python, Java, Kotlin, C#,
// Go, Rust, PHP, Ruby, C/C++), its size, its imports and its main declared names. Reads
// only text with regexes (no parser, no type checker), so it scales to very large repos.
// No vscode import, so it can be tested with plain Node.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { langOf, scanSource, SOURCE_EXT, SOURCE_GLOB, type ImportSpec } from './langs.ts';
import { parseNest, type NestInfo } from './nest.ts';

export { SOURCE_EXT, SOURCE_GLOB };

export interface ImportRef {
  /** Resolved absolute file path, or a directory (workspace package, Go package, Java package, C# namespace). */
  target: string;
  /** 0-based line of the import statement. */
  line: number;
}

export interface FileInfo {
  path: string;
  lines: number;
  imports: ImportRef[];
  /** Exported names, for describing what a file/folder defines. */
  exports: string[];
  /** NestJS controllers, routes, handlers… when the file has any. */
  nest?: NestInfo;
}

export const EXCLUDED_DIRS = [
  // JS/TS
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', 'tmp', '.svelte-kit', '.output', '.vercel', '.yarn', 'bower_components',
  // Python
  '__pycache__', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'site-packages', '.eggs',
  // JVM, .NET, Rust
  'target', '.gradle', 'obj',
  // PHP, Go, Ruby (vendored dependencies), Apple
  'vendor', '.bundle', 'Pods', 'DerivedData',
  '.git', '.hg', '.svn', '.idea',
];
export const EXCLUDE_GLOB = `**/{${EXCLUDED_DIRS.join(',')}}/**`;
const EXCLUDED_DIR_RE = new RegExp(`(^|[\\\\/])(${EXCLUDED_DIRS.map((d) => d.replace(/\./g, '\\.')).join('|')})([\\\\/]|$)`);
/** Minified bundles say nothing about structure. */
const MINIFIED_RE = /[.-]min\.[cm]?js$/;

/**
 * A VS Code-style glob (`**`, `*`, `?`, `{a,b}`, `[abc]`) as a RegExp over a
 * workspace-relative path with forward slashes.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let inGroup = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches any number of folders, including none; a trailing "**" matches anything.
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      inGroup = true;
      re += '(?:';
    } else if (c === '}' && inGroup) {
      inGroup = false;
      re += ')';
    } else if (c === ',' && inGroup) re += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i);
      if (end < 0) re += '\\[';
      else {
        re += '[' + glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
        i = end;
      }
    } else re += c.replace(/[.+^$()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/**
 * Should a file be left out of the index? Built-in folders (node_modules, dist…),
 * minified files, and the given globs (files.exclude, search.exclude, codeglass.exclude).
 * A glob that matches a folder excludes everything in it, as in VS Code.
 */
export function makeExcluder(globs: string[]): (relPath: string) => boolean {
  const res = globs.filter((g) => g.trim()).map((g) => globToRegExp(g.trim().replace(/^\.?\//, '').replace(/\/+$/, '')));
  return (relPath) => {
    const p = relPath.replace(/\\/g, '/');
    if (EXCLUDED_DIR_RE.test(p) || MINIFIED_RE.test(p)) return true;
    if (!res.length) return false;
    // Test the path and every folder above it: "**/generated" excludes generated/a/b.ts.
    for (let i = p.indexOf('/'); ; i = p.indexOf('/', i + 1)) {
      const prefix = i < 0 ? p : p.slice(0, i);
      if (res.some((r) => r.test(prefix))) return true;
      if (i < 0) return false;
    }
  };
}

const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"\n]+)['"]|(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
const EXPORT_RE =
  /export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;

/** Imports and exports of one file's text. Specifiers are unresolved. */
export function parseSource(text: string): { specs: { spec: string; line: number }[]; exports: string[]; lines: number } {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const specs: { spec: string; line: number }[] = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    // The match may start at the whitespace before the keyword (even the previous line's newline).
    const keyword = m[0].search(/import|export|require/);
    specs.push({ spec: m[1] ?? m[2], line: lineOf((m.index ?? 0) + Math.max(0, keyword)) });
  }
  // A few names are enough to describe a file; keeping all of them costs memory on big repos.
  const exports = [...new Set([...text.matchAll(EXPORT_RE)].map((m) => m[1]))].slice(0, 15);
  return { specs, exports, lines: lineStarts.length };
}

/** Path aliases from a tsconfig/jsconfig: "@/*" → ["<abs>/src/*"]. */
export interface Aliases {
  patterns: { prefix: string; wildcard: boolean; targets: string[] }[];
  baseUrl?: string;
}

/** Parse JSON with comments and trailing commas (tsconfig style). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function readAliases(configPath: string): Aliases {
  try {
    const json = parseJsonc(fs.readFileSync(configPath, 'utf8')) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    const dir = path.dirname(configPath);
    const opts = json.compilerOptions ?? {};
    const base = path.resolve(dir, opts.baseUrl ?? '.');
    const patterns = Object.entries(opts.paths ?? {}).map(([key, targets]) => ({
      prefix: key.replace(/\*$/, ''),
      wildcard: key.endsWith('*'),
      targets: targets.map((t) => path.resolve(base, t.replace(/\*$/, ''))),
    }));
    // Longest prefix first, so "@/components/*" wins over "@/*".
    patterns.sort((a, b) => b.prefix.length - a.prefix.length);
    return { patterns, baseUrl: opts.baseUrl ? base : undefined };
  } catch {
    return { patterns: [] };
  }
}

export class Resolver {
  private readonly aliasCache = new Map<string, Aliases>();
  /**
   * Every indexed file, for existence checks without touching the disk. Maps each
   * path to itself so resolved imports share one string per file instead of
   * holding 100k+ copies of the same paths.
   */
  private readonly files: Map<string, string>;
  /** Workspace package name → package directory (monorepos). */
  private readonly packages: Map<string, string>;

  constructor(files: Iterable<string>, packages: Map<string, string>) {
    this.files = new Map([...files].map((f) => [f, f]));
    this.packages = packages;
  }

  addFile(p: string) {
    if (!this.files.has(p)) {
      this.files.set(p, p);
      this.lookups = undefined;
    }
  }

  removeFile(p: string) {
    if (this.files.delete(p)) this.lookups = undefined;
    this.declareNamespaces(p, []);
  }

  // -------------------------------------------------------------------------
  // Non-JS languages

  /** Name → files and folders, built on first use and dropped when files come or go. */
  private lookups?: { byStem: Map<string, string[]>; byDirName: Map<string, string[]>; dirs: Set<string> };
  /** C#: namespace → files declaring it, and the reverse for updates. */
  private readonly nsFiles = new Map<string, Set<string>>();
  private readonly fileNs = new Map<string, string[]>();
  private readonly nsTargetCache = new Map<string, string | undefined>();
  private readonly crateRoots = new Map<string, string | null>();

  private index() {
    if (this.lookups) return this.lookups;
    const byStem = new Map<string, string[]>();
    const byDirName = new Map<string, string[]>();
    const dirs = new Set<string>();
    const push = (m: Map<string, string[]>, k: string, v: string) => {
      const list = m.get(k);
      if (list) list.push(v);
      else m.set(k, [v]);
    };
    for (const f of this.files.values()) {
      const dir = path.dirname(f);
      const stem = path.basename(f).replace(/\.[^.]+$/, '');
      // a/b/__init__.py and a/b/mod.rs are found as "b".
      push(byStem, stem === '__init__' || stem === 'mod' ? path.basename(dir) : stem, f);
      if (!dirs.has(dir)) {
        dirs.add(dir);
        push(byDirName, path.basename(dir), dir);
      }
    }
    return (this.lookups = { byStem, byDirName, dirs });
  }

  /** The candidate sharing the longest path prefix with the importing file. */
  private static closest(from: string, candidates: string[]): string | undefined {
    if (candidates.length < 2) return candidates[0];
    let best = candidates[0];
    let bestLen = -1;
    for (const c of candidates) {
      let i = 0;
      while (i < c.length && i < from.length && c[i] === from[i]) i++;
      if (i > bestLen) {
        best = c;
        bestLen = i;
      }
    }
    return best;
  }

  /** A file whose path ends with `rel` (forward slashes) plus one of `exts`. */
  private findFile(from: string, rel: string, exts: string[], accept?: (f: string) => boolean): string | undefined {
    const segs = rel.split('/').filter(Boolean);
    if (!segs.length) return undefined;
    const tail = segs.join(path.sep);
    const key = segs[segs.length - 1].replace(/\.[^.]+$/, '');
    const hits = (this.index().byStem.get(key) ?? []).filter(
      (f) => exts.some((e) => { const want = tail + e.replace(/\//g, path.sep); return f === want || f.endsWith(path.sep + want); }) && (!accept || accept(f)),
    );
    return Resolver.closest(from, hits);
  }

  /** A folder (with indexed files directly in it) whose path ends with `rel`. */
  private findDir(from: string, rel: string): string | undefined {
    const segs = rel.split('/').filter(Boolean);
    if (!segs.length) return undefined;
    const tail = path.sep + segs.join(path.sep);
    const hits = (this.index().byDirName.get(segs[segs.length - 1]) ?? []).filter((d) => d.endsWith(tail));
    return Resolver.closest(from, hits);
  }

  /** C#: record the namespaces a file declares (empty to forget the file). */
  declareNamespaces(file: string, namespaces: string[]) {
    for (const ns of this.fileNs.get(file) ?? []) this.nsFiles.get(ns)?.delete(file);
    if (namespaces.length) this.fileNs.set(file, namespaces);
    else this.fileNs.delete(file);
    for (const ns of namespaces) {
      let set = this.nsFiles.get(ns);
      if (!set) this.nsFiles.set(ns, (set = new Set()));
      set.add(file);
    }
    this.nsTargetCache.clear();
  }

  /** C#: the folder holding most of a namespace's files. */
  private namespaceTarget(ns: string): string | undefined {
    if (this.nsTargetCache.has(ns)) return this.nsTargetCache.get(ns);
    const files = this.nsFiles.get(ns);
    let target: string | undefined;
    if (files?.size) {
      const count = new Map<string, number>();
      for (const f of files) count.set(path.dirname(f), (count.get(path.dirname(f)) ?? 0) + 1);
      target = [...count].sort((a, b) => b[1] - a[1])[0][0];
    }
    this.nsTargetCache.set(ns, target);
    return target;
  }

  /** Rust: the crate root (folder with Cargo.toml) above a file. */
  private crateRoot(file: string): string | undefined {
    let dir = path.dirname(file);
    const seen: string[] = [];
    for (;;) {
      const cached = this.crateRoots.get(dir);
      if (cached !== undefined) {
        for (const d of seen) this.crateRoots.set(d, cached);
        return cached ?? undefined;
      }
      seen.push(dir);
      if (fs.existsSync(path.join(dir, 'Cargo.toml'))) {
        for (const d of seen) this.crateRoots.set(d, dir);
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        for (const d of seen) this.crateRoots.set(d, null);
        return undefined;
      }
      dir = parent;
    }
  }

  private rustFile(base: string): string | undefined {
    return this.files.get(base + '.rs') ?? this.files.get(path.join(base, 'mod.rs'));
  }

  /** Resolve a tagged spec from langs.ts, trying its fallbacks in order. */
  resolveSpec(from: string, s: ImportSpec): string | undefined {
    for (const spec of [s.spec, ...(s.alts ?? [])]) {
      const hit = this.resolveOne(from, spec);
      if (hit) return hit;
    }
    return undefined;
  }

  private resolveOne(from: string, tagged: string): string | undefined {
    const colon = tagged.indexOf(':');
    const tag = tagged.slice(0, colon);
    const spec = tagged.slice(colon + 1);
    const dir = path.dirname(from);
    switch (tag) {
      case 'py': {
        if (spec.startsWith('.')) {
          const dots = /^\.+/.exec(spec)![0].length;
          let base = dir;
          for (let i = 1; i < dots; i++) base = path.dirname(base);
          const rest = spec.slice(dots);
          const target = rest ? path.join(base, ...rest.split('.')) : base;
          return this.files.get(target + '.py') ?? this.files.get(path.join(target, '__init__.py'));
        }
        return this.findFile(from, spec.replace(/\./g, '/'), ['.py', '/__init__.py']);
      }
      case 'jvm':
        return this.findFile(from, spec.replace(/\./g, '/'), ['.java', '.kt']);
      case 'jvm*':
        return this.findDir(from, spec.replace(/\./g, '/'));
      case 'ns':
        return this.namespaceTarget(spec);
      case 'go': {
        for (const [key, root] of this.packages) {
          if (!key.startsWith('go:')) continue;
          const mod = key.slice(3);
          if (spec === mod || spec.startsWith(mod + '/')) {
            const d = path.join(root, spec.slice(mod.length));
            if (this.index().dirs.has(d)) return d;
          }
        }
        return undefined;
      }
      case 'mod': {
        const base = path.basename(from);
        const modDir = /^(mod|lib|main)\.rs$/.test(base) ? dir : path.join(dir, base.replace(/\.rs$/, ''));
        return this.rustFile(path.join(modDir, spec));
      }
      case 'use': {
        const segs = spec.split('::').filter(Boolean);
        const root = this.crateRoot(from);
        const base = path.basename(from);
        let start: string | undefined;
        let rest = segs.slice(1);
        if (segs[0] === 'crate') start = root && path.join(root, 'src');
        else if (segs[0] === 'self') start = /^(mod|lib|main)\.rs$/.test(base) ? dir : path.join(dir, base.replace(/\.rs$/, ''));
        else if (segs[0] === 'super') start = base === 'mod.rs' ? path.dirname(dir) : dir;
        else {
          const crate = this.packages.get(`crate:${segs[0]}`);
          if (crate) start = path.join(crate, 'src');
          else {
            // A module of this crate used without `crate::` (2015 style, or from the crate root).
            start = /^(mod|lib|main)\.rs$/.test(base) ? dir : path.join(dir, base.replace(/\.rs$/, ''));
            rest = segs;
          }
        }
        if (!start) return undefined;
        if (!rest.length) return this.files.get(path.join(start, 'lib.rs')) ?? this.files.get(path.join(start, 'main.rs'));
        return this.rustFile(path.join(start, ...rest));
      }
      case 'php': {
        const prefixes = [...this.packages].filter(([k]) => k.startsWith('psr4:')).sort((a, b) => b[0].length - a[0].length);
        for (const [key, root] of prefixes) {
          const prefix = key.slice(5);
          if (prefix && spec.startsWith(prefix)) {
            const hit = this.files.get(path.join(root, ...spec.slice(prefix.length).split('\\')) + '.php');
            if (hit) return hit;
          }
        }
        const segs = spec.split('\\');
        return this.findFile(from, segs.slice(-2).join('/'), ['.php']);
      }
      case 'file':
        return this.files.get(path.resolve(dir, spec));
      case 'req': {
        // Ruby `require 'a/b'`: a file under some lib/ folder, or an exact multi-segment path.
        const libHit = this.findFile(from, spec, [''], (f) => f.endsWith(path.sep + path.join('lib', ...spec.split('/'))));
        return libHit ?? (spec.includes('/') ? this.findFile(from, spec, ['']) : undefined);
      }
      case 'inc':
        return this.findFile(from, spec, ['']);
    }
    return undefined;
  }

  resolve(fromFile: string, spec: string): string | undefined {
    if (spec.startsWith('.')) return this.tryFile(path.resolve(path.dirname(fromFile), spec));

    const aliases = this.aliasesFor(path.dirname(fromFile));
    for (const p of aliases.patterns) {
      if (p.wildcard ? spec.startsWith(p.prefix) : spec === p.prefix) {
        const rest = p.wildcard ? spec.slice(p.prefix.length) : '';
        for (const t of p.targets) {
          const hit = this.tryFile(path.join(t, rest));
          if (hit) return hit;
        }
      }
    }
    if (aliases.baseUrl) {
      const hit = this.tryFile(path.join(aliases.baseUrl, spec));
      if (hit) return hit;
    }

    // Workspace package: "@acme/core" or "@acme/core/utils".
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const pkgDir = this.packages.get(name);
    if (pkgDir) {
      const sub = spec.slice(name.length).replace(/^\//, '');
      return (sub && (this.tryFile(path.join(pkgDir, sub)) ?? this.tryFile(path.join(pkgDir, 'src', sub)))) || pkgDir;
    }
    return undefined; // external library
  }

  private tryFile(base: string): string | undefined {
    const exact = this.files.get(base);
    if (exact) return exact;
    // "./foo.js" written for ESM but the source is foo.ts
    const noExt = base.replace(/\.(m|c)?jsx?$/, '');
    for (const ext of SOURCE_EXT) {
      const hit = this.files.get(noExt + ext);
      if (hit) return hit;
    }
    for (const ext of SOURCE_EXT) {
      const hit = this.files.get(path.join(base, 'index' + ext));
      if (hit) return hit;
    }
    return undefined;
  }

  /** Nearest tsconfig.json / jsconfig.json above a directory. */
  private aliasesFor(dir: string): Aliases {
    const cached = this.aliasCache.get(dir);
    if (cached) return cached;
    let result: Aliases = { patterns: [] };
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        result = readAliases(p);
        break;
      }
    }
    if (!result.patterns.length && !result.baseUrl) {
      const parent = path.dirname(dir);
      if (parent !== dir) result = this.aliasesFor(parent);
    }
    this.aliasCache.set(dir, result);
    return result;
  }
}

/** Files bigger than this are generated or bundled: huge files say nothing about structure. */
const MAX_FILE_BYTES = 1_500_000;

/** Re-read one file (after it changed on disk). */
export async function indexOne(p: string, resolver: Resolver): Promise<FileInfo | undefined> {
  try {
    const text = await fs.promises.readFile(p, 'utf8');
    if (text.length > MAX_FILE_BYTES) return undefined;
    return toFileInfo(p, text, resolver);
  } catch {
    return undefined;
  }
}

/**
 * Work left for after every file is read: C# `using` lines (namespaces must all be
 * declared first) and type references in languages where most dependencies need no
 * import (same package/namespace): "Name:line" pairs of capitalized identifiers.
 */
interface Deferred {
  info: FileInfo;
  specs: ImportSpec[];
  typeRefs?: string;
}

/** Languages linked by type references as well as imports. */
const TYPE_REF_LANGS = new Set(['java', 'kotlin', 'csharp', 'php']);
const MAX_TYPE_REFS = 40;

/** Capitalized identifiers and the line each first appears on, as one compact string. */
function typeRefs(text: string, own: Set<string>): string {
  const first = new Map<string, number>();
  for (const m of text.matchAll(/\b[A-Z][A-Za-z0-9_]{2,}\b/g)) if (!first.has(m[0]) && !own.has(m[0])) first.set(m[0], m.index!);
  if (!first.size) return '';
  const lineAt = lineIndexOf(text);
  return [...first].map(([n, off]) => `${n}:${lineAt(off)}`).join(' ');
}

function lineIndexOf(text: string): (offset: number) => number {
  let starts: number[] | undefined;
  return (offset) => {
    if (!starts) {
      starts = [0];
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
}

/** Link files to the files declaring the types they mention. Ambiguous names go to the nearest of a few declarers. */
function linkTypeRefs(index: Map<string, FileInfo>, deferred: Deferred[]) {
  const declarers = new Map<string, string[]>();
  for (const d of deferred) {
    for (const name of d.info.exports) {
      const list = declarers.get(name);
      if (list) list.push(d.info.path);
      else declarers.set(name, [d.info.path]);
    }
  }
  for (const d of deferred) {
    if (!d.typeRefs) continue;
    const seen = new Set(d.info.imports.map((i) => i.target));
    // A dependency on a folder (package/namespace) already covers the files in it.
    const covered = (f: string) => seen.has(f) || seen.has(path.dirname(f));
    let added = 0;
    for (const pair of d.typeRefs.split(' ')) {
      if (added >= MAX_TYPE_REFS) break;
      const colon = pair.lastIndexOf(':');
      const files = declarers.get(pair.slice(0, colon));
      if (!files || files.length > 3) continue;
      const target = files.length === 1 ? files[0] : nearest(d.info.path, files);
      if (target === d.info.path || covered(target) || !index.has(target)) continue;
      seen.add(target);
      d.info.imports.push({ target, line: Number(pair.slice(colon + 1)) });
      added++;
    }
  }
}

function nearest(from: string, candidates: string[]): string {
  let best = candidates[0];
  let bestLen = -1;
  for (const c of candidates) {
    let i = 0;
    while (i < c.length && i < from.length && c[i] === from[i]) i++;
    if (i > bestLen) {
      best = c;
      bestLen = i;
    }
  }
  return best;
}

function toFileInfo(p: string, text: string, resolver: Resolver, deferred?: Deferred[]): FileInfo {
  const lang = langOf(p);
  if (lang && lang !== 'js') {
    const scanned = scanSource(text, lang);
    const info: FileInfo = { path: p, lines: scanned.lines, imports: [], exports: scanned.exports.map(intern) };
    if (lang === 'csharp') resolver.declareNamespaces(p, (scanned.namespaces ?? []).map(intern));
    const copy = (s: ImportSpec): ImportSpec => ({ spec: intern(s.spec), line: s.line, ...(s.alts ? { alts: s.alts.map(intern) } : {}) });
    if (deferred && TYPE_REF_LANGS.has(lang)) {
      // C# usings wait for all namespaces; the others resolve now and add type references later.
      if (lang === 'csharp') deferred.push({ info, specs: scanned.specs.map(copy), typeRefs: typeRefs(text, new Set(info.exports)) });
      else {
        addImports(info, scanned.specs, resolver);
        deferred.push({ info, specs: [], typeRefs: typeRefs(text, new Set(info.exports)) });
      }
    } else addImports(info, scanned.specs, resolver);
    return info;
  }
  const parsed = parseSource(text);
  const imports: ImportRef[] = [];
  const seen = new Set<string>();
  for (const { spec, line } of parsed.specs) {
    const target = resolver.resolve(p, spec);
    if (target && target !== p && !seen.has(target)) {
      seen.add(target);
      imports.push({ target, line });
    }
  }
  const nest = parseNest(text);
  return {
    path: p,
    lines: parsed.lines,
    imports,
    exports: parsed.exports.map(intern),
    // A fresh copy: strings cut from the source text would keep the whole file in memory.
    ...(nest ? { nest: JSON.parse(JSON.stringify(nest)) as NestInfo } : {}),
  };
}

function addImports(info: FileInfo, specs: ImportSpec[], resolver: Resolver) {
  const seen = new Set(info.imports.map((i) => i.target));
  for (const s of specs) {
    const target = resolver.resolveSpec(info.path, s);
    // A folder target that contains the file itself (Go/C# package of this very file) isn't a dependency.
    if (!target || target === info.path || target === path.dirname(info.path) || seen.has(target)) continue;
    seen.add(target);
    info.imports.push({ target, line: s.line });
  }
}

/**
 * Regex matches are slices of the file's text, and V8 keeps the whole text alive
 * while a slice lives. Copying the few names we keep (and sharing repeats like
 * "default" or "Props") stops the index from holding every file in memory.
 */
const interned = new Map<string, string>();
function intern(s: string): string {
  let v = interned.get(s);
  if (v === undefined) {
    if (interned.size > 200_000) interned.clear();
    v = Buffer.from(s, 'utf8').toString('utf8');
    interned.set(v, v);
  }
  return v;
}

/** Read and parse files with bounded concurrency. */
export async function indexFiles(
  paths: string[],
  packages: Map<string, string>,
  opts: { concurrency?: number; signal?: AbortSignal; onProgress?: (done: number) => void; resolver?: Resolver } = {},
): Promise<Map<string, FileInfo>> {
  const resolver = opts.resolver ?? new Resolver(new Set(paths), packages);
  const out = new Map<string, FileInfo>();
  const deferred: Deferred[] = [];
  let next = 0;
  let done = 0;

  const worker = async () => {
    while (next < paths.length && !opts.signal?.aborted) {
      const p = paths[next++];
      try {
        const text = await fs.promises.readFile(p, 'utf8');
        if (text.length > MAX_FILE_BYTES) continue;
        out.set(p, toFileInfo(p, text, resolver, deferred));
      } catch {
        // unreadable file: skip
      }
      if (++done % 200 === 0) opts.onProgress?.(done);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 32 }, worker));
  for (const d of deferred) if (d.specs.length) addImports(d.info, d.specs, resolver);
  linkTypeRefs(out, deferred);
  return out;
}
