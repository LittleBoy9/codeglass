// Webview UI: vanilla TS + SVG, no framework. All user/model text goes through textContent.
import { edgeKey, layoutGraph, type Layout } from '../shared/graph';
import type { Answer, AnswerPart, FlowEdge, FlowGraph, FlowNode, HostToWebview, Loc, WebviewToHost } from '../shared/types';

declare function acquireVsCodeApi(): { postMessage(message: WebviewToHost): void };
const vscode = acquireVsCodeApi();

const NODE_W = 240;
const NODE_H = 60;
const SVG_NS = 'http://www.w3.org/2000/svg';

// ---------------------------------------------------------------------------
// DOM helpers

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; title?: string } = {},
  ...children: (Node | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.text !== undefined) el.textContent = props.text;
  if (props.title) el.title = props.title;
  for (const c of children) if (c) el.append(c);
  return el;
}

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

/** Stable colour per file, so nodes from the same module share a stripe. */
function fileHue(file: string): number {
  let hash = 0;
  for (let i = 0; i < file.length; i++) hash = (hash * 31 + file.charCodeAt(i)) | 0;
  return Math.abs(hash) % 360;
}

const hasSteps = (g: FlowGraph) => g.nodes.some((n) => n.step !== undefined);
const isMap = (g: FlowGraph) => g.view === 'overview';
const drill = (target: string) => vscode.postMessage({ type: 'drill', target });

const reveal = (loc: Loc) => vscode.postMessage({ type: 'reveal', loc });

// ---------------------------------------------------------------------------
// App state

const app = document.getElementById('app')!;
let graph: FlowGraph | undefined;
let layout: Layout | undefined;
let selected: string | undefined;
let view = { x: 0, y: 0, k: 1 };

let svg: SVGSVGElement;
let viewport: SVGGElement;
const nodeEls = new Map<string, SVGGElement>();
const edgeEls = new Map<string, SVGGElement>();
const listEls = new Map<string, HTMLElement>();

window.addEventListener('message', (e: MessageEvent<HostToWebview>) => {
  const m = e.data;
  if (m.type === 'loading') renderStatus(m.message, 'loading');
  else if (m.type === 'error') renderStatus(m.message, 'error');
  else if (m.type === 'graph') renderGraph(m.graph);
  else if (m.type === 'answer') showAnswer(m.answer);
});

renderStatus('Open the codebase map, explain a feature, or right-click a function → "Show Flow From Here". (CodeGlass icon in the activity bar.)', 'empty');
vscode.postMessage({ type: 'ready' });

function renderStatus(message: string, kind: 'loading' | 'error' | 'empty') {
  app.replaceChildren(
    h('div', { class: `status ${kind}` }, kind === 'loading' ? h('div', { class: 'spinner' }) : null, h('p', { text: message })),
  );
}

// ---------------------------------------------------------------------------
// Graph view

