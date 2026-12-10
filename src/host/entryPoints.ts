import * as vscode from 'vscode';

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

const STOP_WORDS = new Set(['how', 'does', 'the', 'what', 'is', 'a', 'an', 'flow', 'work', 'works', 'working', 'of', 'in', 'and', 'for', 'to', 'show', 'me', 'my', 'system', 'when', 'where', 'happens', 'explain', 'code', 'feature', 'with', 'from', 'this', 'that', 'process', 'handled', 'handle']);

/** Common feature words and the identifiers they usually show up as. Used without a model. */
const SYNONYMS: [RegExp, string[]][] = [
  [/^(auth\w*|login|log-?in|signin|sign-?in|logout|session|jwt|token)$/, ['auth', 'login', 'signin', 'logout', 'session', 'token', 'jwt', 'password', 'authenticate', 'guard', 'strategy']],
  [/^(register\w*|signup|sign-?up|onboard\w*)$/, ['register', 'signup', 'createuser', 'onboard', 'invite']],
  [/^(pay\w*|checkout|billing|invoice\w*|subscri\w*|stripe)$/, ['pay', 'payment', 'checkout', 'charge', 'invoice', 'billing', 'subscription', 'stripe']],
  [/^(upload\w*|file\w*|storage|attach\w*)$/, ['upload', 'file', 'storage', 'attachment', 'bucket', 's3', 'multipart']],
  [/^(email\w*|mail\w*|notif\w*)$/, ['email', 'mail', 'notify', 'notification', 'send']],
  [/^(permission\w*|role\w*|rbac|access|authori\w*)$/, ['permission', 'role', 'rbac', 'policy', 'guard', 'authorize', 'access']],
  [/^(password|reset|forgot)$/, ['password', 'reset', 'forgot', 'otp', 'verify']],
  [/^(search\w*|filter\w*|query)$/, ['search', 'filter', 'query', 'find']],
  [/^(order\w*|cart|purchase\w*)$/, ['order', 'cart', 'checkout', 'purchase']],
];

/** Split a free-text question into identifier-ish search terms, expanded with common synonyms. */
export function keywordsFromQuery(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w));
  const out = new Set<string>();
  for (const w of words) {
    out.add(w.replace(/-/g, ''));
    // "authentication" also finds "authenticate", "validation" finds "validate".
    if (w.length > 7) out.add(w.slice(0, 6));
    for (const [re, syns] of SYNONYMS) if (re.test(w)) syns.forEach((x) => out.add(x));
  }
  return [...out];
}

const TRUE_CALLABLE = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);

/** Does this variable/property declaration hold a function? */
async function holdsFunction(s: vscode.SymbolInformation): Promise<boolean> {
  try {
    const doc = await vscode.workspace.openTextDocument(s.location.uri);
    const head = doc.getText(s.location.range).slice(0, 300);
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
      // Best single match, not a sum: a name hit by several synonyms isn't more relevant.
      let score = 0;
      for (const k of keywords) {
        const kw = k.toLowerCase();
        const m = name === kw ? 3 : name.includes(kw) ? 2 : haystack.includes(kw) ? 1 : 0;
        if (m > score) score = m;
      }
      if (score === 0) continue;
      // Variables and properties only count when they hold a function (`const login = async () => …`),
      // never locals like `const token = …` inside another function.
      if (!TRUE_CALLABLE.has(s.kind) && !(await holdsFunction(s))) continue;
      // Functions and methods are better entry points than variables/properties.
      if (s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method) score += 0.5;
      // Prefer where the flow starts (controllers, routes, handlers) over the helpers they call.
      if (ENTRY_LIKE.test(uri.path) || ENTRY_LIKE.test(s.containerName) || /(Handler|Controller|Resolver)$/.test(symbolName(s))) score += 1.5;
      byKey.set(key, { symbol: s, score });
    }
  }

  return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
