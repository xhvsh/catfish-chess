// Read-only Checkmate leaderboard export.
//
// Sources (all GET / query reads, never writes):
//   rankings_info/config               daily ranking job timestamps + activity window
//   rankings_info/rankedPlayersCounters per-country ranked-player counters (upper bounds)
//   users/<uid>                         own live profile
//   users where rankingGlobal > 0 ...   world leaders and the ranked field itself
//   users where country == .. ...       country leaders and the country field
//
// Checkmate stores the score used for the current rankings in `scoreRanking`
// (rating * 1e7 + wins * 100 + draws, see Checkmate's computeScore). The official ranks
// (`rankingGlobal`, `rankingCountry`) are ordered by that frozen field, while `score` is the
// live score from the player's latest game. The "projected next update" below inserts the
// player's live score into that ranked field (everybody else frozen at their last ranked
// score) by binary-searching the monotonic ranking field, so it costs O(log N) reads rather
// than scanning 1.48M documents.

import { dbFor, plain } from './firebase.js';

export const SCORE_SCALE = 10_000_000;
export const LEADER_COUNT = 10;
export const MIN_RANKED_WINS = 3;
export const DEFAULT_ACCOUNT_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_SHARED_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_FORCE_COOLDOWN_MS = 15 * 1000;
export const DEFAULT_RETRY_MS = 20 * 1000;

const intFs = (n) => ({ integerValue: String(Math.trunc(Number(n) || 0)) });
const strFs = (s) => ({ stringValue: String(s) });
const fieldFilter = (field, op, value) => ({ fieldFilter: { field: { fieldPath: field }, op, value } });
const andFilter = (...filters) => (filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters } });
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// scoreRanking / score layout: rating * 1e7 + wins * 100 + draws.
export function parseScore(value) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  const rating = Math.floor(n / SCORE_SCALE);
  const rem = n - rating * SCORE_SCALE;
  return { rating, wins: Math.floor(rem / 100), draws: rem % 100, remainder: rem };
}

// Share of ranked players this rank is ahead of, using Checkmate's own formula
// (RankingsActivity: 100 - rank * 100 / counter).
export function betterThanPct(rank, total) {
  const r = Number(rank);
  const t = Number(total);
  if (!(r > 0) || !(t > 0)) return null;
  return Math.max(0, Math.min(100, 100 - (r * 100) / t));
}

// Next daily ranking run: the saved schedule time (e.g. 12:00 -08:00) advanced by whole days
// until it is in the future. The app only says "updated once every 24 hours"; this is the
// best estimate from the job's own last schedule timestamp.
export function nextUpdateAt(scheduleTime, nowMs = Date.now()) {
  const start = Date.parse(scheduleTime);
  if (!Number.isFinite(start)) return null;
  const DAY = 24 * 60 * 60 * 1000;
  let t = start;
  let guard = 0;
  while (t <= nowMs && guard++ < 4000) t += DAY;
  return t;
}

// Number of ranked players strictly ahead of a score, from the binary-searched boundary K
// (the lowest rank whose frozen score is <= our score). Ranks can have gaps where accounts
// were removed, so the count is `total - count(rank >= K)`, not simply K - 1.
export function rankFromBoundary({ total, boundaryRank, boundaryAndAfterCount }) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  if (boundaryRank == null) return { rank: t + 1, above: t };
  const ge = Math.max(0, Math.min(t, Math.floor(Number(boundaryAndAfterCount) || 0)));
  const above = Math.max(0, t - ge);
  return { rank: above + 1, above };
}

// A leader row as shown in Checkmate itself: rank, player, country, ranked rating and wins.
function leaderView(doc) {
  const parsed = parseScore(doc.scoreRanking);
  return {
    uid: doc._id,
    rank: null,
    username: doc.username || 'Player',
    country: doc.country || null,
    rating: parsed.rating,
    wins: Number(doc.stats?.gamesWins) || 0,
    puzzlesPoints: Number(doc.puzzles?.puzzlesPoints) || 0,
    avatarUrl: doc.avatarUrl || null,
  };
}

const markViewer = (rows, uid) => (rows || []).map((l) => ({ ...l, isYou: l.uid === uid }));

