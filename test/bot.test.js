import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot, classifyResult, mergeSettings } from '../src/bot.js';
import { GameTracker, playUci } from '../src/chessUtil.js';
import { START_FEN, MODE_BY_ID } from '../src/config.js';
import { OUTCOME } from '../src/rating.js';

// Build an isolated bot instance without touching data/ files or the network.
function makeBot() {
  const b = new Bot();
  b.uid = 'BOTUID';
  b._saveSettings = () => {};
  b._saveHistory = () => {};
  b._saveSession = () => {};
  b._clearSession = () => {};
  b.emit = () => true;
  b.emitState = () => {};
  b.profile = { uid: 'BOTUID', username: 'bot', level: 800, score: 0, streakDays: 0, badgeWins10d: 0, stats: { gamesAll: 0, gamesWins: 0, gamesLosses: 0, gamesDraws: 0 } };
  return b;
}

test('classifyResult maps every terminal status for both colours', () => {
  assert.deepEqual(classifyResult('FINISHED_W', 'CHECKMATE', 'w'), { outcome: OUTCOME.WIN, result: 'win', winner: 'w' });
  assert.deepEqual(classifyResult('FINISHED_W', 'CHECKMATE', 'b'), { outcome: OUTCOME.LOSE, result: 'loss', winner: 'w' });
  assert.deepEqual(classifyResult('FINISHED_B', 'TIMEOUT', 'b'), { outcome: OUTCOME.WIN, result: 'win', winner: 'b' });
  assert.deepEqual(classifyResult('FINISHED_B', 'TIMEOUT', 'w'), { outcome: OUTCOME.LOSE, result: 'loss', winner: 'b' });
  // resignation status names the resigning side
  assert.deepEqual(classifyResult('GIVE_UP_W', 'GIVE_UP', 'b'), { outcome: OUTCOME.WIN, result: 'win', winner: 'b' });
  assert.deepEqual(classifyResult('GIVE_UP_W', 'GIVE_UP', 'w'), { outcome: OUTCOME.LOSE, result: 'loss', winner: 'b' });
  assert.deepEqual(classifyResult('GIVE_UP_B', 'GIVE_UP', 'w'), { outcome: OUTCOME.WIN, result: 'win', winner: 'w' });
  assert.deepEqual(classifyResult('GIVE_UP_B', 'GIVE_UP', 'b'), { outcome: OUTCOME.LOSE, result: 'loss', winner: 'w' });
  assert.deepEqual(classifyResult('DRAW', 'STALEMATE', 'w'), { outcome: OUTCOME.DRAW, result: 'draw', winner: null });
  assert.deepEqual(classifyResult('DRAW', 'REPETITION', 'b'), { outcome: OUTCOME.DRAW, result: 'draw', winner: null });
  assert.deepEqual(classifyResult('DRAW_TIMEOUT', 'DRAW_TIMEOUT', 'w'), { outcome: null, result: 'void', winner: null });
  assert.equal(classifyResult('JOINED_W', null, 'w'), null);
  assert.equal(classifyResult(undefined, null, 'w'), null);
});

test('clock model: remaining time and applying an opponent move with increment', () => {
  const b = makeBot();
  b.game = { moveTime: 2 };
  b.clocks = {
    w: { ms: 180000, at: 1000, ticking: true },
    b: { ms: 175000, at: null, ticking: false },
  };
  b.turnStart = { w: 1000, b: null };

  assert.equal(b.clockRemaining('w', 1000), 180000);
  assert.equal(b.clockRemaining('w', 4000), 177000);
  assert.equal(b.clockRemaining('b', 4000), 175000);

  // White moved at ts=4000, writing 180000 (the ms at the start of the turn); +2s increment, 3s spent.
  b._applyMoveClock('w', 180000, 4000);
  assert.deepEqual(b.clocks.w, { ms: 179000, at: 4000, ticking: false });
  assert.deepEqual(b.clocks.b, { ms: 175000, at: 4000, ticking: true });
  assert.equal(b.turnStart.b, 4000);
  assert.equal(b.clockRemaining('b', 5000), 174000);
  assert.equal(b.clockRemaining('w', 5000), 179000);

  // Black answers at ts=6500 after 2.5s, writing 175000; new ms = 175000 + 2000 - 2500.
  b._applyMoveClock('b', 175000, 6500);
  assert.deepEqual(b.clocks.b, { ms: 174500, at: 6500, ticking: false });
  assert.deepEqual(b.clocks.w, { ms: 179000, at: 6500, ticking: true });
  assert.equal(b.turnStart.w, 6500);
  // Never negative when the mover overran their clock.
  b._applyMoveClock('w', 1000, 12000);
  assert.equal(b.clocks.w.ms, 1000 + 2000 - 5500);
});

