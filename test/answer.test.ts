import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerText, parseAnswer } from '../src/shared/answer.ts';
import type { FlowNode, Loc } from '../src/shared/types.ts';

const loc = (file: string, line: number): Loc => ({ uri: `file:///r/${file}`, startLine: line, startChar: 0, endLine: line, endChar: 0 });
const node = (id: string, name: string): FlowNode => ({ id, name, kind: 'function', file: 'a.ts', loc: loc('a.ts', 3), body: loc('a.ts', 3) });
const aliases = new Map([['n1', node('real-1', 'SignInPage')]]);
const files = new Set(['app/auth/sign-up/page.tsx', 'components/auth/AuthOtpForm.tsx']);
const resolve = (p: string, line: number) => (files.has(p) && line <= 100 ? loc(p, line - 1) : undefined);

test('parseAnswer links real boxes and real file:line, and keeps the rest as text', () => {
  const parts = parseAnswer(
    'The **Sign Up** link in [n1] goes to `/auth/sign-up`, rendered by app/auth/sign-up/page.tsx:12. The form is `components/auth/AuthOtpForm.tsx:40`. See also [n9] and fake/file.ts:3.',
    aliases,
    resolve,
  );
  const links = parts.filter((p) => p.loc);
  assert.deepEqual(links.map((p) => p.text), ['SignInPage', 'app/auth/sign-up/page.tsx:12', 'components/auth/AuthOtpForm.tsx:40']);
  assert.equal(links[0].node, 'real-1');
  assert.equal(links[1].loc!.startLine, 11);
  assert.ok(parts.some((p) => p.code && p.text === '/auth/sign-up' && !p.loc));
  // [n9] isn't in the view: dropped. fake/file.ts doesn't exist: plain text.
  const text = answerText(parts);
  assert.ok(!text.includes('[n9]'));
  assert.ok(text.includes('fake/file.ts:3'));
  assert.ok(!text.includes('**'), 'markdown emphasis removed');
  assert.ok(!parts.some((p) => p.loc && p.text.startsWith('fake')));
});

test('parseAnswer handles line ranges and lines past the end of a file', () => {
  const parts = parseAnswer('Lines app/auth/sign-up/page.tsx:10-20 and app/auth/sign-up/page.tsx:999.', aliases, resolve);
  assert.equal(parts.filter((p) => p.loc).length, 1);
  assert.equal(parts.find((p) => p.loc)!.text, 'app/auth/sign-up/page.tsx:10-20');
});

test('parseAnswer links file paths without a line, only when the file exists', () => {
  const parts = parseAnswer('See components/auth/AuthOtpForm.tsx, `app/auth/sign-up/page.tsx`, src/missing.ts and the URL /auth/sign-up or ./local.guard.', aliases, resolve);
  const links = parts.filter((p) => p.loc).map((p) => p.text);
  assert.deepEqual(links, ['components/auth/AuthOtpForm.tsx', 'app/auth/sign-up/page.tsx']);
  assert.equal(parts.find((p) => p.text === 'components/auth/AuthOtpForm.tsx')!.loc!.startLine, 0);
  assert.ok(answerText(parts).includes('/auth/sign-up or ./local.guard.'));
});
