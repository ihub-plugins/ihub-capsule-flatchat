/*
 * FlatChat server-mode storage core — standard GET/PUT resource contract (v1).
 *
 * This is the single source of truth for the client's server-mode transport
 * layer. It is inlined verbatim into index.html between the
 * `INLINE:src/server-store.js` markers by `scripts/inline-store.js`, and loaded
 * directly by the Node tests (`require('../src/server-store.js')`), so the code
 * under test is literally the code that ships.
 *
 * Zero dependencies; works as a Node CommonJS module and as a plain browser
 * <script> (attaches `window.FlatChatServerStore`).
 *
 * Contract: docs/server-http-contract.md
 *   - resources: <root>/index.json, <root>/config.json, <root>/chat/<id>.json,
 *                <root>/chat/<id>.blob/<sha256>.<ext>
 *   - methods: GET + PUT only (DELETE opportunistic, never required)
 *   - writes: read -> merge -> PUT -> verify -> settle -> backoff retry
 *   - no custom server endpoints, no PROPFIND/OPTIONS probing, no POST/PATCH
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.FlatChatServerStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ============================================================= 1. constants

  var SCHEMA_VERSION = 1;
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var MAX_WRITE_ATTEMPTS = 5;
  var SETTLE_ROUNDS = 3;
  var SETTLE_MS = 250;
  var DOC_TARGET_BYTES = 512 * 1024;        // contract §12: target per PUT
  var DOC_HARD_BUDGET_BYTES = 8 * 1024 * 1024;
  var TOMBSTONE_RETENTION_DAYS = 180;
  var JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

  // All paths are relative to the data root.
  var LAYOUT = {
    index: 'index.json',
    config: 'config.json',
    chatDoc: function (id) { return 'chat/' + id + '.json'; },
    blobDir: function (id) { return 'chat/' + id + '.blob/'; },
    blob: function (id, sha256, ext) { return 'chat/' + id + '.blob/' + sha256 + (ext ? '.' + ext : ''); }
  };

  function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }

  // =============================================================== 2. helpers

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // Canonical JSON: object keys sorted, no insignificant whitespace, undefined
  // members dropped. Used only as the *deterministic tie-break* when two writers
  // changed the same item at the same timestamp (contract §8.5).
  function canonical(v) {
    if (Array.isArray(v)) {
      var out = [];
      for (var i = 0; i < v.length; i++) out.push(canonical(v[i]));
      return '[' + out.join(',') + ']';
    }
    if (isObj(v)) {
      var keys = Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort();
      var parts = [];
      for (var j = 0; j < keys.length; j++) parts.push(JSON.stringify(keys[j]) + ':' + canonical(v[keys[j]]));
      return '{' + parts.join(',') + '}';
    }
    return JSON.stringify(v === undefined ? null : v);
  }

  // Lexicographically larger canonical form wins — a total order, so any two
  // replicas independently pick the same version.
  function newerBy(x, y, field) {
    var a = num(x[field], 0), b = num(y[field], 0);
    if (a !== b) return a > b ? x : y;
    return canonical(x) > canonical(y) ? x : y;
  }

  function byUpdatedAtDesc(a, b) {
    return num(b.updatedAt, 0) - num(a.updatedAt, 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  function byteLength(str) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(str).length;
    return str.length;
  }

  // ========================================================= 3. merge (join)

  function normalizeIndex(doc) {
    doc = isObj(doc) ? doc : {};
    return {
      schemaVersion: num(doc.schemaVersion, SCHEMA_VERSION),
      updatedAt: num(doc.updatedAt, 0),
      sessions: list(doc.sessions).filter(function (s) { return isObj(s) && typeof s.id === 'string'; }),
      deleted: list(doc.deleted).filter(function (d) { return isObj(d) && typeof d.id === 'string'; }),
      _extra: doc
    };
  }

  function normalizeChat(doc) {
    doc = isObj(doc) ? doc : {};
    return {
      schemaVersion: num(doc.schemaVersion, SCHEMA_VERSION),
      sessionId: typeof doc.sessionId === 'string' ? doc.sessionId : '',
      updatedAt: num(doc.updatedAt, 0),
      messages: list(doc.messages),
      deleted: list(doc.deleted).filter(function (d) { return isObj(d) && typeof d.id === 'string'; }),
      _extra: doc
    };
  }

  var INDEX_KEYS = { schemaVersion: 1, updatedAt: 1, sessions: 1, deleted: 1 };
  var CHAT_KEYS = { schemaVersion: 1, sessionId: 1, updatedAt: 1, messages: 1, deleted: 1 };

  // Unknown top-level members are preserved (forward compatibility). When both
  // sides carry the same unknown key with different values the winner is the
  // canonically larger serialization: arbitrary, but a total order, so the merge
  // stays commutative/associative/idempotent.
  function mergeUnknown(target, a, b, known) {
    var keys = {};
    Object.keys(a).forEach(function (k) { if (!known[k]) keys[k] = 1; });
    Object.keys(b).forEach(function (k) { if (!known[k]) keys[k] = 1; });
    Object.keys(keys).forEach(function (k) {
      if (a[k] === undefined) { target[k] = b[k]; return; }
      if (b[k] === undefined) { target[k] = a[k]; return; }
      if (canonical(a[k]) === canonical(b[k])) { target[k] = a[k]; return; }
      target[k] = canonical(a[k]) > canonical(b[k]) ? a[k] : b[k];
    });
  }

  function mergeTombstones(xs, ys) {
    var m = new Map();
    list(xs).concat(list(ys)).forEach(function (t) {
      if (!isObj(t) || typeof t.id !== 'string') return;
      var prev = m.get(t.id);
      m.set(t.id, prev ? newerBy(prev, t, 'deletedAt') : t);
    });
    return Array.from(m.values()).sort(function (a, b) {
      return num(b.deletedAt, 0) - num(a.deletedAt, 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  }

  // Deletion wins unless the item was modified strictly *after* the deletion.
  function liveItems(items, tombstones) {
    var dead = new Map();
    tombstones.forEach(function (t) { dead.set(t.id, num(t.deletedAt, 0)); });
    return items.filter(function (it) {
      var d = dead.get(it.id);
      return !(d !== undefined && d >= num(it.updatedAt, 0));
    });
  }

  function mergeIndex(a, b) {
    a = normalizeIndex(a); b = normalizeIndex(b);
    var sessions = new Map();
    a.sessions.concat(b.sessions).forEach(function (s) {
      var prev = sessions.get(s.id);
      sessions.set(s.id, prev ? newerBy(prev, s, 'updatedAt') : s);
    });
    var tombstones = mergeTombstones(a.deleted, b.deleted);
    var out = {
      schemaVersion: Math.max(a.schemaVersion, b.schemaVersion),
      updatedAt: Math.max(a.updatedAt, b.updatedAt),
      sessions: liveItems(Array.from(sessions.values()), tombstones).sort(byUpdatedAtDesc),
      deleted: tombstones
    };
    mergeUnknown(out, a._extra, b._extra, INDEX_KEYS);
    return out;
  }

  function mergeChat(a, b) {
    a = normalizeChat(a); b = normalizeChat(b);
    var all = a.messages.concat(b.messages);
    var mergeable = all.every(function (m) { return isObj(m) && typeof m.id === 'string'; });
    if (!mergeable) return num(a.updatedAt, 0) >= num(b.updatedAt, 0) ? a._extra : b._extra;

    var msgs = new Map();
    all.forEach(function (m) {
      var prev = msgs.get(m.id);
      msgs.set(m.id, prev ? newerBy(prev, m, 'updatedAt') : m);
    });
    var tombstones = mergeTombstones(a.deleted, b.deleted);
    var out = {
      schemaVersion: Math.max(a.schemaVersion, b.schemaVersion),
      sessionId: a.sessionId || b.sessionId,
      updatedAt: Math.max(a.updatedAt, b.updatedAt),
      messages: liveItems(Array.from(msgs.values()), tombstones).sort(function (x, y) {
        return num(x.createdAt, 0) - num(y.createdAt, 0) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
      }),
      deleted: tombstones
    };
    mergeUnknown(out, a._extra, b._extra, CHAT_KEYS);
    return out;
  }

  function emptyIndex() { return { schemaVersion: SCHEMA_VERSION, updatedAt: 0, sessions: [], deleted: [] }; }
  function emptyChat(sessionId) { return { schemaVersion: SCHEMA_VERSION, sessionId: sessionId, updatedAt: 0, messages: [], deleted: [] }; }

  // Optional only: dropping a tombstone lets a replica that stayed offline
  // longer than the retention window re-introduce an already deleted item.
  function pruneTombstones(doc, maxAgeDays, now) {
    var horizon = (now === undefined ? Date.now() : now) - (maxAgeDays === undefined ? TOMBSTONE_RETENTION_DAYS : maxAgeDays) * 86400000;
    doc.deleted = list(doc.deleted).filter(function (t) { return num(t.deletedAt, 0) > horizon; });
    return doc;
  }

  // ================================================ 4. app <-> contract model

  function stripVolatile(x) { var c = Object.assign({}, x); delete c.updatedAt; return c; }

  function fnv1a(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
  }

  // Legacy messages (older app versions) may lack an id. Derive a deterministic,
  // contract-valid id from the content so two devices reading the same document
  // agree on it and the merge stays stable.
  function deriveMessageId(msg) {
    var seed = [msg.role || '', msg.content || '', num(msg.createdAt, 0), list(msg.images).join(',')].join('\u0000');
    return 'm' + fnv1a(seed).toString(36);
  }

  // Arbitration fields: `updatedAt` decides who wins a same-id conflict, so a
  // local edit MUST bump it. `reasoning` is never persisted (contract §8.2).
  function normalizeMessageItem(m, prev, i, n, now) {
    var msg = Object.assign({}, m);
    delete msg.reasoning;
    var id = isValidId(msg.id) ? msg.id : deriveMessageId(msg);
    msg.id = id;
    var created = num(msg.createdAt, 0) || (prev ? num(prev.createdAt, 0) : 0) || (now - (n - 1 - i));
    msg.createdAt = created;
    var appUpdated = num(msg.updatedAt, 0);
    // An item this store has never seen keeps the timestamp it arrived with:
    // a stale replica re-saving a deleted item must NOT look like a fresh edit,
    // otherwise it would out-date the tombstone and resurrect the item.
    var changed = prev
      ? canonical(stripVolatile(prev)) !== canonical(stripVolatile(msg))
      : !appUpdated;
    msg.updatedAt = changed
      ? Math.max(now, appUpdated, created)
      : Math.max(appUpdated, created, prev ? num(prev.updatedAt, 0) : 0);
    return msg;
  }

  // Documents written by older versions have no createdAt; derive a
  // position-monotonic value so the array order survives the (createdAt, id)
  // sort in mergeChat. Persisted on the next write, then stable.
  function normalizeLoadedMessages(msgs, docUpdatedAt, now) {
    var arr = list(msgs);
    var base = num(docUpdatedAt, 0) || num(now, 0) || Date.now();
    return arr.map(function (m, i) {
      if (!isObj(m)) return m;
      var out = Object.assign({}, m);
      if (!isValidId(out.id)) out.id = deriveMessageId(out);
      if (!num(out.createdAt, 0)) out.createdAt = base - (arr.length - 1 - i);
      if (!num(out.updatedAt, 0)) out.updatedAt = out.createdAt;
      return out;
    });
  }

  function normalizeSessionItem(s, prev, now) {
    if (!isValidId(s.id)) throw ContractError('http', 0, '非法会话 id: ' + String(s.id), '');
    var item = Object.assign({}, s);
    var created = num(item.createdAt, 0) || (prev ? num(prev.createdAt, 0) : 0) || now;
    item.createdAt = created;
    item.title = typeof item.title === 'string' ? item.title : '';
    var appUpdated = num(item.updatedAt, 0);
    // see normalizeMessageItem: a never-seen item keeps its own updatedAt so a
    // stale replica cannot out-date a tombstone and revive a deleted session
    var changed = prev
      ? canonical(stripVolatile(prev)) !== canonical(stripVolatile(item))
      : !appUpdated;
    item.updatedAt = changed
      ? Math.max(now, appUpdated, created)
      : Math.max(appUpdated, created, prev ? num(prev.updatedAt, 0) : 0);
    return item;
  }

  // Tombstones are only minted for items the *app* knew about and has since
  // dropped. Items that exist remotely but were never seen locally (another
  // device's sessions) must never be tombstoned — that is the multi-device
  // data-loss case the contract calls out.
  function tombstonesFor(known, desired, now) {
    var wanted = new Set(desired.map(function (x) { return x.id; }));
    var out = [];
    known.forEach(function (item, id) { if (!wanted.has(id)) out.push({ id: id, deletedAt: now }); });
    return out;
  }

  function stripApiKey(cfg) {
    var out = Object.assign({}, cfg || {});
    delete out.apiKey;
    return out;
  }

  // config.json is a singleton with no arbitration field: last write wins for
  // the keys the writer defines, while keys it does not define are preserved.
  function mergeConfig(cur, want) {
    return stripApiKey(Object.assign({}, isObj(cur) ? cur : {}, stripApiKey(want)));
  }

  // ================================================================ 5. errors

  function ContractError(kind, status, message, url) {
    var e = new Error(message || kind);
    e.name = 'ContractError';
    e.kind = kind;   // auth | parent-missing | precondition | too-large | locked | http | parse | network | method-unsupported | schema
    e.status = status;
    e.url = url;
    e.retryable = kind === 'network' || kind === 'locked' || kind === 'precondition' || kind === 'parent-missing' ||
      status === 408 || status === 429 || (status >= 500 && status <= 599);
    return e;
  }

  // Errors that will never succeed on retry — the pending journal stops there
  // and surfaces them to the user instead of hammering the server.
  function isFatal(err) {
    if (!err) return false;
    return err.kind === 'auth' || err.kind === 'method-unsupported' || err.kind === 'schema' ||
      err.kind === 'http' && (err.status === 400 || err.status === 415);
  }

  // ======================================================== 6. transport layer

  function b64(str) {
    if (typeof btoa === 'function') {
      return btoa(Array.prototype.map.call(new TextEncoder().encode(str), function (c) { return String.fromCharCode(c); }).join(''));
    }
    return Buffer.from(String(str), 'utf8').toString('base64');
  }

  function authHeader(auth) {
    if (!auth || !auth.type || auth.type === 'none') return null;
    if (auth.type === 'bearer') return 'Bearer ' + auth.token;
    if (auth.type === 'basic') return 'Basic ' + b64(auth.user + ':' + auth.pass);
    throw new Error('unknown auth type: ' + auth.type);
  }

  function base64ToBytes(b64str) {
    if (typeof atob === 'function') {
      var bin = atob(b64str);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64str, 'base64'));
  }

  var MIME_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

  function parseDataUrl(s) {
    var m = /^data:([^;,]+)(;base64)?,([\s\S]*)$/i.exec(s);
    if (!m || !m[2]) return null;
    var mime = m[1].toLowerCase();
    return { mime: mime, ext: MIME_EXT[mime] || 'bin', bytes: base64ToBytes(m[3]) };
  }

  function sha256Hex(bytes) {
    var subtle = (typeof crypto !== 'undefined' && crypto && crypto.subtle) ? crypto.subtle : null;
    if (subtle && subtle.digest) {
      return subtle.digest('SHA-256', bytes).then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) {
          return ('0' + b.toString(16)).slice(-2);
        }).join('');
      });
    }
    if (typeof require === 'function') {
      var nc = require('crypto');
      return Promise.resolve(nc.createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
    }
    return Promise.reject(new Error('no SHA-256 implementation available'));
  }

  /**
   * Transport abstraction over a generic HTTP server: URL construction, GET/PUT
   * (+ opportunistic DELETE), contract status-code mapping, torn-read detection,
   * backoff retry and the read-merge-write-verify-settle loop.
   */
  function createFileStore(opts) {
    opts = opts || {};
    var base = String(opts.baseURL || '').replace(/\/+$/, '');
    var fetchImpl = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchImpl) throw new Error('no fetch implementation');
    var log = opts.onLog || function () {};
    var attempts = opts.maxWriteAttempts || MAX_WRITE_ATTEMPTS;
    var settleRounds = opts.settleRounds === undefined ? SETTLE_ROUNDS : opts.settleRounds;
    var settleMs = opts.settleMs === undefined ? SETTLE_MS : opts.settleMs;
    var useIfMatch = !!opts.useIfMatch;

    function urlFor(rel) { return base + '/' + String(rel).replace(/^\/+/, ''); }

    async function request(method, rel, body, headers, contentType) {
      var h = Object.assign({}, headers || {});
      var a = authHeader(opts.auth);
      if (a) h['Authorization'] = a;
      if (contentType) h['Content-Type'] = contentType;
      else if (body !== undefined) h['Content-Type'] = JSON_CONTENT_TYPE;
      var init = { method: method, headers: h, credentials: 'omit' };
      if (body !== undefined) init.body = body;
      var resp;
      try { resp = await fetchImpl(urlFor(rel), init); }
      catch (err) { throw ContractError('network', 0, '网络/CORS 失败: ' + err.message, urlFor(rel)); }
      var text = '';
      try { text = await resp.text(); } catch (e) { text = ''; }
      return {
        status: resp.status,
        etag: resp.headers && resp.headers.get ? resp.headers.get('ETag') : null,
        text: text,
        url: urlFor(rel)
      };
    }

    function fail(kind, status, msg, url) { throw ContractError(kind, status, msg, url); }

    // GET -> {ok,status,data,etag} | {missing} | {notModified}
    // A 200 with an empty or unparsable body is a *transient torn read* (a
    // concurrent PUT was in flight — measured on rclone WebDAV under load). It
    // must never be interpreted as "the store is empty".
    async function getJson(rel, ifNoneMatch) {
      var h = { 'Accept': 'application/json', 'Cache-Control': 'no-cache' };
      if (ifNoneMatch) h['If-None-Match'] = ifNoneMatch;
      var r = await request('GET', rel, undefined, h);
      if (r.status === 304) return { notModified: true, status: 304, etag: r.etag };
      if (r.status === 404) return { missing: true, status: 404 };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（凭据被拒）', r.url);
      if (r.status === 423 || r.status === 503) return fail('locked', r.status, '资源暂时不可读（并发写锁定）', r.url);
      if (r.status < 200 || r.status >= 300) return fail('http', r.status, 'GET ' + r.status, r.url);
      if (!r.text) return fail('parse', r.status, 'JSON 资源返回空体（撕裂读，应重试）', r.url);
      try { return { ok: true, status: r.status, data: JSON.parse(r.text), etag: r.etag }; }
      catch (e) { return fail('parse', r.status, 'JSON 解析失败（撕裂读或截断体，应重试）', r.url); }
    }

    // Reads used for start-up / rendering retry a torn body instead of failing.
    async function getJsonRetry(rel, tries) {
      var n = tries || 3;
      for (var i = 1; i <= n; i++) {
        try { return await getJson(rel); }
        catch (err) {
          if (err.kind === 'parse' && i < n) { await sleep(120 * i); continue; }
          throw err;
        }
      }
    }

    // PUT -> {ok,status}. 200/201/204 all mean success and the response body is
    // never parsed (measured: empty, "Created" text, or a whole HTML page).
    async function putJson(rel, data, ifMatch) {
      var h = {};
      if (ifMatch) h['If-Match'] = ifMatch;
      var r = await request('PUT', rel, JSON.stringify(data), h, JSON_CONTENT_TYPE);
      if (r.status === 200 || r.status === 201 || r.status === 204) return { ok: true, status: r.status };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（写入被拒）', r.url);
      if (r.status === 409) return fail('parent-missing', r.status, '父目录不存在（部署未预建 .flatchat/chat）', r.url);
      if (r.status === 412) return fail('precondition', r.status, '前置条件失败（资源已被他人修改）', r.url);
      if (r.status === 413) return fail('too-large', r.status, '请求体超限', r.url);
      if (r.status === 423) return fail('locked', r.status, '资源被锁定（并发写），可退避重试', r.url);
      if (r.status === 405 || r.status === 501) return fail('method-unsupported', r.status, '托管不支持 PUT（需要可写的通用服务器）', r.url);
      return fail('http', r.status, 'PUT ' + r.status, r.url);
    }

    async function putBytesOnce(rel, bytes, mime) {
      var r = await request('PUT', rel, bytes, {}, mime || 'application/octet-stream');
      if (r.status === 200 || r.status === 201 || r.status === 204) return { ok: true, status: r.status };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（写入被拒）', r.url);
      if (r.status === 409) return fail('parent-missing', r.status, '父目录不存在（部署未预建 .flatchat/chat/<id>.blob）', r.url);
      if (r.status === 413) return fail('too-large', r.status, '请求体超限', r.url);
      if (r.status === 405 || r.status === 501) return fail('method-unsupported', r.status, '托管不支持 PUT', r.url);
      return fail('http', r.status, 'PUT ' + r.status, r.url);
    }

    // MKCOL is an *optional* DAV fallback, used only *after* a 409 on a write
    // (contract §6). It is never used for capability probing. Deployments can
    // still pre-create the collections; this just removes the hard requirement
    // to pre-create `chat/` (and the per-session blob collection), so a host
    // that supports MKCOL needs no mkdir at all.
    async function mkcol(rel) {
      try {
        var r = await request('MKCOL', rel, undefined, {});
        // 201 = created, 405 = already exists — both mean the collection is there
        return (r.status >= 200 && r.status < 300) || r.status === 405;
      } catch (e) { return false; }
    }

    // Ensure the collection that holds `rel` exists, creating missing ancestors
    // top-down (RFC 4918: MKCOL cannot create intermediate collections). The
    // data root itself is the deployment's responsibility — only paths *below*
    // it are attempted, and the root is never created.
    async function ensureParent(rel) {
      var parts = String(rel).split('/');
      parts.pop();                              // drop the file name
      if (!parts.length) return true;           // file sits at the data root
      for (var i = 1; i <= parts.length; i++) {
        var dir = parts.slice(0, i).join('/');
        if (!(await mkcol(dir))) return false;
      }
      return true;
    }

    function parentMissingError(err, rel) {
      var dir = String(rel).replace(/\/[^/]+$/, '');
      return ContractError('parent-missing', err.status,
        '无法创建 ' + dir + '/（托管不支持 MKCOL）：请在部署时预建该目录或调大请求体限制', err.url);
    }

    // JSON writes (index.json / config.json / chat/<id>.json): retry once after
    // creating the missing parent collection.
    async function putJsonWithMkcol(rel, data, ifMatch) {
      try {
        return await putJson(rel, data, ifMatch);
      } catch (err) {
        if (err.kind !== 'parent-missing') throw err;
        if (!(await ensureParent(rel))) throw parentMissingError(err, rel);
        return await putJson(rel, data, ifMatch);
      }
    }

    async function putBytes(rel, bytes, mime) {
      try {
        return await putBytesOnce(rel, bytes, mime);
      } catch (err) {
        if (err.kind !== 'parent-missing') throw err;
        if (!(await ensureParent(rel))) throw parentMissingError(err, rel);
        return await putBytesOnce(rel, bytes, mime);
      }
    }

    // DELETE is opportunistic: the contract never requires it, so 405/501 are
    // tolerated and 404 counts as success (idempotent).
    async function deleteFile(rel) {
      var r = await request('DELETE', rel, undefined, {});
      if (r.status === 200 || r.status === 204 || r.status === 404) return { ok: true, status: r.status };
      if (r.status === 405 || r.status === 501) return { ok: false, unsupported: true, status: r.status };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（删除被拒）', r.url);
      return { ok: false, status: r.status };
    }

    /**
     * Read-merge-write with verify + settle + retry.
     * `mutate(current)` returns the snapshot that should end up on the server;
     * because the merge is a join, re-reading and re-merging after a lost race
     * converges instead of clobbering the other writer.
     * `hooks.shrink(body)` (optional) may return a smaller body (externalised
     * images) — applied before the PUT when the body exceeds the target size and
     * once more after a 413.
     */
    async function saveMerged(rel, mutate, merge, emptyFactory, hooks) {
      hooks = hooks || {};
      var lastErr = null;
      for (var attempt = 1; attempt <= attempts; attempt++) {
        var cur = null, etag = null;
        try {
          var got = await getJson(rel);
          if (got.ok) { cur = got.data; etag = got.etag; }
          else if (got.missing && emptyFactory) cur = emptyFactory();
        } catch (err) {
          // a torn read or a transient lock is not "an empty store": retry
          // rather than risk overwriting real data with an empty document
          if (err.kind === 'parse' && attempt < attempts) { lastErr = err; await sleep(200 * attempt); continue; }
          if (err.retryable && attempt < attempts) { lastErr = err; await sleep(150 * attempt); continue; }
          throw err;
        }
        var want = mutate(cur);
        var body = cur ? merge(cur, want) : want;
        var size = byteLength(JSON.stringify(body));
        if (hooks.shrink && size > DOC_TARGET_BYTES && size <= DOC_HARD_BUDGET_BYTES) {
          var shrunk = await hooks.shrink(body);
          if (shrunk) { body = shrunk; log('externalised large payload before PUT: ' + rel); }
        }
        // Best-effort optimistic write: only with a *strong* ETag (RFC 9110
        // forbids weak validators in If-Match) and only as an optimisation —
        // measured: rclone WebDAV ignores If-Match, Apache mod_dav enforces it.
        var ifMatch = (useIfMatch && etag && !/^W\//i.test(etag)) ? etag : null;
        try {
          var res = await putJsonWithMkcol(rel, body, ifMatch);
          log('attempt ' + attempt + ': PUT ' + rel + ' -> ' + res.status + (ifMatch ? ' (If-Match)' : ''));
        } catch (err) {
          if (err.kind === 'too-large' && hooks.shrink) {
            // 413 is an *expected* status code: downgrade once, then retry once
            var smaller = await hooks.shrink(body);
            if (smaller) {
              try {
                var res2 = await putJsonWithMkcol(rel, smaller, null);
                body = smaller;
                log('attempt ' + attempt + ': PUT ' + rel + ' -> ' + res2.status + ' (after 413 downgrade)');
              } catch (err2) { lastErr = err2; throw err2; }
            } else { throw err; }
          } else {
            lastErr = err;
            if (err.retryable && attempt < attempts) { await sleep(150 * attempt + Math.floor(Math.random() * 150)); continue; }
            throw err;
          }
        }
        // verify: merge is a join, so merge(after, body) === after proves our
        // change is contained in the current server state
        var after = null;
        try { after = await getJson(rel); } catch (err) { after = null; }
        if (after && after.ok && canonical(merge(after.data, body)) === canonical(after.data)) {
          // Settle phase: a peer that read the document *before* our PUT can
          // still clobber it afterwards. With no reliable server-side CAS,
          // re-check after a quiet period and republish the union.
          for (var round = 0; round < settleRounds; round++) {
            await sleep(settleMs);
            var later = null;
            try { later = await getJson(rel); } catch (err) { continue; }
            if (!later.ok) break;
            if (canonical(merge(later.data, body)) === canonical(later.data)) continue;
            body = merge(later.data, body);
            log('settle round ' + (round + 1) + ': change was clobbered by a stale writer, republishing');
            try { await putJsonWithMkcol(rel, body, null); } catch (err) { log('settle publish failed: ' + err.message); }
          }
          return { ok: true, attempts: attempt, data: body };
        }
        log('attempt ' + attempt + ': change lost to a concurrent writer, retrying');
        await sleep(100 * attempt + Math.floor(Math.random() * 100));
      }
      throw ContractError('http', 0, '写入未收敛（尝试 ' + attempts + ' 次）: ' + (lastErr ? lastErr.message : ''), urlFor(rel));
    }

    // Externalise inline `data:` images to content-addressed blobs (contract
    // §12) so a document stays under the host's body limit. Returns a new
    // document, or null when there was nothing to externalise.
    async function externalizeImages(doc, sessionId) {
      var copy;
      try { copy = JSON.parse(JSON.stringify(doc)); } catch (e) { return null; }
      var changed = false;
      var msgs = list(copy.messages);
      for (var mi = 0; mi < msgs.length; mi++) {
        var imgs = list(msgs[mi] && msgs[mi].images);
        for (var ii = 0; ii < imgs.length; ii++) {
          var img = imgs[ii];
          if (typeof img !== 'string' || img.indexOf('data:') !== 0) continue;
          var parsed = parseDataUrl(img);
          if (!parsed) continue;
          var sha = await sha256Hex(parsed.bytes);
          var rel = LAYOUT.blob(sessionId, sha, parsed.ext);
          var put = await putBytes(rel, parsed.bytes, parsed.mime);
          if (put && put.ok) { msgs[mi].images[ii] = rel; changed = true; }
        }
      }
      return changed ? copy : null;
    }

    return {
      baseURL: base,
      urlFor: urlFor,
      getJson: getJson,
      getJsonRetry: getJsonRetry,
      putJson: putJson,
      putBytes: putBytes,
      deleteFile: deleteFile,
      externalizeImages: externalizeImages,
      loadIndex: async function () { var r = await getJsonRetry(LAYOUT.index); return r.ok ? r.data : emptyIndex(); },
      loadConfig: async function () { var r = await getJsonRetry(LAYOUT.config); return r.ok ? r.data : {}; },
      loadChat: async function (id) {
        if (!isValidId(id)) throw ContractError('http', 0, '非法会话 id: ' + String(id), '');
        var r = await getJsonRetry(LAYOUT.chatDoc(id));
        return r.ok ? r.data : emptyChat(id);
      },
      saveConfig: function (cfg) { return putJsonWithMkcol(LAYOUT.config, stripApiKey(cfg)); },
      mutateIndex: function (mutate) { return saveMerged(LAYOUT.index, mutate, mergeIndex, emptyIndex); },
      mutateChat: function (id, mutate) {
        if (!isValidId(id)) throw ContractError('http', 0, '非法会话 id: ' + String(id), '');
        return saveMerged(LAYOUT.chatDoc(id), mutate, mergeChat, function () { return emptyChat(id); }, {
          shrink: function (body) { return externalizeImages(body, id); }
        });
      },
      // Start-up probe: GET index.json. 2xx/304/404 = reachable; 401/403 =
      // reachable but unauthorized; anything else (network/CORS) = unreachable.
      // Write capability is deliberately NOT probed (no OPTIONS/HEAD tricks):
      // it is discovered by the first write and reported then.
      probe: async function () {
        try {
          var r = await request('GET', LAYOUT.index, undefined, { 'Accept': 'application/json', 'Cache-Control': 'no-cache' });
          if (r.status === 401 || r.status === 403) return { reachable: true, authorized: false, status: r.status };
          return { reachable: true, authorized: true, initialized: r.status !== 404, status: r.status };
        } catch (err) { return { reachable: false, error: err.message }; }
      }
    };
  }

  // ============================================== 7. server-mode storage layer

  /**
   * The app-facing server-mode store: contract resources in, app-shaped data
   * out, plus a pending-write journal so a failed write is never silently lost
   * (the local change is kept and retried) and never silently swallowed (the UI
   * gets a state change with the error).
   */
  function createServerIO(opts) {
    opts = opts || {};
    var store = opts.store || createFileStore(opts);
    var clock = opts.now || function () { return Date.now(); };
    var log = opts.onLog || function () {};

    var listeners = [];
    // The host page subscribes through opts.onStateChange so it can render the
    // sync state (pending count, last error) without polling.
    if (typeof opts.onStateChange === 'function') listeners.push(opts.onStateChange);
    var pending = {};          // key -> intent (latest wins per resource)
    var chains = {};           // key -> promise chain (serialises writes per resource)
    var knownSessions = new Map();
    var knownMessages = {};    // sid -> Map(id -> message)
    var sync = { status: 'idle', pendingCount: 0, lastError: null, lastSyncAt: 0, readOnly: false };

    function snapshot() {
      return {
        status: sync.status,
        pendingCount: Object.keys(pending).length,
        lastError: sync.lastError,
        lastSyncAt: sync.lastSyncAt,
        readOnly: sync.readOnly
      };
    }
    function notify() {
      sync.pendingCount = Object.keys(pending).length;
      var snap = snapshot();
      listeners.forEach(function (fn) { try { fn(snap); } catch (e) { /* listener errors must not break sync */ } });
    }
    function setError(err) {
      sync.lastError = err ? { kind: err.kind || 'http', status: err.status || 0, message: err.message, url: err.url || '' } : null;
      sync.status = err ? 'error' : 'idle';
    }

    function guardReadOnly(cur) {
      if (num((cur || {}).schemaVersion, SCHEMA_VERSION) > SCHEMA_VERSION) {
        throw ContractError('schema', 0, '数据由更新版本的客户端写入（schemaVersion=' + cur.schemaVersion + '），已进入只读模式', '');
      }
    }

    async function writeIndex(desiredSessions) {
      var now = clock();
      var desired = list(desiredSessions).map(function (s) { return normalizeSessionItem(s, knownSessions.get(s.id), now); });
      var tombstones = tombstonesFor(knownSessions, desired, now);
      var res = await store.mutateIndex(function (cur) {
        guardReadOnly(cur);
        return mergeIndex(cur, {
          schemaVersion: SCHEMA_VERSION,
          updatedAt: clock(),
          sessions: desired,
          deleted: tombstones
        });
      });
      knownSessions = new Map(desired.map(function (s) { return [s.id, s]; }));
      sync.readOnly = false;
      return res.data;
    }

    async function writeChat(sid, messages) {
      var now = clock();
      var prevMap = knownMessages[sid] || new Map();
      var arr = list(messages);
      var desired = arr.map(function (m, i) {
        // derive the id first so a legacy message (no id) still finds its
        // previous version and does not get a fresh createdAt on every save
        var id = isValidId(m && m.id) ? m.id : deriveMessageId(m || {});
        return normalizeMessageItem(m, prevMap.get(id), i, arr.length, now);
      });
      var tombstones = tombstonesFor(prevMap, desired, now);
      var res = await store.mutateChat(sid, function (cur) {
        guardReadOnly(cur);
        return mergeChat(cur, {
          schemaVersion: SCHEMA_VERSION,
          sessionId: sid,
          updatedAt: clock(),
          messages: desired,
          deleted: tombstones
        });
      });
      knownMessages[sid] = new Map(desired.map(function (m) { return [m.id, m]; }));
      return res.data;
    }

    async function writeConfig(cfg) {
      var cur = await store.loadConfig();
      guardReadOnly(cur);
      var merged = mergeConfig(cur, cfg);
      var r = await store.saveConfig(merged);
      return { doc: merged, status: r.status };
    }

    // Deletion = tombstone in the manifest (+ message tombstones), and only
    // *optionally* reclaim the file. Never depends on DELETE succeeding.
    async function writeDelete(sid) {
      if (!isValidId(sid)) throw ContractError('http', 0, '非法会话 id: ' + String(sid), '');
      var now = clock();
      await store.mutateIndex(function (cur) {
        guardReadOnly(cur);
        return mergeIndex(cur, { schemaVersion: SCHEMA_VERSION, updatedAt: clock(), sessions: [], deleted: [{ id: sid, deletedAt: now }] });
      });
      knownSessions.delete(sid);
      var prevMap = knownMessages[sid] || new Map();
      try {
        await store.mutateChat(sid, function (cur) {
          var dead = list(cur.messages).filter(function (m) { return isObj(m) && typeof m.id === 'string'; })
            .map(function (m) { return { id: m.id, deletedAt: now }; });
          return mergeChat(cur, { schemaVersion: SCHEMA_VERSION, sessionId: sid, updatedAt: clock(), messages: [], deleted: dead });
        });
        delete knownMessages[sid];
      } catch (err) {
        // an empty/absent message document is fine — the session tombstone is
        // what makes the deletion durable
        if (err.kind !== 'missing') throw err;
      }
      var del = await store.deleteFile(LAYOUT.chatDoc(sid));
      if (del && del.unsupported) log('host does not support DELETE; tombstone only for ' + sid);
      return { sessionId: sid, deletedAt: now, fileReclaimed: !!(del && del.ok) };
    }

    async function flushIntent(intent) {
      if (intent.type === 'index') return writeIndex(intent.sessions);
      if (intent.type === 'config') return writeConfig(intent.config);
      if (intent.type === 'chat') return writeChat(intent.sid, intent.messages);
      if (intent.type === 'delete') return writeDelete(intent.sid);
      throw new Error('unknown intent type: ' + intent.type);
    }

    // Serialise writes per resource and keep the intent pending until it lands.
    function attempt(key, intent) {
      pending[key] = intent;
      notify();
      var prev = chains[key] || Promise.resolve();
      var run = prev.then(function () { return flushOne(key, intent); }, function () { return flushOne(key, intent); });
      chains[key] = run.then(function () {}, function () {});
      return run;
    }

    async function flushOne(key, intent) {
      sync.status = 'syncing';
      notify();
      try {
        var data = await flushIntent(intent);
        if (pending[key] === intent) delete pending[key];
        setError(null);
        sync.lastSyncAt = clock();
        notify();
        return { ok: true, data: data };
      } catch (err) {
        setError(err);
        notify();
        return { ok: false, error: err };
      }
    }

    async function retry() {
      var keys = Object.keys(pending);
      var results = [];
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var intent = pending[key];
        if (!intent) continue;
        var r = await flushOne(key, intent);
        results.push(r);
        if (!r.ok && isFatal(r.error)) break;   // no point hammering a dead credential
      }
      return { ok: results.every(function (r) { return r.ok; }), attempted: results.length, state: snapshot() };
    }

    return {
      store: store,
      sync: {
        get state() { return snapshot(); },
        subscribe: function (fn) { listeners.push(fn); try { fn(snapshot()); } catch (e) {} return function () { listeners = listeners.filter(function (f) { return f !== fn; }); }; },
        retry: retry
      },

      async probe() {
        var r = await store.probe();
        if (!r.reachable) return { ok: false, kind: 'network', status: 0, message: r.error || 'unreachable' };
        if (!r.authorized) return { ok: false, kind: 'auth', status: r.status, message: '认证失败' };
        return { ok: true, status: r.status, initialized: r.initialized };
      },

      // 404 index.json is an *empty library*, not an error (contract §10).
      async loadSessions() {
        var doc = await store.loadIndex();
        knownSessions = new Map(list(doc.sessions).map(function (s) { return [s.id, s]; }));
        sync.readOnly = num(doc.schemaVersion, SCHEMA_VERSION) > SCHEMA_VERSION;
        notify();
        return { sessions: doc.sessions, schemaVersion: doc.schemaVersion, readOnly: sync.readOnly, raw: doc };
      },

      async loadConfig() {
        var doc = await store.loadConfig();
        // credentials are local-only: never accept an apiKey from the server
        return stripApiKey(doc);
      },

      async loadMessages(sid) {
        var doc = await store.loadChat(sid);
        var msgs = normalizeLoadedMessages(doc.messages, doc.updatedAt, clock());
        knownMessages[sid] = new Map(msgs.filter(function (m) { return isValidId(m && m.id); }).map(function (m) { return [m.id, m]; }));
        return msgs;
      },

      saveSessions: function (sessions) { return attempt('index', { type: 'index', sessions: sessions }); },
      saveConfig: function (cfg) { return attempt('config', { type: 'config', config: cfg }); },
      saveMessages: function (sid, msgs) { return attempt('chat:' + sid, { type: 'chat', sid: sid, messages: msgs }); },
      deleteSession: function (sid) { return attempt('delete:' + sid, { type: 'delete', sid: sid }); },

      // Used by tests and by the "sync now" affordance.
      _internals: { pending: pending, knownSessions: knownSessions, knownMessages: knownMessages, LAYOUT: LAYOUT }
    };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    LAYOUT: LAYOUT,
    MAX_WRITE_ATTEMPTS: MAX_WRITE_ATTEMPTS,
    SETTLE_ROUNDS: SETTLE_ROUNDS,
    SETTLE_MS: SETTLE_MS,
    DOC_TARGET_BYTES: DOC_TARGET_BYTES,
    DOC_HARD_BUDGET_BYTES: DOC_HARD_BUDGET_BYTES,
    TOMBSTONE_RETENTION_DAYS: TOMBSTONE_RETENTION_DAYS,
    isValidId: isValidId,
    canonical: canonical,
    emptyIndex: emptyIndex,
    emptyChat: emptyChat,
    mergeIndex: mergeIndex,
    mergeChat: mergeChat,
    mergeTombstones: mergeTombstones,
    pruneTombstones: pruneTombstones,
    stripApiKey: stripApiKey,
    mergeConfig: mergeConfig,
    deriveMessageId: deriveMessageId,
    normalizeMessageItem: normalizeMessageItem,
    normalizeLoadedMessages: normalizeLoadedMessages,
    normalizeSessionItem: normalizeSessionItem,
    tombstonesFor: tombstonesFor,
    createFileStore: createFileStore,
    createServerIO: createServerIO,
    ContractError: ContractError,
    isFatal: isFatal
  };
});
