import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Automatic Stockfish tuning.
//
// One engine per account can play at the same time, all on the same PC. The tuner:
//  - picks a think time and preview time per time control (bullet = speed first,
//    blitz = balanced, rapid/classic = quality first),
//  - shares the CPU and hash memory between the engines that are actually playing,
//  - converts the think target into a clock-safe budget on every move,
//  - slowly adapts one multiplier per bucket from real game outcomes: our timeouts / severe
//    time trouble tighten it, comfortable losses loosen it, and comfortable wins drift it back.
//
// Everything here is pure except EngineTuner's small JSON state file, so it is easy to test.

const clamp = (v, lo, hi) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
};
const round4 = (v) => Math.round(v * 10000) / 10000;

export const HASH_BUDGET_MB = 1536;

// Per-bucket limits. `fraction` is the share of the usable clock a single move may plan for;
// `reserveMs` and `floorMs` keep a safety cushion near the end of the game.
export const BUCKET_CONFIG = Object.freeze({
  bullet: Object.freeze({
    label: 'Bullet', hashBaseMb: 64, reserveMs: 300, floorMs: 30, fraction: 0.15,
    minFactor: 0.65, maxFactor: 1.15,
    timeTroubleFloorMs: 4000, timeTroubleShare: 0.05,
    comfortFloorMs: 7000, comfortShare: 0.08,
    previewMinClockMs: 0,
  }),
  blitz: Object.freeze({
    label: 'Blitz', hashBaseMb: 128, reserveMs: 600, floorMs: 100, fraction: 0.12,
    minFactor: 0.70, maxFactor: 1.50,
    timeTroubleFloorMs: 15000, timeTroubleShare: 0.05,
    comfortFloorMs: 25000, comfortShare: 0.10,
    previewMinClockMs: 8000,
  }),
  rapid: Object.freeze({
    label: 'Rapid', hashBaseMb: 256, reserveMs: 1200, floorMs: 250, fraction: 0.08,
    minFactor: 0.70, maxFactor: 1.50,
    timeTroubleFloorMs: 45000, timeTroubleShare: 0.05,
    comfortFloorMs: 60000, comfortShare: 0.08,
    previewMinClockMs: 20000,
  }),
});

// Exact first-choice plans for every Checkmate time control.
export const MODE_PRESETS = Object.freeze({
  '60+0': Object.freeze({ thinkMs: 100, analysisMs: 0 }),
  '60+1': Object.freeze({ thinkMs: 120, analysisMs: 0 }),
  '120+1': Object.freeze({ thinkMs: 150, analysisMs: 0 }),
  '180+0': Object.freeze({ thinkMs: 380, analysisMs: 100 }),
  '180+2': Object.freeze({ thinkMs: 420, analysisMs: 120 }),
  '300+0': Object.freeze({ thinkMs: 500, analysisMs: 150 }),
  '600+0': Object.freeze({ thinkMs: 1100, analysisMs: 250 }),
  '1200+0': Object.freeze({ thinkMs: 1500, analysisMs: 300 }),
  '1800+0': Object.freeze({ thinkMs: 1800, analysisMs: 400 }),
});

export function defaultCores() {
  try {
    const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    return Math.max(1, Number(n) || 4);
  } catch {
    return 4;
  }
}

export function modeBucket(gameTime, moveTime = 0) {
  const gt = Number(gameTime);
  const sec = Number.isFinite(gt) && gt > 0 ? gt : 600;
  if (sec <= 120) return 'bullet';
  if (sec <= 300) return 'blitz';
  return 'rapid';
}

export function parseModeId(modeId) {
  const m = /^(\d+)\+(\d+)$/.exec(String(modeId || '').trim());
  if (!m) return null;
  const gameTime = Number(m[1]);
  const moveTime = Number(m[2]);
  if (!(gameTime > 0) || !(moveTime >= 0)) return null;
  return { gameTime, moveTime };
}

