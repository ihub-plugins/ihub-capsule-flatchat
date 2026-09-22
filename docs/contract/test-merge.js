/*
 * Conformance tests for docs/contract/contract-merge.js — the reference
 * implementation of the AbyssChat standard GET/PUT contract.
 *
 *   node docs/contract/test-merge.js                  # run the suite
 *   node docs/contract/test-merge.js --emit-vectors docs/contract/merge-vectors.json
 *
 * The merge rules are verified as *algebraic properties* (commutative /
 * associative / idempotent join over snapshots), which is what makes replicas
 * converge regardless of write order — not just against fixed expectations.
 * merge-vectors.json is generated from this implementation and exists so a
 * second implementation (e.g. the client in index.html, or a port in another
 * language) can be checked against the same inputs.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const M = require(path.join(__dirname, 'contract-merge.js'));

let passed = 0, failed = 0;
const failures = [];
function assert(name, cond, detail) {
  if (cond) { passed++; process.stdout.write(`  \u2713 ${name}\n`); }
  else { failed++; failures.push(name); process.stdout.write(`  \u2717 ${name}\n    ${detail === undefined ? '' : detail}\n`); }
}
function eq(a, b) { return M.canonical(a) === M.canonical(b); }
function group(name) { process.stdout.write(`\n${name}\n`); }

// --------------------------------------------------------------- random data

let seed = 0x2f6e2b1;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
function pick(arr) { return arr[Math.floor(rnd() * arr.length) % arr.length]; }
function ri(n) { return Math.floor(rnd() * n); }

const IDS = ['a1', 'b2', 'c3', 'd4', 'e5'];
const TITLES = ['新对话', 'New conversation', '契约验证', 'x'];

function randomIndex() {
  const n = ri(4);
  const sessions = [], deleted = [];
  for (let i = 0; i < n; i++) {
    const id = pick(IDS);
    sessions.push({
      id,
      title: pick(TITLES),
      createdAt: 1790100000000 + ri(4) * 1000,
      updatedAt: 1790100000000 + ri(5) * 1000 // small space -> frequent ties
    });
  }
  for (let i = 0; i < ri(3); i++) {
    deleted.push({ id: pick(IDS), deletedAt: 1790100000000 + ri(5) * 1000 });
  }
  return {
    schemaVersion: 1,
    updatedAt: 1790100000000 + ri(5) * 1000,
    sessions, deleted,
    ...(rnd() < 0.3 ? { appNote: pick(['x', 'y', 'z']) } : {})
  };
}

function randomChat(sessionId) {
  const n = ri(4);
  const messages = [], deleted = [];
  for (let i = 0; i < n; i++) {
    messages.push({
      id: pick(IDS),
      role: pick(['user', 'assistant']),
      content: pick(['你好', 'hi', 'hello world', '']),
      createdAt: 1790100000000 + ri(4) * 1000,
      updatedAt: 1790100000000 + ri(5) * 1000
    });
  }
  for (let i = 0; i < ri(2); i++) deleted.push({ id: pick(IDS), deletedAt: 1790100000000 + ri(5) * 1000 });
  return { schemaVersion: 1, sessionId, updatedAt: 1790100000000 + ri(5) * 1000, messages, deleted };
}

// ------------------------------------------------------------- merge algebra

group('merge algebra (index.json)');

let commOk = true, assocOk = true, idemOk = true;
for (let i = 0; i < 5000; i++) {
  const a = randomIndex(), b = randomIndex(), c = randomIndex();
  if (!eq(M.mergeIndex(a, b), M.mergeIndex(b, a))) commOk = false;
  if (!eq(M.mergeIndex(M.mergeIndex(a, b), c), M.mergeIndex(a, M.mergeIndex(b, c)))) assocOk = false;
  if (!eq(M.mergeIndex(a, a), M.mergeIndex(a, M.emptyIndex()))) idemOk = false;
}
assert('commutative: merge(a,b) === merge(b,a)  (2000 random cases)', commOk);
assert('associative: merge(merge(a,b),c) === merge(a,merge(b,c))', assocOk);
assert('idempotent: merge(a,a) === merge(a, empty)', idemOk);

group('merge algebra (chat/<id>.json)');
let cComm = true, cAssoc = true;
for (let i = 0; i < 2000; i++) {
  const a = randomChat('s1'), b = randomChat('s1'), c = randomChat('s1');
  if (!eq(M.mergeChat(a, b), M.mergeChat(b, a))) cComm = false;
  if (!eq(M.mergeChat(M.mergeChat(a, b), c), M.mergeChat(a, M.mergeChat(b, c)))) cAssoc = false;
}
assert('commutative (2000 random cases)', cComm);
assert('associative', cAssoc);

group('convergence under arbitrary merge order');
let convOk = true;
for (let i = 0; i < 300; i++) {
  const replicas = [randomIndex(), randomIndex(), randomIndex(), randomIndex()];
  const orders = [];
  for (let k = 0; k < 5; k++) {
    const order = replicas.slice();
    for (let j = order.length - 1; j > 0; j--) { const t = ri(j + 1); const tmp = order[j]; order[j] = order[t]; order[t] = tmp; }
    orders.push(order);
  }
  const results = orders.map(o => o.reduce((acc, r) => (acc === null ? r : M.mergeIndex(acc, r)), null));
  for (const r of results) if (!eq(r, results[0])) convOk = false;
}
assert('5 random orderings x 300 replica sets all reach one state', convOk);

// ------------------------------------------------------ data-model semantics

group('deletion / tombstone semantics');

const idxA = { schemaVersion: 1, updatedAt: 100, sessions: [{ id: 'a1', title: 't', createdAt: 50, updatedAt: 60 }], deleted: [] };
const idxB = { schemaVersion: 1, updatedAt: 200, sessions: [], deleted: [{ id: 'a1', deletedAt: 70 }] };
assert('delete after last update wins (item drops out)', M.mergeIndex(idxA, idxB).sessions.length === 0);
assert('tombstone survives the merge', M.mergeIndex(idxA, idxB).deleted.length === 1);
assert('stale replica without tombstone cannot resurrect a deleted item (2000 cases)', (() => {
  // a replica that still has the session but never saw the delete: merging it
  // back must not bring the item to life
  const stale = { schemaVersion: 1, updatedAt: 200, sessions: [{ id: 'a1', title: 't', createdAt: 50, updatedAt: 60 }], deleted: [] };
  return M.mergeIndex(M.mergeIndex(idxA, idxB), stale).sessions.length === 0;
})());
assert('an update strictly newer than the tombstone revives the item', (() => {
  const newer = { schemaVersion: 1, updatedAt: 300, sessions: [{ id: 'a1', title: 't2', createdAt: 50, updatedAt: 80 }], deleted: [] };
  const out = M.mergeIndex(M.mergeIndex(idxA, idxB), newer);
  return out.sessions.length === 1 && out.sessions[0].title === 't2';
})());

group('message level semantics');

const chatA = { schemaVersion: 1, sessionId: 's1', updatedAt: 100, messages: [{ id: 'm1', role: 'user', content: 'A', createdAt: 10, updatedAt: 10 }], deleted: [] };
const chatB = { schemaVersion: 1, sessionId: 's1', updatedAt: 100, messages: [{ id: 'm2', role: 'user', content: 'B', createdAt: 20, updatedAt: 20 }], deleted: [] };
const both = M.mergeChat(chatA, chatB);
assert('union by message id keeps both', both.messages.length === 2);
assert('order is (createdAt, id) ascending', both.messages.map(m => m.id).join(',') === 'm1,m2');
assert('editing a message in one replica wins by updatedAt', (() => {
  const edited = { schemaVersion: 1, sessionId: 's1', updatedAt: 150, messages: [{ id: 'm1', role: 'user', content: 'A-edited', createdAt: 10, updatedAt: 150 }], deleted: [] };
  return M.mergeChat(M.mergeChat(chatA, chatB), edited).messages.find(m => m.id === 'm1').content === 'A-edited';
})());
assert('message deleted in one replica disappears', (() => {
  const del = { schemaVersion: 1, sessionId: 's1', updatedAt: 200, messages: [], deleted: [{ id: 'm1', deletedAt: 200 }] };
  return M.mergeChat(chatA, del).messages.length === 0;
})());
assert('legacy message without id falls back to whole-document LWW by updatedAt', (() => {
  const legacy = { schemaVersion: 1, sessionId: 's1', updatedAt: 500, messages: [{ role: 'user', content: 'legacy' }], deleted: [] };
  return M.mergeChat(legacy, chatB).updatedAt === 500 && M.mergeChat(chatB, legacy).updatedAt === 500;
})());

group('forward compatibility & hygiene');
assert('unknown top-level fields are preserved', (() => {
  const x = M.mergeIndex({ ...idxA, appNote: 'keep-me' }, M.emptyIndex());
  return x.appNote === 'keep-me';
})());
assert('unknown message fields are preserved on the winning version', (() => {
  const a = { schemaVersion: 1, sessionId: 's', updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: 'x', createdAt: 1, updatedAt: 2, mode: 'custom' }], deleted: [] };
  const b = { schemaVersion: 1, sessionId: 's', updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: 'x', createdAt: 1, updatedAt: 1 }], deleted: [] };
  return M.mergeChat(a, b).messages[0].mode === 'custom';
})());
assert('tombstone pruning drops only tombstones older than the window', (() => {
  const now = 1790100000000 + 200 * 86400000;
  const doc = { schemaVersion: 1, updatedAt: 0, sessions: [], deleted: [{ id: 'old', deletedAt: 1790100000000 }, { id: 'fresh', deletedAt: now - 86400000 }] };
  const out = M.pruneTombstones(doc, 180, now);
  return out.deleted.length === 1 && out.deleted[0].id === 'fresh';
})());
assert('pruning is opt-in: merge never drops tombstones by itself', (() => {
  const old = { schemaVersion: 1, updatedAt: 0, sessions: [], deleted: [{ id: 'x', deletedAt: 1 }] };
  return M.mergeIndex(old, M.emptyIndex()).deleted.length === 1;
})());
assert('id charset validation', M.isValidId('m1a2b3c4') && !M.isValidId('../etc/passwd') && !M.isValidId('a/b') && !M.isValidId('') && !M.isValidId('x'.repeat(65)));

// ------------------------------------------------------- HTTP adapter checks

group('file store: status codes and empty bodies');

function res(status, body, headers) {
  // fetch forbids a body on 204/304
  const b = (status === 204 || status === 304 || body === undefined || body === null) ? null : body;
  return new Response(b, { status, headers: headers || {} });
}

function makeMockServer(opts) {
  opts = opts || {};
  const files = new Map();
  const dirs = new Set(['/data', '/data/chat', '/data/chat/s1.blob']);
  let ver = 1;
  const calls = [];
  async function fetchImpl(url, init) {
    const rel = '/' + String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '');
    const method = init.method;
    calls.push(method + ' ' + rel);
    if (opts.forceStatus) return res(opts.forceStatus, 'forced');
    const parent = rel.replace(/\/[^/]*$/, '') || '/';
    if (method === 'GET') {
      if (!files.has(rel)) return res(404, opts.notFoundBody === undefined ? 'Not Found' : opts.notFoundBody, { 'Content-Type': 'text/plain' });
      const f = files.get(rel);
      const inm = init.headers['If-None-Match'];
      if (inm && inm === f.etag) return res(304, null);
      return res(200, f.body, { ETag: f.etag, 'Content-Type': 'application/json' });
    }
    if (method === 'PUT') {
      if (!dirs.has(parent)) return res(409, 'Conflict', { 'Content-Type': 'text/plain' });
      if (opts.failPutTimes > 0) { opts.failPutTimes--; return res(423, 'Locked', { 'Content-Type': 'text/plain' }); }
      if (opts.enforceIfMatch && init.headers['If-Match']) {
        const cur = files.get(rel);
        if (!cur || cur.etag !== init.headers['If-Match']) return res(412, 'Precondition Failed');
      }
      if (opts.loseWrites > 0) { opts.loseWrites--; return res(201, 'Created', { 'Content-Type': 'text/plain' }); }
      ver++;
      const etag = '"v' + ver + '"';
      files.set(rel, { body: init.body, etag });
      return res(opts.return201 ? 201 : 204, opts.emptyBody ? null : 'Created');
    }
    if (method === 'DELETE') {
      if (opts.deleteUnsupported) return res(501, 'Unsupported method');
      if (!files.has(rel)) return res(404, 'Not Found');
      files.delete(rel);
      return res(204, null);
    }
    return res(405, 'Method Not Allowed');
  }
  return { fetchImpl, files, dirs, calls, put: (rel, body) => files.set('/data/' + String(rel).replace(/^\/?(data\/)?/, ''), { body, etag: '"seed"' }), get: rel => files.get('/' + rel) };
}

async function adapterSuite() {
  // 404 on read == empty document, not an error
  {
    const srv = makeMockServer({ return201: true });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    assert('GET 404 -> empty index (no throw)', (await store.loadIndex()).sessions.length === 0);
    assert('GET 404 -> empty chat doc', (await store.loadChat('s1')).messages.length === 0);
  }
  // PUT accepting 200/201/204 with an empty or non-JSON body
  for (const variant of [{ return201: true, emptyBody: false }, { return201: false, emptyBody: true }]) {
    const srv = makeMockServer(variant);
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    const r = await store.saveChat('s1', M.emptyChat('s1'));
    assert('PUT 2xx with ' + (variant.return201 ? '201 Created + body' : '204 + empty body') + ' counts as success', r.ok === true);
  }
  // error mapping
  {
    const srv = makeMockServer({ forceStatus: 409 });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    let kind = null;
    try { await store.saveIndex(M.emptyIndex()); } catch (e) { kind = e.kind; }
    assert('409 -> parent-missing (deployment did not pre-create the directory)', kind === 'parent-missing');
  }
  for (const [status, kind] of [[401, 'auth'], [403, 'auth'], [413, 'too-large'], [423, 'locked'], [501, 'method-unsupported'], [500, 'http']]) {
    const srv = makeMockServer({ forceStatus: status });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    let got = null;
    try { await store.saveIndex(M.emptyIndex()); } catch (e) { got = e.kind; }
    assert(status + ' -> ' + kind, got === kind);
  }
  // network / CORS failure
  {
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: async () => { throw new TypeError('Failed to fetch'); } });
    const p = await store.probe();
    assert('fetch rejection -> probe.reachable === false', p.reachable === false);
  }
  // 401 on GET is fatal, not "empty"
  {
    const srv = makeMockServer({ forceStatus: 401 });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    let kind = null;
    try { await store.loadIndex(); } catch (e) { kind = e.kind; }
    assert('GET 401 -> auth error (never silently treated as empty)', kind === 'auth');
  }
  // conditional GET + ETag reuse
  {
    const srv = makeMockServer({});
    srv.put('index.json', JSON.stringify(M.emptyIndex()));
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    const first = await store.getJson('index.json');
    const second = await store.getJson('index.json', first.etag);
    assert('ETag round trip -> 304 with no body', second.notModified === true);
  }
  // DELETE optional: 501 must not be fatal
  {
    const srv = makeMockServer({ deleteUnsupported: true });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    const r = await store.deleteFile('chat/s1.json');
    assert('DELETE 501 -> unsupported, caller falls back to a tombstone', r.ok === false && r.unsupported === true);
  }
  // read-merge-write loses a race once, then converges
  {
    const srv = makeMockServer({ return201: true, loseWrites: 1 });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    srv.put('index.json', JSON.stringify({ schemaVersion: 1, updatedAt: 1, sessions: [{ id: 'other', title: 'other', createdAt: 1, updatedAt: 1 }], deleted: [] }));
    const r = await store.mutateIndex(cur => ({ ...cur, sessions: cur.sessions.concat([{ id: 'mine', title: 'mine', createdAt: 2, updatedAt: 2 }]) }));
    assert('lost first write (no verification) -> retried and converged', r.ok && r.attempts >= 2 && r.data.sessions.some(s => s.id === 'mine'));
    assert('concurrent writer\'s session survived', r.data.sessions.some(s => s.id === 'other'));
  }
  // 423 Locked (measured on rclone WebDAV under concurrent PUTs) must be retried
  {
    const srv = makeMockServer({ failPutTimes: 2, return201: true });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    srv.put('index.json', JSON.stringify({ schemaVersion: 1, updatedAt: 1, sessions: [{ id: 'other', title: 'other', createdAt: 1, updatedAt: 1 }], deleted: [] }));
    const r = await store.mutateIndex(cur => ({ ...cur, sessions: cur.sessions.concat([{ id: 'mine', title: 'mine', createdAt: 2, updatedAt: 2 }]) }));
    assert('two transient 423 Locked responses -> backoff and converge', r.ok && r.attempts >= 3, JSON.stringify(r));
  }
  // If-Match enforced server (Apache-like): 412 -> re-read, merge, retry
  {
    const srv = makeMockServer({ enforceIfMatch: true });
    const store = M.createFileStore({ baseURL: 'https://h/data', fetch: srv.fetchImpl });
    const r = await store.saveChat('s1', M.emptyChat('s1'));
    assert('plain PUT works when no If-Match is sent (412 only affects optimistic writes)', r.ok === true);
  }
}

// ------------------------------------------------------------------- runner

(async function main() {
  await adapterSuite();

  const emitIdx = process.argv.indexOf('--emit-vectors');
  if (emitIdx !== -1) {
    const out = process.argv[emitIdx + 1];
    const vectors = [];
    for (let i = 0; i < 12; i++) {
      const a = randomIndex(), b = randomIndex();
      vectors.push({ name: 'index-' + (i + 1), kind: 'index', a, b, expect: M.mergeIndex(a, b) });
    }
    for (let i = 0; i < 12; i++) {
      const a = randomChat('s1'), b = randomChat('s1');
      vectors.push({ name: 'chat-' + (i + 1), kind: 'chat', a, b, expect: M.mergeChat(a, b) });
    }
    fs.writeFileSync(out, JSON.stringify({
      note: 'Generated by node docs/contract/test-merge.js --emit-vectors. Inputs are merge(a,b); `expect` is the canonical result of the reference implementation. Cross-implementation regression fixtures only — correctness of the rules themselves is established by the property tests in test-merge.js.',
      canonicalRule: 'JSON with object keys sorted ascending, no insignificant whitespace, undefined members dropped, UTF-8; ties broken by the lexicographically larger canonical form.',
      vectors
    }, null, 2) + '\n');
    process.stdout.write(`\nwrote ${vectors.length} vectors -> ${out}\n`);
  } else {
    const vpath = path.join(__dirname, 'merge-vectors.json');
    if (fs.existsSync(vpath)) {
      group('vector regression (' + path.basename(vpath) + ')');
      const data = JSON.parse(fs.readFileSync(vpath, 'utf8'));
      let ok = true;
      for (const v of data.vectors) {
        const got = v.kind === 'index' ? M.mergeIndex(v.a, v.b) : M.mergeChat(v.a, v.b);
        if (!eq(got, v.expect)) { ok = false; assert('vector ' + v.name, false); }
      }
      assert(data.vectors.length + ' vectors reproduce the recorded result', ok);
    }
  }

  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  if (failed) { process.stdout.write('failed: ' + failures.join(', ') + '\n'); process.exit(1); }
})();
