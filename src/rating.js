// Exact port of Checkmate's post-game rating and profile update.
// Sources: e38.java (Elo + K), jh5.java i() (no-points rules), qt0.java a()/r(),
// tw.java z0()/B0(), 7.java streak parsing, hb7.java m()/l()/s().

export const OUTCOME = Object.freeze({ WIN: 'WIN', DRAW: 'DRAW', LOSE: 'LOSE' });

const OUTCOME_ORDINAL = { WIN: 0, DRAW: 1, LOSE: 2 };

export function kFactor(level) {
  const i = Number(level);
  if (i > 2800) return 10;
  if (i > 2600) return 12;
  if (i > 2400) return 14;
  if (i > 2200) return 16;
  if (i > 2000) return 20;
  if (i > 1800) return 22;
  if (i > 1600) return 24;
  if (i > 1400) return 26;
  if (i > 1200) return 28;
  return i > 1000 ? 30 : 32;
}

// e38.e(int i2, int i3, a22 a22Var, boolean z)
// Returns { newLevel, oppNewLevel }: Math.round in Java is floor(x + 0.5); ratings are positive.
export function newRatings(ourLevel, oppLevel, outcome, special = false) {
  if (!(outcome in OUTCOME_ORDINAL)) throw new Error(`unknown outcome: ${outcome}`);
  const our = Math.trunc(Number(ourLevel));
  const opp = Math.trunc(Number(oppLevel));
  const ord = OUTCOME_ORDINAL[outcome];
  // Java: i2 / 400.0f -> float division, widened to double for Math.pow.
  const dPow = Math.pow(10, Math.fround(our / 400));
  const dPow2 = Math.pow(10, Math.fround(opp / 400));
  const d3 = dPow + dPow2;
  const d4 = dPow / d3;
  const d5 = dPow2 / d3;
  const s = ord === 0 ? 1 : ord === 1 ? 0.5 : 0;
  const sOpp = ord === 0 ? 0 : ord === 1 ? 0.5 : 1;
  const d7 = our;
  let dM = (s - d4) * kFactor(our) + d7;
  let dM2 = (sOpp - d5) * kFactor(opp) + opp;
  if (our >= 2800 && dM < d7) {
    const i5 = our - 2800;
    let i4 = 0;
    if (ord === 2) i4 = Math.trunc(i5 / 16);
    else if (ord === 1) i4 = Math.trunc(i5 / 48);
    dM -= i4;
  }
  let d7Final;
  if (our < 2700 || ord !== 0 || !special) d7Final = dM;
  else d7Final = d7;
  return {
    newLevel: Math.max(Math.round(d7Final), 100),
    oppNewLevel: Math.max(Math.round(dM2), 100),
  };
}

export function expectedScore(ourLevel, oppLevel) {
  const a = Math.pow(10, Math.fround(Number(ourLevel) / 400));
  const b = Math.pow(10, Math.fround(Number(oppLevel) / 400));
  return a / (a + b);
}

// From this level on, a win only counts once the loser has made enough moves.
export const STRICT_LEVEL = 2500;
export const MIN_LOSER_MOVES = 10;

// jh5.i: no-points rules (only ever applies to a win).
export function noPointsReason({ oldLevel, outcome, reason, durationMs, loserMoves, materialDiff, fromInvite = false, wonToday = false }) {
  if (outcome !== OUTCOME.WIN) return null;
  const level = Number(oldLevel);
  if ((reason === 'GIVE_UP' || reason === 'ABANDONING') && Number(durationMs) < 60000 && Number(materialDiff) < 3) {
    return 'FAST_RESIGN_NO_POINTS';
  }
  if (level >= STRICT_LEVEL) {
    if (fromInvite) return 'INVITE_NO_POINTS';
    if (Number(loserMoves) < MIN_LOSER_MOVES) return 'TOO_FEW_MOVES';
    if (wonToday) return 'ALREADY_BEAT_TODAY';
  }
  return null;
}

