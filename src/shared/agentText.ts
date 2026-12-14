// Compact plain-text renderings of CodeGlass graphs for AI agents (the MCP tools).
// Goal: give an agent the shape of the code in a few hundred tokens, with file:line
// for every item so it opens only the files it needs. No source code is included.
import type { FlowEdge, FlowGraph, FlowNode } from './types.ts';

const at = (n: FlowNode) => `${n.file}:${n.loc.startLine + 1}`;
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '…' : s);
/** Drop UI-only sentences ("Click a part to go inside.") from summaries meant for an agent. */
const forAgent = (s: string) => s.replace(/\s*Click[^.]*\./g, '').replace(/\s+/g, ' ').trim();
const isTest = (p: string) => /(\.|_)(spec|test)s?\.[a-z]+$|(^|\/)(__tests__|tests?|spec)\//i.test(p);
/** "login" plus its class when the language server gives one: "login (AuthService)". */
const qualified = (n: FlowNode) => (n.detail && !n.name.includes('.') && /^[\w$.<>]{1,40}$/.test(n.detail) ? `${n.name} (${n.detail})` : n.name);
const MAX_ARROWS = 40;

function edgeLabel(e: FlowEdge): string {
  if (e.kind === 'pipeline') return 'then';
  if (e.kind === 'implementation') return 'implemented by';
  if (e.kind === 'event' || e.kind === 'queue' || e.kind === 'message') return e.label ?? e.kind;
  return '';
}

/** A call flow: numbered steps in execution order, what each calls, library calls, notes. */
export function renderFlow(g: FlowGraph): string {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const ref = (id: string) => {
    const n = byId.get(id);
    if (!n) return '?';
    return n.step !== undefined ? `${n.step}. ${n.name}` : n.name;
  };
  const internal = g.nodes.filter((n) => !n.external);
  const steps = internal.filter((n) => n.step !== undefined).sort((a, b) => a.step! - b.step!);
  const others = internal.filter((n) => n.step === undefined);
  const library = g.nodes.filter((n) => n.external);

  const lines: string[] = [];
  lines.push(`Flow: ${g.title}  (${internal.length} functions${library.length ? `, ${library.length} library calls` : ''}${g.truncated ? ', truncated: more calls exist beyond the depth/size limit' : ''})`);
  if (g.summary) lines.push(clip(g.summary.replace(/\s+/g, ' '), 400));
  lines.push('', 'Steps in execution order (file:line is where each is defined):');
  const describe = (n: FlowNode) => {
    const head = `${n.step !== undefined ? `${n.step}. ` : '- '}${qualified(n)}${n.badge ? ` [${n.badge}]` : ''}  ${at(n)}`;
    const out = [head];
    const why = n.explanation && n.title !== n.explanation ? n.explanation : undefined;
    if (why) out.push(`     ${clip(why.replace(/\s+/g, ' '), 160)}`);
    const outgoing = g.edges.filter((e) => e.from === n.id && byId.has(e.to));
    const calls = outgoing.filter((e) => !e.kind || e.kind === 'call').map((e) => ref(e.to));
    if (calls.length) out.push(`     calls: ${calls.join(', ')}`);
    for (const e of outgoing.filter((x) => x.kind && x.kind !== 'call')) out.push(`     ${edgeLabel(e)} → ${ref(e.to)}`);
    return out;
  };
  for (const n of steps) lines.push(...describe(n));
  if (others.length) {
    lines.push('', 'Also involved (declarations, no steps):');
    for (const n of others.slice(0, 20)) lines.push(...describe(n));
  }
  if (library.length) lines.push('', `Library calls (not followed): ${library.slice(0, 25).map((n) => n.name).join(', ')}${library.length > 25 ? '…' : ''}`);
  if (g.notes?.length) lines.push('', ...g.notes.map((n) => `Note: ${n}`));
  return lines.join('\n');
}

/** One level of the codebase map: parts, what each defines, and who depends on whom. */
export function renderOverview(g: FlowGraph): string {
  // Paths relative to the project root, as an agent working in it sees them ("server/src", not "immich/server/src").
  const rootName = g.crumbs?.[0]?.label;
  const local = (p: string) => (rootName && p.startsWith(rootName + '/') ? p.slice(rootName.length + 1) : p);
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const label = (n: FlowNode) => (n.kind === 'routes' ? 'API routes' : local(n.file || n.name));
  const name = (id: string) => {
    const n = byId.get(id);
    return n ? `${label(n)}${n.external ? ' (outside)' : ''}` : '?';
  };
  const where = g.crumbs?.map((c) => c.label).join(' / ');
  const lines: string[] = [`Map: ${where || g.title}`];
  if (g.summary) lines.push(clip(forAgent(g.summary), 400));
  const parts = g.nodes.filter((n) => !n.external);
  const isFunctions = parts.some((n) => n.kind === 'function' || n.kind === 'method' || n.kind === 'constructor');
  // Source first, tests summarized at the end: test files are often the biggest and say least about structure.
  const tests = isFunctions ? [] : parts.filter((n) => isTest(n.file));
  const main = parts.filter((n) => !tests.includes(n));
  lines.push('', isFunctions ? 'Functions in this file:' : 'Parts (largest first):');
  for (const n of main) {
    if (n.kind === 'routes') {
      lines.push(`- API routes  (${n.meta ?? ''}) — use codeglass_routes to list them`);
      continue;
    }
    const head = isFunctions ? `${n.name}  ${at(n)}` : `${label(n)}${n.kind === 'folder' ? '/' : ''}`;
    const meta = n.meta && !isFunctions ? `  (${n.meta})` : '';
    const what = n.title && n.explanation ? `${n.title}: ${n.explanation}` : n.title || n.explanation;
    lines.push(`- ${head}${meta}${what ? ` — ${clip(forAgent(what), 140)}` : ''}`);
  }
  if (tests.length) lines.push(`- tests: ${tests.length} files (${tests.slice(0, 4).map((n) => label(n).split('/').pop()).join(', ')}${tests.length > 4 ? ', …' : ''})`);
  const outside = g.nodes.filter((n) => n.external);
  if (outside.length) lines.push('', `Connected to (outside this level): ${outside.map((n) => label(n)).join(', ')}`);
  const edges = g.edges.filter((e) => !tests.some((t) => t.id === e.from || t.id === e.to));
  if (edges.length) {
    lines.push('', isFunctions ? 'Calls (caller → callee, count):' : 'Dependencies (importer → imported, count), strongest first:');
    const sorted = [...edges].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
    for (const e of sorted.slice(0, MAX_ARROWS)) lines.push(`- ${name(e.from)} → ${name(e.to)}${e.weight && e.weight > 1 ? ` (${e.weight})` : ''}`);
    if (sorted.length > MAX_ARROWS) lines.push(`… and ${sorted.length - MAX_ARROWS} weaker ones`);
  }
  if (g.notes?.length) lines.push('', ...g.notes.map((n) => `Note: ${n}`));
  return lines.join('\n');
}
