import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bot } from '../src/bot.js';
import { BotManager } from '../src/manager.js';
import {
  EngineTuner, BUCKET_CONFIG, HASH_BUDGET_MB, defaultTunerState, normalizeTunerState,
  modeBucket, modePreset, concurrencyThinkFactor, concurrencyPreviewFactor,
  cpuBudget, allocateThreads, allocateHash, effectiveEngineConfig, computeMoveBudget,
  timeTroubleThresholdMs, comfortThresholdMs,
} from '../src/engineTuner.js';

const CORES = 12;

test('modeBucket groups every Checkmate time control into bullet, blitz and rapid', () => {
  assert.equal(modeBucket(60, 0), 'bullet');
  assert.equal(modeBucket(120, 1), 'bullet');
  assert.equal(modeBucket(121, 0), 'blitz');
  assert.equal(modeBucket(180, 2), 'blitz');
  assert.equal(modeBucket(300, 0), 'blitz');
  assert.equal(modeBucket(301, 0), 'rapid');
  assert.equal(modeBucket(600, 0), 'rapid');
  assert.equal(modeBucket(1800, 0), 'rapid');
  // missing/zero time falls back to the 10+0 bucket
  assert.equal(modeBucket(null, 0), 'rapid');
});

test('modePreset gives the first-choice think and preview plan for every mode', () => {
  const expected = {
    '60+0': ['bullet', 100, 0],
    '60+1': ['bullet', 120, 0],
    '120+1': ['bullet', 150, 0],
    '180+0': ['blitz', 380, 100],
    '180+2': ['blitz', 420, 120],
    '300+0': ['blitz', 500, 150],
    '600+0': ['rapid', 1100, 250],
    '1200+0': ['rapid', 1500, 300],
    '1800+0': ['rapid', 1800, 400],
  };
  for (const [id, [bucket, thinkMs, analysisMs]] of Object.entries(expected)) {
    const [gt, mt] = id.split('+').map(Number);
    const p = modePreset(id, gt, mt);
    assert.equal(p.bucket, bucket, id);
    assert.equal(p.thinkMs, thinkMs, id);
    assert.equal(p.analysisMs, analysisMs, id);
    assert.equal(p.gameTime, gt);
    assert.equal(p.moveTime, mt);
  }
  // Unknown mode inside a bucket still gets a sensible bounded plan.
  const customBullet = modePreset('90+0', 90, 0);
  assert.equal(customBullet.bucket, 'bullet');
  assert.equal(customBullet.analysisMs, 0);
  assert.ok(customBullet.thinkMs >= 100 && customBullet.thinkMs <= 160);
  const customRapid = modePreset('900+10', 900, 10);
  assert.equal(customRapid.bucket, 'rapid');
  assert.ok(customRapid.thinkMs > 1100 && customRapid.analysisMs > 250);
});

test('effective config for a solo account uses presets, 4 threads and the bucket hash', () => {
  const cases = [
    ['60+0', 60, 0, 100, 0, 64],
    ['60+1', 60, 1, 120, 0, 64],
    ['120+1', 120, 1, 150, 0, 64],
    ['180+0', 180, 0, 380, 100, 128],
    ['180+2', 180, 2, 420, 120, 128],
    ['300+0', 300, 0, 500, 150, 128],
    ['600+0', 600, 0, 1100, 250, 256],
    ['1200+0', 1200, 0, 1500, 300, 256],
    ['1800+0', 1800, 0, 1800, 400, 256],
  ];
  for (const [id, gt, mt, think, preview, hash] of cases) {
    const c = effectiveEngineConfig({ modeId: id, gameTime: gt, moveTime: mt, activeEngines: 1, cores: CORES });
    assert.equal(c.auto, true, id);
    assert.equal(c.bucket, modeBucket(gt, mt), id);
    assert.equal(c.movetimeMs, think, id);
    assert.equal(c.analysisMs, preview, id);
    assert.equal(c.threads, 4, id);
    assert.equal(c.hash, hash, id);
    assert.equal(c.adaptiveFactor, 1, id);
    assert.equal(c.concurrencyFactor, 1, id);
  }
});