test('clock model: no increment and unknown turn start', () => {
  const b = makeBot();
  b.game = { moveTime: 0 };
  b.clocks = { w: { ms: 60000, at: 0, ticking: false }, b: { ms: 59000, at: null, ticking: false } };
  b.turnStart = { w: null, b: null };
  b._applyMoveClock('w', 60000, 5000);
  assert.equal(b.clocks.w.ms, 60000);
  assert.equal(b.clocks.b.ticking, true);
  assert.equal(b.clockRemaining('b', 9000), 55000);
  // turnStart.b was set to 5000 by the previous move, so black spent 9000 - 5000 = 4000ms; no increment.
  b._applyMoveClock('b', 59000, 9000);
  assert.equal(b.clocks.b.ms, 55000);
  assert.equal(b.clocks.w.ticking, true);
});

test('_initClocksFromDoc: fresh game starts white clock at createdTime', () => {
  const b = makeBot();
  const created = Date.parse('2026-12-30T12:00:00.000Z');
  b.game = { gameTime: 180, moveTime: 2, createdTs: created };
  b._initClocksFromDoc({}, START_FEN);
  assert.deepEqual(b.clocks.w, { ms: 180000, at: created, ticking: true });
  assert.deepEqual(b.clocks.b, { ms: 180000, at: null, ticking: false });
  assert.equal(b.turnStart.w, created);
  assert.equal(b.lastFenChangeTs, created);
  assert.deepEqual(b.moveCount, { w: 0, b: 0 });
  // 5s in, white has 175s left; black is untouched.
  assert.equal(b.clockRemaining('w', created + 5000), 175000);
  assert.equal(b.clockRemaining('b', created + 5000), 180000);
});

test('_initClocksFromDoc: mid-game FEN uses doc clocks and lastMove timestamp', () => {
  const b = makeBot();
  const created = Date.parse('2026-12-30T12:00:00.000Z');
  const ts = Date.parse('2026-12-30T12:01:00.000Z');
  b.game = { gameTime: 600, moveTime: 0, createdTs: created };
  const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  b._initClocksFromDoc({
    gameFEN: fen, whitePlayerCurrentTime: 595000, blackPlayerCurrentTime: 600000,
    lastMove: { timestamp: new Date(ts).toISOString() },
  }, fen);
  assert.deepEqual(b.clocks.w, { ms: 595000, at: ts, ticking: false });
  assert.deepEqual(b.clocks.b, { ms: 600000, at: ts, ticking: true });
  assert.equal(b.turnStart.b, ts);
  assert.equal(b.lastFenChangeTs, ts);
  assert.equal(b.clockRemaining('b', ts + 2500), 597500);
  assert.deepEqual(b.moveCount, { w: 1, b: 0 });
});

test('_makeLastMoveFromDoc decodes position indexes and player colour', () => {
  const b = makeBot();
  b.game = { color: 'w' };
  b.tracker = new GameTracker();
  // e2 (11) -> e4 (27) played by the bot (white)
  const lm = b._makeLastMoveFromDoc({ lastMove: { playerId: 'BOTUID', positionFrom: 11, positionTo: 27, timestamp: '2026-12-30T12:00:05.000Z' } }, START_FEN);
  assert.deepEqual(lm, { from: 'e2', to: 'e4', promotion: null, san: null, uci: null, color: 'w', timestamp: '2026-12-30T12:00:05.000Z' });

  // Opponent move (black) on a bot-white game
  const opp = b._makeLastMoveFromDoc({ lastMove: { playerId: 'OTHER', positionFrom: 51, positionTo: 35, timestamp: null } }, START_FEN);
  assert.equal(opp.from, 'e7');
  assert.equal(opp.to, 'e5');
  assert.equal(opp.color, 'b');

  // When the tracker holds the previous FEN, SAN is recovered
  const afterE4 = playUci(START_FEN, 'e2e4').after;
  b.tracker = new GameTracker();
  b.tracker.observe(afterE4);
  const withSan = b._makeLastMoveFromDoc({ lastMove: { playerId: 'BOTUID', positionFrom: 11, positionTo: 27 } }, afterE4);
  assert.equal(withSan.san, 'e4');
  assert.equal(withSan.from, 'e2');
  assert.equal(withSan.to, 'e4');

  // No lastMove
  assert.equal(b._makeLastMoveFromDoc({}, START_FEN), null);
  assert.equal(b._makeLastMoveFromDoc({ lastMove: { playerId: 'x' } }, START_FEN), null);
});

