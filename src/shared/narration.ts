// Applies a language model's narration to a real call graph. Pure, so it can be unit-tested.
// The model only refers to nodes by alias (n1, n2…); anything it invents is ignored.
import { contractGraph } from './graph.ts';
import type { FlowGraph } from './types.ts';

export interface Narration {
  title?: unknown;
  summary?: unknown;
  steps?: unknown;
  keep?: unknown;
}

/** n1, n2… in node order. Short ids keep prompts small and are hard for a model to garble. */
export function aliasNodes(graph: FlowGraph): { alias: Map<string, string>; aliasOf: Map<string, string> } {
  const alias = new Map<string, string>();
  const aliasOf = new Map<string, string>();
  graph.nodes.forEach((n, i) => {
    alias.set(`n${i + 1}`, n.id);
    aliasOf.set(n.id, `n${i + 1}`);
  });
  return { alias, aliasOf };
}

/** Returns the narrated graph, or the original graph if the answer has no usable steps. */
export function applyNarration(graph: FlowGraph, r: Narration | undefined, alias: Map<string, string>): FlowGraph {
  if (!r || !Array.isArray(r.steps)) return graph;

  const byId = new Map(graph.nodes.map((n) => [n.id, { ...n }]));
  const keep = new Set<string>(graph.roots);
  let step = 0;
  for (const s of r.steps as { node?: unknown; title?: unknown; explanation?: unknown }[]) {
    if (!s || typeof s !== 'object') continue;
    const id = typeof s.node === 'string' ? alias.get(s.node) : undefined;
    const node = id ? byId.get(id) : undefined;
    if (!node || node.step !== undefined) continue;
    node.step = ++step;
    if (typeof s.title === 'string' && s.title.trim()) node.title = s.title.trim();
    if (typeof s.explanation === 'string' && s.explanation.trim()) node.explanation = s.explanation.trim();
    keep.add(node.id);
  }
  if (step === 0) return graph;

  if (Array.isArray(r.keep)) {
    for (const a of r.keep) {
      const id = typeof a === 'string' ? alias.get(a) : undefined;
      if (id) keep.add(id);
    }
  }

  const { nodes, edges } = contractGraph([...byId.values()], graph.edges, keep);
  return {
    ...graph,
    title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : graph.title,
    summary: typeof r.summary === 'string' && r.summary.trim() ? r.summary.trim() : undefined,
    nodes,
    edges,
    narrated: true,
  };
}
