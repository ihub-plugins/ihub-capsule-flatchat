/*
 * Server-side conformance checker for the FlatChat standard GET/PUT contract
 * (docs/server-http-contract.md).
 *
 *   node docs/contract/conformance.js --base http://127.0.0.1:3113/data
 *   node docs/contract/conformance.js --base http://127.0.0.1:3114/data --auth basic:demo:demopass
 *   node docs/contract/conformance.js --base https://box.example.com/flatchat/data --stress
 *
 * Checks that a *deployment* (a plain HTTP server with a writable data
 * directory) can host the contract: required behaviours are FAILs, optional
 * capabilities (DELETE, ETag, HEAD/OPTIONS) are INFO, and the measured values
 * are printed so the result can be recorded in the compatibility matrix.
 *
 * Exit code 0 = every required behaviour is satisfied, 1 = at least one FAIL.
 */
'use strict';

const path = require('path');
const M = require(path.join(__dirname, 'contract-merge.js'));

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? dflt : process.argv[i + 1];
}
const BASE = (arg('base', '') || '').replace(/\/+$/, '');
if (!BASE) { console.error('usage: node conformance.js --base <data-root-url> [--auth basic:user:pass|bearer:token] [--stress]'); process.exit(2); }
const AUTH = (() => {
  const a = arg('auth', '');
  if (a.startsWith('basic:')) { const p = a.split(':'); return { type: 'basic', user: p[1], pass: p[2] }; }
  if (a.startsWith('bearer:')) return { type: 'bearer', token: a.slice(7) };
  return { type: 'none' };
})();
const STRESS = process.argv.includes('--stress');

let fails = 0, passes = 0;
function pass(name, detail) { passes++; console.log('  PASS  ' + name + (detail ? '   [' + detail + ']' : '')); }
function fail(name, detail) { fails++; console.log('  FAIL  ' + name + (detail ? '   [' + detail + ']' : '')); }
function info(name, detail) { console.log('  info  ' + name + (detail ? '   [' + detail + ']' : '')); }
function group(t) { console.log('\n' + t); }

const store = M.createFileStore({ baseURL: BASE, auth: AUTH });
const stamp = Math.random().toString(36).slice(2, 8);
const PROBE_ROOT = '_contract-probe-' + stamp + '.json';
const PROBE_CHAT = 'chat/_contract-probe-' + stamp + '.json';
const PROBE_DEL = 'chat/_contract-probe-del-' + stamp + '.json';
const PROBE_MISSING_PARENT = 'chat/_contract-probe-' + stamp + '/inside.json';