export function countryName(code) {
  const cc = String(code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return cc || null;
  try {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    return names.of(cc) || cc;
  } catch {
    return cc;
  }
}

function firestoreMessage(body, fallback) {
  const e = body?.error;
  if (!e) return fallback;
  if (typeof e === 'string') return e;
  return String(e.message || e.status || fallback).split('\n')[0];
}

class LeaderboardReader {
  constructor(db) {
    this.db = db;
  }

  async query(structuredQuery) {
    const res = await this.db.fx('POST', ':runQuery', { structuredQuery });
    if (!res.ok) throw new Error(`Firestore query failed (${res.status}): ${firestoreMessage(res.body, 'unknown error')}`);
    const rows = Array.isArray(res.body) ? res.body : [];
    return rows.filter((r) => r && r.document).map((r) => plain(r.document));
  }

  async count(structuredQuery) {
    const res = await this.db.fx('POST', ':runAggregationQuery', {
      structuredAggregationQuery: { structuredQuery, aggregations: [{ alias: 'total', count: {} }] },
    });
    if (!res.ok) throw new Error(`Firestore count failed (${res.status}): ${firestoreMessage(res.body, 'unknown error')}`);
    const rows = Array.isArray(res.body) ? res.body : [];
    const row = rows.find((r) => r && r.result);
    const n = row?.result?.aggregateFields?.total?.integerValue;
    return Math.max(0, Number(n) || 0);
  }

  async config() {
    const r = await this.db.getDoc('rankings_info', 'config');
    if (!r.ok) throw new Error(`Could not read rankings config (${r.status})`);
    return r.doc || {};
  }

  async counters() {
    const r = await this.db.getDoc('rankings_info', 'rankedPlayersCounters');
    if (!r.ok) throw new Error(`Could not read rankings counters (${r.status})`);
    return r.doc || {};
  }

  async user(uid) {
    const r = await this.db.getDoc('users', uid);
    if (!r.ok) throw new Error(`Could not read the player profile (${r.status})`);
    return r.doc;
  }

  // Count ranked players inside a narrow rank window [lower, upper). Whole-collection
  // aggregations over 1.48M users take many seconds, while a rank window is tens of ms.
  countRange(mode, country, lower, upper) {
    const field = mode === 'country' ? 'rankingCountry' : 'rankingGlobal';
    const base = mode === 'country' ? [fieldFilter('country', 'EQUAL', strFs(country))] : [];
    return this.count({
      from: [{ collectionId: 'users' }],
      where: andFilter(
        ...base,
        fieldFilter(field, 'GREATER_THAN_OR_EQUAL', intFs(lower)),
        fieldFilter(field, 'LESS_THAN', intFs(upper)),
      ),
    });
  }

  topGlobal(limit = LEADER_COUNT) {
    return this.query({
      from: [{ collectionId: 'users' }],
      where: fieldFilter('rankingGlobal', 'GREATER_THAN', intFs(0)),
      orderBy: [{ field: { fieldPath: 'rankingGlobal' }, direction: 'ASCENDING' }],
      limit,
    });
  }

  topCountry(country, limit = LEADER_COUNT) {
    return this.query({
      from: [{ collectionId: 'users' }],
      where: andFilter(
        fieldFilter('country', 'EQUAL', strFs(country)),
        fieldFilter('rankingCountry', 'GREATER_THAN', intFs(0)),
      ),
      orderBy: [{ field: { fieldPath: 'rankingCountry' }, direction: 'ASCENDING' }],
      limit,
    });
  }

  // Binary-search the first player in the frozen ranking whose scoreRanking <= score.
  // Global: rankingGlobal ascending. Country: country == code + rankingCountry ascending.
  async boundary({ mode, country, score, upperBound }) {
    const field = mode === 'country' ? 'rankingCountry' : 'rankingGlobal';
    const base = mode === 'country' ? [fieldFilter('country', 'EQUAL', strFs(country))] : [];
    const upper = Math.max(1, Math.floor(Number(upperBound) || 0));
    let lo = 1;
    let hi = upper;
    let K = null;
    let steps = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const docs = await this.query({
        from: [{ collectionId: 'users' }],
        where: andFilter(...base, fieldFilter(field, 'GREATER_THAN_OR_EQUAL', intFs(mid))),
        orderBy: [{ field: { fieldPath: field }, direction: 'ASCENDING' }],
        limit: 1,
      });
      steps++;
      const d = docs[0];
      if (!d) { hi = mid - 1; continue; }
      const rank = Number(d[field]);
      if (Number(d.scoreRanking) > score) lo = rank + 1;
      else { K = rank; hi = mid - 1; } // not rank - 1: ranks have gaps, and it would never get past one
    }
    return { K, steps };
  }

  async projected(mode, { country, score, upperBound, counterTotal = null }) {
    const upper = Math.max(1, Math.floor(Number(upperBound) || 0));
    const found = await this.boundary({ mode, country, score, upperBound: upper });
    let above;
    let steps = found.steps + 1;
    if (found.K == null) {
      // Nobody at or below our score (only possible near the very bottom of the field).
      // The official counter is the best available approximation of the field size.
      if (!(Number(counterTotal) > 0)) {
        return { rank: null, above: null, total: counterTotal, boundaryRank: null, steps };
      }
      above = Math.floor(Number(counterTotal));
    } else if (found.K <= 1) {
      above = 0;
    } else {
      above = await this.countRange(mode, country, 1, found.K);
      steps++;
    }
    return { rank: above + 1, above, total: counterTotal, boundaryRank: found.K, steps };
  }
}