test('updateSettings validates mode and clamps engine settings', () => {
  const b = makeBot();
  assert.equal(b.updateSettings({ mode: 'nope' }).ok, false);
  assert.equal(b.settings.mode, '600+0');

  const r = b.updateSettings({
    mode: '180+2',
    autoQueue: true,
    engine: { movetimeMs: 5, analysisMs: 99999, threads: 0, hash: 2 },
  });
  assert.equal(r.ok, true);
  assert.equal(b.settings.mode, '180+2');
  assert.equal(b.settings.autoQueue, true);
  assert.deepEqual(b.settings.engine, { movetimeMs: 50, analysisMs: 5000, threads: 1, hash: 16 });

  b.updateSettings({ engine: { movetimeMs: 999999, threads: 999, hash: 999999 } });
  assert.deepEqual(b.settings.engine, { movetimeMs: 10000, analysisMs: 5000, threads: 64, hash: 16384 });

  b.updateSettings({ mode: '60+1', autoQueue: false, engine: { movetimeMs: 750, analysisMs: 0, threads: 4, hash: 512 } });
  assert.equal(b.settings.mode, '60+1');
  assert.equal(b.settings.autoQueue, false);
  assert.deepEqual(b.settings.engine, { movetimeMs: 750, analysisMs: 0, threads: 4, hash: 512 });
});

function historyGames() {
  // newest first
  return [
    { gameId: 'g5', result: 'void', rated: false, color: 'w', delta: 0, opponent: { uid: 'o1', level: 800 }, plies: 0, endedAt: '2026-12-30T12:05:00.000Z', moves: [], finalFen: START_FEN },
    { gameId: 'g4', result: 'win', rated: true, color: 'b', oldLevel: 816, newLevel: 832, delta: 16, opponent: { uid: 'o1', level: 820 }, plies: 40, endedAt: '2026-12-30T12:04:00.000Z', moves: ['e4'], finalFen: START_FEN },
    { gameId: 'g3', result: 'win', rated: true, color: 'w', oldLevel: 800, newLevel: 816, delta: 16, opponent: { uid: 'o2', level: 790 }, plies: 30, endedAt: '2026-12-30T12:03:00.000Z', moves: ['d4'], finalFen: START_FEN },
    { gameId: 'g2', result: 'loss', rated: true, color: 'w', oldLevel: 800, newLevel: 784, delta: -16, opponent: { uid: 'o3', level: 800 }, plies: 50, endedAt: '2026-12-30T12:02:00.000Z', moves: [], finalFen: START_FEN },
    { gameId: 'g1', result: 'draw', rated: true, color: 'b', oldLevel: 800, newLevel: 800, delta: 0, opponent: { uid: 'o4', level: 800 }, plies: 60, endedAt: '2026-12-30T12:01:00.000Z', moves: [], finalFen: START_FEN },
  ];
}

test('stats computes rating progress, streaks, form and record', () => {
  const b = makeBot();
  b.profile = { ...b.profile, level: 832, score: 8320000321, stats: { gamesAll: 6, gamesWins: 4, gamesLosses: 1, gamesDraws: 1 }, streakDays: 2, badgeWins10d: 3 };
  b.history = historyGames();
  b.historyMeta = { startLevel: 800, createdAt: '2026-12-30T11:00:00.000Z' };
  const st = b.stats();
  assert.equal(st.startLevel, 800);
  assert.equal(st.level, 832);
  assert.equal(st.peakLevel, 832);
  assert.equal(st.netDelta, 32);
  assert.equal(st.netFromHistory, 16 + 16 - 16 + 0);
  assert.equal(st.gamesAll, 6);
  assert.equal(st.wins, 4);
  assert.equal(st.losses, 1);
  assert.equal(st.draws, 1);
  assert.equal(st.tracked, 5);
  assert.equal(st.ratedTracked, 4);
  assert.equal(st.currentWinStreak, 2);
  assert.equal(st.bestWinStreak, 2);
  assert.equal(st.bestUnbeaten, 2);
  assert.deepEqual(st.form, ['void', 'win', 'win', 'loss', 'draw']);
  assert.equal(st.last20Wins, 2);
  assert.equal(st.last20Losses, 1);
  assert.equal(st.last20Draws, 1);
  assert.equal(st.last20Void, 1);
  assert.equal(st.avgOppLevel, Math.round((820 + 790 + 800 + 800) / 4));
  assert.deepEqual(st.winsByColor, { w: { w: 1, n: 2 }, b: { w: 1, n: 2 } });
  assert.equal(st.badgeWins10d, 3);
  assert.equal(st.streakDays, 2);
  assert.equal(st.score, 8320000321);
  assert.equal(st.lastGameAt, '2026-12-30T12:05:00.000Z');
});

test('stats: peak from history when current level dropped; win rate', () => {
  const b = makeBot();
  b.profile = { ...b.profile, level: 784, stats: { gamesAll: 0, gamesWins: 0, gamesLosses: 0, gamesDraws: 0 } };
  b.history = historyGames();
  b.historyMeta = { startLevel: 800, createdAt: null };
  const st = b.stats();
  assert.equal(st.peakLevel, 832);
  assert.equal(st.peakLevel - st.level, 48);
  assert.equal(st.netDelta, -16);
  assert.equal(st.avgOppLevel, Math.round((820 + 790 + 800 + 800) / 4));
});

