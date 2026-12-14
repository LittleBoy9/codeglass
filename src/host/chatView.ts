// The "Chat" view in the CodeGlass sidebar: which AI is connected, and a chat about the
// whole codebase. Answers come from host/chat.ts; this file is the view and its messages.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Answer, ChatToHost, FlowGraph, HostToChat } from '../shared/types';
import { answerChat, type ChatDeps, type ChatTurn } from './chat';
import { revealLoc } from './history';
import { providerStatus, resolveLlm } from './llm';

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly id = 'codeglass.chat';
  private view?: vscode.WebviewView;
  private readonly turns: ChatTurn[] = [];
  private readonly flows = new Map<number, FlowGraph>();
  private nextFlowId = 1;
  private running?: vscode.CancellationTokenSource;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: ChatDeps,
    private readonly showFlow: (graph: FlowGraph, question: string) => Promise<void>,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('codeglass.provider') || e.affectsConfiguration('codeglass.model') || e.affectsConfiguration('codeglass.cliPath')) this.postStatus();
      }),
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist'), vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: ChatToHost) => void this.onMessage(m), null, this.disposables);
    view.onDidChangeVisibility(() => view.visible && this.postStatus(), null, this.disposables);
  }

  private post(m: HostToChat) {
    void this.view?.webview.postMessage(m);
  }

  postStatus() {
    this.post({ type: 'status', status: providerStatus() });
  }

  clear() {
    this.running?.cancel();
    this.turns.length = 0;
    this.flows.clear();
    this.post({ type: 'clear' });
  }

  private async onMessage(m: ChatToHost) {
    switch (m.type) {
      case 'ready':
        this.postStatus();
        break;
      case 'reveal':
        await revealLoc(m.loc);
        break;
      case 'showFlow': {
        const graph = this.flows.get(m.flowId);
        if (graph) await this.showFlow(graph, graph.title);
        break;
      }
      case 'command':
        if (m.command === 'codeglass.chooseProvider' || m.command === 'codeglass.overview' || m.command === 'codeglass.connectAgent') {
          await vscode.commands.executeCommand(m.command);
          this.postStatus();
        }
        break;
      case 'ask':
        if (typeof m.question === 'string' && m.question.trim()) await this.ask(m.id, m.question.trim().slice(0, 4000));
        break;
    }
  }

  private async ask(id: number, question: string) {
    const answer = (a: Omit<Answer, 'id'>) => this.post({ type: 'answer', answer: { id, ...a } });
    const resolved = await resolveLlm(this.context);
    this.postStatus();
    if (resolved.cancelled || !resolved.llm) {
      return answer({
        status: 'error',
        parts: [{ text: resolved.note ?? 'Chat needs an AI provider. CodeGlass is in Offline mode (or none is chosen yet).' }],
        action: { label: 'Choose AI provider', command: 'codeglass.chooseProvider' },
      });
    }
    this.running?.cancel();
    const cts = (this.running = new vscode.CancellationTokenSource());
    try {
      const result = await answerChat(question, this.turns, resolved.llm, this.deps, cts.token);
      let flowId: number | undefined;
      if (result.flow) {
        flowId = this.nextFlowId++;
        this.flows.set(flowId, result.flow);
      }
      this.turns.push({ question, answer: result.parts.map((p) => p.text).join('') });
      answer({ status: 'done', parts: result.parts, by: resolved.llm.label, flowId, used: result.used });
    } catch (err) {
      if (cts.token.isCancellationRequested) return;
      answer({ status: 'error', parts: [{ text: err instanceof Error ? err.message : String(err) }] });
    } finally {
      cts.dispose();
      if (this.running === cts) this.running = undefined;
    }
  }

  private html(webview: vscode.Webview): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'chat.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.css'));
    const nonce = randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <title>CodeGlass Chat</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  dispose() {
    this.running?.cancel();
    for (const d of this.disposables) d.dispose();
  }
}