// qt0.a(level, wins, draws)
export function computeScore(level, wins, draws = 0) {
  if (wins < 3) return 0;
  let i4 = wins * 100 + draws;
  if (i4 >= 10000000) i4 = 9999999;
  return level * 10000000 + i4;
}

// ---------- calendar helpers (local timezone, like the app) ----------

const pad = (n, w = 2) => String(n).padStart(w, '0');

export function localMidnight(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function yyyyMMdd(date = new Date()) {
  const d = new Date(date);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

export function ddMMyyyy(date = new Date()) {
  const d = new Date(date);
  return `${pad(d.getDate())}${pad(d.getMonth() + 1)}${d.getFullYear()}`;
}

export function parseDdMMyyyy(s) {
  const m = /^(\d{2})(\d{2})(\d{4})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 0, 0, 0, 0);
  if (d.getFullYear() !== Number(m[3]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[1])) return null;
  return d;
}

export function parseYyyyMMdd(s) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return d;
}

// hb7.p: parse "count,ddMMyyyy" -> { count, date } | null
export function parseStreak(str) {
  if (str === null || str === undefined) return null;
  const s = String(str);
  if (!s.trim() || !s.includes(',')) return null;
  const parts = s.split(',');
  if (parts.length !== 2) return null;
  if (!/^-?\d+$/.test(parts[0])) return null;
  const date = parseDdMMyyyy(parts[1]);
  if (!date) return null;
  return { count: parseInt(parts[0], 10), date };
}

