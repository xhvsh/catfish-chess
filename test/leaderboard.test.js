import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCORE_SCALE, LEADER_COUNT, MIN_RANKED_WINS, DEFAULT_ACCOUNT_TTL_MS, DEFAULT_SHARED_TTL_MS,
  DEFAULT_FORCE_COOLDOWN_MS, DEFAULT_RETRY_MS,
  parseScore, betterThanPct, nextUpdateAt, rankFromBoundary, countryName, LeaderboardService,
} from '../src/leaderboard.js';
import { fieldsToFs } from '../src/firebase.js';

const score = (rating, wins, draws = 0) => rating * SCORE_SCALE + wins * 100 + draws;

test('parseScore decodes rating, wins and draws', () => {
  assert.deepEqual(parseScore(22040002202), { rating: 2204, wins: 22, draws: 2, remainder: 2202 });
  assert.deepEqual(parseScore(score(2800, 785)), { rating: 2800, wins: 785, draws: 0, remainder: 78500 });
  assert.deepEqual(parseScore(0), { rating: 0, wins: 0, draws: 0, remainder: 0 });
  assert.deepEqual(parseScore(null), { rating: 0, wins: 0, draws: 0, remainder: 0 });
  assert.deepEqual(parseScore('9000000301'), { rating: 900, wins: 3, draws: 1, remainder: 301 });
});

test('parseScore handles the maximum wins/draws remainder', () => {
  // wins*100 + draws must stay below one rating point (1e7) so rating boundaries never bleed.
  const r = parseScore(score(1500, 99999, 99));
  assert.equal(r.rating, 1500);
  assert.equal(r.wins, 99999);
  assert.equal(r.draws, 99);
});

test('betterThanPct follows Checkmate formula 100 - rank*100/total', () => {
  assert.equal(betterThanPct(1, 100), 99);
  assert.equal(betterThanPct(50, 100), 50);
  assert.equal(betterThanPct(100, 100), 0);
  assert.equal(betterThanPct(5, 1486349), 100 - 500 / 1486349);
  assert.equal(betterThanPct(null, 100), null);
  assert.equal(betterThanPct(5, 0), null);
  assert.equal(betterThanPct(0, 100), null);
});

test('nextUpdateAt advances the daily schedule into the future', () => {
  const schedule = '2026-12-30T12:00:04.350866-08:00'; // 20:00:04.350Z
  assert.equal(new Date(nextUpdateAt(schedule, Date.parse('2026-12-31T09:00:00Z'))).toISOString(), '2026-12-31T20:00:04.350Z');
  assert.equal(new Date(nextUpdateAt(schedule, Date.parse('2026-12-31T20:00:04.351Z'))).toISOString(), '2027-01-01T20:00:04.350Z');
  assert.equal(new Date(nextUpdateAt(schedule, Date.parse('2026-12-30T20:00:04.350Z'))).toISOString(), '2026-12-31T20:00:04.350Z');
  assert.equal(nextUpdateAt('not a date', Date.now()), null);
  assert.equal(nextUpdateAt(null, Date.now()), null);
});

test('rankFromBoundary accounts for gaps in the official rank field', () => {
  assert.deepEqual(rankFromBoundary({ total: 100, boundaryRank: 5, boundaryAndAfterCount: 60 }), { rank: 41, above: 40 });
  assert.deepEqual(rankFromBoundary({ total: 100, boundaryRank: 1, boundaryAndAfterCount: 100 }), { rank: 1, above: 0 });
  assert.deepEqual(rankFromBoundary({ total: 100, boundaryRank: null, boundaryAndAfterCount: 0 }), { rank: 101, above: 100 });
  assert.deepEqual(rankFromBoundary({ total: 100, boundaryRank: 5, boundaryAndAfterCount: 500 }), { rank: 1, above: 0 });
});

test('countryName resolves ISO codes and tolerates junk', () => {
  assert.equal(countryName('PL'), 'Poland');
  assert.equal(countryName('us'), 'United States');
  assert.equal(countryName(null), null);
  assert.equal(countryName(''), null);
  assert.equal(countryName('X'), 'X');
});

