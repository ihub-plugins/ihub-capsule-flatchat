#!/usr/bin/env node
/*
 * Inlines src/server-store.js into index.html between the INLINE markers.
 *
 * The app must stay a single HTML file (contract §2: index.html + a generic
 * HTTP server + pre-created data/), so the store cannot be a separate <script
 * src>. src/server-store.js is the single source of truth; this script copies
 * it verbatim. `node test/inline-sync.test.js` fails if the copy ever drifts.
 *
 *   node scripts/inline-store.js          # write
 *   node scripts/inline-store.js --check  # verify only (exit 1 on drift)
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const SOURCE = path.join(root, 'src', 'server-store.js');
const TARGET = path.join(root, 'index.html');
const START = '/* INLINE-START src/server-store.js */';
const END = '/* INLINE-END src/server-store.js */';

const source = fs.readFileSync(SOURCE, 'utf8');
const html = fs.readFileSync(TARGET, 'utf8');

const startIdx = html.indexOf(START);
const endIdx = html.indexOf(END);
if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
  console.error('markers not found in index.html — expected:\n  ' + START + '\n  ' + END);
  process.exit(2);
}

const current = html.slice(startIdx + START.length, endIdx);
const next = html.slice(0, startIdx + START.length) + '\n' + source + '\n' + html.slice(endIdx);
const inSync = current.trim() === source.trim();

if (process.argv.includes('--check')) {
  if (inSync) { console.log('index.html inline block matches src/server-store.js'); process.exit(0); }
  console.error('DRIFT: index.html inline block differs from src/server-store.js — run `node scripts/inline-store.js`');
  process.exit(1);
}

if (inSync) { console.log('already in sync (' + source.length + ' bytes)'); process.exit(0); }
fs.writeFileSync(TARGET, next, 'utf8');
console.log('inlined src/server-store.js -> index.html (' + source.length + ' bytes)');