test('buildLive exposes the board, clocks and turn for the dashboard', () => {
  const b = makeBot();
  const now = Date.now();
  b.offset = 0;
  b.profile = { ...b.profile, username: 'bot', level: 816 };
  b.game = {
    id: 'game123', color: 'w', gameTime: 600, moveTime: 0, mode: MODE_BY_ID['600+0'], startedAt: now - 4000, createdTs: now - 4000,
    white: { uid: 'BOTUID', name: 'bot', level: 816, isBot: true },
    black: { uid: 'OPP', name: 'rival', level: 800, isBot: false },
  };
  b.tracker = new GameTracker();
  b.clocks = { w: { ms: 600000, at: now, ticking: true }, b: { ms: 600000, at: null, ticking: false } };
  b.turnStart = { w: now, b: null };
  b.gameFinished = false;
  const live = b.buildLive();
  assert.equal(live.active, true);
  assert.equal(live.id, 'game123');
  assert.equal(live.modeLabel, '10+0');
  assert.equal(live.color, 'w');
  assert.equal(live.fen, START_FEN);
  assert.equal(live.turn, 'w');
  assert.equal(live.waitingFor, 'us');
  assert.equal(live.opponent.uid, 'OPP');
  assert.deepEqual(live.moves, []);
  assert.equal(live.moveCount, 0);
  assert.equal(live.clocks.turn, 'w');
  assert.ok(Math.abs(live.clocks.serverNow - Date.now()) < 1000);
  assert.equal(live.clocks.w.ticking, true);
  assert.equal(live.clocks.b.ticking, false);
  assert.ok(live.clocks.w.ms <= 600000 && live.clocks.w.ms > 590000);
  assert.equal(live.clocks.b.ms, 600000);
  assert.equal(live.result, null);
  assert.equal(live.search, null);
  assert.equal(live.eval, null);

  // After a bot move the live view flips to the opponent.
  b.tracker.observe(playUci(START_FEN, 'e2e4').after);
  b._lastMove = { from: 'e2', to: 'e4', san: 'e4', uci: 'e2e4', color: 'w' };
  b.clocks.w = { ms: 598000, at: now, ticking: false };
  b.clocks.b = { ms: 600000, at: now, ticking: true };
  b.offset = 0;
  const live2 = b.buildLive();
  assert.equal(live2.turn, 'b');
  assert.equal(live2.waitingFor, 'them');
  assert.equal(live2.lastMove.san, 'e4');
  assert.equal(live2.moveCount, 1);
  assert.equal(live2.moves[0].white.san, 'e4');
  assert.equal(live2.moves[0].black, null);
  assert.equal(live2.clocks.w.ticking, false);
  assert.equal(live2.clocks.b.ticking, true);

  // Eval formatting
  b.lastEval = { type: 'cp', value: 125, cp: 125 };
  assert.deepEqual(b.buildLive().eval, { type: 'cp', value: 125, text: '+1.25', cp: 125 });
  b.lastEval = { type: 'mate', value: -3, cp: -10030 };
  assert.deepEqual(b.buildLive().eval, { type: 'mate', value: -3, text: '-M3', cp: -10030 });
  b.lastEval = { type: 'cp', value: -40, cp: -40 };
  assert.equal(b.buildLive().eval.text, '-0.40');
  b.lastEval = { type: 'cp', value: 0, cp: 0 };
  assert.equal(b.buildLive().eval.text, '0.00');
});

test('snapshot trims history and omits heavy fields', () => {
  const b = makeBot();
  b.status = 'idle';
  b.history = historyGames();
  b.historyMeta = { startLevel: 800, createdAt: null };
  b.logs = [{ id: 1, t: Date.now(), level: 'info', msg: 'hello' }];
  const s = b.snapshot();
  assert.equal(s.ok, true);
  assert.equal(s.ready, undefined);
  assert.equal(s.history.length, 5);
  const row = s.history.find((h) => h.gameId === 'g4');
  assert.equal(row.result, 'win');
  assert.equal(row.delta, 16);
  assert.equal(row.moves, undefined);
  assert.equal(row.finalFen, undefined);
  assert.equal(row.settlement, undefined);
  assert.equal(s.modes.length, 9);
  assert.deepEqual(Object.keys(s.queue).sort(), ['active', 'coll', 'gameId', 'list', 'modeId', 'reqId', 'since', 'source'].sort());
  assert.equal(s.logs.length, 1);
  // Auto engine tuning is on by default; the snapshot shows the effective plan for the
  // account's selected mode (600+0 = rapid, 1100 ms target) rather than the manual fallback.
  assert.equal(s.engine.auto, true);
  assert.equal(s.engine.modeId, '600+0');
  assert.equal(s.engine.movetimeMs, 1100);
  assert.equal(s.settings.engineAuto, true);
  assert.equal(s.settings.engine.movetimeMs, 1100);
  // Switching accounts is a manager/store concern; the bot's own snapshot has no accounts list.
  assert.equal(s.accounts, undefined);
  assert.equal(s.account.uid, 'BOTUID');
  assert.equal(typeof s.account.isAnonymous, 'boolean');
});

