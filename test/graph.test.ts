import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contractGraph, edgeKey, layoutGraph } from '../src/shared/graph.ts';
import type { FlowEdge, FlowNode } from '../src/shared/types.ts';

const loc = { uri: 'file:///x.ts', startLine: 0, startChar: 0, endLine: 0, endChar: 0 };
const node = (id: string): FlowNode => ({ id, name: id, kind: 'function', file: 'x.ts', loc, body: loc });
const edge = (from: string, to: string): FlowEdge => ({ from, to, callSites: [loc] });
const opts = { nodeWidth: 100, nodeHeight: 40, hGap: 10, vGap: 20 };

test('contractGraph bridges dropped nodes with indirect edges', () => {
  // a -> helper -> b, a -> log
  const nodes = ['a', 'helper', 'b', 'log'].map(node);
  const edges = [edge('a', 'helper'), edge('helper', 'b'), edge('a', 'log')];
  const r = contractGraph(nodes, edges, new Set(['a', 'b']));
  assert.deepEqual(r.nodes.map((n) => n.id), ['a', 'b']);
  assert.equal(r.edges.length, 1);
  assert.equal(r.edges[0].from, 'a');
  assert.equal(r.edges[0].to, 'b');
  assert.equal(r.edges[0].indirect, true);
});

test('contractGraph keeps direct edges and survives cycles in dropped nodes', () => {
  const nodes = ['a', 'b', 'x', 'y'].map(node);
  const edges = [edge('a', 'b'), edge('a', 'x'), edge('x', 'y'), edge('y', 'x')];
  const r = contractGraph(nodes, edges, new Set(['a', 'b']));
  assert.deepEqual(r.edges.map(edgeKey), ['a->b']);
  assert.equal(r.edges[0].indirect, undefined);
});

test('layoutGraph puts callees below callers', () => {
  const l = layoutGraph(['a', 'b', 'c', 'd'], [edge('a', 'b'), edge('a', 'c'), edge('b', 'd'), edge('c', 'd')], ['a'], opts);
  const y = (id: string) => l.positions.get(id)!.y;
  assert.ok(y('a') < y('b'));
  assert.equal(y('b'), y('c'));
  assert.ok(y('d') > y('b'));
  assert.equal(l.backEdges.size, 0);
});

test('layoutGraph keeps siblings in call order, left to right', () => {
  const l = layoutGraph(['a', 'b', 'c', 'd'], [edge('a', 'b'), edge('a', 'c'), edge('a', 'd')], ['a'], opts);
  const x = (id: string) => l.positions.get(id)!.x;
  assert.ok(x('b') < x('c') && x('c') < x('d'));
});

test('layoutGraph detects recursion as back edges and still lays out every node', () => {
  const l = layoutGraph(['a', 'b'], [edge('a', 'b'), edge('b', 'a')], ['a'], opts);
  assert.equal(l.positions.size, 2);
  assert.ok(l.backEdges.has('b->a'));
  assert.ok(l.positions.get('a')!.y < l.positions.get('b')!.y);
});

test('layoutGraph handles disconnected nodes without overlap', () => {
  const l = layoutGraph(['a', 'b', 'c'], [], ['a'], opts);
  const pts = [...l.positions.values()].map((p) => `${p.x},${p.y}`);
  assert.equal(new Set(pts).size, 3);
});

test('layoutGraph wraps wide layers into rows', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `n${i}`);
  const l = layoutGraph(ids, [], [], { ...opts, maxPerRow: 4 });
  const ys = new Set([...l.positions.values()].map((p) => p.y));
  assert.equal(ys.size, 3); // 4 + 4 + 2
  const pts = [...l.positions.values()].map((p) => `${p.x},${p.y}`);
  assert.equal(new Set(pts).size, 10);
});
