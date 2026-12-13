// Lightweight codebase index: for every JS/TS file, its size, its imports and its
// exported names. Reads only text with regexes (no parser, no type checker), so it
// scales to very large repos. No vscode import, so it can be tested with plain Node.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseNest, type NestInfo } from './nest.ts';

export interface ImportRef {
  /** Resolved absolute file path, or a package directory for workspace packages. */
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

export const SOURCE_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
export const SOURCE_GLOB = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
export const EXCLUDED_DIRS = ['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.git', '.cache', 'vendor', 'tmp', '.svelte-kit', '.output', '.vercel', '.yarn', 'bower_components'];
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
    if (!this.files.has(p)) this.files.set(p, p);
  }

  removeFile(p: string) {
    this.files.delete(p);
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

function toFileInfo(p: string, text: string, resolver: Resolver): FileInfo {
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
  let next = 0;
  let done = 0;

  const worker = async () => {
    while (next < paths.length && !opts.signal?.aborted) {
      const p = paths[next++];
      try {
        const text = await fs.promises.readFile(p, 'utf8');
        if (text.length > MAX_FILE_BYTES) continue;
        out.set(p, toFileInfo(p, text, resolver));
      } catch {
        // unreadable file: skip
      }
      if (++done % 200 === 0) opts.onProgress?.(done);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 32 }, worker));
  return out;
}