test('mergeSettings: shared engine + per-account mode/autoQueue with legacy seeding', () => {
  const shared = { engine: { movetimeMs: 5, analysisMs: 99999, threads: 0, hash: 2 }, autoDelayMs: 500, mode: '180+2', autoQueue: true };
  // First run after the upgrade: no per-account prefs file yet -> seed from legacy settings.json
  const seeded = mergeSettings(shared, null, shared);
  assert.deepEqual(seeded.engine, { movetimeMs: 50, analysisMs: 5000, threads: 1, hash: 16 });
  assert.equal(seeded.autoDelayMs, 500);
  assert.equal(seeded.mode, '180+2');
  assert.equal(seeded.autoQueue, true);
  // An account's own prefs win over the legacy values while sharing the engine settings
  const own = mergeSettings(shared, { mode: '60+0', autoQueue: false }, shared);
  assert.equal(own.mode, '60+0');
  assert.equal(own.autoQueue, false);
  assert.equal(own.engine.threads, 1);
  // Another account keeps its own mode/auto-queue and never overrides a bad mode with legacy junk
  const other = mergeSettings(shared, { mode: 'bogus', autoQueue: true }, null);
  assert.equal(other.mode, '600+0');
  assert.equal(other.autoQueue, true);
  assert.deepEqual(other.engine, seeded.engine);
  // defaults
  const def = mergeSettings({}, null, null);
  assert.equal(def.mode, '600+0');
  assert.equal(def.autoQueue, false);
  assert.equal(def.engine.movetimeMs, 900);
});

test('updateSettings reports engine changes; applyEngineSettings syncs another bot without touching its mode', () => {
  const a = makeBot();
  const b = new Bot();
  b.uid = 'OTHERUID';
  b._saveSettings = () => {};
  a.updateSettings({ mode: '60+0', autoQueue: true });
  const r = a.updateSettings({ engine: { movetimeMs: 500, analysisMs: 100, threads: 4, hash: 128 } });
  assert.equal(r.ok, true);
  assert.equal(r.engineChanged, true);
  assert.equal(a.updateSettings({ mode: '180+0' }).engineChanged, false);
  b.updateSettings({ mode: '300+0' });
  b.applyEngineSettings(a.settings.engine);
  assert.deepEqual(b.settings.engine, { movetimeMs: 500, analysisMs: 100, threads: 4, hash: 128 });
  assert.equal(b.settings.mode, '300+0');
  assert.equal(b.settings.autoQueue, false);
  // clamp applies to propagated values too
  b.applyEngineSettings({ threads: 999, hash: 1 });
  assert.equal(b.settings.engine.threads, 64);
  assert.equal(b.settings.engine.hash, 16);
  assert.equal(b.settings.engine.movetimeMs, 500);
});

test('Bot.summary returns the lightweight runtime view of one account', () => {
  const b = makeBot();
  b.status = 'idle';
  b.settings.mode = '60+0';
  b.settings.autoQueue = true;
  b.history = historyGames();
  b.profile = { ...b.profile, level: 832, username: 'bot' };
  const s = b.summary();
  assert.equal(s.uid, 'BOTUID');
  assert.equal(s.username, 'bot');
  assert.equal(s.level, 832);
  assert.equal(s.status, 'idle');
  assert.equal(s.busy, false);
  assert.equal(s.mode, '60+0');
  assert.equal(s.modeLabel, '1+0');
  assert.equal(s.autoQueue, true);
  assert.equal(s.games, 5);
  assert.equal(s.connected, false); // makeBot has no tokens/session and no db client
  assert.equal(s.live, null);
  // a live game surfaces the opponent for the Accounts panel
  b.game = { id: 'g9', color: 'w', gameTime: 60, moveTime: 0, mode: MODE_BY_ID['60+0'], white: { name: 'bot', level: 832 }, black: { name: 'rival', level: 800 } };
  b.gameFinished = false;
  const s2 = b.summary();
  assert.equal(s2.live.id, 'g9');
  assert.equal(s2.live.opponent, 'rival');
  assert.equal(s2.live.opponentLevel, 800);
  assert.equal(s2.live.color, 'w');
  assert.equal(s2.live.modeLabel, '1+0');
  assert.equal(s2.live.active, true);
  b.status = 'playing';
  b.busy = true;
  const s3 = b.summary();
  assert.equal(s3.busy, true);
  assert.equal(s3.status, 'playing');
});

test('snapshot keeps the finished board visible when no new game is running', () => {
  const b = makeBot();
  b.status = 'idle';
  b.session = null;
  b.game = null;
  b.live = { active: false, id: 'old', result: { result: 'win' } };
  assert.equal(b.buildLive().id, 'old');
  assert.equal(b.buildLive().active, false);
  b.live = { active: true, id: 'stale-active' };
  assert.equal(b.buildLive(), null);
});

