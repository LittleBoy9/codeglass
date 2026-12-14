import * as vscode from 'vscode';
import type { FlowGraph, Loc } from './shared/types';
import { explainFeature, explainGraph, flowFromPosition, UserError, type Session } from './host/flow';
import { FlowPanel } from './host/flowPanel';
import { CodebaseIndex } from './host/codebaseIndex';
import { Navigator } from './host/explore';
import { FlowHistory, revealLoc } from './host/history';
import { languageServerTimeouts, SLOW_SERVER_NOTE } from './host/languageServer';
import { chooseProvider, currentProvider, providerLabel, resolveLlm, setApiKey } from './host/llm';
import { AgentServer } from './host/agentServer';
import { answerAboutView } from './host/ask';
import { ChatView } from './host/chatView';
import { AGENT_INSTRUCTIONS, agentTools } from './host/agentTools';

export function activate(context: vscode.ExtensionContext): void {
  // Activity bar → "Flows": recent flows per workspace, each expandable into its steps.
  const history = new FlowHistory(context.workspaceState);
  const tree = vscode.window.createTreeView('codeglass.flows', { treeDataProvider: history, showCollapseAll: true });

  // Codebase map: workspace → folders → files → functions → flows, built level by level.
  const index = new CodebaseIndex();
  const navigator = new Navigator(index);
  const showMap = (target: string) => openMap(context, navigator, target);
  FlowPanel.onDrill = showMap;
  FlowPanel.onDescribe = (graph, panel) => void describeShown(context, navigator, graph, panel);
  FlowPanel.onAsk = (m, graph, panel) => void askAboutView(context, m.id, m.question, m.history, graph, panel);

  // MCP server for AI agents (Claude Code, Cursor, Codex…). Its own Navigator, so an agent's
  // request never cancels what the user is looking at.
  const agentNavigator = new Navigator(index);
  const tools = agentTools({
    index,
    navigator: agentNavigator,
    showMap,
    showFlow: async (graph, question) => {
      FlowPanel.show(context.extensionUri).post({ type: 'graph', graph });
      await history.add(question, graph);
    },
  });
  // Sidebar chat: ask anything about the codebase, with the provider status on top.
  const chat = new ChatView(context, { index, navigator: agentNavigator }, async (graph, question) => {
    FlowPanel.show(context.extensionUri).post({ type: 'graph', graph });
    await history.add(question, graph);
  });
  context.subscriptions.push(
    chat,
    vscode.window.registerWebviewViewProvider(ChatView.id, chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('codeglass.clearChat', () => chat.clear()),
    vscode.commands.registerCommand('codeglass.openChat', () => vscode.commands.executeCommand(`${ChatView.id}.focus`)),
  );

  const agent = new AgentServer(context, String(context.extension.packageJSON.version ?? ''), AGENT_INSTRUCTIONS, () => tools);
  void agent.restore();

  // Status bar entry, so CodeGlass is easy to find: click to explain a feature.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'codeglass.menu';
  status.text = '$(type-hierarchy) CodeGlass';
  const updateTooltip = () => {
    status.tooltip = new vscode.MarkdownString(
      `**CodeGlass**: map the codebase or explain a feature\n\nAI: ${providerLabel()}\n\n[Change AI provider](command:codeglass.chooseProvider)\n\n` +
        (agent.url ? `Agent server: on (${agent.url}) · [Manage](command:codeglass.connectAgent)` : `[Connect an AI agent (MCP)](command:codeglass.connectAgent)`),
    );
    status.tooltip.isTrusted = { enabledCommands: ['codeglass.chooseProvider', 'codeglass.connectAgent'] };
  };
  updateTooltip();
  status.show();

  agent.onDidChange.event(updateTooltip);

  context.subscriptions.push(
    status,
    tree,
    index,
    agent,

    vscode.commands.registerCommand('codeglass.overview', () => showMap('root')),
    vscode.commands.registerCommand('codeglass.overviewHere', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target || target.scheme !== 'file') return showMap('root');
      const stat = await vscode.workspace.fs.stat(target);
      return showMap(`${stat.type & vscode.FileType.Directory ? 'folder' : 'file'}:${target.fsPath}`);
    }),
    vscode.commands.registerCommand('codeglass.menu', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: '$(map) Codebase map', detail: 'Overview of the whole codebase; click into any part to go deeper', command: 'codeglass.overview' },
          { label: '$(comment-discussion) Ask about this codebase (chat)…', detail: 'Ask anything; answers link to the exact lines', command: 'codeglass.openChat' },
          { label: '$(question) Explain a feature…', detail: 'e.g. "How does login work?"', command: 'codeglass.explainFeature' },
          { label: '$(type-hierarchy) Flow from the function at the cursor', detail: 'Everything the current function calls, step by step', command: 'codeglass.flowFromHere' },
          { label: '$(settings-gear) Choose AI provider…', detail: `Now: ${providerLabel()}`, command: 'codeglass.chooseProvider' },
          { label: '$(plug) Connect an AI agent (MCP)…', detail: agent.url ? `On: ${agent.url}` : 'Let Claude Code, Cursor or Codex use the codebase map and flows', command: 'codeglass.connectAgent' },
        ],
        { title: 'CodeGlass' },
      );
      if (pick) await vscode.commands.executeCommand(pick.command);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codeglass')) updateTooltip();
    }),

    vscode.commands.registerCommand('codeglass.explainFeature', async () => {
      const question = await vscode.window.showInputBox({
        title: 'CodeGlass',
        prompt: 'Which feature or flow do you want to understand?',
        placeHolder: 'e.g. How does login work?',
        ignoreFocusOut: true,
      });
      if (!question?.trim()) return;
      await run(context, history, question.trim(), (s) => explainFeature(question.trim(), { ...s, index }));
    }),

    vscode.commands.registerCommand('codeglass.flowFromHere', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('CodeGlass: open a file and put the cursor on a function.');
        return;
      }
      const { document, selection } = editor;
      const word = document.getText(document.getWordRangeAtPosition(selection.active)) || 'selection';
      await run(context, history, `Flow from ${word}`, (s) => flowFromPosition(document.uri, selection.active, { ...s, index }), autoDescribe());
    }),

    vscode.commands.registerCommand('codeglass.chooseProvider', async () => {
      if (await chooseProvider(context)) {
        void vscode.window.showInformationMessage(`CodeGlass will use: ${providerLabel()}`);
      }
    }),

    vscode.commands.registerCommand('codeglass.setApiKey', () => setApiKey(context)),

    vscode.commands.registerCommand('codeglass.connectAgent', async () => {
      let server;
      try {
        server = await agent.start();
      } catch (err) {
        void vscode.window.showErrorMessage(`CodeGlass: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const pick = await vscode.window.showQuickPick(
        [
          { id: 'claude', label: '$(plug) Add to Claude Code', detail: 'Runs "claude mcp add" for this project (local scope: kept in your Claude config, never committed)' },
          { id: 'copy-claude', label: '$(copy) Copy the Claude Code command', detail: 'To run it yourself in a terminal in this project' },
          { id: 'copy-json', label: '$(json) Copy MCP config for other agents', detail: 'Cursor, Windsurf, Codex, VS Code (.vscode/mcp.json): an HTTP server with a token header' },
          { id: 'stop', label: '$(debug-stop) Stop the agent server', detail: `Running at ${server.url}` },
        ],
        { title: `CodeGlass agent server: ${server.url}`, placeHolder: 'Agents connect while this VS Code window is open' },
      );
      if (!pick) return;
      if (pick.id === 'stop') {
        await agent.stop();
        void vscode.window.showInformationMessage('CodeGlass: agent server stopped. It stays off until you connect an agent again.');
      } else if (pick.id === 'copy-claude') {
        await vscode.env.clipboard.writeText(agent.claudeCommand(server));
        void vscode.window.showInformationMessage('CodeGlass: command copied. Run it in a terminal in this project, then start a new Claude Code session.');
      } else if (pick.id === 'copy-json') {
        await vscode.env.clipboard.writeText(agent.jsonConfig(server));
        void vscode.window.showInformationMessage('CodeGlass: MCP config copied. Paste it into your agent\'s MCP settings. It contains a private token: keep it out of git.');
      } else {
        try {
          await agent.addToClaudeCode(server);
          void vscode.window.showInformationMessage('CodeGlass: added to Claude Code for this project. Start a new Claude Code session here (or run /mcp) to use it.');
        } catch (err) {
          void vscode.window.showErrorMessage(`CodeGlass: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }),

    vscode.commands.registerCommand('codeglass.openFlow', (id: string) => {
      const entry = history.get(id);
      if (!entry) return;
      FlowPanel.show(context.extensionUri).post({ type: 'graph', graph: entry.graph });
    }),
    vscode.commands.registerCommand('codeglass.reveal', (loc: Loc) => revealLoc(loc)),
    vscode.commands.registerCommand('codeglass.removeFlow', (item?: { entry?: { id: string } }) => {
      if (item?.entry) return history.remove(item.entry.id);
    }),
    vscode.commands.registerCommand('codeglass.clearHistory', () => history.clear()),
  );
}

