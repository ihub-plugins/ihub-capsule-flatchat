/*
 * Focused probe: what a reader sees while a writer is PUTting the same file.
 * Justifies the contract rule "a 200 with an empty or truncated body is a torn
 * read: retry, never treat it as an empty store".
 *
 *   node docs/contract/race-probe.js --base http://127.0.0.1:3113/data
 */
'use strict';

const path = require('path');
const M = require(path.join(__dirname, 'contract-merge.js'));

function arg(name, dflt) { const i = process.argv.indexOf('--' + name); return i === -1 ? dflt : process.argv[i + 1]; }
const BASE = (arg('base', '') || '').replace(/\/+$/, '');
const FILE = arg('file', 'index.json');
const WRITES = parseInt(arg('writes', '40'), 10);
const READERS = parseInt(arg('readers', '6'), 10);

const store = M.createFileStore({ baseURL: BASE, auth: { type: 'none' } });
const tally = {};
function bump(k) { tally[k] = (tally[k] || 0) + 1; }

(async function main() {
  console.log('# torn-read probe  base=' + BASE + '  file=' + FILE + '  writes=' + WRITES + '  readers=' + READERS);
  const base = (await store.getJson(FILE)).data || M.emptyIndex();
  let stop = false;
  const readers = [];
  for (let r = 0; r < READERS; r++) {
    readers.push((async () => {
      while (!stop) {
        try {
          const res = await fetch(BASE + '/' + FILE, { headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
          const text = await res.text();
          if (res.status !== 200) { bump('http ' + res.status); continue; }
          if (text === '') { bump('200 EMPTY body (torn)'); continue; }
          try { JSON.parse(text); bump('200 ok'); } catch (e) { bump('200 TRUNCATED body (torn)'); }
        } catch (e) {
          bump('network error (' + (e && e.cause && e.cause.code || e.code || 'fetch failed') + ')');
        }
      }
    })());
  }
  for (let w = 0; w < WRITES; w++) {
    const doc = { ...base, updatedAt: Date.now() + w, sessions: (base.sessions || []).concat([{ id: 'race' + w.toString(36), title: 'race', createdAt: 1, updatedAt: 1 + w }]) };
    try {
      const r = await store.putJson(FILE, doc);
      bump('PUT ' + r.status);
    } catch (e) { bump('PUT err ' + e.kind + ' ' + e.status); }
  }
  await new Promise(r => setTimeout(r, 200));
  stop = true;
  await Promise.all(readers);
  console.log(JSON.stringify(tally, null, 2));
  const torn = Object.entries(tally).filter(([k]) => k.includes('torn')).reduce((a, [, v]) => a + v, 0);
  console.log('\ntorn reads: ' + torn + ' / ' + Object.entries(tally).filter(([k]) => k.startsWith('200')).reduce((a, [, v]) => a + v, 0) + ' successful GETs');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(2); });
