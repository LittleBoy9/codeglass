import * as vscode from 'vscode';
import { buildCustom, CLI_SPECS, findExecutable, splitCommand, type CliSpec } from './cliRunner';
import {
  AnthropicProvider,
  CliProvider,
  DEFAULT_ANTHROPIC_MODEL,
  listOllamaModels,
  OllamaProvider,
  OpenAiCompatibleProvider,
  VscodeLmProvider,
  type Llm,
} from './providers';

export { LlmError, parseJsonObject, type Llm } from './providers';

export type ProviderId =
  | 'auto'
  | 'offline'
  | 'vscode-lm'
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'custom'
  | 'anthropic'
  | 'openai'
  | 'ollama';

const SECRET = { anthropic: 'codeglass.apiKey.anthropic', openai: 'codeglass.apiKey.openai' } as const;

const config = () => vscode.workspace.getConfiguration('codeglass');
const timeoutMs = () => Math.max(10, config().get<number>('timeoutSeconds', 180)) * 1000;

export function currentProvider(): ProviderId {
  return config().get<ProviderId>('provider', 'auto');
}

export function providerLabel(): string {
  const p = currentProvider();
  const model = config().get<string>('model', '');
  const names: Record<ProviderId, string> = {
    auto: 'not chosen yet',
    offline: 'Offline (no AI)',
    'vscode-lm': 'VS Code chat model',
    'claude-code': CLI_SPECS['claude-code'].label,
    codex: CLI_SPECS.codex.label,
    opencode: CLI_SPECS.opencode.label,
    gemini: CLI_SPECS.gemini.label,
    custom: 'Custom command',
    anthropic: 'Anthropic API',
    openai: 'OpenAI-compatible API',
    ollama: 'Ollama',
  };
  return model && p !== 'auto' && p !== 'offline' ? `${names[p]} (${model})` : names[p];
}

/** What the sidebar shows about the AI, without prompting or starting anything. */
export interface ProviderStatus {
  label: string;
  state: 'ready' | 'offline' | 'unset' | 'missing';
  detail?: string;
}

export function providerStatus(): ProviderStatus {
  const p = currentProvider();
  const label = providerLabel();
  if (p === 'auto') return { label: 'No AI chosen yet', state: 'unset', detail: 'You pick one the first time CodeGlass needs it.' };
  if (p === 'offline') return { label, state: 'offline', detail: 'Nothing leaves your machine. Choose a provider to chat.' };
  if (p === 'claude-code' || p === 'codex' || p === 'opencode' || p === 'gemini') {
    const spec = CLI_SPECS[p];
    const exe = findExecutable(spec.bin, config().get<string>('cliPath', '').trim() || undefined);
    return exe ? { label, state: 'ready', detail: exe } : { label, state: 'missing', detail: `"${spec.bin}" was not found. Install it or set codeglass.cliPath.` };
  }
  return { label, state: 'ready' };
}

export interface Resolved {
  llm?: Llm;
  /** Why no model is available, when one was configured. */
  note?: string;
  cancelled?: boolean;
}

/**
 * Turn the user's settings into a working model. On first use ("auto") this
 * shows the provider picker, so the user explicitly chooses where code is sent.
 */