test('threads are shared across active engines from the CPU budget', () => {
  assert.equal(cpuBudget(12), 9);
  assert.equal(cpuBudget(8), 5);
  assert.equal(cpuBudget(4), 2);
  assert.equal(cpuBudget(2), 2);
  assert.equal(cpuBudget(64), 10);
  const twelve = [1, 2, 3, 4, 5, 6, 8, 12].map((n) => allocateThreads({ cores: 12, activeEngines: n }));
  assert.deepEqual(twelve, [4, 4, 3, 2, 1, 1, 1, 1]);
  const eight = [1, 2, 3, 4, 5].map((n) => allocateThreads({ cores: 8, activeEngines: n }));
  assert.deepEqual(eight, [4, 2, 1, 1, 1]);
  const four = [1, 2, 3].map((n) => allocateThreads({ cores: 4, activeEngines: n }));
  assert.deepEqual(four, [2, 1, 1]);
});

test('hash is the bucket base per engine, shared across a 1536 MB budget, rounded to 32 MB', () => {
  assert.equal(HASH_BUDGET_MB, 1536);
  assert.deepEqual([1, 2, 4, 6].map((n) => allocateHash({ bucket: 'rapid', activeEngines: n })), [256, 256, 256, 256]);
  assert.equal(allocateHash({ bucket: 'rapid', activeEngines: 7 }), 192);
  assert.equal(allocateHash({ bucket: 'rapid', activeEngines: 8 }), 192);
  assert.equal(allocateHash({ bucket: 'rapid', activeEngines: 12 }), 128);
  assert.equal(allocateHash({ bucket: 'blitz', activeEngines: 12 }), 128);
  assert.equal(allocateHash({ bucket: 'blitz', activeEngines: 13 }), 96);
  assert.equal(allocateHash({ bucket: 'bullet', activeEngines: 12 }), 64);
  assert.equal(allocateHash({ bucket: 'bullet', activeEngines: 25 }), 32); // floor
  assert.equal(allocateHash({ bucket: 'unknown', activeEngines: 1 }), 128);
});

test('concurrency: bullet never slows down, blitz/rapid scale think time and preview scales down', () => {
  assert.deepEqual([1, 2, 3, 4, 8].map((n) => concurrencyThinkFactor('bullet', n)), [1, 1, 1, 1, 1]);
  assert.deepEqual([1, 2, 3, 4, 8].map((n) => concurrencyThinkFactor('blitz', n)), [1, 1.25, 1.5, 1.75, 1.75]);
  assert.deepEqual([1, 2, 3, 4, 8].map((n) => concurrencyThinkFactor('rapid', n)), [1, 1.25, 1.5, 1.75, 1.75]);
  assert.deepEqual([1, 2, 3, 4, 8].map((n) => concurrencyPreviewFactor(n)), [1, 0.75, 0.5, 0, 0]);

  // bullet at 4 engines: fast target and no preview, but fewer threads
  const bullet = effectiveEngineConfig({ modeId: '60+0', gameTime: 60, moveTime: 0, activeEngines: 4, cores: CORES });
  assert.equal(bullet.movetimeMs, 100);
  assert.equal(bullet.analysisMs, 0);
  assert.equal(bullet.threads, 2);
  assert.equal(bullet.hash, 64);

  // blitz at 2 engines: slightly longer think, 3/4 preview, still 4 threads
  const blitz2 = effectiveEngineConfig({ modeId: '180+0', gameTime: 180, moveTime: 0, activeEngines: 2, cores: CORES });
  assert.equal(blitz2.movetimeMs, Math.round(380 * 1.25));
  assert.equal(blitz2.analysisMs, 75);
  assert.equal(blitz2.threads, 4);
  assert.equal(blitz2.hash, 128);

  // blitz at 4 engines: longest scale, no preview, 2 threads each
  const blitz4 = effectiveEngineConfig({ modeId: '180+0', gameTime: 180, moveTime: 0, activeEngines: 4, cores: CORES });
  assert.equal(blitz4.movetimeMs, Math.round(380 * 1.75));
  assert.equal(blitz4.analysisMs, 0);
  assert.equal(blitz4.threads, 2);

  // rapid at 3 engines: 1.5x think, half preview, 3 threads, full hash
  const rapid3 = effectiveEngineConfig({ modeId: '600+0', gameTime: 600, moveTime: 0, activeEngines: 3, cores: CORES });
  assert.equal(rapid3.movetimeMs, Math.round(1100 * 1.5));
  assert.equal(rapid3.analysisMs, 125);
  assert.equal(rapid3.threads, 3);
  assert.equal(rapid3.hash, 256);
});

