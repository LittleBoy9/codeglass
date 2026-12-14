// Per-language import and declaration scanning for the codebase map. Regex and light
// line scanning only (no parsers), like the JS/TS scanner in indexer.ts. Specs come back
// tagged with how to resolve them; Resolver (indexer.ts) turns them into files or folders.
// Plain Node: no vscode import.

export type Lang = 'js' | 'py' | 'java' | 'kotlin' | 'csharp' | 'go' | 'rust' | 'php' | 'ruby' | 'c';

const EXT_LANG: Record<string, Lang> = {
  '.ts': 'js', '.tsx': 'js', '.mts': 'js', '.cts': 'js', '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.py': 'py',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.go': 'go',
  '.rs': 'rust',
  '.php': 'php',
  '.rb': 'ruby',
  '.c': 'c', '.h': 'c', '.cc': 'c', '.cpp': 'c', '.cxx': 'c', '.hpp': 'c', '.hh': 'c', '.hxx': 'c',
};

export const SOURCE_EXT = Object.keys(EXT_LANG);
export const SOURCE_GLOB = `**/*.{${SOURCE_EXT.map((e) => e.slice(1)).join(',')}}`;

export function langOf(file: string): Lang | undefined {
  const dot = file.lastIndexOf('.');
  return dot < 0 ? undefined : EXT_LANG[file.slice(dot).toLowerCase()];
}

/**
 * One import. `spec` is tagged by kind: "js:./a", "py:..pkg.mod", "jvm:a.b.C", "jvm*:a.b",
 * "ns:A.B" (C# namespace), "go:github.com/x/y", "mod:foo" / "use:crate::a::b" (Rust),
 * "php:App\\Models\\User", "file:x.php" (PHP/Ruby/C relative file), "req:x/y" (Ruby require).
 * `alts` are fallbacks tried in order when `spec` doesn't resolve.
 */
export interface ImportSpec {
  spec: string;
  line: number;
  alts?: string[];
}

export interface Scanned {
  specs: ImportSpec[];
  /** Main declared names, for describing what a file defines. */
  exports: string[];
  lines: number;
  /** C#: namespaces this file declares. */
  namespaces?: string[];
}

/** 0-based line of a character offset, by binary search over line starts. */
export function lineIndex(text: string): { lineOf: (offset: number) => number; count: number } {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return {
    count: starts.length,
    lineOf: (offset) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },
  };
}

const uniq = (names: string[], max = 15) => [...new Set(names.filter(Boolean))].slice(0, max);

/** Names matched by `re` (first non-empty capture group of each match). */
function names(text: string, re: RegExp, skip?: (n: string) => boolean): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(re)) {
    const n = m.slice(1).find((g) => g);
    if (n && !skip?.(n)) out.push(n);
    if (out.length > 40) break;
  }
  return uniq(out);
}