// ---------- fake Firestore for the service ----------

const CONFIG = {
  lastRankingsUpdate: '2026-12-30T20:10:10.576Z',
  lastRankingsStart: '2026-12-30T20:00:12.644Z',
  lastRankingsScheduleTime: '2026-12-30T12:00:04.350866-08:00',
  activityDaysAgoRequired: 30,
};
const COUNTERS = { global: 100, PL: 10, US: 20 };

function player(uid, extra) {
  return {
    uid, username: uid, country: 'PL', isAnonymous: false, level: 1000, appVersion: 267,
    rankingGlobal: 0, rankingCountry: 0, score: 0, scoreRanking: 0,
    stats: { gamesWins: 0, gamesDraws: 0, gamesLosses: 0, gamesAll: 0 },
    puzzles: { puzzlesPoints: 0 },
    ...extra,
  };
}

const USERS = [
  player('u1', { username: 'SIMBA', country: 'BR', level: 2846, rankingGlobal: 1, rankingCountry: 1, score: score(2846, 785), scoreRanking: score(2846, 785), stats: { gamesWins: 785, gamesAll: 1000 } }),
  player('u2', { username: 'Rufo', country: 'BR', level: 2799, rankingGlobal: 2, rankingCountry: 2, score: score(2799, 2675), scoreRanking: score(2799, 2675), stats: { gamesWins: 2675, gamesAll: 3000 }, avatarUrl: 'https://example.test/a.png' }),
  // global rank 3 missing (removed account), global rank 7 missing
  player('u4', { username: 'marcellus', country: 'PL', level: 2750, rankingGlobal: 4, rankingCountry: 1, score: score(2750, 543), scoreRanking: score(2750, 543), stats: { gamesWins: 543, gamesAll: 700 } }),
  player('u5', { username: 'pol2', country: 'PL', level: 2600, rankingGlobal: 5, rankingCountry: 2, score: score(2600, 400), scoreRanking: score(2600, 400), stats: { gamesWins: 400, gamesAll: 500 } }),
  player('me', {
    username: 'xhvsh', country: 'PL', level: 2700, rankingGlobal: 6, rankingCountry: 3,
    score: score(2700, 111, 2), scoreRanking: score(2204, 22, 2),
    stats: { gamesWins: 111, gamesDraws: 2, gamesLosses: 3, gamesAll: 116 },
    puzzles: { puzzlesPoints: 19 }, avatarUrl: 'https://example.test/me.png',
    timestamp: '2026-12-31T09:31:38.707Z',
  }),
  player('u7', { username: 'pol4', country: 'PL', level: 2100, rankingGlobal: 8, rankingCountry: 4, score: score(2100, 100), scoreRanking: score(2100, 100), stats: { gamesWins: 100, gamesAll: 150 } }),
  player('u8', { username: 'pol5', country: 'PL', level: 1500, rankingGlobal: 9, rankingCountry: 5, score: score(1500, 50), scoreRanking: score(1500, 50), stats: { gamesWins: 50, gamesAll: 80 } }),
  player('u9', { username: 'us1', country: 'US', level: 1400, rankingGlobal: 10, rankingCountry: 1, score: score(1400, 40), scoreRanking: score(1400, 40), stats: { gamesWins: 40, gamesAll: 60 } }),
  player('u10', { username: 'us2', country: 'US', level: 1200, rankingGlobal: 11, rankingCountry: 2, score: score(1200, 30), scoreRanking: score(1200, 30), stats: { gamesWins: 30, gamesAll: 50 } }),
  player('g1', { username: '#AU#guest', country: 'US', isAnonymous: true, level: 3000, score: score(3000, 5), stats: { gamesWins: 5, gamesAll: 7 } }),
  player('low', { username: 'low', country: 'PL', level: 800, score: score(800, 2), stats: { gamesWins: 2, gamesAll: 4 } }),
  player('newbie', { username: 'newbie', country: 'PL', level: 1600, score: score(1600, 3, 1), stats: { gamesWins: 3, gamesDraws: 1, gamesAll: 6 } }),
  player('bottom', { username: 'bottom', country: 'DE', level: 400, score: score(400, 5), stats: { gamesWins: 5, gamesAll: 20 } }),
];

