require('dotenv').config({ quiet: true });

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { createSendLog } = require('./sendLog');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a non-negative integer.`);
    process.exit(1);
  }
  return value;
}

const API_KEY = process.env.API_KEY || '';
const PORT = intFromEnv('PORT', 3000);
const SEND_DELAY_MS = intFromEnv('SEND_DELAY_MS', 1500);
const MAX_RECIPIENTS = intFromEnv('MAX_RECIPIENTS', 20);
const SESSION_PATH = process.env.SESSION_PATH || '.wwebjs_auth';
const LOG_STORAGE = (process.env.LOG_STORAGE || 'memory').trim().toLowerCase();
const LOG_FILE = process.env.LOG_FILE || 'logs/sends.json';
const MAX_MESSAGE_LENGTH = 4096;

if (LOG_STORAGE !== 'memory' && LOG_STORAGE !== 'file') {
  console.error('LOG_STORAGE must be "memory" or "file".');
  process.exit(1);
}

if (API_KEY.length < 16) {
  console.error('API_KEY is missing or shorter than 16 characters. Set it in .env.');
  process.exit(1);
}

const normalizeNumber = (value) => String(value).replace(/\D/g, '');

// Empty set means "any number is allowed".
const ALLOWED_NUMBERS = new Set(
  (process.env.ALLOWED_NUMBERS || '').split(',').map(normalizeNumber).filter(Boolean),
);

// ---------------------------------------------------------------------------
// WhatsApp client
// ---------------------------------------------------------------------------

let state = 'starting'; // starting | qr | ready | disconnected | auth_failure
let latestQr = null;
let shuttingDown = false;

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: SESSION_PATH }),
});

function setState(next) {
  if (state !== next) console.log(`[whatsapp] state: ${state} -> ${next}`);
  state = next;
}

client.on('qr', (qr) => {
  latestQr = qr;
  setState('qr');
  console.log(`[whatsapp] QR code ready. Open http://localhost:${PORT}/qr?key=<API_KEY> to scan it.`);
});

client.on('authenticated', () => {
  latestQr = null;
  setState('starting'); // linked, still loading chats until "ready"
});

client.on('ready', () => {
  latestQr = null;
  setState('ready');
});

client.on('auth_failure', (message) => {
  latestQr = null;
  setState('auth_failure');
  console.error(`[whatsapp] authentication failed: ${message}`);
});

// On a LOGOUT the library clears the session and shows a new QR by itself.
// For any other reason it destroys the client, so if we're still disconnected
// after a short wait, start it again.
client.on('disconnected', (reason) => {
  latestQr = null;
  setState('disconnected');
  console.warn(`[whatsapp] disconnected: ${reason}`);
  setTimeout(() => {
    if (state === 'disconnected' && !shuttingDown) restartClient();
  }, 10_000);
});

async function restartClient() {
  console.log('[whatsapp] re-initializing client...');
  setState('starting');
  try {
    await client.destroy().catch(() => {});
    await client.initialize();
  } catch (err) {
    console.error(`[whatsapp] re-initialize failed: ${err.message || err}. Retrying in 30s.`);
    setState('disconnected');
    setTimeout(() => {
      if (state === 'disconnected' && !shuttingDown) restartClient();
    }, 30_000);
  }
}

// ---------------------------------------------------------------------------
// Send queue: one message at a time, with a delay between sends
// ---------------------------------------------------------------------------

let queue = Promise.resolve();
let lastSendAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch(() => {}); // a failed task must not block the queue
  return run;
}

function sendOne(number, message) {
  return enqueue(async () => {
    const gap = SEND_DELAY_MS + Math.floor(Math.random() * 501);
    const wait = lastSendAt + gap - Date.now();
    if (wait > 0) await sleep(wait);

    try {
      if (state !== 'ready') return { to: number, status: 'failed', reason: 'WhatsApp client is not ready' };

      const numberId = await client.getNumberId(number);
      if (!numberId) return { to: number, status: 'failed', reason: 'Number is not on WhatsApp' };

      const chatId = numberId._serialized || numberId.$1 || `${number}@c.us`;
      const sent = await client.sendMessage(chatId, message);
      return { to: number, status: 'sent', messageId: sent.id._serialized };
    } catch (err) {
      return { to: number, status: 'failed', reason: err.message || 'Send failed' };
    } finally {
      lastSendAt = Date.now();
    }
  });
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

// Hash both sides so timingSafeEqual gets equal-length buffers.
function isValidKey(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(API_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

function keyFromHeaders(req) {
  const header = req.get('x-api-key');
  if (header) return header;
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  return match ? match[1].trim() : '';
}

function requireApiKey(req, res, next) {
  if (!isValidKey(keyFromHeaders(req))) return res.status(401).json({ error: 'Missing or invalid API key' });
  req.authenticated = true;
  next();
}

// ---------------------------------------------------------------------------
// Send log (shown in the web UI). Console logs stay free of message text.
// ---------------------------------------------------------------------------

const sendLog = createSendLog({ storage: LOG_STORAGE, file: LOG_FILE });

// Records every /send response. Body fields are only kept for authenticated
// requests, so a caller without the key can't write text into the log.
function recordSend(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    const { to, message } = (req.authenticated && req.body) || {};
    sendLog.add({
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      source: req.get('x-wa-relay-source') === 'ui' ? 'ui' : 'api',
      code: res.statusCode,
      to: typeof to === 'string' || Array.isArray(to) ? to : undefined,
      message: typeof message === 'string' ? message : undefined,
      results: body.results,
      error: body.error,
    });
    return json(body);
  };
  next();
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');

app.get('/status', (req, res) => {
  res.json({ state, ready: state === 'ready' });
});

app.get('/ui', (req, res) => {
  if (!isValidKey(typeof req.query.key === 'string' ? req.query.key : '')) {
    return res.status(401).json({ error: 'Missing or invalid API key' });
  }
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.sendFile(path.join(__dirname, 'public', 'ui.html'));
});

app.get('/log', requireApiKey, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ storage: sendLog.storage, entries: sendLog.list() });
});

