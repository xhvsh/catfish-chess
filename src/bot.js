import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  MODES, MODE_BY_ID, START_FEN, PATHS, isTerminalStatus, DRAW_REQ_STATUSES, modeFromGameType,
  abandonSeconds, abandonStage1Ms, abandonRealMs, selectQueuePool, queueRequestLevel,
  historyPath, sessionPath, prefsPath, chatsPath,
} from './config.js';
import { dbFor, updateAccountMeta, accountMeta, serverNowMs, ref } from './firebase.js';
import { ChatLog, parseChat } from './chats.js';
import { settle, profileSummary, OUTCOME, STRICT_LEVEL, MIN_LOSER_MOVES } from './rating.js';
import { Stockfish, evalWhite } from './stockfish.js';
import { EngineTuner, computeMoveBudget } from './engineTuner.js';
import {
  GameTracker, playUci, legalMoves, rulesOutcome, turnOf, materialDiffFor, loserMovesFromFen, pliesFromFen,
  positionKey, posToSquare, findMoveByFen, Chess,
} from './chessUtil.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DRAW_OFFERS_MAX = 3;       // draw offers one player can make in a game, as in the app
const CHAT_MAX = 500;            // longest message the app sends
const AUTO_CHAT_MS = 1200;       // the automatic message comes a moment after joining
const CHAT_GAP_MS = 500;         // shortest time between two messages in the app
const nowIso = (ms = Date.now()) => new Date(ms).toISOString();
const parseTs = (s) => {
  if (!s) return null;
  if (typeof s === 'number') return s;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};
const oneLine = (text) => (typeof text === 'string' ? text.replace(/\s*[\r\n]+\s*/g, ' ').trim() : '');
const other = (c) => (c === 'w' ? 'b' : 'w');
const clockFieldOf = (c) => (c === 'w' ? 'whitePlayerCurrentTime' : 'blackPlayerCurrentTime');
const statusForWin = (c) => (c === 'w' ? 'FINISHED_W' : 'FINISHED_B');

const POLL_MS = 160;
const HOLD_MATE_MIN_CP = 500;       // a checkmate only waits while the position stays this good
const HOLD_MATE_MIN_CLOCK_MS = 10000; // and there is time left to play on

const DEFAULT_SETTINGS = {
  mode: '600+0',
  autoQueue: false,
  manual: false, // the person at the dashboard plays this account, Stockfish only analyses
  engine: { movetimeMs: 900, analysisMs: 350, threads: 2, hash: 256 },
  engineAuto: true, // automatic per-mode / per-concurrency engine tuning
  autoDelayMs: 1400,
  autoChat: { start: '', end: '' }, // sent in every game by itself, empty sends nothing
};

// Build the effective settings for one account:
//   shared data/settings.json  -> engine (all accounts) + autoDelayMs + autoChat
//   per-account prefs file     -> mode + autoQueue + manual
// On the first run after upgrading from single-account settings, mode/autoQueue are seeded
// from the legacy fields still present in data/settings.json.
export function mergeSettings(shared = {}, prefs = null, legacy = null) {
  const s = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const sh = shared && typeof shared === 'object' ? shared : {};
  if (sh.engine && typeof sh.engine === 'object') {
    const e = sh.engine;
    if (Number.isFinite(Number(e.movetimeMs))) s.engine.movetimeMs = clamp(Number(e.movetimeMs), 50, 10000);
    if (Number.isFinite(Number(e.analysisMs))) s.engine.analysisMs = clamp(Number(e.analysisMs), 0, 5000);
    if (Number.isFinite(Number(e.threads))) s.engine.threads = clamp(Math.round(Number(e.threads)), 1, 64);
    if (Number.isFinite(Number(e.hash))) s.engine.hash = clamp(Math.round(Number(e.hash)), 16, 16384);
  }
  if (typeof sh.engineAuto === 'boolean') s.engineAuto = sh.engineAuto;
  if (Number.isFinite(Number(sh.autoDelayMs))) s.autoDelayMs = clamp(Number(sh.autoDelayMs), 0, 600000);
  for (const when of ['start', 'end']) s.autoChat[when] = oneLine(sh.autoChat?.[when]).slice(0, CHAT_MAX);
  if (legacy && typeof legacy === 'object') {
    if (MODE_BY_ID[legacy.mode]) s.mode = legacy.mode;
    if (typeof legacy.autoQueue === 'boolean') s.autoQueue = legacy.autoQueue;
  }
  if (prefs && typeof prefs === 'object') {
    if (MODE_BY_ID[prefs.mode]) s.mode = prefs.mode;
    if (typeof prefs.autoQueue === 'boolean') s.autoQueue = prefs.autoQueue;
    if (typeof prefs.manual === 'boolean') s.manual = prefs.manual;
  }
  return s;
}

const REASON_LABEL = {
  CHECKMATE: 'Checkmate',
  TIMEOUT: 'Timeout',
  GIVE_UP: 'Resignation',
  DRAW: 'Draw agreed',
  DRAW_TIMEOUT: 'Draw timeout',
  REPETITION: 'Threefold repetition',
  FIFTY_MOVES_RULE: 'Fifty-move rule',
  STALEMATE: 'Stalemate',
  INSUFFICIENT_MATERIAL: 'Insufficient material',
  ABANDONING: 'Abandoned',
  UNKNOWN: 'Unknown',
};

export function classifyResult(status, reason, color) {
  const win = (winnerColor) => {
    const won = color === winnerColor;
    return { outcome: won ? OUTCOME.WIN : OUTCOME.LOSE, result: won ? 'win' : 'loss' };
  };
  switch (status) {
    case 'FINISHED_W': return { ...win('w'), winner: 'w' };
    case 'FINISHED_B': return { ...win('b'), winner: 'b' };
    case 'GIVE_UP_W': return { ...win('b'), winner: 'b' }; // white resigned
    case 'GIVE_UP_B': return { ...win('w'), winner: 'w' }; // black resigned
    case 'DRAW': return { outcome: OUTCOME.DRAW, result: 'draw', winner: null };
    case 'DRAW_TIMEOUT': return { outcome: null, result: 'void', winner: null };
    default: return null;
  }
}

export class Bot extends EventEmitter {
  constructor(uid = null, account = null) {
    super();
    this.uid = uid;
    this.account = account; // tokens + provider info for this account
    this.db = uid ? dbFor(uid) : null; // Firestore client bound to this account
    this.user = null;
    this.profile = null;
    this.status = 'offline'; // offline | idle | queuing | joining | playing | settling | error
    this.statusDetail = '';
    this.busy = false;
    this.shutdownFlag = false;
    this.cancelRequested = false;
    this.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    this.history = [];
    this.historyMeta = { startLevel: null, createdAt: null };
    this.logs = [];
    this.logSeq = 0;
    this.queueInfo = { active: false, modeId: null, coll: null, reqId: null, since: null, source: null, list: null, gameId: null };
    this.game = null; // internal current-game context
    this.live = null; // public live snapshot
    this.lastResult = null;
    this.engine = null;
    this.engineInfo = { name: null, ready: false, lastSearch: null, error: null };
    this.tuner = new EngineTuner(); // memory-only unless Manager injects the shared file-backed tuner
    this.activeEngines = 1; // playing/queued bots sharing the PC, set by Manager
    this._engineNeedsNewGame = true;
    this._engineOptionsDirty = false;
    this._desiredThreads = null;
    this._desiredHash = null;
    this._gameMetrics = null;
    this.autoTimer = null;
    this.emitTimer = null;
    this.emitPending = false;
    this.offset = 0;
    this.tracker = null;
    this.clocks = null;
    this.turnStart = { w: null, b: null };
    this.moveCount = { w: 0, b: 0 };
    this.lastFenChangeTs = 0;
    this.fenCount = 0;
    this.joined = false;
    this.gameFinished = false;
    this.finalGame = null;
    this.lastAnalysisFen = null;
    this.analysing = false;
    this.searching = false;
    this.lastMoveWasOurs = false;
    this.chat = []; // messages of the current game: { mine, text }
    this._chatText = '';
    this._chatSeen = 0; // version of the game the chat was read from
    this._chatSentAt = 0;
    this._chatSending = false;
    // Every chat of this account. Nothing is written to disk before init() has read the file.
    this.chats = new ChatLog({
      read: async (gameId) => {
        const r = await this.db.getDoc('games', gameId);
        if (r.ok && this.game?.id === gameId) this._takeChat(r.doc);
        return r;
      },
      changed: (chat) => this.emit('chat', chat),
      current: () => this.game?.id ?? null,
    });
    this._drawOffers = { count: 0, atMove: 0 }; // our own offers in this game
    this._playStatus = null; // game status before a draw offer, declining goes back to it
    this._intent = null; // manual move, resignation or draw action waiting for the game loop
  }

  // ---------------- persistence ----------------

