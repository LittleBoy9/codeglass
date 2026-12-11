import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { indexFiles, parseJsonc, parseSource } from '../src/host/indexer.ts';
import { buildLevel } from '../src/host/overview.ts';

function makeRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeglass-test-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  return root;
}

const allFiles = (root: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js)$/.test(e.name)) out.push(p);
    }
  };
  walk(root);
  return out;
};

test('parseSource finds imports, re-exports, requires, dynamic imports and exports', () => {
  const src = [
    "import { a } from './a';",
    "import type { T } from '../types';",
    "import * as fs from 'node:fs';",
    "export { b } from './b';",
    "const c = require('./c');",
    "const d = await import('./d');",
    "import './side-effect';",
    'export async function login() {}',
    'export class AuthService {}',
    'export const x = 1;',
  ].join('\n');
  const r = parseSource(src);
  assert.deepEqual(
    r.specs.map((s) => s.spec),
    ['./a', '../types', 'node:fs', './b', './c', './d', './side-effect'],
  );
  assert.equal(r.specs[4].line, 4);
  assert.deepEqual(r.exports, ['login', 'AuthService', 'x']);
});

test('parseJsonc handles comments and trailing commas', () => {
  assert.deepEqual(parseJsonc('{ // c\n "a": "http://x", /* b */ "b": [1,2,], }'), { a: 'http://x', b: [1, 2] });
});

test('indexFiles resolves relative, .js-for-.ts, index files, tsconfig aliases and workspace packages', async () => {
  const root = makeRepo({
    'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
    'src/auth/auth.controller.ts': "import { AuthService } from './auth.service.js';\nimport { db } from '@/db';\nimport { log } from '@acme/logger';\nimport express from 'express';",
    'src/auth/auth.service.ts': "import { User } from '../users/user';\nexport class AuthService {}",
    'src/users/user.ts': 'export interface User {}',
    'src/db/index.ts': 'export const db = {};',
    'packages/logger/src/index.ts': 'export function log() {}',
  });
  const files = allFiles(root);
  const index = await indexFiles(files, new Map([['@acme/logger', path.join(root, 'packages/logger')]]));
  const ctrl = index.get(path.join(root, 'src/auth/auth.controller.ts'))!;
  assert.deepEqual(
    ctrl.imports.map((i) => path.relative(root, i.target)),
    ['src/auth/auth.service.ts', 'src/db/index.ts', 'packages/logger'],
  );
  fs.rmSync(root, { recursive: true });
});

test('buildLevel groups by subfolder, compacts chains, counts imports and adds outside neighbours', async () => {
  const root = makeRepo({
    'server/src/modules/auth/auth.controller.ts': "import { a } from './auth.service';\nimport { u } from '../users/users.service';\nimport { u2 } from '../users/users.repo';",
    'server/src/modules/auth/auth.service.ts': "import { cfg } from '../../config/config';",
    'server/src/modules/users/users.service.ts': 'export const u = 1;',
    'server/src/modules/users/users.repo.ts': 'export const u2 = 1;',
    'server/src/config/config.ts': 'export const cfg = 1;',
    'server/src/main.ts': "import { a } from './modules/auth/auth.controller';",
    'server/README.md': '# Server\n\nThe NestJS API for the app.\n',
  });
  const index = await indexFiles(allFiles(root), new Map());
  const roots = [path.join(root, 'server')];

  // Top: server has only src/ → compacted to "src"? No: server has README but only src has code.
  const top = buildLevel(index, roots, { title: 'Codebase', roots });
  assert.deepEqual(top.nodes.map((n) => n.name), ['src']);

  const src = buildLevel(index, [path.join(root, 'server/src')], { title: 'src', roots });
  const names = src.nodes.map((n) => n.name).sort();
  assert.deepEqual(names, ['config', 'main.ts', 'modules']);
  const modules = src.nodes.find((n) => n.name === 'modules')!;
  assert.equal(modules.meta, '4 files · 6 lines');
  assert.equal(modules.drill, `folder:${path.join(root, 'server/src/modules')}`);
  const e = src.edges.map((x) => `${path.basename(x.from)}->${path.basename(x.to)}`).sort();
  assert.deepEqual(e, ['main.ts->modules', 'modules->config']);

  // Inside modules/auth: users and config are outside neighbours, main.ts imports in.
  const auth = buildLevel(index, [path.join(root, 'server/src/modules/auth')], { title: 'auth', roots });
  const outside = auth.nodes.filter((n) => n.external).map((n) => n.name).sort();
  assert.deepEqual(outside, ['config', 'main.ts', 'users']);
  const toUsers = auth.edges.find((x) => path.basename(x.to) === 'users')!;
  assert.equal(toUsers.weight, 2);
  assert.equal(toUsers.callSites[0].startLine, 1);
  fs.rmSync(root, { recursive: true });
});

test('buildLevel folds parts beyond the limit into "+N more"', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 55; i++) files[`lib/f${i}.ts`] = 'x\n'.repeat(i + 1);
  const root = makeRepo(files);
  const index = await indexFiles(allFiles(root), new Map());
  const g = buildLevel(index, [path.join(root, 'lib')], { title: 'lib', roots: [root] });
  assert.equal(g.nodes.length, 40);
  const more = g.nodes.find((n) => n.kind === 'group')!;
  assert.equal(more.name, '+16 more');
  // The biggest files are the ones shown.
  assert.ok(g.nodes.some((n) => n.name === 'f54.ts'));
  assert.ok(!g.nodes.some((n) => n.name === 'f0.ts'));
  fs.rmSync(root, { recursive: true });
});