// Resolve a mode to a bucket and its initial think/preview plan. When only the mode id is
// known ('60+0'), the time control is read from the id so the bucket is always right.
export function modePreset(modeId = null, gameTime = null, moveTime = null) {
  const parsed = parseModeId(modeId);
  const gt = Number.isFinite(Number(gameTime)) && Number(gameTime) > 0
    ? Number(gameTime)
    : (parsed ? parsed.gameTime : 600);
  const mt = Number.isFinite(Number(moveTime)) && Number(moveTime) > 0
    ? Number(moveTime)
    : (Number(moveTime) === 0 && gameTime != null ? 0 : (parsed ? parsed.moveTime : 0));
  const id = modeId || `${gt}+${mt}`;
  const bucket = modeBucket(gt, mt);
  const exact = MODE_PRESETS[id];
  if (exact) return { modeId: id, gameTime: gt, moveTime: mt, bucket, thinkMs: exact.thinkMs, analysisMs: exact.analysisMs };
  // Unknown time control: stay inside sensible bounds for the bucket.
  if (bucket === 'bullet') {
    return { modeId: id, gameTime: gt, moveTime: mt, bucket, thinkMs: 100 + (mt ? Math.min(60, mt * 20) : 0) + (gt > 60 ? 30 : 0), analysisMs: 0 };
  }
  if (bucket === 'blitz') {
    return {
      modeId: id, gameTime: gt, moveTime: mt, bucket,
      thinkMs: 320 + clamp((gt - 120) * 0.6, 0, 180) + Math.min(80, mt * 20),
      analysisMs: 80 + clamp((gt - 120) * 0.2, 0, 70),
    };
  }
  return {
    modeId: id, gameTime: gt, moveTime: mt, bucket,
    thinkMs: 800 + clamp((gt - 300) * 0.6, 0, 1200) + Math.min(100, mt * 20),
    analysisMs: 200 + clamp((gt - 300) * 0.1, 0, 200),
  };
}

// Bullet always keeps its speed: extra games never lengthen its think time.
// Blitz and rapid make each engine think a little longer when several engines share the CPU.
export function concurrencyThinkFactor(bucket, activeEngines = 1) {
  if (bucket === 'bullet') return 1;
  const n = Math.max(1, Math.floor(Number(activeEngines) || 1));
  return clamp(1 + 0.25 * (n - 1), 1, 1.75);
}

// Preview runs on the opponent's turn. Keep it out of the way when the PC is busy.
export function concurrencyPreviewFactor(activeEngines = 1) {
  const n = Math.max(1, Math.floor(Number(activeEngines) || 1));
  if (n <= 1) return 1;
  if (n === 2) return 0.75;
  if (n === 3) return 0.5;
  return 0;
}

// Leave 3 logical CPUs for the OS, Node and Firestore networking; never use more than 10.
export function cpuBudget(cores = defaultCores()) {
  const c = Math.max(1, Math.floor(Number(cores) || 4));
  return clamp(c - 3, 2, 10);
}

export function allocateThreads({ cores = defaultCores(), activeEngines = 1 } = {}) {
  const n = Math.max(1, Math.floor(Number(activeEngines) || 1));
  return clamp(Math.floor(cpuBudget(cores) / n), 1, 4);
}

// Each engine wants its bucket's base hash, as long as all engines together stay within
// HASH_BUDGET_MB. Values are rounded down to 32 MB and never go below 32 MB.
export function allocateHash({ bucket = 'blitz', activeEngines = 1, totalBudgetMb = HASH_BUDGET_MB } = {}) {
  const b = BUCKET_CONFIG[bucket] || BUCKET_CONFIG.blitz;
  const n = Math.max(1, Math.floor(Number(activeEngines) || 1));
  const per = Math.min(b.hashBaseMb, Number(totalBudgetMb) / n);
  const rounded = Math.floor(per / 32) * 32;
  return clamp(rounded, 32, 4096);
}

export function timeTroubleThresholdMs(bucket, gameTimeSec) {
  const b = BUCKET_CONFIG[bucket] || BUCKET_CONFIG.blitz;
  const gt = Math.max(0, Number(gameTimeSec) || 0) * 1000;
  return Math.round(Math.max(b.timeTroubleFloorMs, gt * b.timeTroubleShare));
}