function fsValueMatches(doc, where) {
  if (!where) return true;
  if (where.compositeFilter) return where.compositeFilter.filters.every((f) => fsValueMatches(doc, f));
  const { field, op, value } = where.fieldFilter;
  const v = doc[field.fieldPath];
  const target = value.integerValue !== undefined ? Number(value.integerValue) : value.stringValue;
  if (v === undefined || v === null) return false;
  switch (op) {
    case 'EQUAL': return v === target;
    case 'GREATER_THAN': return v > target;
    case 'GREATER_THAN_OR_EQUAL': return v >= target;
    case 'LESS_THAN': return v < target;
    default: throw new Error(`Unsupported operator ${op}`);
  }
}

function makeFakeDb(overrides = {}) {
  const calls = { getDoc: [], queries: [], counts: [] };
  const control = { failConfig: false, failUser: false, failCount: false, failQuery: false };
  const db = {
    calls, control,
    async getDoc(coll, id) {
      calls.getDoc.push(`${coll}/${id}`);
      if (coll === 'rankings_info' && id === 'config') {
        if (control.failConfig) return { ok: false, status: 500, body: {} };
        return { ok: true, status: 200, doc: { ...CONFIG, ...(overrides.config || {}) } };
      }
      if (coll === 'rankings_info' && id === 'rankedPlayersCounters') {
        return { ok: true, status: 200, doc: { ...COUNTERS, ...(overrides.counters || {}) } };
      }
      if (coll === 'users') {
        if (control.failUser) return { ok: false, status: 500, body: {} };
        const u = USERS.find((x) => x.uid === id);
        if (u) return { ok: true, status: 200, doc: JSON.parse(JSON.stringify(u)) };
      }
      return { ok: false, status: 404, body: {} };
    },
    async fx(method, path, body) {
      if (path === ':runQuery') {
        const sq = body.structuredQuery;
        calls.queries.push(sq);
        if (control.failQuery) return { ok: false, status: 500, body: { error: { message: 'query boom' } } };
        let rows = USERS.filter((u) => fsValueMatches(u, sq.where)).map((u) => JSON.parse(JSON.stringify(u)));
        const order = sq.orderBy?.[0];
        if (order) rows.sort((a, b) => a[order.field.fieldPath] - b[order.field.fieldPath]);
        if (sq.limit) rows = rows.slice(0, sq.limit);
        return {
          ok: true, status: 200,
          body: rows.map((u) => ({
            document: { name: `projects/checkmate-17950/databases/(default)/documents/users/${u.uid}`, fields: fieldsToFs(u) },
          })),
        };
      }
      if (path === ':runAggregationQuery') {
        const sq = body.structuredAggregationQuery.structuredQuery;
        calls.counts.push(sq);
        if (control.failCount) return { ok: false, status: 500, body: { error: 'count boom' } };
        const n = USERS.filter((u) => fsValueMatches(u, sq.where)).length;
        return { ok: true, status: 200, body: [{ result: { aggregateFields: { total: { integerValue: String(n) } } } }] };
      }
      return { ok: false, status: 404, body: {} };
    },
  };
  return db;
}

const START = Date.parse('2026-12-31T09:00:00Z');

function setup(opts = {}) {
  const db = makeFakeDb(opts);
  let now = START;
  const svc = new LeaderboardService({ db: () => db, now: () => now });
  return { db, svc, advance: (ms) => { now += ms; }, at: () => now };
}

test('exports stable tuning constants', () => {
  assert.equal(LEADER_COUNT, 10);
  assert.equal(MIN_RANKED_WINS, 3);
  assert.equal(DEFAULT_ACCOUNT_TTL_MS, 5 * 60 * 1000);
  assert.equal(DEFAULT_SHARED_TTL_MS, 60 * 60 * 1000);
  assert.equal(DEFAULT_FORCE_COOLDOWN_MS, 15 * 1000);
  assert.equal(DEFAULT_RETRY_MS, 20 * 1000);
});

