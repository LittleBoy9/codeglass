import assert from 'node:assert/strict';
import { test } from 'node:test';
import { globToRegExp, makeExcluder } from '../src/host/indexer.ts';

test('globToRegExp handles **, *, ?, braces and character classes', () => {
  assert.ok(globToRegExp('**/*.ts').test('a/b/c.ts'));
  assert.ok(globToRegExp('**/*.ts').test('c.ts'));
  assert.ok(!globToRegExp('*.ts').test('a/c.ts'));
  assert.ok(globToRegExp('src/**').test('src/a/b.js'));
  assert.ok(globToRegExp('**/*.{js,mjs}').test('x/y.mjs'));
  assert.ok(!globToRegExp('**/*.{js,mjs}').test('x/y.ts'));
  assert.ok(globToRegExp('file?.ts').test('file1.ts'));
  assert.ok(globToRegExp('[ab].ts').test('b.ts'));
  assert.ok(!globToRegExp('[!ab].ts').test('a.ts'));
  assert.ok(globToRegExp('a.b+c.ts').test('a.b+c.ts'));
  assert.ok(!globToRegExp('a.b.ts').test('aXb.ts'));
});

test('makeExcluder skips built-in folders, minified files and user globs, including whole folders', () => {
  const excluded = makeExcluder(['**/generated', 'legacy/**', '**/*.stories.tsx', '']);
  assert.ok(excluded('node_modules/x/index.js'));
  assert.ok(excluded('packages/app/dist/main.js'));
  assert.ok(excluded('public/jquery.min.js'));
  assert.ok(excluded('src/generated/api/client.ts'));
  assert.ok(excluded('legacy/old.ts'));
  assert.ok(excluded('src/Button.stories.tsx'));
  assert.ok(!excluded('src/distance.ts'));
  assert.ok(!excluded('src/builder/index.ts'));
  assert.ok(!excluded('src/legacy-ish.ts'));
  assert.ok(!excluded('src/app.ts'));
  assert.ok(excluded('a\\node_modules\\b.js'));
  assert.ok(!makeExcluder([])('src/app.ts'));
});