test('finishing a game freezes both clocks and the elapsed timer', async () => {
  const b = makeBot();
  const started = Date.now() - 5000;
  b.offset = 0;
  b.game = {
    id: 'g-fin', color: 'w', gameTime: 60, moveTime: 0, mode: MODE_BY_ID['60+0'], startedAt: started, createdTs: started,
    white: { uid: 'BOTUID', name: 'bot', level: 800, isBot: true },
    black: { uid: 'OPP', name: 'rival', level: 800, isBot: false },
    oppUid: 'OPP',
  };
  b.tracker = new GameTracker();
  b.tracker.observe(playUci(START_FEN, 'e2e4').after);
  b._lastMove = { from: 'e2', to: 'e4', san: 'e4', uci: 'e2e4', color: 'w' };
  b.clocks = { w: { ms: 59000, at: started, ticking: false }, b: { ms: 60000, at: started, ticking: true } };
  b.turnStart = { w: started, b: started };
  b.gameFinished = false;
  const active = b.buildLive();
  assert.equal(active.active, true);
  assert.equal(active.clocks.b.ticking, true);
  assert.equal(active.waitingFor, 'them');

  // Game ends 2.5s later (e.g. the opponent's flag falls): every clock stops at that instant.
  const endedAt = started + 7500;
  b.gameFinished = true;
  b._endedAtServer = endedAt;
  b._freezeClocks(endedAt);
  assert.deepEqual(b.clocks.w, { ms: 59000, at: started, ticking: false });
  assert.deepEqual(b.clocks.b, { ms: 52500, at: endedAt, ticking: false });

  const frozen = b.buildLive();
  assert.equal(frozen.active, false);
  assert.equal(frozen.waitingFor, null);
  assert.equal(frozen.engineThinking, false);
  assert.equal(frozen.analysing, false);
  assert.equal(frozen.clocks.w.ticking, false);
  assert.equal(frozen.clocks.b.ticking, false);
  assert.equal(frozen.clocks.w.ms, 59000);
  assert.equal(frozen.clocks.b.ms, 52500);
  assert.equal(frozen.clocks.serverNow, endedAt);
  assert.equal(frozen.elapsedMs, 7500);

  // Time passes: nothing may tick or grow after the game is over.
  await new Promise((r) => setTimeout(r, 60));
  const later = b.buildLive();
  assert.equal(later, frozen);
  assert.equal(later.clocks.w.ms, 59000);
  assert.equal(later.clocks.b.ms, 52500);
  assert.equal(later.elapsedMs, 7500);
  assert.equal(b.clockRemaining('b'), 52500);

  // A clock that ran out is clamped to zero, never shown as negative.
  b.clocks = { w: { ms: 500, at: endedAt, ticking: true }, b: { ms: 1000, at: null, ticking: false } };
  b._freezeClocks(endedAt + 2000);
  assert.deepEqual(b.clocks.w, { ms: 0, at: endedAt + 2000, ticking: false });
  assert.deepEqual(b.clocks.b, { ms: 1000, at: null, ticking: false });
});

test('an active game still ticks its clocks (freeze only applies after the end)', () => {
  const b = makeBot();
  const now = Date.now();
  b.offset = 0;
  b.game = {
    id: 'g-live', color: 'b', gameTime: 180, moveTime: 2, mode: MODE_BY_ID['180+2'], startedAt: now, createdTs: now,
    white: { uid: 'OPP', name: 'rival', level: 800, isBot: false },
    black: { uid: 'BOTUID', name: 'bot', level: 800, isBot: true },
    oppUid: 'OPP',
  };
  b.tracker = new GameTracker();
  b.clocks = { w: { ms: 180000, at: now, ticking: true }, b: { ms: 180000, at: null, ticking: false } };
  b.turnStart = { w: now, b: null };
  b.gameFinished = false;
  const live = b.buildLive();
  assert.equal(live.active, true);
  assert.equal(live.clocks.w.ticking, true);
  assert.equal(live.clocks.b.ticking, false);
  assert.equal(live.waitingFor, 'them');
  assert.ok(live.clocks.w.ms <= 180000);
});