function decorate(payload, { now, ttlMs, stale = false, error = null }) {
  const fetchedAtMs = payload._fetchedAtMs || now;
  const out = { ...payload, stale: !!stale, error: error || null };
  delete out._fetchedAtMs;
  delete out._sharedStale;
  delete out._sharedError;
  out.generatedAt = iso(now);
  out.fetchedAt = iso(fetchedAtMs);
  out.ageMs = Math.max(0, now - fetchedAtMs);
  out.ttlMs = ttlMs;
  out.refreshInMs = Math.max(0, ttlMs - out.ageMs);
  return out;
}

export class LeaderboardService {
  constructor({
    db = (uid) => dbFor(uid),
    now = () => Date.now(),
    accountTtlMs = DEFAULT_ACCOUNT_TTL_MS,
    sharedTtlMs = DEFAULT_SHARED_TTL_MS,
    forceCooldownMs = DEFAULT_FORCE_COOLDOWN_MS,
    retryMs = DEFAULT_RETRY_MS,
  } = {}) {
    this._db = db;
    this._now = now;
    this.accountTtlMs = accountTtlMs;
    this.sharedTtlMs = sharedTtlMs;
    this.forceCooldownMs = forceCooldownMs;
    this.retryMs = retryMs;
    this._shared = null;       // { fetchedAt, config, counters, totalRanked, leadersGlobal }
    this._sharedInFlight = null;
    this._countries = new Map(); // country -> { fetchedAt, leaders, inFlight }
    this._accounts = new Map();  // uid -> { payload, fetchedAt, lastAttemptAt, lastForcedAt, inFlight, error }
  }

  _reader(uid) {
    return new LeaderboardReader(this._db(uid));
  }

  async _fetchShared(reader) {
    const [config, counters, top] = await Promise.all([
      reader.config(),
      reader.counters(),
      reader.topGlobal(LEADER_COUNT),
    ]);
    return {
      fetchedAt: this._now(),
      config,
      counters,
      totalRanked: Math.max(0, Number(counters.global) || 0),
      leadersGlobal: top.map((d) => ({ ...leaderView(d), rank: Number(d.rankingGlobal) || null })),
    };
  }

  async _getShared(reader, { force = false } = {}) {
    const now = this._now();
    const fresh = this._shared && now - this._shared.fetchedAt < this.sharedTtlMs;
    if (!force && fresh) return { shared: this._shared, stale: false, error: null };
    if (this._sharedInFlight) {
      const shared = await this._sharedInFlight;
      return { shared, stale: false, error: null };
    }
    const run = this._fetchShared(reader);
    this._sharedInFlight = run;
    try {
      const shared = await run;
      this._shared = shared;
      return { shared, stale: false, error: null };
    } catch (e) {
      if (this._shared) return { shared: this._shared, stale: true, error: e.message };
      throw e;
    } finally {
      if (this._sharedInFlight === run) this._sharedInFlight = null;
    }
  }