test('manual settings are used unchanged when auto is off', () => {
  const c = effectiveEngineConfig({
    modeId: '60+0', gameTime: 60, moveTime: 0, activeEngines: 4, cores: CORES, auto: false,
    manual: { movetimeMs: 750, analysisMs: 0, threads: 2, hash: 512 },
  });
  assert.equal(c.auto, false);
  assert.equal(c.bucket, 'bullet');
  assert.equal(c.movetimeMs, 750);
  assert.equal(c.analysisMs, 0);
  assert.equal(c.threads, 2);
  assert.equal(c.hash, 512);
  assert.equal(c.adaptiveFactor, 1);
  // clamps out-of-range manual values
  const clamped = effectiveEngineConfig({ modeId: '60+0', gameTime: 60, moveTime: 0, auto: false, manual: { movetimeMs: 5, analysisMs: 99999, threads: 0, hash: 2 } });
  assert.deepEqual([clamped.movetimeMs, clamped.analysisMs, clamped.threads, clamped.hash], [50, 5000, 1, 16]);
});

test('computeMoveBudget: target with plenty of clock, shrink near the end, never flag', () => {
  const bullet = effectiveEngineConfig({ modeId: '60+0', gameTime: 60, moveTime: 0, cores: CORES });
  assert.equal(computeMoveBudget(bullet, 60000), 100);
  assert.equal(computeMoveBudget(bullet, 1000), 100);
  assert.equal(computeMoveBudget(bullet, 500), 45);
  assert.equal(computeMoveBudget(bullet, 300), 30);
  assert.equal(computeMoveBudget(bullet, 100), 25);
  assert.equal(computeMoveBudget(bullet, 50), 10);
  assert.equal(computeMoveBudget(bullet, 0), 10);
  // +1s increment means the full target is always safe
  assert.equal(computeMoveBudget(bullet, 300, 1000), 100);
  assert.equal(computeMoveBudget({ ...bullet, movetimeMs: 120 }, 8000, 1000), 120);

  const blitz = effectiveEngineConfig({ modeId: '180+0', gameTime: 180, moveTime: 0, cores: CORES });
  assert.equal(computeMoveBudget(blitz, 180000), 380);
  assert.equal(computeMoveBudget(blitz, 5000), 380);
  assert.equal(computeMoveBudget(blitz, 2000), 168);
  assert.equal(computeMoveBudget(blitz, 1000), 100);
  assert.equal(computeMoveBudget(blitz, 300), 75);
  assert.equal(computeMoveBudget(blitz, 100), 25);

  const rapid = effectiveEngineConfig({ modeId: '600+0', gameTime: 600, moveTime: 0, cores: CORES });
  assert.equal(computeMoveBudget(rapid, 600000), 1100);
  assert.equal(computeMoveBudget(rapid, 10000), 704);
  assert.equal(computeMoveBudget(rapid, 3000), 250);
  assert.equal(computeMoveBudget(rapid, 500), 125);

  // never exceeds the plan or what is left on the clock
  for (const cfg of [bullet, blitz, rapid]) {
    for (const rem of [20, 50, 100, 300, 500, 1000, 2000, 5000, 10000, 60000]) {
      for (const inc of [0, 1000, 2000]) {
        const b = computeMoveBudget(cfg, rem, inc);
        assert.ok(b >= 10, `${cfg.bucket} rem ${rem} inc ${inc} -> ${b}`);
        assert.ok(b <= cfg.movetimeMs, `${cfg.bucket} rem ${rem} inc ${inc} -> ${b} > ${cfg.movetimeMs}`);
        if (rem >= 10) assert.ok(b <= rem, `${cfg.bucket} rem ${rem} inc ${inc} -> ${b}`);
      }
    }
  }
});

