// The tools CodeGlass offers AI agents over MCP. Each returns compact text with file:line
// references, built from the same graph the user sees. They never call a language model:
// the agent asking is the AI, so answers are offline, fast and cost nothing extra.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { renderFlow, renderOverview } from '../shared/agentText';
import type { FlowGraph } from '../shared/types';
import type { CodebaseIndex } from './codebaseIndex';
import { symbolName, type Candidate } from './entryPoints';
import type { Navigator } from './explore';
import { explainFeature, flowFromCandidate, flowFromPosition, rankEntryPoints, UserError, type Session } from './flow';
import { cleanSymbolName } from './langs';
import type { McpTool } from './mcpServer';

export interface AgentToolDeps {
  index: CodebaseIndex;
  navigator: Navigator;
  /** Open a codebase-map level in the CodeGlass panel. */
  showMap(target: string): Promise<void>;
  /** Show a computed flow in the CodeGlass panel (and the Flows sidebar). */
  showFlow(graph: FlowGraph, question: string): Promise<void>;
}

export const AGENT_INSTRUCTIONS = `CodeGlass knows how this codebase fits together, from its import graph and the language server (real symbols, not guesses). Prefer it to repeated grep/read rounds:
- codeglass_find_entry: where a feature or request starts ("how does checkout work?").
- codeglass_flow: what runs, step by step, from a function, route or question.
- codeglass_overview: the parts of the project or a folder and which depends on which.
- codeglass_dependencies: what a file imports and what imports it (check before changing it).
- codeglass_routes: HTTP routes (NestJS) with guards and handlers.
- codeglass_show: open a map level or flow in the user's editor so they can see it.
Every result lists file:line, so open only the files you actually need.`;

const TOOL_TIMEOUT_MS = 90_000;

function session(index: CodebaseIndex): Session {
  const cts = new vscode.CancellationTokenSource();
  setTimeout(() => cts.cancel(), TOOL_TIMEOUT_MS);
  return { token: cts.token, notes: [], report: () => {}, index };
}

const roots = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
const rel = (abs: string) => vscode.workspace.asRelativePath(abs, false);

/** A workspace path: absolute, or relative to a workspace folder (or starting with its name). */
function resolvePath(p: unknown): string {
  const r = roots();
  if (!r.length) throw new UserError('No folder is open in VS Code.');
  if (typeof p !== 'string' || !p.trim()) return r[0];
  const s = p.trim().replace(/^\.\//, '');
  const candidates = path.isAbsolute(s)
    ? [s]
    : [...r.map((root) => path.join(root, s)), ...r.filter((root) => s.startsWith(path.basename(root) + '/')).map((root) => path.join(path.dirname(root), s))];
  const hit = candidates.find((c) => fs.existsSync(c));
  if (!hit) throw new UserError(`No such file or folder in the workspace: ${p}`);
  return hit;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);

export function describeCandidate(c: Candidate): string {
  const s = c.symbol;
  const where = `${rel(s.location.uri.fsPath)}:${s.location.range.start.line + 1}`;
  const name = `${s.containerName ? `${s.containerName}.` : ''}${symbolName(s)}`;
  return c.route ? `${c.route.route.verb} ${c.route.fullPath} → ${name}  ${where}  (HTTP route)` : `${name}  ${where}`;
}

const NOT_NAMES = new Set(['async', 'function', 'def', 'fn', 'func', 'public', 'private', 'protected', 'static', 'export', 'const', 'let', 'var', 'if', 'for', 'while', 'return', 'await', 'new']);

/** A position on the function declared (or running) at a 1-based line. */
async function positionOnLine(uri: vscode.Uri, line: number): Promise<vscode.Position> {
  const text = (await fs.promises.readFile(uri.fsPath, 'utf8')).split(/\r?\n/)[line - 1] ?? '';
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[^<>]*>)?\s*[(=:]/g)) {
    if (!NOT_NAMES.has(m[1])) return new vscode.Position(line - 1, m.index!);
  }
  return new vscode.Position(line - 1, Math.max(0, text.search(/\S/)));
}

