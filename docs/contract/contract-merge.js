/*
 * FlatChat standard GET/PUT contract — reference merge + write algorithm.
 *
 * Companion to docs/server-http-contract.md. No third-party dependencies.
 * Works both as a Node CommonJS module (require) and as a plain browser
 * <script> (attaches window.FlatChatContractMerge), so the client in index.html
 * can inline it verbatim.
 *
 * Everything here is deliberately server-agnostic: it only uses GET/PUT
 * (DELETE and conditional headers are opportunistic), so any WebDAV file
 * server or PUT-capable static host satisfies it with zero custom backend code.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.FlatChatContractMerge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------- constants

  var SCHEMA_VERSION = 1;
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var MAX_WRITE_ATTEMPTS = 5;
  var TOMBSTONE_RECOMMENDED_RETENTION_DAYS = 180;

  // Resource layout (all paths are relative to the data root).
  var LAYOUT = {
    index: 'index.json',
    config: 'config.json',
    chatDoc: function (id) { return 'chat/' + id + '.json'; },
    blobDir: function (id) { return 'chat/' + id + '.blob/'; },
    blob: function (id, sha256, ext) { return 'chat/' + id + '.blob/' + sha256 + (ext ? '.' + ext : ''); }
  };

  function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }

  // ----------------------------------------------------------------- helpers

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }
  function list(v) { return Array.isArray(v) ? v : []; }

  // Canonical JSON: object keys sorted, no insignificant whitespace, undefined
  // members dropped (mirrors JSON.stringify). Used only as the *deterministic
  // tie-break* when two writers changed the same item at the same timestamp.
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

  function byUpdatedAtDesc(a, b) { return num(b.updatedAt, 0) - num(a.updatedAt, 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }

  // ------------------------------------------------------------ document API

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
  // canonically larger serialization: arbitrary, but a total order, so the
  // merge stays commutative/associative/idempotent. v1 deliberately does NOT
  // promise "newest wins" here, because the semantics of a future field are
  // unknown to it.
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

  /**
   * Join two index.json snapshots. Commutative, associative and idempotent, so
   * replicas converge no matter what order the snapshots are merged in.
   */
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

  /**
   * Join two chat/<id>.json snapshots.
   * Documents whose messages lack a string `id` are unmergeable and fall back
   * to whole-document last-write-wins by updatedAt.
   */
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

  // Tombstone pruning is OPTIONAL and only saves a few bytes per deleted item.
  // Caveat: dropping a tombstone lets a replica that has been offline longer
  // than the retention window re-introduce an item that was already deleted.
  function pruneTombstones(doc, maxAgeDays, now) {
    var horizon = (now === undefined ? Date.now() : now) - (maxAgeDays === undefined ? TOMBSTONE_RECOMMENDED_RETENTION_DAYS : maxAgeDays) * 86400000;
    doc.deleted = list(doc.deleted).filter(function (t) { return num(t.deletedAt, 0) > horizon; });
    return doc;
  }

  // ------------------------------------------------------------- HTTP adapter

  function ContractError(kind, status, message, url) {
    var e = new Error(message || kind);
    e.name = 'ContractError';
    e.kind = kind;          // 'auth' | 'parent-missing' | 'precondition' | 'too-large' | 'locked' | 'http' | 'parse' | 'network' | 'method-unsupported'
    e.status = status;
    e.url = url;
    // Transient conditions the write loop retries: measured in the wild as
    // 423 Locked (rclone WebDAV under concurrent PUTs), 408, 429 and 5xx.
    e.retryable = kind === 'network' || kind === 'locked' || kind === 'precondition' || kind === 'parent-missing' ||
      status === 408 || status === 429 || (status >= 500 && status <= 599);
    return e;
  }

  function b64(str) {
    if (typeof btoa === 'function') return btoa(Array.prototype.map.call(new TextEncoder().encode(str), function (c) { return String.fromCharCode(c); }).join(''));
    return Buffer.from(String(str), 'utf8').toString('base64');
  }

  function authHeader(auth) {
    if (!auth || !auth.type || auth.type === 'none') return null;
    if (auth.type === 'bearer') return 'Bearer ' + auth.token;
    if (auth.type === 'basic') return 'Basic ' + b64(auth.user + ':' + auth.pass);
    throw new Error('unknown auth type: ' + auth.type);
  }

  /**
   * Minimal file-store adapter implementing the contract's URL layout, status
   * code handling and read-merge-write loop. The client's storage layer should
   * behave exactly like this.
   */
  function createFileStore(opts) {
    opts = opts || {};
    var base = String(opts.baseURL || '').replace(/\/+$/, '');
    var fetchImpl = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchImpl) throw new Error('no fetch implementation');
    var log = opts.onLog || function () {};
    var attempts = opts.maxWriteAttempts || MAX_WRITE_ATTEMPTS;
    var settleRounds = opts.settleRounds === undefined ? 3 : opts.settleRounds;
    var settleMs = opts.settleMs === undefined ? 250 : opts.settleMs;

    function urlFor(rel) { return base + '/' + String(rel).replace(/^\/+/, ''); }

    async function request(method, rel, body, headers) {
      var h = Object.assign({}, headers || {});
      var a = authHeader(opts.auth);
      if (a) h['Authorization'] = a;
      if (body !== undefined) h['Content-Type'] = 'application/json; charset=utf-8';
      var init = { method: method, headers: h, credentials: 'omit' };
      if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
      var resp;
      try { resp = await fetchImpl(urlFor(rel), init); }
      catch (err) { throw ContractError('network', 0, '网络/CORS 失败: ' + err.message, urlFor(rel)); }
      var text = '';
      try { text = await resp.text(); } catch (e) { text = ''; }
      return { status: resp.status, etag: resp.headers && resp.headers.get ? resp.headers.get('ETag') : null, text: text, url: urlFor(rel) };
    }

    function fail(kind, status, msg, url) { throw ContractError(kind, status, msg, url); }

    // GET -> {ok:true, status, data, etag} | {missing:true} | {notModified:true}
    // A 200 with an empty or unparsable body is a *transient* torn read: a
    // concurrent PUT was in flight (measured on rclone WebDAV under load).
    // It must never be interpreted as "the store is empty".
    async function getJson(rel, ifNoneMatch) {
      var h = {};
      h['Accept'] = 'application/json';
      h['Cache-Control'] = 'no-cache';
      if (ifNoneMatch) h['If-None-Match'] = ifNoneMatch;
      var r = await request('GET', rel, undefined, h);
      if (r.status === 304) return { notModified: true, status: 304, etag: r.etag };
      if (r.status === 404) return { missing: true, status: 404 };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败', r.url);
      if (r.status === 503 || r.status === 423) return fail('locked', r.status, '资源暂时不可读', r.url);
      if (r.status < 200 || r.status >= 300) return fail('http', r.status, 'GET ' + r.status, r.url);
      if (!r.text) return fail('parse', r.status, 'JSON 资源返回空体（并发写入中的撕裂读，应重试）', r.url);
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

    // PUT -> {ok:true, status} ; empty bodies and 200/201/204 are all success.
    async function putJson(rel, data, ifMatch) {
      var h = {};
      if (ifMatch) h['If-Match'] = ifMatch;
      var r = await request('PUT', rel, JSON.stringify(data), h);
      if (r.status === 200 || r.status === 201 || r.status === 204) return { ok: true, status: r.status };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（写入被拒）', r.url);
      if (r.status === 409) return fail('parent-missing', r.status, '父目录不存在（部署未预建目录）', r.url);
      if (r.status === 412) return fail('precondition', r.status, '前置条件失败（资源已被他人修改）', r.url);
      if (r.status === 413) return fail('too-large', r.status, '请求体超限', r.url);
      if (r.status === 423) return fail('locked', r.status, '资源被锁定（并发写），可退避重试', r.url);
      if (r.status === 405 || r.status === 501) return fail('method-unsupported', r.status, '服务器不支持 PUT（需支持写方法的托管）', r.url);
      return fail('http', r.status, 'PUT ' + r.status, r.url);
    }

    // DELETE is opportunistic: the contract never requires it.
    async function deleteFile(rel) {
      var r = await request('DELETE', rel, undefined, {});
      if (r.status === 200 || r.status === 204 || r.status === 404) return { ok: true, status: r.status };
      if (r.status === 405 || r.status === 501) return { ok: false, unsupported: true, status: r.status };
      if (r.status === 401 || r.status === 403) return fail('auth', r.status, '认证失败（删除被拒）', r.url);
      return { ok: false, status: r.status };
    }

    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    /**
     * Read-merge-write with verify + retry. `mutate(current)` returns the
     * snapshot that should end up on the server; because the merge is a join,
     * re-reading and re-merging after a lost race converges instead of
     * clobbering the other writer.
     */
    async function saveMerged(rel, mutate, merge, emptyFactory) {
      var lastErr = null;
      for (var attempt = 1; attempt <= attempts; attempt++) {
        var cur = null, etag = null;
        try {
          var got = await getJson(rel);
          if (got.ok) { cur = got.data; etag = got.etag; }
          else if (got.missing && emptyFactory) cur = emptyFactory();
        } catch (err) {
          // a torn read (concurrent PUT in flight) or a transient lock is not
          // "an empty store" — retry rather than risk overwriting real data
          if (err.kind === 'parse' && attempt < attempts) { lastErr = err; await sleep(200 * attempt); continue; }
          if (err.retryable && attempt < attempts) { lastErr = err; await sleep(150 * attempt); continue; }
          throw err;
        }
        var want = mutate(cur);
        var body = cur ? merge(cur, want) : want;
        // Best-effort optimistic write: only with a *strong* ETag (RFC 9110
        // forbids weak validators in If-Match) and only as an optimisation —
        // measured: rclone WebDAV ignores If-Match, Apache mod_dav enforces it.
        var ifMatch = (opts.useIfMatch && etag && !/^W\//i.test(etag)) ? etag : null;
        try {
          var res = await putJson(rel, body, ifMatch); // If-Match is best-effort only; see contract §7
          log('attempt ' + attempt + ': PUT ' + rel + ' -> ' + res.status + (ifMatch ? ' (If-Match)' : ''));
        } catch (err) {
          lastErr = err;
          if (err.retryable && attempt < attempts) { await sleep(150 * attempt + Math.floor(Math.random() * 150)); continue; }
          throw err;
        }
        // verify: does the current server state already subsume what we wrote?
        // (merge is a join, so merge(after, body) === body proves our change is in)
        var after = null;
        try { after = await getJson(rel); } catch (err) { after = null; }
        if (after && after.ok && canonical(merge(after.data, body)) === canonical(after.data)) {
          // Settle phase. A peer that read the document *before* our PUT can
          // still clobber it afterwards — with no server-side CAS (measured:
          // generic WebDAV does not enforce If-Match) a finished writer is not
          // safe. Re-check after a quiet period and republish the union while
          // somebody else's stale write keeps removing our change.
          for (var round = 0; round < settleRounds; round++) {
            await sleep(settleMs);
            var later = null;
            try { later = await getJson(rel); } catch (err) { continue; }
            if (!later.ok) break;
            if (canonical(merge(later.data, body)) === canonical(later.data)) continue;
            body = merge(later.data, body);
            log('settle round ' + (round + 1) + ': change was clobbered by a stale writer, republishing');
            try { await putJson(rel, body, null); } catch (err) { log('settle publish failed: ' + err.message); }
          }
          return { ok: true, attempts: attempt, data: body };
        }
        log('attempt ' + attempt + ': change lost to a concurrent writer, retrying');
        await sleep(100 * attempt + Math.floor(Math.random() * 100));
      }
      throw ContractError('http', 0, '写入未收敛（尝试 ' + attempts + ' 次）: ' + (lastErr ? lastErr.message : ''), urlFor(rel));
    }

    return {
      baseURL: base,
      urlFor: urlFor,
      getJson: getJson,
      putJson: putJson,
      deleteFile: deleteFile,
      loadIndex: async function () { var r = await getJsonRetry(LAYOUT.index); return r.ok ? r.data : emptyIndex(); },
      saveIndex: async function (doc) { return putJson(LAYOUT.index, doc); },
      mutateIndex: function (mutate) { return saveMerged(LAYOUT.index, mutate, mergeIndex, emptyIndex); },
      loadConfig: async function () { var r = await getJsonRetry(LAYOUT.config); return r.ok ? r.data : {}; },
      saveConfig: function (cfg) { return putJson(LAYOUT.config, cfg); },
      loadChat: async function (id) { if (!isValidId(id)) throw new Error('invalid session id'); var r = await getJsonRetry(LAYOUT.chatDoc(id)); return r.ok ? r.data : emptyChat(id); },
      saveChat: function (id, doc) { if (!isValidId(id)) throw new Error('invalid session id'); return putJson(LAYOUT.chatDoc(id), doc); },
      mutateChat: function (id, mutate) { if (!isValidId(id)) throw new Error('invalid session id'); return saveMerged(LAYOUT.chatDoc(id), mutate, mergeChat, function () { return emptyChat(id); }); },
      probe: async function () {
        try {
          var r = await request('GET', LAYOUT.index, undefined, {});
          if (r.status === 401 || r.status === 403) return { reachable: true, authorized: false, status: r.status };
          return { reachable: true, authorized: true, initialized: r.status !== 404, status: r.status };
        } catch (err) { return { reachable: false, error: err.message }; }
      }
    };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    LAYOUT: LAYOUT,
    MAX_WRITE_ATTEMPTS: MAX_WRITE_ATTEMPTS,
    TOMBSTONE_RECOMMENDED_RETENTION_DAYS: TOMBSTONE_RECOMMENDED_RETENTION_DAYS,
    isValidId: isValidId,
    canonical: canonical,
    emptyIndex: emptyIndex,
    emptyChat: emptyChat,
    mergeIndex: mergeIndex,
    mergeChat: mergeChat,
    mergeTombstones: mergeTombstones,
    pruneTombstones: pruneTombstones,
    createFileStore: createFileStore,
    ContractError: ContractError
  };
});
