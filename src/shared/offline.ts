// Offline explanation: no language model, nothing leaves the machine.
// Steps follow the code's own call order, titles come from function names,
// explanations come from the code's doc comments. Pure, so it can be unit-tested.
import type { FlowGraph } from './types.ts';

/** "validateLoginBody" → "Validate login body", "find_by_email" → "Find by email". */
export function humanize(name: string): string {
  const words = name
    .replace(/^[_$#]+/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_\-.$]+/)
    .filter(Boolean);
  if (!words.length) return name;
  const text = words.map((w) => (/^[A-Z0-9]+$/.test(w) && w.length > 1 ? w : w.toLowerCase())).join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Find the doc comment for a declaration starting at `startLine` (0-based).
 * Looks inside the declaration first (some ranges include JSDoc), then upwards,
 * skipping decorators such as NestJS `@Post('login')`.
 */
export function extractDocComment(lines: string[], startLine: number): string | undefined {
  const own = lines[startLine]?.trim() ?? '';
  if (own.startsWith('/**') || own.startsWith('//')) return readCommentDown(lines, startLine);

  let i = startLine - 1;
  for (let skipped = 0; i >= 0 && skipped < 25; i--, skipped++) {
    const t = lines[i].trim();
    if (!t) return undefined;
    if (t.endsWith('*/')) return readCommentUp(lines, i);
    if (t.startsWith('//')) return readLineCommentsUp(lines, i);
    if (t.startsWith('@')) continue; // decorator, e.g. @Post('login') or @ApiOperation({
    // Hit the end of the previous statement/member: no doc comment for this one.
    if (t === '}' || t.endsWith(';') || t.endsWith('{') || t.endsWith('{}')) return undefined;
    // Anything else may be the inside of a multi-line decorator; keep walking up.
  }
  return undefined;
}

function readCommentDown(lines: string[], start: number): string | undefined {
  const first = lines[start].trim();
  if (first.startsWith('//')) {
    const out: string[] = [];
    for (let i = start; i < lines.length && lines[i].trim().startsWith('//'); i++) out.push(lines[i]);
    return cleanComment(out);
  }
  const out: string[] = [];
  for (let i = start; i < lines.length; i++) {
    out.push(lines[i]);
    if (lines[i].includes('*/')) break;
  }
  return cleanComment(out);
}

function readCommentUp(lines: string[], end: number): string | undefined {
  const out: string[] = [];
  for (let i = end; i >= 0; i--) {
    out.unshift(lines[i]);
    if (lines[i].includes('/*')) break;
  }
  return cleanComment(out);
}

function readLineCommentsUp(lines: string[], end: number): string | undefined {
  const out: string[] = [];
  for (let i = end; i >= 0 && lines[i].trim().startsWith('//'); i--) out.unshift(lines[i]);
  return cleanComment(out);
}

function cleanComment(raw: string[]): string | undefined {
  const text = raw
    .map((l) =>
      l
        .trim()
        .replace(/^\/\*\*?/, '')
        .replace(/\*\/$/, '')
        .replace(/^\/\/+/, '')
        .replace(/^\*/, '')
        .trim(),
    )
    .join('\n');
  // Keep the description, drop @param / @returns / eslint directives.
  const description = text.split(/\n\s*@\w+/)[0];
  const cleaned = description
    .split('\n')
    .filter((l) => !/^(eslint|prettier|ts-|@ts-|TODO\b|FIXME\b)/i.test(l))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 3) return undefined;
  return cleaned.length > 300 ? cleaned.slice(0, 297) + '…' : cleaned;
}

/**
 * Number the steps in execution order: depth-first from the roots, following
 * calls in the order they appear in the code. Library calls are shown but not numbered.
 */
export function offlineNarration(
  graph: FlowGraph,
  docs: Map<string, string>,
  /** Declarations with no body (interface methods, overloads): shown, but not numbered. */
  signatureOnly: Set<string> = new Set(),
): FlowGraph {
  const byId = new Map(graph.nodes.map((n) => [n.id, { ...n }]));
  const out = new Map<string, string[]>();
  for (const e of graph.edges) {
    const list = out.get(e.from);
    if (list) list.push(e.to);
    else out.set(e.from, [e.to]);
  }

  let step = 0;
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const n = byId.get(id);
    if (!n) return;
    if (!n.external && !signatureOnly.has(id)) {
      n.step = ++step;
      n.title = n.kind === 'constructor' ? `Create ${n.detail ?? n.name}` : humanize(n.name);
      const doc = docs.get(id);
      if (doc) n.explanation = doc;
    }
    for (const next of out.get(id) ?? []) visit(next);
  };
  for (const r of graph.roots) visit(r);
  for (const n of graph.nodes) visit(n.id);

  const nodes = [...byId.values()];
  const files = new Set(nodes.filter((n) => !n.external).map((n) => n.file)).size;
  // The title is the route ("POST /api/auth/login") for NestJS flows, else the starting functions.
  const rootNames = graph.title || graph.roots.map((r) => byId.get(r)?.name ?? r).join(', ');
  const documented = nodes.filter((n) => n.explanation).length;
  return {
    ...graph,
    nodes,
    summary:
      `Starts at ${rootNames} and runs through ${step} function${step === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}, in the order the code calls them.` +
      (documented ? ` Descriptions come from the code's own comments.` : ''),
    explainedBy: 'Offline',
  };
}
