import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractDocComment, humanize, offlineNarration } from '../src/shared/offline.ts';
import type { FlowEdge, FlowGraph, FlowNode } from '../src/shared/types.ts';

test('humanize turns identifiers into phrases', () => {
  assert.equal(humanize('validateLoginBody'), 'Validate login body');
  assert.equal(humanize('find_by_email'), 'Find by email');
  assert.equal(humanize('parseJSONResponse'), 'Parse JSON response');
  assert.equal(humanize('_privateThing'), 'Private thing');
  assert.equal(humanize('login'), 'Login');
});

test('extractDocComment reads JSDoc above a function, without tags', () => {
  const src = [
    'const x = 1;',
    '',
    '/**',
    ' * Checks the password against the stored hash.',
    ' * Locks the account after 5 failures.',
    ' * @param email the user email',
    ' */',
    'export async function authenticate(email: string) {',
  ];
  assert.equal(extractDocComment(src, 7), 'Checks the password against the stored hash. Locks the account after 5 failures.');
});

test('extractDocComment skips NestJS decorators, including multi-line ones', () => {
  const src = [
    '  /** Logs the user in and sets the session cookie. */',
    "  @Post('login')",
    '  @ApiOperation({',
    "    summary: 'Login',",
    '  })',
    '  @HttpCode(200)',
    '  async login(@Body() body: LoginDto) {',
  ];
  assert.equal(extractDocComment(src, 6), 'Logs the user in and sets the session cookie.');
});

test('extractDocComment reads // comments and stops at previous code', () => {
  assert.equal(extractDocComment(['// Issue a signed token.', '// Expires in 1h.', 'function issue() {'], 2), 'Issue a signed token. Expires in 1h.');
  assert.equal(extractDocComment(['  }', '  helper() {'], 1), undefined);
  assert.equal(extractDocComment(['/** Belongs to a. */', 'function a() {}', 'function b() {'], 2), undefined);
  assert.equal(extractDocComment(['x = 1;', '', 'function b() {'], 2), undefined);
});

test('extractDocComment handles a range that already starts at the JSDoc', () => {
  assert.equal(extractDocComment(['/** Loads the user. */', 'function load() {'], 0), 'Loads the user.');
});

const loc = { uri: 'file:///x.ts', startLine: 0, startChar: 0, endLine: 0, endChar: 0 };
const node = (id: string, extra: Partial<FlowNode> = {}): FlowNode => ({ id, name: id, kind: 'function', file: `${id}.ts`, loc, body: loc, ...extra });
const edge = (from: string, to: string): FlowEdge => ({ from, to, callSites: [loc] });

test('offlineNarration numbers steps depth-first in call order and skips library code', () => {
  // loginHandler -> validate, loginHandler -> authenticate -> findUser, loginHandler -> jwtSign (external)
  const graph: FlowGraph = {
    title: 'loginHandler',
    nodes: [node('loginHandler'), node('validate'), node('authenticate'), node('findUser'), node('jwtSign', { external: true })],
    edges: [edge('loginHandler', 'validate'), edge('loginHandler', 'authenticate'), edge('authenticate', 'findUser'), edge('loginHandler', 'jwtSign')],
    roots: ['loginHandler'],
    truncated: false,
    narrated: false,
  };
  const g = offlineNarration(graph, new Map([['authenticate', 'Checks credentials.']]));
  const steps = g.nodes.filter((n) => n.step !== undefined).sort((a, b) => a.step! - b.step!).map((n) => n.id);
  assert.deepEqual(steps, ['loginHandler', 'validate', 'authenticate', 'findUser']);
  assert.equal(g.nodes.find((n) => n.id === 'jwtSign')!.step, undefined);
  assert.equal(g.nodes.find((n) => n.id === 'authenticate')!.explanation, 'Checks credentials.');
  assert.equal(g.nodes.find((n) => n.id === 'validate')!.title, 'Validate');
  assert.equal(g.explainedBy, 'Offline');
  assert.equal(g.narrated, false);
  assert.match(g.summary!, /4 functions in 4 files/);
});

test('offlineNarration does not number declarations without a body', () => {
  const graph: FlowGraph = {
    title: 'h',
    nodes: [node('h'), node('json'), node('save')],
    edges: [edge('h', 'json'), edge('h', 'save')],
    roots: ['h'],
    truncated: false,
    narrated: false,
  };
  const g = offlineNarration(graph, new Map(), new Set(['json']));
  assert.equal(g.nodes.find((n) => n.id === 'json')!.step, undefined);
  assert.equal(g.nodes.find((n) => n.id === 'save')!.step, 2);
});

test('extractDocComment reads Python docstrings and # comments, C# XML docs, Rust/C# attributes', () => {
  const py = ['import x', '', '# Fallback comment', 'def login(', '    email: str,', '    password: str,', ') -> User:  # returns the user', '    """Check credentials and return the user.', '', '    Args:', '        email: the email', '    """', '    pass'];
  assert.equal(extractDocComment(py, 3), 'Check credentials and return the user.');
  assert.equal(extractDocComment(['# Hash a password with a salt.', '# Uses bcrypt.', 'def hash_pw(p):', '    return p'], 2), 'Hash a password with a salt. Uses bcrypt.');
  assert.equal(extractDocComment(['def x():', "    '''One-liner doc.'''", '    pass'], 0), 'One-liner doc.');
  const cs = ['/// <summary>', '/// Places an <see cref="Order"/> for the buyer.', '/// </summary>', '/// <param name="cmd">The command</param>', '[HttpPost]', 'public async Task Place(Cmd cmd) {'];
  assert.equal(extractDocComment(cs, 5), 'Places an for the buyer.');
  const rs = ['/// Opens the database pool.', '#[instrument]', '#[inline]', 'pub fn open() {'];
  assert.equal(extractDocComment(rs, 3), 'Opens the database pool.');
  assert.equal(extractDocComment(['#include "x.h"', 'int main() {'], 1), undefined);
  assert.equal(extractDocComment(['# Ruby: build the cart', 'def build_cart', 'end'], 1), 'Ruby: build the cart');
});