test('service: ranked player gets official rank, live rating and projected next rank', async () => {
  const { svc, db, at } = setup();
  const r = await svc.get('me');

  assert.equal(r.ok, undefined); // service payload has no HTTP wrapper
  assert.equal(r.stale, false);
  assert.equal(r.error, null);
  assert.equal(r.uid, 'me');
  assert.equal(r.fetchedAt, new Date(START).toISOString());
  assert.equal(r.generatedAt, new Date(START).toISOString());
  assert.equal(r.ageMs, 0);
  assert.equal(r.ttlMs, DEFAULT_ACCOUNT_TTL_MS);
  assert.equal(r.refreshInMs, DEFAULT_ACCOUNT_TTL_MS);

  assert.equal(r.rankings.updatedAt, '2026-12-30T20:10:10.576Z');
  assert.equal(r.rankings.startedAt, '2026-12-30T20:00:12.644Z');
  assert.equal(r.rankings.scheduleTime, CONFIG.lastRankingsScheduleTime);
  assert.equal(r.rankings.nextUpdateAt, '2026-12-31T20:00:04.350Z');
  assert.equal(r.rankings.activityDaysAgoRequired, 30);
  assert.equal(r.rankings.totalRanked, 100);
  assert.equal(r.rankings.country, 'PL');
  assert.equal(r.rankings.countryName, 'Poland');

  assert.deepEqual(r.rankings.leadersGlobal.map((l) => l.rank), [1, 2, 4, 5, 6, 8, 9, 10, 11]);
  assert.deepEqual(r.rankings.leadersGlobal.map((l) => l.uid), ['u1', 'u2', 'u4', 'u5', 'me', 'u7', 'u8', 'u9', 'u10']);
  const meGlobal = r.rankings.leadersGlobal.find((l) => l.uid === 'me');
  assert.equal(meGlobal.isYou, true);
  assert.equal(meGlobal.rating, 2204);
  assert.equal(meGlobal.wins, 111);
  assert.equal(meGlobal.avatarUrl, 'https://example.test/me.png');
  assert.equal(r.rankings.leadersGlobal[0].isYou, false);
  assert.equal(r.rankings.leadersGlobal[0].username, 'SIMBA');
  assert.equal(r.rankings.leadersGlobal[1].avatarUrl, 'https://example.test/a.png');

  assert.deepEqual(r.rankings.leadersCountry.map((l) => l.rank), [1, 2, 3, 4, 5]);
  assert.deepEqual(r.rankings.leadersCountry.map((l) => l.uid), ['u4', 'u5', 'me', 'u7', 'u8']);
  assert.equal(r.rankings.leadersCountry.find((l) => l.uid === 'me').isYou, true);

  assert.equal(r.account.uid, 'me');
  assert.equal(r.account.username, 'xhvsh');
  assert.equal(r.account.country, 'PL');
  assert.equal(r.account.countryName, 'Poland');
  assert.equal(r.account.isAnonymous, false);
  assert.equal(r.account.isRanked, true);
  assert.equal(r.account.rating, 2700);
  assert.equal(r.account.rankedRating, 2204);
  assert.equal(r.account.ratingSinceUpdate, 496);
  assert.equal(r.account.wins, 111);
  assert.equal(r.account.draws, 2);
  assert.equal(r.account.losses, 3);
  assert.equal(r.account.gamesAll, 116);
  assert.equal(r.account.puzzlesPoints, 19);
  assert.equal(r.account.appVersion, 267);
  assert.equal(r.account.lastGameAt, '2026-12-31T09:31:38.707Z');
  assert.equal(r.account.score, score(2700, 111, 2));
  assert.equal(r.account.scoreRanking, score(2204, 22, 2));

  assert.deepEqual(r.official, {
    rankGlobal: 6, rankCountry: 3, totalGlobal: 100, totalCountry: 10,
    betterThanGlobal: 94, betterThanCountry: 70,
  });
  assert.equal(r.projected.rating, 2700);
  assert.equal(r.projected.score, score(2700, 111, 2));
  assert.equal(r.projected.wins, 111);
  assert.equal(r.projected.draws, 2);
  assert.equal(r.projected.rankGlobal, 4);
  assert.equal(r.projected.rankCountry, 2);
  assert.equal(r.projected.totalGlobal, 100);
  assert.equal(r.projected.totalCountry, 10);
  assert.equal(r.projected.deltaGlobal, 2);
  assert.equal(r.projected.deltaCountry, 1);
  assert.match(r.projected.basis, /Live rating/);
  assert.deepEqual(r.rules, { minWins: 3, activityDays: 30, guestsExcluded: true });

  // No raw keys leak into the payload.
  assert.equal('_fetchedAtMs' in r, false);
  assert.equal('_sharedStale' in r, false);
  assert.equal('_sharedError' in r, false);

  // The projection never runs a whole-collection count: every count is a narrow rank window.
  assert.ok(db.calls.counts.length >= 1);
  for (const sq of db.calls.counts) {
    const filters = sq.where.compositeFilter ? sq.where.compositeFilter.filters : [sq.where];
    const rangeOnRank = filters.filter((f) => f.fieldFilter && /^ranking/.test(f.fieldFilter.field.fieldPath));
    assert.ok(rangeOnRank.some((f) => f.fieldFilter.op === 'GREATER_THAN_OR_EQUAL' && f.fieldFilter.value.integerValue === '1'));
    assert.ok(rangeOnRank.some((f) => f.fieldFilter.op === 'LESS_THAN'));
  }

  // Forced boundary probes always use a limit and order by the ranking field.
  for (const sq of db.calls.queries) {
    assert.equal(sq.from[0].collectionId, 'users');
    assert.ok(sq.limit >= 1 && sq.limit <= 10);
    assert.ok(['rankingGlobal', 'rankingCountry'].includes(sq.orderBy[0].field.fieldPath));
    assert.equal(sq.orderBy[0].direction, 'ASCENDING');
  }
  assert.equal(at(), START);
});

