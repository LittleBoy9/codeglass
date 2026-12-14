import * as vscode from 'vscode';
import { nameQuality, scoreTerms, type SearchTerms } from '../shared/keywords';
import { EXCLUDE_GLOB } from './indexer';
import { ask } from './languageServer';
import { cleanSymbolName, LIBRARY_PATH, TEST_PATH } from './langs';
import { readSource } from './source';

export interface Candidate {
  symbol: vscode.SymbolInformation;
  score: number;
  /** Set when this candidate is a NestJS route handler. */
  route?: import('./codebaseIndex').RouteRef;
}

const CALLABLE = new Set([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Variable, // `const login = async () => …`
  vscode.SymbolKind.Constant,
  vscode.SymbolKind.Property, // `login: async () => …` in object literals
]);

const SKIP_PATH = /\/(dist|build|out|coverage|\.next|\.git)\/|\.d\.ts$/;
const skip = (p: string) => SKIP_PATH.test(p) || LIBRARY_PATH.test(p) || TEST_PATH.test(p);

/** One file per language family: opening it starts that language's extension and server. */
const WARM_UP_GLOBS = ['**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', '**/*.py', '**/*.{java,kt}', '**/*.cs', '**/*.go', '**/*.rs', '**/*.php', '**/*.rb', '**/*.{c,cc,cpp,cxx,h,hpp}'];

/** Some VS Code versions report function symbols as `login()`; strip that. */
export const symbolName = (s: vscode.SymbolInformation) => cleanSymbolName(s.name);

const TRUE_CALLABLE = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);

/** Does this variable/property declaration hold a function? */
async function holdsFunction(s: vscode.SymbolInformation): Promise<boolean> {
  try {
    const src = await readSource(s.location.uri);
    const head = src.get(s.location.range).slice(0, 300);
    const afterName = head.slice(head.indexOf(symbolName(s)) + symbolName(s).length);
    // `= async (a) =>`, `= function`, `= x =>`, and wrapped handlers like `= useCallback(async () =>`.
    return /^\s*(:[^=]*)?[=:]\s*([\w.]+\(\s*)?(async\s+)?(function\b|\([^)]*\)\s*(:[^=]*)?=>|\w+\s*=>)/.test(afterName);
  } catch {
    return false;
  }
}

/** Names and paths that usually mark where a request or user action enters the code. */
const ENTRY_LIKE = /(controller|route|router|handler|resolver|endpoint|api\/|pages\/|app\/.*\/(page|route)\.|actions?\.|gateway|listener|views?\.py|\/views\/|urls\.py|\/cmd\/|main\.(go|rs|py)$|consumer|command)/i;

/**
 * Workspace symbol search through the TS language server. tsserver only answers
 * once it has loaded a project, which happens when a TS/JS file is open, so open
 * one in the background if the first search comes back empty.
 */
