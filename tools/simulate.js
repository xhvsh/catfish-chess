// End-to-end game runner + settlement verifier.
//
// Queues the bot through its HTTP API, feeds a second account (the "sparring" account) into the
// same matchmaking collector, plays the game against the bot if the two are matched together
// (if the bot is matched with a real player instead, that game is simply watched), then checks
// the bot's post-game settlement against an independently computed expectation.
//
// Usage: node tools/simulate.js [mode=180+2] [--think=300] [--max=240]
// Sparring account: data/opponent.json if present, otherwise probe/auth2.json (tokens refreshed and saved).
// The bot server must be running (default http://127.0.0.1:8787).

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Chess } from 'chess.js';
import { FIREBASE, SERVER, MODE_BY_ID, ROOT, isTerminalStatus } from '../src/config.js';
import { plain } from '../src/firebase.js';
import { settle, OUTCOME } from '../src/rating.js';
import { materialDiffFor, pliesFromFen } from '../src/chessUtil.js';

const DOCS = FIREBASE.documentsBase;
const DOC_ROOT = FIREBASE.documentRoot;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const pad = (s, n) => String(s).padEnd(n);

const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
const posArgs = args.filter((a) => !a.startsWith('--'));
const modeId = posArgs[0] || '180+2';
const mode = MODE_BY_ID[modeId];
if (!mode) { console.error(`unknown mode ${modeId}`); process.exit(2); }
const thinkMs = Number(flags.think ?? 300);
const maxSec = Number(flags.max ?? 240);
const baseUrl = `http://${SERVER.host}:${SERVER.port}`;

// ---------- sparring account ----------

const oppFile = process.env.OPPONENT_AUTH
  || (fs.existsSync(path.join(ROOT, 'data', 'opponent.json')) ? path.join(ROOT, 'data', 'opponent.json') : path.join(ROOT, 'probe', 'auth2.json'));
if (!fs.existsSync(oppFile)) { console.error(`opponent auth file not found: ${oppFile}`); process.exit(2); }

async function refreshOpponent() {
  const cur = JSON.parse(fs.readFileSync(oppFile, 'utf8'));
  const r = await fetch(FIREBASE.refreshUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: cur.refreshToken }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`opponent token refresh failed (${r.status}): ${JSON.stringify(j).slice(0, 200)}`);
  const next = { idToken: j.id_token, refreshToken: j.refresh_token, localId: j.user_id, at: Date.now() };
  fs.writeFileSync(oppFile, JSON.stringify(next, null, 2));
  return next;
}

let opp = await refreshOpponent();
const OPP_UID = opp.localId;

