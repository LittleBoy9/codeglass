// One level of the codebase map: the parts of a folder (or of the whole workspace),
// how big they are, and which part imports which. Pure Node, testable without VS Code.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FlowEdge, FlowGraph, FlowNode, Loc } from '../shared/types';
import type { FileInfo } from './indexer';

/** Keep a level readable: the biggest parts are shown, the rest folded into "+N more". */
export const MAX_PARTS = 40;
const MAX_OUTSIDE = 6;
const MAX_EDGES = 120;

export const fileUri = (p: string) => pathToFileURL(p).href;
const pointLoc = (p: string, line = 0): Loc => ({ uri: fileUri(p), startLine: line, startChar: 0, endLine: line, endChar: 0 });

interface Part {
  id: string; // absolute path
  label: string;
  kind: 'folder' | 'file';
  files: number;
  lines: number;
  exports: string[];
}

const isUnder = (p: string, dir: string) =>
  p === dir || (p.length > dir.length && p.startsWith(dir) && (dir.endsWith(path.sep) || p[dir.length] === path.sep));

/**
 * The parts one level below `scope`: subfolders and files of a folder, or the
 * workspace folders themselves at the top. Single-child folder chains are
 * compacted ("src/modules") like VS Code's explorer does.
 */
function partsOf(index: Map<string, FileInfo>, scope: string[]): Part[] {
  const parts = new Map<string, Part>();
  const add = (id: string, label: string, kind: Part['kind'], f: FileInfo) => {
    let p = parts.get(id);
    if (!p) parts.set(id, (p = { id, label, kind, files: 0, lines: 0, exports: [] }));
    p.files++;
    p.lines += f.lines;
    if (p.exports.length < 12) for (const e of f.exports) if (p.exports.length < 12 && !p.exports.includes(e)) p.exports.push(e);
  };

  if (scope.length > 1) {
    for (const f of index.values()) {
      const root = scope.find((d) => isUnder(f.path, d));
      if (root) add(root, path.basename(root), 'folder', f);
    }
    return [...parts.values()];
  }

  const dir = scope[0];
  const subdirFiles = new Map<string, FileInfo[]>();
  for (const f of index.values()) {
    if (!isUnder(f.path, dir) || f.path === dir) continue;
    const seg = f.path.slice(dir.endsWith(path.sep) ? dir.length : dir.length + 1).split(path.sep);
    if (seg.length === 1) add(f.path, seg[0], 'file', f);
    else {
      const list = subdirFiles.get(seg[0]);
      if (list) list.push(f);
      else subdirFiles.set(seg[0], [f]);
    }
  }
  for (const [name, files] of subdirFiles) {
    // Compact chains: if every file sits under the same single subfolder, merge it in.
    let id = path.join(dir, name);
    let label = name;
    for (;;) {
      // Stops at the first file that sits directly in `id` or under a different subfolder.
      let only: string | undefined;
      for (const f of files) {
        const rest = f.path.slice(id.length + 1);
        const cut = rest.indexOf(path.sep);
        const first = cut < 0 ? undefined : rest.slice(0, cut);
        if (first === undefined || (only !== undefined && first !== only)) {
          only = undefined;
          break;
        }
        only = first;
      }
      if (only === undefined) break;
      id = path.join(id, only);
      label = `${label}/${only}`;
    }
    for (const f of files) add(id, label, 'folder', f);
  }
  return [...parts.values()];
}