async function searchSymbols(keyword: string): Promise<vscode.SymbolInformation[]> {
  return (await ask<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', keyword)) ?? [];
}

async function warmUpLanguageServer(): Promise<void> {
  const found = await Promise.all(WARM_UP_GLOBS.map((g) => vscode.workspace.findFiles(g, EXCLUDE_GLOB, 1).then((r) => r[0], () => undefined)));
  await Promise.all(found.filter((u): u is vscode.Uri => !!u).map((u) => Promise.resolve(vscode.workspace.openTextDocument(u)).catch(() => undefined)));
  // Give freshly started language servers a moment to index before searching again.
  await new Promise((r) => setTimeout(r, 1500));
}

/**
 * Terms to send to the workspace symbol search. Its matching is fuzzy, so the shortest
 * form of each typed word ("album" for "albums") also finds the longer ones.
 * Each search costs tsserver real time on a big repo, so keep the list short.
 */
export function symbolQueries(t: SearchTerms): string[] {
  // Shortest form with at least 4 letters ("save", not "sav"): 3-letter fuzzy searches match almost everything.
  const own = t.words.map((forms) => {
    const sorted = [...forms].sort((a, b) => a.length - b.length);
    return sorted.find((f) => f.length >= 4) ?? sorted[0];
  });
  return [...new Set([...own, ...t.related])].slice(0, 16);
}

/**
 * A few searches at a time: each one makes tsserver scan every symbol in the project,
 * and sixteen at once on a big repo just queue up behind each other.
 */
async function searchAll(keywords: string[]): Promise<vscode.SymbolInformation[][]> {
  const out: vscode.SymbolInformation[][] = new Array(keywords.length);
  let next = 0;
  const worker = async () => {
    while (next < keywords.length) {
      const i = next++;
      out[i] = await searchSymbols(keywords[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, keywords.length) }, worker));
  return out;
}

export async function findCandidates(terms: SearchTerms, limit = 50): Promise<Candidate[]> {
  const keywords = symbolQueries(terms);
  if (!keywords.length) return [];

  let results = await searchAll(keywords);
  if (results.every((r) => r.length === 0)) {
    await warmUpLanguageServer();
    results = await searchAll(keywords);
  }

  const inWorkspace = (uri: vscode.Uri) => uri.scheme === 'file' && !skip(uri.path) && !!vscode.workspace.getWorkspaceFolder(uri);
  // Some servers (Java's) return only types from a workspace search. Expand the best
  // matching types into their methods, so "how are owners created" reaches
  // OwnerController.processCreationForm.
  const types = results
    .flat()
    .filter((s) => TYPE_KINDS.has(s.kind) && !TEST_NAME.test(symbolName(s)) && inWorkspace(s.location.uri))
    .map((s) => ({ s, score: scoreTerms(terms, nameQuality(symbolName(s), `${s.containerName} ${s.location.uri.path}`)) }))
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_TYPE_EXPANSIONS);
  if (types.length) results = [...results, await Promise.all(types.map(({ s }) => methodsOf(s))).then((m) => m.flat())];
  // And the functions in files named after the question's words (search.rs, OrderService.cs…):
  // free functions never show up in a types-only search.
  results = [...results, await fileNamedCandidates(terms)];

  const byKey = new Map<string, Candidate>();
  for (const symbols of results) {
    for (const s of symbols) {
      if (!CALLABLE.has(s.kind)) continue;
      const uri = s.location.uri;
      if (!inWorkspace(uri) || TEST_NAME.test(symbolName(s)) || isTestContainer(s.containerName)) continue;
      const key = `${uri.toString()}#${s.location.range.start.line}`;
      if (byKey.has(key)) continue;

      const name = symbolName(s);
      let score = scoreTerms(terms, nameQuality(name, `${s.containerName} ${uri.path}`));
      if (score === 0) continue;
      // Functions and methods are better entry points than variables/properties.
      if (s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method) score += 0.5;
      // Prefer where the flow starts (controllers, routes, handlers) over the helpers they call.
      if (ENTRY_LIKE.test(uri.path) || ENTRY_LIKE.test(s.containerName) || /(Handler|Controller|Resolver)$/.test(symbolName(s))) score += 1.5;
      byKey.set(key, { symbol: s, score });
    }
  }

  // Variables and properties only count when they hold a function (`const login = async () => …`),
  // never locals like `const token = …`. Checking means reading the file, so check best-first
  // and stop early: on a big repo a keyword can match thousands of variables.
  const out: Candidate[] = [];
  let checks = 0;
  for (const c of [...byKey.values()].sort((a, b) => b.score - a.score)) {
    if (out.length >= limit) break;
    if (!TRUE_CALLABLE.has(c.symbol.kind)) {
      if (checks >= MAX_VARIABLE_CHECKS) continue;
      checks++;
      if (!(await holdsFunction(c.symbol))) continue;
    } else if (out.length < 10 && (await isTestFunction(c.symbol))) continue;
    out.push(c);
  }
  return out;
}

const TYPE_KINDS = new Set([vscode.SymbolKind.Class, vscode.SymbolKind.Interface, vscode.SymbolKind.Struct, vscode.SymbolKind.Module, vscode.SymbolKind.Object]);
/** Most matching types whose methods are listed per search (one outline request each). */
const MAX_TYPE_EXPANSIONS = 8;

