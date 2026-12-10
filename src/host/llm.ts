import * as vscode from 'vscode';

/**
 * Thin wrapper over the VS Code Language Model API (`vscode.lm`), which lets the
 * extension use the models the user already has (e.g. GitHub Copilot) without an API key.
 */
export class Llm {
  private constructor(private readonly model: vscode.LanguageModelChat) {}

  static async pick(): Promise<Llm | undefined> {
    const config = vscode.workspace.getConfiguration('codeflow');
    if (!config.get<boolean>('useLanguageModel', true)) return undefined;
    const family = config.get<string>('modelFamily', '').trim();
    let models = family ? await vscode.lm.selectChatModels({ family }) : [];
    if (!models.length) models = await vscode.lm.selectChatModels();
    return models.length ? new Llm(models[0]) : undefined;
  }

  get name(): string {
    return this.model.name;
  }

  /** Rough character budget for prompt context, leaving room for instructions and the answer. */
  get contextChars(): number {
    return Math.min(60_000, Math.floor(this.model.maxInputTokens * 3 * 0.6));
  }

  /** Send a prompt and parse the first JSON object in the reply. Returns undefined on any failure. */
  async askJson<T>(prompt: string, token: vscode.CancellationToken): Promise<T | undefined> {
    try {
      const response = await this.model.sendRequest(
        [vscode.LanguageModelChatMessage.User(prompt)],
        { justification: 'CodeFlow uses a language model to find and explain the code flow you asked about.' },
        token,
      );
      let text = '';
      for await (const chunk of response.text) text += chunk;
      return parseJsonObject<T>(text);
    } catch (err) {
      if (err instanceof vscode.LanguageModelError) {
        console.warn(`[CodeFlow] language model error (${err.code}): ${err.message}`);
        return undefined;
      }
      if (token.isCancellationRequested) return undefined;
      throw err;
    }
  }
}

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
