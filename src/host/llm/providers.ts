import type Anthropic from '@anthropic-ai/sdk';
import * as vscode from 'vscode';
import { CliError, runCli, type CliInvocation } from './cliRunner';

/** A language model CodeGlass can ask questions. */
export interface Llm {
  /** Shown in the UI, e.g. "Claude Code CLI" or "Anthropic API (claude-opus-5-5)". */
  readonly label: string;
  /** How much code (in characters) to put in one prompt. */
  readonly contextChars: number;
  /** Slow providers (CLI agents) skip the optional keyword step. */
  readonly fast: boolean;
  complete(prompt: string, token: vscode.CancellationToken): Promise<string>;
}

/** A failure whose message is fit to show the user. */
export class LlmError extends Error {}

const toSignal = (token: vscode.CancellationToken): AbortSignal => {
  const ac = new AbortController();
  if (token.isCancellationRequested) ac.abort();
  token.onCancellationRequested(() => ac.abort());
  return ac.signal;
};

// ---------------------------------------------------------------------------
// VS Code Language Model API: Copilot and any extension that contributes chat models.

export class VscodeLmProvider implements Llm {
  readonly fast = true;
  constructor(private readonly model: vscode.LanguageModelChat) {}

  get label() {
    return `${this.model.name} (VS Code)`;
  }
  get contextChars() {
    return Math.min(60_000, Math.floor(this.model.maxInputTokens * 3 * 0.6));
  }

  async complete(prompt: string, token: vscode.CancellationToken): Promise<string> {
    try {
      const response = await this.model.sendRequest(
        [vscode.LanguageModelChatMessage.User(prompt)],
        { justification: 'CodeGlass uses a language model to find and explain the code flow you asked about.' },
        token,
      );
      let text = '';
      for await (const chunk of response.text) text += chunk;
      return text;
    } catch (err) {
      if (err instanceof vscode.LanguageModelError) throw new LlmError(`${this.model.name}: ${err.message}`);
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Local AI command-line tools, using whatever login the user already has there.

export class CliProvider implements Llm {
  readonly fast = false;
  readonly contextChars = 60_000;
  constructor(
    readonly label: string,
    private readonly exe: string,
    private readonly build: (prompt: string) => CliInvocation,
    private readonly timeoutMs: number,
  ) {}

  async complete(prompt: string, token: vscode.CancellationToken): Promise<string> {
    try {
      return await runCli(this.exe, this.build(prompt), { timeoutMs: this.timeoutMs, signal: toSignal(token), label: this.label });
    } catch (err) {
      if (err instanceof CliError) throw new LlmError(err.message);
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages API, through the official SDK.

/** Models that accept server-side refusal fallbacks (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5-2']);
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

export class AnthropicProvider implements Llm {
  readonly fast = true;
  readonly contextChars = 60_000;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly model: string,
    private readonly timeoutMs: number,
  ) {}

  get label() {
    return `Anthropic API (${this.model})`;
  }

  async complete(prompt: string, token: vscode.CancellationToken): Promise<string> {
    // Loaded on first use, so the SDK costs nothing for people on other providers.
    const { default: AnthropicSdk } = await import('@anthropic-ai/sdk');
    // Without a stored key, the SDK falls back to ANTHROPIC_API_KEY / an `ant auth login` profile.
    const client: Anthropic = new AnthropicSdk({ ...(this.apiKey ? { apiKey: this.apiKey } : {}), timeout: this.timeoutMs, maxRetries: 2 });
    const signal = toSignal(token);
    const base = {
      model: this.model,
      max_tokens: 16000,
      messages: [{ role: 'user' as const, content: prompt }],
    };
    try {
      const response = FALLBACK_MODELS.has(this.model)
        ? await client.beta.messages.create(
            { ...base, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
            { signal },
          )
        : await client.messages.create(base, { signal });

      if (response.stop_reason === 'refusal') throw new LlmError(`${this.model} declined to explain this code.`);
      let text = '';
      for (const block of response.content) if (block.type === 'text') text += block.text;
      return text;
    } catch (err) {
      if (err instanceof AnthropicSdk.AuthenticationError) {
        throw new LlmError('Anthropic API key is missing or invalid. Run "CodeGlass: Set API Key…".');
      } else if (err instanceof AnthropicSdk.PermissionDeniedError) {
        throw new LlmError(`Your Anthropic API key cannot use ${this.model}.`);
      } else if (err instanceof AnthropicSdk.NotFoundError) {
        throw new LlmError(`Unknown Anthropic model "${this.model}". Check the codeglass.model setting.`);
      } else if (err instanceof AnthropicSdk.RateLimitError) {
        throw new LlmError('Anthropic API rate limit reached. Try again in a moment.');
      } else if (err instanceof AnthropicSdk.APIConnectionError) {
        throw new LlmError('Could not reach the Anthropic API. Check your connection.');
      } else if (err instanceof AnthropicSdk.APIError) {
        throw new LlmError(`Anthropic API error ${err.status ?? ''}: ${err.message}`);
      } else if (err instanceof AnthropicSdk.AnthropicError) {
        // e.g. no credentials found at all
        throw new LlmError(`Anthropic: ${err.message}`);
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat completions: OpenAI, OpenRouter, LM Studio, Groq, vLLM…

export class OpenAiCompatibleProvider implements Llm {
  readonly fast = true;
  readonly contextChars = 60_000;
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly model: string,
    private readonly timeoutMs: number,
  ) {}

  get label() {
    return `${this.model} (${new URL(this.baseUrl).host})`;
  }

  async complete(prompt: string, token: vscode.CancellationToken): Promise<string> {
    const signal = AbortSignal.any([toSignal(token), AbortSignal.timeout(this.timeoutMs)]);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, messages: [{ role: 'user', content: prompt }] }),
        signal,
      });
    } catch (err) {
      throw new LlmError(`Could not reach ${this.baseUrl}: ${(err as Error).message}`);
    }
    if (!res.ok) throw new LlmError(`${this.label} returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content ?? '';
  }
}

// ---------------------------------------------------------------------------
// Ollama: local models, nothing leaves the machine.

export class OllamaProvider implements Llm {
  readonly fast = true;
  /** Local models often have small context windows; keep prompts modest. */
  readonly contextChars = 30_000;
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly timeoutMs: number,
  ) {}

  get label() {
    return `Ollama (${this.model})`;
  }

  async complete(prompt: string, token: vscode.CancellationToken): Promise<string> {
    const signal = AbortSignal.any([toSignal(token), AbortSignal.timeout(this.timeoutMs)]);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Ollama's default context window is small; raise it so the code fits.
        body: JSON.stringify({ model: this.model, stream: false, messages: [{ role: 'user', content: prompt }], options: { num_ctx: 16384 } }),
        signal,
      });
    } catch (err) {
      throw new LlmError(`Could not reach Ollama at ${this.baseUrl}. Is it running? (${(err as Error).message})`);
    }
    if (!res.ok) throw new LlmError(`Ollama returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { message?: { content?: string } };
    return data.message?.content ?? '';
  }
}

/** List models installed in a local Ollama, or [] if it isn't running. */
export async function listOllamaModels(baseUrl: string): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: { name: string }[] };
    return (data.models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------

/** Models sometimes wrap JSON in prose or code fences; take the outermost {...}. */
export function parseJsonObject<T>(text: string): T | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return undefined;
  }
}
