import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  MODES, MODE_BY_ID, modeFromGameType, isTerminalStatus, abandonSeconds, abandonRealMs, abandonStage1Ms,
  selectQueuePool, TERMINAL_STATUSES, PATHS, historyPath, sessionPath, accountTokenPath, prefsPath,
  FIREBASE, STARTING_LEVELS, DEFAULT_STARTING_LEVEL, MIN_LEVEL, MAX_LEVEL, normalizeStartingLevel,
  QUEUE_LEVEL_CAP, queueRequestLevel,
} from '../src/config.js';

test('per-account data paths stay under data/ and sanitise the uid', () => {
  assert.equal(historyPath('abc_123-XYZ'), path.join(PATHS.historyDir, 'abc_123-XYZ.json'));
  assert.equal(sessionPath('abc_123-XYZ'), path.join(PATHS.data, 'sessions', 'abc_123-XYZ.json'));
  assert.equal(accountTokenPath('abc_123-XYZ'), path.join(PATHS.accountsDir, 'abc_123-XYZ.json'));
  // path traversal / special characters in a uid can never leave the data folder
  const evil = historyPath('..\\..\\evil/../x y');
  assert.ok(evil.startsWith(PATHS.historyDir + path.sep));
  assert.match(path.basename(evil), /^[A-Za-z0-9_-]+\.json$/);
  assert.equal(accountTokenPath('a/b'), path.join(PATHS.accountsDir, 'a_b.json'));
  // different accounts never share a history or prefs file
  assert.notEqual(historyPath('u1'), historyPath('u2'));
  assert.equal(prefsPath('abc_123-XYZ'), path.join(PATHS.settingsDir, 'abc_123-XYZ.json'));
  assert.notEqual(prefsPath('u1'), prefsPath('u2'));
  assert.ok(prefsPath('..\\evil/../x y').startsWith(PATHS.settingsDir + path.sep));
});

test('starting Elo options: default 2000, selectable list and 100..3000 validator', () => {
  assert.deepEqual([...STARTING_LEVELS], [400, 800, 1200, 1600, 2000, 3000]);
  assert.equal(DEFAULT_STARTING_LEVEL, 2000);
  assert.equal(MIN_LEVEL, 100);
  assert.equal(MAX_LEVEL, 3000);
  assert.equal(normalizeStartingLevel(undefined), 2000);
  assert.equal(normalizeStartingLevel(null), 2000);
  assert.equal(normalizeStartingLevel(''), 2000);
  assert.equal(normalizeStartingLevel('not-a-number'), 2000);
  assert.equal(normalizeStartingLevel(2000), 2000);
  assert.equal(normalizeStartingLevel('1200'), 1200);
  assert.equal(normalizeStartingLevel(400), 400);
  assert.equal(normalizeStartingLevel(9999), 3000);
  assert.equal(normalizeStartingLevel(50), 100);
  assert.equal(normalizeStartingLevel(1500.6), 1501);
  assert.equal(FIREBASE.storageBase, 'https://firebasestorage.googleapis.com/v0/b/checkmate-17950.appspot.com/o');
  assert.equal(FIREBASE.storageBucket, 'checkmate-17950.appspot.com');
});

test('mode table', () => {
  assert.equal(MODES.length, 9);
  assert.equal(new Set(MODES.map((m) => m.id)).size, 9);
  assert.equal(MODE_BY_ID['600+0'].base, 'game_requests');
  assert.equal(MODE_BY_ID['180+2'].base, 'game_requests_other_180p2');
  assert.equal(MODE_BY_ID['60+0'].label, '1+0');
  assert.equal(MODE_BY_ID['120+1'].lb, '120p1');
});

test('modeFromGameType', () => {
  assert.equal(modeFromGameType({ gameTime: 600, moveTime: 0 })?.id, '600+0');
  assert.equal(modeFromGameType({ gameTime: 180, moveTime: 2 })?.id, '180+2');
  assert.equal(modeFromGameType({ gameTime: 300 })?.id, '300+0');
  assert.equal(modeFromGameType({ gameTime: 999, moveTime: 0 }), null);
  assert.equal(modeFromGameType(null), null);
});

test('terminal statuses', () => {
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ['DRAW', 'DRAW_TIMEOUT', 'FINISHED_B', 'FINISHED_W', 'GIVE_UP_B', 'GIVE_UP_W']);
  for (const s of TERMINAL_STATUSES) assert.equal(isTerminalStatus(s), true);
  for (const s of ['CREATED', 'STARTED', 'JOINED_W', 'JOINED_B', 'DRAW_REQ_W', 'DRAW_REQ_B', undefined, null]) {
    assert.equal(isTerminalStatus(s), false);
  }
});

test('abandon thresholds mirror the app', () => {
  assert.equal(abandonSeconds(60), 10);
  assert.equal(abandonSeconds(120), 15);
  assert.equal(abandonSeconds(180), 15);
  assert.equal(abandonSeconds(300), 15);
  assert.equal(abandonSeconds(600), 30);
  assert.equal(abandonSeconds(1200), 30);
  assert.equal(abandonSeconds(1800), 30);
  assert.equal(abandonStage1Ms(60), 10000);
  assert.equal(abandonStage1Ms(180), 15000);
  assert.equal(abandonStage1Ms(600), 30000);

  assert.equal(abandonRealMs(60), 30000);
  assert.equal(abandonRealMs(120), 40000);
  assert.equal(abandonRealMs(180), 50000);
  assert.equal(abandonRealMs(300), 90000);
  assert.equal(abandonRealMs(600), 120000);
  assert.equal(abandonRealMs(1200), 180000);
  assert.equal(abandonRealMs(1800), 240000);
  assert.equal(abandonRealMs(999), 120000);
});

