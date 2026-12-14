import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { FlowGraph, HostToWebview, WebviewToHost } from '../shared/types';
import { fromLoc } from './callGraph';

/**
 * One reusable webview panel. `retainContextWhenHidden` is off to save memory;
 * instead the last state is replayed when the webview reloads and says "ready".
 */
export class FlowPanel {
  private static current: FlowPanel | undefined;
  /** Set by the extension: open a deeper level of the codebase map. */
  static onDrill: ((target: string) => void) | undefined;
  /** Set by the extension: describe the graph being shown with the AI (on request). */
  static onDescribe: ((graph: FlowGraph, panel: FlowPanel) => void) | undefined;
  /** Set by the extension: answer a question about the graph being shown. */
  static onAsk: ((question: Extract<WebviewToHost, { type: 'ask' }>, graph: FlowGraph, panel: FlowPanel) => void) | undefined;

  private last: HostToWebview | undefined;
  /** The graph on screen, which questions are about. */
  graph: FlowGraph | undefined;
  private codeColumn: vscode.ViewColumn = vscode.ViewColumn.One;
  private readonly disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri): FlowPanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    if (FlowPanel.current) {
      FlowPanel.current.codeColumn = column;
      FlowPanel.current.panel.reveal(vscode.ViewColumn.Beside, true);
      return FlowPanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      'codeglass.flow',
      'CodeGlass',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist'), vscode.Uri.joinPath(extensionUri, 'media')],
      },
    );
    FlowPanel.current = new FlowPanel(panel, extensionUri);
    FlowPanel.current.codeColumn = column;
    return FlowPanel.current;
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
  ) {
    panel.iconPath = new vscode.ThemeIcon('type-hierarchy');
    panel.webview.html = this.html();
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m: WebviewToHost) => this.onMessage(m), null, this.disposables);
  }

  post(message: HostToWebview): void {
    // Answers aren't replayed after a reload: only the view itself is.
    if (message.type !== 'answer') this.last = message;
    if (message.type === 'graph') {
      this.graph = message.graph;
      this.panel.title = `CodeGlass: ${message.graph.title}`;
    }
    void this.panel.webview.postMessage(message);
  }

  private async onMessage(m: WebviewToHost): Promise<void> {
    if (m.type === 'ready') {
      if (this.last) void this.panel.webview.postMessage(this.last);
    } else if (m.type === 'drill') {
      FlowPanel.onDrill?.(m.target);
    } else if (m.type === 'ask') {
      if (this.graph && typeof m.question === 'string' && m.question.trim()) FlowPanel.onAsk?.(m, this.graph, this);
    } else if (m.type === 'describe') {
      if (this.graph) FlowPanel.onDescribe?.(this.graph, this);
    } else if (m.type === 'command') {
      // Only commands the webview is allowed to trigger.
      if (m.command === 'codeglass.chooseProvider') await vscode.commands.executeCommand(m.command);
    } else if (m.type === 'reveal') {
      const { uri, range } = fromLoc(m.loc);
      // Folders (codebase map) open in the Explorer, not the editor.
      const stat = await vscode.workspace.fs.stat(uri).then(
        (st) => st,
        () => undefined,
      );
      if (stat && stat.type & vscode.FileType.Directory) {
        await vscode.commands.executeCommand('revealInExplorer', uri);
        return;
      }
      try {
        await vscode.window.showTextDocument(uri, {
          viewColumn: this.codeColumn,
          selection: range,
          preserveFocus: false,
        });
      } catch (err) {
        void vscode.window.showErrorMessage(`CodeGlass: could not open ${uri.fsPath}: ${String(err)}`);
      }
    }
  }

  private html(): string {
    const webview = this.panel.webview;
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.css'));
    const nonce = randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <title>CodeGlass</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    FlowPanel.current = undefined;
    for (const d of this.disposables) d.dispose();
  }
}