(async function main() {
  console.log('# FlatChat contract conformance check');
  console.log('base=' + BASE + '  auth=' + AUTH.type + (STRESS ? '  stress=on' : ''));

  group('1. reachability & data root');
  let idx;
  try { idx = await store.getJson('index.json'); }
  catch (e) { fail('GET index.json', e.kind + ' ' + e.status + ' ' + e.message); console.log('\n' + (fails ? 'FAILED' : 'ok')); process.exit(1); }
  if (idx.missing) info('GET index.json -> 404 (empty store; the client treats this as "no data yet")');
  else if (idx.notModified) info('GET index.json -> 304');
  else pass('GET index.json -> 200', 'ETag ' + (idx.etag || 'none'));
  if (idx.ok) {
    const v = idx.data && idx.data.schemaVersion;
    (v === 1) ? pass('index.json carries schemaVersion 1') : info('index.json schemaVersion=' + v + ' (client must refuse to write unknown major versions)');
  }
  const cfg = await store.getJson('config.json').catch(e => ({ error: e }));
  if (cfg.error) fail('GET config.json', cfg.error.message);
  else if (cfg.missing) info('GET config.json -> 404 (client falls back to defaults)');
  else pass('GET config.json -> 200');

  group('2. write support (REQUIRED)');
  const doc = { schemaVersion: 1, sessionId: '_probe', updatedAt: Date.now(), messages: [{ id: 'p1', role: 'user', content: '中文 UTF-8 测试 ✓', createdAt: 1, updatedAt: 1 }], deleted: [] };
  let putRes = null, putErr = null;
  try { putRes = await store.putJson(PROBE_CHAT, doc); } catch (e) { putErr = e; }
  if (putErr) {
    fail('PUT ' + PROBE_CHAT, putErr.kind + ' ' + putErr.status + ': ' + putErr.message);
    if (putErr.kind === 'method-unsupported') info('host is read-only: hosting server must support PUT (WebDAV / dav module / mod_dav / rclone serve webdav)');
    if (putErr.kind === 'parent-missing') info('deployment must pre-create the directories: mkdir -p data/chat');
  } else {
    pass('PUT ' + PROBE_CHAT + ' -> ' + putRes.status, '2xx accepted; the response body is never parsed');
  }

  group('3. round trip, byte fidelity and UTF-8');
  try {
    const back = await store.getJson(PROBE_CHAT);
    if (!back.ok) fail('GET after PUT', JSON.stringify(back));
    else {
      pass('GET after PUT -> 200');
      (JSON.stringify(back.data) === JSON.stringify(doc))
        ? pass('round trip is byte-exact after JSON parse')
        : fail('round trip differs', 'sent ' + JSON.stringify(doc).slice(0, 120) + ' got ' + JSON.stringify(back.data).slice(0, 120));
      (back.data.messages[0].content === '中文 UTF-8 测试 ✓')
        ? pass('UTF-8 survives the round trip')
        : fail('UTF-8 mangled', JSON.stringify(back.data.messages[0].content));
    }
  } catch (e) { fail('GET after PUT', e.kind + ': ' + e.message); }

  group('4. required directories');
  {
    let e2 = null;
    try { await store.putJson(PROBE_DEL, { schemaVersion: 1, sessionId: '_probe-del', updatedAt: Date.now(), messages: [], deleted: [] }); } catch (e) { e2 = e; }
    if (e2 && e2.kind === 'parent-missing') fail('PUT into chat/', e2.message);
    else if (e2) fail('PUT into chat/', e2.kind + ' ' + e2.status);
    else pass('chat/ accepts writes (pre-created)');
    let e3 = null;
    try { await store.putJson(PROBE_MISSING_PARENT, { ok: true }); } catch (e) { e3 = e; }
    if (e3 && e3.kind === 'parent-missing') info('PUT into a missing parent -> 409 (expected: the contract never auto-creates directories)');
    else if (e3) info('PUT into a missing parent -> ' + e3.status + ' ' + e3.kind);
    else info('PUT into a missing parent -> 2xx: this host auto-creates directories (allowed, but deployment must still pre-create data/ and data/chat/)');
  }

  group('5. absent resources and error semantics');
  {
    const missing = await store.getJson('chat/_definitely-missing-' + stamp + '.json');
    missing.missing ? pass('GET absent resource -> 404 (client maps it to "empty session")') : info('GET absent resource -> ' + JSON.stringify(missing));
    const r = await fetch(BASE + '/' + PROBE_CHAT, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null);
    if (r) info('PATCH (unsupported method) -> ' + r.status + (r.headers.get('allow') ? ', Allow: ' + r.headers.get('allow') : ', no Allow header'));
  }

  group('6. optional capabilities');
  {
    if (idx.etag) {
      const r = await store.getJson('index.json', idx.etag);
      r.notModified ? info('If-None-Match with the returned ETag -> 304 (cacheable)') : info('If-None-Match ignored -> ' + (r.status || 'no 304') + ' (client must not depend on it)');
    } else info('no ETag on GET index.json (allowed; the client must not depend on validators)');
    const etagBack = (await store.getJson(PROBE_CHAT).catch(() => ({}))).etag;
    if (etagBack) {
      let r = null;
      try { r = await store.putJson(PROBE_CHAT, { ...doc, updatedAt: Date.now() }, '"stale-etag-value"'); } catch (e) { r = e; }
      if (r && r.kind === 'precondition') info('If-Match is enforced (stale validator -> 412): an optional server-side CAS the client may exploit');
      else info('If-Match is NOT enforced (stale validator -> ' + (r && r.status) + '): expected for generic WebDAV; correctness must come from merge+verify');
      info('ETag strength on this host: ' + (/^W\//i.test(etagBack) ? 'weak (' + etagBack + ') — unusable in If-Match per RFC 9110' : 'strong (' + etagBack + ')'));
    }
    const del = await store.deleteFile(PROBE_DEL);
    info('DELETE -> ' + (del.unsupported ? 'not supported (' + del.status + '): allowed, the contract deletes via tombstones' : del.status));
    if (del.ok) {
      const again = await store.deleteFile(PROBE_DEL);
      info('DELETE supported; second DELETE -> ' + again.status + (again.status === 404 ? ' (idempotent, client treats 404 as success)' : ''));
    }
    const head = await fetch(BASE + '/index.json', { method: 'HEAD' }).catch(() => null);
    info('HEAD -> ' + (head ? head.status : 'not supported'));
    const opt = await fetch(BASE + '/index.json', { method: 'OPTIONS' }).catch(() => null);
    if (opt) info('OPTIONS -> ' + opt.status + ', Allow: ' + (opt.headers.get('allow') || '(none)') + ', CORS: ' + (opt.headers.get('access-control-allow-origin') || '(none — same-origin hosting only)'));
  }

  group('7. concurrent write behaviour' + (STRESS ? ' (stress)' : ''));
  {
    const n = STRESS ? 24 : 8;
    const reads = [];
    for (let i = 0; i < n; i++) {
      reads.push((async () => {
        try { const r = await store.getJson(PROBE_CHAT); return r.ok ? 200 : r.status || 0; }
        catch (e) { return 'err:' + e.kind; }
      })());
      reads.push(store.putJson(PROBE_CHAT, { ...doc, updatedAt: Date.now() + i }).then(r => r.status).catch(e => 'err:' + e.kind));
    }
    const results = await Promise.all(reads);
    const tally = {};
    results.forEach(r => { tally[r] = (tally[r] || 0) + 1; });
    info('mixed GET/PUT tally: ' + JSON.stringify(tally));
    info('torn reads (200 with an empty or unparsable body) are reported as kind=parse and MUST be retried, never treated as an empty store');
  }

  group('8. cleanup');
  {
    const del = await store.deleteFile(PROBE_CHAT);
    if (del.ok) pass('probe file removed');
    else info('probe file left behind (' + (del.status || 'unknown') + '): remove ' + PROBE_CHAT + (PROBE_MISSING_PARENT ? ' manually' : ''));
    await store.deleteFile(PROBE_MISSING_PARENT).catch(() => {});
  }

  console.log('\n' + passes + ' required checks passed, ' + fails + ' failed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('conformance error: ' + (e && e.stack || e)); process.exit(2); });