async function run(
  context: vscode.ExtensionContext,
  history: FlowHistory,
  question: string,
  build: (s: Session) => Promise<FlowGraph>,
  useAi = true,
): Promise<void> {
  // Resolve the model before showing progress: the first run asks the user to pick one.
  // Without AI (descriptions on request), show the offline view with a "Describe" button.
  const resolved = useAi ? await resolveLlm(context) : {};
  if ('cancelled' in resolved && resolved.cancelled) return;

  const panel = FlowPanel.show(context.extensionUri);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'CodeGlass', cancellable: true },
    async (progress, token) => {
      const session: Session = {
        llm: resolved.llm,
        token,
        notes: resolved.note ? [`${resolved.note} Showing the offline view.`] : [],
        report: (message) => {
          progress.report({ message });
          panel.post({ type: 'loading', message });
        },
      };
      const timeoutsBefore = languageServerTimeouts();
      try {
        let graph = withSlowServerNote(await build(session), timeoutsBefore);
        if (token.isCancellationRequested) return;
        if (!useAi) graph = { ...graph, describeWith: describeLabel() };
        panel.post({ type: 'graph', graph });
        await history.add(question, graph);
      } catch (err) {
        if (token.isCancellationRequested) return;
        const message = err instanceof UserError ? err.message : `Something went wrong: ${String(err)}`;
        if (!(err instanceof UserError)) console.error('[CodeGlass]', err);
        panel.post({ type: 'error', message });
      }
    },
  );
}

