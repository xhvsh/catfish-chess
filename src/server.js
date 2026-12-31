import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SERVER, PATHS, MODE_BY_ID, MIN_LEVEL, MAX_LEVEL, START_FEN } from './config.js';
import { BotManager } from './manager.js';
import { LeaderboardService } from './leaderboard.js';
import { replay } from './chessUtil.js';

const manager = new BotManager({ engineTuningFile: PATHS.engineTuning });
const leaderboard = new LeaderboardService();
const sseClients = new Set();
let ready = false;
let initError = null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function broadcast(event, data) {
  if (!sseClients.size) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

function statePayload() {
  if (ready) return { ...manager.snapshot(), ready: true };
  return {
    ok: !initError,
    ready: false,
    starting: !initError,
    status: initError ? 'error' : 'starting',
    error: initError ? initError.message : null,
    now: Date.now(),
  };
}

// Pick the account a request acts on: an explicit uid, otherwise the selected account.
function targetBot(uid) {
  const key = typeof uid === 'string' && uid.trim() ? uid.trim() : manager.selectedUid;
  const bot = manager.bot(key);
  return bot ? { bot, uid: bot.uid } : null;
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { /* keep raw */ }
  const rootDir = PATHS.public;
  const file = path.normalize(path.join(rootDir, rel));
  if (!file.startsWith(rootDir + path.sep)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { ok: false, error: 'Not found' });
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': st.size,
    });
    fs.createReadStream(file).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  if (p === '/api/state' && method === 'GET') return sendJson(res, 200, statePayload());

  if (p === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(statePayload())}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  if (p === '/api/health' && method === 'GET') {
    if (!ready) {
      return sendJson(res, 200, {
        ok: !initError, ready: false, status: initError ? 'error' : 'starting', error: initError?.message || null,
        engine: { name: null, ready: false, lastSearch: null, error: null }, busy: false, accounts: 0, running: 0,
        uptimeSec: Math.round(process.uptime()),
      });
    }
    return sendJson(res, 200, { ...manager.health(), ready: true, uptimeSec: Math.round(process.uptime()) });
  }

  if (!ready) return sendJson(res, 503, { ok: false, error: initError ? `Bot failed to start: ${initError.message}` : 'Bot is starting' });

  if (p === '/api/history' && method === 'GET') {
    const t = targetBot(url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const raw = Number(url.searchParams.get('limit') ?? 200);
    const limit = Number.isFinite(raw) ? Math.max(1, Math.min(1000, Math.floor(raw))) : 200;
    return sendJson(res, 200, {
      ok: true, uid: t.uid, meta: t.bot.historyMeta, total: t.bot.history.length,
      games: t.bot.history.slice(0, limit),
    });
  }

  // One finished game move by move, to play it back.
  if (p === '/api/replay' && method === 'GET') {
    const t = targetBot(url.searchParams.get('uid'));
    const game = t?.bot.history.find((h) => h.gameId === url.searchParams.get('gameId'));
    if (!game) return sendJson(res, 404, { ok: false, error: 'This game is not in your history' });
    const { moves } = replay(game.moves || []);
    return sendJson(res, 200, {
      ok: true, start: START_FEN, whole: moves.length === (game.moves || []).length,
      plies: moves.map((m) => ({ san: m.san, from: m.from, to: m.to, color: m.color, fen: m.after })),
    });
  }

  if (p === '/api/chats' && method === 'GET') {
    const accounts = manager.accountsView().map((a) => ({ uid: a.uid, username: a.username || null, isAnonymous: a.isAnonymous === true }));
    return sendJson(res, 200, { ok: true, accounts, chats: manager.chatsView() });
  }

  if (p === '/api/leaderboard' && method === 'GET') {
    const t = targetBot(url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const force = /^(1|true|yes)$/i.test(url.searchParams.get('refresh') || '');
    try {
      const payload = await leaderboard.get(t.uid, { force });
      return sendJson(res, 200, { ok: true, ...payload });
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e?.message || 'Leaderboard is unavailable', uid: t.uid });
    }
  }

  if (p === '/api/queue' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const { bot, uid } = t;
    const modeId = body?.mode ?? bot.settings.mode;
    const mode = MODE_BY_ID[modeId];
    if (!mode) return sendJson(res, 400, { ok: false, error: 'Unknown mode' });
    if (bot.busy) return sendJson(res, 409, { ok: false, error: 'Bot is busy', status: bot.status, uid });
    bot.enqueue(mode.id).catch((e) => bot.addLog('error', `Queue crashed: ${e.message}`));
    return sendJson(res, 202, { ok: true, queued: true, uid, mode: mode.id });
  }

  if (p === '/api/cancel' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await t.bot.cancel();
    return sendJson(res, 200, { ...r, uid: t.uid });
  }

  if (p === '/api/auto' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await t.bot.setAuto(!!body.enabled, body.mode ?? null);
    return sendJson(res, r.ok ? 200 : 400, { ...r, uid: t.uid });
  }

  if ((p === '/api/manual' || p === '/api/move' || p === '/api/resign' || p === '/api/draw' || p === '/api/chat') && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = p === '/api/manual' ? t.bot.setManual(!!body.enabled)
      : p === '/api/move' ? await t.bot.playManual(body.uci, body.fen ?? null)
      : p === '/api/chat' ? await t.bot.sendChat(body.text, typeof body.gameId === 'string' ? body.gameId : null)
      : p === '/api/draw' ? await t.bot.draw(body.action)
        : await t.bot.resign();
    return sendJson(res, r.ok ? 200 : 409, { ...r, uid: t.uid });
  }

  if (p === '/api/chat/edit' && method === 'POST') {
    const body = await readJson(req);
    const valid = body && typeof body.uid === 'string' && body.uid && typeof body.gameId === 'string' && body.gameId
      && Number.isInteger(body.index) && typeof body.old === 'string' && (body.text === null || typeof body.text === 'string');
    if (!valid) return sendJson(res, 400, { ok: false, error: 'Invalid message' });
    const t = targetBot(body.uid);
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await t.bot.editChat(body.gameId, body.index, body.old, body.text);
    return sendJson(res, r.ok ? 200 : 409, r);
  }

  if (p === '/api/chats/delete' && method === 'POST') {
    const body = await readJson(req);
    if (body === null || typeof body.uid !== 'string' || !body.uid || typeof body.gameId !== 'string') return sendJson(res, 400, { ok: false, error: 'Invalid chat' });
    const ok = !!targetBot(body.uid)?.bot.chats.remove(body.gameId);
    return sendJson(res, ok ? 200 : 404, ok ? { ok } : { ok, error: 'This chat is already gone' });
  }

  if (p === '/api/avatar' && method === 'POST') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (body === null || (body.image !== null && (typeof body.image !== 'string' || !body.image))) return sendJson(res, 400, { ok: false, error: 'Invalid picture' });
    const t = typeof body.uid === 'string' && body.uid ? targetBot(body.uid) : null;
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await t.bot.setAvatar(body.image === null ? null : Buffer.from(body.image, 'base64'));
    return sendJson(res, r.ok ? 200 : 400, { ...r, uid: t.uid });
  }

  if (p === '/api/username' && method === 'POST') {
    const body = await readJson(req);
    if (body === null || typeof body.username !== 'string') return sendJson(res, 400, { ok: false, error: 'Invalid name' });
    const t = typeof body.uid === 'string' && body.uid ? targetBot(body.uid) : null;
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await t.bot.setUsername(body.username);
    return sendJson(res, r.ok ? 200 : 400, { ...r, uid: t.uid });
  }

  if (p === '/api/settings' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const patch = {};
    if (body.mode !== undefined) patch.mode = body.mode;
    if (body.autoQueue !== undefined) patch.autoQueue = !!body.autoQueue;
    if (body.engineAuto !== undefined) patch.engineAuto = !!body.engineAuto;
    if (body.engine && typeof body.engine === 'object') patch.engine = body.engine;
    if (body.autoChat && typeof body.autoChat === 'object') patch.autoChat = body.autoChat;
    const r = manager.updateSettings(t.uid, patch);
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/sync' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const t = targetBot(body?.uid ?? url.searchParams.get('uid'));
    if (!t) return sendJson(res, 404, { ok: false, error: 'Unknown account' });
    const r = await manager.syncProfile(t.uid);
    return sendJson(res, r.ok ? 200 : 404, r);
  }

  // ---------------- multiple accounts running side by side ----------------

  if (p === '/api/select' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    if (typeof body.uid !== 'string' || !body.uid) return sendJson(res, 400, { ok: false, error: 'Missing account id' });
    const r = manager.select(body.uid);
    return sendJson(res, r.ok ? 200 : 404, r);
  }

  if (p === '/api/queue-all' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const modeId = body?.mode ?? null;
    if (modeId !== null && !MODE_BY_ID[modeId]) return sendJson(res, 400, { ok: false, error: 'Unknown mode' });
    const r = manager.queueAll(modeId);
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/accounts' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true, activeUid: manager.selectedUid, selectedUid: manager.selectedUid, accounts: manager.accountsView(),
    });
  }

  // Legacy alias: switching the visible account never touches tokens or other bots' games.
  if (p === '/api/accounts/switch' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    if (typeof body.uid !== 'string' || !body.uid) return sendJson(res, 400, { ok: false, error: 'Missing account id' });
    const r = manager.select(body.uid);
    return sendJson(res, r.ok ? 200 : 404, r);
  }

  if (p === '/api/accounts/anonymous' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    let level;
    if (body.level !== undefined && body.level !== null && body.level !== '') {
      level = Number(body.level);
      if (!Number.isInteger(level) || level < MIN_LEVEL || level > MAX_LEVEL) {
        return sendJson(res, 400, { ok: false, error: `Starting Elo must be a whole number between ${MIN_LEVEL} and ${MAX_LEVEL}` });
      }
    }
    try {
      const r = await manager.addAnonymousAccount({ activate: body.activate !== false, level });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message });
    }
  }

  if (p === '/api/accounts/email' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password) return sendJson(res, 400, { ok: false, error: 'Email and password are required' });
    try {
      const r = await manager.addEmailAccount(email, password, { activate: body.activate !== false });
      return sendJson(res, 200, r);
    } catch (e) {
      console.warn(`[accounts] Email sign-in failed: ${e.message}`);
      return sendJson(res, 401, { ok: false, error: e.message });
    }
  }

  if (p === '/api/accounts/google' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    if (typeof body.idToken !== 'string' || typeof body.refreshToken !== 'string' || !body.idToken || !body.refreshToken) {
      return sendJson(res, 400, { ok: false, error: 'Google sign-in did not return a session' });
    }
    try {
      const r = await manager.addGoogleAccount({ idToken: body.idToken, refreshToken: body.refreshToken }, { activate: body.activate !== false });
      return sendJson(res, 200, r);
    } catch (e) {
      console.warn(`[accounts] Google sign-in failed: ${e.message}`);
      return sendJson(res, 401, { ok: false, error: e.message });
    }
  }

  if (p === '/api/accounts/remove' && method === 'POST') {
    const body = await readJson(req);
    if (body === null) return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    if (typeof body.uid !== 'string' || !body.uid) return sendJson(res, 400, { ok: false, error: 'Missing account id' });
    const r = await manager.removeAccount(body.uid);
    const status = r.ok ? 200 : (r.busy ? 409 : (r.error === 'Unknown account' ? 404 : 400));
    return sendJson(res, status, r);
  }

  return sendJson(res, 404, { ok: false, error: 'Unknown API route' });
}