export async function resolveLlm(context: vscode.ExtensionContext): Promise<Resolved> {
  if (currentProvider() === 'auto') {
    const picked = await chooseProvider(context);
    if (!picked) return { cancelled: true };
  }

  const provider = currentProvider();
  const model = config().get<string>('model', '').trim() || undefined;
  const cliPath = config().get<string>('cliPath', '').trim() || undefined;

  switch (provider) {
    case 'offline':
    case 'auto':
      return {};

    case 'vscode-lm': {
      const all = await vscode.lm.selectChatModels();
      const chosen = model ? all.find((m) => m.id === model) ?? all.find((m) => m.family === model) : all[0];
      if (!chosen) {
        return {
          note: all.length
            ? `VS Code chat model "${model}" is not available. Run "CodeGlass: Choose AI Provider…".`
            : 'No VS Code chat models are installed (e.g. GitHub Copilot Chat). Run "CodeGlass: Choose AI Provider…".',
        };
      }
      return { llm: new VscodeLmProvider(chosen) };
    }

    case 'claude-code':
    case 'codex':
    case 'opencode':
    case 'gemini': {
      const spec = CLI_SPECS[provider];
      const exe = findExecutable(spec.bin, cliPath);
      if (!exe) return { note: `${spec.label} ("${spec.bin}") was not found. Install it, or set codeglass.cliPath.` };
      const label = model ? `${spec.label} (${model})` : spec.label;
      return { llm: new CliProvider(label, exe, (prompt) => spec.build(prompt, model), timeoutMs()) };
    }

    case 'custom': {
      const command = config().get<string[]>('customCommand', []);
      if (!command.length) return { note: 'Set codeglass.customCommand, or run "CodeGlass: Choose AI Provider…".' };
      const exe = findExecutable(command[0]) ?? command[0];
      return {
        llm: new CliProvider(`Custom: ${command[0]}`, exe, (prompt) => buildCustom([exe, ...command.slice(1)], prompt).invocation, timeoutMs()),
      };
    }

    case 'anthropic': {
      const key = await context.secrets.get(SECRET.anthropic);
      return { llm: new AnthropicProvider(key, model ?? DEFAULT_ANTHROPIC_MODEL, timeoutMs()) };
    }

    case 'openai': {
      const baseUrl = config().get<string>('openaiBaseUrl', 'https://api.openai.com/v1');
      if (!model) return { note: 'Set codeglass.model to the model name your OpenAI-compatible server expects.' };
      const key = await context.secrets.get(SECRET.openai);
      return { llm: new OpenAiCompatibleProvider(baseUrl, key, model, timeoutMs()) };
    }

    case 'ollama': {
      const baseUrl = config().get<string>('ollamaUrl', 'http://localhost:11434');
      const name = model ?? (await listOllamaModels(baseUrl))[0];
      if (!name) return { note: `No Ollama models found at ${baseUrl}. Is Ollama running? Try "ollama pull llama3.1".` };
      return { llm: new OllamaProvider(baseUrl, name, timeoutMs()) };
    }
  }
}

// ---------------------------------------------------------------------------
// Picker

interface Choice extends vscode.QuickPickItem {
  provider?: ProviderId;
  model?: string;
}

const separator = (label: string): Choice => ({ label, kind: vscode.QuickPickItemKind.Separator });