test('selectQueuePool fallback pools', () => {
  const t0 = new Date('2026-12-30T12:00:00Z').getTime(); // divisible by 5? verify below
  const base = t0 - (t0 % 5);
  for (let j = 0; j < 5; j++) {
    const sel = selectQueuePool(null, MODE_BY_ID['600+0'], base + j);
    assert.equal(sel.source, 'fallback');
    assert.equal(sel.pool, j === 0 ? 'game_requests' : `game_requests_${j}`);
    assert.deepEqual(sel.list, [sel.pool]);
  }
  assert.equal(selectQueuePool(null, MODE_BY_ID['300+0'], base).pool, 'game_requests_other_300');
  assert.equal(selectQueuePool(null, MODE_BY_ID['180+0'], base).pool, 'game_requests_other');
  assert.equal(selectQueuePool(null, MODE_BY_ID['180+2'], base).pool, 'game_requests_other');
  assert.equal(selectQueuePool(null, MODE_BY_ID['1200+0'], base).pool, 'game_requests_other_1200');
  assert.equal(selectQueuePool(null, MODE_BY_ID['1800+0'], base).pool, 'game_requests_other_1800');
});

test('selectQueuePool load balancer path and validity gates', () => {
  const now = new Date('2026-12-30T12:00:00Z').getTime();
  const valid = {
    _enabled: true, games_active_last_10_mins: 250, games_active_last_10_mins_ts: new Date(now - 60000).toISOString(),
    mode_180p2_colls: 3, mode_180p2_gpc: 100,
    mode_600_colls: 0, mode_600_gpc: 10,
  };
  const mode = MODE_BY_ID['180+2'];

  // i = floor(250/100)+1 = 3 -> three collectors
  for (let k = 0; k < 20; k++) {
    const sel = selectQueuePool(valid, mode, now);
    assert.equal(sel.source, 'load_balancer');
    assert.deepEqual(sel.list, ['game_requests_other_180p2', 'game_requests_other_180p2_1', 'game_requests_other_180p2_2']);
    assert.ok(sel.list.includes(sel.pool));
  }

  // larger gpc -> fewer collectors (i = floor(250/200)+1 = 2 -> two collectors)
  const quieter = { ...valid, mode_180p2_gpc: 200 };
  for (let k = 0; k < 10; k++) {
    const sel = selectQueuePool(quieter, mode, now);
    assert.equal(sel.source, 'load_balancer');
    assert.deepEqual(sel.list, ['game_requests_other_180p2', 'game_requests_other_180p2_1']);
    assert.ok(sel.list.includes(sel.pool));
  }
  // iMin caps the list at numK collectors (i would be 3, only 1 configured)
  const capped = { ...valid, mode_180p2_colls: 1 };
  const selCap = selectQueuePool(capped, mode, now);
  assert.equal(selCap.source, 'load_balancer');
  assert.deepEqual(selCap.list, ['game_requests_other_180p2']);

  // numK = 0 -> generic collector list
  const zero = { ...valid, mode_600_colls: 0 };
  const sel0 = selectQueuePool(zero, MODE_BY_ID['600+0'], now);
  assert.equal(sel0.source, 'load_balancer');
  assert.deepEqual(sel0.list, ['game_requests_other']);
  assert.equal(sel0.pool, 'game_requests_other');

  // invalid: disabled, few games, stale timestamp, missing timestamp -> fallback
  for (const lb of [
    { ...valid, _enabled: false },
    { ...valid, games_active_last_10_mins: 100 },
    { ...valid, games_active_last_10_mins_ts: new Date(now - 1200001).toISOString() },
    { ...valid, games_active_last_10_mins_ts: null },
    null,
  ]) {
    assert.equal(selectQueuePool(lb, MODE_BY_ID['300+0'], now).source, 'fallback');
  }
});

test('queueRequestLevel caps matchmaking level only for high-rated accounts', () => {
  assert.equal(QUEUE_LEVEL_CAP, 2500);
  // Ordinary accounts search with their real rating (rounded to a whole number).
  assert.equal(queueRequestLevel(800), 800);
  assert.equal(queueRequestLevel(2400), 2400);
  assert.equal(queueRequestLevel(2500), 2500);
  assert.equal(queueRequestLevel(2499.6), 2500);
  // Above the cap the lobby is empty within the matchmaker's +-500 range, so search lower.
  assert.equal(queueRequestLevel(2501), 2500);
  assert.equal(queueRequestLevel(2600), 2500);
  assert.equal(queueRequestLevel(3000), 2500);
  // Clamped to the backend-accepted range; garbage falls back to the classic default.
  assert.equal(queueRequestLevel(50), MIN_LEVEL);
  assert.equal(queueRequestLevel(-5), MIN_LEVEL);
  assert.equal(queueRequestLevel(120000), 2500);
  assert.equal(queueRequestLevel(null), 800);
  assert.equal(queueRequestLevel(undefined), 800);
  assert.equal(queueRequestLevel('nope'), 800);
  assert.equal(queueRequestLevel(NaN), 800);
  assert.equal(queueRequestLevel(Infinity), 800);
});
