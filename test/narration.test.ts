import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pruneRoots } from '../src/shared/graph.ts';
import { aliasNodes, applyNarration } from '../src/shared/narration.ts';
import type { FlowEdge, FlowGraph, FlowNode } from '../src/shared/types.ts';

const loc = { uri: 'file:///x.ts', startLine: 0, startChar: 0, endLine: 0, endChar: 0 };
const node = (id: string): FlowNode => ({ id, name: id, kind: 'function', file: 'x.ts', loc, body: loc });
const edge = (from: string, to: string): FlowEdge => ({ from, to, callSites: [loc] });

// login -> validate, login -> authenticate -> log, authenticate -> findUser
const graph: FlowGraph = {
  title: 'login',
  nodes: ['login', 'validate', 'authenticate', 'log', 'findUser'].map(node),
  edges: [edge('login', 'validate'), edge('login', 'authenticate'), edge('authenticate', 'log'), edge('authenticate', 'findUser')],
  roots: ['login'],
  truncated: false,
  narrated: false,
};
const { alias } = aliasNodes(graph); // n1=login n2=validate n3=authenticate n4=log n5=findUser

test('applyNarration numbers steps, keeps requested nodes and drops the rest', () => {
  const g = applyNarration(
    graph,
    {
      title: 'Password login',
      summary: 'Checks credentials.',
      steps: [
        { node: 'n1', title: 'Receive request', explanation: 'Entry point.' },
        { node: 'n3', title: 'Check password' },
        { node: 'n5', title: 'Load user' },
      ],
      keep: ['n2'],
    },
    alias,
  );
  assert.equal(g.narrated, true);
  assert.equal(g.title, 'Password login');
  assert.deepEqual(g.nodes.map((n) => n.id).sort(), ['authenticate', 'findUser', 'login', 'validate']);
  assert.equal(g.nodes.find((n) => n.id === 'authenticate')!.step, 2);
  assert.ok(!g.edges.some((e) => e.to === 'log'));
});

test('applyNarration ignores invented ids, duplicates and junk', () => {
  const g = applyNarration(
    graph,
    { steps: [{ node: 'n99' }, { node: 'loginController' }, null, 'n1', { node: 'n3' }, { node: 'n3' }], keep: [42, 'n100'] },
    alias,
  );
  const stepped = g.nodes.filter((n) => n.step !== undefined);
  assert.deepEqual(stepped.map((n) => [n.id, n.step]), [['authenticate', 1]]);
  // Root is always kept even if the model left it out.
  assert.ok(g.nodes.some((n) => n.id === 'login'));
  for (const n of g.nodes) assert.ok(graph.nodes.some((o) => o.id === n.id), `unknown node ${n.id}`);
});

test('applyNarration falls back to the raw graph when nothing usable comes back', () => {
  assert.equal(applyNarration(graph, undefined, alias), graph);
  assert.equal(applyNarration(graph, { steps: 'nope' }, alias), graph);
  assert.equal(applyNarration(graph, { steps: [{ node: 'zzz' }] }, alias), graph);
});

test('pruneRoots drops roots that another root calls', () => {
  assert.deepEqual(pruneRoots(['validate', 'login'], graph.edges), ['login']);
  assert.deepEqual(pruneRoots(['login', 'log'], graph.edges), ['login']);
  assert.deepEqual(pruneRoots(['validate', 'findUser'], graph.edges), ['validate', 'findUser']);
  // Mutual recursion: keep one.
  assert.deepEqual(pruneRoots(['a', 'b'], [edge('a', 'b'), edge('b', 'a')]), ['a']);
});
