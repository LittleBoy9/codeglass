import * as vscode from 'vscode';
import { ask } from './languageServer';
import { nameQuality, scoreTerms, type SearchTerms } from '../shared/keywords';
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

const SKIP_PATH = /\/(node_modules|dist|build|out|coverage|\.next|\.git)\/|\.d\.ts$|\.(test|spec)\.[jt]sx?$|\/__tests__\//;

const JS_TS = '**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}';

/** Some VS Code versions report function symbols as `login()`; strip that. */
export const symbolName = (s: vscode.SymbolInformation) => s.name.replace(/\(\)$/, '');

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
const ENTRY_LIKE = /(controller|route|router|handler|resolver|endpoint|api\/|pages\/|app\/.*\/(page|route)\.|actions?\.|gateway|listener)/i;

/**
 * Workspace symbol search through the TS language server. tsserver only answers
 * once it has loaded a project, which happens when a TS/JS file is open, so open
 * one in the background if the first search comes back empty.
 */
async function searchSymbols(keyword: string): Promise<vscode.SymbolInformation[]> {
  return (await ask<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', keyword)) ?? [];
}

async function warmUpLanguageServer(): Promise<void> {
  const [file] = await vscode.workspace.findFiles(JS_TS, '**/node_modules/**', 1);
  if (file) await vscode.workspace.openTextDocument(file);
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

  const byKey = new Map<string, Candidate>();
  for (const symbols of results) {
    for (const s of symbols) {
      if (!CALLABLE.has(s.kind)) continue;
      const uri = s.location.uri;
      if (uri.scheme !== 'file' || SKIP_PATH.test(uri.path) || !vscode.workspace.getWorkspaceFolder(uri)) continue;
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
    }
    out.push(c);
  }
  return out;
}

/** Most variable/property declarations read from disk per search. */
const MAX_VARIABLE_CHECKS = 80;
