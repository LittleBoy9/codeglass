import * as vscode from 'vscode';
import type { FlowGraph, FlowNode, Loc } from '../shared/types';

/** Flows kept per workspace. Graphs are small (tens of KB), so a handful is cheap. */
const MAX_FLOWS = 15;
const STATE_KEY = 'codeglass.history';

export interface FlowEntry {
  id: string;
  /** What the user asked, or the function they started from. */
  question: string;
  createdAt: number;
  graph: FlowGraph;
}

type Item = { kind: 'flow'; entry: FlowEntry } | { kind: 'step'; entry: FlowEntry; node: FlowNode };

/** The "Flows" sidebar: recent flows, each expandable into its steps. */
export class FlowHistory implements vscode.TreeDataProvider<Item> {
  private readonly changed = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly state: vscode.Memento) {}

  private get entries(): FlowEntry[] {
    return this.state.get<FlowEntry[]>(STATE_KEY, []);
  }

  async add(question: string, graph: FlowGraph): Promise<FlowEntry> {
    const entry: FlowEntry = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, question, createdAt: Date.now(), graph };
    // Asking the same thing again replaces the old entry instead of piling up duplicates.
    const rest = this.entries.filter((e) => e.question !== question);
    await this.state.update(STATE_KEY, [entry, ...rest].slice(0, MAX_FLOWS));
    this.changed.fire(undefined);
    return entry;
  }

  get(id: string): FlowEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  async remove(id: string): Promise<void> {
    await this.state.update(STATE_KEY, this.entries.filter((e) => e.id !== id));
    this.changed.fire(undefined);
  }

  async clear(): Promise<void> {
    await this.state.update(STATE_KEY, []);
    this.changed.fire(undefined);
  }

  getChildren(item?: Item): Item[] {
    if (!item) return this.entries.map((entry) => ({ kind: 'flow', entry }));
    if (item.kind === 'step') return [];
    const nodes = item.entry.graph.nodes;
    const stepped = nodes.filter((n) => n.step !== undefined).sort((a, b) => a.step! - b.step!);
    return (stepped.length ? stepped : nodes).map((node) => ({ kind: 'step', entry: item.entry, node }));
  }

  getTreeItem(item: Item): vscode.TreeItem {
    if (item.kind === 'flow') {
      const { entry } = item;
      const g = entry.graph;
      const t = new vscode.TreeItem(entry.question, vscode.TreeItemCollapsibleState.Collapsed);
      t.id = entry.id;
      t.iconPath = new vscode.ThemeIcon('type-hierarchy');
      t.description = `${g.explainedBy === 'Offline' ? 'offline' : g.explainedBy ?? 'raw'} · ${timeAgo(entry.createdAt)}`;
      t.tooltip = new vscode.MarkdownString(
        [`**${g.title}**`, g.summary, `${g.nodes.length} functions · ${new Date(entry.createdAt).toLocaleString()}`].filter(Boolean).join('\n\n'),
      );
      t.contextValue = 'codeglass.flow';
      t.command = { command: 'codeglass.openFlow', title: 'Open Flow', arguments: [entry.id] };
      return t;
    }

    const { node } = item;
    const label = node.step !== undefined ? `${node.step}. ${node.title ?? node.name}` : node.title ?? node.name;
    const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    t.id = `${item.entry.id}/${node.id}`;
    t.iconPath = new vscode.ThemeIcon(node.external ? 'library' : node.kind === 'method' ? 'symbol-method' : 'symbol-function');
    t.description = `${node.file.split('/').pop()}:${node.loc.startLine + 1}`;
    t.tooltip = new vscode.MarkdownString([`\`${node.name}\` · ${node.file}:${node.loc.startLine + 1}`, node.explanation].filter(Boolean).join('\n\n'));
    t.command = { command: 'codeglass.reveal', title: 'Go to Code', arguments: [node.loc] };
    return t;
  }
}

export function revealLoc(loc: Loc, column?: vscode.ViewColumn): Thenable<unknown> {
  const uri = vscode.Uri.parse(loc.uri);
  const range = new vscode.Range(loc.startLine, loc.startChar, loc.endLine, loc.endChar);
  return vscode.window.showTextDocument(uri, { selection: range, viewColumn: column, preserveFocus: false });
}

function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
