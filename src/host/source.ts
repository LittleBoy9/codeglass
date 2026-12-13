// Reading source text without opening documents. `workspace.openTextDocument` syncs the
// file to tsserver as an open buffer, and the TypeScript extension then computes
// diagnostics for it, which is real work on a big repo. Files already open in the
// editor are read from there, so unsaved edits are seen; the rest come from disk.
import * as fs from 'node:fs';
import * as vscode from 'vscode';

export interface SourceText {
  text: string;
  lines: string[];
  /** Text of a range, like TextDocument.getText(range). */
  get(range: vscode.Range): string;
  /** 0-based position of a character offset. */
  positionAt(offset: number): vscode.Position;
  offsetAt(pos: vscode.Position): number;
}

function fromText(text: string): SourceText {
  const lines = text.split(/\r?\n/);
  // Offsets of each line start, counting the real line break length.
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const offsetAt = (pos: vscode.Position) => Math.min(text.length, (starts[pos.line] ?? text.length) + pos.character);
  return {
    text,
    lines,
    get: (range) => text.slice(offsetAt(range.start), offsetAt(range.end)),
    offsetAt,
    positionAt: (offset) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return new vscode.Position(lo, offset - starts[lo]);
    },
  };
}

/** Source of a file: the open editor's copy if there is one, else the file on disk. */
export async function readSource(uri: vscode.Uri): Promise<SourceText> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return fromText(open.getText());
  if (uri.scheme === 'file') return fromText(await fs.promises.readFile(uri.fsPath, 'utf8'));
  return fromText((await vscode.workspace.openTextDocument(uri)).getText());
}

/** Per-run cache, so a flow touching one file many times reads it once. */
export function sourceCache(): (uri: vscode.Uri) => Promise<SourceText> {
  const cache = new Map<string, Promise<SourceText>>();
  return (uri) => {
    const key = uri.toString();
    let p = cache.get(key);
    if (!p) {
      p = readSource(uri);
      cache.set(key, p);
      p.catch(() => cache.delete(key));
    }
    return p;
  };
}
