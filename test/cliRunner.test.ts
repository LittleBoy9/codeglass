import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCustom, CLI_SPECS, findExecutable, runCli, splitCommand } from '../src/host/llm/cliRunner.ts';

test('splitCommand handles quotes', () => {
  assert.deepEqual(splitCommand(`llm -m 'gpt 4o' --system "be brief"`), ['llm', '-m', 'gpt 4o', '--system', 'be brief']);
});

test('buildCustom substitutes {prompt} or uses stdin', () => {
  assert.deepEqual(buildCustom(['tool', '--ask', '{prompt}'], 'hi').invocation, { args: ['--ask', 'hi'] });
  assert.deepEqual(buildCustom(['tool', '-q'], 'hi').invocation, { args: ['-q'], stdin: 'hi' });
});

test('runCli passes stdin and returns stdout', async () => {
  const out = await runCli('/bin/cat', { args: [], stdin: '{"ok":true}' }, { timeoutMs: 5000, label: 'cat' });
  assert.equal(out, '{"ok":true}');
});

test('runCli reports non-zero exits and timeouts as errors', async () => {
  await assert.rejects(runCli('/bin/sh', { args: ['-c', 'echo boom >&2; exit 3'] }, { timeoutMs: 5000, label: 'sh' }), /exited with code 3: boom/);
  await assert.rejects(runCli('/bin/sleep', { args: ['5'] }, { timeoutMs: 200, label: 'sleep' }), /did not answer within/);
  await assert.rejects(runCli('/nonexistent/tool', { args: [] }, { timeoutMs: 1000, label: 'x' }), /Could not start/);
});

test('runCli can be cancelled', async () => {
  const ac = new AbortController();
  const p = runCli('/bin/sleep', { args: ['5'] }, { timeoutMs: 10000, label: 'sleep', signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, /cancelled/);
});

// Real Claude Code CLI round trip. Skipped unless CODEGLASS_LIVE=1 (it uses your Claude login).
test('Claude Code CLI answers a JSON prompt', { skip: process.env.CODEGLASS_LIVE !== '1' }, async () => {
  const exe = findExecutable('claude');
  assert.ok(exe, 'claude not found');
  const out = await runCli(exe, CLI_SPECS['claude-code'].build('Reply with ONLY this JSON: {"ok": true}', undefined), {
    timeoutMs: 120_000,
    label: 'Claude Code CLI',
  });
  assert.match(out, /\{\s*"ok"\s*:\s*true\s*\}/);
});
