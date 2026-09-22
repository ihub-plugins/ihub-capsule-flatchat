/*
 * Unit tests for src/server-store.js — the client's server-mode transport layer.
 * Pure Node, no jsdom: exercises the same file that index.html inlines verbatim.
 *
 *   node test/store-unit.test.js
 */
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const M = require('../src/server-store.js');
const { createMockServer } = require('./mock-http-server.js');

let passed = 0, failed = 0;
function assert(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name); if (detail !== undefined) console.log('    ' + detail); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

// ---------------------------------------------------------------- fake fetch

function makeFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    const entry = { url, method: init.method || 'GET', headers: init.headers || {}, body: init.body };
    calls.push(entry);
    const r = (handler(entry, calls.length) || {});
    const status = r.status === undefined ? 200 : r.status;
    const body = r.body === undefined ? '' : r.body;
    return {
      status,
      headers: { get: (k) => (r.headers && r.headers[k.toLowerCase()]) || null },
      text: async () => body
    };
  };
  f.calls = calls;
  return f;
}

function routeFetch(routes) {
  return makeFetch((call) => {
    for (const r of routes) {
      if (r.method && r.method !== call.method) continue;
      if (r.match && !r.match(call)) continue;
      if (typeof r.respond === 'function') return r.respond(call);
      return r.respond;
    }
    return { status: 404, body: 'Not Found' };
  });
}

// ------------------------------------------------------------- random docs

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomIndexDoc(rand, pool) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const n = Math.floor(rand() * 4);
  const sessions = [];
  for (let i = 0; i < n; i++) {
    sessions.push({
      id: pick(pool),
      title: pick(['a', 'b', '新对话', 'x']),
      createdAt: Math.floor(rand() * 1000),
      updatedAt: Math.floor(rand() * 1000)
    });
  }
  const deleted = [];
  const dn = Math.floor(rand() * 2);
  for (let i = 0; i < dn; i++) deleted.push({ id: pick(pool), deletedAt: Math.floor(rand() * 1000) });
  return { schemaVersion: 1, updatedAt: Math.floor(rand() * 1000), sessions, deleted };
}

function randomChatDoc(rand, pool) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const n = Math.floor(rand() * 4);
  const messages = [];
  for (let i = 0; i < n; i++) {
    messages.push({
      id: pick(pool),
      role: pick(['user', 'assistant']),
      content: pick(['hi', '你好', 'longer text']),
      createdAt: Math.floor(rand() * 1000),
      updatedAt: Math.floor(rand() * 1000)
    });
  }
  const deleted = [];
  const dn = Math.floor(rand() * 2);
  for (let i = 0; i < dn; i++) deleted.push({ id: pick(pool), deletedAt: Math.floor(rand() * 1000) });
  return { schemaVersion: 1, sessionId: 's1', updatedAt: Math.floor(rand() * 1000), messages, deleted };
}

// ------------------------------------------------------------------- tests

