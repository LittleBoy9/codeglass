// Turning a model's answer about a view into safe, clickable pieces. The model may only
// point at boxes by alias ([n3]) and at code by "path:line"; both are checked against
// the real graph / real files before they become links. Everything else stays text.
// Pure, no vscode import: unit-tested.
import type { AnswerPart, FlowNode, Loc } from './types.ts';

export type { AnswerPart };

/** Resolves "src/auth/x.ts" + 1-based line to a real location, or undefined if it doesn't exist. */
export type FileRefResolver = (path: string, line: number, endLine?: number) => Loc | undefined;

// [n3]  |  path/with.ext:12  or  path:12-20  |  `code`  |  dir/file.ext (a path with a folder, no line)
const TOKEN = /\[(n\d+)\]|((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]+):(\d+)(?:[-–](\d+))?|`([^`\n]+)`|((?:[\w@.-]+\/)+[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/])/g;

export function parseAnswer(text: string, aliases: Map<string, FlowNode>, resolveFile: FileRefResolver): AnswerPart[] {
  // Markdown emphasis and headings read fine as plain text without their markers.
  const clean = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '').trim();
  const parts: AnswerPart[] = [];
  const push = (p: AnswerPart) => {
    const last = parts[parts.length - 1];
    if (!p.code && !p.loc && !p.node && last && !last.code && !last.loc && !last.node) last.text += p.text;
    else if (p.text) parts.push(p);
  };
  let at = 0;
  for (const m of clean.matchAll(TOKEN)) {
    push({ text: clean.slice(at, m.index) });
    at = m.index! + m[0].length;
    if (m[1]) {
      const node = aliases.get(m[1]);
      // An alias the view doesn't have is dropped: never show a box that isn't there.
      if (node) push({ text: node.name, node: node.id, loc: node.loc });
    } else if (m[2]) {
      const loc = resolveFile(m[2], Number(m[3]), m[4] ? Number(m[4]) : undefined);
      push(loc ? { text: m[0], loc } : { text: m[0] });
    } else if (m[5]) {
      // `path:line` inside backticks is still a location.
      const ref = /^((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]+)(?::(\d+)(?:[-–](\d+))?)?$/.exec(m[5]);
      const loc = ref && (ref[2] || ref[1].includes('/')) ? resolveFile(ref[1], ref[2] ? Number(ref[2]) : 1, ref[3] ? Number(ref[3]) : undefined) : undefined;
      push(loc ? { text: m[5], loc, code: true } : { text: m[5], code: true });
    } else if (m[6]) {
      // A file path without a line: link to the top of the file, if it exists.
      const loc = resolveFile(m[6], 1);
      push(loc ? { text: m[6], loc } : { text: m[6] });
    }
  }
  push({ text: clean.slice(at) });
  return parts;
}

/** Plain text of an answer, for follow-up questions. */
export const answerText = (parts: AnswerPart[]) => parts.map((p) => p.text).join('');