/** Show what's available on this machine and save the user's pick to settings. */
export async function chooseProvider(context: vscode.ExtensionContext): Promise<boolean> {
  const ollamaUrl = config().get<string>('ollamaUrl', 'http://localhost:11434');
  const [lmModels, ollamaModels] = await Promise.all([
    vscode.lm.selectChatModels().then(
      (m) => m,
      () => [] as vscode.LanguageModelChat[],
    ),
    listOllamaModels(ollamaUrl),
  ]);
  const clis = (Object.values(CLI_SPECS) as CliSpec[]).map((spec) => ({ spec, exe: findExecutable(spec.bin) }));

  const detected: Choice[] = [];
  for (const { spec, exe } of clis.filter((c) => c.exe)) {
    detected.push({
      label: `$(terminal) ${spec.label}`,
      description: exe,
      detail: `Uses your existing ${spec.bin} login. Sends the code in the flow to ${spec.vendor}.${spec.verified ? '' : ' (Preset not yet tested.)'}`,
      provider: spec.id,
    });
  }
  for (const m of lmModels) {
    detected.push({
      label: `$(copilot) ${m.name}`,
      description: `${m.vendor} · via VS Code`,
      detail: `Sends the code in the flow to ${m.vendor === 'copilot' ? 'GitHub Copilot' : m.vendor}.`,
      provider: 'vscode-lm',
      model: m.id,
    });
  }
  for (const name of ollamaModels) {
    detected.push({
      label: `$(server) Ollama: ${name}`,
      description: 'local',
      detail: 'Runs on this machine. Nothing leaves your computer.',
      provider: 'ollama',
      model: name,
    });
  }

  const other: Choice[] = [
    {
      label: '$(key) Anthropic API',
      description: `${DEFAULT_ANTHROPIC_MODEL} by default`,
      detail: 'Needs an Anthropic API key (stored in VS Code secret storage). Sends the code in the flow to Anthropic.',
      provider: 'anthropic',
    },
    {
      label: '$(globe) OpenAI-compatible API',
      description: 'OpenAI, OpenRouter, LM Studio, Groq…',
      detail: 'Any server with a /chat/completions endpoint. You choose the URL, model and key.',
      provider: 'openai',
    },
    ...clis
      .filter((c) => !c.exe)
      .map(({ spec }) => ({
        label: `$(terminal) ${spec.label}`,
        description: 'not found on this machine',
        detail: `Install "${spec.bin}" first, or set codeglass.cliPath to its location.`,
        provider: spec.id,
      })),
    {
      label: '$(gear) Custom command',
      description: 'any CLI that reads a prompt and prints an answer',
      detail: 'For example: llm -m gpt-4o, or aichat. The prompt goes on stdin, or wherever you put {prompt}.',
      provider: 'custom',
    },
  ];

  const offline: Choice = {
    label: '$(circle-slash) Offline (no AI)',
    description: 'nothing leaves your machine',
    detail: "Steps follow the code's call order; explanations come from the code's own comments.",
    provider: 'offline',
  };

  const items: Choice[] = [
    ...(detected.length ? [separator('Found on this machine'), ...detected] : []),
    separator('No AI'),
    offline,
    separator('Other options'),
    ...other,
  ];

  const pick = await vscode.window.showQuickPick(items, {
    title: 'CodeGlass: which AI should explain your code?',
    placeHolder: 'You can change this later with "CodeGlass: Choose AI Provider…"',
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!pick?.provider) return false;

  let model = pick.model ?? '';
  const provider = pick.provider;

  if (provider === 'anthropic' && !(await context.secrets.get(SECRET.anthropic)) && !process.env.ANTHROPIC_API_KEY) {
    if (!(await setApiKey(context, 'anthropic'))) return false;
  }
  if (provider === 'openai') {
    const baseUrl = await vscode.window.showInputBox({
      title: 'OpenAI-compatible API: base URL',
      value: config().get<string>('openaiBaseUrl', 'https://api.openai.com/v1'),
      prompt: 'The URL that /chat/completions is under. LM Studio: http://localhost:1234/v1, OpenRouter: https://openrouter.ai/api/v1',
      ignoreFocusOut: true,
    });
    if (!baseUrl) return false;
    const name = await vscode.window.showInputBox({
      title: 'OpenAI-compatible API: model name',
      value: currentProvider() === 'openai' ? config().get<string>('model', '') : '',
      prompt: 'Exactly as the server expects it.',
      ignoreFocusOut: true,
    });
    if (!name) return false;
    model = name;
    await config().update('openaiBaseUrl', baseUrl, vscode.ConfigurationTarget.Global);
    if (!(await context.secrets.get(SECRET.openai))) await setApiKey(context, 'openai', true);
  }
  if (provider === 'custom' && !config().get<string[]>('customCommand', []).length) {
    const line = await vscode.window.showInputBox({
      title: 'CodeGlass: custom command',
      prompt: 'Command that reads a prompt and prints the answer. The prompt goes on stdin, or use {prompt} as an argument.',
      placeHolder: 'llm -m gpt-4o',
      ignoreFocusOut: true,
    });
    if (!line?.trim()) return false;
    await config().update('customCommand', splitCommand(line.trim()), vscode.ConfigurationTarget.Global);
  }

  await config().update('provider', provider, vscode.ConfigurationTarget.Global);
  await config().update('model', model || undefined, vscode.ConfigurationTarget.Global);
  return true;
}

export async function setApiKey(
  context: vscode.ExtensionContext,
  which?: keyof typeof SECRET,
  optional = false,
): Promise<boolean> {
  const target =
    which ??
    (
      await vscode.window.showQuickPick(
        [
          { label: 'Anthropic API', value: 'anthropic' as const },
          { label: 'OpenAI-compatible API', value: 'openai' as const },
        ],
        { title: 'CodeGlass: set an API key for…' },
      )
    )?.value;
  if (!target) return false;

  const key = await vscode.window.showInputBox({
    title: target === 'anthropic' ? 'Anthropic API key' : 'OpenAI-compatible API key',
    prompt: optional ? 'Leave empty if your server does not need a key.' : 'Stored in VS Code secret storage, never in settings.',
    password: true,
    ignoreFocusOut: true,
  });
  if (key === undefined) return optional;
  if (key.trim()) await context.secrets.store(SECRET[target], key.trim());
  else await context.secrets.delete(SECRET[target]);
  return true;
}
