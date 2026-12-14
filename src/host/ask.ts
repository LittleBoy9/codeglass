// "Ask about this view": a question about the graph in the panel, answered by the chosen
// AI with the view's own context (its boxes, arrows and code). The answer comes back as
// parts whose links were checked against the real graph and real files (shared/answer.ts).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vscode from 'vscode';
import { parseAnswer, type AnswerPart } from '../shared/answer';
import { aliasNodes } from '../shared/narration';
import type { FlowGraph, Loc } from '../shared/types';
import { fromLoc } from './callGraph';
import type { Llm } from './llm';
import { sourceCache } from './source';

export interface AskTurn {
  question: string;
  answer: string;
}

const roots = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);

/** "src/a.ts" (or "<folder>/src/a.ts" in the map) + 1-based line → a Loc, if that file and line exist. */
export function fileResolver(): (p: string, line: number, endLine?: number) => Loc | undefined {
  const lineCounts = new Map<string, number>();
  return (p, line, endLine) => {
    const r = roots();
    const candidates = path.isAbsolute(p) ? [p] : [...r.map((root) => path.join(root, p)), ...r.filter((root) => p.startsWith(path.basename(root) + '/')).map((root) => path.join(path.dirname(root), p))];
    const abs = candidates.find((c) => {
      try {
        return fs.statSync(c).isFile();
      } catch {
        return false;
      }
    });
    if (!abs || line < 1) return undefined;
    let count = lineCounts.get(abs);
    if (count === undefined) {
      try {
        count = fs.readFileSync(abs, 'utf8').split('\n').length;
      } catch {
        count = 0;
      }
      lineCounts.set(abs, count);
    }
    if (line > count) return undefined;
    const end = endLine && endLine >= line && endLine <= count ? endLine : line;
    return { uri: pathToFileURL(abs).href, startLine: line - 1, startChar: 0, endLine: end - 1, endChar: 0 };
  };
}

/** Code with 1-based line numbers, so the model can cite exact lines. */
export const numbered = (text: string, firstLine: number) =>
  text
    .split('\n')
    .map((l, i) => `${firstLine + i}| ${l}`)
    .join('\n');

async function viewContext(graph: FlowGraph, aliasOf: Map<string, string>, budget: number): Promise<string> {
  const read = sourceCache();
  const sections: string[] = [];
  let left = budget;
  const take = (text: string, max: number) => {
    const t = text.length > max ? text.slice(0, max) + '\n…' : text;
    left -= t.length;
    return t;
  };

  const fileTarget = graph.crumbs?.at(-1)?.target;
  if (fileTarget?.startsWith('file:')) {
    // A file view: the file itself, then the start of each file it calls.
    const abs = fileTarget.slice(5);
    try {
      const src = await read(vscode.Uri.file(abs));
      sections.push(`### This file: ${vscode.workspace.asRelativePath(abs, false)}\n\`\`\`\n${take(numbered(src.text, 1), Math.floor(budget * 0.6))}\n\`\`\``);
    } catch {
      // unreadable
    }
    const others = graph.nodes.filter((n) => n.external && n.kind === 'file');
    for (const n of others) {
      if (left < 500) break;
      try {
        const src = await read(vscode.Uri.parse(n.loc.uri));
        sections.push(`### ${aliasOf.get(n.id)}: ${n.file}\n\`\`\`\n${take(numbered(src.text, 1), Math.floor(left / Math.max(1, others.length)))}\n\`\`\``);
      } catch {
        // unreadable
      }
    }
    return sections.join('\n\n');
  }

  // A flow: each function's code. A map level of folders has no code to add.
  const fns = graph.nodes.filter((n) => !n.external && n.body.endLine > n.body.startLine && !['folder', 'file', 'group', 'routes', 'controller'].includes(n.kind));
  const per = Math.max(600, Math.floor(budget / Math.max(1, fns.length)));
  for (const n of fns) {
    if (left < 300) break;
    try {
      const { uri, range } = fromLoc(n.body);
      const src = await read(uri);
      sections.push(`### ${aliasOf.get(n.id)}: ${n.name}  ${n.file}:${n.body.startLine + 1}\n\`\`\`\n${take(numbered(src.get(range), range.start.line + 1), per)}\n\`\`\``);
    } catch {
      // unreadable
    }
  }
  return sections.join('\n\n');
}

export async function answerAboutView(
  question: string,
  history: AskTurn[],
  graph: FlowGraph,
  llm: Llm,
  token: vscode.CancellationToken,
): Promise<AnswerPart[]> {
  const { alias, aliasOf } = aliasNodes(graph);
  const where = (graph.crumbs ?? []).map((c) => c.label).join(' › ') || graph.title;
  const boxes = graph.nodes
    .map((n) => {
      const what = [n.title, n.explanation, n.meta].filter(Boolean).join(' — ');
      return `${aliasOf.get(n.id)}: ${n.name} [${n.kind}${n.external ? ', outside this view' : ''}${n.badge ? `, ${n.badge}` : ''}] ${n.file}:${n.loc.startLine + 1}${what ? ` — ${what.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`;
    })
    .join('\n');
  const arrows = graph.edges
    .slice(0, 150)
    .map((e) => `${aliasOf.get(e.from)} -${e.kind && e.kind !== 'call' ? `[${e.label ?? e.kind}]` : ''}-> ${aliasOf.get(e.to)}`)
    .join(', ');
  const code = await viewContext(graph, aliasOf, Math.floor(llm.contextChars * 0.8));
  const earlier = history
    .slice(-3)
    .map((t) => `Q: ${t.question}\nA: ${t.answer}`)
    .join('\n\n');

  const prompt = `You are CodeGlass, helping a developer understand their codebase. They are looking at this view in VS Code and asking about it.

View: ${where}${graph.summary ? `\n${graph.summary}` : ''}

Boxes (id: name [kind] file:line — notes):
${boxes}
${arrows ? `\nArrows (calls, imports or other links): ${arrows}\n` : ''}
${code ? `Code (each line starts with its line number):\n\n${code}\n` : ''}
${earlier ? `Earlier in this conversation:\n${earlier}\n\n` : ''}Question: ${question}

Answer in plain text. Start with the direct answer in one or two sentences, then only the details that matter (about 120 words at most; "-" bullet lines are fine, no headings).
- Refer to boxes as [n1], [n2]… and to code as path:line (or path:start-end) using exactly the file paths shown above and the line numbers in the code.
- For routes, links and redirects, say where they lead: the route or URL, and the file that handles it if you can tell from the paths shown.
- If the answer depends on code that isn't shown, say so and name the file or function to look at. Never invent files, functions or line numbers.`;

  const text = await llm.complete(prompt, token);
  return parseAnswer(text, new Map([...alias].map(([a, id]) => [a, graph.nodes.find((n) => n.id === id)!])), fileResolver());
}