function renderGraph(g: FlowGraph) {
  // Same view updated (AI descriptions arrived): keep where the user panned/zoomed to.
  const keepView = !!graph && !!g.viewId && graph.viewId === g.viewId && graph.nodes.length === g.nodes.length;
  graph = g;
  selected = undefined;
  nodeEls.clear();
  edgeEls.clear();
  listEls.clear();

  // Edges arrive in call order; when there are steps, order siblings by step number instead.
  const stepOf = new Map(g.nodes.map((n) => [n.id, n.step ?? Infinity]));
  const layoutEdges = hasSteps(g) ? [...g.edges].sort((a, b) => stepOf.get(a.to)! - stepOf.get(b.to)!) : g.edges;
  layout = layoutGraph(
    g.nodes.map((n) => n.id),
    layoutEdges,
    g.roots,
    { nodeWidth: NODE_W, nodeHeight: NODE_H, hGap: 36, vGap: 56, maxPerRow: isMap(g) ? 6 : 12 },
  );

  // Header
  const badges = h(
    'div',
    { class: 'badges' },
    g.pending
      ? h('span', { class: 'badge pending', text: g.pending })
      : g.describeWith
        ? describeButton(g.describeWith)
        : h('span', {
          class: 'badge',
          text:
            g.explainedBy === 'Offline' || (isMap(g) && !g.explainedBy)
              ? 'Offline: no AI'
              : g.explainedBy
                ? `${isMap(g) ? 'Described' : 'Explained'} by ${g.explainedBy}`
                : 'Raw call graph',
          title: !g.explainedBy || g.explainedBy === 'Offline' ? 'Descriptions come from READMEs and code comments. Run "CodeGlass: Choose AI Provider…" to add AI descriptions.' : '',
        }),
    h('span', { class: 'badge', text: isMap(g) ? `${g.nodes.filter((n) => !n.external).length} ${g.crumbs?.at(-1)?.target.startsWith('file:') ? 'functions' : 'parts'}` : `${g.nodes.length} functions` }),
    g.truncated ? h('span', { class: 'badge warn', text: 'Truncated: raise codeglass.maxNodes / maxDepth to see more', title: 'Some calls were not followed' }) : null,
  );
  for (const note of g.notes ?? []) badges.append(h('span', { class: 'badge warn', text: note }));
  const tools = h('div', { class: 'tools' });
  const stepTools = hasSteps(g)
    ? ([
        ['◀', 'Previous step (←)', () => stepBy(-1)],
        ['▶', 'Next step (→)', () => stepBy(1)],
      ] as const)
    : [];
  for (const [label, title, fn] of [
    ...stepTools,
    ['−', 'Zoom out', () => zoomBy(1 / 1.2)],
    ['+', 'Zoom in', () => zoomBy(1.2)],
    ['Fit', 'Fit to view (F)', () => fit()],
  ] as const) {
    const b = h('button', { text: label, title });
    b.addEventListener('click', fn);
    tools.append(b);
  }
  // Breadcrumbs: Codebase › server › src › auth › auth.service.ts › login
  let crumbs: HTMLElement | null = null;
  if (g.crumbs?.length) {
    crumbs = h('nav', { class: 'crumbs' });
    g.crumbs.forEach((c, i) => {
      const last = i === g.crumbs!.length - 1;
      if (i) crumbs!.append(h('span', { class: 'sep', text: '›' }));
      const el = h(last ? 'span' : 'button', { class: last ? 'crumb current' : 'crumb', text: c.label, title: last ? '' : `Go to ${c.label}` });
      if (!last) el.addEventListener('click', () => drill(c.target));
      crumbs!.append(el);
    });
  }
  // Questions belong to one view: keep them while it's re-rendered (AI descriptions arriving), drop them on a new one.
  const key = g.viewId ?? `${g.title}|${g.nodes.length}`;
  if (key !== askKey) {
    asks = [];
    askKey = key;
  }
  const header = h(
    'header',
    {},
    crumbs,
    h('div', { class: 'heading' }, h('h1', { text: g.title }), tools),
    g.summary ? h('p', { class: 'summary', text: g.summary }) : null,
    badges,
    renderAsk(isMap(g) ? 'e.g. What is this part responsible for? Where does the sign-up link go?' : 'e.g. What happens if the password is wrong? Where is the token stored?'),
  );

  // Canvas
  svg = s('svg', { class: 'canvas' });
  const defs = s('defs');
  // Fixed-size arrowheads, so thick (heavily used) arrows don't get giant heads.
  const marker = s('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 10, markerHeight: 10, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' });
  marker.append(s('path', { d: 'M0,0 L10,5 L0,10 z', class: 'arrowhead' }));
  defs.append(marker);
  viewport = s('g');
  const edgeLayer = s('g');
  const nodeLayer = s('g');
  viewport.append(edgeLayer, nodeLayer);
  svg.append(defs, viewport);

  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  for (const e of g.edges) {
    const el = drawEdge(e, layout);
    if (el) {
      edgeLayer.append(el);
      edgeEls.set(edgeKey(e), el);
    }
  }
  for (const n of g.nodes) {
    const el = drawNode(n, layout);
    nodeLayer.append(el);
    nodeEls.set(n.id, el);
  }

  const canvasWrap = h('div', { class: 'canvas-wrap' });
  canvasWrap.append(svg);
  enablePanZoom(svg);

  app.replaceChildren(header, h('main', {}, canvasWrap, renderSidebar(g, byId)));
  if (keepView) applyView();
  else requestAnimationFrame(() => fit());
}

function describeButton(label: string): HTMLElement {
  const b = h('button', { class: 'describe', text: `✨ Describe with ${label}`, title: 'Ask the AI to explain this view. It only runs when you click.' });
  b.addEventListener('click', () => {
    b.disabled = true;
    b.textContent = `${label} is describing this view…`;
    vscode.postMessage({ type: 'describe' });
  });
  return b;
}