test('service: caches the account, honours force cooldown and refetches after TTL', async () => {
  const { svc, db, advance } = setup();
  const first = await svc.get('me');
  const gitDocsAfterFirst = db.calls.getDoc.length;
  const queriesAfterFirst = db.calls.queries.length;

  // Plain repeat: fully cached, no Firestore traffic.
  advance(30 * 1000);
  const second = await svc.get('me');
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.equal(second.ageMs, 30 * 1000);
  assert.equal(second.refreshInMs, DEFAULT_ACCOUNT_TTL_MS - 30 * 1000);
  assert.equal(db.calls.getDoc.length, gitDocsAfterFirst);
  assert.equal(db.calls.queries.length, queriesAfterFirst);

  // Force inside the cooldown is ignored (protects against double-click bursts).
  advance(2 * 1000); // 32s since fetch, but first force
  const forced = await svc.get('me', { force: true });
  assert.equal(forced.fetchedAt, new Date(START + 32 * 1000).toISOString());
  assert.ok(db.calls.getDoc.length > gitDocsAfterFirst);
  const afterForce = db.calls.getDoc.length;
  advance(5 * 1000); // inside 15s cooldown
  const again = await svc.get('me', { force: true });
  assert.equal(again.fetchedAt, forced.fetchedAt);
  assert.equal(db.calls.getDoc.length, afterForce);

  // After the cooldown, a forced refresh re-reads the profile and the shared leader data.
  advance(11 * 1000); // 16s after the forced fetch
  const docsBefore = db.calls.getDoc.length;
  const refreshed = await svc.get('me', { force: true });
  assert.equal(refreshed.fetchedAt, new Date(START + 48 * 1000).toISOString());
  assert.equal(db.calls.getDoc.length - docsBefore, 3); // user, config, counters

  // Past the account TTL a plain request refetches on its own.
  advance(DEFAULT_ACCOUNT_TTL_MS);
  const before = db.calls.getDoc.length;
  const ttl = await svc.get('me');
  assert.equal(ttl.fetchedAt, new Date(START + 48 * 1000 + DEFAULT_ACCOUNT_TTL_MS).toISOString());
  assert.ok(db.calls.getDoc.length > before);
});