/** Scan a non-JS file. (JS/TS is handled by parseSource in indexer.ts.) */
export function scanSource(text: string, lang: Exclude<Lang, 'js'>): Scanned {
  const { lineOf, count } = lineIndex(text);
  const specs: ImportSpec[] = [];
  const add = (spec: string, offset: number, alts?: string[]) => specs.push({ spec, line: lineOf(offset), ...(alts?.length ? { alts } : {}) });
  let exports: string[] = [];
  let namespaces: string[] | undefined;

  switch (lang) {
    case 'py': {
      // from .a.b import (c, d as e)   /   from x import y   /   import a.b.c as d, e
      for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm)) {
        const mod = m[1];
        if (mod === '__future__') continue;
        const imported = m[2].replace(/[()\\]/g, ' ').split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter((s) => /^\w+$/.test(s));
        const join = (n: string) => (mod.endsWith('.') ? mod + n : `${mod}.${n}`);
        // Each name may be a submodule (from pkg import mod) or a name defined in the module.
        if (imported.length && imported.length <= 12) for (const n of imported) add(`py:${join(n)}`, m.index!, [`py:${mod}`]);
        else add(`py:${mod}`, m.index!);
      }
      for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#;]+)/gm)) {
        for (const part of m[1].split(',')) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim();
          if (!/^[\w.]+$/.test(mod)) continue;
          const segs = mod.split('.');
          add(`py:${mod}`, m.index!, segs.slice(1).map((_, i) => `py:${segs.slice(0, segs.length - 1 - i).join('.')}`));
        }
      }
      exports = names(text, /^(?:async[ \t]+)?def[ \t]+([A-Za-z]\w*)|^class[ \t]+([A-Za-z]\w*)/gm);
      break;
    }
    case 'java':
    case 'kotlin': {
      for (const m of text.matchAll(/^[ \t]*import[ \t]+(static[ \t]+)?(\w+(?:\.\w+)*)(\.\*)?[ \t]*(?:as[ \t]+\w+)?[ \t]*;?/gm)) {
        const name = m[2];
        if (m[3]) {
          add(`jvm*:${name}`, m.index!, [`jvm:${name}`]);
          continue;
        }
        const segs = name.split('.');
        // a.b.C, or a.b.C.member (static import, nested class, Kotlin top-level function)
        const alts = [`jvm:${segs.slice(0, -1).join('.')}`, `jvm*:${segs.slice(0, -1).join('.')}`];
        if (segs.length > 3) alts.push(`jvm:${segs.slice(0, -2).join('.')}`);
        add(`jvm:${name}`, m.index!, alts);
      }
      exports = names(
        text,
        lang === 'java'
          ? /\b(?:class|interface|enum|record|@interface)[ \t]+([A-Z]\w*)/g
          : /\b(?:class|interface|object|enum[ \t]+class)[ \t]+([A-Z]\w*)|^fun[ \t]+(?:<[^>]*>[ \t]*)?(?:[\w.]+\.)?([a-zA-Z]\w*)/gm,
      );
      break;
    }
    case 'csharp': {
      for (const m of text.matchAll(/^[ \t]*(?:global[ \t]+)?using[ \t]+(?:static[ \t]+)?(?:\w+[ \t]*=[ \t]*)?([A-Z_][\w.]*)(?:<[^;]*>)?[ \t]*;/gm)) {
        const name = m[1];
        const segs = name.split('.');
        // `using static A.B.Class;` and aliases point at a type: its namespace is one segment up.
        add(`ns:${name}`, m.index!, segs.length > 1 ? [`ns:${segs.slice(0, -1).join('.')}`] : undefined);
      }
      namespaces = uniq([...text.matchAll(/^[ \t]*namespace[ \t]+([\w.]+)/gm)].map((m) => m[1]), 8);
      exports = names(text, /\b(?:class|interface|struct|enum|record)[ \t]+([A-Z]\w*)/g);
      break;
    }
    case 'go': {
      for (const m of text.matchAll(/^import[ \t]*(?:[\w.]+[ \t]+)?"([^"]+)"/gm)) add(`go:${m[1]}`, m.index!);
      for (const m of text.matchAll(/^import[ \t]*\(([\s\S]*?)\)/gm)) {
        const base = m.index! + m[0].indexOf('(') + 1;
        for (const q of m[1].matchAll(/"([^"]+)"/g)) add(`go:${q[1]}`, base + q.index!);
      }
      exports = names(text, /^func[ \t]+(?:\([^)]*\)[ \t]*)?([A-Z]\w*)|^type[ \t]+([A-Z]\w*)/gm);
      break;
    }
    case 'rust': {
      for (const m of text.matchAll(/^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+(\w+)[ \t]*;/gm)) add(`mod:${m[1]}`, m.index!);
      for (const m of text.matchAll(/^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use[ \t]+([^;]+);/gm)) {
        for (const p of expandRustUse(m[1].replace(/\s+as\s+\w+/g, '').replace(/\s+/g, ''))) {
          const segs = p.split('::');
          // crate::a::b::Item → try the longest module path first, down to the crate root (lib.rs).
          add(`use:${p}`, m.index!, segs.slice(1).map((_, i) => `use:${segs.slice(0, segs.length - 1 - i).join('::')}`));
        }
      }
      exports = names(text, /\bpub(?:\([^)]*\))?[ \t]+(?:async[ \t]+|unsafe[ \t]+|const[ \t]+)*(?:fn|struct|enum|trait|type|union)[ \t]+([A-Za-z_]\w*)/g);
      break;
    }
    case 'php': {
      for (const m of text.matchAll(/^[ \t]*use[ \t]+(?:function[ \t]+|const[ \t]+)?([^;]+);/gm)) {
        for (const p of expandPhpUse(m[1].replace(/\s+as\s+\w+/g, '').replace(/\s+/g, ''))) {
          if (p.includes('\\')) add(`php:${p.replace(/^\\/, '')}`, m.index!);
        }
      }
      for (const m of text.matchAll(/\b(?:require|include)(?:_once)?[\s(]*(?:__DIR__[\s.]*)?['"]([^'"]+\.php)['"]/g)) {
        add(`file:${m[1].replace(/^\//, './')}`, m.index!);
      }
      exports = names(text, /^[ \t]*(?:final[ \t]+|abstract[ \t]+|readonly[ \t]+)*(?:class|interface|trait|enum)[ \t]+([A-Za-z_]\w*)|^function[ \t]+([A-Za-z_]\w*)/gm);
      break;
    }
    case 'ruby': {
      for (const m of text.matchAll(/^[ \t]*require_relative[ \t(]+['"]([^'"]+)['"]/gm)) add(`file:${withExt(m[1], '.rb')}`, m.index!);
      for (const m of text.matchAll(/^[ \t]*(?:require|load)[ \t(]+['"]([^'"]+)['"]/gm)) add(`req:${withExt(m[1], '.rb')}`, m.index!);
      exports = names(text, /^[ \t]*(?:class|module)[ \t]+([A-Z][\w:]*)/gm);
      break;
    }
    case 'c': {
      for (const m of text.matchAll(/^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gm)) add(`file:${m[1]}`, m.index!, [`inc:${m[1]}`]);
      exports = names(
        text,
        /^(?:class|struct)[ \t]+([A-Za-z_]\w*)[ \t]*(?:final[ \t]*)?[:{]|^(?:[\w:<>,*&]+[ \t]+)+\**([A-Za-z_]\w*)[ \t]*\([^;{)]*\)[ \t]*(?:const[ \t]*)?\{/gm,
        (n) => /^(if|for|while|switch|return|else|sizeof)$/.test(n),
      );
      break;
    }
  }
  return { specs, exports, lines: count, ...(namespaces?.length ? { namespaces } : {}) };
}

const withExt = (p: string, ext: string) => (p.endsWith(ext) ? p : p + ext);

/** `crate::a::{b, c::{D, E}}` → crate::a::b, crate::a::c::D, crate::a::c::E. Paths not rooted in a crate keyword stay as written. */
export function expandRustUse(use: string): string[] {
  const out: string[] = [];
  const walk = (prefix: string, s: string) => {
    const brace = s.indexOf('{');
    if (brace < 0) {
      const p = (prefix + s).replace(/::(?:self|\*)$/, '');
      if (p) out.push(p);
      return;
    }
    const head = prefix + s.slice(0, brace);
    const inner = s.slice(brace + 1, s.lastIndexOf('}'));
    // split inner on top-level commas
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= inner.length; i++) {
      const c = inner[i];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if ((c === ',' || i === inner.length) && depth === 0) {
        const item = inner.slice(start, i);
        if (item === 'self') out.push(head.replace(/::$/, ''));
        else if (item) walk(head, item);
        start = i + 1;
      }
    }
  };
  walk('', use.replace(/^::/, ''));
  return out.slice(0, 30);
}

/** `App\{Models\User, Http\Kernel}` → App\Models\User, App\Http\Kernel. */
export function expandPhpUse(use: string): string[] {
  const brace = use.indexOf('{');
  if (brace < 0) return use.split(',').filter(Boolean);
  const head = use.slice(0, brace);
  return use
    .slice(brace + 1, use.lastIndexOf('}'))
    .split(',')
    .filter(Boolean)
    .map((s) => head + s);
}

// ---------------------------------------------------------------------------
// Project manifests: named roots that imports can point into.

/**
 * Roots declared by a manifest file, as [key, directory] pairs:
 * package.json "name" → "@acme/core"; go.mod → "go:github.com/x/y"; Cargo.toml → "crate:my_crate";
 * composer.json PSR-4 → "psr4:App\\" (directory may be a subfolder).
 */
export function readManifest(file: string, text: string, dir: string, join: (...p: string[]) => string): [string, string][] {
  const name = file.split(/[\\/]/).pop();
  try {
    if (name === 'package.json') {
      const n = (JSON.parse(text) as { name?: unknown }).name;
      return typeof n === 'string' && n ? [[n, dir]] : [];
    }
    if (name === 'go.mod') {
      const m = /^module[ \t]+(\S+)/m.exec(text);
      return m ? [[`go:${m[1]}`, dir]] : [];
    }
    if (name === 'Cargo.toml') {
      const m = /\[package\][^[]*?\bname[ \t]*=[ \t]*"([^"]+)"/.exec(text);
      return m ? [[`crate:${m[1].replace(/-/g, '_')}`, dir]] : [];
    }
    if (name === 'composer.json') {
      const json = JSON.parse(text) as { autoload?: { 'psr-4'?: Record<string, string | string[]> }; 'autoload-dev'?: { 'psr-4'?: Record<string, string | string[]> } };
      const out: [string, string][] = [];
      for (const section of [json.autoload, json['autoload-dev']]) {
        for (const [prefix, dirs] of Object.entries(section?.['psr-4'] ?? {})) {
          for (const d of Array.isArray(dirs) ? dirs : [dirs]) out.push([`psr4:${prefix}`, join(dir, d)]);
        }
      }
      return out;
    }
  } catch {
    // malformed manifest: ignore
  }
  return [];
}

export const MANIFEST_GLOB = '**/{package.json,go.mod,Cargo.toml,composer.json}';

/**
 * Is this the text of a declaration without a body: an interface or abstract method,
 * a trait method, or a Go interface method? Those are where a flow should hop to the
 * implementations. Python and Ruby have no such syntax, so always false there.
 */
export function isBodyless(text: string, file: string): boolean {
  const lang = langOf(file);
  const t = text.trim();
  switch (lang) {
    case 'py':
    case 'ruby':
    case undefined:
      return false;
    case 'go':
      // Interface methods are bare signatures; every func has a body.
      return !t.includes('{') && !/^func\b/.test(t);
    case 'kotlin':
      return !t.includes('{') && !t.includes('=');
    default:
      // JS/TS, Java, C#, PHP, Rust, C/C++: `foo(): T;` / `void foo();` / `fn foo(&self);`
      return !t.includes('{') && !t.includes('=>') && (lang === 'js' || t.endsWith(';') || !t.includes('('));
  }
}

/**
 * Third-party or generated code inside the workspace: dependencies (node_modules, Python
 * virtualenvs and site-packages, vendored PHP/Go/Ruby gems, Rust/JVM build output) and
 * type stubs. Shown as library boxes in flows, not followed. Paths use forward slashes.
 */
export const LIBRARY_PATH = /\/(node_modules|site-packages|dist-packages|\.venv|venv|\.tox|vendor|\.bundle|target|\.gradle|bower_components|Pods)\/|\.pyi$/;

/** Language runtime typings whose calls are noise in a flow (Array.map, console.log, print…). */
export const RUNTIME_NOISE = /\/typescript\/lib\/lib\.[^/]*\.d\.ts$|\/node_modules\/@types\/(node|react|react-dom)\/|\/typeshed[^/]*\/stdlib\/|\/builtins\.pyi$/;

/** Test files, skipped when looking for where a feature starts. */
export const TEST_PATH = /(\/(__tests__|tests?|spec|specs|testing)\/|\.(test|spec)\.[jt]sx?$|\/test_[^/]*\.py$|_test\.(py|go)$|(Tests?|Spec)\.(java|kt|cs)$|_spec\.rb$|_test\.rb$|Test\.php$)/;

/**
 * A language server's symbol name as a plain name: "login()" (VS Code 1.95 TS),
 * "processCreationForm(Owner, BindingResult) : String" (Java), "Place<T>(Cmd)" (C#)
 * → "login", "processCreationForm", "Place". Go receivers like "(*Server).Start" stay.
 */
export function cleanSymbolName(name: string): string {
  const cut = name.replace(/\s*:\s*[^():]*$/, '');
  const paren = cut.indexOf('(', 1);
  const base = paren > 0 && !cut.startsWith('(') ? cut.slice(0, paren) : cut;
  return base.replace(/<[^<>]*>$/, '').trim() || name;
}
