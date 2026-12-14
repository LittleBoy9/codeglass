import assert from 'node:assert/strict';
import * as http from 'node:http';
import { test } from 'node:test';
import { handleRpc, portFor, startMcpServer, type McpTool } from '../src/host/mcpServer.ts';
import { renderFlow, renderOverview } from '../src/shared/agentText.ts';
import type { FlowGraph, Loc } from '../src/shared/types.ts';

const tools: McpTool[] = [
  {
    name: 'echo',
    description: 'Echo back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    run: async (a) => `you said ${String(a.text)}`,
  },
  { name: 'boom', description: 'Fails', inputSchema: { type: 'object' }, run: async () => { throw new Error('No such file: x.ts'); } },
];
const opts = { name: 'codeglass', version: '0.7.0', instructions: 'Use me.', tools: () => tools };

test('MCP handshake, tool listing, calls and errors', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code' } } }, opts);
  assert.equal((init!.result as { protocolVersion: string }).protocolVersion, '2025-11-25');
  assert.deepEqual((init!.result as { capabilities: unknown }).capabilities, { tools: { listChanged: false } });
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, opts), undefined);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, opts);
  assert.deepEqual((list!.result as { tools: { name: string }[] }).tools.map((t) => t.name), ['echo', 'boom']);
  const call = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }, opts);
  assert.deepEqual(call!.result, { content: [{ type: 'text', text: 'you said hi' }] });
  const err = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom', arguments: {} } }, opts);
  assert.deepEqual(err!.result, { content: [{ type: 'text', text: 'No such file: x.ts' }], isError: true });
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' }, opts))!.error!.code, -32601);
});

test('MCP over HTTP: token, host check, JSON responses, 202 for notifications', async () => {
  const server = await startMcpServer({ ...opts, port: 0, token: 'secret' });
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret', ...headers }, body: JSON.stringify(body) });
  try {
    const ok = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { result: { content: { text: string }[] } }).result.content[0].text, 'you said x');
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer wrong' })).status, 401);
    // fetch() ignores a custom Host header, so use http.request for the DNS-rebinding check.
    const forged = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.port, path: '/mcp', method: 'POST', headers: { Host: `evil.example:${server.port}`, Authorization: 'Bearer secret' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    });
    assert.equal(forged, 403);
    assert.equal((await fetch(server.url, { headers: { Authorization: 'Bearer secret' } })).status, 405);
    const bad = await fetch(server.url, { method: 'POST', headers: { Authorization: 'Bearer secret' }, body: '{nope' });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test('portFor is stable per workspace and in range', () => {
  assert.equal(portFor('/a/b'), portFor('/a/b'));
  assert.notEqual(portFor('/a/b'), portFor('/a/c'));
  for (const p of ['/x', 'C:\\work\\shop', '/very/long/path/to/a/project']) assert.ok(portFor(p) >= 41000 && portFor(p) < 43000);
});

const loc = (file: string, line: number): Loc => ({ uri: `file:///r/${file}`, startLine: line, startChar: 0, endLine: line, endChar: 0 });

test('renderFlow lists numbered steps with file:line, calls, special links and library calls', () => {
  const g: FlowGraph = {
    title: 'POST /api/auth/login',
    nodes: [
      { id: 'a', name: 'LocalStrategy.validate', kind: 'method', file: 'src/auth/local.strategy.ts', loc: loc('src/auth/local.strategy.ts', 12), body: loc('', 0), step: 1, badge: 'Passport "local" strategy', explanation: 'Checks the email and password.' },
      { id: 'b', name: 'validateUser', kind: 'method', file: 'src/auth/auth.service.ts', loc: loc('src/auth/auth.service.ts', 12), body: loc('', 0), step: 2 },
      { id: 'c', name: 'login', kind: 'method', file: 'src/auth/auth.controller.ts', loc: loc('src/auth/auth.controller.ts', 18), body: loc('', 0), step: 3 },
      { id: 'x', name: 'compare', kind: 'function', file: 'node_modules/bcrypt/index.d.ts', loc: loc('x', 0), body: loc('', 0), external: true },
    ],
    edges: [
      { from: 'a', to: 'b', callSites: [] },
      { from: 'b', to: 'x', callSites: [] },
      { from: 'a', to: 'c', callSites: [], kind: 'pipeline' },
    ],
    roots: ['a'],
    truncated: false,
    narrated: false,
  };
  const text = renderFlow(g);
  assert.match(text, /^Flow: POST \/api\/auth\/login {2}\(3 functions, 1 library calls\)/);
  assert.match(text, /1\. LocalStrategy\.validate \[Passport "local" strategy\] {2}src\/auth\/local\.strategy\.ts:13/);
  assert.match(text, /Checks the email and password\./);
  assert.match(text, /calls: 2\. validateUser/);
  assert.match(text, /then → 3\. login/);
  assert.match(text, /Library calls \(not followed\): compare/);
  assert.ok(!text.includes('file:///'), 'paths stay workspace-relative');
});

test('renderOverview lists parts and dependencies by weight', () => {
  const g: FlowGraph = {
    title: 'src',
    crumbs: [{ label: 'shop', target: 'root' }, { label: 'src', target: 'folder:/r/src' }],
    nodes: [
      { id: '/r/src/auth', name: 'auth', kind: 'folder', file: 'shop/src/auth', loc: loc('', 0), body: loc('', 0), meta: '6 files · 106 lines', explanation: 'Defines AuthService' },
      { id: '/r/src/users', name: 'users', kind: 'folder', file: 'shop/src/users', loc: loc('', 0), body: loc('', 0), meta: '2 files · 62 lines' },
      { id: '/r/lib', name: 'lib', kind: 'folder', file: 'shop/lib', loc: loc('', 0), body: loc('', 0), external: true },
    ],
    edges: [
      { from: '/r/src/auth', to: '/r/src/users', callSites: [], weight: 5 },
      { from: '/r/src/users', to: '/r/lib', callSites: [], weight: 1 },
    ],
    roots: [],
    truncated: false,
    narrated: false,
    view: 'overview',
  };
  const text = renderOverview(g);
  assert.match(text, /^Map: shop \/ src/);
  assert.match(text, /- src\/auth\/ {2}\(6 files · 106 lines\) — Defines AuthService/);
  assert.match(text, /- src\/auth → src\/users \(5\)/);
  assert.match(text, /Connected to \(outside this level\): lib/);
  assert.ok(!text.includes('shop/src'), 'paths are relative to the project root');
});