/** The flow for the arguments of codeglass_flow / codeglass_show. */
async function flowFor(args: Record<string, unknown>, deps: AgentToolDeps): Promise<{ graph: FlowGraph; question: string }> {
  const s = session(deps.index);
  const file = str(args.file);
  const symbol = str(args.symbol);
  const question = str(args.question);
  if (file) {
    const abs = resolvePath(file);
    const line = num(args.line);
    if (!line) throw new UserError('Give "line" (1-based) with "file": the line where the function is declared.');
    const uri = vscode.Uri.file(abs);
    const graph = await flowFromPosition(uri, await positionOnLine(uri, line), s);
    return { graph, question: `Flow from ${rel(abs)}:${line}` };
  }
  if (symbol) {
    // "AuthService.login" or "login": prefer an exact name (and container) match.
    const parts = symbol.split(/\.|::|#/);
    const want = parts[parts.length - 1];
    const owner = parts.length > 1 ? parts[parts.length - 2] : undefined;
    const ranked = await rankEntryPoints(want, s);
    const exact = ranked.filter((c) => cleanSymbolName(c.symbol.name) === want);
    const pick = exact.find((c) => !owner || c.symbol.containerName.endsWith(owner)) ?? exact[0] ?? ranked[0];
    if (!pick) throw new UserError(`No function named ${symbol} was found.`);
    return { graph: await flowFromCandidate(pick, s), question: `Flow from ${symbol}` };
  }
  if (question) return { graph: await explainFeature(question, s), question };
  throw new UserError('Give one of: "question", "symbol", or "file" + "line".');
}

export function agentTools(deps: AgentToolDeps): McpTool[] {
  const flowArgs = {
    question: { type: 'string', description: 'A feature question, e.g. "how does login work". CodeGlass finds where it starts.' },
    symbol: { type: 'string', description: 'A function or method name, e.g. "AuthService.login" or "process_payment".' },
    file: { type: 'string', description: 'Workspace-relative file path. Use with "line".' },
    line: { type: 'number', description: '1-based line where the function is declared (with "file").' },
  };
  return [
    {
      name: 'codeglass_find_entry',
      description: 'Find where a feature or request starts: ranked candidate entry points (HTTP routes first, then handlers, controllers and matching functions), each with file:line. Use before tracing or editing a feature you do not know yet.',
      inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'What to find, e.g. "password reset" or "how are orders created".' } }, required: ['question'] },
      run: async (args) => {
        const question = str(args.question);
        if (!question) throw new UserError('Give "question".');
        const ranked = await rankEntryPoints(question, session(deps.index));
        if (!ranked.length) return `No functions match "${question}". Try words that appear in function, class or route names.`;
        return [`Likely entry points for "${question}" (best first):`, ...ranked.slice(0, 12).map((c, i) => `${i + 1}. ${describeCandidate(c)}`), '', 'Next: codeglass_flow with "file" + "line" (or "symbol") to see what runs from one of them.'].join('\n');
      },
    },
    {
      name: 'codeglass_flow',
      description: 'Trace what runs, step by step: the call graph from a function, a route or a feature question, numbered in execution order with file:line for every step. Follows NestJS guards/interceptors/pipes, interface → implementation (DI), events and queues. Library calls are listed, not followed. Give exactly one of: question, symbol, or file + line.',
      inputSchema: { type: 'object', properties: flowArgs },
      run: async (args) => renderFlow((await flowFor(args, deps)).graph),
    },
    {
      name: 'codeglass_overview',
      description: 'The codebase map for the whole project or one folder or file: its parts (subfolders/files, or functions in a file) with sizes and what each defines, and which part depends on which (import counts). Cheap; use it to get oriented instead of listing and reading files.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative folder or file. Omit for the whole project.' } } },
      run: async (args) => {
        const abs = resolvePath(args.path);
        const isRoot = !str(args.path);
        const target = isRoot ? 'root' : fs.statSync(abs).isDirectory() ? `folder:${abs}` : `file:${abs}`;
        return renderOverview(await deps.navigator.view(target, session(deps.index)));
      },
    },
    {
      name: 'codeglass_dependencies',
      description: 'What a file (or every file in a folder) imports from this workspace, and what imports it, with line numbers. Use before changing or moving code to see what could break.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative file or folder.' } }, required: ['path'] },
      run: async (args) => {
        const abs = resolvePath(args.path);
        const files = await deps.index.get();
        const isDir = fs.statSync(abs).isDirectory();
        const inside = (p: string) => p === abs || (isDir && p.startsWith(abs + path.sep));
        // A folder target (Go/Java package, C# namespace) covers the files directly in it.
        const hits = (target: string) => inside(target) || (!isDir && path.dirname(abs) === target);
        const imports = new Map<string, number>();
        const importedBy: string[] = [];
        for (const f of files.values()) {
          if (inside(f.path)) {
            for (const i of f.imports) if (!inside(i.target) && !imports.has(i.target)) imports.set(i.target, i.line);
          } else {
            const ref = f.imports.find((i) => hits(i.target));
            if (ref) importedBy.push(`${rel(f.path)}:${ref.line + 1}`);
          }
        }
        if (!isDir && !files.has(abs)) return `${rel(abs)} is not in the codebase index (not a supported source file, or excluded).`;
        const lines = [`Dependencies of ${rel(abs)}${isDir ? '/' : ''}`, '', `Imports from this workspace (${imports.size}):`];
        for (const [t, line] of [...imports].slice(0, 60)) lines.push(`- ${rel(t)}${isDir ? '' : `  (import at line ${line + 1})`}`);
        lines.push('', `Imported by (${importedBy.length}):`, ...importedBy.sort().slice(0, 80).map((x) => `- ${x}`));
        if (importedBy.length > 80) lines.push(`… and ${importedBy.length - 80} more`);
        return lines.join('\n');
      },
    },
    {
      name: 'codeglass_routes',
      description: 'HTTP routes (NestJS): verb, full path, handler with file:line, and guards/interceptors/pipes. Optional filter on path or handler name.',
      inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Only routes whose path or handler contains this text.' } } },
      run: async (args) => {
        const filter = str(args.filter)?.toLowerCase();
        const routes = (await deps.index.routes()).filter((r) => !filter || `${r.fullPath} ${r.route.className}.${r.route.method}`.toLowerCase().includes(filter));
        if (!routes.length) return filter ? `No routes match "${filter}".` : 'No NestJS routes found in this workspace.';
        return routes
          .slice(0, 150)
          .map((r) => {
            const extras = [r.route.guards.length ? `guards: ${r.route.guards.join(', ')}` : '', r.route.interceptors.length ? `interceptors: ${r.route.interceptors.join(', ')}` : '', r.route.pipes.length ? `pipes: ${r.route.pipes.join(', ')}` : ''].filter(Boolean).join('; ');
            return `${r.route.verb} ${r.fullPath} → ${r.route.className}.${r.route.method}  ${rel(r.file)}:${r.route.line + 1}${extras ? `  (${extras})` : ''}`;
          })
          .join('\n');
      },
    },
    {
      name: 'codeglass_show',
      description: 'Open a diagram in the user\'s VS Code so they can see what you are describing: a codebase-map level ("path"), or a flow ("question", "symbol", or "file" + "line"). Returns once it is shown.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Folder or file to open in the codebase map.' }, ...flowArgs } },
      run: async (args) => {
        if (str(args.path) && !str(args.file)) {
          const abs = resolvePath(args.path);
          await deps.showMap(fs.statSync(abs).isDirectory() ? `folder:${abs}` : `file:${abs}`);
          return `Opened the codebase map at ${rel(abs)} in the user's editor.`;
        }
        if (!str(args.question) && !str(args.symbol) && !str(args.file)) {
          await deps.showMap('root');
          return 'Opened the codebase map of the whole project in the user\'s editor.';
        }
        const { graph, question } = await flowFor(args, deps);
        await deps.showFlow(graph, question);
        return `Opened the flow "${graph.title}" (${graph.nodes.filter((n) => !n.external).length} functions) in the user's editor.`;
      },
    },
  ];
}