// hb7.m: distance bucket: 'today' | 'd1' | 'd2' | 'd3' | 'old' | 'invalid'
export function streakBucket(str, now = new Date()) {
  const p = parseStreak(str);
  if (!p) return 'invalid';
  const diffMs = localMidnight(now).getTime() - localMidnight(p.date).getTime();
  const days = Math.trunc(diffMs / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'd1';
  if (days === 2) return 'd2';
  if (days === 3) return 'd3';
  return days >= 4 ? 'old' : 'invalid';
}

export function streakCount(str, now = new Date()) {
  const b = streakBucket(str, now);
  if (!['today', 'd1', 'd2', 'd3'].includes(b)) return 0;
  const p = parseStreak(str);
  return p && p.count > 0 ? p.count : 0;
}

// tw.B0: next streak string.
export function nextStreak(prev, now = new Date()) {
  if (prev === null || prev === undefined) return `1,${ddMMyyyy(now)}`;
  const bucket = streakBucket(prev, now);
  if (bucket === 'today') return String(prev);
  if (bucket === 'd1' || bucket === 'd2' || bucket === 'd3') {
    const p = parseStreak(prev);
    return `${(p ? p.count : 0) + 1},${ddMMyyyy(now)}`;
  }
  return `1,${ddMMyyyy(now)}`;
}

// Player.getBadgeDataMap
export function parseBadgeData(str) {
  const out = new Map();
  if (!str) return out;
  for (const chunk of String(str).split(',')) {
    const parts = chunk.split(':');
    if (parts.length !== 2) continue;
    if (!/^-?\d+$/.test(parts[1])) continue;
    out.set(parts[0], parseInt(parts[1], 10));
  }
  return out;
}

// tw.z0: next badgeData string (win only).
export function nextBadgeData(prev, now = new Date()) {
  const map = parseBadgeData(prev);
  const key = yyyyMMdd(now);
  map.set(key, (map.get(key) || 0) + 1);
  const cutoff = new Date(new Date(now).getTime());
  cutoff.setDate(cutoff.getDate() - 10);
  const kept = [];
  for (const [k, v] of map.entries()) {
    const d = parseYyyyMMdd(k);
    if (!d) continue;
    if (!(d.getTime() < cutoff.getTime())) kept.push([k, v]);
  }
  return kept.map(([k, v]) => `${k}:${v}`).join(',');
}

export function winsLast10Days(badgeData, now = new Date()) {
  const map = parseBadgeData(badgeData);
  const cutoff = new Date(new Date(now).getTime());
  cutoff.setDate(cutoff.getDate() - 10);
  let n = 0;
  for (const [k, v] of map.entries()) {
    const d = parseYyyyMMdd(k);
    if (d && !(d.getTime() < cutoff.getTime())) n += Number(v) || 0;
  }
  return n;
}

// Snapshot of a user doc's profile numbers for the UI.
export function profileSummary(userDoc, now = new Date()) {
  const stats = userDoc?.stats || {};
  const level = Number(userDoc?.level ?? 800);
  const streak = parseStreak(userDoc?.streak);
  return {
    uid: userDoc?._id || null,
    username: userDoc?.username || '',
    avatarUrl: userDoc?.avatarUrl || null,
    level,
    oldLevel: userDoc?.oldLevel ?? null,
    score: Number(userDoc?.score || 0),
    stats: {
      gamesAll: Number(stats.gamesAll || 0),
      gamesWins: Number(stats.gamesWins || 0),
      gamesLosses: Number(stats.gamesLosses || 0),
      gamesDraws: Number(stats.gamesDraws || 0),
    },
    streakDays: streakCount(userDoc?.streak, now),
    badgeWins10d: winsLast10Days(userDoc?.badgeData, now),
    badgeData: userDoc?.badgeData || '',
    streak: userDoc?.streak || '',
    lastRankingGame: userDoc?.lastRankingGame || null,
  };
}

// Full settlement computation for the bot's own user doc.
// Returns { outcome, oldLevel, oppLevel, newLevel, delta, score, noPoints, fields, stats, streak, badgeData }.
// `fields` is exactly what gets merged into users/{uid}. For VOID (DRAW_TIMEOUT) fields is null.
export function settle({
  user,
  oppLevel,
  outcome,
  reason,
  durationMs,
  materialDiff,
  loserMoves,
  now = new Date(),
  fromInvite = false,
  wonToday = false,
  ranked = true,
}) {
  const oldLevel = Number(user?.level ?? 800);
  const prevStats = user?.stats || {};
  const stats = {
    ...prevStats,
    gamesAll: Number(prevStats.gamesAll || 0) + 1,
    gamesWins: Number(prevStats.gamesWins || 0) + (outcome === OUTCOME.WIN ? 1 : 0),
    gamesLosses: Number(prevStats.gamesLosses || 0) + (outcome === OUTCOME.LOSE ? 1 : 0),
    gamesDraws: Number(prevStats.gamesDraws || 0) + (outcome === OUTCOME.DRAW ? 1 : 0),
  };
  const special = reason === 'GIVE_UP' || reason === 'ABANDONING' || reason === 'TIMEOUT';
  const opp = Number(oppLevel ?? oldLevel);
  const { newLevel, oppNewLevel } = newRatings(oldLevel, opp, outcome, special);
  const noPoints = noPointsReason({ oldLevel, outcome, reason, durationMs, loserMoves, materialDiff, fromInvite, wonToday });
  const finalLevel = noPoints ? oldLevel : newLevel;
  const iso = new Date(now).toISOString();
  const streak = nextStreak(user?.streak, now);
  const badgeData = outcome === OUTCOME.WIN ? nextBadgeData(user?.badgeData, now) : null;
  const fields = { timestamp: iso, streak };
  if (badgeData !== null) fields.badgeData = badgeData;
  let score = null;
  if (ranked || oldLevel >= 2500) {
    const winsAfter = stats.gamesWins;
    score = computeScore(finalLevel, winsAfter, 0);
    fields.level = finalLevel;
    fields.oldLevel = oldLevel;
    fields.score = score;
    fields.lastRankingGame = iso;
  }
  fields.stats = stats;
  return {
    outcome,
    reason,
    oldLevel,
    oppLevel: opp,
    newLevel: finalLevel,
    wouldBeLevel: newLevel,
    oppNewLevel,
    delta: finalLevel - oldLevel,
    score,
    noPoints,
    fields,
    stats,
    streak,
    badgeData,
  };
}
