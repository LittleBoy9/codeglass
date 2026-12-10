import * as vscode from 'vscode';

export interface Candidate {
  symbol: vscode.SymbolInformation;
  score: number;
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

/** Split a free-text question into identifier-ish search terms. Used when no model is available. */
export function keywordsFromQuery(query: string): string[] {
  const stop = new Set(['how', 'does', 'the', 'what', 'is', 'a', 'an', 'flow', 'work', 'works', 'of', 'in', 'and', 'for', 'to', 'show', 'me', 'my', 'system']);
  return [...new Set(query.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2 && !stop.has(w)))];
}

/**
 * Workspace symbol search through the TS language server. tsserver only answers
 * once it has loaded a project, which happens when a TS/JS file is open, so open
 * one in the background if the first search comes back empty.
 */
async function searchSymbols(keyword: string): Promise<vscode.SymbolInformation[]> {
  return (
    (await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
      'vscode.executeWorkspaceSymbolProvider',
      keyword,
    )) ?? []
  );
}

async function warmUpLanguageServer(): Promise<void> {
  const [file] = await vscode.workspace.findFiles(JS_TS, '**/node_modules/**', 1);
  if (file) await vscode.workspace.openTextDocument(file);
}

export async function findCandidates(keywords: string[], limit = 50): Promise<Candidate[]> {
  if (!keywords.length) return [];

  let results = await Promise.all(keywords.map(searchSymbols));
  if (results.every((r) => r.length === 0)) {
    await warmUpLanguageServer();
    results = await Promise.all(keywords.map(searchSymbols));
  }

  const byKey = new Map<string, Candidate>();
  for (const symbols of results) {
    for (const s of symbols) {
      if (!CALLABLE.has(s.kind)) continue;
      const uri = s.location.uri;
      if (uri.scheme !== 'file' || SKIP_PATH.test(uri.path) || !vscode.workspace.getWorkspaceFolder(uri)) continue;
      const key = `${uri.toString()}#${s.location.range.start.line}`;
      if (byKey.has(key)) continue;

      const name = symbolName(s).toLowerCase();
      const haystack = `${name} ${s.containerName.toLowerCase()} ${uri.path.toLowerCase()}`;
      let score = 0;
      for (const k of keywords) {
        const kw = k.toLowerCase();
        if (name === kw) score += 3;
        else if (name.includes(kw)) score += 2;
        else if (haystack.includes(kw)) score += 1;
      }
      // Functions and methods are better entry points than variables/properties.
      if (s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method) score += 0.5;
      byKey.set(key, { symbol: s, score });
    }
  }

  return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