test('thresholds scale with the time control and stay inside the bucket floors', () => {
  assert.equal(timeTroubleThresholdMs('bullet', 60), 4000);
  assert.equal(timeTroubleThresholdMs('bullet', 120), 6000);
  assert.equal(timeTroubleThresholdMs('blitz', 180), 15000);
  assert.equal(timeTroubleThresholdMs('blitz', 300), 15000);
  assert.equal(timeTroubleThresholdMs('rapid', 600), 45000);
  assert.equal(timeTroubleThresholdMs('rapid', 1200), 60000);
  assert.equal(comfortThresholdMs('bullet', 60), 7000);
  assert.equal(comfortThresholdMs('bullet', 120), 9600);
  assert.equal(comfortThresholdMs('blitz', 180), 25000);
  assert.equal(comfortThresholdMs('blitz', 300), 30000);
  assert.equal(comfortThresholdMs('rapid', 600), 60000);
  assert.equal(comfortThresholdMs('rapid', 1200), 96000);
  assert.ok(comfortThresholdMs('rapid', 600) > timeTroubleThresholdMs('rapid', 600));
});

test('adaptive: a timeout loss tightens immediately to the floor; void/short games are ignored', () => {
  let now = 1000000;
  const tuner = new EngineTuner({ cores: CORES, now: () => now++ });
  assert.equal(tuner.factor('bullet'), 1);
  const skipVoid = tuner.recordGame({ modeId: '60+0', result: 'void', moves: 20, minClockMs: 1000 });
  assert.equal(skipVoid.skipped, true);
  const skipShort = tuner.recordGame({ modeId: '60+0', result: 'loss', reason: 'CHECKMATE', moves: 1, minClockMs: 1000 });
  assert.equal(skipShort.skipped, true);
  assert.equal(tuner.factor('bullet'), 1);

  let r = tuner.recordGame({ modeId: '60+0', gameTime: 60, moveTime: 0, result: 'loss', reason: 'TIMEOUT', moves: 20, minClockMs: 0 });
  assert.equal(r.changed, true);
  assert.equal(r.type, 'timeout');
  assert.equal(tuner.factor('bullet'), 0.85);
  assert.equal(r.cooldown, 2);
  assert.equal(tuner.effectiveConfig({ modeId: '60+0', gameTime: 60, moveTime: 0 }).movetimeMs, 85);

  r = tuner.recordGame({ modeId: '60+0', result: 'loss', reason: 'TIMEOUT', moves: 18, minClockMs: 0 });
  assert.equal(r.changed, true);
  assert.equal(tuner.factor('bullet'), 0.7225);
  r = tuner.recordGame({ modeId: '60+0', result: 'loss', reason: 'TIMEOUT', moves: 12, minClockMs: 0 });
  assert.equal(tuner.factor('bullet'), 0.65); // floor
  r = tuner.recordGame({ modeId: '60+0', result: 'loss', reason: 'TIMEOUT', moves: 9, minClockMs: 0 });
  assert.equal(r.changed, false);
  assert.equal(tuner.factor('bullet'), 0.65);
  assert.equal(tuner.bucketState('bullet').adjustments, 3);
  assert.equal(tuner.bucketState('bullet').games, 4);
});

test('adaptive: severe time trouble needs two games in a row, a comfortable game resets the streak', () => {
  const tuner = new EngineTuner({ cores: CORES });
  // bullet trouble < 4s; comfortable >= 7s
  let r = tuner.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 2500 });
  assert.equal(r.changed, false);
  assert.equal(tuner.bucketState('bullet').pressureStreak, 1);
  // a comfortable game in between resets the pressure streak
  r = tuner.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 20000 });
  assert.equal(r.changed, false);
  assert.equal(tuner.bucketState('bullet').pressureStreak, 0);
  r = tuner.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 2500 });
  assert.equal(r.changed, false);
  // second severe game in a row tightens, even though we won both
  r = tuner.recordGame({ modeId: '60+0', result: 'draw', moves: 40, minClockMs: 3000 });
  assert.equal(r.changed, true);
  assert.equal(r.type, 'time-trouble');
  assert.equal(tuner.factor('bullet'), 0.85);
  assert.equal(tuner.bucketState('bullet').pressureStreak, 0);
});