test('setAvatar uploads the picture, links it, and can remove it again', async () => {
  const b = makeBot();
  b.uid = 'GUESTUID';
  const calls = [], meta = [];
  const url = 'https://firebasestorage.googleapis.com/v0/b/checkmate-17950.appspot.com/o/avatars%2FGUESTUID?alt=media&token=t';
  b._saveAvatarMeta = (uid, u) => meta.push([uid, u]);
  b.db = {
    uploadAvatar: async (bytes, type) => { calls.push(['upload', type]); return url; },
    patchUserAvatar: async (u) => { calls.push(['patch', u]); return { ok: true }; },
  };
  b.profile = { ...b.profile, level: 3000, avatarUrl: null };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  assert.deepEqual(await b.setAvatar(jpeg), { ok: true, avatarUrl: url });
  assert.deepEqual(calls, [['upload', 'image/jpeg'], ['patch', url]]);
  assert.equal(b.snapshot().account.avatarUrl, url);
  assert.equal(b.summary().avatarUrl, url);

  assert.equal((await b.setAvatar(null)).ok, true);
  assert.deepEqual(calls[2], ['patch', null]);
  assert.equal(b.profile.avatarUrl, null);
  assert.deepEqual(meta, [['GUESTUID', url], ['GUESTUID', null]]);
});

test('setAvatar sends nothing for a bad file and keeps the old picture when it fails', async () => {
  const b = makeBot();
  b.uid = 'GUESTUID';
  const calls = [];
  b._saveAvatarMeta = () => calls.push('meta');
  b.db = { uploadAvatar: async () => { calls.push('upload'); throw new Error('offline'); }, patchUserAvatar: async () => { calls.push('patch'); return { ok: true }; } };
  b.profile = { ...b.profile, avatarUrl: 'https://x/old' };
  assert.equal((await b.setAvatar(Buffer.from('<svg/>'))).ok, false);
  assert.equal((await b.setAvatar(Buffer.alloc(1024 * 1024 + 1, 0xff))).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await b.setAvatar(Buffer.from([0xff, 0xd8, 0xff]))).ok, false);
  assert.deepEqual(calls, ['upload']);
  assert.equal(b.profile.avatarUrl, 'https://x/old');
});

test('setUsername follows the app: valid, free names only, and never for guests', async () => {
  const b = makeBot();
  b.uid = 'ME';
  const calls = [], meta = [];
  let owners = [];
  b._saveNameMeta = (uid, n) => meta.push([uid, n]);
  b.db = {
    fx: async (m, p, q) => { calls.push(q.structuredQuery.where.fieldFilter.value.stringValue); return { ok: true, status: 200, body: owners.length ? owners.map((o) => ({ document: { name: `projects/x/databases/d/documents/users/${o}` } })) : [{ readTime: 't' }] }; },
    patchDoc: async (coll, id, fields, paths) => { calls.push([coll, id, fields, paths]); return { ok: true }; },
  };
  b.user = { username: 'old_name', isAnonymous: false };
  b.profile = { ...b.profile, username: 'old_name' };
  for (const bad of ['', 'ab', 'a'.repeat(21), 'has space', 'żółw', '#AU#x']) assert.equal((await b.setUsername(bad)).ok, false);
  assert.equal((await b.setUsername('old_name')).ok, true);
  assert.deepEqual(calls, []);

  owners = ['OTHER'];
  assert.equal((await b.setUsername('taken')).error, 'This name is taken');
  assert.deepEqual(calls, ['taken']);
  assert.equal(b.profile.username, 'old_name');

  owners = [];
  assert.deepEqual(await b.setUsername(' New-Name_1 '), { ok: true, username: 'New-Name_1' });
  assert.deepEqual(calls.at(-1), ['users', 'ME', { username: 'New-Name_1' }, ['username']]);
  assert.equal(b.snapshot().account.username, 'New-Name_1');
  assert.deepEqual(meta, [['ME', 'New-Name_1']]);

  // Nothing is written when the check itself fails.
  const before = calls.length;
  b.db.fx = async () => ({ ok: false, status: 403, body: null });
  assert.equal((await b.setUsername('another')).ok, false);
  b.user = { ...b.user, isAnonymous: true };
  assert.equal((await b.setUsername('guest_name')).ok, false);
  assert.equal(calls.length, before);
});

// Minimal Firestore double for queue tests: scripts the getDoc results in order.
function makeQueueBot(level, getDocResults, { autoQueue = false } = {}) {
  const b = makeBot();
  b.profile = { ...b.profile, level };
  b.engine = { name: 'stub' };
  b.engineInfo.ready = true;
  b.settings.autoQueue = autoQueue;
  const created = [], deleted = [], getDocCalls = [], played = [];
  let n = 0;
  b.db = {
    getUser: async () => ({ _id: 'BOTUID', username: 'bot', level }),
    loadBalancer: async () => null,
    createDoc: async (coll, fields) => { const id = 'req' + (++n); created.push({ coll, fields, id }); return { ok: true, id }; },
    getDoc: async (coll, id) => { getDocCalls.push(id); const next = getDocResults.shift(); return next || { ok: true, doc: {} }; },
    deleteDoc: async (coll, id) => { deleted.push({ coll, id }); return { ok: true }; },
  };
  b._playGame = async (gameId, ctx) => { played.push({ gameId, ctx, queueInfo: { ...b.queueInfo } }); return { outcome: 'win' }; };
  return { b, created, deleted, getDocCalls, played };
}