// ---------------------------------------------------------------------------
// "Ask about this view": the host answers with the view's own code as context.
// Answers arrive as parts the host already checked (links only to real boxes/files).

interface AskEntry {
  id: number;
  question: string;
  answer?: Answer;
}
let asks: AskEntry[] = [];
let askKey: string | undefined;
let nextAskId = 1;
let answerList: HTMLElement | undefined;

function renderAsk(placeholder: string): HTMLElement {
  answerList = h('div', { class: 'answers' });
  for (const e of asks) answerList.append(renderAskEntry(e));
  const input = h('input', { class: 'ask-input' });
  input.type = 'text';
  input.placeholder = `Ask about this view… ${placeholder}`;
  input.setAttribute('aria-label', 'Ask a question about this view');
  input.maxLength = 2000;
  const button = h('button', { text: 'Ask', title: 'Ask the AI about what this view shows (Enter)' });
  button.type = 'submit';
  const form = h('form', { class: 'ask' }, input, button);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const question = input.value.trim();
    if (!question) return;
    const history = asks
      .filter((a) => a.answer?.status === 'done')
      .slice(-3)
      .map((a) => ({ question: a.question, answer: a.answer!.parts.map((p) => p.text).join('') }));
    const entry: AskEntry = { id: nextAskId++, question };
    asks.push(entry);
    input.value = '';
    answerList!.append(renderAskEntry(entry));
    answerList!.scrollTop = answerList!.scrollHeight;
    vscode.postMessage({ type: 'ask', id: entry.id, question, history });
  });
  return h('section', { class: 'ask-area' }, answerList, form);
}

function renderAskEntry(e: AskEntry): HTMLElement {
  const el = h('div', { class: 'qa' });
  el.dataset.id = String(e.id);
  el.append(h('div', { class: 'q', text: e.question }));
  if (!e.answer) {
    el.append(h('div', { class: 'a pending' }, h('span', { class: 'spinner small' }), h('span', { text: 'Thinking…' })));
    return el;
  }
  const a = h('div', { class: e.answer.status === 'error' ? 'a error' : 'a' });
  for (const p of e.answer.parts) a.append(renderPart(p));
  if (e.answer.action) {
    const command = e.answer.action.command;
    const b = h('button', { class: 'action', text: e.answer.action.label });
    b.addEventListener('click', () => vscode.postMessage({ type: 'command', command }));
    a.append(document.createTextNode(' '), b);
  }
  el.append(a);
  if (e.answer.by) el.append(h('div', { class: 'by', text: `Answered by ${e.answer.by} · links open the code` }));
  return el;
}

function renderPart(p: AnswerPart): Node {
  if (p.loc) {
    const loc = p.loc;
    const b = h('button', { class: p.code ? 'ref code' : 'ref', text: p.text, title: p.node ? 'Show in the graph and open the code' : 'Open the code' });
    b.addEventListener('click', () => {
      if (p.node && nodeEls.has(p.node)) select(p.node, { center: true });
      reveal(loc);
    });
    return b;
  }
  if (p.code) return h('code', { text: p.text });
  return document.createTextNode(p.text);
}

function showAnswer(answer: Answer) {
  const entry = asks.find((a) => a.id === answer.id);
  if (!entry) return; // asked about a view that's gone
  entry.answer = answer;
  const old = answerList?.querySelector(`.qa[data-id="${answer.id}"]`);
  if (old) old.replaceWith(renderAskEntry(entry));
}

