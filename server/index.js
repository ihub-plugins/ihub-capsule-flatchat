const express = require('express');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const API_PREFIX = process.env.API_PREFIX || '/api/v1';
const STORAGE_TOKEN = process.env.STORAGE_TOKEN || '';
const DATA_DIR = path.join(__dirname, 'abysschat-data');
const MSGS_DIR = path.join(DATA_DIR, 'messages');

for (const d of [DATA_DIR, MSGS_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function writeJSON(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

function auth(req, res, next) {
  if (!STORAGE_TOKEN) return next();
  const header = req.headers.authorization || '';
  if (header !== 'Bearer ' + STORAGE_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

const app = express();
app.use(express.json({ limit: '100mb' }));

// CORS
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// API router
const api = express.Router();
api.use(auth);

api.get('/health', (req, res) => {
  res.json({ status: 'ok', version: 1 });
});

api.get('/config', (req, res) => {
  const data = readJSON(path.join(DATA_DIR, 'config.json'));
  res.json(data || {});
});

api.put('/config', (req, res) => {
  writeJSON(path.join(DATA_DIR, 'config.json'), req.body);
  res.json({ ok: true });
});

api.get('/sessions', (req, res) => {
  const data = readJSON(path.join(DATA_DIR, 'sessions.json'));
  res.json({ sessions: data?.sessions || [] });
});

api.put('/sessions', (req, res) => {
  writeJSON(path.join(DATA_DIR, 'sessions.json'), { sessions: req.body.sessions || [] });
  // Clean up orphaned message files
  const activeIds = new Set((req.body.sessions || []).map(s => s.id));
  if (fs.existsSync(MSGS_DIR)) {
    for (const f of fs.readdirSync(MSGS_DIR)) {
      if (f.endsWith('.json') && !activeIds.has(f.replace('.json', ''))) {
        fs.unlinkSync(path.join(MSGS_DIR, f));
      }
    }
  }
  res.json({ ok: true });
});

api.get('/sessions/:id/messages', (req, res) => {
  const data = readJSON(path.join(MSGS_DIR, req.params.id + '.json'));
  res.json({ messages: data?.messages || [] });
});

api.put('/sessions/:id/messages', (req, res) => {
  writeJSON(path.join(MSGS_DIR, req.params.id + '.json'), { messages: req.body.messages || [] });
  res.json({ ok: true });
});

api.delete('/sessions/:id', (req, res) => {
  const p = path.join(MSGS_DIR, req.params.id + '.json');
  if (fs.existsSync(p)) fs.unlinkSync(p);
  res.json({ ok: true });
});

app.use(API_PREFIX, api);

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Fallback: serve index.html for unmatched non-API routes
app.use((req, res) => {
  if (req.path.startsWith(API_PREFIX)) return res.status(404).json({ error: 'Not found' });
  const candidates = [
    path.join(__dirname, 'public', req.path.replace(/\/$/, ''), 'index.html'),
    path.join(__dirname, 'public', 'index.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return res.sendFile(p);
  }
  res.status(404).send('Not found');
});

const publicPath = API_PREFIX.replace(/\/api\/v1\/?$/, '') || '';
app.listen(PORT, () => {
  console.log('AbyssChat server running on http://localhost:' + PORT + publicPath);
  console.log('  API:      http://localhost:' + PORT + API_PREFIX);
  console.log('  Data dir: ' + DATA_DIR);
  if (STORAGE_TOKEN) console.log('  Auth:     Bearer token enabled');
});