function readmeSummary(dir: string): string | undefined {
  for (const name of ['README.md', 'readme.md', 'README']) {
    try {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      const para = text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .find((p) => p && !p.startsWith('#') && !p.startsWith('![') && !p.startsWith('<') && !p.startsWith('[!['));
      if (para) {
        const clean = para.replace(/\s+/g, ' ').replace(/[*_`]/g, '');
        return clean.length > 240 ? clean.slice(0, 237) + '…' : clean;
      }
    } catch {
      // no readme
    }
  }
  return undefined;
}

const fmtLines = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

export interface LevelOptions {
  title: string;
  /** Workspace roots, to label nodes outside the scope with a readable path. */
  roots: string[];
}

/** Build the graph for one level of the codebase map. */
export function buildLevel(index: Map<string, FileInfo>, scope: string[], opts: LevelOptions): FlowGraph {
  let parts = partsOf(index, scope).sort((a, b) => b.lines - a.lines);
  let folded: Part[] = [];
  if (parts.length > MAX_PARTS) {
    folded = parts.slice(MAX_PARTS - 1);
    parts = parts.slice(0, MAX_PARTS - 1);
  }
  // Every lookup below is per file, but runs once per import (100k+ on big repos): memoize them.
  const memo = <T>(fn: (p: string) => T) => {
    const cache = new Map<string, T>();
    return (p: string): T => {
      let v = cache.get(p);
      if (v === undefined && !cache.has(p)) cache.set(p, (v = fn(p)));
      return v as T;
    };
  };
  const partOf = memo((p: string) => parts.find((x) => isUnder(p, x.id)) ?? (folded.some((x) => isUnder(p, x.id)) ? FOLDED : undefined));
  const inScope = memo((p: string) => scope.some((d) => isUnder(p, d)));

  // Edges between parts, and to/from the strongest neighbours outside the scope.
  // The first import behind each edge becomes its click target; it's turned into a Loc only at the end.
  const edges = new Map<string, Map<string, { from: string; to: string; weight: number; file: string; line: number }>>();
  const outside = new Map<string, { weight: number }>();
  const outsideKey = memo((p: string) => {
    // The folder next to the scope that contains p: server/src/auth vs server/src/users → users.
    const root = opts.roots.find((r) => isUnder(p, r)) ?? path.dirname(p);
    const scopeDir = scope.length === 1 ? scope[0] : root;
    let common = scopeDir;
    while (!isUnder(p, common) && path.dirname(common) !== common) common = path.dirname(common);
    const rel = path.relative(common, p).split(path.sep);
    return rel.length > 1 ? path.join(common, rel[0]) : p;
  });
  const addEdge = (from: string, to: string, file: string, line: number) => {
    if (from === to) return;
    let byTo = edges.get(from);
    if (!byTo) edges.set(from, (byTo = new Map()));
    const e = byTo.get(to);
    if (e) e.weight++;
    else byTo.set(to, { from, to, weight: 1, file, line });
  };

  for (const f of index.values()) {
    const fromInside = inScope(f.path);
    const fromPart = fromInside ? partOf(f.path) : undefined;
    // Files outside the scope matter only for their imports into it.
    if (fromInside && !fromPart) continue;
    for (const imp of f.imports) {
      const toInside = inScope(imp.target);
      if (fromInside && toInside) {
        const toPart = partOf(imp.target);
        if (toPart) addEdge(fromPart!.id, toPart.id, f.path, imp.line);
      } else if (fromInside) {
        const key = outsideKey(imp.target);
        outside.set(key, { weight: (outside.get(key)?.weight ?? 0) + 1 });
        addEdge(fromPart!.id, key, f.path, imp.line);
      } else if (toInside) {
        const toPart = partOf(imp.target);
        if (!toPart) continue;
        const key = outsideKey(f.path);
        outside.set(key, { weight: (outside.get(key)?.weight ?? 0) + 1 });
        addEdge(key, toPart.id, f.path, imp.line);
      }
    }
  }

  const keepOutside = new Set([...outside].sort((a, b) => b[1].weight - a[1].weight).slice(0, MAX_OUTSIDE).map(([k]) => k));
  const nodes: FlowNode[] = [];
  const relToRoot = (p: string) => {
    const root = opts.roots.find((r) => isUnder(p, r));
    return root ? path.join(path.basename(root), path.relative(root, p)) : p;
  };

  for (const p of parts) {
    const isFolder = p.kind === 'folder';
    nodes.push({
      id: p.id,
      name: p.label,
      kind: p.kind,
      file: relToRoot(p.id),
      loc: pointLoc(p.id),
      body: pointLoc(p.id),
      drill: `${p.kind}:${p.id}`,
      meta: isFolder ? `${p.files} file${p.files === 1 ? '' : 's'} · ${fmtLines(p.lines)} lines` : `${fmtLines(p.lines)} lines`,
      explanation: (isFolder ? readmeSummary(p.id) : undefined) ?? (p.exports.length ? `Defines ${p.exports.slice(0, 6).join(', ')}${p.exports.length > 6 ? '…' : ''}` : undefined),
    });
  }
  if (folded.length) {
    const files = folded.reduce((s, p) => s + p.files, 0);
    nodes.push({
      id: FOLDED.id,
      name: `+${folded.length} more`,
      kind: 'group',
      file: folded.map((p) => p.label).slice(0, 20).join(', '),
      loc: pointLoc(scope[0]),
      body: pointLoc(scope[0]),
      meta: `${files} files`,
      explanation: `Smaller parts: ${folded.map((p) => p.label).slice(0, 15).join(', ')}${folded.length > 15 ? '…' : ''}`,
    });
  }
  for (const key of keepOutside) {
    const isFile = index.has(key);
    nodes.push({
      id: key,
      name: path.basename(key),
      kind: isFile ? 'file' : 'folder',
      file: relToRoot(key),
      loc: pointLoc(key),
      body: pointLoc(key),
      drill: `${isFile ? 'file' : 'folder'}:${key}`,
      meta: 'outside this folder',
      external: true,
    });
  }

  // NestJS: a shortcut into this area's HTTP endpoints.
  let routeCount = 0;
  let controllerCount = 0;
  for (const f of index.values()) {
    if (!f.nest?.controllers.length || !inScope(f.path)) continue;
    controllerCount += f.nest.controllers.length;
    routeCount += f.nest.controllers.reduce((n, c) => n + c.routes.length, 0);
  }
  if (routeCount) {
    nodes.unshift({
      id: '__routes__',
      name: 'API routes',
      kind: 'routes',
      file: '',
      loc: pointLoc(scope[0]),
      body: pointLoc(scope[0]),
      drill: `routes:${scope.join('|')}`,
      meta: `${routeCount} route${routeCount === 1 ? '' : 's'} · ${controllerCount} controller${controllerCount === 1 ? '' : 's'}`,
      explanation: 'NestJS HTTP endpoints in this part of the code. Click to browse them by controller, then open any route to see its whole request flow.',
    });
  }

  const ids = new Set(nodes.map((n) => n.id));
  let edgeList: (FlowEdge & { weight: number })[] = [...edges.values()]
    .flatMap((byTo) => [...byTo.values()])
    .filter((e) => ids.has(e.from) && ids.has(e.to))
    .map((e) => ({ from: e.from, to: e.to, weight: e.weight, callSites: [pointLoc(e.file, e.line)] }));
  // A level with hundreds of arrows is unreadable: keep the strongest, but at least one per part.
  let notes: string[] | undefined;
  if (edgeList.length > MAX_EDGES) {
    const byWeight = [...edgeList].sort((a, b) => b.weight - a.weight);
    const keep = new Set(byWeight.slice(0, MAX_EDGES));
    for (const n of nodes) {
      const strongest = byWeight.find((e) => e.from === n.id || e.to === n.id);
      if (strongest) keep.add(strongest);
    }
    notes = [`Showing the ${keep.size} strongest of ${edgeList.length} connections.`];
    edgeList = edgeList.filter((e) => keep.has(e));
  }
  const totalFiles = parts.reduce((s, p) => s + p.files, 0) + folded.reduce((s, p) => s + p.files, 0);
  const totalLines = parts.reduce((s, p) => s + p.lines, 0) + folded.reduce((s, p) => s + p.lines, 0);

  return {
    title: opts.title,
    summary: `${totalFiles} files, ${fmtLines(totalLines)} lines in ${parts.length + folded.length} parts. Arrows show which part imports which; thicker means more imports. Click a part to go inside.`,
    nodes,
    edges: edgeList,
    roots: [],
    truncated: false,
    narrated: false,
    view: 'overview',
    notes,
  };
}

const FOLDED = { id: '__folded__', label: 'more', kind: 'folder' as const, files: 0, lines: 0, exports: [] };