  _loadJson(file, fallback) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* ignore corrupt file */ }
    return fallback;
  }

  _saveJson(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      this.addLog('error', `Could not write ${file}: ${e.message}`);
    }
  }

  _prefsFile() { return this.uid ? prefsPath(this.uid) : PATHS.settings; }

  _loadSettings() {
    const shared = this._loadJson(PATHS.settings, {});
    const prefFile = this._prefsFile();
    const prefs = this._loadJson(prefFile, null);
    this.settings = mergeSettings(shared, prefs, prefs ? null : shared);
    // Seed this account's own mode/auto-queue prefs file on first load.
    if (!prefs && this.uid) {
      this._saveJson(prefFile, { mode: this.settings.mode, autoQueue: this.settings.autoQueue, manual: this.settings.manual });
    }
  }

  // Engine settings are shared by all accounts; mode and auto-queue belong to this account.
  _saveSettings() {
    if (!this.uid) return;
    this._saveJson(PATHS.settings, {
      engine: this.settings.engine, engineAuto: this.settings.engineAuto !== false, autoDelayMs: this.settings.autoDelayMs,
      autoChat: this.settings.autoChat,
    });
    this._saveJson(prefsPath(this.uid), { mode: this.settings.mode, autoQueue: this.settings.autoQueue, manual: this.settings.manual });
  }

  // Each account keeps its own history and pending session, so switching accounts can
  // never show another account's games or resume another account's queue request.
  _historyFile() { return this.uid ? historyPath(this.uid) : PATHS.history; }
  _sessionFile() { return this.uid ? sessionPath(this.uid) : path.join(PATHS.data, 'session.json'); }

  // One-time move of the single-account files (data/history.json, data/session.json) into
  // the active account's per-account files. Only moves when the target does not exist yet.
  _migrateLegacyFiles() {
    if (!this.uid) return;
    const moves = [
      [PATHS.history, historyPath(this.uid)],
      [path.join(PATHS.data, 'session.json'), sessionPath(this.uid)],
    ];
    for (const [from, to] of moves) {
      try {
        if (!fs.existsSync(from) || fs.existsSync(to)) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try { fs.renameSync(from, to); } catch {
          fs.copyFileSync(from, to);
          fs.rmSync(from, { force: true });
        }
      } catch (e) {
        this.addLog('warn', `Could not migrate ${from}: ${e.message}`);
      }
    }
  }

  _loadHistory() {
    const raw = this._loadJson(this._historyFile(), null);
    if (Array.isArray(raw)) {
      this.history = raw;
      this.historyMeta = { startLevel: raw.length ? raw[raw.length - 1].oldLevel : null, createdAt: null };
    } else if (raw && Array.isArray(raw.games)) {
      this.history = raw.games;
      this.historyMeta = { startLevel: raw.startLevel ?? null, createdAt: raw.createdAt ?? null };
    } else {
      this.history = [];
      this.historyMeta = { startLevel: null, createdAt: null };
    }
  }

  _saveHistory() {
    if (this.historyMeta.startLevel == null && this.history.length) {
      this.historyMeta.startLevel = this.history[this.history.length - 1].oldLevel;
    }
    if (!this.historyMeta.createdAt) this.historyMeta.createdAt = nowIso();
    this._saveJson(this._historyFile(), { startLevel: this.historyMeta.startLevel, createdAt: this.historyMeta.createdAt, games: this.history });
  }

  _saveSession(s) { this._saveJson(this._sessionFile(), s); }
  _clearSession() { try { fs.rmSync(this._sessionFile(), { force: true }); } catch { /* ignore */ } }
  _loadSession() { return this._loadJson(this._sessionFile(), null); }

  // ---------------- logging / emitting ----------------

  addLog(level, msg, extra = undefined) {
    const entry = { id: ++this.logSeq, t: Date.now(), level, msg, ...(extra ? { extra } : {}) };
    this.logs.push(entry);
    if (this.logs.length > 400) this.logs.splice(0, this.logs.length - 400);
    const line = `[${nowIso(entry.t)}] ${level.toUpperCase()} ${msg}`;
    if (level === 'error') console.error(line); else console.log(line);
    this.emit('log', entry);
    this.emitState();
  }

  emitState() {
    if (this.emitTimer) { this.emitPending = true; return; }
    this.emit('state', this.snapshot());
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      if (this.emitPending) { this.emitPending = false; this.emitState(); }
    }, 90);
  }

  _setStatus(status, detail = '') {
    this.status = status;
    this.statusDetail = detail;
    this.emitState();
  }

  // ---------------- formatting helpers ----------------

  _fmtEval(ev) {
    if (!ev) return null;
    if (ev.type === 'mate') return { type: 'mate', value: ev.value, text: `${ev.value > 0 ? '+' : '-'}M${Math.abs(ev.value)}`, cp: ev.cp ?? null };
    const pawns = ev.cp / 100;
    const text = `${pawns > 0 ? '+' : ''}${pawns.toFixed(2)}`;
    return { type: 'cp', value: ev.value, text, cp: ev.cp };
  }

  _pvToSan(fen, pv) {
    const out = [];
    if (!fen || !Array.isArray(pv)) return out;
    try {
      const c = new Chess(fen);
      for (const uci of pv.slice(0, 8)) {
        const m = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci);
        if (!m) break;
        try {
          const res = c.move({ from: m[1], to: m[2], promotion: m[3] });
          if (!res) break;
          out.push(res.san);
        } catch { break; }
      }
    } catch { /* ignore */ }
    return out;
  }

  _searchSummary(search, fen, turn) {
    if (!search) return null;
    const info = search.info || {};
    return {
      fen,
      turn,
      bestmove: search.bestmove,
      moves: search.moves || [search.bestmove],
      ponder: search.ponder,
      depth: info.depth ?? null,
      seldepth: info.seldepth ?? null,
      nodes: info.nodes ?? null,
      nps: info.nps ?? null,
      hashfull: info.hashfull ?? null,
      score: info.score || null,
      eval: this._fmtEval(evalWhite(info, turn)),
      pv: info.pv ? info.pv.slice(0, 8) : [],
      pvSan: this._pvToSan(fen, info.pv || []),
      elapsedMs: search.elapsedMs ?? null,
      at: Date.now(),
      engine: search.engine || this.engineInfo.name || 'Stockfish',
    };
  }

  // ---------------- stats ----------------

  stats() {
    const p = this.profile;
    const h = this.history;
    const games = p?.stats || { gamesAll: 0, gamesWins: 0, gamesLosses: 0, gamesDraws: 0 };
    const rated = h.filter((g) => g.rated);
    let peak = p?.level ?? 0;
    for (const g of rated) peak = Math.max(peak, g.newLevel ?? 0, g.oldLevel ?? 0);
    const startLevel = this.historyMeta.startLevel ?? (rated.length ? rated[rated.length - 1].oldLevel : (p?.level ?? 0));
    let bestWin = 0, bestUnbeaten = 0, curUnbeaten = 0, runWin = 0;
    // history is newest first; void games (DRAW_TIMEOUT) never counted as played in the app, so they do not break streaks
    for (const g of h) {
      if (g.result === 'void') continue;
      if (g.result === 'win') { runWin++; curUnbeaten++; } else { runWin = 0; curUnbeaten = g.result === 'draw' ? curUnbeaten + 1 : 0; }
      bestWin = Math.max(bestWin, runWin);
      bestUnbeaten = Math.max(bestUnbeaten, curUnbeaten);
    }
    // current win streak counts consecutive wins from the most recent game backwards
    let curWin = 0;
    for (const g of h) {
      if (g.result === 'void') continue;
      if (g.result === 'win') curWin++;
      else break;
    }
    const last20 = h.slice(0, 20);
    const netFromHistory = rated.reduce((a, g) => a + (g.rated ? (g.delta || 0) : 0), 0);
    const form = last20.map((g) => g.result);
    return {
      startLevel,
      level: p?.level ?? null,
      peakLevel: peak || (p?.level ?? null),
      netDelta: p?.level != null && startLevel != null ? p.level - startLevel : 0,
      netFromHistory,
      gamesAll: games.gamesAll, wins: games.gamesWins, losses: games.gamesLosses, draws: games.gamesDraws,
      winRate: games.gamesAll ? games.gamesWins / games.gamesAll : 0,
      tracked: h.length,
      ratedTracked: rated.length,
      bestWinStreak: bestWin,
      currentWinStreak: curWin,
      bestUnbeaten: bestUnbeaten,
      form,
      last20Wins: last20.filter((g) => g.result === 'win').length,
      last20Losses: last20.filter((g) => g.result === 'loss').length,
      last20Draws: last20.filter((g) => g.result === 'draw').length,
      last20Void: last20.filter((g) => g.result === 'void').length,
      badgeWins10d: p?.badgeWins10d ?? 0,
      streakDays: p?.streakDays ?? 0,
      score: p?.score ?? 0,
      avgOppLevel: rated.length ? Math.round(rated.reduce((a, g) => a + (g.opponent?.level || 0), 0) / rated.length) : null,
      lastGameAt: h.length ? h[0].endedAt : null,
      winsByColor: {
        w: { w: h.filter((g) => g.color === 'w' && g.result === 'win').length, n: h.filter((g) => g.color === 'w' && g.rated).length },
        b: { w: h.filter((g) => g.color === 'b' && g.result === 'win').length, n: h.filter((g) => g.color === 'b' && g.rated).length },
      },
    };
  }

  // ---------------- public snapshot ----------------

  snapshot() {
    const live = this.buildLive();
    const meta = accountMeta(this.uid) || {};
    const eff = this._effectiveEngine();
    return {
      ok: true,
      now: Date.now(),
      status: this.status,
      statusDetail: this.statusDetail,
      busy: this.busy,
      account: {
        uid: this.uid,
        username: this.profile?.username || meta.username || (this.uid ? `#AU#${this.uid}` : ''),
        provider: meta.provider || (this.account?.provider ?? null),
        isAnonymous: meta.isAnonymous ?? (this.account?.provider === 'anonymous'),
        email: meta.email || this.account?.email || null,
        displayName: meta.displayName || this.account?.displayName || null,
        avatarUrl: this.profile?.avatarUrl ?? meta.avatarUrl ?? null,
        level: Number(this.profile?.level ?? meta.level ?? 800),
        country: this.user?.country || null,
      },
      profile: this.profile,
      queue: { ...this.queueInfo },
      live,
      result: this.lastResult,
      engine: {
        name: this.engineInfo.name,
        ready: this.engineInfo.ready,
        error: this.engineInfo.error,
        movetimeMs: eff.movetimeMs,
        analysisMs: eff.analysisMs,
        threads: eff.threads,
        hash: eff.hash,
        auto: eff.auto,
        modeId: eff.modeId,
        bucket: eff.bucket,
        activeEngines: eff.activeEngines,
        baseMovetimeMs: eff.baseThinkMs,
        baseAnalysisMs: eff.baseAnalysisMs,
        adaptiveFactor: eff.adaptiveFactor,
        concurrencyFactor: eff.concurrencyFactor,
        lastSearch: this.engineInfo.lastSearch,
      },
      settings: {
        ...this.settings,
        engineAuto: this.settings.engineAuto !== false,
        // The dashboard sliders show what the engine is actually using for this account/mode.
        engine: { movetimeMs: eff.movetimeMs, analysisMs: eff.analysisMs, threads: eff.threads, hash: eff.hash },
      },
      modes: MODES.map((m) => ({ id: m.id, label: m.label, title: m.title, gameTime: m.gameTime, moveTime: m.moveTime })),
      stats: this.stats(),
      history: this.history.slice(0, 60).map(historyView),
      logs: this.logs.slice(-80),
    };
  }

  // Compact runtime view of this account for the Accounts panel and /api/health.
  summary() {
    const meta = accountMeta(this.uid) || {};
    const mode = MODE_BY_ID[this.settings.mode];
    const g = this.game;
    let live = null;
    if (g) {
      const opp = g.color === 'w' ? g.black : g.white;
      live = {
        id: g.id || null,
        color: g.color || null,
        opponent: opp?.name || null,
        opponentLevel: opp?.level ?? null,
        modeLabel: g.mode?.label || `${g.gameTime}+${g.moveTime}`,
        active: !this.gameFinished,
      };
    }
    return {
      uid: this.uid,
      username: this.profile?.username || meta.username || null,
      provider: meta.provider || this.account?.provider || null,
      isAnonymous: meta.isAnonymous ?? (this.account?.provider === 'anonymous'),
      email: meta.email || this.account?.email || null,
      displayName: meta.displayName || this.account?.displayName || null,
      avatarUrl: this.profile?.avatarUrl ?? meta.avatarUrl ?? null,
      level: this.profile?.level ?? meta.level ?? null,
      status: this.status,
      statusDetail: this.statusDetail,
      busy: !!this.busy,
      mode: this.settings.mode,
      modeLabel: mode?.label || this.settings.mode,
      autoQueue: !!this.settings.autoQueue,
      queue: { ...this.queueInfo },
      live,
      lastResult: this.lastResult
        ? { gameId: this.lastResult.gameId, result: this.lastResult.result, delta: this.lastResult.delta, newLevel: this.lastResult.newLevel }
        : null,
      games: this.history.length,
      connected: !!this.account || !!this.db,
    };
  }

  buildLive() {
    const g = this.game;
    if (!g) {
      // keep last finished board visible if we have one
      if (this.live && !this.live.active) return this.live;
      return null;
    }
    // Once a game is over the live snapshot is frozen: clocks stop, elapsed stops, nothing ticks.
    const finished = !!this.gameFinished;
    if (finished && this.live && this.live.id === g.id && this.live.active === false) return this.live;
    const now = finished && this._endedAtServer != null ? this._endedAtServer : this.serverNow();
    const fen = this.tracker?.fen || START_FEN;
    const turn = turnOf(fen);
    const us = g.color, them = other(us);
    const clockView = (c) => {
      const cl = this.clocks?.[c];
      if (!cl) return { ms: 0, ticking: false, at: null };
      // A finished game never ticks: show the frozen remaining time captured at the end.
      const ms = finished ? cl.ms : this.clockRemaining(c, now);
      return { ms: Math.max(0, Math.round(ms)), ticking: !finished && !!cl.ticking, at: cl.at };
    };
    const lastMove = this._lastMove;
    const live = {
      active: !finished,
      id: g.id,
      modeId: g.mode?.id || null,
      modeLabel: g.mode?.label || `${g.gameTime}+${g.moveTime}`,
      gameTime: g.gameTime,
      moveTime: g.moveTime,
      color: us,
      white: g.white,
      black: g.black,
      opponent: us === 'w' ? g.black : g.white,
      fen,
      turn,
      lastMove: lastMove || null,
      moves: this.tracker ? this.tracker.movePairs() : [],
      moveCount: this.tracker ? this.tracker.moves.length : 0,
      clocks: { w: clockView('w'), b: clockView('b'), turn, serverNow: now },
      status: this.finalGame?.status ?? g.lastStatus ?? null,
      resultReason: this.finalGame?.resultReason ?? g.lastReason ?? null,
      result: this.lastResult,
      startedAt: g.startedAt,
      elapsedMs: Math.max(0, now - g.startedAt),
      eval: this._fmtEval(this.lastEval || null),
      search: this.lastSearchView || null,
      considering: this.considering || null,
      waitingFor: finished ? null : (turn === us ? 'us' : 'them'),
      engineThinking: !finished && this.searching,
      analysing: !finished && this.analysing,
      chat: this.chat,
      draw: finished ? null : { offeredBy: this._drawOfferedBy(), canOffer: !this._drawOfferError() },
      manual: !!this.settings.manual,
      // Legal moves for the board, only while the person at the dashboard is on the move.
      legal: !finished && this.settings.manual && turn === us ? legalMoves(fen).map((m) => m.uci) : [],
      serverTime: now,
    };
    if (finished) this.live = live;
    return live;
  }

  // Stop every clock at `atServerMs` (the moment the game ended). The remaining time of the
  // side that was on the move is captured at that instant and clamped at zero; after this
  // `clockRemaining` never decreases again and buildLive reports ticking=false.
  _freezeClocks(atServerMs) {
    if (!this.clocks) return;
    const at = atServerMs ?? this.serverNow();
    for (const c of ['w', 'b']) {
      const cl = this.clocks[c];
      if (!cl) continue;
      const rem = cl.ticking && cl.at != null ? cl.ms - Math.max(0, at - cl.at) : cl.ms;
      this.clocks[c] = { ms: Math.max(0, Math.round(rem)), at: cl.ticking ? at : cl.at, ticking: false };
    }
  }

  // ---------------- engine ----------------

  // Mode whose plan is in effect: the live game when one is running, otherwise the
  // account's selected mode (what the dashboard sliders and the next game will use).
  _modeInfo(modeId = null) {
    if (!modeId && this.game && !this.gameFinished) {
      return {
        modeId: this.game.mode?.id || `${this.game.gameTime}+${this.game.moveTime}`,
        gameTime: this.game.gameTime,
        moveTime: this.game.moveTime,
      };
    }
    const id = modeId || this.settings.mode;
    const m = MODE_BY_ID[id];
    if (m) return { modeId: id, gameTime: m.gameTime, moveTime: m.moveTime };
    const mm = /^(\d+)\+(\d+)$/.exec(id || '');
    if (mm) return { modeId: id, gameTime: Number(mm[1]), moveTime: Number(mm[2]) };
    return { modeId: id, gameTime: 600, moveTime: 0 };
  }

  _effectiveEngine(modeId = null) {
    const info = this._modeInfo(modeId);
    return this.tuner.effectiveConfig({
      ...info,
      activeEngines: this.activeEngines,
      auto: this.settings.engineAuto !== false,
      manual: this.settings.engine,
    });
  }

  _describeEngine(eff) {
    const parts = [
      `${eff.auto ? 'auto' : 'manual'} ${eff.bucket} ${eff.modeId}`,
      `think ${eff.movetimeMs}ms`,
      `preview ${eff.analysisMs ? `${eff.analysisMs}ms` : 'off'}`,
      `${eff.threads} threads`,
      `${eff.hash} MB`,
      `${eff.activeEngines} active`,
    ];
    if (eff.auto) parts.push(`factor ×${Number(eff.adaptiveFactor).toFixed(2)}`);
    return parts.join(' · ');
  }

  // Queue a thread/hash change behind any running search. If the engine is searching or
  // previewing right now it is applied as soon as that search finishes (never mid-search).
  _applyEngineOptions(eff, { logChange = false } = {}) {
    if (!this.engine || !this.engineInfo.ready) return;
    if (this._desiredThreads === eff.threads && this._desiredHash === eff.hash) return;
    if (this.searching || this.analysing) { this._engineOptionsDirty = true; return; }
    const threads = eff.threads, hash = eff.hash, n = eff.activeEngines;
    this._desiredThreads = threads;
    this._desiredHash = hash;
    this._engineOptionsDirty = false;
    let p;
    try {
      p = this.engine.setOptions({ threads, hash });
    } catch (e) {
      this._desiredThreads = this.engine.threads;
      this._desiredHash = this.engine.hash;
      this.addLog('error', `Engine option update failed: ${e.message}`);
      return;
    }
    Promise.resolve(p).then(() => {
      if (logChange && this.settings.engineAuto !== false) {
        this.addLog('info', `Engine allocation updated (${n} active): ${threads} threads, ${hash} MB`);
      }
    }).catch((e) => {
      if (this._desiredThreads === threads && this._desiredHash === hash) {
        this._desiredThreads = this.engine?.threads ?? null;
        this._desiredHash = this.engine?.hash ?? null;
      }
      this.addLog('error', `Engine option update failed: ${e.message}`);
    });
  }

  _applyEffectiveEngine(opts = {}) {
    const eff = this._effectiveEngine();
    this._applyEngineOptions(eff, opts);
    return eff;
  }

  _flushEngineOptions() {
    if (!this._engineOptionsDirty || this.searching || this.analysing) return;
    const eff = this._effectiveEngine();
    this._applyEngineOptions(eff, { logChange: true });
  }

  // Called by Manager whenever the number of playing/queued bots changes.
  setActiveEngineCount(n) {
    const next = Math.max(1, Math.floor(Number(n) || 1));
    if (next === this.activeEngines) return;
    this.activeEngines = next;
    const eff = this._effectiveEngine();
    this._applyEngineOptions(eff, { logChange: true });
  }

  isEngineActive() {
    return !!this.busy;
  }

  // The moves Stockfish weighs up, for the arrows on the dashboard. A short think does without.
  _look(fen, movetime) {
    if (this.settings.manual || movetime < 80) return {};
    const game = this.game;
    return {
      look: Math.min(80, Math.round(movetime * 0.15)),
      onMoves: (moves) => {
        if (this.game !== game) return;
        this.considering = { fen, turn: turnOf(fen), moves };
        this.emitState();
      },
    };
  }

  _searchEngine(fen, opts = {}) {
    // ucinewgame only once per game (and on a freshly spawned engine); later searches keep
    // the transposition table warmed by our previous searches and the opponent-turn preview.
    const newGame = this._engineNeedsNewGame;
    this._engineNeedsNewGame = false;
    return this.engine.search(fen, { ...opts, newGame });
  }

  async initEngine() {
    try {
      const eff = this._effectiveEngine();
      if (this.engine) { try { await this.engine.stop(); } catch { /* ignore */ } }
      this.engine = new Stockfish({ threads: eff.threads, hash: eff.hash });
      await this.engine.start();
      this.engineInfo.name = this.engine.engineName || 'Stockfish';
      this.engineInfo.ready = true;
      this.engineInfo.error = null;
      this._desiredThreads = eff.threads;
      this._desiredHash = eff.hash;
      this._engineNeedsNewGame = true;
      this._engineOptionsDirty = false;
      this.addLog('info', `Engine ready: ${this.engineInfo.name} (threads ${eff.threads}, hash ${eff.hash} MB${eff.auto ? `, auto ${eff.bucket}` : ', manual'})`);
    } catch (e) {
      this.engineInfo.ready = false;
      this.engineInfo.error = e.message;
      this.addLog('error', `Engine failed to start: ${e.message}`);
    }
  }

  // ---------------- lifecycle ----------------

  async init() {
    this._loadSettings();
    this._migrateLegacyFiles();
    this._loadHistory();
    await this._loadProfileForAccount({ createIfMissing: true });
    if (this.historyMeta.startLevel == null && this.profile) {
      this.historyMeta.startLevel = this.profile.level;
      this._saveHistory();
    }
    this.addLog('info', `Signed in as ${this.profile?.username || this.uid} (level ${this.profile?.level ?? '?'})`);
    // The engine starts lazily on the first queue / resumed session so idle accounts
    // cost nothing and several accounts can run side by side.
    this._setStatus('idle');
    this.chats.load(this._loadJson(chatsPath(this.uid), null));
    this.chats.save = (all) => this._saveJson(chatsPath(this.uid), all);
    this.chats.start();
    this.chats.recover(this.history, (uid) => this.db.getUser(uid)).catch((e) => this.addLog('warn', `Could not look for old chats: ${e.message}`));
    // Resume a pending request/game from a previous run (best effort, in background).
    this.resumeSession().catch((e) => this.addLog('error', `Resume failed: ${e.message}`));
    // Periodic profile refresh from Firestore so the dashboard stays true to the account.
    this._profileTimer = setInterval(() => { if (!this.busy) this.syncProfile().catch(() => {}); }, 60000);
    if (this._profileTimer.unref) this._profileTimer.unref();
  }

  async shutdown() {
    this.shutdownFlag = true;
    clearTimeout(this.autoTimer);
    clearInterval(this._profileTimer);
    this.chats.stop();
    if (this.engine) await this.engine.stop();
  }

  // Change this account's profile picture, or remove it with null. Checkmate shows the picture that
  // users.avatarUrl points at; its app stores uploads as avatars/<uid>, and so does this.
  async setAvatar(bytes) {
    if (!this.db) return { ok: false, error: 'This account is not connected' };
    let type = null;
    if (bytes) {
      if (bytes.length > 1024 * 1024) return { ok: false, error: 'The picture is too big' };
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = 'image/jpeg';
      else if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') type = 'image/png';
      else return { ok: false, error: 'The picture has to be a JPG or PNG' };
    }
    const uid = this.uid;
    try {
      const url = bytes ? await this.db.uploadAvatar(bytes, type) : null;
      const saved = await this.db.patchUserAvatar(url);
      if (!saved?.ok) throw new Error(`Checkmate answered ${saved?.status ?? 'nothing'}`);
      if (this.uid !== uid) return { ok: true, avatarUrl: url };
      if (this.user) this.user = { ...this.user, avatarUrl: url };
      if (this.profile) this.profile = { ...this.profile, avatarUrl: url };
      this._saveAvatarMeta(uid, url);
      this.addLog('info', url ? 'Changed the profile picture' : 'Removed the profile picture');
      this.emitState();
      return { ok: true, avatarUrl: url };
    } catch (e) {
      this.addLog('warn', `Could not change the profile picture: ${e.message}`);
      return { ok: false, error: 'Could not change the picture. Try again.' };
    }
  }

  _saveAvatarMeta(uid, avatarUrl) { updateAccountMeta(uid, { avatarUrl }); }

  // Change this account's name by the rules of the Checkmate app: 3 to 20 letters, numbers, - or _,
  // not taken by somebody else, and not for guests.
  async setUsername(value) {
    const name = String(value ?? '').trim();
    if (!this.db || !this.user) return { ok: false, error: 'This account is not connected' };
    if (this.user.isAnonymous === true) return { ok: false, error: 'Guests cannot change their name' };
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(name)) return { ok: false, error: 'Use 3 to 20 letters, numbers, - or _' };
    if (name === this.user.username) return { ok: true, username: name };
    const uid = this.uid;
    try {
      const found = await this.db.fx('POST', ':runQuery', { structuredQuery: {
        from: [{ collectionId: 'users' }],
        where: { fieldFilter: { field: { fieldPath: 'username' }, op: 'EQUAL', value: { stringValue: name } } },
        limit: 2,
      } });
      if (!found.ok || !Array.isArray(found.body)) throw new Error(`name check answered ${found.status}`);
      if (found.body.some((r) => r.document && r.document.name.split('/').pop() !== uid)) return { ok: false, error: 'This name is taken' };
      const saved = await this.db.patchDoc('users', uid, { username: name }, ['username']);
      if (!saved?.ok) throw new Error(`Checkmate answered ${saved?.status ?? 'nothing'}`);
      if (this.uid !== uid) return { ok: true, username: name };
      this.user = { ...this.user, username: name };
      if (this.profile) this.profile = { ...this.profile, username: name };
      this._saveNameMeta(uid, name);
      this.addLog('info', `Changed the name to ${name}`);
      this.emitState();
      return { ok: true, username: name };
    } catch (e) {
      this.addLog('warn', `Could not change the name: ${e.message}`);
      return { ok: false, error: 'Could not change the name. Try again.' };
    }
  }

  _saveNameMeta(uid, username) { updateAccountMeta(uid, { username }); }

  // Load this account's Firestore user document (creating one for a brand-new account if
  // asked) and keep the switcher's cached metadata in sync.
  async _loadProfileForAccount({ createIfMissing = false } = {}) {
    const uid = this.uid;
    if (!this.db) return null;
    let user = await this.db.getUser();
    const meta = accountMeta(uid) || {};
    const anonymous = meta.isAnonymous !== false && (meta.provider || 'anonymous') === 'anonymous';
    if (!user && createIfMissing) {
      if (anonymous) {
        user = await this.db.ensureUserProfile(null, {
          isAnonymous: true, country: meta.country || 'US', level: meta.startingLevel,
        });
        this.addLog('info', `Created guest profile for ${uid} at starting Elo ${user?.level ?? '?'}`);
      } else {
        user = await this.db.ensureUserProfile(appUsername(meta), {
          isAnonymous: false, avatarUrl: meta.avatarUrl || null, country: meta.country || 'US',
        });
        this.addLog('info', `Created profile for ${uid}`);
      }
    }
    if (!this.db || this.uid !== uid) return null; // shutting down while Firestore was answering
    this.user = user || null;
    this.profile = user ? profileSummary(user) : null;
    if (user) {
      updateAccountMeta(uid, {
        username: user.username || null,
        level: Number.isFinite(Number(user.level)) ? Number(user.level) : null,
        isAnonymous: user.isAnonymous === true,
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
      });
    }
    return this.profile;
  }

  async syncProfile() {
    if (!this.uid || !this.db) return null;
    const uid = this.uid;
    const user = await this.db.getUser();
    if (user && this.uid === uid) {
      this.user = user;
      this.profile = profileSummary(user);
      updateAccountMeta(uid, {
        username: user.username || null,
        level: Number.isFinite(Number(user.level)) ? Number(user.level) : null,
        isAnonymous: user.isAnonymous === true,
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
      });
      this.emitState();
    }
    return this.profile;
  }

  // Reads until Checkmate answers: a failed read must not make the bot forget a running game.
  async _readForResume(coll, id) {
    for (;;) {
      const r = await this.db.getDoc(coll, id).catch(() => null);
      if (r?.ok || r?.status === 404) return r;
      if (this.shutdownFlag) throw new Error('Shutting down');
      await sleep(500);
    }
  }

  async resumeSession() {
    const s = this._loadSession();
    if (!s || !s.kind) return;
    if (this.busy) return;
    // Claim the bot synchronously (before any network await) so a Queue click or auto-queue
    // timer can never start a second game while the previous session is being resumed.
    this.busy = true;
    this._setStatus('joining', 'Resuming previous session');
    try {
      // Resuming a game needs Stockfish ready (the engine is otherwise started lazily on queue).
      if (!this.engine || !this.engineInfo.ready) await this.initEngine();
      if (s.kind === 'request' && s.coll && s.reqId) {
        const r = await this._readForResume(s.coll, s.reqId);
        if (r.status === 404) { this._clearSession(); this.addLog('info', 'Cleared stale queue request from previous run'); return; }
        const gid = r.doc?.gameId;
        if (gid) {
          this.addLog('info', `Resuming match ${gid} from previous run`);
          await this.db.deleteDoc(s.coll, s.reqId);
          this._saveSession({ kind: 'game', gameId: gid });
          await this._playGame(gid, { mode: null });
        } else {
          await this.db.deleteDoc(s.coll, s.reqId);
          this._clearSession();
          this.addLog('info', 'Removed un-matched queue request from previous run');
        }
      } else if (s.kind === 'game' && s.gameId) {
        const { doc: g } = await this._readForResume('games', s.gameId);
        if (!g) { this._clearSession(); return; }
        if (isTerminalStatus(g.status)) {
          if (!this.history.some((h) => h.gameId === g.id)) {
            this.addLog('info', `Settling game ${g.id} that finished while offline`);
            const color = g.whitePlayer === this.uid ? 'w' : 'b';
            const oppUid = color === 'w' ? g.blackPlayer : g.whitePlayer;
            const mode = modeFromGameType(g.gameType);
            this._finishedFor = null;
            this.gameFinished = false;
            this.game = this._gameContext(g, color, oppUid, mode);
            this.tracker = new GameTracker(g.gameFEN || START_FEN);
            await this.handleEnd(g);
          } else {
            this._clearSession();
          }
          return;
        }
        if (g.whitePlayer === this.uid || g.blackPlayer === this.uid) {
          this.addLog('info', `Resuming live game ${g.id}`);
          await this._playGame(g.id, { mode: modeFromGameType(g.gameType) });
        } else {
          this._clearSession();
        }
      } else {
        this._clearSession();
      }
    } finally {
      this.busy = false;
      if (!this.shutdownFlag) this._setStatus('idle');
      if (this.settings.autoQueue && !this.shutdownFlag && !this.cancelRequested) this._scheduleAuto();
    }
  }

  // ---------------- settings / auto ----------------

  updateSettings(patch = {}) {
    const s = this.settings;
    if (patch.mode !== undefined) {
      if (!MODE_BY_ID[patch.mode]) return { ok: false, error: 'Unknown mode' };
      s.mode = patch.mode;
    }
    if (patch.autoQueue !== undefined) s.autoQueue = !!patch.autoQueue;
    if (patch.autoChat && typeof patch.autoChat === 'object') {
      s.autoChat = { ...s.autoChat };
      for (const when of ['start', 'end']) if (typeof patch.autoChat[when] === 'string') s.autoChat[when] = oneLine(patch.autoChat[when]).slice(0, CHAT_MAX);
    }
    const enginePatch = !!(patch.engine && typeof patch.engine === 'object');
    const autoWas = s.engineAuto !== false;
    let autoChanged = false;
    if (patch.engineAuto !== undefined) {
      const next = !!patch.engineAuto;
      autoChanged = next !== autoWas;
      s.engineAuto = next;
    }
    if (enginePatch) {
      if (patch.engine.auto !== undefined) {
        const next = !!patch.engine.auto;
        if (next !== (s.engineAuto !== false)) { autoChanged = true; s.engineAuto = next; }
      } else if (patch.engineAuto === undefined) {
        // A manual engine edit (dashboard sliders / API) overrides auto tuning until re-enabled.
        if (s.engineAuto !== false) { s.engineAuto = false; autoChanged = true; }
      }
      if (patch.engine.movetimeMs !== undefined) s.engine.movetimeMs = clamp(Math.round(Number(patch.engine.movetimeMs)), 50, 10000);
      if (patch.engine.analysisMs !== undefined) s.engine.analysisMs = clamp(Math.round(Number(patch.engine.analysisMs)), 0, 5000);
      if (patch.engine.threads !== undefined) s.engine.threads = clamp(Math.round(Number(patch.engine.threads)), 1, 64);
      if (patch.engine.hash !== undefined) s.engine.hash = clamp(Math.round(Number(patch.engine.hash)), 16, 16384);
    }
    const engineChanged = enginePatch || autoChanged;
    this._saveSettings();
    const eff = this._effectiveEngine();
    // A different mode changes the auto plan immediately even though engine options did not.
    if (engineChanged || patch.mode !== undefined) this._applyEngineOptions(eff, { logChange: false });
    if (this.status !== 'offline') {
      if (autoChanged) {
        this.addLog('info', s.engineAuto ? 'Auto engine tuning enabled' : `Auto engine tuning disabled · manual ${eff.movetimeMs}ms think, ${eff.analysisMs}ms preview, ${eff.threads} threads, ${eff.hash} MB`);
      } else if (enginePatch && s.engineAuto === false) {
        this.addLog('info', `Manual engine settings: ${eff.movetimeMs}ms think, ${eff.analysisMs}ms preview, ${eff.threads} threads, ${eff.hash} MB`);
      }
    }
    this.emitState();
    return { ok: true, settings: s, engineChanged, autoChanged };
  }

  // The automatic messages are shared by every account as well.
  applyAutoChat(autoChat) {
    this.settings.autoChat = { ...autoChat };
    this._saveSettings();
    this.emitState();
  }

  // Receive an engine-setting change made on another account. Engine options are shared by
  // every bot, while mode and auto-queue stay per account.
  applyEngineSettings(engine = {}, engineAuto = undefined) {
    if (engineAuto !== undefined) this.settings.engineAuto = !!engineAuto;
    if (engine && typeof engine === 'object') {
      const e = this.settings.engine;
      if (engine.movetimeMs !== undefined) e.movetimeMs = clamp(Math.round(Number(engine.movetimeMs)), 50, 10000);
      if (engine.analysisMs !== undefined) e.analysisMs = clamp(Math.round(Number(engine.analysisMs)), 0, 5000);
      if (engine.threads !== undefined) e.threads = clamp(Math.round(Number(engine.threads)), 1, 64);
      if (engine.hash !== undefined) e.hash = clamp(Math.round(Number(engine.hash)), 16, 16384);
    }
    this._saveSettings();
    const eff = this._effectiveEngine();
    this._applyEngineOptions(eff, { logChange: false });
    this.emitState();
  }

  async setAuto(enabled, modeId = null) {
    if (modeId !== null && modeId !== undefined) {
      if (!MODE_BY_ID[modeId]) return { ok: false, error: 'Unknown mode' };
      this.settings.mode = modeId;
    }
    this.settings.autoQueue = !!enabled;
    this._saveSettings();
    clearTimeout(this.autoTimer);
    if (enabled) {
      this.addLog('info', `Auto-queue enabled (${MODE_BY_ID[this.settings.mode].label})`);
      if (!this.busy) this._scheduleAuto(250);
    } else {
      this.addLog('info', 'Auto-queue disabled');
      if (this.status === 'queuing' && !this.busy) { /* nothing */ }
      if (this.status === 'queuing') this.cancelRequested = true;
    }
    this.emitState();
    return { ok: true, settings: this.settings };
  }

  // ---------------- manual control ----------------

  // Hand the account to the person at the dashboard, or back to Stockfish. Works during a
  // game: a search that is already running finishes, but its move is thrown away.
  // Auto-queue is a switch of its own and stays as it is.
  setManual(enabled) {
    const on = !!enabled;
    if (on === !!this.settings.manual) return { ok: true, manual: on };
    this.settings.manual = on;
    if (on) {
      if (this._gameMetrics) this._gameMetrics.manual = true;
    } else {
      if (this._intent?.kind === 'move') this._settleIntent({ ok: false, error: 'Stockfish is playing again' });
    }
    this.lastAnalysisFen = null;
    this._saveSettings();
    this.addLog('info', on ? 'Manual control on, Stockfish only analyses for this account' : 'Manual control off, Stockfish plays this account');
    this.emitState();
    return { ok: true, manual: on };
  }

  // Both wait for the game loop, so a manual action can never run in between the loop
  // reading the game and handling what it read.
  playManual(uci, fen = null) {
    const err = this.settings.manual ? this._actionError() : 'Turn on manual control first';
    if (err) return Promise.resolve({ ok: false, error: err });
    const now = this.tracker?.fen;
    if (turnOf(now) !== this.game.color) return Promise.resolve({ ok: false, error: 'It is not your turn' });
    if (fen && fen !== now) return Promise.resolve({ ok: false, error: 'The position has changed' });
    const played = typeof uci === 'string' ? playUci(now, uci) : null;
    if (!played) return Promise.resolve({ ok: false, error: 'That move is not legal' });
    return this._queueIntent({ kind: 'move', played });
  }

  // Resigning and draws are decisions of the person, also while Stockfish plays.
  resign() {
    const err = this._actionError();
    if (err) return Promise.resolve({ ok: false, error: err });
    return this._queueIntent({ kind: 'resign' });
  }

  // action: offer a draw, or accept or decline the one the opponent offered.
  draw(action) {
    const err = this._actionError() || (action === 'offer' ? this._drawOfferError()
      : action !== 'accept' && action !== 'decline' ? 'Unknown draw action'
        : this._drawOfferedBy() !== 'them' ? 'The draw offer is gone' : null);
    if (err) return Promise.resolve({ ok: false, error: err });
    return this._queueIntent({ kind: 'draw', action });
  }

  _actionError() {
    if (!this.game || this.gameFinished || this.shutdownFlag) return 'There is no game to play';
    if (this._intent) return 'Your last action is still being sent';
    return null;
  }

  _drawOfferedBy() {
    const status = this.game?.lastStatus;
    if (!DRAW_REQ_STATUSES.includes(status)) return null;
    return (status === 'DRAW_REQ_W') === (this.game.color === 'w') ? 'us' : 'them';
  }

  // The app's own rules: one offer at a time, a move between two offers, three in a game.
  _drawOfferError() {
    const by = this._drawOfferedBy();
    if (by === 'us') return 'You already offered a draw';
    if (by === 'them') return 'Your opponent already offered a draw';
    if (this._drawOffers.count >= DRAW_OFFERS_MAX) return `You can offer a draw ${DRAW_OFFERS_MAX} times in a game`;
    if ((this.moveCount?.[this.game?.color] || 0) <= this._drawOffers.atMove) return 'Make a move before you offer a draw';
    return null;
  }

  // Called by the game loop. True when it ended the game, null when it has to be tried again.
  async _runDraw(action, g) {
    const offered = this._drawOfferedBy();
    if (action === 'accept') {
      if (offered !== 'them') return { ok: false, error: 'The draw offer is gone' };
      if (this._recentTerminalWrite() || !(await this._writeTerminal('DRAW', 'DRAW'))) return { ok: false, error: 'Could not accept the draw, try again' };
      return { ok: true, ended: true };
    }
    if (action === 'decline' && offered !== 'them') return { ok: false, error: 'The draw offer is gone' };
    const err = action === 'offer' ? this._drawOfferError() : null;
    if (err) return { ok: false, error: err };
    const status = action === 'offer' ? (this.game.color === 'w' ? 'DRAW_REQ_W' : 'DRAW_REQ_B') : (this._playStatus || this._joinedStatus());
    // Only onto the game as it was just read: this must never undo a game that ended meanwhile.
    const r = await this.db.patchDoc('games', this.game.id, { status, timestamp: nowIso(this.serverNow()) }, ['status', 'timestamp'], { updateTime: g._ut });
    if (!r.ok) return r.status === 401 || r.status === 403 ? { ok: false, error: 'Checkmate did not accept that' } : null;
    this.game.lastStatus = status;
    if (action === 'offer') this._drawOffers = { count: this._drawOffers.count + 1, atMove: this.moveCount[this.game.color] };
    this.addLog('info', action === 'offer' ? 'Draw offered' : 'Draw offer declined');
    this.emitState();
    return { ok: true };
  }

  _queueIntent(intent) {
    return new Promise((resolve) => {
      const full = { ...intent, resolve };
      full.timer = setTimeout(() => {
        if (this._intent === full) this._settleIntent({ ok: false, error: 'Checkmate did not answer, try again' });
      }, 8000);
      this._intent = full;
    });
  }

  _settleIntent(result) {
    const it = this._intent;
    if (!it) return;
    this._intent = null;
    clearTimeout(it.timer);
    it.resolve(result);
  }

  // Called by the game loop with a fresh, non-terminal game. True when it ended the game.
  async _runIntent(fen, g = null) {
    const it = this._intent;
    if (!it) return false;
    if (it.kind === 'draw') {
      let r;
      try { r = await this._runDraw(it.action, g); } catch { r = null; }
      if (!r) return false; // the game changed, the next round of the loop tries again
      if (r.ended && this._gameMetrics) this._gameMetrics.byHand = true;
      if (this._intent === it) this._settleIntent(r.ok ? { ok: true } : r);
      return !!r.ended;
    }
    // Taken off the queue timer now: from here on the write decides the answer.
    clearTimeout(it.timer);
    let result = { ok: false, error: 'The move could not be sent, try again' };
    let ended = false;
    try {
      if (it.kind === 'resign') {
        ended = this._recentTerminalWrite() ? false : await this._writeTerminal(this.game.color === 'w' ? 'GIVE_UP_W' : 'GIVE_UP_B', 'GIVE_UP');
        if (ended && this._gameMetrics) this._gameMetrics.byHand = true;
        result = ended ? { ok: true } : { ok: false, error: 'Could not resign, try again' };
      } else if (it.played.before !== fen) {
        result = { ok: false, error: 'The position has changed' };
      } else if (await this._commitMove(it.played, { source: 'manual' })) {
        result = { ok: true, san: it.played.san };
      }
    } catch (e) {
      result = { ok: false, error: e.message };
    }
    if (this._intent === it) this._settleIntent(result);
    return ended;
  }

  // ---------------- chat ----------------

  _takeChat(g) {
    const seen = parseTs(g?._ut) || 0;
    if (!this.game || seen < this._chatSeen) return; // read before our own last message
    this._chatSeen = seen;
    const text = typeof g.chat === 'string' ? g.chat : '';
    if (text === this._chatText) return;
    this._chatText = text;
    this.chat = parseChat(text, this.game.color);
    this.chats.take(this.game.id, g);
    // The view of a finished game is frozen, but its chat goes on.
    if (this.live?.id === this.game.id) this.live.chat = this.chat;
    this.emitState();
  }

  // The game a chat belongs to: the one on screen, or with a game id any whose chat is still open.
  _chatGame(gameId) {
    if ((this.user?.chatReports || 0) >= 3) return { error: 'Checkmate turned off chat for this account' };
    const past = gameId != null ? this.chats.get(gameId) : null;
    if (past && !this.chats.isOpen(past)) return { error: 'Checkmate closed this chat' };
    const game = gameId == null || gameId === this.game?.id ? this.game : past && { id: gameId, color: past.color };
    return game && !this.shutdownFlag ? { game } : { error: 'There is no game to chat in' };
  }

  async sendChat(text, gameId = null) {
    const said = oneLine(text);
    if (!said) return { ok: false, error: 'Write a message first' };
    if (said.length > CHAT_MAX) return { ok: false, error: `A message can have up to ${CHAT_MAX} characters` };
    const { game, error } = this._chatGame(gameId);
    if (error) return { ok: false, error };
    if (Date.now() - this._chatSentAt < CHAT_GAP_MS) return { ok: false, error: 'Not so fast' };
    const line = `${game.color === 'w' ? 'W' : 'B'}: ${said}`;
    const r = await this._writeChat(game, (before) => (before ? `${before}\n${line}` : line), 'The message could not be sent, try again');
    if (r.ok) this._chatSentAt = Date.now();
    return r;
  }

  // Send the message set for the start or the end of a game. The start is said once: not again when
  // the game goes on after a restart, and not when the person already wrote something.
  async _autoSay(when, game) {
    const text = this.settings.autoChat?.[when];
    if (!text) return;
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(when === 'start' ? AUTO_CHAT_MS : CHAT_GAP_MS + 100);
      if (this.shutdownFlag || (when === 'start' && (this.game !== game || this.gameFinished || this.chat.some((m) => m.mine)))) return;
      const r = await this.sendChat(text, game.id);
      if (r.ok) return;
      if (r.error !== 'Not so fast') { this.addLog('warn', `Automatic message not sent: ${r.error}`); return; }
    }
  }

  // Change one of our own messages, or delete it with null. It is found by its place in the chat and
  // by what it said, so a message of the opponent can never be hit.
  async editChat(gameId, index, old, text = null) {
    const said = text === null ? null : oneLine(text);
    if (said === '') return { ok: false, error: 'Write a message first' };
    if (said?.length > CHAT_MAX) return { ok: false, error: `A message can have up to ${CHAT_MAX} characters` };
    const { game, error } = this._chatGame(gameId);
    if (error) return { ok: false, error };
    const own = game.color === 'w' ? 'W' : 'B';
    return this._writeChat(game, (before) => {
      const lines = before.split('\n');
      let n = -1;
      const at = lines.findIndex((l) => parseChat(l, game.color).length && ++n === index);
      const [m] = at < 0 ? [] : parseChat(lines[at], game.color);
      if (!m?.mine || m.text !== old) return null;
      lines.splice(at, 1, ...(said === null ? [] : [`${own}: ${said}`]));
      return lines.join('\n');
    }, 'The message could not be changed, try again');
  }

  // Both players write the same text, so change the newest one and start over when the game changed
  // in between. Nothing the opponent wrote can get lost.
  async _writeChat(game, change, failed) {
    const fail = (error) => ({ ok: false, error });
    if (this._chatSending) return fail('Not so fast');
    this._chatSending = true;
    const took = (g) => {
      if (this.game?.id === game.id) this._takeChat(g);
      this.chats.take(game.id, g);
    };
    let tried = null;
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await sleep(120 * attempt);
        const g = await this.db.getGame(game.id).catch(() => null);
        if (!g) continue;
        const before = typeof g.chat === 'string' ? g.chat : '';
        // The last try did arrive, only its answer got lost.
        if (tried !== null && (before === tried || before.startsWith(`${tried}\n`))) { took(g); return { ok: true }; }
        const next = change(before);
        if (next === null) { took(g); return fail('This message is not there any more'); }
        // The app cannot read an empty text, so a chat without messages is null as in a new game.
        const r = await this.db.patchDoc('games', game.id, { chat: next || null }, ['chat'], { updateTime: g._ut })
          .catch(() => ({ ok: false, status: 0 }));
        if (r.ok) { took({ chat: next, _ut: r.doc?._ut || g._ut }); return { ok: true }; }
        if (r.status === 401 || r.status === 403) return fail('Checkmate did not accept this');
        if (r.status === 0 || r.status >= 500) tried = next;
      }
      return fail(failed);
    } finally {
      this._chatSending = false;
    }
  }

  _scheduleAuto(delay = null) {
    clearTimeout(this.autoTimer);
    if (!this.settings.autoQueue || this.shutdownFlag) return;
    const d = delay == null ? this.settings.autoDelayMs : delay;
    this.autoTimer = setTimeout(() => {
      if (this.settings.autoQueue && !this.busy && !this.shutdownFlag && this.status === 'idle') {
        this.enqueue(this.settings.mode).catch((e) => this.addLog('error', `Auto-queue failed: ${e.message}`));
      }
    }, d);
  }

  // ---------------- queue ----------------

  async cancel() {
    if (this.status === 'queuing' || this.queueInfo.active) {
      this.cancelRequested = true;
      this.settings.autoQueue = false;
      this._saveSettings();
      return { ok: true, cancelling: true };
    }
    if (this.settings.autoQueue) {
      this.settings.autoQueue = false;
      this._saveSettings();
      this.addLog('info', 'Auto-queue disabled (current game continues)');
      this.emitState();
      return { ok: true, autoQueue: false };
    }
    return { ok: true, idle: true };
  }

  async enqueue(modeId = null) {
    if (this.busy) return { ok: false, error: 'Bot is busy', status: this.status };
    const mode = MODE_BY_ID[modeId || this.settings.mode];
    if (!mode) return { ok: false, error: 'Unknown mode' };
    clearTimeout(this.autoTimer);
    this.busy = true;
    this.cancelRequested = false;
    if (this.settings.mode !== mode.id) { this.settings.mode = mode.id; this._saveSettings(); }
    let reqId = null, coll = null, matchedGameId = null;
    try {
      this._setStatus('queuing');
      // Never start a game without a working engine: the bot must always play the best move.
      // In manual mode it only analyses, so the game can go on without it.
      if (!this.engine || !this.engineInfo.ready) {
        await this.initEngine();
        if (!this.engineInfo.ready && !this.settings.manual) throw new Error('Stockfish engine is not ready');
      }
      let gameId = null;
      // Checkmate removes a queue request after ~20s when nobody matched it. Keep searching
      // until a match is found or the user cancels: every expired request is replaced by a
      // fresh one (also re-rolling the pool and refreshing the level).
      while (!this.cancelRequested && !this.shutdownFlag && !gameId) {
        // Fresh level for the request; refresh user doc too.
        const freshUser = await this.db.getUser().catch(() => null);
        if (freshUser) { this.user = freshUser; this.profile = profileSummary(freshUser); }
        let lb = null;
        try { lb = await this.db.loadBalancer(); } catch { lb = null; }
        const sel = selectQueuePool(lb, mode, Date.now());
        coll = sel.pool;
        const level = Number(this.user?.level ?? 800);
        const searchLevel = queueRequestLevel(level);
        const fields = {
          player: ref('users', this.uid),
          gameType: { gameTime: mode.gameTime, moveTime: mode.moveTime },
          level: searchLevel,
          timestamp: nowIso(serverNowMs()),
        };
        const created = await this.db.createDoc(coll, fields);
        if (!created.ok) throw new Error(`Could not create queue request (${created.status}): ${JSON.stringify(created.error).slice(0, 200)}`);
        reqId = created.id;
        this._saveSession({ kind: 'request', coll, reqId });
        this.queueInfo = {
          active: true, modeId: mode.id, modeLabel: mode.label, coll, reqId, since: Date.now(),
          source: sel.source, list: sel.list, level, searchLevel, gameId: null,
        };
        this.addLog('info', `Queued ${mode.label} in ${coll} (${sel.source}${sel.source === 'load_balancer' ? `, pool of ${sel.list.length}` : ''}) · request ${reqId}${searchLevel !== level ? ` · search level ${searchLevel} (account level ${level})` : ''}`);
        this.emitState();

        let transientErrors = 0;
        while (!this.cancelRequested && !this.shutdownFlag) {
          await sleep(200);
          if (this.cancelRequested) break;
          const r = await this.db.getDoc(coll, reqId);
          if (r.status === 404) {
            // Request vanished: either matched and removed by a racing read, or expired (~20s).
            transientErrors++;
            if (transientErrors > 2) break;
            continue;
          }
          if (!r.ok) continue; // transient network / server error, keep polling
          const gid = r.doc?.gameId;
          if (gid) { gameId = gid; break; }
        }

        // The game is remembered first, so that a crash from here on cannot lose it.
        if (gameId) this._saveSession({ kind: 'game', gameId });
        // Always clean up the request document.
        await this.db.deleteDoc(coll, reqId).catch(() => {});

        if (!gameId && !this.cancelRequested && !this.shutdownFlag) {
          this.addLog('info', 'Queue request expired without a match, searching again');
          await sleep(250);
        }
      }

      if (!gameId) {
        const cancelled = this.cancelRequested;
        this.queueInfo = { active: false, modeId: null, modeLabel: null, coll: null, reqId: null, since: null, source: null, list: null, gameId: null };
        this._clearSession();
        this.addLog('info', cancelled ? 'Queue cancelled' : 'Queue ended without a match');
        this.busy = false;
        this._setStatus('idle');
        if (!cancelled && this.settings.autoQueue) this._scheduleAuto(1500);
        return { ok: true, cancelled, gameId: null };
      }

      // Matched!
      matchedGameId = gameId;
      this._saveSession({ kind: 'game', gameId });
      this.queueInfo = { ...this.queueInfo, active: false, gameId };
      this.addLog('info', `Matched! Game ${gameId} (${mode.label})`);
      this.emitState();
      const res = await this._playGame(gameId, { mode });
      this.busy = false;
      this.queueInfo = { active: false, modeId: mode.id, modeLabel: mode.label, coll: null, reqId: null, since: null, source: null, list: null, gameId };
      if (!this.shutdownFlag) this._setStatus('idle');
      if (this.settings.autoQueue && !this.shutdownFlag && !this.cancelRequested) this._scheduleAuto();
      return { ok: true, gameId, ...res };
    } catch (e) {
      if (reqId && coll) await this.db.deleteDoc(coll, reqId).catch(() => {});
      this.queueInfo = { active: false, modeId: null, modeLabel: null, coll: null, reqId: null, since: null, source: null, list: null, gameId: matchedGameId };
      if (matchedGameId) {
        // Already matched: keep the session so the next start resumes/settles the game
        // instead of dropping it (a dropped game would be lost midway).
        this._saveSession({ kind: 'game', gameId: matchedGameId });
        this.addLog('error', `Game ${matchedGameId} interrupted: ${e.message}, kept for resume`);
      } else {
        this._clearSession();
        this.addLog('error', `Queue error: ${e.message}`);
      }
      this.busy = false;
      this._setStatus('idle');
      if (this.settings.autoQueue && !this.cancelRequested && !matchedGameId) this._scheduleAuto(3000);
      return { ok: false, error: e.message, ...(matchedGameId ? { gameId: matchedGameId } : {}) };
    }
  }

  // ---------------- game context ----------------

  _gameContext(g, color, oppUid, mode, oppUser = null) {
    const uid = this.uid;
    const me = {
      uid,
      name: this.profile?.username || `#AU#${uid}`,
      level: Number(this.profile?.level ?? this.user?.level ?? 800),
      avatarUrl: this.profile?.avatarUrl || null,
      country: this.user?.country || null,
      isBot: true,
    };
    const opp = {
      uid: oppUid,
      name: oppUser?.username || `#AU#${oppUid}`,
      level: Number(oppUser?.level ?? 800),
      avatarUrl: oppUser?.avatarUrl || null,
      country: oppUser?.country || null,
      record: oppUser?.stats ? {
        wins: Number(oppUser.stats.gamesWins || 0),
        draws: Number(oppUser.stats.gamesDraws || 0),
        losses: Number(oppUser.stats.gamesLosses || 0),
      } : null,
      isBot: false,
    };
    const createdTs = parseTs(g.createdTime) || Date.now();
    return {
      id: g._id || g.id || null,
      color,
      usUid: uid,
      oppUid,
      mode,
      gameTime: Number(g.gameType?.gameTime ?? mode?.gameTime ?? 600),
      moveTime: Number(g.gameType?.moveTime ?? mode?.moveTime ?? 0),
      createdTs,
      startedAt: createdTs,
      white: color === 'w' ? me : opp,
      black: color === 'b' ? me : opp,
      lastStatus: g.status || null,
      lastReason: g.resultReason || null,
    };
  }

  serverNow() { return Date.now() + this.offset; }

  _anchorOffset(g) {
    const cands = [];
    if (g.lastMove?.timestamp) cands.push(parseTs(g.lastMove.timestamp));
    if (g.timestamp) cands.push(parseTs(g.timestamp));
    if (g._ut) cands.push(parseTs(g._ut));
    if (g._ct) cands.push(parseTs(g._ct));
    for (const ts of cands) {
      if (!ts) continue;
      const off = ts - Date.now();
      if (off > this.offset) this.offset = off;
    }
    // Keep offset within sane bounds.
    if (this.offset > 60000) this.offset = 60000;
  }

  clockRemaining(color, now = this.serverNow()) {
    const c = this.clocks?.[color];
    if (!c) return 0;
    if (!c.ticking || c.at == null) return c.ms;
    return c.ms - Math.max(0, now - c.at);
  }

  _initClocksFromDoc(g, fen) {
    const gt = this.game.gameTime * 1000;
    const wVal = Number.isFinite(Number(g.whitePlayerCurrentTime)) ? Number(g.whitePlayerCurrentTime) : gt;
    const bVal = Number.isFinite(Number(g.blackPlayerCurrentTime)) ? Number(g.blackPlayerCurrentTime) : gt;
    const turn = turnOf(fen);
    const anchorTs = parseTs(g.lastMove?.timestamp) ?? this.game.createdTs;
    const plies = pliesFromFen(fen);
    if (plies === 0) {
      this.clocks = {
        w: { ms: gt, at: this.game.createdTs, ticking: true },
        b: { ms: gt, at: null, ticking: false },
      };
      this.turnStart = { w: this.game.createdTs, b: null };
      this.lastFenChangeTs = this.game.createdTs;
    } else {
      this.clocks = {
        w: { ms: wVal, at: anchorTs, ticking: turn === 'w' },
        b: { ms: bVal, at: anchorTs, ticking: turn === 'b' },
      };
      this.turnStart = { w: turn === 'w' ? anchorTs : null, b: turn === 'b' ? anchorTs : null };
      this.lastFenChangeTs = anchorTs;
    }
    this.moveCount = { w: Math.ceil(plies / 2), b: Math.floor(plies / 2) };
    this.fenCount = 1;
  }

  _applyMoveClock(mover, writtenValue, tsMove) {
    const inc = this.game.moveTime * 1000;
    const startTs = this.turnStart[mover];
    const W = Number.isFinite(writtenValue) ? writtenValue : this.clocks[mover].ms;
    let newMs;
    if (startTs != null) newMs = W + inc - Math.max(0, tsMove - startTs);
    else newMs = W + inc;
    this.clocks[mover] = { ms: newMs, at: tsMove, ticking: false };
    const o = other(mover);
    this.clocks[o] = { ms: this.clocks[o].ms, at: tsMove, ticking: true };
    this.turnStart[o] = tsMove;
  }

  _joinedStatus() { return this.game.color === 'w' ? 'JOINED_W' : 'JOINED_B'; }

  async _writeTerminal(status, reason, clockFields = {}) {
    const gid = this.game.id;
    const fields = { status, resultReason: reason, timestamp: nowIso(this.serverNow()), ...clockFields };
    const paths = Object.keys(fields);
    try {
      const r = await this.db.patchDoc('games', gid, fields, paths);
      if (r.ok) {
        this.addLog('info', `Wrote terminal state ${status} / ${reason}`);
        this.terminalWrite = { status, reason, at: Date.now() };
        this._terminalWriteAt = { status, reason, at: Date.now() };
      } else {
        this.addLog('warn', `Terminal write ${status}/${reason} failed (${r.status})`);
      }
      return r.ok;
    } catch (e) {
      this.addLog('warn', `Terminal write error: ${e.message}`);
      return false;
    }
  }

  // ---------------- main game loop ----------------

  async _playGame(gameId, { mode = null } = {}) {
    this._setStatus('joining');
    let g = null;
    for (let attempt = 0; attempt < 3 && !g; attempt++) {
      if (attempt) await sleep(600);
      g = await this.db.getGame(gameId).catch(() => null);
    }
    if (!g) throw new Error(`Game ${gameId} not found`);
    const uid = this.uid;
    if (g.whitePlayer !== uid && g.blackPlayer !== uid) throw new Error('Game does not include this account');
    const color = g.whitePlayer === uid ? 'w' : 'b';
    const oppUid = color === 'w' ? g.blackPlayer : g.whitePlayer;
    const oppUser = await this.db.getUser(oppUid).catch(() => null);
    const gm = modeFromGameType(g.gameType) || mode || MODE_BY_ID[this.settings.mode] || null;
    const game = this._gameContext(g, color, oppUid, gm, oppUser);

    this.game = game;
    this.chat = [];
    this._chatText = '';
    this._chatSeen = 0;
    this.chats.begin({
      gameId, color, modeLabel: gm?.label || `${game.gameTime}+${game.moveTime}`, startedAt: game.createdTs, expireAt: g.expireAt,
      opponent: {
        uid: oppUid, name: oppUser?.username || '', level: oppUser?.level ?? null,
        avatarUrl: oppUser?.avatarUrl || null, country: oppUser?.country || null,
      },
    });
    this._drawOffers = { count: 0, atMove: 0 };
    this._playStatus = null;
    this.finalGame = null;
    this._finishedFor = null;
    this._endedAtServer = null;
    this.lastResult = null;
    this.live = null;
    this._lastMove = null;
    this._lastOurs = null;
    this.lastMoveWasOurs = false;
    this.lastEval = null;
    this.considering = null;
    this.lastSearchView = null;
    this.offset = 0;
    this.tracker = new GameTracker(g.gameFEN || START_FEN);
    this.joined = false;
    this.gameFinished = false;
    this.fenCount = 0;
    this.lastAnalysisFen = null;
    this.analysing = false;
    this.searching = false;
    this.terminalWrite = null;
    this._terminalWriteAt = null;
    this._saveSession({ kind: 'game', gameId });
    this._engineNeedsNewGame = true;
    const eff = this._effectiveEngine();
    this._applyEngineOptions(eff, { logChange: false });
    this._gameMetrics = {
      modeId: gm?.id || `${game.gameTime}+${game.moveTime}`,
      bucket: eff.bucket, gameTime: game.gameTime, moveTime: game.moveTime,
      auto: eff.auto, factor: eff.adaptiveFactor, activeEngines: eff.activeEngines,
      targetMs: eff.movetimeMs, previewMs: eff.analysisMs, threads: eff.threads, hash: eff.hash,
      timeTroubleMs: eff.timeTroubleMs, comfortMs: eff.comfortMs,
      moves: 0, thinkMsTotal: 0, thinkMsMax: 0, searchMsTotal: 0, depthMax: 0,
      minClockMs: Infinity, lastClockMs: null,
      manual: !!this.settings.manual, // any part played by hand: not a game to tune the engine on
    };
    this.addLog('info', `Game ${gameId}: playing ${color === 'w' ? 'white' : 'black'} vs ${(color === 'w' ? game.black : game.white).name} (${(color === 'w' ? game.black : game.white).level}) · ${gm?.label || `${game.gameTime}+${game.moveTime}`}`);
    this.addLog('info', `Engine plan: ${this._describeEngine(eff)}`);

    let misses = 0;
    try {
      await this._onSnapshot(g, { initial: true });
      if (!this.gameFinished) {
        this._setStatus('playing');
        this.emitState();
      }
      while (!this.gameFinished && !this.shutdownFlag) {
        await sleep(misses > 25 ? 1000 : POLL_MS);
        if (this.gameFinished || this.shutdownFlag) break;
        let snap;
        try { snap = await this.db.getGame(gameId); } catch { snap = null; }
        if (!snap) {
          misses++;
          if (misses === 25) this.addLog('warn', `Losing contact with game ${gameId}, retrying (session kept for resume)`);
          continue;
        }
        if (misses >= 25) this.addLog('info', `Contact with game ${gameId} restored`);
        misses = 0;
        try {
          await this._onSnapshot(snap, {});
        } catch (e) {
          this.addLog('error', `Snapshot handling error: ${e.message}`);
        }
      }
    } finally {
      this._settleIntent({ ok: false, error: 'The game is over' });
      // If the game did not reach a terminal state, keep enough state to retry later.
      if (!this.gameFinished) {
        this.game = null;
      }
    }
    if (!this.shutdownFlag) {
      const result = this.lastResult?.gameId === gameId ? this.lastResult.result : null;
      this.chats.end(gameId, result);
      // Nobody to say goodbye to in a game that never started.
      if (this.gameFinished && result && result !== 'void') this._autoSay('end', game).catch(() => {});
    }
    return { ok: true, finished: true, result: this.lastResult };
  }

  async _onSnapshot(g, { initial = false } = {}) {
    const game = this.game;
    if (!game) return;
    this._takeChat(g);
    const offerBefore = this._drawOfferedBy();
    game.lastStatus = g.status || game.lastStatus;
    if (g.status && !DRAW_REQ_STATUSES.includes(g.status) && !isTerminalStatus(g.status)) this._playStatus = g.status;
    const offer = this._drawOfferedBy();
    if (offer !== offerBefore) {
      if (offer === 'them') this.addLog('info', 'The opponent offers a draw');
      this.emitState();
    }
    game.lastReason = g.resultReason || game.lastReason;
    this._anchorOffset(g);

    // Terminal?
    if (isTerminalStatus(g.status)) {
      await this.handleEnd(g);
      return;
    }

    // Join (once per game).
    if (!this.joined) {
      const myStatus = this._joinedStatus();
      const st = g.status;
      const otherJoin = myStatus === 'JOINED_W' ? 'JOINED_B' : 'JOINED_W';
      if (st === myStatus) {
        this.joined = true;
      } else if (!st || st === 'CREATED' || st === 'STARTED' || st === otherJoin) {
        const r = await this.db.patchDoc('games', game.id, { status: myStatus, timestamp: nowIso(this.serverNow()) }, ['status', 'timestamp']);
        if (r.ok) {
          this.joined = true;
          this.addLog('info', `Joined ${game.id} as ${myStatus}`);
        } else if (r.status && r.status >= 400 && r.status !== 429) {
          // If the game already moved on (e.g. terminal or draw request), re-read next tick.
          this.addLog('warn', `Join write failed (${r.status})`);
        }
      } else {
        // DRAW_REQ_* or something else non-terminal: leave it alone.
        this.joined = true;
      }
    }

    if (this.joined && !game.greeted) {
      game.greeted = true;
      this._autoSay('start', game).catch(() => {});
    }

    const fen = g.gameFEN || START_FEN;
    const us = game.color;

    if (initial) {
      this._initClocksFromDoc(g, fen);
      if (this.tracker.fen !== fen) this.tracker.reset(fen);
      this._lastMove = this._makeLastMoveFromDoc(g, fen);
      this.lastMoveWasOurs = false;
    } else if (fen !== this.tracker.fen) {
      const prevFen = this.tracker.fen;
      const res = this.tracker.observe(fen);
      const move = res.move;
      let mover = move?.color;
      if (!mover) {
        // Infer from whose clock advanced / turn flipped.
        const prevTurn = turnOf(prevFen);
        mover = other(prevTurn);
      }
      const tsMove = parseTs(g.lastMove?.timestamp) ?? this.serverNow();
      const field = clockFieldOf(mover);
      const written = Number(g[field]);
      this._applyMoveClock(mover, Number.isFinite(written) ? written : this.clocks[mover].ms, tsMove);
      this.lastFenChangeTs = tsMove;
      this.fenCount++;
      this.moveCount[mover]++;
      const lm = this._makeLastMoveFromDoc(g, fen, move, mover);
      if (mover === us) {
        // Echo of our own move (normally already observed optimistically).
        this._lastOurs = lm;
        this._lastMove = lm;
        this.lastMoveWasOurs = true;
      } else {
        this._lastMove = lm;
        this.lastMoveWasOurs = false;
        // The last score and search stay up until the next search is done.
        this.lastAnalysisFen = null;
      }
    }

    // Rules: checkmate / 50-move / threefold / stalemate / insufficient material.
    const rules = rulesOutcome(fen, this.tracker.previousFens());
    if (rules) {
      if (!this._recentTerminalWrite() && this.terminalWrite?.status !== rules.status) {
        this.addLog('info', `Game over by rule: ${rules.reason} → ${rules.status}`);
        await this._writeTerminal(rules.status, rules.reason, {});
      }
      return;
    }

    const now = this.serverNow();
    const turn = turnOf(fen);
    const them = other(us);
    const idle = now - this.lastFenChangeTs;
    // The fullmove counter is authoritative (even when resuming mid-game); tracker.ply covers synthetic positions.
    const plies = Math.max(this.tracker.ply, pliesFromFen(fen));
    const stage1 = abandonStage1Ms(game.gameTime);
    const grace = 600;

    if (this._intent && this._intent.kind !== 'move' && await this._runIntent(fen, g)) return;

    if (turn === them) {
      // Opponent to move: check clock expiry, then the app's inactivity (abandon) timers.
      if (this._recentTerminalWrite()) return;
      const remThem = this.clockRemaining(them, now);
      if (remThem <= 0) {
        this.addLog('info', `Opponent clock expired (${Math.round(remThem)}ms) → claiming TIMEOUT win`);
        await this._writeTerminal(statusForWin(us), 'TIMEOUT', { [clockFieldOf(them)]: 0 });
        return;
      }
      if (plies === 0) {
        // First-FEN window: the app's stage-1 timer (b()) ends as DRAW_TIMEOUT (unrated).
        if (idle >= stage1 + grace) {
          this.addLog('info', `Opponent did not start within ${Math.round(stage1 / 1000)}s → DRAW_TIMEOUT`);
          await this._writeTerminal('DRAW_TIMEOUT', 'DRAW_TIMEOUT', {});
          return;
        }
      } else {
        // Later FENs: real inactivity timeout, min(c(), opponent clock at turn start).
        const rStart = this.clocks[them].ms;
        const cap = Math.min(abandonRealMs(game.gameTime), rStart > 0 ? rStart : abandonRealMs(game.gameTime));
        // Without grace: the opponent's app may claim the same timeout for itself at this very moment.
        if (idle >= cap) {
          this.addLog('info', `Opponent abandoned (${Math.round(idle / 1000)}s idle) → claiming TIMEOUT win`);
          await this._writeTerminal(statusForWin(us), 'TIMEOUT', {});
          return;
        }
      }
      // Live preview: analyse the position while the opponent thinks.
      this._maybeAnalyse(fen);
      return;
    }

    // Our turn.
    const remUs = this.clockRemaining(us, now);
    if (remUs <= 0) {
      if (!this._recentTerminalWrite()) {
        this.addLog('warn', `Our clock expired (${Math.round(remUs)}ms) → TIMEOUT loss`);
        await this._writeTerminal(statusForWin(them), 'TIMEOUT', { [clockFieldOf(us)]: 0 });
      }
      return;
    }
    if (this.settings.manual) {
      if (this._intent?.kind === 'move') await this._runIntent(fen);
      else this._maybeAnalyse(fen);
      return;
    }
    if (this.searching) return;

    await this._thinkAndMove(g, fen);
  }

  _recentTerminalWrite() {
    return !!(this._terminalWriteAt && Date.now() - this._terminalWriteAt.at < 2500);
  }

  _makeLastMoveFromDoc(g, fen, move = null, mover = null) {
    if (move) return { from: move.from, to: move.to, promotion: move.promotion || null, san: move.san, uci: move.uci, color: move.color };
    const lm = g.lastMove;
    if (!lm || lm.positionFrom == null || lm.positionTo == null) return null;
    let color = mover;
    if (!color) {
      color = lm.playerId && lm.playerId === this.uid ? this.game?.color : other(this.game?.color || 'w');
    }
    let san = null;
    try {
      // A mid-game resume has no previous FEN to diff, but if the tracker already saw the position before this move we can name it.
      const prev = this.tracker?.fens?.[this.tracker.fens.length - 2];
      if (prev) {
        const found = findMoveByFen(prev, fen);
        if (found) san = found.san;
      }
    } catch { /* ignore */ }
    return {
      from: posToSquare(lm.positionFrom),
      to: posToSquare(lm.positionTo),
      promotion: null,
      san,
      uci: null,
      color,
      timestamp: lm.timestamp || null,
    };
  }

  _maybeAnalyse(fen) {
    const eff = this._effectiveEngine();
    const manual = !!this.settings.manual;
    // On the turn of the person playing by hand: a full search, shown as the engine's move.
    const advise = manual && turnOf(fen) === this.game?.color;
    const analysisMs = advise ? eff.movetimeMs : eff.analysisMs;
    if (!analysisMs || this.analysing || this.searching || !this.engine || !this.engineInfo.ready) return;
    if (this.lastAnalysisFen === fen) return;
    // Never preview with little time on our own clock: the preview would sit in front of
    // our reply in Stockfish's queue.
    const us = this.game?.color;
    if (!manual && us && eff.previewMinClockMs > 0 && this.clockRemaining(us) < eff.previewMinClockMs) return;
    this.lastAnalysisFen = fen;
    this.analysing = true;
    const turn = turnOf(fen);
    const gameRef = this.game;
    this._searchEngine(fen, { movetime: analysisMs, ...this._look(fen, analysisMs) })
      .then((res) => {
        if (this.game !== gameRef || this.gameFinished) return;
        if (this.tracker?.fen !== fen) return;
        this.lastEval = evalWhite(res.info, turn) || this.lastEval;
        this.lastSearchView = { ...this._searchSummary(res, fen, turn), preview: !advise };
        if (advise) this.lastSearchView.chosenSan = playUci(fen, res.bestmove)?.san;
        this.engineInfo.lastSearch = this._searchSummary(res, fen, turn);
        this.emitState();
      })
      .catch(() => {})
      .finally(() => { this.analysing = false; this._flushEngineOptions(); });
  }

  async _thinkAndMove(g, fen) {
    const game = this.game;
    if (!game || this.gameFinished || this.searching) return;
    const us = game.color;
    const them = other(us);
    const turn = turnOf(fen);
    if (turn !== us) return;
    if (!this.engine || !this.engineInfo.ready) {
      this.addLog('warn', 'Engine not ready, attempting restart...');
      await this.initEngine();
      if (!this.engineInfo.ready) {
        await this._fallbackMove(g, fen);
        return;
      }
    }
    const eff = this._applyEffectiveEngine();
    this.searching = true;
    // Clock-aware target: full plan while there is time, faster when the clock runs low.
    const incMs = game.moveTime * 1000;
    const rem = this.clockRemaining(us);
    const budget = computeMoveBudget(eff, rem, incMs);
    let search = null;
    try {
      search = await this._searchEngine(fen, { movetime: budget, ...this._look(fen, budget) });
    } catch (e) {
      this.addLog('error', `Engine search failed: ${e.message}`);
      // Restart the engine once and retry before ever considering a fallback move.
      try { await this.initEngine(); } catch { /* logged by initEngine */ }
      if (this.engineInfo.ready && !this.shutdownFlag && !this.gameFinished && this.game === game) {
        const rem2 = this.clockRemaining(us);
        const budget2 = computeMoveBudget(this._effectiveEngine(), rem2, incMs);
        try {
          search = await this._searchEngine(fen, { movetime: budget2 });
        } catch (e2) {
          this.addLog('error', `Engine retry failed: ${e2.message}`);
        }
      }
    }
    this.searching = false;
    this._flushEngineOptions();
    if (this.gameFinished || this.shutdownFlag || this.game !== game) return;
    if (this.settings.manual) return; // taken over while thinking
    if (!search || !search.bestmove) {
      await this._fallbackMove(g, fen, 'engine returned no move');
      return;
    }
    const later = await this._holdMate(fen, search.bestmove, budget);
    if (later) {
      if (this.gameFinished || this.shutdownFlag || this.game !== game || this.settings.manual) return;
      search = later;
    }
    const played = playUci(fen, search.bestmove);
    if (!played) {
      await this._fallbackMove(g, fen, `engine move ${search.bestmove} was not legal`);
      return;
    }
    const summary = this._searchSummary(search, fen, turn);
    summary.chosenSan = played.san;
    this.lastEval = evalWhite(search.info, turn) || this.lastEval;
    this.lastSearchView = summary;
    this.engineInfo.lastSearch = summary;
    await this._commitMove(played, { source: 'engine', search });
  }

  // A checkmate this early would give no Elo. Returns the best move that plays on, or null when the
  // checkmate counts, the clock is low, or no other move keeps the win safe.
  async _holdMate(fen, uci, movetime) {
    const mate = playUci(fen, uci);
    if (!mate || rulesOutcome(mate.after)?.reason !== 'CHECKMATE') return null;
    if (Number(this.profile?.level) < STRICT_LEVEL || loserMovesFromFen(mate.after) >= MIN_LOSER_MOVES) return null;
    if (this.clockRemaining(this.game.color) < HOLD_MATE_MIN_CLOCK_MS) return null;
    const before = [...(this.tracker?.previousFens() || []), fen];
    const only = new Chess(fen).moves({ verbose: true })
      .filter((m) => !rulesOutcome(m.after, before)).map((m) => m.from + m.to + (m.promotion || ''));
    if (!only.length) return null;
    this.searching = true;
    try {
      const search = await this._searchEngine(fen, { movetime, only });
      const s = search?.info?.score;
      const safe = s && (s.type === 'mate' ? s.value > 0 : s.value >= HOLD_MATE_MIN_CP);
      if (!safe || !only.includes(search.bestmove)) return null;
      this.addLog('info', `Checkmate held back: under ${MIN_LOSER_MOVES} opponent moves gives no Elo`);
      return search;
    } catch (e) {
      this.addLog('warn', `Could not look past the checkmate: ${e.message}`);
      return null;
    } finally {
      this.searching = false;
    }
  }

  async _fallbackMove(g, fen, why = 'engine unavailable') {
    if (this.shutdownFlag || this.gameFinished || this.settings.manual) return;
    // Emergency legal move so the clock never runs out.
    let legal = [];
    try { legal = new Chess(fen).moves({ verbose: true }); } catch { legal = []; }
    if (!legal.length) return;
    const pick = legal[0];
    const played = playUci(fen, `${pick.from}${pick.to}${pick.promotion || ''}`);
    this.addLog('warn', `Fallback move ${played?.san} (${why})`);
    await this._commitMove(played, { source: 'fallback' });
  }

  async _commitMove(played, { source = 'engine', search = null } = {}) {
    const game = this.game;
    if (!game || this.gameFinished) return false;
    if (this.shutdownFlag) return false; // never send a move while the server is shutting down
    const us = game.color;
    const them = other(us);
    const inc = game.moveTime * 1000;
    const now = this.serverNow();
    const rem = this.clockRemaining(us, now);
    if (rem <= 0) {
      this.addLog('warn', 'Clock expired before move could be sent');
      await this._writeTerminal(statusForWin(them), 'TIMEOUT', { [clockFieldOf(us)]: 0 });
      return false;
    }
    const baseline = this.clocks[us].ms;
    const writeValue = Math.max(0, Math.round(baseline));
    const newMs = baseline + inc - Math.max(0, now - (this.turnStart[us] ?? now));
    const uci = played.uci;
    const from = played.from, to = played.to;
    const stamp = nowIso(now);
    const fields = {
      gameFEN: played.after,
      timestamp: stamp,
      lastMove: {
        playerId: this.uid,
        positionFrom: posOf(from),
        positionTo: posOf(to),
        timestamp: stamp,
      },
      [clockFieldOf(us)]: writeValue,
    };
    const paths = ['gameFEN', 'timestamp', 'lastMove', clockFieldOf(us)];
    let r;
    try { r = await this.db.patchDoc('games', game.id, fields, paths); } catch (e) { r = { ok: false, status: 0, error: e.message }; }
    if (!r.ok) {
      this.addLog('warn', `Move PATCH failed (${r.status}) ${JSON.stringify(r.error || '').slice(0, 160)}`);
      return false;
    }
    // Optimistically advance our local model so we do not send the same move twice.
    const res = this.tracker.observe(played.after);
    const tsMove = now;
    this._applyMoveClock(us, writeValue, tsMove);
    // sanity: newMs computed from the same terms
    this.clocks[us].ms = newMs;
    const metrics = this._gameMetrics;
    if (metrics) {
      const spent = Math.max(0, tsMove - (this.turnStart[us] ?? tsMove));
      metrics.moves++;
      metrics.thinkMsTotal += spent;
      metrics.thinkMsMax = Math.max(metrics.thinkMsMax, spent);
      metrics.minClockMs = Math.min(metrics.minClockMs, newMs);
      metrics.lastClockMs = newMs;
      if (search) {
        metrics.searchMsTotal += search.elapsedMs ?? 0;
        metrics.depthMax = Math.max(metrics.depthMax, search.info?.depth ?? 0);
      }
    }
    this.lastFenChangeTs = tsMove;
    this.fenCount++;
    this.moveCount[us]++;
    const lm = { from, to, promotion: played.promotion || null, san: played.san, uci, color: us };
    this._lastOurs = lm;
    this._lastMove = lm;
    this.lastMoveWasOurs = true;
    this.lastAnalysisFen = null;
    const thinkMs = Math.max(0, tsMove - (this.turnStart[us] ?? tsMove));
    this.addLog('info', `Move ${this.tracker.moves.filter(Boolean).length}. ${played.san} (${uci})${source === 'engine' ? ` · depth ${search?.info?.depth ?? '?'} · ${this._fmtEval(evalWhite(search?.info, us))?.text ?? ''}` : ''} · think ${Math.round(thinkMs)}ms · clock ${(writeValue / 1000).toFixed(1)}s`);
    this.emitState();

    // Did our move end the game by a board rule? Write terminal immediately.
    const rules = rulesOutcome(played.after, this.tracker.previousFens());
    if (rules) {
      this.addLog('info', `Our move ended the game: ${rules.reason} → ${rules.status}`);
      await this._writeTerminal(rules.status, rules.reason, {});
    }
    return true;
  }

  // ---------------- settlement ----------------

  async handleEnd(g) {
    const game = this.game;
    if (!game) return;
    if (this._finishedFor === g.id) return;
    this._finishedFor = g.id;
    const us = game.color;
    const them = other(us);
    const status = g.status;
    const reason = g.resultReason || (status === 'DRAW' ? 'DRAW' : status?.startsWith('GIVE_UP') ? 'GIVE_UP' : 'UNKNOWN');
    const cls = classifyResult(status, reason, us);
    const endedTs = parseTs(g.timestamp) || parseTs(g._ut) || this.serverNow();
    const nowDate = new Date(endedTs);
    const fen = g.gameFEN || this.tracker?.fen || START_FEN;
    const plies = Math.max(this.tracker?.ply ?? 0, pliesFromFen(fen));
    const movesSan = this.tracker ? this.tracker.moves.map((m) => m?.san || '?') : [];
    const oppPlayer = us === 'w' ? game.black : game.white;
    const gm = this._gameMetrics;
    const planEff = this._effectiveEngine();

    this._setStatus('settling');
    this.gameFinished = true;
    this.finalGame = { ...g, status, resultReason: reason };
    this._endedAtServer = endedTs;
    this.searching = false;
    this.analysing = false;
    // Stop the clocks at the moment the game ended so nothing keeps ticking afterwards.
    this._freezeClocks(endedTs);
    game.lastStatus = status;
    game.lastReason = reason;

    const record = {
      id: `${g.id}`,
      gameId: g.id,
      modeId: game.mode?.id || null,
      modeLabel: game.mode?.label || `${game.gameTime}+${game.moveTime}`,
      gameTime: game.gameTime,
      moveTime: game.moveTime,
      color: us,
      opponent: { uid: game.oppUid, name: oppPlayer.name, level: oppPlayer.level },
      status,
      reason,
      reasonLabel: REASON_LABEL[reason] || reason,
      result: cls?.result || 'void',
      outcome: cls?.outcome || null,
      rated: false,
      oldLevel: this.profile?.level ?? null,
      newLevel: this.profile?.level ?? null,
      delta: 0,
      score: this.profile?.score ?? 0,
      noPoints: null,
      noPointsLabel: null,
      moves: movesSan,
      plies,
      finalFen: fen,
      startedAt: new Date(game.startedAt).toISOString(),
      endedAt: nowDate.toISOString(),
      durationMs: Math.max(0, endedTs - game.startedAt),
      engine: gm?.manual ? null : (this.engineInfo.name || 'Stockfish'),
      manual: !!gm?.manual,
      engineMs: gm?.targetMs ?? planEff.movetimeMs,
      settlement: null,
    };

    if (status === 'DRAW_TIMEOUT' || !cls || !cls.outcome) {
      // DRAW_TIMEOUT: the app does not touch rating or stats at all.
      record.result = 'void';
      record.reasonLabel = 'Draw timeout (unrated)';
      this.addLog('info', `Game ${g.id} ended: DRAW_TIMEOUT: no rating change`);
    } else {
      try {
        const freshUser = (await this.db.getUser()) || this.user;
        let oppLevel = Number(oppPlayer.level ?? 800);
        const freshOpp = await this.db.getUser(game.oppUid).catch(() => null);
        if (freshOpp && Number.isFinite(Number(freshOpp.level))) oppLevel = Number(freshOpp.level);
        const materialDiff = materialDiffFor(fen, us);
        const loserMoves = Math.floor(plies / 2);
        const today = yyyymmddLocal(nowDate);
        const wonToday = this.history.some((h) => h.result === 'win' && h.opponent?.uid === game.oppUid && h.endedAt && localDay(h.endedAt) === today);
        const st = settle({
          user: freshUser,
          oppLevel,
          outcome: cls.outcome,
          reason,
          durationMs: record.durationMs,
          materialDiff,
          loserMoves,
          now: nowDate,
          fromInvite: false,
          wonToday,
          ranked: true,
        });
        // Persist to our own user document.
        let patched = false;
        for (let attempt = 0; attempt < 3 && !patched; attempt++) {
          const fields = { ...st.fields };
          if (attempt > 0) {
            // Recompute on conflict / retry with fresh doc so stats increments are not lost.
            const again = (await this.db.getUser()) || freshUser;
            const st2 = settle({
              user: again, oppLevel, outcome: cls.outcome, reason, durationMs: record.durationMs,
              materialDiff, loserMoves, now: nowDate, fromInvite: false, wonToday, ranked: true,
            });
            Object.assign(fields, st2.fields);
          }
          const r = await this.db.patchDoc('users', this.uid, fields, Object.keys(fields));
          if (r.ok) {
            patched = true;
            this.user = { ...(freshUser || this.user || {}), ...fields, _id: this.uid };
            this.profile = profileSummary(this.user);
          } else {
            this.addLog('warn', `Profile update failed (${r.status}), retry ${attempt + 1}/3`);
            await sleep(400);
          }
        }
        if (!patched) this.addLog('error', 'Could not persist rating update to Firestore; local history still records it');
        record.rated = true;
        record.oldLevel = st.oldLevel;
        record.newLevel = st.newLevel;
        record.delta = st.delta;
        record.score = st.score ?? this.profile?.score ?? 0;
        record.noPoints = st.noPoints;
        record.noPointsLabel = st.noPoints || null;
        record.opponent.level = oppLevel;
        record.settlement = {
          special: reason === 'GIVE_UP' || reason === 'ABANDONING' || reason === 'TIMEOUT',
          wouldBeLevel: st.wouldBeLevel,
          oppNewLevel: st.oppNewLevel,
          materialDiff,
          loserMoves,
          winsAfter: st.stats.gamesWins,
          streak: st.streak,
          badgeData: st.badgeData,
          fields: Object.keys(st.fields),
        };
        const sign = st.delta > 0 ? '+' : '';
        this.addLog('info', `Game ${g.id} ended: ${cls.result.toUpperCase()} by ${REASON_LABEL[reason] || reason} · Elo ${st.oldLevel} → ${st.newLevel} (${sign}${st.delta})${st.noPoints ? ` · no points (${st.noPoints})` : ''}`);
      } catch (e) {
        this.addLog('error', `Settlement failed: ${e.message}`);
      }
    }

    // Learn from this game for the auto engine. Manual settings are left alone.
    if (gm && !gm.manual && !gm.byHand) {
      const avgThink = gm.moves ? Math.round(gm.thinkMsTotal / gm.moves) : 0;
      const minClock = Number.isFinite(gm.minClockMs) ? `${(gm.minClockMs / 1000).toFixed(1)}s` : 'n/a';
      const maxThink = Math.round(gm.thinkMsMax);
      if (gm.auto && record.result !== 'void') {
        const tune = this.tuner.recordGame({
          modeId: gm.modeId, gameTime: gm.gameTime, moveTime: gm.moveTime, bucket: gm.bucket,
          result: record.result, reason,
          moves: gm.moves, minClockMs: gm.minClockMs,
          timedOut: record.result === 'loss' && reason === 'TIMEOUT',
        });
        if (tune.changed) {
          const tighter = tune.factor < tune.oldFactor;
          this.addLog(tighter ? 'warn' : 'info',
            `Auto engine ${tighter ? 'tightened' : 'relaxed'} for ${gm.bucket}: think ×${tune.factor.toFixed(2)} (was ×${tune.oldFactor.toFixed(2)}) · ${tune.reason} · ${gm.moves} moves, avg ${avgThink}ms, max ${maxThink}ms, min clock ${minClock}`);
        } else {
          this.addLog('info',
            `Auto engine ${gm.bucket}: ${gm.moves} moves · avg think ${avgThink}ms · max ${maxThink}ms · min clock ${minClock} · factor ×${tune.factor.toFixed(2)}`);
        }
      } else if (!gm.auto) {
        this.addLog('info',
          `Manual engine ${gm.bucket}: ${gm.moves} moves · avg think ${avgThink}ms · max ${maxThink}ms · min clock ${minClock}`);
      }
    }
    this._gameMetrics = null;

    // Keep the switcher's cached rating/username in step with the settled profile.
    if (this.profile && this.uid) {
      updateAccountMeta(this.uid, {
        username: this.profile.username || null,
        level: Number.isFinite(Number(this.profile.level)) ? Number(this.profile.level) : null,
      });
    }

    // History record (newest first), de-duplicated by gameId.
    this.history = this.history.filter((h) => h.gameId !== record.gameId);
    this.history.unshift(record);
    if (this.history.length > 1000) this.history.length = 1000;
    this._saveHistory();
    this._clearSession();

    // result for the live panel / SSE
    const result = {
      gameId: g.id,
      result: record.result,
      outcome: record.outcome,
      status,
      reason,
      reasonLabel: record.reasonLabel,
      oldLevel: record.oldLevel,
      newLevel: record.newLevel,
      delta: record.delta,
      noPoints: record.noPoints,
      score: record.score,
      opponent: record.opponent,
      color: us,
      moves: record.moves,
      plies,
      durationMs: record.durationMs,
      endedAt: record.endedAt,
    };
    this.lastResult = result;

    // Freeze live view on the final position (clocks already stopped by _freezeClocks).
    if (this.tracker) {
      if (g.gameFEN && this.tracker.fen !== g.gameFEN) { try { this.tracker.observe(g.gameFEN); } catch { /* ignore */ } }
    }
    if (this.game) {
      const frozen = this.buildLive();
      if (frozen) {
        frozen.active = false;
        frozen.status = status;
        frozen.resultReason = reason;
        frozen.result = result;
        frozen.waitingFor = null;
        frozen.engineThinking = false;
        frozen.analysing = false;
        this.live = frozen;
      }
    }
    this.emit('result', result);
    this.emitState();
    await sleep(50);
  }
}

