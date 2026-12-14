import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allTerms, routeQuality, scoreTerms, searchTerms, verbBonus } from '../src/shared/keywords.ts';

const routeScore = (q: string, path: string, cls: string, method: string, verb: string) => {
  const t = searchTerms(q);
  return scoreTerms(t, routeQuality(path, cls, method)) + verbBonus(t, verb);
};

test('searchTerms drops stop words, adds variants and synonyms', () => {
  const t = searchTerms('How are albums shared?');
  assert.deepEqual(t.words.map((w) => w[0]), ['albums', 'shared']);
  assert.ok(t.words[0].includes('album'));
  assert.ok(t.words[1].includes('share'));
  assert.ok(t.related.includes('link'));
  assert.ok(!allTerms(t).includes('are'));
  assert.ok(!t.related.includes('shared'), 'typed words are not repeated as related terms');
});

test('the word the user typed beats a synonym: login route over another auth route', () => {
  const login = routeScore('how does login work', '/api/auth/login', 'AuthController', 'login', 'POST');
  const unlink = routeScore('how does login work', '/api/admin/auth/unlink-all', 'AuthAdminController', 'unlinkAllOAuthAccountsAdmin', 'POST');
  assert.ok(login > unlink, `${login} > ${unlink}`);
});

test('matching more of the question wins: asset upload over asset search', () => {
  const upload = routeScore('how does asset upload work', '/api/assets', 'AssetMediaController', 'uploadAsset', 'POST');
  const search = routeScore('how does asset upload work', '/api/asset-files', 'AssetFileController', 'searchAssetFiles', 'GET');
  assert.ok(upload > search, `${upload} > ${search}`);
});

test('model keywords are related terms, never outweigh typed words', () => {
  const t = searchTerms('checkout', ['stripeWebhook', 'payment']);
  assert.ok(t.related.includes('stripewebhook'));
  assert.deepEqual(t.words.map((w) => w[0]), ['checkout']);
  assert.ok(scoreTerms(t, (k) => (k === 'checkout' ? 3 : 0)) > scoreTerms(t, (k) => (k === 'payment' ? 3 : 0)));
});

test('verbBonus fits verbs to intent', () => {
  assert.equal(verbBonus(searchTerms('delete an album'), 'DELETE'), 0.5);
  assert.equal(verbBonus(searchTerms('delete an album'), 'GET'), 0);
  assert.equal(verbBonus(searchTerms('how are albums listed'), 'POST'), 0);
  assert.equal(verbBonus(searchTerms('list albums'), 'GET'), 0.5);
});

test('the exact typed form beats a variant: users route over an album user route', () => {
  const users = routeScore('how are users updated', '/api/users/me', 'UserController', 'updateMyUser', 'PUT');
  const album = routeScore('how are users updated', '/api/albums/:id/user/:userId', 'AlbumController', 'updateAlbumUser', 'PUT');
  assert.ok(users > album, `${users} > ${album}`);
});

test('-ing words also match their base form', () => {
  const t = searchTerms('how does saving a file work');
  assert.ok(t.words[0].includes('save'));
  assert.ok(t.words[0].includes('sav'));
});

test('name scoring prefers whole words over substrings', async () => {
  const { nameQuality, identWords } = await import('../src/shared/keywords.ts');
  assert.deepEqual(identWords('processCreationForm'), ['process', 'creation', 'form']);
  assert.deepEqual(identWords('search_preprocessor'), ['search', 'preprocessor']);
  assert.deepEqual(identWords('HTTPServer'), ['http', 'server']);
  const q = (name: string, term: string, hay = '') => nameQuality(name, hay)(term);
  assert.ok(q('search', 'search') > q('search_preprocessor', 'search'));
  assert.ok(q('walk_files', 'file') > q('max_filesize', 'file') || q('walk_files', 'files') > q('max_filesize', 'files'));
  assert.ok(q('loginHandler', 'login') > q('relogin', 'login'));
});

test('doubled consonants stem to the base word', async () => {
  const { searchTerms } = await import('../src/shared/keywords.ts');
  assert.ok(searchTerms('how is an order cancelled').words.flat().includes('cancel'));
  assert.ok(searchTerms('what is running').words.flat().includes('run'));
});