  async _getCountryLeaders(reader, country, { force = false } = {}) {
    if (!country) return [];
    const now = this._now();
    let slot = this._countries.get(country);
    if (!slot) { slot = { fetchedAt: 0, leaders: null, inFlight: null }; this._countries.set(country, slot); }
    const fresh = slot.leaders && now - slot.fetchedAt < this.sharedTtlMs;
    if (!force && fresh) return slot.leaders;
    if (!slot.inFlight) {
      slot.inFlight = (async () => {
        const docs = await reader.topCountry(country, LEADER_COUNT);
        slot.leaders = docs.map((d) => ({ ...leaderView(d), rank: Number(d.rankingCountry) || null }));
        slot.fetchedAt = this._now();
        return slot.leaders;
      })().finally(() => { slot.inFlight = null; });
    }
    try {
      return await slot.inFlight;
    } catch (e) {
      // A failed forced refresh falls back to the previous list instead of blanking the panel.
      if (slot.leaders) return slot.leaders;
      throw e;
    }
  }

  async _build(uid, { force = false } = {}) {
    const reader = this._reader(uid);
    const stamp = () => this._now();
    const [sharedRes, me] = await Promise.all([
      this._getShared(reader, { force }),
      reader.user(uid),
    ]);
    const shared = sharedRes.shared;

    // The profile decides which country list is needed; everything below fans out from it.
    const rawCountry = me.country == null ? '' : String(me.country);
    const country = /^[A-Za-z]{2}$/.test(rawCountry) ? rawCountry.toUpperCase() : null;
    const stats = me.stats || {};
    const wins = Number(stats.gamesWins) || 0;
    const draws = Number(stats.gamesDraws) || 0;
    const losses = Number(stats.gamesLosses) || 0;
    const gamesAll = Number(stats.gamesAll) || wins + draws + losses;
    const level = Number(me.level) || 0;
    const isGuest = me.isAnonymous === true;
    const officialGlobal = Number(me.rankingGlobal) > 0 ? Number(me.rankingGlobal) : null;
    const officialCountry = Number(me.rankingCountry) > 0 ? Number(me.rankingCountry) : null;
    const rankedNow = officialGlobal != null;
    const canProject = !isGuest && (rankedNow || wins >= MIN_RANKED_WINS);
    const computed = wins < MIN_RANKED_WINS ? 0 : level * SCORE_SCALE + Math.min(wins * 100 + draws, 9_999_999);
    const myScore = Number(me.score) > 0 ? Number(me.score) : computed;
    const rankedParsed = parseScore(me.scoreRanking);
    const counters = shared.counters || {};
    const config = shared.config || {};

    const countryLeadersPromise = country
      ? this._getCountryLeaders(reader, country, { force }).catch(() => [])
      : Promise.resolve([]);
    // Official counters are what Checkmate itself shows as "/ total" and uses for percentiles.
    const totalCounter = Math.max(0, Number(counters.global) || 0);
    const countryCounter = country ? Math.max(0, Number(counters[country]) || 0) || null : null;

    const projectedWork = (async () => {
      if (!canProject || !(myScore > 0)) return null;
      const globalBound = Math.max(totalCounter, officialGlobal || 0) + 1000;
      const jobs = [reader.projected('global', { score: myScore, upperBound: globalBound, counterTotal: totalCounter })];
      if (country) {
        const countryBound = Math.max(countryCounter || 0, officialCountry || 0, 1000) + 500;
        jobs.push(reader.projected('country', { country, score: myScore, upperBound: countryBound, counterTotal: countryCounter }));
      }
      const [g, c] = await Promise.all(jobs);
      return {
        rating: level,
        score: myScore,
        wins,
        draws,
        rankGlobal: g.rank,
        rankCountry: c ? c.rank : null,
        totalGlobal: totalCounter,
        totalCountry: countryCounter,
        deltaGlobal: officialGlobal != null ? officialGlobal - g.rank : null,
        deltaCountry: officialCountry != null && c && c.rank != null ? officialCountry - c.rank : null,
        basis: 'Live rating and wins placed into the last ranked field',
      };
    })();

    const [leadersCountry, projected] = await Promise.all([countryLeadersPromise, projectedWork]);

    const updatedMs = Date.parse(config.lastRankingsUpdate || '');
    const schedule = config.lastRankingsScheduleTime || null;
    const nextMs = nextUpdateAt(schedule, stamp());
    const totalRanked = totalCounter;
    const totalCountry = countryCounter;
    const officialBetterGlobal = betterThanPct(officialGlobal, totalRanked);
    const officialBetterCountry = betterThanPct(officialCountry, totalCountry);

    return {
      uid,
      rankings: {
        updatedAt: Number.isFinite(updatedMs) ? iso(updatedMs) : null,
        startedAt: config.lastRankingsStart || null,
        scheduleTime: schedule,
        nextUpdateAt: iso(nextMs),
        activityDaysAgoRequired: Number(config.activityDaysAgoRequired) || 30,
        totalRanked,
        leadersGlobal: markViewer(shared.leadersGlobal, uid),
        leadersCountry: markViewer(leadersCountry, uid),
        country,
        countryName: countryName(country),
      },
      account: {
        uid,
        username: me.username || 'Player',
        avatarUrl: me.avatarUrl || null,
        country,
        countryName: countryName(country),
        isAnonymous: isGuest,
        isRanked: rankedNow,
        rating: level,
        rankedRating: rankedParsed.rating,
        ratingSinceUpdate: rankedParsed.rating > 0 ? level - rankedParsed.rating : null,
        wins,
        draws,
        losses,
        gamesAll,
        puzzlesPoints: Number(me.puzzles?.puzzlesPoints) || 0,
        appVersion: me.appVersion ?? null,
        lastGameAt: me.timestamp || me.lastRankingGame || null,
        score: myScore,
        scoreRanking: Number(me.scoreRanking) || 0,
      },
      official: {
        rankGlobal: officialGlobal,
        rankCountry: officialCountry,
        totalGlobal: totalRanked,
        totalCountry,
        betterThanGlobal: officialBetterGlobal == null ? null : Number(officialBetterGlobal.toFixed(1)),
        betterThanCountry: officialBetterCountry == null ? null : Number(officialBetterCountry.toFixed(1)),
      },
      projected,
      rules: {
        minWins: MIN_RANKED_WINS,
        activityDays: Number(config.activityDaysAgoRequired) || 30,
        guestsExcluded: true,
      },
      _fetchedAtMs: stamp(),
      _sharedStale: sharedRes.stale,
      _sharedError: sharedRes.error,
    };
  }

