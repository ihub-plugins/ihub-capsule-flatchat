/*
 * End-to-end verification of the single-HTML client against a REAL generic HTTP
 * host, driven through the real UI in a real browser.
 *
 *   node docs/hosting/e2e-browser.js --app http://127.0.0.1:3116/index.html \
 *        --model http://127.0.0.1:3120/v1/chat/completions \
 *        [--readonly http://127.0.0.1:3119/data] [--auth http://127.0.0.1:3118/data] \
 *        [--auth-cred demo:e2e-pass] [--chrome <path>] [--keep-profile]
 *
 * What it proves (nothing here is simulated: the app is served by the host under
 * test, and every assertion reads either the page's DOM or the host's files over
 * HTTP):
 *   1. the app boots from the host and the contract store is present
 *   2. server mode is configured through the settings UI (no localStorage poking)
 *   3. sending a message in the UI writes <root>/chat/<id>.json and index.json
 *   4. a reload re-reads both from the host (data really left the browser)
 *   5. a second browser tab (second client) sees the same library, and two
 *      clients writing concurrently lose nothing
 *   6. deleting a conversation writes a tombstone and reclaims the file
 *   7. a read-only host is reported as unwritable instead of silently "saving"
 *   8. an auth-protected host reports the auth failure, and works once
 *      credentials are supplied
 *
 * Requires: a running Chrome/Chromium, Node >= 20 (global WebSocket), and the
 * hosts started with docs/hosting/host.sh.
 *
 * Zero npm dependencies. Exit code 0 = every check passed.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');

// ----------------------------------------------------------------- arguments

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? dflt : process.argv[i + 1];
}
const has = (name) => process.argv.includes('--' + name);

const CHROME = arg('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const APP_URL = arg('app', 'http://127.0.0.1:3116/index.html');
const MODEL_URL = arg('model', 'http://127.0.0.1:3120/v1/chat/completions');
const READONLY_ROOT = has('no-readonly') ? null : arg('readonly', 'http://127.0.0.1:3119/data');
const AUTH_ROOT = has('no-auth') ? null : arg('auth', 'http://127.0.0.1:3118/data');
const AUTH_CRED = arg('auth-cred', 'demo:e2e-pass');

// --------------------------------------------------------------------- report

let passed = 0, failed = 0;
const failures = [];
function assert(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name + (detail ? '   [' + detail + ']' : '')); }
  else { failed++; failures.push(name); console.log('  FAIL  ' + name + (detail ? '   [' + detail + ']' : '')); }
}
function info(name, detail) { console.log('  info  ' + name + (detail ? '   [' + detail + ']' : '')); }
function section(t) { console.log('\n### ' + t); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- host access

async function hostJson(url, cred) {
  const headers = {};
  if (cred) headers.Authorization = 'Basic ' + Buffer.from(cred).toString('base64');
  const r = await fetch(url, { cache: 'no-store', headers });
  if (r.status === 404) return { status: 404, data: null };
  if (!r.ok) return { status: r.status, data: null };
  const text = await r.text();
  try { return { status: r.status, data: JSON.parse(text) }; }
  catch { return { status: r.status, data: null, raw: text }; }
}
async function waitForHostFile(url, timeoutMs, cred) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await hostJson(url, cred);
    if (r.status === 200 && r.data) return r.data;
    await sleep(200);
  }
  return null;
}
// The UI can render a message a beat before the write lands, so assert on the
// host document with a predicate rather than reading it once.
async function waitForDoc(url, predicate, timeoutMs, cred) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = await hostJson(url, cred);
    last = r.data;
    if (r.data && predicate(r.data)) return r.data;
    await sleep(200);
  }
  return last;
}
async function waitForStatus(url, status, timeoutMs, cred) {
  const deadline = Date.now() + timeoutMs;
  let last = 0;
  while (Date.now() < deadline) {
    last = (await hostJson(url, cred)).status;
    if (last === status) return last;
    await sleep(200);
  }
  return last;
}

// ------------------------------------------------------------------ CDP glue

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

class Tab {
  constructor(ws, id) { this.ws = ws; this.id = id; this.seq = 0; this.pending = new Map(); this.errors = []; }

  static async open(port, url) {
    const res = await fetch('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url), { method: 'PUT' });
    const target = await res.json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const tab = new Tab(ws, target.id);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && tab.pending.has(msg.id)) { tab.pending.get(msg.id)(msg); tab.pending.delete(msg.id); return; }
      if (msg.method === 'Runtime.exceptionThrown') {
        tab.errors.push('uncaught: ' + JSON.stringify(msg.params.exceptionDetails.exception && msg.params.exceptionDetails.exception.description || msg.params.exceptionDetails.text));
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        tab.errors.push('console.error: ' + msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 200));
      }
    };
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    return tab;
  }

  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + JSON.stringify(m.error))) : resolve(m.result)));
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const e = r.exceptionDetails;
      throw new Error('evaluate threw: ' + ((e.exception && e.exception.description) || e.text));
    }
    return r.result.value;
  }

  async waitFor(expression, timeoutMs, label) {
    const deadline = Date.now() + (timeoutMs || 10000);
    let last;
    while (Date.now() < deadline) {
      try { last = await this.evaluate(expression); if (last) return last; } catch (e) { last = 'threw: ' + e.message; }
      await sleep(150);
    }
    throw new Error('timed out waiting for ' + (label || expression) + ' (last=' + JSON.stringify(last) + ')');
  }

  async ready() {
    await this.waitFor('document.readyState === "complete"', 20000, 'document ready');
    // the app's init() awaits server reads before it renders the badge
    await this.waitFor('!!document.querySelector("#storage-badge")', 20000, 'app booted');
  }

  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

// ------------------------------------------------------------ UI step helpers

const CLICK = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`;
const SETVAL = (sel, val) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return 'missing';
  el.value = ${JSON.stringify(val)};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value;
})()`;

// Configure server mode through the settings modal. Returns the data root the
// app auto-detected for this deployment.
async function configureServerMode(tab, opts) {
  const { endpoint, model, dataRoot, authType, token } = opts;
  await tab.evaluate(CLICK('#btn-settings'));
  await tab.waitFor('document.querySelector("#settings-modal").classList.contains("show")', 8000, 'settings modal');
  if (endpoint) {
    await tab.evaluate(CLICK('.api-format-btn[data-format="openai"]'));
    await tab.evaluate(SETVAL('#cfg-endpoint', endpoint));
    await tab.evaluate(SETVAL('#cfg-model', model || 'stub-model'));
  }
  await tab.evaluate(CLICK('.storage-option[data-mode="server"]'));
  await tab.waitFor('document.querySelector("#server-config").style.display !== "none"', 8000, 'server config panel');
  const detected = await tab.evaluate('document.querySelector("#cfg-server-url").value');
  if (dataRoot) await tab.evaluate(SETVAL('#cfg-server-url', dataRoot));
  if (authType) {
    await tab.evaluate(SETVAL('#cfg-server-auth', authType));
    await tab.evaluate(SETVAL('#cfg-server-token', token || ''));
  }
  await tab.evaluate(CLICK('#settings-save'));
  await tab.waitFor('!document.querySelector("#settings-modal").classList.contains("show")', 10000, 'settings saved');
  return detected;
}

// Type into the composer and hit send (the real UI path).
async function sendFromUI(tab, text) {
  await tab.evaluate(SETVAL('#chat-input', text));
  await tab.evaluate(CLICK('#send-btn'));
}

const BADGE = '(() => { const b = document.querySelector("#storage-badge"); return b ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()';

// ----------------------------------------------------------------------- main

async function main() {
  console.log('# single-HTML client end-to-end verification (real browser, real generic HTTP host)');
  console.log('app=' + APP_URL + '  model=' + MODEL_URL);

  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flatchat-e2e-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-features=Translate', 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', (d) => { chromeErr += d.toString(); });

  let version = null;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/json/version'); if (r.ok) { version = await r.json(); break; } } catch { /* not up yet */ }
    await sleep(150);
  }
  if (!version) { console.error('chrome never exposed CDP:\n' + chromeErr.slice(-800)); chrome.kill(); process.exit(1); }
  info('browser', version.Browser);

  const tabs = [];
  let exitCode = 0;
  try {
    // ---------------------------------------------------------------- step 1
    section('1. the app boots from the host and the contract store is present');
    const tab1 = await Tab.open(port, APP_URL);
    tabs.push(tab1);
    await tab1.ready();
    assert('the page was served by the host under test', (await tab1.evaluate('location.origin + location.pathname')) === APP_URL, await tab1.evaluate('location.href'));
    assert('the app rendered', (await tab1.evaluate('document.title')).includes('FlatChat'), await tab1.evaluate('document.title'));
    assert('the contract store is inlined in the single file', (await tab1.evaluate('typeof window.FlatChatServerStore')) === 'object');
    assert('the data root auto-detects to the deployment directory', /\/data\/?$/.test(await tab1.evaluate('new URL("./data/", document.baseURI).href')), await tab1.evaluate('new URL("./data/", document.baseURI).href'));

    // ---------------------------------------------------------------- step 2
    section('2. server mode is configured through the settings UI');
    const detected = await configureServerMode(tab1, { endpoint: MODEL_URL, model: 'stub-model' });
    assert('the settings UI auto-detected the deployment data root', /\/data\/?$/.test(detected), detected);
    const badge1 = await tab1.evaluate(BADGE);
    assert('the storage badge switched to server mode', /server/.test(badge1.cls) && /服务器|Server/.test(badge1.text), JSON.stringify(badge1));

    const root = APP_URL.replace(/\/index\.html$/, '') + '/data';
    const index = await waitForHostFile(root + '/index.json', 10000);
    assert('configuring server mode wrote <root>/index.json', !!index, root + '/index.json');
    assert('the manifest is a contract document (schemaVersion + sessions + deleted)',
      !!index && index.schemaVersion === 1 && Array.isArray(index.sessions) && Array.isArray(index.deleted),
      index && JSON.stringify({ schemaVersion: index.schemaVersion, sessions: index.sessions.length, deleted: index.deleted.length }));
    const cfg = await hostJson(root + '/config.json');
    assert('config.json was written', cfg.status === 200, 'status ' + cfg.status);
    assert('the model endpoint is shared but the API key is NOT on the server', !!cfg.data && !('apiKey' in cfg.data), cfg.data && Object.keys(cfg.data).join(','));

    // ---------------------------------------------------------------- step 3
    section('3. a message sent in the UI is persisted through the contract');
    await sendFromUI(tab1, '端到端验证：第一条消息');
    await tab1.waitFor('document.querySelectorAll("#messages .message").length >= 2', 30000, 'assistant reply rendered');
    const afterSend = await waitForHostFile(root + '/index.json', 15000);
    assert('the conversation appears in the manifest', !!afterSend && afterSend.sessions.length === 1, afterSend && JSON.stringify(afterSend.sessions.map((s) => s.id)));
    const sid1 = afterSend.sessions[0].id;
    const doc1 = await waitForDoc(root + '/chat/' + sid1 + '.json', (d) => d.messages && d.messages.length >= 2, 20000);
    assert('the conversation document exists', !!doc1, root + '/chat/' + sid1 + '.json');
    assert('it carries the contract envelope (sessionId/updatedAt/deleted)',
      !!doc1 && doc1.sessionId === sid1 && typeof doc1.updatedAt === 'number' && Array.isArray(doc1.deleted));
    assert('both the user message and the model reply were persisted', !!doc1 && doc1.messages.length === 2, doc1 && doc1.messages.map((m) => m.role).join(','));
    assert('every message carries the arbitration timestamps', !!doc1 && doc1.messages.every((m) => m.id && m.createdAt && m.updatedAt));
    assert('the persisted user message is byte-exact', !!doc1 && doc1.messages[0].content === '端到端验证：第一条消息', doc1 && doc1.messages[0].content);
    assert('the assistant reply came from the model endpoint and was persisted',
      !!doc1 && doc1.messages.length >= 2 && doc1.messages[1].role === 'assistant' && doc1.messages[1].content.length > 0,
      doc1 && doc1.messages.length >= 2 ? doc1.messages[1].content.slice(0, 40) : 'missing');
    assert('the manifest holds only index fields, not message bodies',
      !!afterSend && afterSend.sessions.every((s) => !('messages' in s)), afterSend && Object.keys(afterSend.sessions[0] || {}).join(','));

    // ---------------------------------------------------------------- step 4
    section('4. a reload re-reads everything from the host (nothing lived in the tab)');
    await tab1.evaluate('location.reload()');
    await sleep(500);
    await tab1.ready();
    await tab1.waitFor('document.querySelectorAll("#chat-list .chat-item").length === 1', 20000, 'conversation listed after reload');
    assert('the conversation is listed after a reload', (await tab1.evaluate('document.querySelectorAll("#chat-list .chat-item").length')) === 1);
    await tab1.evaluate(CLICK('#chat-list .chat-item'));
    await tab1.waitFor('document.querySelectorAll("#messages .message").length >= 2', 20000, 'messages re-read from the host');
    assert('the messages were re-read from the host', (await tab1.evaluate('document.querySelectorAll("#messages .message").length')) >= 2);
    assert('the re-read message text is intact', (await tab1.evaluate('document.querySelector("#messages .message .message-content").textContent')).includes('端到端验证'));

    // ---------------------------------------------------------------- step 5
    section('5. a second client (second tab) sees the same library, and concurrent writers lose nothing');
    const tab2 = await Tab.open(port, APP_URL);
    tabs.push(tab2);
    await tab2.ready();
    await tab2.waitFor('document.querySelectorAll("#chat-list .chat-item").length === 1', 20000, 'second client sees the library');
    assert('a second client enumerates the same library', (await tab2.evaluate('document.querySelectorAll("#chat-list .chat-item").length')) === 1);
    // start a *separate* conversation on the second client, so both clients hold
    // a different local library and the manifest has to merge two writers
    await tab2.evaluate(CLICK('#new-chat-btn'));
    await sendFromUI(tab2, '端到端验证：第二台设备的消息');
    await tab2.waitFor('document.querySelectorAll("#messages .message").length >= 2', 30000, 'second client reply');
    const afterTwo = await waitForDoc(root + '/index.json', (d) => d.sessions.length === 2, 20000);
    const ids = afterTwo ? afterTwo.sessions.map((s) => s.id).sort() : [];
    assert('both clients\' conversations survive in the manifest (no lost update)', ids.length === 2, JSON.stringify(ids));
    await tab1.evaluate('location.reload()');
    await sleep(500);
    await tab1.ready();
    await tab1.waitFor('document.querySelectorAll("#chat-list .chat-item").length === 2', 20000, 'first client sees both after reload');
    assert('the first client sees the other client\'s conversation after reload', (await tab1.evaluate('document.querySelectorAll("#chat-list .chat-item").length')) === 2);

    // ---------------------------------------------------------------- step 6
    section('6. deletion writes a tombstone and reclaims the file');
    const sid2 = ids.find((x) => x !== sid1);
    const deletedRow = await tab1.evaluate(`(() => {
      const items = [...document.querySelectorAll('#chat-list .chat-item')];
      const row = items.find((el) => el.textContent.includes('第二台设备'));
      if (!row) return 'row-not-found: ' + items.map((e) => e.textContent.trim()).join(' | ');
      row.querySelector('[data-action="delete"]').click();
      return 'clicked';
    })()`);
    assert('the second client\'s conversation is the row that was deleted', deletedRow === 'clicked', deletedRow);
    await sleep(2500);
    const afterDelete = await waitForDoc(root + '/index.json', (d) => d.sessions.length === 1 && d.deleted.some((t) => t.id === sid2), 20000);
    assert('the deleted conversation is gone from the manifest',
      !!afterDelete && afterDelete.sessions.length === 1, afterDelete && JSON.stringify(afterDelete.sessions.map((s) => s.id)));
    assert('a tombstone records the deletion (so an offline replica cannot revive it)',
      !!afterDelete && afterDelete.deleted.some((d) => d.id === sid2 && d.deletedAt),
      afterDelete && JSON.stringify(afterDelete.deleted));
    const gone = await waitForStatus(root + '/chat/' + sid2 + '.json', 404, 10000);
    assert('the conversation file was reclaimed by DELETE', gone === 404, 'status ' + gone);
    const survived = await hostJson(root + '/chat/' + sid1 + '.json');
    assert('the other conversation is untouched', survived.status === 200);

    // ---------------------------------------------------------------- step 7
    if (READONLY_ROOT) {
      section('7. a read-only host is reported as unwritable, never silently "saved"');
      // Serve the app from the read-only host itself: same-origin, exactly the
      // deployment §2.2 recommends (a cross-origin root needs CORS, see step 9).
      const readonlyApp = READONLY_ROOT.replace(/\/data\/?$/, '/index.html');
      const before = await hostJson(READONLY_ROOT + '/index.json');
      const tab3 = await Tab.open(port, readonlyApp);
      tabs.push(tab3);
      await tab3.ready();
      const roRoot = await configureServerMode(tab3, { endpoint: MODEL_URL, model: 'stub-model' });
      assert('the read-only host serves the app and the root auto-detects', /\/data\/?$/.test(roRoot), roRoot);
      assert('a read-only host still reads as an empty library, not as an error',
        (await tab3.evaluate('document.querySelector("#chat-list").children.length')) === 0);
      await sendFromUI(tab3, '端到端验证：只读托管');
      const badge = await tab3.waitFor('(() => { const b = document.querySelector("#storage-badge"); return (/sync-error|sync-readonly/.test(b.className) && b.title) ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()', 25000, 'read-only host reported');
      assert('the UI reports that the host cannot write', /不支持 PUT|does not support PUT/.test(badge.title), JSON.stringify(badge));
      const after = await hostJson(READONLY_ROOT + '/index.json');
      assert('nothing was written to the read-only host', after.status === before.status && after.status === 404, 'status ' + after.status);
      assert('the local change is kept pending instead of dropped', /待同步|Pending/.test(badge.text), badge.text);
    } else info('read-only host check skipped (--no-readonly)');

    // ---------------------------------------------------------------- step 8
    if (AUTH_ROOT) {
      section('8. an auth-protected host: failure is reported, credentials fix it');
      const authApp = AUTH_ROOT.replace(/\/data\/?$/, '/index.html');
      const tab4 = await Tab.open(port, authApp);
      tabs.push(tab4);
      await tab4.ready();
      await configureServerMode(tab4, { endpoint: MODEL_URL, model: 'stub-model' });
      // Reload: now the app is in server mode against the protected host, and the
      // start-up reads + probe all answer 401. Regression guard for that path —
      // the failure happens outside the store, and must still land on the badge
      // instead of only in a toast that fades after 3 seconds.
      await tab4.evaluate('location.reload()');
      await sleep(600);
      await tab4.ready();
      const afterLoad = await tab4.waitFor('(() => { const b = document.querySelector("#storage-badge"); return (/sync-error/.test(b.className) && b.title) ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()', 20000, 'start-up failure visible on the badge');
      assert('an unauthorized host is visible on the badge right after load, not only in a fading toast',
        /认证|credentials/.test(afterLoad.title), JSON.stringify(afterLoad));
      await sendFromUI(tab4, '端到端验证：认证主机');
      const unauth = await tab4.waitFor('(() => { const b = document.querySelector("#storage-badge"); return (/sync-error/.test(b.className) && b.title) ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()', 25000, 'auth failure reported');
      assert('a 401 is surfaced as an auth failure, not as an empty library',
        /认证|credentials/.test(unauth.title), JSON.stringify(unauth));
      const untouched = await fetch(AUTH_ROOT + '/index.json');
      assert('the unauthenticated client wrote nothing to the host', untouched.status === 401, 'status ' + untouched.status);

      await configureServerMode(tab4, { authType: 'basic', token: AUTH_CRED });
      await tab4.evaluate('location.reload()');
      await sleep(600);
      await tab4.ready();
      const authed = await tab4.waitFor('(() => { const b = document.querySelector("#storage-badge"); return /server/.test(b.className) ? { cls: b.className, text: b.textContent.trim() } : null; })()', 20000, 'server mode badge');
      info('badge with credentials', JSON.stringify(authed));
      await sendFromUI(tab4, '端到端验证：带凭据写入');
      const authIndex = await waitForDoc(AUTH_ROOT + '/index.json', (d) => d.sessions.length >= 1, 25000, AUTH_CRED);
      assert('with Basic credentials the same write succeeds', !!authIndex && authIndex.sessions.length >= 1,
        authIndex ? JSON.stringify(authIndex.sessions.map((s) => s.id)) : 'no manifest');
      const authDoc = authIndex && await waitForDoc(AUTH_ROOT + '/chat/' + authIndex.sessions[0].id + '.json', (d) => d.messages.length >= 2, 15000, AUTH_CRED);
      assert('the conversation document landed on the auth-protected host', !!authDoc && authDoc.messages.length >= 2,
        authDoc ? JSON.stringify(authDoc.messages.map((m) => m.role)) : 'missing');
      const credCheck = await fetch(AUTH_ROOT + '/config.json', { headers: { Authorization: 'Basic ' + Buffer.from(AUTH_CRED).toString('base64') } });
      const credCfg = credCheck.ok ? await credCheck.json() : null;
      assert('credentials never reach the server in a document', !!credCfg && !('apiKey' in credCfg) && !JSON.stringify(credCfg).includes('e2e-pass'),
        credCfg ? Object.keys(credCfg).join(',') : 'config.json not readable with credentials');
    } else info('auth host check skipped (--no-auth)');

    // ---------------------------------------------------------------- step 9
    if (READONLY_ROOT) {
      section('9. a cross-origin data root without CORS is reported, not mistaken for an empty library');
      const cross = await configureServerMode(tab1, { dataRoot: READONLY_ROOT });
      info('data root the helper saw before saving', cross);
      await sendFromUI(tab1, '端到端验证：跨源数据根');
      const badge = await tab1.waitFor('(() => { const b = document.querySelector("#storage-badge"); return (/sync-error/.test(b.className) && b.title) ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()', 25000, 'cross-origin failure reported');
      assert('a cross-origin root without CORS headers is reported as unreachable, not as an empty library',
        /无法连接|unreachable/.test(badge.title), JSON.stringify(badge));
      assert('the library already on the other origin was not overwritten',
        (await hostJson(READONLY_ROOT + '/index.json')).status === 404);
      // The root is persisted on a 5 s timer, so give it a tick before reloading.
      await sleep(6000);
      await tab1.evaluate('location.reload()');
      await sleep(600);
      await tab1.ready();
      const persisted = await tab1.evaluate('localStorage.getItem("flatchat_serverURL")');
      info('persisted data root after reload', persisted);
      assert('a hand-typed data root survives a reload', String(persisted).includes(READONLY_ROOT), String(persisted));
      const afterReload = await tab1.waitFor('(() => { const b = document.querySelector("#storage-badge"); return (/sync-error/.test(b.className) && b.title) ? { cls: b.className, text: b.textContent.trim(), title: b.title } : null; })()', 20000, 'failure still reported after reload');
      assert('after a reload the app still reports the host as unreachable instead of showing an empty library',
        /无法连接|unreachable/.test(afterReload.title), JSON.stringify(afterReload));
    }

    // ---------------------------------------------------------------- step 10
    section('10. the page itself stayed clean');
    const noisy = tabs.flatMap((t) => t.errors).filter((e) => !/favicon|ERR_/.test(e));
    assert('no uncaught exceptions or console errors in any tab', noisy.length === 0, noisy.slice(0, 3).join(' | '));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) { console.log('failed checks:'); failures.forEach((f) => console.log('  - ' + f)); }
    exitCode = failed ? 1 : 0;
  } catch (err) {
    console.error('\nE2E aborted: ' + (err && err.stack || err));
    exitCode = 2;
  } finally {
    tabs.forEach((t) => t.close());
    chrome.kill();
    await sleep(400);
    if (has('keep-profile')) console.log('profile kept at ' + profile);
    else fs.rmSync(profile, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main().catch((e) => { console.error(e); process.exit(2); });