export function comfortThresholdMs(bucket, gameTimeSec) {
  const b = BUCKET_CONFIG[bucket] || BUCKET_CONFIG.blitz;
  const gt = Math.max(0, Number(gameTimeSec) || 0) * 1000;
  return Math.round(Math.max(b.comfortFloorMs, gt * b.comfortShare));
}

// Effective engine settings for one bot in one time control.
// `manual` is used as-is when auto is off; `factor` is the learned bucket multiplier.
export function effectiveEngineConfig({
  modeId = null, gameTime = null, moveTime = null,
  activeEngines = 1, cores = defaultCores(), factor = 1,
  auto = true, manual = null,
} = {}) {
  const preset = modePreset(modeId, gameTime, moveTime);
  const bucket = preset.bucket;
  const b = BUCKET_CONFIG[bucket];
  const n = Math.max(1, Math.floor(Number(activeEngines) || 1));
  const thresholds = {
    timeTroubleMs: timeTroubleThresholdMs(bucket, preset.gameTime),
    comfortMs: comfortThresholdMs(bucket, preset.gameTime),
    reserveMs: b.reserveMs,
    floorMs: b.floorMs,
    previewMinClockMs: b.previewMinClockMs,
  };
  if (!auto) {
    const m = manual && typeof manual === 'object' ? manual : {};
    const movetimeMs = clamp(Math.round(Number(m.movetimeMs ?? 1000)), 50, 10000);
    const analysisMs = clamp(Math.round(Number(m.analysisMs ?? 0)), 0, 5000);
    return {
      auto: false, modeId: preset.modeId, gameTime: preset.gameTime, moveTime: preset.moveTime, bucket,
      movetimeMs, thinkMs: movetimeMs, analysisMs,
      threads: clamp(Math.round(Number(m.threads ?? 2)), 1, 64),
      hash: clamp(Math.round(Number(m.hash ?? 256)), 16, 16384),
      baseThinkMs: preset.thinkMs, baseAnalysisMs: preset.analysisMs,
      adaptiveFactor: 1, concurrencyFactor: 1, previewFactor: 1, activeEngines: n,
      ...thresholds,
    };
  }
  const adaptiveFactor = clamp(factor, b.minFactor, b.maxFactor);
  const conc = concurrencyThinkFactor(bucket, n);
  const movetimeMs = clamp(Math.round(preset.thinkMs * conc * adaptiveFactor), 30, 10000);
  const pFactor = concurrencyPreviewFactor(n);
  let analysisMs = bucket === 'bullet' || !preset.analysisMs ? 0 : Math.round(preset.analysisMs * pFactor * adaptiveFactor);
  if (analysisMs > 0 && analysisMs < 10) analysisMs = 10; // below 10 ms is not useful
  return {
    auto: true, modeId: preset.modeId, gameTime: preset.gameTime, moveTime: preset.moveTime, bucket,
    movetimeMs, thinkMs: movetimeMs, analysisMs,
    threads: allocateThreads({ cores, activeEngines: n }),
    hash: allocateHash({ bucket, activeEngines: n }),
    baseThinkMs: preset.thinkMs, baseAnalysisMs: preset.analysisMs,
    adaptiveFactor, concurrencyFactor: conc, previewFactor: pFactor, activeEngines: n,
    ...thresholds,
  };
}

