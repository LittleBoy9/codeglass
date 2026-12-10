import * as vscode from 'vscode';
import type { FlowGraph } from './shared/types';
import { explainFeature, flowFromPosition, UserError, type Report } from './host/flow';
import { FlowPanel } from './host/flowPanel';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('codeflow.explainFeature', async () => {
      const question = await vscode.window.showInputBox({
        title: 'CodeFlow',
        prompt: 'Which feature or flow do you want to understand?',
        placeHolder: 'e.g. How does login work?',
        ignoreFocusOut: true,
      });
      if (!question?.trim()) return;
      await run(context, (report, token) => explainFeature(question.trim(), report, token));
    }),

    vscode.commands.registerCommand('codeflow.flowFromHere', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('CodeFlow: open a file and put the cursor on a function.');
        return;
      }
      const { document, selection } = editor;
      await run(context, (report, token) => flowFromPosition(document.uri, selection.active, report, token));
    }),
  );
}

async function run(
  context: vscode.ExtensionContext,
  build: (report: Report, token: vscode.CancellationToken) => Promise<FlowGraph>,
): Promise<void> {
  const panel = FlowPanel.show(context.extensionUri);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'CodeFlow', cancellable: true },
    async (progress, token) => {
      const report: Report = (message) => {
        progress.report({ message });
        panel.post({ type: 'loading', message });
      };
      try {
        const graph = await build(report, token);
        if (token.isCancellationRequested) return;
        panel.post({ type: 'graph', graph });
      } catch (err) {
        if (token.isCancellationRequested) return;
        const message = err instanceof UserError ? err.message : `Something went wrong: ${String(err)}`;
        if (!(err instanceof UserError)) console.error('[CodeFlow]', err);
        panel.post({ type: 'error', message });
      }
    },
  );
}

export function deactivate(): void {}