test('enqueue caps the matchmaking level for a 3000 account and re-queues after an expired request', async () => {
  const { b, created, deleted, played } = makeQueueBot(3000, [
    { status: 404, ok: false }, { status: 404, ok: false }, { status: 404, ok: false }, // req1 expired
    { ok: true, doc: { gameId: 'g1' } }, // req2 matched
  ]);
  const res = await b.enqueue('60+0');
  assert.equal(res.ok, true);
  assert.equal(res.gameId, 'g1');
  assert.equal(created.length, 2, 'a fresh request replaces the expired one');
  assert.equal(created[0].id, 'req1');
  assert.equal(created[1].id, 'req2');
  for (const c of created) {
    assert.equal(c.coll, created[0].coll, 'same pool chosen for both attempts');
    assert.ok(c.fields.player, 'request keeps the player reference');
    assert.equal(c.fields.level, 2500, 'request advertises the capped search level');
    assert.deepEqual(c.fields.gameType, { gameTime: 60, moveTime: 0 });
    assert.ok(c.fields.timestamp);
  }
  // The account itself stays at its real rating.
  assert.equal(b.user.level, 3000);
  assert.equal(b.profile.level, 3000);
  assert.equal(played.length, 1);
  assert.equal(played[0].gameId, 'g1');
  assert.equal(played[0].ctx.mode.id, '60+0');
  // Queue info shown while matched keeps the real level and the capped search level side by side.
  assert.equal(played[0].queueInfo.level, 3000);
  assert.equal(played[0].queueInfo.searchLevel, 2500);
  assert.equal(played[0].queueInfo.gameId, 'g1');
  // Both request docs are cleaned up (the expired one and the matched one).
  assert.deepEqual(deleted.map((d) => d.id), ['req1', 'req2']);
  // Logs explain the cap and the re-queue.
  const msgs = b.logs.map((l) => l.msg);
  assert.ok(msgs.some((m) => m.includes('Queued') && m.includes('search level 2500') && m.includes('account level 3000')));
  assert.ok(msgs.some((m) => m.includes('expired without a match') && m.includes('searching again')));
  assert.ok(msgs.some((m) => m.startsWith('Matched! Game g1')));
  assert.equal(b.busy, false);
  assert.equal(b.status, 'idle');
  assert.equal(b.queueInfo.active, false);
  assert.equal(b.queueInfo.gameId, 'g1');
});

test('enqueue keeps the real level for accounts at or below the cap', async () => {
  const { b, created, played } = makeQueueBot(2450, [{ ok: true, doc: { gameId: 'g2' } }]);
  const res = await b.enqueue('180+0');
  assert.equal(res.gameId, 'g2');
  assert.equal(created.length, 1);
  assert.equal(created[0].fields.level, 2450);
  assert.equal(played[0].queueInfo.level, 2450);
  assert.equal(played[0].queueInfo.searchLevel, 2450);
  assert.ok(!b.logs.some((l) => l.msg.includes('search level')));
  assert.equal(played.length, 1);
  assert.equal(b.status, 'idle');
});

test('cancel during the queue stops re-queueing after the current request', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const b = makeBot();
  b.profile = { ...b.profile, level: 3000 };
  b.engine = { name: 'stub' };
  b.engineInfo.ready = true;
  b.settings.autoQueue = true;
  const created = [], deleted = [], played = [];
  let n = 0;
  b.db = {
    getUser: async () => ({ _id: 'BOTUID', username: 'bot', level: 3000 }),
    loadBalancer: async () => null,
    createDoc: async (coll, fields) => { const id = 'req' + (++n); created.push({ coll, fields, id }); return { ok: true, id }; },
    getDoc: async () => { await gate; return { ok: true, doc: {} }; },
    deleteDoc: async (coll, id) => { deleted.push(id); return { ok: true }; },
  };
  b._playGame = async (gameId) => { played.push(gameId); return {}; };

  const p = b.enqueue('120+1');
  // Let the first request be created, then cancel while it is waiting in the pool.
  for (let i = 0; i < 50 && created.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(created.length, 1);
  assert.equal(created[0].fields.level, 2500);
  const c = await b.cancel();
  assert.deepEqual(c, { ok: true, cancelling: true });
  release();

  const res = await p;
  assert.deepEqual(res, { ok: true, cancelled: true, gameId: null });
  assert.equal(created.length, 1, 'no new request after cancel');
  assert.deepEqual(deleted, ['req1']);
  assert.equal(played.length, 0);
  assert.equal(b.busy, false);
  assert.equal(b.status, 'idle');
  assert.equal(b.queueInfo.active, false);
  assert.equal(b.settings.autoQueue, false);
  assert.ok(b.logs.some((l) => l.msg === 'Queue cancelled'));
  assert.ok(!b.logs.some((l) => l.msg.includes('searching again')));
});