async function main() {
  section('resource URL layout (contract §3)');
  assert('index.json at the data root', M.LAYOUT.index === 'index.json');
  assert('config.json at the data root', M.LAYOUT.config === 'config.json');
  assert('chat/<id>.json', M.LAYOUT.chatDoc('abc123') === 'chat/abc123.json');
  assert('chat/<id>.blob/<sha>.<ext>', M.LAYOUT.blob('abc123', 'deadbeef', 'jpg') === 'chat/abc123.blob/deadbeef.jpg');
  assert('blob without extension', M.LAYOUT.blob('abc123', 'deadbeef') === 'chat/abc123.blob/deadbeef');
  assert('id charset accepted', M.isValidId('m1a2b3c4_-X') && M.isValidId('a'));
  assert('path traversal / separators rejected', !M.isValidId('../x') && !M.isValidId('a/b') && !M.isValidId('') && !M.isValidId('a'.repeat(65)));
  assert('non-string rejected', !M.isValidId(null) && !M.isValidId(42));

  const store = M.createFileStore({ baseURL: 'http://h/dir/data/', fetch: async () => ({ status: 404, headers: { get: () => null }, text: async () => '' }) });
  assert('baseURL trailing slash normalised', store.urlFor('index.json') === 'http://h/dir/data/index.json');

  section('merge vectors reproduce the reference implementation');
  const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contract', 'merge-vectors.json'), 'utf8')).vectors;
  let vecOk = 0;
  for (const v of vectors) {
    const got = v.kind === 'index' ? M.mergeIndex(v.a, v.b) : M.mergeChat(v.a, v.b);
    if (M.canonical(got) === M.canonical(v.expect)) vecOk++;
    else console.log('    mismatch: ' + v.name + '\n      got  ' + M.canonical(got) + '\n      want ' + M.canonical(v.expect));
  }
  assert(vectors.length + ' cross-implementation vectors match', vecOk === vectors.length, vecOk + '/' + vectors.length);

  section('merge is a join (commutative / associative / idempotent)');
  const rand = mulberry32(20260923);
  const pool = ['a1', 'b2', 'c3', 'd4'];
  let comm = 0, assoc = 0, idem = 0;
  const N = 800;
  for (let i = 0; i < N; i++) {
    const a = randomIndexDoc(rand, pool), b = randomIndexDoc(rand, pool), c = randomIndexDoc(rand, pool);
    if (M.canonical(M.mergeIndex(a, b)) === M.canonical(M.mergeIndex(b, a))) comm++;
    if (M.canonical(M.mergeIndex(M.mergeIndex(a, b), c)) === M.canonical(M.mergeIndex(a, M.mergeIndex(b, c)))) assoc++;
    if (M.canonical(M.mergeIndex(a, a)) === M.canonical(M.mergeIndex(a, M.emptyIndex()))) idem++;
  }
  assert('commutative over ' + N + ' random index docs', comm === N, comm + '/' + N);
  assert('associative over ' + N + ' random index docs', assoc === N, assoc + '/' + N);
  assert('idempotent over ' + N + ' random index docs', idem === N, idem + '/' + N);
  let ccomm = 0, cassoc = 0, cidem = 0;
  for (let i = 0; i < N; i++) {
    const a = randomChatDoc(rand, pool), b = randomChatDoc(rand, pool), c = randomChatDoc(rand, pool);
    if (M.canonical(M.mergeChat(a, b)) === M.canonical(M.mergeChat(b, a))) ccomm++;
    if (M.canonical(M.mergeChat(M.mergeChat(a, b), c)) === M.canonical(M.mergeChat(a, M.mergeChat(b, c)))) cassoc++;
    if (M.canonical(M.mergeChat(a, a)) === M.canonical(M.mergeChat(a, M.emptyChat('s1')))) cidem++;
  }
  assert('commutative over ' + N + ' random chat docs', ccomm === N, ccomm + '/' + N);
  assert('associative over ' + N + ' random chat docs', cassoc === N, cassoc + '/' + N);
  assert('idempotent over ' + N + ' random chat docs', cidem === N, cidem + '/' + N);

  section('deletion semantics (tombstones)');
  const tomb = M.mergeIndex(
    { schemaVersion: 1, updatedAt: 5, sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 10 }], deleted: [] },
    { schemaVersion: 1, updatedAt: 6, sessions: [], deleted: [{ id: 's1', deletedAt: 20 }] }
  );
  assert('deletion wins over an older copy', tomb.sessions.length === 0 && tomb.deleted.length === 1);
  const revived = M.mergeIndex(
    { schemaVersion: 1, updatedAt: 5, sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 30 }], deleted: [] },
    { schemaVersion: 1, updatedAt: 6, sessions: [], deleted: [{ id: 's1', deletedAt: 20 }] }
  );
  assert('an item updated after the tombstone survives', revived.sessions.length === 1);
  const unknownKept = M.mergeIndex(
    { schemaVersion: 1, updatedAt: 1, sessions: [], deleted: [], futureField: { a: 1 } },
    { schemaVersion: 1, updatedAt: 2, sessions: [], deleted: [] }
  );
  assert('unknown top-level fields are preserved', unknownKept.futureField && unknownKept.futureField.a === 1);

  section('status-code mapping (contract §6)');
  async function getCase(status, body, headers) {
    const f = routeFetch([{ method: 'GET', respond: { status, body, headers } }]);
    const s = M.createFileStore({ baseURL: 'http://h/data', fetch: f, settleRounds: 0 });
    try { return { res: await s.getJson('index.json') }; } catch (e) { return { err: e }; }
  }
  let c;
  c = await getCase(200, JSON.stringify({ ok: 1 }));
  assert('200 + JSON body -> data', c.res && c.res.ok && c.res.data.ok === 1);
  c = await getCase(200, '');
  assert('200 + empty body -> torn read (parse, retryable), never "empty store"', c.err && c.err.kind === 'parse');
  c = await getCase(200, '<!DOCTYPE html>oops');
  assert('200 + HTML body -> torn read', c.err && c.err.kind === 'parse');
  c = await getCase(304, '');
  assert('304 -> notModified (use local cache)', c.res && c.res.notModified);
  c = await getCase(404, 'Not Found');
  assert('404 -> missing (empty resource, not an error)', c.res && c.res.missing);
  c = await getCase(401, 'Unauthorized');
  assert('401 -> auth error (never treated as empty)', c.err && c.err.kind === 'auth');
  c = await getCase(403, 'Forbidden');
  assert('403 -> auth error', c.err && c.err.kind === 'auth');
  c = await getCase(423, 'Locked');
  assert('423 -> locked + retryable', c.err && c.err.kind === 'locked' && c.err.retryable === true);
  c = await getCase(500, 'boom');
  assert('5xx -> retryable http error', c.err && c.err.retryable === true);

  async function putCase(status, body) {
    const f = routeFetch([{ method: 'PUT', respond: { status, body } }]);
    const s = M.createFileStore({ baseURL: 'http://h/data', fetch: f });
    try { return { res: await s.putJson('index.json', { a: 1 }) }; } catch (e) { return { err: e }; }
  }
  for (const st of [200, 201, 204]) {
    const r = await putCase(st, st === 201 ? 'Created' : '');
    assert('PUT ' + st + ' -> success with body ignored', r.res && r.res.ok);
  }
  assert('PUT 409 -> parent-missing (deployment)', (await putCase(409)).err.kind === 'parent-missing');
  assert('PUT 412 -> precondition + retryable', (await putCase(412)).err.retryable === true);
  assert('PUT 413 -> too-large', (await putCase(413)).err.kind === 'too-large');
  assert('PUT 423 -> locked + retryable', (await putCase(423)).err.kind === 'locked');
  assert('PUT 405 -> method-unsupported (read-only host)', (await putCase(405)).err.kind === 'method-unsupported');
  assert('PUT 501 -> method-unsupported (python http.server)', (await putCase(501)).err.kind === 'method-unsupported');
  assert('PUT 401 -> auth', (await putCase(401)).err.kind === 'auth');
  assert('fatal classification for auth / read-only / schema', M.isFatal({ kind: 'auth' }) && M.isFatal({ kind: 'method-unsupported' }) && M.isFatal({ kind: 'schema' }) && !M.isFatal({ kind: 'locked' }));

  section('request headers and bodies (contract §5)');
  {
    const f = routeFetch([
      { method: 'GET', respond: { status: 404, body: '' } },
      { method: 'PUT', respond: { status: 201, body: 'Created' } }
    ]);
    const io = M.createServerIO({ baseURL: 'http://h/data', fetch: f, settleRounds: 0, now: () => 1000 });
    await io.saveConfig({ apiFormat: 'ollama', endpoint: 'http://x/api/chat', apiKey: 'SECRET', model: 'm' });
    const put = f.calls.find((x) => x.method === 'PUT');
    assert('PUT sends Content-Type: application/json; charset=utf-8', put.headers['Content-Type'] === 'application/json; charset=utf-8');
    const body = JSON.parse(put.body);
    assert('apiKey is stripped from the PUT config.json body', body.apiKey === undefined, JSON.stringify(body));
    assert('other config keys survive', body.endpoint === 'http://x/api/chat' && body.model === 'm');
    const get = f.calls.find((x) => x.method === 'GET');
    assert('GET sends Accept: application/json', get.headers['Accept'] === 'application/json');
    assert('GET sends Cache-Control: no-cache', get.headers['Cache-Control'] === 'no-cache');
    assert('no credentials are ever put in the URL', f.calls.every((x) => !/token|password|pass=/i.test(x.url)));
  }
  {
    const f = routeFetch([{ method: 'GET', respond: { status: 404, body: '' } }]);
    const s = M.createFileStore({ baseURL: 'http://h/data', fetch: f, auth: { type: 'basic', user: 'demo', pass: 'test-only-fixture' } });
    await s.probe();
    const auth = f.calls[0].headers['Authorization'];
    assert('Basic auth header is base64(user:pass)', auth === 'Basic ' + Buffer.from('demo:test-only-fixture').toString('base64'));
  }
  {
    const f = routeFetch([{ method: 'GET', respond: { status: 404, body: '' } }]);
    const s = M.createFileStore({ baseURL: 'http://h/data', fetch: f, auth: { type: 'bearer', token: 'tok' } });
    await s.probe();
    assert('Bearer auth header', f.calls[0].headers['Authorization'] === 'Bearer tok');
  }

  section('If-Match is best-effort only (contract §7)');
  {
    // strong ETag -> sent
    const f = routeFetch([
      { method: 'GET', match: (c) => f.calls.filter((x) => x.method === 'GET').length === 1, respond: { status: 200, body: JSON.stringify({ schemaVersion: 1, updatedAt: 1, sessions: [], deleted: [] }), headers: { etag: '"abc"' } } },
      { method: 'PUT', respond: { status: 204, body: '' } },
      { method: 'GET', respond: { status: 200, body: JSON.stringify({ schemaVersion: 1, updatedAt: 2, sessions: [], deleted: [] }) } }
    ]);
    const io = M.createServerIO({ baseURL: 'http://h/data', fetch: f, settleRounds: 0, now: () => 5, useIfMatch: true });
    await io.saveSessions([]);
    const put = f.calls.find((x) => x.method === 'PUT');
    assert('strong ETag is sent as If-Match when enabled', put.headers['If-Match'] === '"abc"');
  }
  {
    const f = routeFetch([
      { method: 'GET', respond: { status: 200, body: JSON.stringify({ schemaVersion: 1, updatedAt: 1, sessions: [], deleted: [] }), headers: { etag: 'W/"weak"' } } },
      { method: 'PUT', respond: { status: 204, body: '' } }
    ]);
    const io = M.createServerIO({ baseURL: 'http://h/data', fetch: f, settleRounds: 0, now: () => 5, useIfMatch: true });
    await io.saveSessions([]);
    const put = f.calls.find((x) => x.method === 'PUT');
    assert('weak ETag is never used for If-Match (RFC 9110)', put.headers['If-Match'] === undefined);
  }

  section('torn read is retried, never mistaken for an empty store');
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    srv.seed('index.json', { schemaVersion: 1, updatedAt: 9, sessions: [{ id: 'remote1', title: '远端会话', createdAt: 1, updatedAt: 9 }], deleted: [] });
    let tornLeft = 1;
    srv.hooks.tornRead = () => (tornLeft-- > 0);   // one 200-with-empty-body read
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 100 });
    const r = await io.saveSessions([{ id: 'local1', title: '本地会话', createdAt: 50, updatedAt: 50 }]);
    assert('write succeeds after a torn read', r.ok, r.error && r.error.message);
    const put = srv.requests.find((x) => x.method === 'PUT');
    const ids = JSON.parse(put.body).sessions.map((x) => x.id).sort();
    assert('remote session is merged in, not overwritten by an empty doc', ids.join(',') === 'local1,remote1', JSON.stringify(ids));
    assert('the merged manifest is what the server now holds', srv.read('index.json').sessions.length === 2);
    await srv.stop();
  }

  section('401/403 on write is surfaced and never overwrites remote data');
  {
    let putAttempts = 0;
    const f = makeFetch((call) => {
      if (call.method === 'GET') return { status: 401, body: 'Unauthorized' };
      putAttempts += 1;
      return { status: 201, body: 'Created' };
    });
    const io = M.createServerIO({ baseURL: 'http://h/data', fetch: f, settleRounds: 0, now: () => 1 });
    const r = await io.saveSessions([{ id: 'local1', title: 'x', createdAt: 1, updatedAt: 1 }]);
    assert('save reports failure instead of swallowing it', r.ok === false && r.error.kind === 'auth');
    assert('no PUT was attempted after the auth failure', putAttempts === 0);
    assert('pending change is kept for retry', io.sync.state.pendingCount === 1);
    assert('sync state exposes the error for the UI', io.sync.state.lastError && io.sync.state.lastError.kind === 'auth');
    const retryRes = await io.sync.retry();
    assert('retry stops on a fatal (auth) error instead of hammering', retryRes.ok === false && retryRes.attempted === 1);
  }

  section('pending journal: offline writes are kept and land on retry');
  {
    const srv = createMockServer();
    const { port } = await srv.start();
    const baseURL = `http://127.0.0.1:${port}/data`;
    await srv.stop();                                   // simulate the host being unreachable
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 7 });
    const res = await io.saveMessages('sess1', [{ id: 'msg1', role: 'user', content: '离线写的' }]);
    assert('offline write reports a network failure', res.ok === false && res.error.kind === 'network');
    assert('the local change is still pending', io.sync.state.pendingCount === 1);
    await srv.start(port);                              // host comes back
    const retry = await io.sync.retry();
    assert('retry after reconnect succeeds', retry.ok === true, JSON.stringify(retry.state));
    assert('pending queue is empty after a successful retry', io.sync.state.pendingCount === 0);
    const put = srv.requests.find((x) => x.method === 'PUT');
    assert('the retried PUT targets chat/sess1.json', put.path === '/data/chat/sess1.json', put.path);
    const doc = JSON.parse(put.body);
    assert('the retried document carries the message', doc.messages.length === 1 && doc.messages[0].content === '离线写的');
    assert('contract fields are present on the written doc', doc.schemaVersion === 1 && doc.sessionId === 'sess1' && Array.isArray(doc.deleted));
    assert('the document is on the server now', srv.read('chat/sess1.json').messages[0].content === '离线写的');
    await srv.stop();
  }

  section('data model: arbitration fields, ordering, reasoning');
  {
    const now = 1000;
    const prev = new Map([['m1', { id: 'm1', role: 'user', content: 'a', createdAt: 10, updatedAt: 10 }]]);
    const same = M.normalizeMessageItem({ id: 'm1', role: 'user', content: 'a' }, prev.get('m1'), 0, 1, now);
    assert('unchanged message keeps its updatedAt (no churn)', same.createdAt === 10 && same.updatedAt === 10, JSON.stringify(same));
    const edited = M.normalizeMessageItem({ id: 'm1', role: 'user', content: 'b' }, prev.get('m1'), 0, 1, now);
    assert('edited message bumps updatedAt (merge arbitration)', edited.updatedAt === now && edited.createdAt === 10);
    const fresh = M.normalizeMessageItem({ id: 'm2', role: 'assistant', content: 'x', reasoning: 'thinking' }, null, 0, 1, now);
    assert('reasoning is never persisted', fresh.reasoning === undefined);
    assert('new message gets createdAt/updatedAt', fresh.createdAt === now && fresh.updatedAt === now);
    const legacy = M.normalizeLoadedMessages([{ role: 'user', content: 'old1' }, { role: 'assistant', content: 'old2' }], 5000, now);
    assert('legacy messages without id get a deterministic valid id', M.isValidId(legacy[0].id) && legacy[0].id === M.deriveMessageId({ role: 'user', content: 'old1' }));
    assert('legacy order is preserved by derived createdAt', legacy[0].createdAt < legacy[1].createdAt);
    const sorted = M.mergeChat({ schemaVersion: 1, sessionId: 's', updatedAt: 1, messages: legacy, deleted: [] }, M.emptyChat('s'));
    assert('array order survives the (createdAt,id) sort in merge', sorted.messages[0].content === 'old1' && sorted.messages[1].content === 'old2');
    assert('session title change bumps updatedAt', M.normalizeSessionItem({ id: 's1', title: 'renamed', createdAt: 1, updatedAt: 1 }, { id: 's1', title: 'old', createdAt: 1, updatedAt: 1 }, now).updatedAt === now);
    assert('unchanged session keeps updatedAt', M.normalizeSessionItem({ id: 's1', title: 'old', createdAt: 1, updatedAt: 1 }, { id: 's1', title: 'old', createdAt: 1, updatedAt: 1 }, now).updatedAt === 1);
  }

  section('tombstones are only minted for items the app itself dropped');
  {
    const known = new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]);
    const t = M.tombstonesFor(known, [{ id: 'a' }], 999);
    assert('a dropped session is tombstoned', t.length === 1 && t[0].id === 'b' && t[0].deletedAt === 999);
    assert('a session the app never saw is not tombstoned', M.tombstonesFor(new Map(), [{ id: 'x' }], 1).length === 0);
  }

  section('413 downgrade: inline images are externalised, then the write retries once');
  {
    const srv = createMockServer();
    srv.hooks.maxBodyBytes = 7000;                  // host limit (e.g. reverse proxy)
    const { baseURL } = await srv.start();
    // 6000 raw bytes -> ~8000 bytes inline (base64) but only 6000 as a blob
    const dataUrl = 'data:image/png;base64,' + Buffer.from('x'.repeat(6000)).toString('base64');
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 3 });
    const res = await io.saveMessages('sess1', [{ id: 'm1', role: 'user', content: 'hi', images: [dataUrl] }]);
    assert('the oversized PUT was rejected with 413 by the host', srv.requests.some((x) => x.method === 'PUT' && x.path === '/data/chat/sess1.json'));
    assert('the write still succeeds after the downgrade', res.ok === true, res.error && res.error.message);
    const blobPuts = srv.requests.filter((x) => x.method === 'PUT' && x.path.includes('.blob/'));
    assert('the image was externalised to a content-addressed blob', blobPuts.length >= 1 && blobPuts.every((b) => /^\/data\/chat\/sess1\.blob\/[0-9a-f]{64}\.png$/.test(b.path)) && new Set(blobPuts.map((b) => b.path)).size === 1, blobPuts.map((b) => b.path).join(','));
    assert('the blob PUT carries the image content type', blobPuts[0].headers['content-type'] === 'image/png');
    const doc = srv.read('chat/sess1.json');
    assert('the message now references the blob path instead of inline base64', /^chat\/sess1\.blob\/[0-9a-f]{64}\.png$/.test(doc.messages[0].images[0]), doc.messages[0].images[0].slice(0, 60));
    assert('the blob bytes are byte-identical to the original image', srv.raw(blobPuts[0].path.replace('/data/', '')).bytes.toString('utf8') === 'x'.repeat(6000));
    assert('the per-session blob collection was created with MKCOL (optional DAV fallback)', srv.requests.some((x) => x.method === 'MKCOL' && x.path === '/data/chat/sess1.blob'));
    await srv.stop();
  }

  section('a GET/PUT-only host without MKCOL cannot take oversized images');
  {
    const srv = createMockServer();
    srv.hooks.maxBodyBytes = 7000;
    srv.hooks.noMkcol = () => true;
    const { baseURL } = await srv.start();
    const dataUrl = 'data:image/png;base64,' + Buffer.from('x'.repeat(6000)).toString('base64');
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 3 });
    const res = await io.saveMessages('sess1', [{ id: 'm1', role: 'user', content: 'hi', images: [dataUrl] }]);
    assert('the failure is reported, not silently dropped', res.ok === false);
    assert('the error names the missing capability and the fix', res.error.kind === 'parent-missing' && /MKCOL/.test(res.error.message), res.error && res.error.message);
    assert('the local change stays pending for a later retry', io.sync.state.pendingCount === 1);
    await srv.stop();
  }

  section('deletion is a tombstone; DELETE is optional');
  {
    const srv = createMockServer();
    srv.seed('index.json', { schemaVersion: 1, updatedAt: 1, sessions: [{ id: 'sess1', title: 't', createdAt: 1, updatedAt: 1 }], deleted: [] });
    srv.seed('chat/sess1.json', { schemaVersion: 1, sessionId: 'sess1', updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: 'bye', createdAt: 1, updatedAt: 1 }], deleted: [] });
    srv.hooks.noDelete = () => true;                // host refuses to reclaim space
    const { baseURL } = await srv.start();
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 42 });
    await io.loadSessions();
    const res = await io.deleteSession('sess1');
    assert('delete succeeds even when the host refuses DELETE', res.ok === true, res.error && res.error.message);
    const idx = srv.read('index.json');
    assert('session is removed from the manifest', idx.sessions.length === 0);
    assert('a tombstone is written', idx.deleted.some((t) => t.id === 'sess1' && t.deletedAt === 42));
    const chat = srv.read('chat/sess1.json');
    assert('messages are tombstoned so an offline replica cannot revive them', chat.messages.length === 0 && chat.deleted.some((t) => t.id === 'm1'));
    assert('the optional DELETE was attempted but not required', srv.requests.some((x) => x.method === 'DELETE'));
    await srv.stop();
  }

  section('schemaVersion guard: unknown major version is read-only');
  {
    const srv = createMockServer();
    srv.seed('index.json', { schemaVersion: 2, updatedAt: 1, sessions: [], deleted: [] });
    const { baseURL } = await srv.start();
    const io = M.createServerIO({ baseURL, fetch, settleRounds: 0, now: () => 1 });
    const loaded = await io.loadSessions();
    assert('a higher schemaVersion is reported as read-only', loaded.readOnly === true);
    const r = await io.saveSessions([]);
    assert('writing is refused instead of clobbering newer data', r.ok === false && r.error.kind === 'schema');
    assert('no PUT reached the server', !srv.requests.some((x) => x.method === 'PUT'));
    await srv.stop();
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