test('adaptive: comfortable losses loosen blitz/rapid, mildly in bullet, capped', () => {
  const tuner = new EngineTuner({ cores: CORES });
  // blitz 180+0 comfort is 25s
  let r = tuner.recordGame({ modeId: '180+0', result: 'loss', reason: 'CHECKMATE', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, false);
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', reason: 'CHECKMATE', moves: 30, minClockMs: 35000 });
  assert.equal(r.changed, true);
  assert.equal(r.type, 'loss-strength');
  assert.equal(r.factor, 1.12);
  assert.equal(tuner.factor('blitz'), 1.12);

  // a loss with time trouble does not count as comfortable and resets the loss streak
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', reason: 'CHECKMATE', moves: 30, minClockMs: 5000 });
  assert.equal(r.changed, false);
  assert.equal(tuner.bucketState('blitz').lossStreak, 0);

  // cap at 1.5 for blitz
  const capTuner = new EngineTuner({ cores: CORES });
  capTuner.state.buckets.blitz.factor = 1.45;
  capTuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  r = capTuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, true);
  assert.equal(capTuner.factor('blitz'), 1.5);
  assert.equal(tuner.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 20000 }).changed, false);

  // bullet cap is only 1.15 (speed first)
  const bulletTuner = new EngineTuner({ cores: CORES });
  bulletTuner.state.buckets.bullet.factor = 1.1;
  bulletTuner.recordGame({ modeId: '60+0', result: 'loss', moves: 30, minClockMs: 10000 });
  r = bulletTuner.recordGame({ modeId: '60+0', result: 'loss', moves: 30, minClockMs: 10000 });
  assert.equal(r.changed, true);
  assert.equal(bulletTuner.factor('bullet'), 1.15);
  // a comfortable win in between resets the loss streak
  const streakTuner = new EngineTuner({ cores: CORES });
  streakTuner.recordGame({ modeId: '600+0', result: 'loss', moves: 20, minClockMs: 200000 });
  streakTuner.recordGame({ modeId: '600+0', result: 'win', moves: 20, minClockMs: 200000 });
  r = streakTuner.recordGame({ modeId: '600+0', result: 'loss', moves: 20, minClockMs: 200000 });
  assert.equal(r.changed, false);
  assert.equal(streakTuner.factor('rapid'), 1);
});

test('adaptive: cooldown slows repeated adjustments; clean wins drift back toward 1', () => {
  const tuner = new EngineTuner({ cores: CORES });
  let r = tuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, false);
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, true); // 1.12, cooldown 3
  const afterChange = tuner.factor('blitz');
  // immediate extra losses keep the streak but wait for the cooldown
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, false);
  assert.equal(r.cooldown, 2);
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, false);
  assert.equal(r.cooldown, 1);
  // after the cooldown ends the next comfortable loss adjusts again
  r = tuner.recordGame({ modeId: '180+0', result: 'loss', moves: 30, minClockMs: 40000 });
  assert.equal(r.changed, true);
  assert.ok(tuner.factor('blitz') > afterChange);
  assert.equal(tuner.factor('blitz'), Math.round(1.12 * 1.12 * 10000) / 10000);

  // 5 comfortable wins lower a high factor by 0.06, then cooldown again
  const settle = new EngineTuner({ cores: CORES });
  settle.state.buckets.blitz.factor = 1.2544;
  for (let i = 0; i < 4; i++) {
    r = settle.recordGame({ modeId: '180+0', result: 'win', moves: 30, minClockMs: 60000 });
    assert.equal(r.changed, false);
  }
  r = settle.recordGame({ modeId: '180+0', result: 'win', moves: 30, minClockMs: 60000 });
  assert.equal(r.changed, true);
  assert.equal(r.type, 'settle-down');
  assert.equal(settle.factor('blitz'), 1.1944);
  assert.equal(r.cooldown, 3);

  // never settles below 1.0
  const settleFloor = new EngineTuner({ cores: CORES });
  settleFloor.state.buckets.blitz.factor = 1.02;
  for (let i = 0; i < 4; i++) settleFloor.recordGame({ modeId: '180+0', result: 'win', moves: 30, minClockMs: 60000 });
  r = settleFloor.recordGame({ modeId: '180+0', result: 'win', moves: 30, minClockMs: 60000 });
  assert.equal(r.changed, true);
  assert.equal(settleFloor.factor('blitz'), 1);

  // 8 comfortable games recover a tightened factor toward 1.0
  const recover = new EngineTuner({ cores: CORES });
  recover.state.buckets.bullet.factor = 0.7;
  for (let i = 0; i < 7; i++) {
    r = recover.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 15000 });
    assert.equal(r.changed, false);
  }
  r = recover.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 15000 });
  assert.equal(r.changed, true);
  assert.equal(r.type, 'recover-speed');
  assert.equal(recover.factor('bullet'), 0.75);

  // a win with time trouble does not count as clean
  const clean = new EngineTuner({ cores: CORES });
  clean.state.buckets.bullet.factor = 0.7;
  clean.recordGame({ modeId: '60+0', result: 'win', moves: 30, minClockMs: 2000 });
  assert.equal(clean.bucketState('bullet').cleanStreak, 0);
  assert.equal(clean.factor('bullet'), 0.7);
});