/** "Ask about this view": the chosen AI answers with the view's boxes, arrows and code as context. */
async function askAboutView(
  context: vscode.ExtensionContext,
  id: number,
  question: string,
  history: { question: string; answer: string }[],
  graph: FlowGraph,
  panel: FlowPanel,
): Promise<void> {
  const fail = (text: string, chooseProvider = false) =>
    panel.post({ type: 'answer', answer: { id, status: 'error', parts: [{ text }], action: chooseProvider ? { label: 'Choose AI provider', command: 'codeglass.chooseProvider' } : undefined } });
  const resolved = await resolveLlm(context);
  if (resolved.cancelled) return fail('No AI provider chosen, so there is no one to ask yet.', true);
  if (!resolved.llm) {
    return fail(resolved.note ?? 'Answering questions needs an AI provider, and CodeGlass is in Offline mode. Choose Claude Code, Copilot, Ollama or another provider.', true);
  }
  const cts = new vscode.CancellationTokenSource();
  try {
    const parts = await answerAboutView(question.trim().slice(0, 2000), Array.isArray(history) ? history.slice(-3) : [], graph, resolved.llm, cts.token);
    panel.post({ type: 'answer', answer: { id, status: 'done', parts, by: resolved.llm.label } });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    cts.dispose();
  }
}

