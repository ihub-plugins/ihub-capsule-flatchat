/*
 * Real-server concurrency demonstration for the AbyssChat standard GET/PUT
 * contract. Runs against any PUT-capable HTTP server (WebDAV file server,
 * rclone serve webdav, Apache mod_dav, ...) — no custom backend code.
 *
 *   node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3113/data
 *   node docs/contract/concurrency-selftest.js --base http://127.0.0.1:3114/data --auth basic:demo:demopass
 *
 * Three scenarios over the SAME deployment:
 *   1. naive: two clients read the index, each adds a session, each PUTs the
 *      whole document -> the second write silently drops the first client's
 *      session (what the current /api/v1 client does today).
 *   2. merge only (read-merge-write, no verification): still lossy, because
 *      two writers that read the same snapshot both merge against a stale base.
 *   3. merge + verify + retry (the contract's algorithm): N concurrent writers,
 *      no lost updates.
 *
 * Exit code 0 = all three scenarios behaved as the contract predicts.
 */
'use strict';

const path = require('path');
const M = require(path.join(__dirname, 'contract-merge.js'));

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? dflt : process.argv[i + 1];
}
const BASE = arg('base', 'http://127.0.0.1:3113/data');
const AUTH = (() => {
  const a = arg('auth', '');
  if (!a) return { type: 'none' };
  if (a.startsWith('basic:')) { const [, u, p] = a.split(':'); return { type: 'basic', user: u, pass: p }; }
  if (a.startsWith('bearer:')) return { type: 'bearer', token: a.slice(7) };
  return { type: 'none' };
})();
const PREFIX = arg('prefix', 'mconc');
const WRITERS = parseInt(arg('writers', '12'), 10);
const WRITES_PER_WRITER = parseInt(arg('writes', '2'), 10);
const SETTLE_ROUNDS = parseInt(arg('settle-rounds', '3'), 10);
const SETTLE_MS = parseInt(arg('settle-ms', '250'), 10);
const USE_IF_MATCH = process.argv.includes('--if-match');

function makeStore() { return M.createFileStore({ baseURL: BASE, auth: AUTH, useIfMatch: USE_IF_MATCH, settleRounds: SETTLE_ROUNDS, settleMs: SETTLE_MS, onLog: process.env.CONTRACT_DEBUG ? m => console.log('    ' + m) : undefined }); }
function session(id, ts) { return { id, title: 'concurrency ' + id, createdAt: ts, updatedAt: ts }; }
function emptyIndex() { return { schemaVersion: 1, updatedAt: 0, sessions: [], deleted: [] }; }

async function rawPut(rel, doc) { return makeStore().putJson(rel, doc); }
async function rawGet(rel) { return makeStore().getJson(rel); }

let failures = 0;
function check(name, cond, detail) {
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (detail ? '   [' + detail + ']' : ''));
  if (!cond) failures++;
}