test('service: shared leaders and config refresh after the shared TTL', async () => {
  const { svc, db, advance } = setup();
  await svc.get('me');
  const sharedDocs = () => db.calls.getDoc.filter((d) => d.startsWith('rankings_info/')).length;
  const sharedBefore = sharedDocs();
  advance(DEFAULT_SHARED_TTL_MS - 1000);
  await svc.get('me'); // account TTL expired, shared data still fresh
  assert.equal(sharedDocs(), sharedBefore);
  advance(2000 + DEFAULT_ACCOUNT_TTL_MS); // both account and shared TTL expired now
  await svc.get('me');
  assert.ok(sharedDocs() > sharedBefore);
});

test('service: guest accounts stay unranked but still see leaders', async () => {
  const { svc, db } = setup();
  const r = await svc.get('g1');
  assert.equal(r.account.isAnonymous, true);
  assert.equal(r.account.isRanked, false);
  assert.equal(r.account.rating, 3000);
  assert.equal(r.account.rankedRating, 0);
  assert.equal(r.account.ratingSinceUpdate, null);
  assert.equal(r.account.country, 'US');
  assert.equal(r.account.countryName, 'United States');
  assert.equal(r.account.score, score(3000, 5));
  assert.deepEqual(r.official, {
    rankGlobal: null, rankCountry: null, totalGlobal: 100, totalCountry: 20,
    betterThanGlobal: null, betterThanCountry: null,
  });
  assert.equal(r.projected, null);
  assert.equal(r.rankings.country, 'US');
  assert.equal(r.rankings.leadersCountry.length, 2);
  assert.deepEqual(r.rankings.leadersCountry.map((l) => l.uid), ['u9', 'u10']);
  assert.equal(r.rankings.leadersCountry.every((l) => l.isYou === false), true);
  assert.equal(r.rankings.leadersGlobal.length, 9);
  // A guest's projection does not even probe the ranking field.
  assert.equal(db.calls.counts.length, 0);
});

test('service: unranked players are projected only with the minimum wins', async () => {
  const { svc } = setup();
  const low = await svc.get('low');
  assert.equal(low.account.isRanked, false);
  assert.equal(low.projected, null);
  assert.deepEqual(low.official, {
    rankGlobal: null, rankCountry: null, totalGlobal: 100, totalCountry: 10,
    betterThanGlobal: null, betterThanCountry: null,
  });

  const newbie = await svc.get('newbie');
  assert.equal(newbie.account.isRanked, false);
  assert.equal(newbie.account.rankedRating, 0);
  assert.equal(newbie.account.rating, 1600);
  assert.equal(newbie.account.wins, 3);
  assert.equal(newbie.account.draws, 1);
  assert.equal(newbie.account.score, score(1600, 3, 1));
  assert.equal(newbie.projected.rankGlobal, 7);
  assert.equal(newbie.projected.rankCountry, 5);
  assert.equal(newbie.projected.deltaGlobal, null);
  assert.equal(newbie.projected.deltaCountry, null);
  assert.equal(newbie.projected.totalGlobal, 100);
  assert.equal(newbie.projected.totalCountry, 10);
});

test('service: a score below the whole field falls back to the counter total', async () => {
  const { svc } = setup();
  const r = await svc.get('bottom');
  assert.equal(r.account.country, 'DE');
  assert.equal(r.account.countryName, 'Germany');
  assert.equal(r.projected.rankGlobal, 101); // counter total 100 + 1
  assert.equal(r.projected.rankCountry, null); // no DE counter and no DE ranked players
  assert.equal(r.projected.deltaCountry, null);
  assert.equal(r.official.totalCountry, null);
  assert.equal(r.official.betterThanCountry, null);
  assert.deepEqual(r.rankings.leadersCountry, []);
});