function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`); } catch {
    return sendJson(res, 400, { ok: false, error: 'Bad request' });
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => {
      try { sendJson(res, 500, { ok: false, error: e.message }); } catch { /* ignore */ }
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  serveStatic(req, res, url.pathname);
}

const server = http.createServer(handleRequest);
// Also listen on the IPv6 loopback so the dashboard opens at http://localhost:<port>
// (browsers resolve "localhost" to ::1 first on Windows). Browser Google sign-in needs the
// "localhost" origin, which is authorised in the Checkmate Firebase project.
const server6 = http.createServer(handleRequest);
server6.on('error', () => { /* IPv6 loopback unavailable: 127.0.0.1 still serves the dashboard */ });
server6.listen(SERVER.port, '::1');

manager.on('state', () => { if (ready) broadcast('state', statePayload()); });
manager.on('result', (r) => broadcast('result', r));
manager.on('chat', (chat) => { if (ready) broadcast('chat', chat); });

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[server] Port ${SERVER.port} is already in use. Catfish may already be running at http://localhost:${SERVER.port}`);
  } else {
    console.error(`[server] ${e.message}`);
  }
  process.exit(1);
});

function openDashboard() {
  const url = `http://localhost:${SERVER.port}`;
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true });
      child.on('error', () => {});
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    }
  } catch { /* opening the browser is best effort */ }
}