function drawNode(n: FlowNode, lay: Layout): SVGGElement {
  const p = lay.positions.get(n.id)!;
  const g = s('g', { class: `node${n.external ? ' external' : ''}${n.drill ? ' drillable' : ''} kind-${n.kind}`, transform: `translate(${p.x},${p.y})`, tabindex: 0 });
  g.append(s('rect', { class: 'box', width: NODE_W, height: NODE_H, rx: 8 }));
  g.append(s('rect', { class: 'stripe', width: 5, height: NODE_H, rx: 2, fill: `hsl(${fileHue(n.file)} 65% 55%)` }));

  let textX = 16;
  if (n.step !== undefined) {
    g.append(s('circle', { class: 'step-dot', cx: 26, cy: 22, r: 11 }));
    const num = s('text', { class: 'step-num', x: 26, y: 26, 'text-anchor': 'middle' });
    num.textContent = String(n.step);
    g.append(num);
    textX = 44;
  }
  const title = s('text', { class: 'title', x: textX, y: 26 });
  const sub = s('text', { class: 'sub', x: 16, y: 46 });
  const tip = s('title');
  if (n.meta !== undefined) {
    // Codebase map: name on top, AI role (or size) below.
    const icon = n.kind === 'folder' ? '▸ ' : n.kind === 'group' ? '⋯ ' : n.kind === 'routes' ? '⇄ ' : n.kind === 'controller' ? '◆ ' : '';
    title.textContent = clip(icon + n.name, 28);
    sub.textContent = clip(n.title ?? n.meta ?? '', 40);
    tip.textContent = [n.file, n.title, n.explanation, n.meta, n.drill ? 'Click to go inside · Cmd/Ctrl+click to open' : ''].filter(Boolean).join('\n\n');
  } else {
    title.textContent = clip(n.title ?? n.name, n.step !== undefined ? 26 : 30);
    // Role first ("Guard", "POST /api/auth/login", "Event listener"), then where it lives.
    sub.textContent = clip([n.badge, n.title ? n.name : undefined, n.external && n.file === '(library)' ? 'library' : `${n.file.split('/').pop()}:${n.loc.startLine + 1}`].filter(Boolean).join(' · '), 40);
    tip.textContent = [n.badge, n.title ?? n.name, n.explanation, `${n.file}:${n.loc.startLine + 1}`, n.drill ? 'Click to go inside · Cmd/Ctrl+click to open the code' : ''].filter(Boolean).join('\n\n');
    if (n.badge) g.classList.add('has-badge');
  }
  g.append(title, sub, tip);
  if (n.drill) {
    const chevron = s('text', { class: 'chevron', x: NODE_W - 16, y: 36, 'text-anchor': 'middle' });
    chevron.textContent = '›';
    g.append(chevron);
  }

  const activate = (e: MouseEvent | KeyboardEvent) => {
    e.stopPropagation();
    // Click goes one level deeper when there is one; Cmd/Ctrl+click always opens the code.
    if (n.drill && !(e.metaKey || e.ctrlKey)) drill(n.drill);
    else select(n.id, { reveal: true });
  };
  g.addEventListener('click', activate);
  g.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') activate(e);
  });
  return g;
}

function drawEdge(e: FlowEdge, lay: Layout): SVGGElement | undefined {
  const a = lay.positions.get(e.from);
  const b = lay.positions.get(e.to);
  if (!a || !b) return undefined;

  let d: string;
  if (lay.backEdges.has(edgeKey(e)) || b.y <= a.y) {
    // Recursion / cycle: loop out to the right.
    const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
    const x2 = b.x + NODE_W, y2 = b.y + NODE_H / 2;
    const bulge = Math.max(x1, x2) + 60;
    d = `M${x1},${y1} C${bulge},${y1} ${bulge},${y2} ${x2},${y2}`;
  } else {
    const x1 = a.x + NODE_W / 2, y1 = a.y + NODE_H;
    const x2 = b.x + NODE_W / 2, y2 = b.y;
    const my = (y1 + y2) / 2;
    d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
  }

  const g = s('g', { class: `edge kind-${e.kind ?? 'call'}${e.indirect ? ' indirect' : ''}` });
  const line = s('path', { class: 'line', d, 'marker-end': 'url(#arrow)' });
  // Thicker arrow = more imports/calls behind it.
  if (e.weight && e.weight > 1) line.style.setProperty('stroke-width', String(Math.min(6, 1.4 + Math.log2(e.weight))));
  g.append(s('path', { class: 'hit', d }), line);
  // Event / job / message names written on the arrow.
  if (e.label && e.kind !== 'pipeline' && e.kind !== 'implementation') {
    const ax = a.x + NODE_W / 2, ay = a.y + NODE_H, bx = b.x + NODE_W / 2, by = b.y;
    const text = s('text', { class: 'edge-label', x: (ax + bx) / 2, y: (ay + by) / 2 + 4, 'text-anchor': 'middle' });
    text.textContent = clip(e.label, 30);
    g.append(text);
  }
  const tip = s('title');
  const what = graph && isMap(graph) ? (graph.crumbs?.at(-1)?.target.startsWith('file:') ? 'call' : 'import') : 'call';
  const kindText: Record<string, string> = {
    pipeline: 'Runs before the next step (NestJS request pipeline: guards → interceptors → pipes → handler)',
    implementation: 'Interface method → the class that implements it (dependency injection by interface or token)',
    event: `Emits ${e.label ?? 'an event'}; a listener handles it`,
    queue: `Queues ${e.label ?? 'a job'}; a worker processes it later`,
    message: `Sends ${e.label ?? 'a message'} to a handler`,
  };
  tip.textContent = [
    e.kind ? kindText[e.kind] : '',
    e.callSites.length
      ? `${e.weight && e.weight > 1 ? `${e.weight} ${what}s. ` : ''}Click to open ${e.kind === 'event' || e.kind === 'queue' || e.kind === 'message' ? 'where it is sent' : `the first ${what}`} (line ${e.callSites[0].startLine + 1})`
      : e.kind
        ? ''
        : 'Calls this indirectly, through helpers that were hidden',
  ]
    .filter(Boolean)
    .join('\n');
  g.append(tip);
  if (e.callSites.length) {
    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      reveal(e.callSites[0]);
    });
  }
  return g;
}