test('service: stale shared data is served with a warning when a refresh fails', async () => {
  const { svc, db, advance } = setup();
  const good = await svc.get('me');
  db.control.failConfig = true;
  advance(DEFAULT_SHARED_TTL_MS + 1000);
  const stale = await svc.get('me', { force: true });
  assert.equal(stale.stale, true);
  assert.match(stale.error, /Could not read rankings config/);
  assert.equal(stale.fetchedAt, new Date(START + DEFAULT_SHARED_TTL_MS + 1000).toISOString());
  assert.deepEqual(stale.rankings.leadersGlobal, good.rankings.leadersGlobal);
  assert.equal(stale.rankings.updatedAt, good.rankings.updatedAt);

  // Once Firestore recovers the next refresh clears the warning.
  db.control.failConfig = false;
  advance(16 * 1000);
  const healed = await svc.get('me', { force: true });
  assert.equal(healed.stale, false);
  assert.equal(healed.error, null);
});

test('service: a failed refresh keeps the last good payload and backs off', async () => {
  const { svc, db, advance } = setup();
  const good = await svc.get('me');
  db.control.failUser = true;
  advance(DEFAULT_ACCOUNT_TTL_MS + 1000);
  const stale = await svc.get('me');
  assert.equal(stale.stale, true);
  assert.match(stale.error, /Could not read the player profile/);
  assert.equal(stale.fetchedAt, good.fetchedAt);
  assert.equal(stale.account.rating, 2700);
  const callsAfterFailure = db.calls.getDoc.length;

  // Inside the retry backoff another request does not hit Firestore again.
  advance(5 * 1000);
  const backedOff = await svc.get('me');
  assert.equal(backedOff.stale, true);
  assert.equal(db.calls.getDoc.length, callsAfterFailure);

  // After the backoff it retries and recovers.
  db.control.failUser = false;
  advance(DEFAULT_RETRY_MS);
  const healed = await svc.get('me');
  assert.equal(healed.stale, false);
  assert.equal(healed.error, null);
  assert.ok(db.calls.getDoc.length > callsAfterFailure);
});

test('service: cold failures throw instead of returning empty data', async () => {
  const { svc, db } = setup();
  db.control.failConfig = true;
  await assert.rejects(svc.get('me'), /Could not read rankings config/);
  const empty = setup();
  empty.db.control.failUser = true;
  await assert.rejects(empty.svc.get('me'), /Could not read the player profile/);
});

test('service: concurrent requests for the same account share one fetch', async () => {
  const { svc, db } = setup();
  const [a, b, c] = await Promise.all([svc.get('me'), svc.get('me'), svc.get('me')]);
  assert.equal(a.fetchedAt, b.fetchedAt);
  assert.equal(b.fetchedAt, c.fetchedAt);
  // One user read + one config/counters pair for the shared data.
  assert.equal(db.calls.getDoc.filter((d) => d === 'users/me').length, 1);
  assert.equal(db.calls.getDoc.filter((d) => d === 'rankings_info/config').length, 1);
  // Leaders for the same country are fetched once even across different accounts.
  const other = await svc.get('u5');
  assert.equal(other.account.country, 'PL');
  assert.equal(db.calls.queries.filter((q) => q.limit === 10).length, 2); // world + PL leaders once
});

test('service: a country list without a rank 1 player does not search forever', async () => {
  const added = [
    player('fr2', { country: 'FR', level: 2780, rankingCountry: 2, scoreRanking: score(2780, 180) }),
    player('fr3', { country: 'FR', level: 2700, rankingCountry: 3, scoreRanking: score(2700, 90) }),
    player('champ', { country: 'FR', level: 3001, score: score(3001, 5), stats: { gamesWins: 5, gamesAll: 5 } }),
  ];
  USERS.push(...added);
  try {
    const db = makeFakeDb({ counters: { FR: 2 } });
    let calls = 0;
    const fx = db.fx;
    db.fx = (...args) => { if (++calls > 200) throw new Error('searches forever'); return fx.apply(db, args); };
    const r = await new LeaderboardService({ db: () => db }).get('champ');
    assert.equal(r.projected.rankGlobal, 1);
    assert.equal(r.projected.rankCountry, 1);
  } finally {
    USERS.splice(-added.length);
  }
});