async function ofx(method, p, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(`${DOCS}${p}`, {
      method,
      headers: { authorization: `Bearer ${opp.idToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && attempt === 0) { opp = await refreshOpponent(); continue; }
    const text = await r.text();
    let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = text; }
    return { ok: r.ok, status: r.status, body: parsed };
  }
}

const maskQuery = (paths) => paths.map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');

async function api(pathname, body) {
  const r = await fetch(`${baseUrl}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, ...j };
}

// ---------- local helpers ----------

// Server clock (Google's Date header is rounded to the second, so we allow up to ~1s skew).
let serverOffset = 0;
async function syncClock() {
  const r = await fetch(`${DOCS}/users/${OPP_UID}`, { headers: { authorization: `Bearer ${opp.idToken}` } });
  const d = r.headers.get('date');
  if (d) { const off = Date.parse(d) - Date.now(); if (Math.abs(off) < 120000) serverOffset = off; }
  await r.text();
}
const sNow = () => Date.now() + serverOffset;

const posOf = (sq) => (Number(sq[1]) - 1) * 8 + (7 - (sq.charCodeAt(0) - 97));
const parseTs = (s) => (s ? Date.parse(s) : null);
const other = (c) => (c === 'w' ? 'b' : 'w');

async function getUser(uid) {
  const r = await ofx('GET', `/users/${uid}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`could not read user ${uid}: ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  return plain(r.body);
}
async function getGameRaw(gid) {
  const r = await ofx('GET', `/games/${gid}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`could not read game ${gid}: ${r.status}`);
  return plain(r.body);
}

function pickMove(fen, rng = Math.random) {
  const c = new Chess(fen);
  const moves = c.moves({ verbose: true });
  if (!moves.length) return null;
  const score = (m) => {
    let s = 0;
    if (m.captured) s += { p: 1, n: 3, b: 3, r: 5, q: 9 }[m.captured] || 0;
    if (m.promotion) s += 8;
    if (m.san.includes('+')) s += 1;
    if (m.san.includes('#')) s += 100;
    return s + rng() * 2.5;
  };
  moves.sort((a, b) => score(b) - score(a));
  return moves[0];
}

// ---------- pre-flight ----------

const health = await api('/api/health');
if (!health.ok || !health.ready) { console.error('bot server is not ready:', health); process.exit(2); }
const state0 = await api('/api/state');
if (state0.busy || state0.status !== 'idle') { console.error(`bot is not idle (status=${state0.status}, busy=${state0.busy})`); process.exit(2); }
const originalMode = state0.settings?.mode || '600+0'; // restored in finally so a sim never clobbers the user's choice
const BOT_UID = state0.account.uid;
await syncClock();

const oppUserBefore = await getUser(OPP_UID);
if (!oppUserBefore) throw new Error(`sparring account ${OPP_UID} has no user profile`);
const botUserBefore = await getUser(BOT_UID);
if (!botUserBefore) throw new Error(`bot account ${BOT_UID} has no user profile`);
log(`bot ${BOT_UID} (level ${botUserBefore.level}) + sparring ${OPP_UID} (level ${oppUserBefore.level}) · mode ${mode.label} (${modeId}), think ${thinkMs}ms, clock offset ${serverOffset}ms`);

// ---------- queue: bot first, sparring account joins the same collector ----------

let oppReq = null;
let oppColl = null;
let gid = null;
let matchedVia = null;
let ourQueueCancelled = false;
const t0 = Date.now();
const deadline = t0 + maxSec * 1000;

async function createOppReq(coll) {
  const reqBody = {
    fields: {
      player: { referenceValue: `${DOC_ROOT}/users/${OPP_UID}` },
      gameType: { mapValue: { fields: { gameTime: { integerValue: String(mode.gameTime) }, moveTime: { integerValue: String(mode.moveTime) } } } },
      level: { integerValue: String(Number(oppUserBefore.level ?? 800)) },
      timestamp: { timestampValue: new Date(sNow()).toISOString() },
    },
  };
  const created = await ofx('POST', `/${coll}`, reqBody);
  if (!created.ok) throw new Error(`sparring queue request failed (${created.status}): ${JSON.stringify(created.body).slice(0, 200)}`);
  oppReq = String(created.body.name).split('/').pop();
  log('sparring queued', oppReq, 'in', coll);
}

try {
  const queued = await api('/api/queue', { mode: modeId });
  if (!queued.ok) throw new Error(`queue failed: ${JSON.stringify(queued)}`);
  log('bot queued, waiting for its collector…');
  let coll = null;
  for (let i = 0; i < 100 && !coll; i++) {
    const s = await api('/api/state');
    if (s.queue?.active && s.queue.coll) coll = s.queue.coll;
    else await sleep(60);
  }
  if (!coll) throw new Error('bot never reported an active collector');
  oppColl = coll;
  log(`bot collector: ${coll} (${(await api('/api/state')).queue.source})`);
  await createOppReq(coll);

  // Wait until the bot is matched with someone (our sparring account or a real player).
  const matchDeadline = Math.min(deadline, Date.now() + 60000);
  while (!gid && Date.now() < matchDeadline) {
    await sleep(120);
    if (oppReq) {
      const r = await ofx('GET', `/${oppColl}/${oppReq}`);
      if (r.status === 404) {
        log('sparring request vanished without a gameId, recreating');
        oppReq = null;
        await createOppReq(oppColl);
      } else if (r.ok) {
        const id = plain(r.body)?.gameId;
        if (id) {
          const gg = await getGameRaw(String(id));
          if (gg && (gg.whitePlayer === BOT_UID || gg.blackPlayer === BOT_UID)) {
            gid = String(id); matchedVia = 'sparring-vs-bot';
            break;
          }
          log(`sparring request was matched into ${id} (not with the bot), recreating`);
          await ofx('DELETE', `/${oppColl}/${oppReq}`);
          oppReq = null;
          await sleep(300 + Math.floor(Math.random() * 500));
          if (Date.now() < matchDeadline) await createOppReq(oppColl);
          continue;
        }
      }
    }
    const s = await api('/api/state');
    const cand = (s.live?.active ? s.live.id : null) || s.queue?.gameId || null;
    if (cand) {
      const gg = await getGameRaw(String(cand));
      if (gg && (gg.whitePlayer === BOT_UID || gg.blackPlayer === BOT_UID)) {
        gid = String(cand);
        matchedVia = gg.whitePlayer === OPP_UID || gg.blackPlayer === OPP_UID ? 'sparring-vs-bot' : 'bot-vs-real';
        break;
      }
    }
    if (s.status === 'idle' && !s.busy && !s.queue?.active && !s.live?.active) throw new Error('bot queue ended without a match');
  }
  if (!gid) throw new Error('no match for the bot within 60s');

  // Remove our queue request if it is still around (never touch anyone else's).
  if (oppReq) {
    try { await ofx('DELETE', `/${oppColl}/${oppReq}`); } catch { /* ignore */ }
    oppReq = null;
  }

  // ---------- inspect the matched game ----------

  let g = await getGameRaw(gid);
  if (!g) throw new Error(`game ${gid} not readable`);
  const botColor = g.whitePlayer === BOT_UID ? 'w' : 'b';
  const oppColor = other(botColor);
  const oppUid = botColor === 'w' ? g.blackPlayer : g.whitePlayer;
  const simPlays = oppUid === OPP_UID;
  const oppUserAtMatch = await getUser(oppUid).catch(() => null);
  const oppLevel = Number(oppUserAtMatch?.level ?? 800);
  const oppName = oppUserAtMatch?.username || `#AU#${oppUid}`;
  const createdTs = parseTs(g.createdTime) || sNow();
  log(`matched via ${matchedVia}: game ${gid} · bot plays ${botColor === 'w' ? 'white' : 'black'} vs ${simPlays ? 'sparring account' : 'real player'} ${oppName} (${oppLevel})`);
  if (!simPlays) log('NOTE: bot was matched with a real player; the simulator will only watch this game and verify settlement.');
  if (parseTs(g.lastMove?.timestamp) && pliesFromFen(g.gameFEN) === 0) {
    log(`note: game already has lastMove at start: ${JSON.stringify(g.lastMove)}`);
  }

  let myBaseline = mode.gameTime * 1000; // sparring clock at the start of its turn
  let myMoves = 0;
  let sawLive = false;
  let finalDoc = null;
  let lastLoggedFen = g.gameFEN;

  if (simPlays) {
    const myStatus = oppColor === 'w' ? 'JOINED_W' : 'JOINED_B';
    if (g.status !== myStatus && g.status !== 'STARTED') {
      const joinRes = await ofx('PATCH', `/games/${gid}?${maskQuery(['status', 'timestamp'])}`, {
        fields: { status: { stringValue: myStatus }, timestamp: { timestampValue: new Date(sNow()).toISOString() } },
      });
      if (!joinRes.ok) throw new Error(`sparring join failed (${joinRes.status}) ${JSON.stringify(joinRes.body).slice(0, 160)}`);
      log('sparring joined as', myStatus);
    }
  }

  const inc = mode.moveTime * 1000;
  while (Date.now() < deadline) {
    await sleep(100);
    const r = await ofx('GET', `/games/${gid}`);
    if (!r.ok) continue;
    g = plain(r.body);
    if (g.gameFEN !== lastLoggedFen) {
      lastLoggedFen = g.gameFEN;
      if (!simPlays) log(`board: ${g.gameFEN.split(' ')[0]} · last move by ${g.lastMove?.playerId === BOT_UID ? 'bot' : 'opponent'} · status ${g.status}`);
    }
    if (isTerminalStatus(g.status)) { finalDoc = g; break; }
    if (!sawLive) {
      const s = await api('/api/state');
      if (s.live && s.live.id === gid && s.live.active) {
        sawLive = true;
        log(`live preview ok: fen=${s.live.fen.split(' ')[0]} turn=${s.live.turn} waitingFor=${s.live.waitingFor} clocks w=${s.live.clocks.w.ms}ms/${s.live.clocks.w.ticking} b=${s.live.clocks.b.ms}ms/${s.live.clocks.b.ticking} status=${s.status}`);
      }
    }
    if (!simPlays) continue;
    const fen = g.gameFEN;
    const turn = fen.split(' ')[1];
    if (turn !== oppColor) continue;
    // my turn
    const turnStart = g.lastMove?.playerId === BOT_UID && g.lastMove?.timestamp
      ? parseTs(g.lastMove.timestamp)
      : (pliesFromFen(fen) === 0 ? createdTs : (parseTs(g.timestamp) || sNow()));
    if (myBaseline <= 0) break;
    await sleep(thinkMs + Math.floor(Math.random() * 150));
    // re-read before moving: the game may have ended or the position may have changed
    const r2 = await ofx('GET', `/games/${gid}`);
    if (!r2.ok) continue;
    const g2 = plain(r2.body);
    if (isTerminalStatus(g2.status)) { finalDoc = g2; break; }
    if (g2.gameFEN !== fen) continue;
    const tsMove = Math.max(sNow(), turnStart);
    const remainingAtMove = myBaseline - Math.max(0, tsMove - turnStart);
    if (remainingAtMove <= 0) { log('sparring account flagged on time (simulator)'); break; }
    const mv = pickMove(fen);
    if (!mv) break;
    const c = new Chess(fen);
    const res = c.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    const after = c.fen();
    const stamp = new Date(tsMove).toISOString();
    const clockField = oppColor === 'w' ? 'whitePlayerCurrentTime' : 'blackPlayerCurrentTime';
    const fields = {
      gameFEN: { stringValue: after },
      timestamp: { timestampValue: stamp },
      lastMove: { mapValue: { fields: {
        playerId: { stringValue: OPP_UID },
        positionFrom: { integerValue: String(posOf(res.from)) },
        positionTo: { integerValue: String(posOf(res.to)) },
        timestamp: { timestampValue: stamp },
      } } },
      [clockField]: { integerValue: String(Math.round(myBaseline)) },
    };
    const patchRes = await ofx('PATCH', `/games/${gid}?${maskQuery(['gameFEN', 'timestamp', 'lastMove', clockField])}`, { fields });
    if (!patchRes.ok) { log('move write failed', patchRes.status, JSON.stringify(patchRes.body).slice(0, 120)); continue; }
    myBaseline = myBaseline + inc - Math.max(0, tsMove - turnStart);
    myMoves++;
    log(`sparring ${myMoves}: ${res.san}  (clock ${(remainingAtMove / 1000).toFixed(1)}s)`);
  }

  if (!finalDoc) {
    const r = await ofx('GET', `/games/${gid}`);
    if (r.ok && isTerminalStatus(plain(r.body).status)) finalDoc = plain(r.body);
  }
  if (!finalDoc) {
    const s = await api('/api/state');
    throw new Error(`game did not finish within ${maxSec}s (game status=${g.status}, bot status=${s.status}, fen=${g.gameFEN})`);
  }

  log(`FINAL: status=${finalDoc.status} reason=${finalDoc.resultReason} plies=${pliesFromFen(finalDoc.gameFEN)} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  log('final FEN:', finalDoc.gameFEN);

  // ---------- wait for the bot to settle ----------

  let histRec = null;
  for (let i = 0; i < 150 && !histRec; i++) {
    const h = await api('/api/history?limit=10');
    histRec = (h.games || []).find((x) => x.gameId === gid) || null;
    if (!histRec) await sleep(150);
  }
  if (!histRec) throw new Error('bot did not record the game in its history within 22s');
  log(`bot history: result=${histRec.result} reason=${histRec.reason} rated=${histRec.rated} level ${histRec.oldLevel} -> ${histRec.newLevel} (${histRec.delta >= 0 ? '+' : ''}${histRec.delta}) noPoints=${histRec.noPoints} plies=${histRec.plies} moves=${histRec.moves.length}`);

  // ---------- independent settlement expectation ----------

  const freshUserDoc = await getUser(BOT_UID);
  const endedTs = parseTs(finalDoc.timestamp) || Date.now();
  const nowDate = new Date(endedTs);
  const status = finalDoc.status;
  const reason = finalDoc.resultReason;
  const botIsWhite = finalDoc.whitePlayer === BOT_UID;
  const myColorOfBot = botIsWhite ? 'w' : 'b';
  const win = (c) => ({ outcome: c === myColorOfBot ? OUTCOME.WIN : OUTCOME.LOSE, result: c === myColorOfBot ? 'win' : 'loss' });
  let cls;
  if (status === 'FINISHED_W') cls = win('w');
  else if (status === 'FINISHED_B') cls = win('b');
  else if (status === 'GIVE_UP_W') cls = win('b');
  else if (status === 'GIVE_UP_B') cls = win('w');
  else if (status === 'DRAW') cls = { outcome: OUTCOME.DRAW, result: 'draw' };
  else cls = null;

  const checks = [];
  const check = (name, actual, expected) => {
    const ok = isDeepStrictEqual(actual, expected);
    checks.push({ name, ok, actual, expected });
    log(`${ok ? 'PASS' : 'FAIL'}  ${pad(name, 28)} actual=${JSON.stringify(actual)}${ok ? '' : `  expected=${JSON.stringify(expected)}`}`);
  };

  // The only writer of the bot's user doc is the bot itself, so botUserBefore (read before queueing) is the
  // exact document the bot's settle() started from.
  if (cls) {
    const plies = pliesFromFen(finalDoc.gameFEN);
    const durationMs = Math.max(0, endedTs - createdTs);
    const materialDiff = materialDiffFor(finalDoc.gameFEN, myColorOfBot);
    const loserMoves = Math.floor(plies / 2);
    const exp = settle({
      user: botUserBefore,
      oppLevel,
      outcome: cls.outcome,
      reason,
      durationMs,
      materialDiff,
      loserMoves,
      now: nowDate,
      fromInvite: false,
      wonToday: false,
      ranked: true,
    });
    log(`expected: ${cls.result} by ${reason} · Elo ${exp.oldLevel} → ${exp.newLevel} (${exp.delta >= 0 ? '+' : ''}${exp.delta}) · score ${exp.score} · plies ${plies} · matDiff ${materialDiff} · loserMoves ${loserMoves} · duration ${durationMs}ms`);

    check('user.level', freshUserDoc.level, exp.newLevel);
    check('user.oldLevel', freshUserDoc.oldLevel, exp.oldLevel);
    check('user.score', freshUserDoc.score, exp.score);
    check('user.stats', {
      gamesAll: freshUserDoc.stats.gamesAll, gamesWins: freshUserDoc.stats.gamesWins,
      gamesLosses: freshUserDoc.stats.gamesLosses, gamesDraws: freshUserDoc.stats.gamesDraws,
    }, exp.stats);
    check('user.streak', freshUserDoc.streak, exp.streak);
    if (exp.badgeData !== null) check('user.badgeData', freshUserDoc.badgeData, exp.badgeData);
    else check('user.badgeData untouched', freshUserDoc.badgeData ?? null, botUserBefore.badgeData ?? null);
    check('user.lastRankingGame', freshUserDoc.lastRankingGame, nowDate.toISOString());

    check('history.result', histRec.result, exp.outcome === OUTCOME.WIN ? 'win' : exp.outcome === OUTCOME.LOSE ? 'loss' : 'draw');
    check('history.rated', histRec.rated, true);
    check('history.oldLevel', histRec.oldLevel, exp.oldLevel);
    check('history.newLevel', histRec.newLevel, exp.newLevel);
    check('history.delta', histRec.delta, exp.delta);
    check('history.noPoints', histRec.noPoints, exp.noPoints);
    check('history.score', histRec.score, exp.score);
    check('history.reason', histRec.reason, reason);
    check('history.plies', histRec.plies, plies);
    const full = await api('/api/history?limit=10');
    const fullRec = (full.games || []).find((x) => x.gameId === gid);
    check('record.moves.length', fullRec?.moves?.length, plies);
    check('record.finalFen', fullRec?.finalFen, finalDoc.gameFEN);
    check('record.opponent.level', fullRec?.opponent?.level, oppLevel);
    check('record.settlement.wouldBeLevel', fullRec?.settlement?.wouldBeLevel, exp.wouldBeLevel);
  } else {
    log('expected: DRAW_TIMEOUT: no rating or stats change');
    check('user level unchanged', freshUserDoc.level, botUserBefore.level);
    check('user stats unchanged', freshUserDoc.stats, botUserBefore.stats);
    check('history.result', histRec.result, 'void');
    check('history.rated', histRec.rated, false);
    check('history.delta', histRec.delta, 0);
  }

  check('live preview seen', sawLive, true);
  const st2 = await api('/api/state');
  check('bot status idle after settle', st2.status, 'idle');
  check('snapshot stats.level', st2.stats.level, freshUserDoc.level);
  check('snapshot stats.tracked >= 1', st2.stats.tracked >= 1, true);
  check('snapshot history[0].gameId', st2.history[0]?.gameId, gid);
  check('snapshot live active=false', st2.live?.active, false);
  check('snapshot live id', st2.live?.id, gid);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) {
    for (const f of failed) console.log(`FAILED ${f.name}: actual=${JSON.stringify(f.actual)} expected=${JSON.stringify(f.expected)}`);
    process.exitCode = 1;
  }
} catch (e) {
  console.error('SIM ERROR:', e.message);
  process.exitCode = 1;
} finally {
  if (oppReq && oppColl) { try { await ofx('DELETE', `/${oppColl}/${oppReq}`); } catch { /* ignore */ } }
  try {
    const s = await api('/api/state');
    if (s.status === 'queuing' || s.queue?.active) await api('/api/cancel', {});
    if (s.settings?.mode !== originalMode && !s.busy) await api('/api/settings', { mode: originalMode });
  } catch { /* ignore */ }
}
