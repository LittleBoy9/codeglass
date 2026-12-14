// The sidebar chat: ask anything about the codebase. CodeGlass gathers context from its
// own graph first (project map, matching functions and routes, the flow from the best
// match, the open file), then asks the chosen AI once. Links in the answer are checked
// against the real graph and files, as everywhere else (shared/answer.ts).
import * as vscode from 'vscode';
import { renderOverview } from '../shared/agentText';
import { parseAnswer, type AnswerPart } from '../shared/answer';
import { aliasNodes } from '../shared/narration';
import type { FlowGraph, FlowNode } from '../shared/types';
import { describeCandidate } from './agentTools';
import { fileResolver, numbered } from './ask';
import { fromLoc } from './callGraph';
import type { CodebaseIndex } from './codebaseIndex';
import type { Navigator } from './explore';
import { flowFromCandidate, rankEntryPoints, type Session } from './flow';
import type { Llm } from './llm';
import { sourceCache } from './source';

export interface ChatTurn {
  question: string;
  answer: string;
}

export interface ChatDeps {
  index: CodebaseIndex;
  navigator: Navigator;
}

export interface ChatResult {
  parts: AnswerPart[];
  /** The flow the answer drew on, to offer "Show flow". */
  flow?: FlowGraph;
  used: string[];
}

/** A candidate this good is worth tracing (routes and exact names score well above it). */
const TRACE_SCORE = 3;
const FLOW_TIMEOUT_MS = 30_000;

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) + '\n…' : s);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

export async function answerChat(question: string, history: ChatTurn[], llm: Llm, deps: ChatDeps, token: vscode.CancellationToken): Promise<ChatResult> {
  const s: Session = { token, notes: [], report: () => {}, index: deps.index };
  const budget = llm.contextChars;
  const read = sourceCache();
  const sections: string[] = [];
  const used: string[] = [];

  // 1. The project map: what the parts are and how they depend on each other.
  const overview = await withTimeout(deps.navigator.view('root', s), 10_000);
  if (overview) {
    sections.push(`## Project map\n${clip(renderOverview(overview), Math.min(3000, budget * 0.12))}`);
    used.push('project map');
  }

  // 2. Functions and routes that match the question.
  const candidates = (await withTimeout(rankEntryPoints(question, s), 20_000)) ?? [];
  if (candidates.length) {
    sections.push(`## Functions and routes matching the question (best first)\n${candidates.slice(0, 10).map(describeCandidate).join('\n')}`);
    used.push('matching functions');
  }

  // 3. The flows from the two best distinct matches, with their code: questions often have
  // two halves ("how does registration work, and what happens after a user is created?").
  const picks = candidates.filter((c) => c.score >= TRACE_SCORE).slice(0, 2);
  const flows = (await Promise.all(picks.map((c) => withTimeout(flowFromCandidate(c, s), FLOW_TIMEOUT_MS)))).filter((g): g is FlowGraph => !!g);
  const flow = flows[0];
  let aliases = new Map<string, FlowNode>();
  if (flows.length) {
    // One alias space across both flows, so [n3] is unambiguous.
    const seen = new Set<string>();
    const combined: FlowGraph = { ...flows[0], nodes: flows.flatMap((g) => g.nodes).filter((n) => !seen.has(n.id) && !!seen.add(n.id)), edges: flows.flatMap((g) => g.edges) };
    const { alias, aliasOf } = aliasNodes(combined);
    aliases = new Map([...alias].map(([a, id]) => [a, combined.nodes.find((n) => n.id === id)!]));
    let left = Math.floor(budget * 0.45);
    const shownCode = new Set<string>();
    for (const g of flows) {
      const steps = g.nodes
        .filter((n) => !n.external)
        .sort((a, b) => (a.step ?? 999) - (b.step ?? 999))
        .map((n) => `${aliasOf.get(n.id)}: ${n.step !== undefined ? `${n.step}. ` : ''}${n.name}${n.badge ? ` [${n.badge}]` : ''} ${n.file}:${n.loc.startLine + 1}`);
      const links = g.edges
        .slice(0, 80)
        .map((e) => `${aliasOf.get(e.from)} -${e.kind && e.kind !== 'call' ? `[${e.label ?? e.kind}]` : ''}-> ${aliasOf.get(e.to)}`)
        .join(', ');
      const code: string[] = [];
      const share = Math.floor(left / Math.max(1, flows.length - flows.indexOf(g)));
      let mine = share;
      for (const n of g.nodes.filter((x) => !x.external && x.body.endLine > x.body.startLine && !shownCode.has(x.id)).slice(0, 12)) {
        if (mine < 400) break;
        try {
          const { uri, range } = fromLoc(n.body);
          const text = clip(numbered((await read(uri)).get(range), range.start.line + 1), Math.min(mine, 4000));
          mine -= text.length;
          shownCode.add(n.id);
          code.push(`### ${aliasOf.get(n.id)}: ${n.name}  ${n.file}:${n.body.startLine + 1}\n\`\`\`\n${text}\n\`\`\``);
        } catch {
          // unreadable
        }
      }
      left -= share - mine;
      sections.push(`## Call flow: ${g.title}\nSteps (id: step. name file:line):\n${steps.join('\n')}\nLinks: ${links}\n\n${code.join('\n\n')}`);
      used.push(`flow: ${g.title}`);
    }
  }

  // 4. The file open in the editor (questions are often about "this").
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.scheme === 'file') {
    const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
    const cursor = editor.selection.active.line + 1;
    const text = clip(numbered(editor.document.getText(), 1), Math.floor(budget * 0.3));
    sections.push(`## File open in the editor: ${rel} (cursor on line ${cursor})\n\`\`\`\n${text}\n\`\`\``);
    used.push(`open file: ${rel}`);
  }

  const earlier = history
    .slice(-4)
    .map((t) => `Q: ${t.question}\nA: ${t.answer}`)
    .join('\n\n');
  const prompt = `You are CodeGlass, an assistant inside VS Code that explains the user's codebase. CodeGlass gathered the context below from the codebase's import graph and the language server (real files and symbols). Code lines start with their line number.

${sections.join('\n\n')}

${earlier ? `Earlier in this chat:\n${earlier}\n\n` : ''}Question: ${question}

Answer in plain text. Start with the direct answer in one or two sentences, then only the details that matter (about 150 words at most; "-" bullet lines are fine, no headings).
- Cite code as path:line (or path:start-end) using exactly the file paths shown above${flows.length ? ', and steps of the call flows as [n1], [n2]…' : ''}.
- For links, routes and redirects, say where they lead: the URL and the file that handles it, if the paths above show it.
- If the context doesn't answer the question, say what to open next (a file or function name) instead of guessing. Never invent files, functions or line numbers.`;

  const text = await llm.complete(prompt, token);
  return { parts: parseAnswer(text, aliases, fileResolver()), flow, used };
}