test('tuner state persists across instances, survives a corrupt file and validates ranges', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-tuner-'));
  const file = path.join(dir, 'engine-tuning.json');
  try {
    const a = new EngineTuner({ file, cores: CORES, now: () => 123456789 });
    a.recordGame({ modeId: '60+0', result: 'loss', reason: 'TIMEOUT', moves: 20, minClockMs: 0 });
    a.recordGame({ modeId: '180+0', result: 'win', moves: 30, minClockMs: 40000 });
    assert.equal(fs.existsSync(file), true);
    const b = new EngineTuner({ file, cores: CORES });
    assert.equal(b.factor('bullet'), 0.85);
    assert.equal(b.factor('blitz'), 1);
    assert.equal(b.bucketState('bullet').games, 1);
    assert.equal(b.bucketState('blitz').games, 1);
    assert.equal(b.bucketState('bullet').lastAdjustedAt, new Date(123456789).toISOString());

    fs.writeFileSync(file, '{not json');
    const c = new EngineTuner({ file, cores: CORES });
    assert.deepEqual(c.state, defaultTunerState());

    const normalized = normalizeTunerState({
      version: 9,
      buckets: { bullet: { factor: 99, games: -5, cooldown: 'x', lossStreak: 2 }, blitz: null, rapid: { factor: 0.1 } },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(normalized.buckets.bullet.factor, BUCKET_CONFIG.bullet.maxFactor);
    assert.equal(normalized.buckets.bullet.games, 0);
    assert.equal(normalized.buckets.bullet.cooldown, 0);
    assert.equal(normalized.buckets.bullet.lossStreak, 2);
    assert.equal(normalized.buckets.blitz.factor, 1);
    assert.equal(normalized.buckets.rapid.factor, BUCKET_CONFIG.rapid.minFactor);
    assert.equal(normalized.updatedAt, '2026-01-01T00:00:00.000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stockfish searches only send ucinewgame on the first search of a game', async () => {
  const bot = new Bot();
  const calls = [];
  bot.engine = { search: async (fen, opts) => { calls.push({ fen, ...opts }); return { bestmove: 'e2e4' }; } };
  bot._engineNeedsNewGame = true;
  await bot._searchEngine('fen-1', { movetime: 50 });
  await bot._searchEngine('fen-2', { movetime: 75 });
  bot._engineNeedsNewGame = true; // next game
  await bot._searchEngine('fen-3', { movetime: 100 });
  assert.deepEqual(calls.map((c) => [c.fen, c.newGame, c.movetime]), [
    ['fen-1', true, 50], ['fen-2', false, 75], ['fen-3', true, 100],
  ]);
});

test('Bot settings: auto is the default, manual engine edits override it, engineAuto re-enables it', () => {
  const bot = new Bot();
  bot._saveSettings = () => {};
  bot.emit = () => true;
  bot.emitState = () => {};
  bot.settings.mode = '60+0';
  assert.equal(bot.settings.engineAuto, true);
  assert.equal(bot.snapshot().engine.auto, true);
  assert.equal(bot.snapshot().engine.movetimeMs, 100);
  assert.equal(bot.snapshot().engine.analysisMs, 0);

  // A manual slider edit turns auto off and the effective values follow the manual ones.
  const r = bot.updateSettings({ engine: { movetimeMs: 750, analysisMs: 0, threads: 2, hash: 512 } });
  assert.equal(r.ok, true);
  assert.equal(r.engineChanged, true);
  assert.equal(r.autoChanged, true);
  assert.equal(bot.settings.engineAuto, false);
  let snap = bot.snapshot();
  assert.equal(snap.engine.auto, false);
  assert.deepEqual(
    [snap.engine.movetimeMs, snap.engine.analysisMs, snap.engine.threads, snap.engine.hash],
    [750, 0, 2, 512],
  );
  assert.deepEqual(snap.settings.engine, { movetimeMs: 750, analysisMs: 0, threads: 2, hash: 512 });

  // Explicit engineAuto:true goes back to the automatic plan for the selected mode.
  const r2 = bot.updateSettings({ engineAuto: true });
  assert.equal(r2.engineChanged, true);
  assert.equal(r2.autoChanged, true);
  assert.equal(bot.settings.engineAuto, true);
  snap = bot.snapshot();
  assert.equal(snap.engine.auto, true);
  assert.equal(snap.engine.movetimeMs, 100);
  assert.equal(snap.engine.bucket, 'bullet');

  // engine.auto is also accepted inside an engine patch.
  const r3 = bot.updateSettings({ engine: { auto: false, movetimeMs: 600, analysisMs: 50, threads: 1, hash: 64 } });
  assert.equal(r3.engineChanged, true);
  assert.equal(bot.settings.engineAuto, false);
  snap = bot.snapshot();
  assert.equal(snap.engine.auto, false);
  assert.equal(snap.engine.movetimeMs, 600);

  // Another bot receives both the manual values and the auto flag.
  const other = new Bot();
  other._saveSettings = () => {};
  other.emit = () => true;
  other.emitState = () => {};
  other.settings.mode = '60+0';
  other.applyEngineSettings(bot.settings.engine, bot.settings.engineAuto);
  assert.equal(other.settings.engineAuto, false);
  assert.equal(other.snapshot().engine.movetimeMs, 600);
  assert.equal(other.snapshot().engine.hash, 64);
});

test('Manager tells every bot how many engines are active and updates on busy changes', () => {
  const manager = new BotManager({ cores: CORES });
  const counts = new Map();
  const make = (uid, busy) => ({
    uid, busy, status: busy ? 'playing' : 'idle', settings: { mode: '60+0' },
    isEngineActive() { return this.busy; },
    setActiveEngineCount(n) { counts.set(this.uid, n); this.activeEngines = n; },
  });
  const a = make('a', true), b = make('b', true), c = make('c', false);
  manager.bots.set('a', a); manager.bots.set('b', b); manager.bots.set('c', c);
  manager._syncEngineAllocation();
  assert.equal(manager._activeEngines, 2);
  assert.deepEqual([counts.get('a'), counts.get('b'), counts.get('c')], [2, 2, 2]);
  // a finishes: everyone is told there is only 1 engine left
  a.busy = false; a.status = 'idle';
  manager._syncEngineAllocation();
  assert.equal(manager._activeEngines, 1);
  assert.deepEqual([counts.get('a'), counts.get('b'), counts.get('c')], [1, 1, 1]);
  // no active bots still yields 1 (solo plan for the next game)
  b.busy = false;
  manager._syncEngineAllocation();
  assert.equal(manager._activeEngines, 1);
  // manager exposes the shared tuner to bots it starts
  assert.ok(manager.tuner instanceof EngineTuner);
});