/** Open one level of the codebase map: structure right away, AI descriptions when they arrive. */
let mapNavigation: vscode.CancellationTokenSource | undefined;
async function openMap(context: vscode.ExtensionContext, navigator: Navigator, target: string): Promise<void> {
  // Descriptions on request (the default): no AI and no provider prompt just to look at the map.
  const auto = autoDescribe();
  const resolved = auto ? await resolveLlm(context) : {};
  if ('cancelled' in resolved && resolved.cancelled) return;
  mapNavigation?.cancel();
  const cts = (mapNavigation = new vscode.CancellationTokenSource());
  const panel = FlowPanel.show(context.extensionUri);

  // Most levels build in well under a second; only show a spinner if this one doesn't.
  let lastMessage = 'Building the codebase map…';
  const slow = setTimeout(() => panel.post({ type: 'loading', message: lastMessage }), 250);
  const session: Session = {
    token: cts.token,
    notes: [],
    report: (message) => {
      lastMessage = message;
    },
  };
  const timeoutsBefore = languageServerTimeouts();
  try {
    let graph = withSlowServerNote(await navigator.view(target, session), timeoutsBefore);
    clearTimeout(slow);
    if (cts.token.isCancellationRequested) return;
    if ('note' in resolved && resolved.note) graph = { ...graph, notes: [...(graph.notes ?? []), resolved.note] };
    if (auto) graph = navigator.enrichInBackground(graph, 'llm' in resolved ? resolved.llm : undefined, (updated) => panel.post({ type: 'graph', graph: updated }));
    else if (!graph.explainedBy || graph.explainedBy === 'Offline') graph = { ...graph, describeWith: describeLabel() };
    panel.post({ type: 'graph', graph });
  } catch (err) {
    clearTimeout(slow);
    if (cts.token.isCancellationRequested) return;
    console.error('[CodeGlass]', err);
    panel.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
}

const autoDescribe = () => vscode.workspace.getConfiguration('codeglass').get<string>('aiDescriptions', 'onRequest') === 'auto';

/** Label for the "Describe with …" button; undefined (no button) when the user chose Offline. */
function describeLabel(): string | undefined {
  const p = currentProvider();
  if (p === 'offline') return undefined;
  return p === 'auto' ? 'AI' : providerLabel();
}

/** The "Describe with AI" button: explain the view on screen now. */
async function describeShown(context: vscode.ExtensionContext, navigator: Navigator, graph: FlowGraph, panel: FlowPanel): Promise<void> {
  const resolved = await resolveLlm(context);
  if (resolved.cancelled) return;
  const llm = resolved.llm;
  if (!llm) {
    panel.post({ type: 'graph', graph: { ...graph, describeWith: undefined, notes: [...(graph.notes ?? []), resolved.note ?? 'No AI provider is set up, so this stays the offline view.'] } });
    return;
  }
  const done = (g: FlowGraph) => panel.post({ type: 'graph', graph: { ...g, describeWith: undefined } });
  // Map levels and flows opened from the map: the navigator describes them (and caches the result).
  if (graph.viewId && navigator.current === graph.viewId) {
    done(navigator.enrichInBackground({ ...graph, explainedBy: undefined }, llm, done));
    return;
  }
  // A flow from a command: narrate it.
  done({ ...graph, pending: `${llm.label} is explaining this flow…` });
  const s: Session = { llm, token: new vscode.CancellationTokenSource().token, notes: [], report: () => {} };
  const explained = await explainGraph(graph, `What happens when ${graph.title} runs?`, s, { offlineFallback: false }).catch(() => undefined);
  done(explained ? { ...explained, viewId: graph.viewId, crumbs: graph.crumbs, pending: undefined } : { ...graph, pending: undefined, notes: [...(graph.notes ?? []), ...s.notes] });
}

/** If a language-server request timed out while building this graph, say that calls may be missing. */
function withSlowServerNote(graph: FlowGraph, timeoutsBefore: number): FlowGraph {
  if (languageServerTimeouts() === timeoutsBefore || graph.notes?.includes(SLOW_SERVER_NOTE)) return graph;
  return { ...graph, notes: [...(graph.notes ?? []), SLOW_SERVER_NOTE] };
}

export function deactivate(): void {}
