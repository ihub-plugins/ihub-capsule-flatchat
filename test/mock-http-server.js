/*
 * Generic PUT-capable HTTP file server for tests.
 *
 * It deliberately implements *only* the semantics a plain WebDAV-ish static
 * file host has — no application endpoints, no custom protocol: GET/PUT/DELETE
 * over a path tree, 404 for absent files, 409 when the parent collection does
 * not exist, 201/204 on writes, 405 for unsupported methods, optional HTTP
 * Basic auth. Failure modes (torn 200 reads, 423 locks, 413 limits, 401, 5xx)
 * can be injected to reproduce the conditions measured on rclone/Apache in
 * docs/server-http-contract.md §13.
 *
 * Test infrastructure only — the app ships zero server-side code.
 */
'use strict';
const http = require('node:http');

function createMockServer(opts = {}) {
  const root = (opts.root || '/data').replace(/\/+$/, '');      // URL prefix, e.g. /data
  const dirs = new Set(opts.dirs || [root, root + '/chat']);     // pre-created collections
  const files = new Map();                                      // relPath (no root) -> {bytes, type, etag}
  const requests = [];
  let etagSeq = 0;
  let writeCount = 0;

  const hooks = {
    // () => number | null  — force the next N responses to this status
    forcedStatus: null,
    forcedCount: 0,
    // () => boolean — answer GET with 200 + empty body (rclone torn read)
    tornRead: null,
    // () => boolean — answer PUT with 423 Locked (rclone under concurrency)
    lockWrite: null,
    // max accepted body size (Apache LimitRequestBody); null = unlimited
    maxBodyBytes: null,
    // () => boolean — answer PUT with 405/501 (read-only host)
    readOnlyHost: null,
    // () => boolean — answer DELETE with 501 (host cannot reclaim space)
    noDelete: null,
    // () => boolean — answer MKCOL with 501 (GET/PUT-only host)
    noMkcol: null,
    delayMs: 0
  };

  function forceStatus(status, count = 1) { hooks.forcedStatus = status; hooks.forcedCount = count; }

  function normPath(url) {
    const p = url.split('?')[0];
    return decodeURIComponent(p);
  }

  function authOk(req) {
    if (!opts.auth) return true;
    const h = req.headers['authorization'] || '';
    const expected = 'Basic ' + Buffer.from(`${opts.auth.user}:${opts.auth.pass}`).toString('base64');
    return h === expected;
  }

  function parentOf(p) { return p.slice(0, p.lastIndexOf('/')); }

  const server = http.createServer(async (req, res) => {
    const path = normPath(req.url);
    const body = await readBody(req);
    requests.push({
      method: req.method,
      path,
      headers: { ...req.headers },
      bodyLength: body ? body.length : 0,
      body: body ? body.toString('utf8') : ''
    });

    const send = (status, payload, extraHeaders = {}) => {
      const headers = { ...extraHeaders };
      if (payload !== undefined && payload !== null) headers['Content-Type'] = headers['Content-Type'] || 'text/plain; charset=utf-8';
      res.writeHead(status, headers);
      res.end(payload === undefined || payload === null ? '' : payload);
    };

    if (hooks.delayMs) await new Promise((r) => setTimeout(r, hooks.delayMs));

    if (hooks.forcedStatus && hooks.forcedCount > 0) {
      hooks.forcedCount -= 1;
      const st = hooks.forcedStatus;
      if (st === 401) return send(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="AbyssChat data"' });
      return send(st, 'forced ' + st);
    }

    if (!path.startsWith(root + '/') && path !== root) return send(404, 'Not Found');

    if (req.method === 'OPTIONS') return send(204);
    if (req.method === 'MKCOL') {
      if (!authOk(req)) return send(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="AbyssChat data"' });
      if (hooks.noMkcol && hooks.noMkcol()) return send(501, 'Not Implemented');
      if (dirs.has(path)) return send(405, 'Method Not Allowed');
      dirs.add(path);
      return send(201, 'Created');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'PUT' && req.method !== 'DELETE') {
      return send(405, 'Method Not Allowed', { Allow: 'GET, HEAD, PUT, DELETE, OPTIONS, MKCOL' });
    }

    if (!authOk(req)) return send(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="AbyssChat data"' });

    const rel = path.slice(root.length).replace(/^\//, '');

    if (req.method === 'GET' || req.method === 'HEAD') {
      const f = files.get(rel);
      if (!f) return send(404, 'Not Found');
      const inm = req.headers['if-none-match'];
      if (inm && inm === f.etag) return send(304);
      if (hooks.tornRead && hooks.tornRead()) {
        return send(200, '', { 'Content-Type': 'application/json', ETag: f.etag });
      }
      const headers = { 'Content-Type': f.type, ETag: f.etag, 'Content-Length': f.bytes.length };
      res.writeHead(200, headers);
      return res.end(req.method === 'HEAD' ? '' : f.bytes);
    }

    if (req.method === 'PUT') {
      if (hooks.readOnlyHost && hooks.readOnlyHost()) return send(501, 'Not Implemented');
      if (hooks.lockWrite && hooks.lockWrite()) return send(423, 'Locked');
      if (hooks.maxBodyBytes && body.length > hooks.maxBodyBytes) return send(413, 'Request Entity Too Large');
      if (!rel) return send(405, 'Method Not Allowed');
      if (!dirs.has(parentOf(path))) return send(409, 'Conflict');
      const existed = files.has(rel);
      etagSeq += 1;
      writeCount += 1;
      const etag = '"' + etagSeq.toString(16) + writeCount.toString(16) + '"';
      files.set(rel, {
        bytes: Buffer.from(body),
        type: req.headers['content-type'] || 'application/octet-stream',
        etag
      });
      // measured: rclone always 201 with a 7-byte text body; Apache 201 (HTML)
      // on create and 204 (empty) on overwrite
      if (opts.alwaysCreated) return send(201, 'Created');
      return existed ? send(204) : send(201, 'Created', { Location: path });
    }

    if (req.method === 'DELETE') {
      if (hooks.noDelete && hooks.noDelete()) return send(501, 'Not Implemented');
      if (!files.has(rel)) return send(404, 'Not Found');
      files.delete(rel);
      return send(204);
    }
  });

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  return {
    root,
    requests,
    files,
    hooks,
    forceStatus,
    start(port) {
      return new Promise((resolve) => server.listen(port || 0, '127.0.0.1', () => {
        const { port: boundPort } = server.address();
        resolve({ port: boundPort, baseURL: `http://127.0.0.1:${boundPort}${root}` });
      }));
    },
    stop() { return new Promise((resolve) => server.close(resolve)); },
    seed(rel, obj) {
      const bytes = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
      etagSeq += 1;
      files.set(rel, { bytes, type: 'application/json', etag: '"' + etagSeq.toString(16) + '"' });
      return bytes.length;
    },
    read(rel) {
      const f = files.get(rel);
      if (!f) return null;
      const txt = f.bytes.toString('utf8');
      try { return JSON.parse(txt); } catch { return txt; }
    },
    raw(rel) { return files.get(rel) || null; },
    methodsUsed() { return Array.from(new Set(requests.map((r) => r.method))); },
    pathsUsed() { return Array.from(new Set(requests.map((r) => r.path))); }
  };
}

module.exports = { createMockServer };