// Turn the think target into a time budget for the current clock. With plenty of time the
// target is used as-is; near the end of the clock the budget shrinks with the remaining time
// so a move is always sent before the flag falls.
export function computeMoveBudget(config, remainingMs, incrementMs = 0) {
  const b = BUCKET_CONFIG[config?.bucket] || BUCKET_CONFIG.blitz;
  const rem = Math.max(0, Number(remainingMs) || 0);
  const inc = Math.max(0, Number(incrementMs) || 0);
  const target = Math.max(10, Number(config?.movetimeMs ?? config?.thinkMs) || b.floorMs);
  const reserve = Math.min(b.reserveMs, rem * 0.4);
  const usable = Math.max(0, rem - reserve);
  const dynamic = usable * b.fraction + inc * 0.8;
  const floor = Math.min(b.floorMs, Math.max(10, rem * 0.25));
  const hardCap = Math.max(10, rem - Math.max(50, rem * 0.2));
  let budget = Math.min(target, Math.max(floor, dynamic));
  budget = Math.max(10, Math.min(budget, hardCap));
  return Math.round(budget);
}

export function defaultBucketState() {
  return {
    factor: 1, games: 0, cooldown: 0,
    pressureStreak: 0, lossStreak: 0, cleanStreak: 0,
    adjustments: 0, lastAdjustedAt: null,
  };
}

export function defaultTunerState() {
  const buckets = {};
  for (const id of Object.keys(BUCKET_CONFIG)) buckets[id] = defaultBucketState();
  return { version: 1, buckets, updatedAt: null };
}

export function normalizeTunerState(raw) {
  const base = defaultTunerState();
  if (!raw || typeof raw !== 'object') return base;
  for (const id of Object.keys(BUCKET_CONFIG)) {
    const src = raw.buckets && typeof raw.buckets === 'object' ? raw.buckets[id] : null;
    if (!src || typeof src !== 'object') continue;
    const dst = base.buckets[id];
    const b = BUCKET_CONFIG[id];
    dst.factor = clamp(src.factor, b.minFactor, b.maxFactor);
    for (const key of ['games', 'cooldown', 'pressureStreak', 'lossStreak', 'cleanStreak', 'adjustments']) {
      const v = Math.floor(Number(src[key]));
      dst[key] = Number.isFinite(v) && v >= 0 ? v : 0;
    }
    dst.lastAdjustedAt = typeof src.lastAdjustedAt === 'string' ? src.lastAdjustedAt : null;
  }
  base.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  return base;
}