(async function main() {
  console.log('# contract concurrency self-test');
  console.log('base=' + BASE + '  auth=' + AUTH.type + '  writers=' + WRITERS + '  writes/writer=' + WRITES_PER_WRITER);

  const store = makeStore();
  const probe = await store.probe();
  console.log('probe: ' + JSON.stringify(probe));
  if (!probe.reachable) { console.error('server unreachable — start one first'); process.exit(2); }

  const run = Math.random().toString(36).slice(2, 8);
  const ids = [];
  const mkId = n => (PREFIX + run + n).slice(0, 64);

  // ---- 1. naive full-document overwrite (mirrors today's /api/v1 behaviour)
  console.log('\n1) naive whole-document overwrite (no merge)');
  await rawPut('index.json', emptyIndex());
  {
    const idA = mkId('a'), idB = mkId('b');
    const snapshotA = await rawGet('index.json');
    const snapshotB = await rawGet('index.json');           // both read the same base
    const docA = { ...snapshotA.data, sessions: snapshotA.data.sessions.concat([session(idA, Date.now())]) };
    const docB = { ...snapshotB.data, sessions: snapshotB.data.sessions.concat([session(idB, Date.now() + 1)]) };
    await rawPut('index.json', docA);
    await rawPut('index.json', docB);                        // overwrites docA
    const final = (await rawGet('index.json')).data;
    const hasA = final.sessions.some(s => s.id === idA), hasB = final.sessions.some(s => s.id === idB);
    check('client B survives', hasB);
    check('client A is silently LOST (this is the bug the contract fixes)', hasA === false, 'a=' + hasA + ' b=' + hasB);
  }

  // ---- 2. read-merge-write without verification: still lossy
  console.log('\n2) read-merge-write without post-write verification');
  await rawPut('index.json', emptyIndex());
  {
    const idA = mkId('c'), idB = mkId('d');
    const base = (await rawGet('index.json')).data;
    const merged = (cur, id) => M.mergeIndex(cur, { ...cur, sessions: cur.sessions.concat([session(id, Date.now())]) });
    const docA = merged(base, idA);
    const docB = merged(base, idB);
    await rawPut('index.json', docA);
    await rawPut('index.json', docB);
    const final = (await rawGet('index.json')).data;
    check('concurrent writer B survives', final.sessions.some(s => s.id === idB));
    check('concurrent writer A is lost without the verify step', final.sessions.some(s => s.id === idA) === false);
  }

  // ---- 3. the contract algorithm: merge + verify + retry
  console.log('\n3) merge + verify + retry under ' + WRITERS + ' concurrent writers');
  await rawPut('index.json', emptyIndex());
  {
    const writers = [];
    for (let w = 0; w < WRITERS; w++) {
      writers.push((async () => {
        const s = makeStore();
        const mine = [];
        const errors = [];
        for (let k = 0; k < WRITES_PER_WRITER; k++) {
          const id = mkId('w' + w + 'x' + k);
          const ts = Date.now() + w * 10 + k;
          try {
            await s.mutateIndex(cur => ({ ...(cur || emptyIndex()), sessions: (cur && cur.sessions || []).concat([session(id, ts)]) }));
            mine.push(id);
            ids.push(id);
          } catch (err) { errors.push(id + ': ' + err.message); }
          await new Promise(res => setTimeout(res, Math.floor(Math.random() * 40)));
        }
        return { mine, errors };
      })());
    }
    const results = await Promise.all(writers);
    const final = (await rawGet('index.json')).data;
    const missing = ids.filter(id => !final.sessions.some(s => s.id === id));
    const writeErrors = results.flatMap(r => r.errors);
    check('every one of ' + ids.length + ' concurrent writes completed without error', writeErrors.length === 0, writeErrors.slice(0, 3).join(' | '));
    check('every one of ' + ids.length + ' concurrent session writes is present (lost: ' + missing.length + ')', missing.length === 0, missing.length ? 'missing ' + missing.slice(0, 6).join(',') : '');
    check('no duplicate session entries after concurrent merges', new Set(final.sessions.map(s => s.id)).size === final.sessions.length);
  }

  // ---- cleanup: tombstone every id this run created, then reset the index
  // (deterministic whole-document write: no writers are active any more, so
  // this does not need the merge path)
  console.log('\ncleanup');
  try {
    const now = Date.now();
    const cur = (await rawGet('index.json')).data || emptyIndex();
    const cleaned = {
      ...cur,
      sessions: (cur.sessions || []).filter(s => !ids.includes(s.id)),
      deleted: (cur.deleted || []).concat(ids.map(id => ({ id, deletedAt: now })))
    };
    await rawPut('index.json', cleaned);
    const final = (await rawGet('index.json')).data;
    check('all self-test sessions removed from the index', ids.every(id => !final.sessions.some(s => s.id === id)), final.sessions.filter(s => ids.includes(s.id)).map(s => s.id + '@' + s.updatedAt).join(','));
    if (!process.argv.includes('--keep')) { await rawPut('index.json', emptyIndex()); console.log('index.json reset to an empty document'); }
    else console.log('--keep: index.json left as-is for inspection');
  } catch (err) {
    check('cleanup completed without error', false, err.message);
  }

  console.log('\n' + (failures ? failures + ' scenario assertion(s) failed' : 'all scenario assertions passed'));
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('self-test error: ' + (e && e.stack || e)); process.exit(2); });