function renderSidebar(g: FlowGraph, byId: Map<string, FlowNode>): HTMLElement {
  if (isMap(g)) return renderMapSidebar(g);
  const aside = h('aside');

  // Steps (or plain function list when there is no narration)
  const ordered = hasSteps(g)
    ? g.nodes.filter((n) => n.step !== undefined).sort((a, b) => a.step! - b.step!)
    : g.nodes;
  aside.append(h('h2', { text: hasSteps(g) ? 'Steps' : 'Functions' }));
  const list = h('ol', { class: 'steps' });
  for (const n of ordered) {
    const li = h(
      'li',
      { class: n.external ? 'external' : '' },
      h('div', { class: 'step-head' }, n.step !== undefined ? h('span', { class: 'num', text: String(n.step) }) : null, h('strong', { text: n.title ?? n.name })),
      n.badge ? h('span', { class: 'tag', text: n.badge }) : null,
      n.explanation ? h('p', { text: n.explanation }) : null,
      h('code', { text: `${n.title ? `${n.name} · ` : ''}${n.file}:${n.loc.startLine + 1}` }),
    );
    li.tabIndex = 0;
    li.addEventListener('click', () => select(n.id, { reveal: true, center: true }));
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') select(n.id, { reveal: true, center: true });
    });
    listEls.set(n.id, li);
    list.append(li);
  }
  aside.append(list);

  // Files: the "which module" view. Hover to highlight that file's nodes.
  const files = new Map<string, number>();
  for (const n of byId.values()) files.set(n.file, (files.get(n.file) ?? 0) + 1);
  aside.append(h('h2', { text: 'Files' }));
  const fileList = h('ul', { class: 'files' });
  for (const [file, count] of [...files].sort((a, b) => b[1] - a[1])) {
    const swatch = h('span', { class: 'swatch' });
    swatch.style.setProperty('background', `hsl(${fileHue(file)} 65% 55%)`);
    const li = h('li', { title: file }, swatch, h('span', { class: 'file', text: file }), h('span', { class: 'count', text: String(count) }));
    li.addEventListener('mouseenter', () => highlightFile(file));
    li.addEventListener('mouseleave', () => highlightFile(undefined));
    fileList.append(li);
  }
  aside.append(fileList);
  return aside;
}

/** Codebase map: the parts at this level, biggest first. Click to go inside; "Open" shows the code. */
function renderMapSidebar(g: FlowGraph): HTMLElement {
  const aside = h('aside');
  aside.append(h('h2', { text: 'Parts' }));
  const list = h('ol', { class: 'steps' });
  for (const n of [...g.nodes].sort((a, b) => Number(!!a.external) - Number(!!b.external))) {
    const open = h('button', { class: 'link', text: n.kind === 'folder' ? 'Reveal' : 'Open', title: n.kind === 'folder' ? 'Reveal in Explorer' : 'Open in editor' });
    open.addEventListener('click', (e) => {
      e.stopPropagation();
      reveal(n.loc);
    });
    const li = h(
      'li',
      { class: n.external ? 'external' : '' },
      h('div', { class: 'step-head' }, h('strong', { text: n.name }), n.kind !== 'group' ? open : null),
      n.title ? h('p', { class: 'role', text: n.title }) : null,
      n.explanation ? h('p', { text: n.explanation }) : null,
      h('code', { text: [n.meta, n.external ? n.file : ''].filter(Boolean).join(' · ') }),
    );
    li.tabIndex = 0;
    const go = () => (n.drill ? drill(n.drill) : select(n.id, { center: true }));
    li.addEventListener('click', go);
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    li.addEventListener('mouseenter', () => select(n.id));
    listEls.set(n.id, li);
    list.append(li);
  }
  aside.append(list);
  return aside;
}

