// Types shared by the extension host and the webview. No runtime imports here.

/** A source range. Lines and characters are 0-based, like the VS Code API. */
export interface Loc {
  uri: string;
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

export interface FlowNode {
  id: string;
  /** Symbol name, e.g. `login` or `AuthService.verify`. */
  name: string;
  /** Extra info from the language server (container / signature). */
  detail?: string;
  /** function | method | class | constructor | ... */
  kind: string;
  /** Workspace-relative path, used for display and grouping. */
  file: string;
  /** Where the symbol is defined; this is where a click jumps to. */
  loc: Loc;
  /** The whole definition (signature + body). Used to give the model code to read. */
  body: Loc;
  /** Defined outside the workspace (node_modules). Never expanded. */
  external?: boolean;
  // Filled in by the language model, when available:
  step?: number;
  title?: string;
  explanation?: string;
}

export interface FlowEdge {
  from: string;
  to: string;
  /** Where in the caller the call happens. Empty for edges that skip removed nodes. */
  callSites: Loc[];
  /** True when the edge stands in for a path through nodes the model dropped. */
  indirect?: boolean;
}

export interface FlowGraph {
  title: string;
  summary?: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  roots: string[];
  /** The node limit was hit, so some calls were not followed. */
  truncated: boolean;
  /** Steps and explanations came from a language model. */
  narrated: boolean;
  /** Who produced the steps: a model/provider label, or "Offline". Undefined = raw graph. */
  explainedBy?: string;
  /** Warnings to show the user, e.g. "AI explanation failed, showing offline view". */
  notes?: string[];
}

export type HostToWebview =
  | { type: 'loading'; message: string }
  | { type: 'graph'; graph: FlowGraph }
  | { type: 'error'; message: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'reveal'; loc: Loc };
