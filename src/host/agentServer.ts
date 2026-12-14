// Runs the CodeGlass MCP server for this workspace, so AI agents (Claude Code, Cursor,
// Codex…) can query the codebase graph. Off until the user connects an agent once; then
// it starts with VS Code (listening costs nothing until an agent calls it).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { findExecutable } from './llm/cliRunner';
import { portFor, startMcpServer, type McpTool, type RunningServer } from './mcpServer';

const STATE_ON = 'codeglass.agentServer.on';
const STATE_TOKEN = 'codeglass.agentServer.token';
const SERVER_NAME = 'codeglass';

export class AgentServer implements vscode.Disposable {
  private running?: RunningServer;
  private starting?: Promise<RunningServer>;
  readonly onDidChange = new vscode.EventEmitter<void>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly version: string,
    private readonly instructions: string,
    private readonly tools: () => McpTool[],
  ) {}

  get url(): string | undefined {
    return this.running?.url;
  }

  /** Start again if the user had connected an agent before. */
  async restore(): Promise<void> {
    if (this.context.workspaceState.get<boolean>(STATE_ON)) await this.start().catch((err) => console.error('[CodeGlass] agent server:', err));
  }

  private token(): string {
    let token = this.context.workspaceState.get<string>(STATE_TOKEN);
    if (!token) {
      token = randomBytes(24).toString('hex');
      void this.context.workspaceState.update(STATE_TOKEN, token);
    }
    return token;
  }

  async start(): Promise<RunningServer> {
    if (this.running) return this.running;
    this.starting ??= (async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) throw new Error('Open a folder first.');
      const configured = vscode.workspace.getConfiguration('codeglass').get<number>('agentServer.port', 0);
      const base = configured > 0 ? configured : portFor(root);
      let lastErr: unknown;
      // The stable port may be taken (another window of the same folder): try a few next to it.
      for (let i = 0; i < (configured > 0 ? 1 : 5); i++) {
        try {
          const server = await startMcpServer({ port: base + i, token: this.token(), name: SERVER_NAME, version: this.version, instructions: this.instructions, tools: this.tools });
          this.running = server;
          await this.context.workspaceState.update(STATE_ON, true);
          this.onDidChange.fire();
          return server;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error ? new Error(`Could not start the CodeGlass agent server: ${lastErr.message}`) : new Error('Could not start the CodeGlass agent server.');
    })().finally(() => (this.starting = undefined));
    return this.starting;
  }

  async stop(): Promise<void> {
    await this.context.workspaceState.update(STATE_ON, false);
    await this.running?.close();
    this.running = undefined;
    this.onDidChange.fire();
  }

  claudeCommand(server: RunningServer): string {
    return `claude mcp add --transport http --scope local ${SERVER_NAME} ${server.url} --header "Authorization: Bearer ${this.token()}"`;
  }

  /** MCP config JSON for clients configured with a file (Cursor, Windsurf, Codex, VS Code…). */
  jsonConfig(server: RunningServer): string {
    return JSON.stringify({ mcpServers: { [SERVER_NAME]: { type: 'http', url: server.url, headers: { Authorization: `Bearer ${this.token()}` } } } }, null, 2);
  }

  /** Register with Claude Code for this project (local scope: stored in the user's Claude config, never committed). */
  async addToClaudeCode(server: RunningServer): Promise<string> {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const exe = findExecutable('claude', vscode.workspace.getConfiguration('codeglass').get<string>('cliPath', '').trim() || undefined);
    if (!exe) throw new Error('The Claude Code CLI ("claude") was not found. Install it, or copy the command and run it yourself.');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = (args: string[]) =>
      new Promise<{ ok: boolean; out: string }>((resolve) => {
        execFile(exe, args, { cwd, env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}`.trim() }));
      });
    // Replace an older registration (port or token may have changed).
    await run(['mcp', 'remove', SERVER_NAME, '--scope', 'local']);
    const added = await run(['mcp', 'add', '--transport', 'http', '--scope', 'local', SERVER_NAME, server.url, '--header', `Authorization: Bearer ${this.token()}`]);
    if (!added.ok) throw new Error(`claude mcp add failed: ${added.out || 'unknown error'}`);
    return added.out;
  }

  dispose(): void {
    void this.running?.close();
    this.onDidChange.dispose();
  }
}
