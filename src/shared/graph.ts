// Pure graph algorithms. No vscode or DOM imports, so they can be unit-tested with plain Node.
import type { FlowEdge, FlowNode } from './types.ts';

/**
 * Keep only `keep` nodes. When a kept node reached a kept descendant through
 * dropped nodes, add an indirect edge so the flow stays connected.
 */
export function contractGraph(
  nodes: FlowNode[],
  edges: FlowEdge[],
  keep: Set<string>,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const out = new Map<string, FlowEdge[]>();
  for (const e of edges) {
    const list = out.get(e.from);
    if (list) list.push(e);
    else out.set(e.from, [e]);
  }

  const result: FlowEdge[] = [];
  const seen = new Set<string>();
  const add = (e: FlowEdge) => {
    const key = `${e.from}->${e.to}`;
    if (seen.has(key) || e.from === e.to) return;
    seen.add(key);
    result.push(e);
  };

  for (const from of keep) {
    for (const e of out.get(from) ?? []) {
      if (keep.has(e.to)) {
        add(e);
        continue;
      }
      // Walk through dropped nodes until kept ones are reached.
      const visited = new Set<string>([e.to]);
      const stack = [e.to];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const next of out.get(cur) ?? []) {
          if (visited.has(next.to)) continue;
          visited.add(next.to);
          if (keep.has(next.to)) {
            add({ from, to: next.to, callSites: e.callSites, indirect: true });
          } else {
            stack.push(next.to);
          }
        }
      }
    }
  }

  return { nodes: nodes.filter((n) => keep.has(n.id)), edges: result };
}

/**
 * Drop roots that another root already reaches: if both `loginHandler` and
 * `validateLoginBody` were picked, the flow really starts at `loginHandler`.
 */
export function pruneRoots(roots: string[], edges: { from: string; to: string }[]): string[] {
  const out = new Map<string, string[]>();
  for (const e of edges) {
    const list = out.get(e.from);
    if (list) list.push(e.to);
    else out.set(e.from, [e.to]);
  }
  const unique = [...new Set(roots)];
  const reachedByOther = new Set<string>();
  for (const r of unique) {
    const seen = new Set<string>([r]);
    const stack = [r];
    while (stack.length) {
      for (const next of out.get(stack.pop()!) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
        if (next !== r && unique.includes(next)) reachedByOther.add(next);
      }
    }
  }
  const kept = unique.filter((r) => !reachedByOther.has(r));
  // Roots that all reach each other (mutual recursion): keep the first.
  return kept.length ? kept : unique.slice(0, 1);
}

export interface Point {
  x: number;
  y: number;
}

export interface Layout {
  positions: Map<string, Point>;
  /** Edges that point backwards (recursion / cycles); drawn differently. */
  backEdges: Set<string>;
  width: number;
  height: number;
}

export interface LayoutOptions {
  nodeWidth: number;
  nodeHeight: number;
  hGap: number;
  vGap: number;
  /** Wrap layers wider than this into several rows (overview levels with many parts). */
  maxPerRow?: number;
}

export const edgeKey = (e: { from: string; to: string }) => `${e.from}->${e.to}`;

/**
 * Small layered (Sugiyama-style) layout, top to bottom:
 * break cycles, assign layers by longest path, order layers by barycenter.
 * Good enough for flow graphs of a few hundred nodes, and dependency-free.
 */