// Shared tuner: one state file (`data/engine-tuning.json`) across every bot, so a lesson
// learned while account A plays bullet is also used when account B next plays bullet.
export class EngineTuner {
  constructor({ file = null, cores = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.cores = cores != null ? Number(cores) : null;
    this._now = now;
    this.state = this._load();
  }

  _load() {
    if (!this.file) return defaultTunerState();
    try {
      if (fs.existsSync(this.file)) {
        return normalizeTunerState(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      }
    } catch { /* corrupt or unreadable state starts fresh */ }
    return defaultTunerState();
  }

  _save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.file);
    } catch { /* tuning must never stop a game */ }
  }

  coresAvailable() {
    return this.cores != null && Number.isFinite(this.cores) ? this.cores : defaultCores();
  }

  factor(bucket) {
    return this.state.buckets[bucket]?.factor ?? 1;
  }

  bucketState(bucket) {
    return { ...(this.state.buckets[bucket] || defaultBucketState()) };
  }

  effectiveConfig({ modeId = null, gameTime = null, moveTime = null, activeEngines = 1, auto = true, manual = null } = {}) {
    const preset = modePreset(modeId, gameTime, moveTime);
    return effectiveEngineConfig({
      modeId: preset.modeId, gameTime: preset.gameTime, moveTime: preset.moveTime,
      activeEngines, cores: this.coresAvailable(), factor: this.factor(preset.bucket), auto, manual,
    });
  }

  // Feed one finished game back into the bucket multiplier. Returns what changed so the
  // caller can log it. Counters and cooldowns keep the tuner from oscillating on one game.
  recordGame(obs = {}) {
    const preset = modePreset(obs.modeId, obs.gameTime, obs.moveTime);
    const bucket = obs.bucket || preset.bucket;
    const b = BUCKET_CONFIG[bucket] || BUCKET_CONFIG.blitz;
    const st = this.state.buckets[bucket] || (this.state.buckets[bucket] = defaultBucketState());
    const result = obs.result;
    const moves = Math.max(0, Math.floor(Number(obs.moves) || 0));
    const timedOut = obs.timedOut === true || (result === 'loss' && obs.reason === 'TIMEOUT');
    if (result === 'void' || (!timedOut && moves < 2)) {
      return { changed: false, type: null, reason: 'not enough play to tune', oldFactor: st.factor, factor: st.factor, bucket, skipped: true };
    }
    const troubleMs = timeTroubleThresholdMs(bucket, preset.gameTime);
    const comfortMs = comfortThresholdMs(bucket, preset.gameTime);
    const minClock = Number.isFinite(Number(obs.minClockMs)) ? Number(obs.minClockMs) : Infinity;
    const timeTrouble = timedOut || (moves > 0 && minClock < troubleMs);
    const comfortable = !timeTrouble && minClock >= comfortMs;

    st.games++;
    if (st.cooldown > 0) st.cooldown--;
    const oldFactor = st.factor;
    let change = null;

    if (timedOut) {
      // Losing on time is the clearest failure: fix it at once, even during a cooldown.
      st.pressureStreak++;
      st.lossStreak = 0;
      st.cleanStreak = 0;
      if (st.factor > b.minFactor) {
        const next = Math.max(b.minFactor, round4(st.factor * 0.85));
        if (next < st.factor) {
          st.factor = next;
          change = { type: 'timeout', reason: 'our clock expired' };
        }
      }
    } else if (timeTrouble) {
      st.pressureStreak++;
      st.lossStreak = 0;
      st.cleanStreak = 0;
      if (st.pressureStreak >= 2 && st.cooldown === 0 && st.factor > b.minFactor) {
        const next = Math.max(b.minFactor, round4(st.factor * 0.85));
        if (next < st.factor) {
          st.factor = next;
          change = { type: 'time-trouble', reason: `below ${Math.round(troubleMs / 1000)}s left in ${st.pressureStreak} games in a row` };
        }
      }
    } else {
      st.pressureStreak = 0;
      if (result === 'loss') {
        st.cleanStreak = 0;
        if (comfortable) st.lossStreak++;
        else st.lossStreak = 0;
        if (st.lossStreak >= 2 && st.cooldown === 0 && st.factor < b.maxFactor) {
          const next = Math.min(b.maxFactor, round4(st.factor * 1.12));
          if (next > st.factor) {
            st.factor = next;
            change = { type: 'loss-strength', reason: `2 comfortable losses in a row (at least ${Math.round(minClock / 1000)}s left)` };
          }
        }
      } else {
        // win or draw
        st.lossStreak = 0;
        if (comfortable) {
          st.cleanStreak++;
          if (st.cooldown === 0) {
            if (st.factor > 1 && st.cleanStreak >= 5) {
              const next = Math.max(1, round4(st.factor - 0.06));
              if (next < st.factor) {
                st.factor = next;
                change = { type: 'settle-down', reason: '5 comfortable wins in a row' };
              }
            } else if (st.factor < 1 && st.cleanStreak >= 8) {
              const next = Math.min(1, round4(st.factor + 0.05));
              if (next > st.factor) {
                st.factor = next;
                change = { type: 'recover-speed', reason: '8 comfortable games without time trouble' };
              }
            }
          }
        } else {
          st.cleanStreak = 0;
        }
      }
    }

    if (change) {
      st.adjustments++;
      st.lastAdjustedAt = new Date(this._now()).toISOString();
      st.cooldown = change.type === 'timeout' ? 2 : 3;
      st.pressureStreak = 0;
      st.lossStreak = 0;
      st.cleanStreak = 0;
    }
    this.state.updatedAt = new Date(this._now()).toISOString();
    this._save();
    return {
      changed: !!change,
      type: change?.type || null,
      reason: change?.reason || null,
      oldFactor,
      factor: st.factor,
      bucket,
      games: st.games,
      cooldown: st.cooldown,
      stats: { moves, minClockMs: minClock === Infinity ? null : minClock, timeTrouble, comfortable, timedOut, troubleMs, comfortMs },
    };
  }
}
