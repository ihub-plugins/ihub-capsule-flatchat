/*
 * A stub OpenAI-compatible chat endpoint, used only to DRIVE THE UI during the
 * end-to-end verification in docs/hosting-verification-report.md.
 *
 *   node docs/hosting/stub-model-server.js [port]
 *
 * It is NOT part of a deployment: the hosting specification is about the data
 * host (GET/PUT only). Model inference is a separate service (spec §1.2) and
 * this stand-in exists so a test can create a real conversation, stream a real
 * assistant message, and have the client persist it.
 *
 *   GET  /v1/models           -> {"data":[{"id":"stub-model"}]}
 *   POST /v1/chat/completions -> text/event-stream with OpenAI delta chunks
 *   GET  /api/tags            -> ollama-shaped model list (for the ollama format)
 */
'use strict';
const http = require('node:http');

const PORT = Number(process.argv[2] || 3120);
const REPLY = '收到。这是桩模型返回的回复，用来验证端到端写入。';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

const server = http.createServer((req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
    const body = JSON.stringify({ object: 'list', data: [{ id: 'stub-model', object: 'model' }] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(body);
  }

  if (req.method === 'GET' && req.url.startsWith('/api/tags')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'stub-model' }] }));
  }

  if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let asked = '';
      try { asked = (JSON.parse(raw).messages || []).map((m) => m.content).join(' | '); } catch { /* ignore */ }
      console.log('[stub-model] POST /v1/chat/completions messages=' + JSON.stringify(asked).slice(0, 160));

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      const chunks = REPLY.match(/[\s\S]{1,8}/g) || [];
      let i = 0;
      const tick = setInterval(() => {
        if (i < chunks.length) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: chunks[i++] } }] }) + '\n\n');
        } else {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          clearInterval(tick);
          res.end();
        }
      }, 10);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{"error":"not found"}');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('[stub-model] listening on http://127.0.0.1:' + PORT);
});