server.listen(SERVER.port, SERVER.host, () => {
  console.log(`Catfish dashboard: http://localhost:${SERVER.port} (also http://${SERVER.host}:${SERVER.port})`);
  if (process.env.CATFISH_OPEN === '1') openDashboard();
  manager.init().then(() => {
    ready = true;
    broadcast('state', statePayload());
    // Warm the selected account's leaderboard in the background so the first open is instant.
    if (manager.selectedUid) leaderboard.get(manager.selectedUid).catch(() => {});
  }).catch((e) => {
    initError = e;
    console.error(`[manager] init failed: ${e.message}`);
    broadcast('state', statePayload());
  });
});

// A long-running bot should log a stray promise rejection instead of dying mid-game.
process.on('unhandledRejection', (e) => {
  console.error(`[process] unhandled rejection: ${e?.message || e}`);
});
process.on('uncaughtException', (e) => {
  console.error(`[process] uncaught exception: ${e?.stack || e}`);
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n[server] ${signal}, shutting down`);
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  sseClients.clear();
  try { server.close(); } catch { /* ignore */ }
  try { server6.close(); } catch { /* ignore */ }
  // Stop every bot; a game that ended while shutting down must still settle cleanly.
  try { await manager.shutdown(); } catch { /* ignore */ }
  const deadline = Date.now() + 20000;
  while ([...manager.bots.values()].some((b) => b.busy) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGBREAK', () => shutdown('SIGBREAK'));