  async get(uid, { force = false } = {}) {
    if (!uid) throw new Error('Missing account id');
    const now = this._now();
    let entry = this._accounts.get(uid);
    if (!entry) {
      entry = { payload: null, fetchedAt: 0, lastAttemptAt: 0, lastForcedAt: 0, inFlight: null, error: null };
      this._accounts.set(uid, entry);
    }
    const fresh = entry.payload && now - entry.fetchedAt < this.accountTtlMs;
    if (!force && fresh && !entry.error && !entry.payload._sharedStale) {
      return decorate(entry.payload, { now, ttlMs: this.accountTtlMs });
    }
    if (entry.inFlight) {
      await entry.inFlight;
      return this._cachedOrThrow(uid, now);
    }
    // Force refresh at most once per cooldown so a double-click cannot burst Firestore reads.
    if (force) {
      if (entry.lastForcedAt && now - entry.lastForcedAt < this.forceCooldownMs) {
        return this._cachedOrThrow(uid, now);
      }
      entry.lastForcedAt = now;
    } else if (entry.payload && entry.error && now - entry.lastAttemptAt < this.retryMs) {
      return decorate(entry.payload, { now, ttlMs: this.accountTtlMs, stale: true, error: entry.error });
    }
    entry.lastAttemptAt = now;
    entry.inFlight = (async () => {
      try {
        const payload = await this._build(uid, { force });
        entry.payload = payload;
        entry.fetchedAt = this._now();
        entry.error = null;
      } catch (e) {
        entry.error = e?.message || String(e);
      } finally {
        entry.inFlight = null;
      }
    })();
    await entry.inFlight;
    return this._cachedOrThrow(uid, this._now());
  }

  _cachedOrThrow(uid, now) {
    const entry = this._accounts.get(uid);
    if (entry?.payload) {
      const stillFresh = now - entry.fetchedAt < this.accountTtlMs;
      return decorate(entry.payload, {
        now,
        ttlMs: this.accountTtlMs,
        stale: !stillFresh || !!entry.error || !!entry.payload._sharedStale,
        error: entry.error || entry.payload._sharedError || null,
      });
    }
    throw new Error(entry?.error || 'Leaderboard is unavailable');
  }
}
