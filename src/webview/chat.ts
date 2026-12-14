// The sidebar chat: provider status, a conversation about the codebase, and an input.
// Vanilla TS; all text goes through textContent. Links come pre-checked from the host.
import type { Answer, AnswerPart, ChatToHost, HostToChat, ProviderState } from '../shared/types';

declare function acquireVsCodeApi(): { postMessage(message: ChatToHost): void };
const vscode = acquireVsCodeApi();

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: { class?: string; text?: string; title?: string } = {}, ...children: (Node | null | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.text !== undefined) el.textContent = props.text;
  if (props.title) el.title = props.title;
  for (const c of children) if (c) el.append(c);
  return el;
}

const EXAMPLES = ['How does login work?', 'What does this project do, and how is it organized?', 'Explain the file I have open'];

interface Entry {
  id: number;
  question: string;
  answer?: Answer;
}
const entries: Entry[] = [];
let nextId = 1;

const app = document.getElementById('app')!;
const statusBar = h('div', { class: 'status' });
const list = h('div', { class: 'messages', title: '' });
list.setAttribute('aria-live', 'polite');
const input = h('textarea', { class: 'input' });
input.rows = 1;
input.placeholder = 'Ask anything about this codebase…';
input.setAttribute('aria-label', 'Ask CodeGlass about this codebase');
input.maxLength = 4000;
const send = h('button', { class: 'send', text: 'Ask', title: 'Send (Enter)' });
const form = h('form', { class: 'composer' }, input, send);
const hint = h('div', { class: 'hint', text: 'Enter to send · Shift+Enter for a new line' });
app.append(statusBar, list, form, hint);

window.addEventListener('message', (e: MessageEvent<HostToChat>) => {
  const m = e.data;
  if (m.type === 'status') renderStatus(m.status);
  else if (m.type === 'answer') showAnswer(m.answer);
  else if (m.type === 'clear') {
    entries.length = 0;
    renderAll();
  }
});

function renderStatus(s: ProviderState) {
  const dot = h('span', { class: `dot ${s.state}` });
  const label = h('span', { class: 'label', text: s.label, title: s.detail ?? '' });
  const state = h('span', { class: 'state', text: s.state === 'ready' ? 'ready' : s.state === 'missing' ? 'not found' : s.state === 'offline' ? 'no AI' : 'not chosen' });
  const change = h('button', { class: 'link', text: s.state === 'unset' ? 'Choose' : 'Change', title: 'Choose which AI CodeGlass uses' });
  change.addEventListener('click', () => vscode.postMessage({ type: 'command', command: 'codeglass.chooseProvider' }));
  statusBar.replaceChildren(dot, label, state, change);
  statusBar.title = s.detail ?? '';
}

function ask(question: string) {
  const q = question.trim();
  if (!q) return;
  const entry: Entry = { id: nextId++, question: q };
  entries.push(entry);
  renderAll();
  vscode.postMessage({ type: 'ask', id: entry.id, question: q });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  ask(input.value);
  input.value = '';
  grow();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
  }
});
const grow = () => {
  input.style.setProperty('height', 'auto');
  input.style.setProperty('height', `${Math.min(input.scrollHeight, 160)}px`);
};
input.addEventListener('input', grow);

function renderAll() {
  if (!entries.length) {
    const examples = h('div', { class: 'examples' });
    for (const q of EXAMPLES) {
      const b = h('button', { class: 'example', text: q });
      b.addEventListener('click', () => ask(q));
      examples.append(b);
    }
    list.replaceChildren(
      h('div', { class: 'empty' }, h('p', { text: 'Ask anything about this codebase. CodeGlass finds the relevant code with its map and call graph, then your AI answers with links to the exact lines.' }), examples),
    );
    return;
  }
  list.replaceChildren(...entries.map(renderEntry));
  list.scrollTop = list.scrollHeight;
}

function renderEntry(e: Entry): HTMLElement {
  const el = h('div', { class: 'turn' });
  el.dataset.id = String(e.id);
  el.append(h('div', { class: 'q', text: e.question }));
  if (!e.answer) {
    el.append(h('div', { class: 'a pending' }, h('span', { class: 'spinner' }), h('span', { text: 'Looking through the code…' })));
    return el;
  }
  const a = h('div', { class: e.answer.status === 'error' ? 'a error' : 'a' });
  for (const p of e.answer.parts) a.append(renderPart(p));
  el.append(a);
  const actions = h('div', { class: 'actions' });
  if (e.answer.action) {
    const command = e.answer.action.command;
    const b = h('button', { class: 'button', text: e.answer.action.label });
    b.addEventListener('click', () => vscode.postMessage({ type: 'command', command }));
    actions.append(b);
  }
  if (e.answer.flowId !== undefined) {
    const flowId = e.answer.flowId;
    const b = h('button', { class: 'button secondary', text: 'Show flow', title: 'Open the call flow this answer is based on' });
    b.addEventListener('click', () => vscode.postMessage({ type: 'showFlow', flowId }));
    actions.append(b);
  }
  if (actions.childElementCount) el.append(actions);
  const meta = [e.answer.by ? `${e.answer.by}` : '', e.answer.used?.length ? `looked at ${e.answer.used.join(', ')}` : ''].filter(Boolean).join(' · ');
  if (meta) el.append(h('div', { class: 'meta', text: meta }));
  return el;
}

function renderPart(p: AnswerPart): Node {
  if (p.loc) {
    const loc = p.loc;
    const b = h('button', { class: p.code ? 'ref code' : 'ref', text: p.text, title: 'Open the code' });
    b.addEventListener('click', () => vscode.postMessage({ type: 'reveal', loc }));
    return b;
  }
  if (p.code) return h('code', { text: p.text });
  return document.createTextNode(p.text);
}

function showAnswer(answer: Answer) {
  const entry = entries.find((x) => x.id === answer.id);
  if (!entry) return;
  entry.answer = answer;
  const old = list.querySelector(`.turn[data-id="${answer.id}"]`);
  if (old) old.replaceWith(renderEntry(entry));
  list.scrollTop = list.scrollHeight;
}

renderAll();
vscode.postMessage({ type: 'ready' });
