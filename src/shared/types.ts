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
  /** Defined outside the workspace (node_modules), or outside the folder being shown. */
  external?: boolean;
  /** Clicking goes one level deeper: "folder:<path>", "file:<path>" or "fn:<uri>#<line>:<char>". */
  drill?: string;
  /** Short subtitle, e.g. "12 files · 1.4k lines". */
  meta?: string;
  /** Role tag, e.g. "POST /api/auth/login", "Guard", "Event handler". */
  badge?: string;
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
  /** How many imports/calls this arrow stands for (codebase map). */
  weight?: number;
  /**
   * What links the two: a direct call (default), an interface implemented by a class,
   * an event/queue/message handled elsewhere, or a request-pipeline step (guard → handler).
   */
  kind?: 'call' | 'implementation' | 'event' | 'queue' | 'message' | 'pipeline';
  /** Short text on the arrow, e.g. the event name. */
  label?: string;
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
  /** "overview" for codebase-map levels; flows otherwise. */
  view?: 'overview' | 'flow';
  /** Where this level sits in the codebase map, outermost first. */
  crumbs?: { label: string; target: string }[];
  /** Same id = same view updated (e.g. AI descriptions arrived): keep pan/zoom. */
  viewId?: string;
  /** Shown while a model is still working on this view. */
  pending?: string;
  /** Offer a "Describe with …" button: the AI explains this view only when asked. Holds the provider label. */
  describeWith?: string;
}

/** One piece of an AI answer about a view (built and validated by the host: see shared/answer.ts). */
export interface AnswerPart {
  text: string;
  code?: boolean;
  loc?: Loc;
  node?: string;
}

/** An answer to a question asked in the panel's "Ask about this view" box. */
export interface Answer {
  /** Matches the id the webview sent with its question. */
  id: number;
  status: 'done' | 'error';
  parts: AnswerPart[];
  /** Who answered, e.g. "Claude Code CLI". */
  by?: string;
  /** Offer this command as a button, e.g. to choose an AI provider. */
  action?: { label: string; command: 'codeglass.chooseProvider' };
  /** Chat: a flow the answer was based on, to open with "Show flow". */
  flowId?: number;
  /** Chat: what CodeGlass looked at to answer, e.g. "project map", "open file: src/a.ts". */
  used?: string[];
}

/** What the sidebar shows about the AI provider. */
export interface ProviderState {
  label: string;
  state: 'ready' | 'offline' | 'unset' | 'missing';
  detail?: string;
}

/** Extension → chat view (sidebar). */
export type HostToChat =
  | { type: 'status'; status: ProviderState }
  | { type: 'answer'; answer: Answer }
  | { type: 'clear' };

/** Chat view (sidebar) → extension. */
export type ChatToHost =
  | { type: 'ready' }
  | { type: 'ask'; id: number; question: string }
  | { type: 'reveal'; loc: Loc }
  | { type: 'showFlow'; flowId: number }
  | { type: 'command'; command: 'codeglass.chooseProvider' | 'codeglass.overview' | 'codeglass.connectAgent' };

export type HostToWebview =
  | { type: 'loading'; message: string }
  | { type: 'graph'; graph: FlowGraph }
  | { type: 'error'; message: string }
  | { type: 'answer'; answer: Answer };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'reveal'; loc: Loc }
  | { type: 'drill'; target: string }
  /** A question about the graph currently shown; `history` holds earlier Q&A about the same view. */
  | { type: 'ask'; id: number; question: string; history: { question: string; answer: string }[] }
  | { type: 'command'; command: 'codeglass.chooseProvider' }
  /** The "Describe with AI" button. */
  | { type: 'describe' };
