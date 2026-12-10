import * as vscode from 'vscode';
import type { FlowGraph } from './shared/types';
import { explainFeature, flowFromPosition, UserError, type Session } from './host/flow';
import { FlowPanel } from './host/flowPanel';
import { chooseProvider, providerLabel, resolveLlm, setApiKey } from './host/llm';

export function activate(context: vscode.ExtensionContext): void {
  // Status bar entry, so CodeFlow is easy to find: click to explain a feature.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'codeflow.explainFeature';
  status.text = '$(type-hierarchy) CodeFlow';
  const updateTooltip = () => {
    status.tooltip = new vscode.MarkdownString(
      `**CodeFlow**: explain a feature as a step-by-step flow\n\nAI: ${providerLabel()}\n\n[Change AI provider](command:codeflow.chooseProvider)`,
    );
    status.tooltip.isTrusted = { enabledCommands: ['codeflow.chooseProvider'] };
  };
  updateTooltip();
  status.show();

  context.subscriptions.push(
    status,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codeflow')) updateTooltip();
    }),

    vscode.commands.registerCommand('codeflow.explainFeature', async () => {
      const question = await vscode.window.showInputBox({
        title: 'CodeFlow',
        prompt: 'Which feature or flow do you want to understand?',
        placeHolder: 'e.g. How does login work?',
        ignoreFocusOut: true,
      });
      if (!question?.trim()) return;
      await run(context, (s) => explainFeature(question.trim(), s));
    }),

    vscode.commands.registerCommand('codeflow.flowFromHere', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('CodeFlow: open a file and put the cursor on a function.');
        return;
      }
      const { document, selection } = editor;
      await run(context, (s) => flowFromPosition(document.uri, selection.active, s));
    }),

    vscode.commands.registerCommand('codeflow.chooseProvider', async () => {
      if (await chooseProvider(context)) {
        void vscode.window.showInformationMessage(`CodeFlow will use: ${providerLabel()}`);
      }
    }),

    vscode.commands.registerCommand('codeflow.setApiKey', () => setApiKey(context)),
  );
}

async function run(context: vscode.ExtensionContext, build: (s: Session) => Promise<FlowGraph>): Promise<void> {
  // Resolve the model before showing progress: the first run asks the user to pick one.
  const resolved = await resolveLlm(context);
  if (resolved.cancelled) return;

  const panel = FlowPanel.show(context.extensionUri);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'CodeFlow', cancellable: true },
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
      try {
        const graph = await build(session);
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