app.get('/qr', async (req, res) => {
  if (!isValidKey(typeof req.query.key === 'string' ? req.query.key : '')) {
    return res.status(401).json({ error: 'Missing or invalid API key' });
  }

  let body;
  let refresh = true;
  if (state === 'ready') {
    body = '<h1>✅ WhatsApp is linked</h1><p>You can close this page and start sending messages.</p>';
    refresh = false;
  } else if (state === 'qr' && latestQr) {
    const img = await QRCode.toDataURL(latestQr, { width: 300, margin: 2 });
    body = `<h1>Scan to link WhatsApp</h1>
      <img src="${img}" alt="WhatsApp QR code" width="300" height="300">
      <p>On your phone: WhatsApp → Settings → Linked devices → Link a device.</p>
      <p class="muted">This page refreshes automatically.</p>`;
  } else if (state === 'auth_failure') {
    body = '<h1>Authentication failed</h1><p>Stop the server, delete the session folder, then start it again and rescan.</p>';
  } else {
    body = `<h1>Waiting for WhatsApp…</h1><p>State: <code>${state}</code>. This page refreshes automatically.</p>`;
  }

  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  ${refresh ? '<meta http-equiv="refresh" content="5">' : ''}
  <title>wa-relay · Link WhatsApp</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 60px auto; padding: 0 16px; text-align: center; color: #222; }
    img { border: 1px solid #ddd; border-radius: 8px; }
    .muted { color: #777; font-size: 14px; }
  </style>
</head>
<body>${body}</body>
</html>`);
});

app.post('/send', recordSend, requireApiKey, express.json(), async (req, res) => {
  const { to, message } = req.body || {};

  // Validate body
  if (typeof message !== 'string' || message.trim() === '') {
    return res.status(400).json({ error: '"message" must be a non-empty string' });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `"message" must be at most ${MAX_MESSAGE_LENGTH} characters` });
  }
  const list = Array.isArray(to) ? to : [to];
  if (list.length === 0 || !list.every((n) => typeof n === 'string')) {
    return res.status(400).json({ error: '"to" must be a phone number string or an array of them' });
  }
  const numbers = [...new Set(list.map(normalizeNumber))];
  if (numbers.some((n) => n === '')) {
    return res.status(400).json({ error: '"to" contains a value with no digits' });
  }
  if (numbers.length > MAX_RECIPIENTS) {
    return res.status(400).json({ error: `Too many recipients (max ${MAX_RECIPIENTS})` });
  }

  if (state !== 'ready') {
    return res.status(503).json({ error: 'WhatsApp is not linked yet', state });
  }

  // Skip numbers outside the allowlist; queue the rest
  const results = await Promise.all(
    numbers.map((number) =>
      ALLOWED_NUMBERS.size > 0 && !ALLOWED_NUMBERS.has(number)
        ? { to: number, status: 'skipped', reason: 'Number is not in ALLOWED_NUMBERS' }
        : sendOne(number, message),
    ),
  );

  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`[send] sent=${count('sent')} failed=${count('failed')} skipped=${count('skipped')}`);

  res.status(count('sent') > 0 ? 200 : 422).json({ results });
});

// Malformed JSON and other errors: JSON instead of Express's HTML page
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(`[http] ${err.message}`);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// Start and shutdown
// ---------------------------------------------------------------------------

// Bound to localhost: use a reverse proxy or tunnel to reach it from elsewhere.
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[http] wa-relay listening on http://localhost:${PORT}`);
  console.log(`[http] web UI: http://localhost:${PORT}/ui?key=<API_KEY> (send log: ${LOG_STORAGE === 'file' ? LOG_FILE : 'memory'})`);
});
server.on('error', (err) => {
  console.error(`[http] could not start server: ${err.message}`);
  process.exit(1);
});

client.initialize().catch(async (err) => {
  console.error(`[whatsapp] failed to start: ${err.message || err}`);
  console.error('See the Troubleshooting section of the README (Chromium on Linux).');
  await client.destroy().catch(() => {}); // don't leave Chromium running
  process.exit(1);
});

// Keep the relay alive if the library rejects inside one of its own listeners.
process.on('unhandledRejection', (err) => {
  console.error(`[process] unhandled rejection: ${err && err.message ? err.message : err}`);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[process] ${signal} received, shutting down...`);
  server.close();
  try {
    await client.destroy();
  } catch (err) {
    console.error(`[whatsapp] destroy failed: ${err.message}`);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