// ---------------- misc helpers ----------------

// Username for a brand-new full (Google/email) account, sanitised the way the app's
// LoginActivity does: only letters, digits, '_' and '-', at most 20 characters.
function appUsername(meta) {
  const raw = String(meta?.displayName || meta?.username || (meta?.email ? String(meta.email).split('@')[0] : ''))
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 20);
  return raw || `player${Date.now().toString(36)}`;
}

function historyView(h) {
  if (!h) return h;
  return {
    gameId: h.gameId, endedAt: h.endedAt, startedAt: h.startedAt, modeId: h.modeId, modeLabel: h.modeLabel,
    color: h.color, opponent: h.opponent, result: h.result, status: h.status, reason: h.reason, reasonLabel: h.reasonLabel,
    rated: h.rated, oldLevel: h.oldLevel, newLevel: h.newLevel, delta: h.delta, score: h.score,
    noPoints: h.noPoints, noPointsLabel: h.noPointsLabel, plies: h.plies, durationMs: h.durationMs,
    engine: h.engine, engineMs: h.engineMs,
  };
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function posOf(square) {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]);
  return (rank - 1) * 8 + (7 - file);
}

function pad2(n) { return String(n).padStart(2, '0'); }
function yyyymmddLocal(d) { return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; }
function localDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return yyyymmddLocal(d);
}
