// Runs local AI command-line tools (Claude Code, Codex, OpenCode, Gemini CLI, or any
// custom command) with a prompt, and returns what they print. No vscode import, so
// this can be tested with plain Node.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface CliInvocation {
  args: string[];
  /** Sent on stdin when set; otherwise stdin is closed immediately. */
  stdin?: string;
  /** Read the answer from this file instead of stdout (Codex). */
  outputFile?: string;
}

export interface CliSpec {
  id: 'claude-code' | 'codex' | 'opencode' | 'gemini';
  label: string;
  bin: string;
  /** Who receives the code, for the consent text in the picker. */
  vendor: string;
  /** Verified against the real CLI on a developer machine. */
  verified: boolean;
  build(prompt: string, model: string | undefined): CliInvocation;
}

const tmpFile = (name: string) => path.join(os.tmpdir(), `codeglass-${process.pid}-${Date.now()}-${name}`);

export const CLI_SPECS: Record<CliSpec['id'], CliSpec> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code CLI',
    bin: 'claude',
    vendor: 'Anthropic',
    verified: true,
    // Print mode, no tools, no MCP servers, no saved session: a plain text completion.
    build: (prompt, model) => ({
      args: ['-p', '--output-format', 'text', '--no-session-persistence', '--tools', '', '--strict-mcp-config', ...(model ? ['--model', model] : [])],
      stdin: prompt,
    }),
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    bin: 'codex',
    vendor: 'OpenAI',
    verified: false,
    build: (prompt, model) => {
      const outputFile = tmpFile('codex.txt');
      return {
        args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', ...(model ? ['-m', model] : []), '--output-last-message', outputFile, '-'],
        stdin: prompt,
        outputFile,
      };
    },
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode CLI',
    bin: 'opencode',
    vendor: 'the provider OpenCode is configured with',
    verified: false,
    build: (prompt, model) => ({ args: ['run', ...(model ? ['-m', model] : []), prompt] }),
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    bin: 'gemini',
    vendor: 'Google',
    verified: false,
    build: (prompt, model) => ({ args: [...(model ? ['-m', model] : []), '-p', prompt] }),
  },
};

/** A user-defined command. `{prompt}` in an argument is replaced; otherwise the prompt goes to stdin. */
export function buildCustom(command: string[], prompt: string): { exe: string; invocation: CliInvocation } {
  const [exe, ...rest] = command;
  const usesArg = rest.some((a) => a.includes('{prompt}'));
  return {
    exe,
    invocation: usesArg ? { args: rest.map((a) => a.split('{prompt}').join(prompt)) } : { args: rest, stdin: prompt },
  };
}

/** Split "llm -m 'gpt 4o'" into ["llm", "-m", "gpt 4o"]. */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * Find an executable on PATH, plus the usual install folders that a GUI-launched
 * editor's PATH may miss (~/.local/bin, Homebrew, npm/bun/volta globals…).
 */
export function findExecutable(bin: string, override?: string): string | undefined {
  const isExec = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (override) return isExec(override) ? override : undefined;
  if (bin.includes('/') || bin.includes('\\')) return isExec(bin) ? bin : undefined;

  const home = os.homedir();
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.opencode', 'bin'),
  ].filter(Boolean);
  const names = process.platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isExec(p)) return p;
    }
  }
  return undefined;
}

export class CliError extends Error {}

export function runCli(
  exe: string,
  invocation: CliInvocation,
  opts: { timeoutMs: number; signal?: AbortSignal; label: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
    // Set inside VS Code's extension host; would make Electron-based tools start as plain Node.
    delete env.ELECTRON_RUN_AS_NODE;

    // Run outside the workspace so agent CLIs don't load project config or treat it as a task.
    const child = spawn(exe, invocation.args, {
      cwd: os.tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && exe.endsWith('.cmd'),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | undefined, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (invocation.outputFile) fs.rm(invocation.outputFile, { force: true }, () => {});
      if (err) reject(err);
      else resolve(value ?? '');
    };
    const onAbort = () => {
      child.kill('SIGTERM');
      finish(new CliError(`${opts.label} was cancelled.`));
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new CliError(`${opts.label} did not answer within ${Math.round(opts.timeoutMs / 1000)}s.`));
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort);

    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 5_000_000) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', (err) => finish(new CliError(`Could not start ${opts.label} (${exe}): ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const tail = (stderr || stdout).trim().split('\n').slice(-3).join(' ').slice(0, 300);
        finish(new CliError(`${opts.label} exited with code ${code}${tail ? `: ${tail}` : ''}`));
        return;
      }
      let out = stdout;
      if (invocation.outputFile) {
        try {
          out = fs.readFileSync(invocation.outputFile, 'utf8') || stdout;
        } catch {
          // fall back to stdout
        }
      }
      finish(undefined, out);
    });

    child.stdin.on('error', () => {}); // tool exited before reading all input; 'close' reports it
    if (invocation.stdin !== undefined) child.stdin.end(invocation.stdin);
    else child.stdin.end();
  });
}
