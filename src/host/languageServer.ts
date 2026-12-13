// Every language-server request goes through here. On a huge repo tsserver can be busy
// loading the project, or restart after running out of memory, and a request may never
// come back. A request that takes too long counts as "no answer", so a flow shows what
// it found instead of spinning until the user cancels.
import * as vscode from 'vscode';

/** Longest wait for one request. Generous: tsserver's first answer on a big project can be slow. */
const TIMEOUT_MS = 30_000;

let timeouts = 0;

/** How many requests have timed out so far. Compare before and after a run to tell the user. */
export const languageServerTimeouts = () => timeouts;

export const BUSY_SERVER_MESSAGE =
  'The TypeScript language server is busy, probably still loading this part of the project. Try again in a moment.';

export const SLOW_SERVER_NOTE =
  'The TypeScript language server was too slow to answer some requests, so some calls may be missing. It may still be loading the project; try again in a moment.';

/** Run a `vscode.execute…Provider` / call hierarchy command. Errors and timeouts become `undefined`. */
export function ask<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
  return askWithin<T>(TIMEOUT_MS, command, ...args);
}

/**
 * `ask` with its own time limit, for requests that can be very slow on big projects
 * (finding implementations searches the whole program). tsserver keeps working on a
 * request after we stop waiting, so slow requests are better avoided than retried.
 */
export async function askWithin<T>(ms: number, command: string, ...args: unknown[]): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), ms)));
  try {
    const result = await Promise.race([Promise.resolve(vscode.commands.executeCommand<T>(command, ...args)).then((r) => r, () => undefined), timeout]);
    if (result === 'timeout') {
      timeouts++;
      return undefined;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
