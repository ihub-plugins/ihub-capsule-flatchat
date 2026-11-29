/*
 * App-wiring test: does index.html actually use the contract store, and does
 * the storage layer stay free of custom server endpoints?
 *
 * Runs the real page in jsdom (same harness style as test.js), boots it in
 * server mode against the mock HTTP host and drives the page's own ServerIO /
 * IO objects. Also asserts that src/server-store.js is inlined verbatim.
 *
 *   node test/app-wiring.test.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { marked } = require('marked');
const { createMockServer } = require('./mock-http-server.js');

const ROOT = path.join(__dirname, '..');
const INDEX = path.join(ROOT, 'index.html');
const SOURCE = path.join(ROOT, 'src', 'server-store.js');
const START = '/* INLINE-START src/server-store.js */';
const END = '/* INLINE-END src/server-store.js */';

let passed = 0, failed = 0;
function assert(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name); if (detail !== undefined) console.log('    ' + detail); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

const html = fs.readFileSync(INDEX, 'utf8');
const source = fs.readFileSync(SOURCE, 'utf8');

async function main() {
  section('single source of truth is inlined into index.html');
  const startIdx = html.indexOf(START);
  const endIdx = html.indexOf(END);
  assert('inline markers exist', startIdx !== -1 && endIdx > startIdx);
  assert('the inlined store is byte-identical to src/server-store.js', html.slice(startIdx + START.length, endIdx).trim() === source.trim(), 'run `node scripts/inline-store.js`');
  assert('the store is inlined before the app script', startIdx < html.indexOf('<script>\n(function()'));

  section('no custom server endpoints / non-standard methods remain');
  // Extract the app IIFE body explicitly (no brittle regex): the app script is
  // the last <script> block and is wrapped in `(function() { ... })();`.
  const APP_START = '<script>\n(function() {';
  const appStart = html.indexOf(APP_START);
  const appBodyStart = appStart + APP_START.length;
  const appBodyEnd = html.lastIndexOf('})();');
  const body = html.slice(appBodyStart, appBodyEnd);
  assert('the app script block was found', appStart !== -1 && appBodyEnd > appBodyStart && body.length > 50000, 'body length ' + body.length);
  const storageCode = body.slice(body.indexOf('// ==================== IO Layer'), body.indexOf('// ==================== Utils'));
  const serverCode = storageCode.slice(storageCode.indexOf('function detectDataRoot'));
  const code = serverCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  // The only permitted mention of the legacy path is the URL-migration shim
  // (written as a regex literal, hence the optional backslash).
  const LEGACY = /api\\?\/v1/;
  const ndrStart = code.indexOf('function normalizeDataRoot');
  const ndrEnd = code.indexOf('\n}', ndrStart);
  assert('the legacy-URL migration shim exists', ndrStart !== -1 && LEGACY.test(code.slice(ndrStart, ndrEnd)), 'found at ' + ndrStart);
  assert('no /api/v1 endpoint anywhere outside that migration shim', !LEGACY.test(code.slice(0, ndrStart) + code.slice(ndrEnd)));
  assert('the server layer contains no /health endpoint', !/['"`]\/health/.test(code));
  assert('the server layer never sends POST/PATCH/PROPFIND', !/\b(POST|PATCH|PROPFIND)\b/.test(code));
  assert('the server layer never uses OPTIONS/PROPFIND for probing', !/method:\s*['"](OPTIONS|PROPFIND)['"]/.test(code));
  assert('the server layer has no empty catch block (no silent failure)', !/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(code));
  assert('server read failures are reported, not silently emptied', /reportSyncFailure\(err\)/.test(code));

  section('the page boots in server mode against a generic host');
  const srv = createMockServer();
  const { baseURL } = await srv.start();
  srv.seed('config.json', { apiFormat: 'ollama', endpoint: '', model: 'qwen3:8b' });
  srv.seed('index.json', { schemaVersion: 1, updatedAt: 5, sessions: [{ id: 'seed1', title: '服务器会话', createdAt: 1, updatedAt: 5 }], deleted: [] });

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    beforeParse(window) {
      window.matchMedia = (query) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } });
      window.fetch = (url, init) => fetch(url, init);
      if (typeof window.TextEncoder !== 'function') window.TextEncoder = TextEncoder;
      if (typeof window.requestAnimationFrame !== 'function') window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
      window.localStorage.setItem('flatchat_storageMode', JSON.stringify('server'));
      window.localStorage.setItem('flatchat_serverURL', JSON.stringify(baseURL));
      window.localStorage.setItem('flatchat_serverManualURL', JSON.stringify(true));
      window.localStorage.setItem('flatchat_serverAuthType', JSON.stringify('none'));
      window.localStorage.setItem('flatchat_lang', 'zh-CN');
    }
  });
  const win = dom.window;
  win.marked = marked;

  assert('the inlined store is available to the page', typeof win.FlatChatServerStore === 'object' && typeof win.FlatChatServerStore.createServerIO === 'function');

  // Re-evaluate the app body so its internals are reachable from the test
  // (same technique as test.js); this is the code that ships.
  win.eval(`
    window.__test = {};
    (function() {
      ${body}
      window.__test.ServerIO = ServerIO;
      window.__test.IO = IO;
      window.__test.state = state;
      window.__test.detectDataRoot = detectDataRoot;
      window.__test.normalizeDataRoot = normalizeDataRoot;
      window.__test.syncErrorMessage = syncErrorMessage;
      window.__test.openSettings = openSettings;
      window.__test.updateStorageBadge = updateStorageBadge;
    })();
  `);
  const T = win.__test;
  await new Promise((r) => setTimeout(r, 300));   // let init() finish its round-trips

  section('data root handling');
  assert('detectDataRoot() points at ./.flatchat/ next to index.html', T.detectDataRoot() === 'http://localhost/.flatchat', T.detectDataRoot());
  assert('a manual data root is normalised (trailing slash)', T.normalizeDataRoot('https://h/dir/.flatchat/') === 'https://h/dir/.flatchat');
  assert('a legacy custom endpoint is migrated to the data root', T.normalizeDataRoot('https://h/api/v1') === 'https://h/.flatchat');
  assert('an empty value falls back to auto-detection', T.normalizeDataRoot('') === 'http://localhost/.flatchat');

  section('the page reads the library through the contract endpoints');
  const paths = srv.pathsUsed();
  assert('the page requested <root>/index.json', paths.includes('/data/index.json'), paths.join(','));
  assert('the page requested <root>/config.json', paths.includes('/data/config.json'), paths.join(','));
  assert('only contract paths were requested', paths.every((p) => /^\/data\/(index\.json|config\.json|chat\/[A-Za-z0-9_-]+\.json)$/.test(p)), paths.join(','));
  assert('only GET/PUT/DELETE were used', srv.methodsUsed().every((m) => ['GET', 'PUT', 'DELETE'].includes(m)), srv.methodsUsed().join(','));
  assert('the seeded server session was loaded into the app state', T.state.sessions.some((s) => s.id === 'seed1'), JSON.stringify(T.state.sessions.map((s) => s.id)));

  section('the page writes through the contract store');
  const before = srv.requests.length;
  const write = await T.ServerIO.saveSessions([{ id: 'seed1', title: '服务器会话', createdAt: 1, updatedAt: 5 }, { id: 'new1', title: '新会话', createdAt: 9, updatedAt: 9 }]);
  assert('ServerIO.saveSessions() succeeds', write.ok === true, JSON.stringify(write.error && write.error.message));
  const puts = srv.requests.slice(before).filter((r) => r.method === 'PUT');
  assert('it issued exactly one PUT to index.json', puts.length === 1 && puts[0].path === '/data/index.json', JSON.stringify(puts.map((p) => p.path)));
  const written = JSON.parse(puts[0].body);
  assert('the PUT body is a contract manifest (no {sessions:[...]} wrapper)', Array.isArray(written.sessions) && written.schemaVersion === 1 && Array.isArray(written.deleted));
  assert('no Authorization header is sent when auth is "none"', puts[0].headers['authorization'] === undefined);
  assert('the write is visible to a later read', (await T.ServerIO.loadSessions()).length === 2);

  const msgs = await T.ServerIO.saveMessages('new1', [{ id: 'm1', role: 'user', content: '你好', reasoning: 'internal' }]);
  assert('ServerIO.saveMessages() succeeds', msgs.ok === true, JSON.stringify(msgs.error && msgs.error.message));
  const chatPut = srv.requests.filter((r) => r.method === 'PUT' && r.path === '/data/chat/new1.json').pop();
  const chatDoc = JSON.parse(chatPut.body);
  assert('the chat document is a contract document', chatDoc.sessionId === 'new1' && chatDoc.schemaVersion === 1 && Array.isArray(chatDoc.deleted));
  assert('messages carry createdAt/updatedAt for merge arbitration', typeof chatDoc.messages[0].createdAt === 'number' && typeof chatDoc.messages[0].updatedAt === 'number');
  assert('reasoning is not persisted', chatDoc.messages[0].reasoning === undefined);

  section('sync failures are visible in the UI');
  srv.hooks.readOnlyHost = () => true;
  const failedWrite = await T.ServerIO.saveSessions([{ id: 'seed1', title: '服务器会话', createdAt: 1, updatedAt: 5 }, { id: 'new1', title: 'x', createdAt: 9, updatedAt: 9 }]);
  assert('a rejected write is reported to the caller', failedWrite.ok === false && failedWrite.error.kind === 'method-unsupported');
  assert('the pending change is kept, not dropped', T.state.syncState.pendingCount === 1, JSON.stringify(T.state.syncState));
  const badge = win.document.querySelector('#storage-badge');
  assert('the storage badge switches to the error state', /sync-error/.test(badge.className), badge.className);
  assert('the badge names the reason for the user', /PUT/.test(badge.title), badge.title);
  srv.hooks.readOnlyHost = null;
  const retry = await T.ServerIO.retry();
  assert('retry after the host becomes writable succeeds', retry.ok === true, JSON.stringify(retry.state));
  assert('the badge returns to normal', !/sync-error/.test(win.document.querySelector('#storage-badge').className));

  section('the IO facade never turns a server error into "empty data"');
  const ioRes = await T.IO.loadSessions();
  assert('IO.loadSessions returns the real library', ioRes.length >= 2, JSON.stringify(ioRes.map((s) => s.id)));

  section('the settings modal exposes exactly the contract knobs');
  T.openSettings();
  const urlField = win.document.querySelector('#cfg-server-url');
  const authField = win.document.querySelector('#cfg-server-auth');
  const tokenField = win.document.querySelector('#cfg-server-token');
  assert('the data-root field shows the configured root', urlField.value === T.state.serverURL, urlField.value);
  win.document.querySelector('#btn-detect-url').click();
  assert('re-detect restores the auto-detected root', win.document.querySelector('#cfg-server-url').value === 'http://localhost/.flatchat', win.document.querySelector('#cfg-server-url').value);
  assert('re-detect drops the manual-URL flag', T.state.serverManualURL === false, String(T.state.serverManualURL));
  assert('the auth select offers none/bearer/basic', authField && authField.options.length === 3, authField ? String(authField.options.length) : 'missing');
  assert('the auth select shows the current mode', authField.value === 'none', authField.value);
  assert('the credential field is separate from the data root', tokenField && tokenField.value === '');
  const hintText = win.document.querySelector('#server-config').textContent;
  assert('the modal says a plain GET/PUT host is enough', /GET\/PUT/.test(hintText));
  assert('the modal promises credentials stay local', /凭据只保存在本机浏览器/.test(hintText));
  win.document.querySelector('#settings-cancel').click();

  section('local and offline modes are untouched');
  T.state.storageMode = 'cache';
  await T.IO.saveSessions([{ id: 'local1', title: '本地', createdAt: 1, updatedAt: 1 }]);
  assert('cache mode persists to localStorage', (JSON.parse(win.localStorage.getItem('flatchat_sessions')) || []).some((s) => s.id === 'local1'));
  assert('cache mode needs no server', srv.requests.filter((r) => r.method === 'PUT').every((r) => r.path !== '/data/chat/local1.json'));
  T.state.storageMode = 'privacy';
  const snapshot = win.localStorage.getItem('flatchat_sessions');
  await T.IO.saveSessions([{ id: 'ghost', title: 'x', createdAt: 2, updatedAt: 2 }]);
  assert('privacy mode writes nothing anywhere', win.localStorage.getItem('flatchat_sessions') === snapshot);
  assert('privacy mode reads a fresh empty library', (await T.IO.loadSessions()).length === 0);

  await srv.stop();
  dom.window.close();
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