// ---------------------------------------------------------------------------
// Selection and stepping

function select(id: string, opts: { reveal?: boolean; center?: boolean } = {}) {
  if (!graph) return;
  selected = id;
  for (const [nid, el] of nodeEls) el.classList.toggle('selected', nid === id);
  for (const e of graph.edges) {
    const el = edgeEls.get(edgeKey(e));
    el?.classList.toggle('active', e.from === id || e.to === id);
  }
  for (const [nid, el] of listEls) {
    el.classList.toggle('selected', nid === id);
    if (nid === id) el.scrollIntoView({ block: 'nearest' });
  }
  if (opts.center) centerOn(id);
  const node = graph.nodes.find((n) => n.id === id);
  if (opts.reveal && node) reveal(node.loc);
}

function stepBy(delta: number) {
  if (!graph) return;
  const order = hasSteps(graph)
    ? graph.nodes.filter((n) => n.step !== undefined).sort((a, b) => a.step! - b.step!)
    : graph.nodes;
  if (!order.length) return;
  const i = order.findIndex((n) => n.id === selected);
  const next = i < 0 ? (delta > 0 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, i + delta));
  select(order[next].id, { reveal: true, center: true });
}

function highlightFile(file: string | undefined) {
  if (!graph) return;
  for (const n of graph.nodes) nodeEls.get(n.id)?.classList.toggle('dim', file !== undefined && n.file !== file);
}

window.addEventListener('keydown', (e) => {
  if (!graph || (e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') stepBy(1);
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') stepBy(-1);
  else if (e.key === 'f' || e.key === 'F') fit();
  else return;
  e.preventDefault();
});

// ---------------------------------------------------------------------------
// Pan and zoom

function applyView() {
  viewport.setAttribute('transform', `translate(${view.x},${view.y}) scale(${view.k})`);
}

function fit() {
  if (!layout || !svg) return;
  const { width, height } = svg.getBoundingClientRect();
  const pad = 32;
  const w = layout.width + 80; // room for recursion loops on the right
  const k = Math.min(1.2, (width - pad * 2) / w, (height - pad * 2) / Math.max(1, layout.height));
  view = { k, x: (width - layout.width * k) / 2, y: pad };
  applyView();
}

function zoomBy(factor: number, cx?: number, cy?: number) {
  const rect = svg.getBoundingClientRect();
  const px = cx ?? rect.width / 2;
  const py = cy ?? rect.height / 2;
  const k = Math.min(3, Math.max(0.1, view.k * factor));
  view = { k, x: px - ((px - view.x) * k) / view.k, y: py - ((py - view.y) * k) / view.k };
  applyView();
}

function centerOn(id: string) {
  const p = layout?.positions.get(id);
  if (!p) return;
  const { width, height } = svg.getBoundingClientRect();
  view = { ...view, x: width / 2 - (p.x + NODE_W / 2) * view.k, y: height / 2 - (p.y + NODE_H / 2) * view.k };
  applyView();
}

function enablePanZoom(el: SVGSVGElement) {
  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        // Pinch on a trackpad, or Ctrl/Cmd + wheel.
        zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - rect.left, e.clientY - rect.top);
      } else {
        view = { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY };
        applyView();
      }
    },
    { passive: false },
  );

  let drag: { x: number; y: number; vx: number; vy: number; moved: boolean } | undefined;
  el.addEventListener('pointerdown', (e) => {
    if ((e.target as Element).closest('.node, .edge')) return;
    drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    el.setPointerCapture(e.pointerId);
    el.classList.add('panning');
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    drag.moved = true;
    view = { ...view, x: drag.vx + e.clientX - drag.x, y: drag.vy + e.clientY - drag.y };
    applyView();
  });
  const end = () => {
    drag = undefined;
    el.classList.remove('panning');
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}
