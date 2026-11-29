/*
 * Integration tests for the server-mode storage layer against real HTTP servers.
 *
 * Two hosts are exercised with zero server-side application code:
 *   1. test/mock-http-server.js — a generic PUT-capable file server with
 *      injectable failure modes (torn reads, 401, 409, 413, 423, 501).
 *   2. `rclone serve webdav` — a real, unmodified generic HTTP server, used
 *      whenever the binary is present (it is skipped otherwise).
 *
 * The point of these tests is the acceptance criterion: server mode works on a
 * host that only speaks standard GET/PUT, and no custom endpoint is involved.
 *
 *   node test/server-io.test.js
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const M = require('../src/server-store.js');
const { createMockServer } = require('./mock-http-server.js');

let passed = 0, failed = 0, skipped = 0;
function assert(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name); if (detail !== undefined) console.log('    ' + detail); }
}
function skip(name, why) { skipped++; console.log('  – ' + name + ' (skipped: ' + why + ')'); }
function section(t) { console.log('\n=== ' + t + ' ==='); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newIO(baseURL, extra) {
  return M.createServerIO(Object.assign({ baseURL, fetch, settleRounds: 1, settleMs: 20, now: () => Date.now() }, extra || {}));
}

// ---------------------------------------------------------------- the app flow

async function main() {
  section('cold start on an empty host (404 index.json = empty library)');
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    const io = newIO(baseURL);
    const probe = await io.probe();
    assert('probe reports a reachable host', probe.ok === true && probe.status === 404, JSON.stringify(probe));
    const loaded = await io.loadSessions();
    assert('an absent index.json yields an empty library, not an error', loaded.sessions.length === 0);
    assert('the missing index is not written back as an empty file', !srv.files.has('index.json'));

    const sid = 'm' + Date.now().toString(36);
    const r1 = await io.saveSessions([{ id: sid, title: '契约验证会话', createdAt: Date.now(), updatedAt: Date.now() }]);
    assert('saving a session succeeds on a plain PUT host', r1.ok === true, r1.error && r1.error.message);
    const r2 = await io.saveMessages(sid, [{ id: 'q1', role: 'user', content: '你好', images: [] }]);
    assert('saving messages succeeds', r2.ok === true, r2.error && r2.error.message);
    const r3 = await io.saveConfig({ apiFormat: 'ollama', endpoint: 'http://127.0.0.1:11434/api/chat', apiKey: 'LOCAL-ONLY', model: 'qwen3:8b' });
    assert('saving config succeeds', r3.ok === true, r3.error && r3.error.message);

    assert('index.json exists with the contract shape', srv.read('index.json').schemaVersion === 1 && Array.isArray(srv.read('index.json').sessions));
    assert('chat/<id>.json exists with the contract shape', srv.read('chat/' + sid + '.json').sessionId === sid && Array.isArray(srv.read('chat/' + sid + '.json').messages));
    assert('config.json was written without apiKey', srv.read('config.json').apiKey === undefined);

    section('the host only ever sees standard methods and contract paths');
    assert('methods used: only GET/PUT/DELETE', srv.methodsUsed().every((m) => ['GET', 'PUT', 'DELETE'].includes(m)), srv.methodsUsed().join(','));
    assert('no POST / PATCH / PROPFIND / OPTIONS probing', !srv.requests.some((r) => ['POST', 'PATCH', 'PROPFIND', 'OPTIONS'].includes(r.method)));
    assert('paths are exactly <root>/index.json, <root>/config.json, <root>/chat/<id>.json', srv.pathsUsed().every((p) => /^\/data\/(index\.json|config\.json|chat\/[A-Za-z0-9_-]+\.json)$/.test(p)), srv.pathsUsed().join(','));
    assert('every PUT sends Content-Type: application/json; charset=utf-8', srv.requests.filter((r) => r.method === 'PUT').every((r) => r.headers['content-type'] === 'application/json; charset=utf-8'));
    assert('every GET sends Accept + Cache-Control: no-cache', srv.requests.filter((r) => r.method === 'GET').every((r) => r.headers['accept'] === 'application/json' && r.headers['cache-control'] === 'no-cache'));
    assert('no request carries credentials in the URL', srv.requests.every((r) => !/token|password|secret/i.test(r.path)));

    section('round-trip through a second client (fresh store instance)');
    const io2 = newIO(baseURL);
    const sessions = (await io2.loadSessions()).sessions;
    assert('the session is enumerated from index.json alone', sessions.length === 1 && sessions[0].id === sid, JSON.stringify(sessions));
    const msgs = await io2.loadMessages(sid);
    assert('the message round-trips', msgs.length === 1 && msgs[0].content === '你好');
    assert('the message gained the arbitration fields', typeof msgs[0].createdAt === 'number' && typeof msgs[0].updatedAt === 'number');
    const cfg = await io2.loadConfig();
    assert('config round-trips', cfg.model === 'qwen3:8b');
    assert('a remote apiKey is ignored on load (credentials are local-only)', cfg.apiKey === undefined);
    await srv.stop();
  }

  section('multi-device merge: no writer loses data');
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    const sid = 'sharedsess';
    const io0 = newIO(baseURL);
    await io0.saveSessions([{ id: sid, title: 'shared', createdAt: 1, updatedAt: 1 }]);

    const WRITERS = 6, WRITES = 3;
    const results = await Promise.all(Array.from({ length: WRITERS }, async (_, w) => {
      const io = newIO(baseURL, { settleRounds: 3, settleMs: 40 });
      await io.loadSessions();
      const local = await io.loadMessages(sid);
      const out = [];
      for (let i = 0; i < WRITES; i++) {
        local.push({ id: 'w' + w + 'n' + i, role: 'user', content: 'writer' + w + '-' + i, createdAt: 10 + i, updatedAt: 10 + i });
        out.push(await io.saveMessages(sid, local));
      }
      return out;
    }));
    const allOk = results.every((rs) => rs.every((r) => r.ok));
    assert('every concurrent write reports success', allOk, JSON.stringify(results.flat().filter((r) => !r.ok).map((r) => r.error && r.error.message)));
    const finalMsgs = (await newIO(baseURL).loadMessages(sid));
    const expected = WRITERS * WRITES;
    assert(`all ${expected} messages survive ${WRITERS} concurrent writers`, finalMsgs.length === expected, finalMsgs.length + '/' + expected + ' present');
    const ids = new Set(finalMsgs.map((m) => m.id));
    assert('no duplicate ids after the merges', ids.size === finalMsgs.length);
    await srv.stop();
  }

  section('multi-device merge: concurrent index writes keep every session');
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    const ios = Array.from({ length: 5 }, () => newIO(baseURL, { settleRounds: 3, settleMs: 40 }));
    await Promise.all(ios.map(async (io, i) => {
      await io.loadSessions();
      const mine = Array.from({ length: 3 }, (_, k) => ({ id: 's' + i + '_' + k, title: 'dev' + i + '-' + k, createdAt: 1, updatedAt: 1 }));
      return io.saveSessions(mine);
    }));
    const sessions = (await newIO(baseURL).loadSessions()).sessions;
    assert('all 15 sessions from 5 devices are present', sessions.length === 15, sessions.length + '/15');
    await srv.stop();
  }

  section('deletion propagates as a tombstone and never revives');
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    const io = newIO(baseURL);
    await io.saveSessions([{ id: 'gone1', title: 'x', createdAt: 1, updatedAt: 1 }, { id: 'keep1', title: 'y', createdAt: 1, updatedAt: 1 }]);
    await io.loadSessions();
    const del = await io.deleteSession('gone1');
    assert('delete succeeds', del.ok === true, del.error && del.error.message);
    const after = (await newIO(baseURL).loadSessions()).sessions;
    assert('the deleted session is gone for every client', after.length === 1 && after[0].id === 'keep1');
    // a stale replica that still has the session must not resurrect it
    const stale = newIO(baseURL);
    await stale.loadSessions();
    await stale.saveSessions([{ id: 'gone1', title: 'x', createdAt: 1, updatedAt: 1 }, { id: 'keep1', title: 'y', createdAt: 1, updatedAt: 1 }]);
    const finalList = (await newIO(baseURL).loadSessions()).sessions;
    assert('a stale replica cannot resurrect a deleted session', finalList.every((s) => s.id !== 'gone1'), JSON.stringify(finalList.map((s) => s.id)));
    await srv.stop();
  }

  section('failure modes are surfaced, never silently swallowed');
  {
    const srv = createMockServer({ auth: { user: 'demo', pass: 'test-only-fixture' } });
    const { baseURL } = await srv.start();
    const anon = newIO(baseURL);
    const probe = await anon.probe();
    assert('401 is reported as reachable-but-unauthorized', probe.ok === false && probe.kind === 'auth', JSON.stringify(probe));
    const r = await anon.saveSessions([{ id: 'x1', title: 'x', createdAt: 1, updatedAt: 1 }]);
    assert('a write with bad credentials fails loudly', r.ok === false && r.error.kind === 'auth');
    assert('nothing was written while unauthenticated', srv.files.size === 0);

    const authed = newIO(baseURL, { auth: { type: 'basic', user: 'demo', pass: 'test-only-fixture' } });
    const mark = srv.requests.length;
    const ok = await authed.saveSessions([{ id: 'x1', title: 'x', createdAt: 1, updatedAt: 1 }]);
    assert('the same write succeeds with Basic credentials', ok.ok === true, ok.error && ok.error.message);
    assert('Basic credentials travel in the Authorization header only', srv.requests.slice(mark).length > 0 && srv.requests.slice(mark).every((q) => q.headers['authorization'] === 'Basic ' + Buffer.from('demo:test-only-fixture').toString('base64')));
    await srv.stop();
  }
  {
    const srv = createMockServer({ dirs: ['/data'] });      // data/chat NOT pre-created
    const { baseURL } = await srv.start();
    const io = newIO(baseURL);
    const r = await io.saveMessages('sess1', [{ id: 'm1', role: 'user', content: 'hi' }]);
    assert('a missing chat/ collection is auto-created (optional MKCOL), not a hard failure', r.ok === true, JSON.stringify(r.error && r.error.message));
    assert('the client created chat/ with MKCOL before retrying the PUT', srv.requests.some((q) => q.method === 'MKCOL' && q.path === '/data/chat'));
    assert('the conversation doc landed after the collection was created', !!srv.read('chat/sess1.json'));
    await srv.stop();
  }
  {
    const srv = createMockServer({ dirs: ['/data'] });      // data/chat NOT pre-created
    srv.hooks.noMkcol = () => true;                         // host cannot create collections
    const { baseURL } = await srv.start();
    const io = newIO(baseURL);
    const r = await io.saveMessages('sess1', [{ id: 'm1', role: 'user', content: 'hi' }]);
    assert('a host that cannot MKCOL still reports parent-missing', r.ok === false && r.error.kind === 'parent-missing', JSON.stringify(r.error && r.error.message));
    assert('the message names the missing collection and the deployment fix', /chat\/.*MKCOL/.test(r.error.message), r.error.message);
    assert('the error URL points at the full data-root path', /\/data\/chat\/sess1\.json$/.test(r.error.url), r.error.url);
    await srv.stop();
  }
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    srv.hooks.readOnlyHost = () => true;                     // python3 -m http.server behaviour
    const io = newIO(baseURL);
    const probe = await io.probe();
    assert('a read-only host is still reported reachable (write capability is not probed)', probe.ok === true && probe.status === 404, JSON.stringify(probe));
    const r = await io.saveSessions([{ id: 'x1', title: 'x', createdAt: 1, updatedAt: 1 }]);
    assert('the first write reports method-unsupported instead of pretending to save', r.ok === false && r.error.kind === 'method-unsupported');
    assert('the change is kept for retry on a writable host', io.sync.state.pendingCount === 1);
    await srv.stop();
  }
  {
    const srv = createMockServer();
    const { baseURL } = await srv.start();
    srv.hooks.tornRead = (() => { let n = 2; return () => n-- > 0; })();   // two torn reads
    const io = newIO(baseURL);
    await io.saveSessions([{ id: 's1', title: 't', createdAt: 1, updatedAt: 1 }]);
    const sessions = (await io.loadSessions()).sessions;
    assert('load retries torn reads instead of reporting an empty library', sessions.length === 1 && sessions[0].id === 's1');
    await srv.stop();
  }

  // ------------------------------------------- strictly GET/PUT-only host

  section('strict GET/PUT-only host (no MKCOL, no DELETE, chat/ pre-created)');
  {
    const srv = createMockServer();          // dirs: /data and /data/chat pre-created
    srv.hooks.noMkcol = () => true;          // host cannot create collections
    srv.hooks.noDelete = () => true;         // host cannot reclaim space
    const { baseURL } = await srv.start();
    const io = newIO(baseURL);

    const probe = await io.probe();
    assert('the host is reachable', probe.ok === true, JSON.stringify(probe));

    const s1 = await io.saveSessions([
      { id: 'a1', title: 'A', createdAt: 1, updatedAt: 1 },
      { id: 'a2', title: 'B', createdAt: 2, updatedAt: 2 },
    ]);
    assert('writing the library works', s1.ok === true, s1.error && s1.error.message);
    const m1 = await io.saveMessages('a1', [
      { id: 'q1', role: 'user', content: '只支持 GET/PUT' },
      { id: 'r1', role: 'assistant', content: 'ok' },
    ]);
    assert('writing a conversation works', m1.ok === true, m1.error && m1.error.message);
    const back = await newIO(baseURL).loadMessages('a1');
    assert('another client reads the conversation back', back.length === 2 && back[0].content === '只支持 GET/PUT', JSON.stringify(back));
    const lib = await newIO(baseURL).loadSessions();
    assert('another client lists both conversations', lib.sessions.length === 2, JSON.stringify(lib.sessions.map((s) => s.id)));

    const del = await io.deleteSession('a2');     // DELETE answers 501 here: tombstones must carry it
    assert('deleting degrades to tombstones when DELETE is unavailable', del.ok === true, del.error && del.error.message);
    const after = (await newIO(baseURL).loadSessions()).sessions;
    assert('the deleted conversation disappears for every client', after.length === 1 && after[0].id === 'a1', JSON.stringify(after.map((s) => s.id)));
    assert('the tombstone is recorded in the manifest', (srv.read('index.json').deleted || []).some((d) => d.id === 'a2'));
    assert('no custom method reached the host', srv.methodsUsed().every((m) => ['GET', 'PUT', 'DELETE', 'MKCOL'].includes(m)), srv.methodsUsed().join(','));
    assert('no POST/PATCH/PROPFIND was used', !srv.methodsUsed().some((m) => ['POST', 'PATCH', 'PROPFIND'].includes(m)), srv.methodsUsed().join(','));
    assert('every request path is a contract path', srv.pathsUsed().every((p) => /^\/data\/(index\.json|config\.json|chat\/[A-Za-z0-9_-]+\.json)$/.test(p)), srv.pathsUsed().join(','));
    await srv.stop();
  }

  // ------------------------------------------------------- real generic server

  section('real generic HTTP server: rclone serve webdav (zero custom code)');
  const hasRclone = spawnSync('rclone', ['version'], { encoding: 'utf8' }).status === 0;
  if (!hasRclone) {
    skip('rclone end-to-end', 'rclone binary not on PATH');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flatchat-rclone-'));
    fs.mkdirSync(path.join(dir, 'data', 'chat'), { recursive: true });
    const port = await freePort();
    const proc = spawn('rclone', ['serve', 'webdav', dir, '--addr', `127.0.0.1:${port}`, '--config', '/dev/null', '--log-level', 'ERROR'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const baseURL = `http://127.0.0.1:${port}/data`;
    try {
      await waitForHost(baseURL, 8000);
      const io = newIO(baseURL, { settleRounds: 3, settleMs: 40 });
      const probe = await io.probe();
      assert('rclone: probe reaches the data root', probe.ok === true && probe.status === 404, JSON.stringify(probe));

      const sid = 'rclone' + Date.now().toString(36);
      const s1 = await io.saveSessions([{ id: sid, title: 'rclone 会话', createdAt: Date.now(), updatedAt: Date.now() }]);
      assert('rclone: session write succeeds (201 + text body ignored)', s1.ok === true, s1.error && s1.error.message);
      const s2 = await io.saveMessages(sid, [{ id: 'm1', role: 'user', content: '从零自定义代码的服务器读写', images: [] }]);
      assert('rclone: message write succeeds', s2.ok === true, s2.error && s2.error.message);
      assert('rclone: index.json on disk has the contract shape', JSON.parse(fs.readFileSync(path.join(dir, 'data', 'index.json'), 'utf8')).sessions.length === 1);
      const back = await newIO(baseURL).loadMessages(sid);
      assert('rclone: message reads back byte-identical', back.length === 1 && back[0].content === '从零自定义代码的服务器读写');

      // concurrent writers on a real host (measured 423 Locked / torn reads here)
      const WRITERS = 6, WRITES = 3;
      const runs = await Promise.all(Array.from({ length: WRITERS }, async (_, w) => {
        const wio = newIO(baseURL, { settleRounds: 3, settleMs: 50 });
        await wio.loadSessions();
        const local = await wio.loadMessages(sid);
        const out = [];
        for (let i = 0; i < WRITES; i++) {
          local.push({ id: 'r' + w + '_' + i, role: 'user', content: 'w' + w + '-' + i, createdAt: 100 + i, updatedAt: 100 + i });
          out.push(await wio.saveMessages(sid, local));
        }
        return out;
      }));
      assert('rclone: all concurrent writes report success', runs.flat().every((r) => r.ok), JSON.stringify(runs.flat().filter((r) => !r.ok).map((r) => r.error && r.error.message)));
      const finalMsgs = await newIO(baseURL).loadMessages(sid);
      assert(`rclone: all ${1 + WRITERS * WRITES} messages survive concurrency`, finalMsgs.length === 1 + WRITERS * WRITES, finalMsgs.length + '/' + (1 + WRITERS * WRITES));

      // Over-budget document on a real host: rclone has no body limit, so this
      // exercises the proactive §12 path (>512 KiB target) rather than 413.
      const dataUrl = 'data:image/png;base64,' + Buffer.from('y'.repeat(600000)).toString('base64');
      const big = await io.saveMessages(sid, finalMsgs.concat([{ id: 'img1', role: 'user', content: 'pic', images: [dataUrl], createdAt: 999, updatedAt: 999 }]));
      assert('rclone: an over-budget document is accepted after externalising the image', big.ok === true, big.error && big.error.message);
      const blobDir = path.join(dir, 'data', 'chat', sid + '.blob');
      assert('rclone: the image landed in chat/<id>.blob/<sha>.png', fs.existsSync(blobDir) && fs.readdirSync(blobDir).some((f) => /^[0-9a-f]{64}\.png$/.test(f)), fs.existsSync(blobDir) ? fs.readdirSync(blobDir).join(',') : 'missing dir');
      const docOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'chat', sid + '.json'), 'utf8'));
      const storedImg = docOnDisk.messages.find((m) => m.id === 'img1').images[0];
      assert('rclone: the document now stores a relative blob path, not base64', /^chat\/[A-Za-z0-9_-]+\.blob\/[0-9a-f]{64}\.png$/.test(storedImg), storedImg.slice(0, 40));
      assert('rclone: the stored document is back under the 512 KiB target', fs.statSync(path.join(dir, 'data', 'chat', sid + '.json')).size < M.DOC_TARGET_BYTES, fs.statSync(path.join(dir, 'data', 'chat', sid + '.json')).size + ' bytes');
    } finally {
      proc.kill('SIGTERM');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed, ${skipped} skipped ===`);
  process.exit(failed > 0 ? 1 : 0);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHost(baseURL, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(baseURL + '/index.json');
      return true;
    } catch (e) { await sleep(120); }
  }
  throw new Error('host did not come up: ' + baseURL);
}

main().catch((err) => { console.error(err); process.exit(1); });