export function layoutGraph(
  nodeIds: string[],
  edges: { from: string; to: string }[],
  roots: string[],
  opts: LayoutOptions,
): Layout {
  const ids = new Set(nodeIds);
  const children = new Map<string, string[]>();
  for (const id of nodeIds) children.set(id, []);
  for (const e of edges) {
    if (ids.has(e.from) && ids.has(e.to) && e.from !== e.to) children.get(e.from)!.push(e.to);
  }

  // 1. DFS from roots (then anything left) to find back edges.
  const backEdges = new Set<string>();
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  const order: string[] = [];
  const dfs = (start: string) => {
    const stack: [string, number][] = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [id, i] = top;
      const kids = children.get(id)!;
      if (i < kids.length) {
        top[1]++;
        const k = kids[i];
        const s = state.get(k);
        if (s === 1) backEdges.add(edgeKey({ from: id, to: k }));
        else if (s === undefined) {
          state.set(k, 1);
          stack.push([k, 0]);
        }
      } else {
        state.set(id, 2);
        order.push(id);
        stack.pop();
      }
    }
  };
  for (const r of roots) if (ids.has(r) && !state.has(r)) dfs(r);
  for (const id of nodeIds) if (!state.has(id)) dfs(id);
  order.reverse(); // topological order of the DAG without back edges

  // 2. Longest-path layering.
  const layer = new Map<string, number>();
  for (const id of order) if (!layer.has(id)) layer.set(id, 0);
  for (const id of order) {
    const l = layer.get(id)!;
    for (const k of children.get(id)!) {
      if (backEdges.has(edgeKey({ from: id, to: k }))) continue;
      if ((layer.get(k) ?? 0) < l + 1) layer.set(k, l + 1);
    }
  }

  // Seed each layer in breadth-first discovery order, following edges in the
  // order given (call order), so siblings read left to right like the code.
  const discovery: string[] = [];
  const found = new Set<string>();
  const queue: string[] = [];
  const visit = (id: string) => {
    if (found.has(id)) return;
    found.add(id);
    queue.push(id);
    while (queue.length) {
      const cur = queue.shift()!;
      discovery.push(cur);
      for (const k of children.get(cur)!) {
        if (!found.has(k)) {
          found.add(k);
          queue.push(k);
        }
      }
    }
  };
  for (const r of roots) if (ids.has(r)) visit(r);
  for (const id of nodeIds) visit(id);

  const layers: string[][] = [];
  for (const id of discovery) {
    const l = layer.get(id)!;
    (layers[l] ??= []).push(id);
  }

  // 3. One downward barycenter pass: each node moves under the average position
  //    of its callers. Ties keep discovery (call) order. Upward sweeps would cut a
  //    few more crossings but scramble sibling order, and reading order matters more here.
  const parents = new Map<string, string[]>();
  for (const id of nodeIds) parents.set(id, []);
  for (const [from, kids] of children) {
    for (const k of kids) {
      if (!backEdges.has(edgeKey({ from, to: k }))) parents.get(k)!.push(from);
    }
  }
  const pos = new Map<string, number>();
  layers.forEach((ls) => ls.forEach((id, i) => pos.set(id, i)));
  for (let l = 1; l < layers.length; l++) {
    const ls = layers[l];
    const bary = new Map<string, number>();
    for (const id of ls) {
      const ps = parents.get(id)!;
      bary.set(id, ps.length ? ps.reduce((sum, p) => sum + pos.get(p)!, 0) / ps.length : 0);
    }
    ls.sort((a, b) => bary.get(a)! - bary.get(b)!); // stable: ties keep call order
    ls.forEach((id, i) => pos.set(id, i));
  }

  // 4. Coordinates: wrap very wide layers into rows, then centre each row horizontally.
  const { nodeWidth, nodeHeight, hGap, vGap } = opts;
  const maxPerRow = Math.max(1, opts.maxPerRow ?? Infinity);
  const rows: string[][] = [];
  for (const ls of layers) {
    if (!ls) continue;
    for (let i = 0; i < ls.length; i += maxPerRow) rows.push(ls.slice(i, i + maxPerRow));
  }
  const widest = Math.max(1, ...rows.map((r) => r.length));
  const width = widest * nodeWidth + (widest - 1) * hGap;
  const positions = new Map<string, Point>();
  rows.forEach((row, r) => {
    const rowWidth = row.length * nodeWidth + (row.length - 1) * hGap;
    const offset = (width - rowWidth) / 2;
    row.forEach((id, i) => {
      positions.set(id, { x: offset + i * (nodeWidth + hGap), y: r * (nodeHeight + vGap) });
    });
  });
  const height = rows.length * nodeHeight + Math.max(0, rows.length - 1) * vGap;

  return { positions, backEdges, width, height };
}
