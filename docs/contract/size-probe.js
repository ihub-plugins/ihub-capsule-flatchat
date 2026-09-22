/*
 * Size-limit probe: does a body over the host limit come back as 413, and does
 * the client adapter classify it as retryable-after-downgrade?
 *   node docs/contract/size-probe.js --base http://127.0.0.1:3117/data
 */
'use strict';
const path = require('path');
const M = require(path.join(__dirname, 'contract-merge.js'));
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i === -1 ? d : process.argv[i + 1]; }
const BASE = arg('base', 'http://127.0.0.1:3117/data');
const MB = parseInt(arg('mb', '2'), 10);
const store = M.createFileStore({ baseURL: BASE, auth: { type: 'none' } });
(async () => {
  const doc = { schemaVersion: 1, sessionId: '_size', updatedAt: Date.now(), messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(MB * 1024 * 1024), createdAt: 1, updatedAt: 1 }], deleted: [] };
  const bytes = Buffer.byteLength(JSON.stringify(doc));
  process.stdout.write('PUT body = ' + bytes + ' bytes (' + (bytes / 1048576).toFixed(2) + ' MiB)\n');
  try {
    const r = await store.putJson('chat/_size-probe.json', doc);
    process.stdout.write('result: accepted with ' + r.status + '\n');
  } catch (e) {
    process.stdout.write('result: kind=' + e.kind + ' status=' + e.status + ' retryable=' + e.retryable + ' msg=' + e.message + '\n');
  }
  await store.deleteFile('chat/_size-probe.json').catch(() => {});
})();