/** Inline test modules and test functions (Rust `mod tests`, `test_*`), never where a feature starts. */
const TEST_NAME = /^(tests?|test_\w*|\w*_tests?)$/;
const FN_KINDS = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);
const CONTAINER_KINDS = new Set([vscode.SymbolKind.Class, vscode.SymbolKind.Struct, vscode.SymbolKind.Interface, vscode.SymbolKind.Object, vscode.SymbolKind.Enum, vscode.SymbolKind.Namespace, vscode.SymbolKind.Module, vscode.SymbolKind.Package]);

/** A container path like "walk::tests" or "app.tests.TestLogin" that is a test module. */
const isTestContainer = (c: string) => c.split(/::|\.|\//).some((seg) => TEST_NAME.test(seg) || /^Test[A-Z]|Tests?$/.test(seg));

/** "impl Display for Order" / "impl<T> Repo<T>" → "Order" / "Repo". */
const implTarget = (name: string) => cleanSymbolName(name.replace(/^impl\b(<[^>]*>)?\s*/, '').replace(/^.*\s+for\s+/, ''));

/** Every function and method in an outline, with its type as container; test modules skipped. */
function outlineFunctions(uri: vscode.Uri, list: vscode.DocumentSymbol[], container = '', depth = 0, out: vscode.SymbolInformation[] = []): vscode.SymbolInformation[] {
  for (const d of list) {
    if (out.length > 300 || depth > 6) break;
    const name = cleanSymbolName(d.name);
    if (FN_KINDS.has(d.kind)) out.push(new vscode.SymbolInformation(d.name, d.kind, container, new vscode.Location(uri, d.range)));
    else if ((CONTAINER_KINDS.has(d.kind) || /^impl\b/.test(d.name)) && !TEST_NAME.test(name)) {
      const owner = /^impl\b/.test(d.name) ? implTarget(d.name) : d.kind === vscode.SymbolKind.Namespace || d.kind === vscode.SymbolKind.Package ? container : name;
      outlineFunctions(uri, d.children, owner, depth + 1, out);
    }
  }
  return out;
}

/** The methods of a type found by workspace search: its own children, plus Rust `impl` blocks for it. */
async function methodsOf(type: vscode.SymbolInformation): Promise<vscode.SymbolInformation[]> {
  const { uri } = type.location;
  const outline = (await ask<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', uri)) ?? [];
  const typeName = symbolName(type);
  return outlineFunctions(uri, outline).filter((f) => f.containerName === typeName);
}

/** Most files, named after the question's words, whose outline is read per search. */
const MAX_NAMED_FILES = 6;
const SOURCE_EXTS = '{ts,tsx,js,jsx,py,java,kt,cs,go,rs,php,rb,c,cc,cpp,h,hpp}';

async function fileNamedCandidates(terms: SearchTerms): Promise<vscode.SymbolInformation[]> {
  const words = terms.words.map((forms) => [...forms].sort((a, b) => a.length - b.length).find((f) => f.length >= 4)).filter((w): w is string => !!w).slice(0, 3);
  if (!words.length) return [];
  const cap = (w: string) => w[0].toUpperCase() + w.slice(1);
  const found = await Promise.all(
    words.map((w) => Promise.resolve(vscode.workspace.findFiles(`**/*{${w},${cap(w)}}*.${SOURCE_EXTS}`, EXCLUDE_GLOB, 20)).catch(() => [] as vscode.Uri[])),
  );
  const files = [...new Map(found.flat().filter((u) => !skip(u.path)).map((u) => [u.toString(), u])).values()].slice(0, MAX_NAMED_FILES);
  const outlines = await Promise.all(files.map(async (u) => outlineFunctions(u, (await ask<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', u)) ?? [])));
  return outlines.flat();
}

/** A function marked as a test by an attribute just above it: #[test], @Test, [Fact], [Test], [TestMethod]. */
async function isTestFunction(s: vscode.SymbolInformation): Promise<boolean> {
  try {
    const src = await readSource(s.location.uri);
    const start = s.location.range.start.line;
    const above = src.lines.slice(Math.max(0, start - 4), start + 1).join('\n');
    return /#\[(\w+::)?test\b|@(Test|ParameterizedTest)\b|\[(Fact|Theory|Test|TestMethod|TestCase)\b/.test(above);
  } catch {
    return false;
  }
}

/** Most variable/property declarations read from disk per search. */
const MAX_VARIABLE_CHECKS = 80;
