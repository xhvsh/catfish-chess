import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTCOME, kFactor, newRatings, noPointsReason, computeScore, parseStreak, streakBucket, streakCount,
  nextStreak, parseBadgeData, nextBadgeData, winsLast10Days, profileSummary, settle,
} from '../src/rating.js';

test('kFactor boundaries', () => {
  const cases = [
    [800, 32], [1000, 32], [1001, 30], [1200, 30], [1201, 28], [1400, 28], [1401, 26],
    [1600, 26], [1601, 24], [1800, 24], [1801, 22], [2000, 22], [2001, 20], [2200, 20],
    [2201, 16], [2400, 16], [2401, 14], [2600, 14], [2601, 12], [2800, 12], [2801, 10],
  ];
  for (const [lvl, k] of cases) assert.equal(kFactor(lvl), k, `K(${lvl})`);
});

test('newRatings: equal 800 players', () => {
  assert.deepEqual(newRatings(800, 800, OUTCOME.WIN), { newLevel: 816, oppNewLevel: 784 });
  assert.deepEqual(newRatings(800, 800, OUTCOME.LOSE), { newLevel: 784, oppNewLevel: 816 });
  assert.deepEqual(newRatings(800, 800, OUTCOME.DRAW), { newLevel: 800, oppNewLevel: 800 });
});

test('newRatings: 1000 vs 1200 win', () => {
  const r = newRatings(1000, 1200, OUTCOME.WIN);
  assert.equal(r.newLevel, 1024);
  assert.equal(r.oppNewLevel, 1177); // 1200 - 0.759747 * 30 = 1177.2 (K at 1200 is 30)
});

test('newRatings: 2800+ decay on loss', () => {
  assert.equal(newRatings(2816, 2816, OUTCOME.LOSE).newLevel, 2810);
  assert.equal(newRatings(2816, 2816, OUTCOME.LOSE).oppNewLevel, 2821);
  assert.equal(newRatings(2900, 2900, OUTCOME.LOSE).newLevel, 2889);
  // loss of 5, decay trunc(100/16)=6 -> 2889
  assert.equal(newRatings(2900, 2500, OUTCOME.DRAW).newLevel, 2894);
  // draw vs 400 lower: 2900 + (0.5 - 0.909091)*10 = 2895.909; decay trunc(100/48)=2 -> 2893.909 -> round 2894
});

test('newRatings: 2700+ win with special reason does not change', () => {
  const plain = newRatings(2750, 2500, OUTCOME.WIN, false);
  const special = newRatings(2750, 2500, OUTCOME.WIN, true);
  assert.equal(plain.newLevel, 2752);
  assert.equal(special.newLevel, 2750);
  // 2699 is not protected
  assert.ok(newRatings(2699, 2500, OUTCOME.WIN, true).newLevel > 2699);
  // special only protects wins
  assert.ok(newRatings(2750, 2750, OUTCOME.LOSE, true).newLevel < 2750);
});

test('newRatings: floor of 100', () => {
  assert.equal(newRatings(100, 2900, OUTCOME.LOSE).newLevel, 100);
  assert.equal(newRatings(100, 100, OUTCOME.LOSE).newLevel, 100); // 84 -> floor 100
  assert.equal(newRatings(110, 2500, OUTCOME.LOSE).newLevel, 110); // expected loss rounds to 0
});

test('noPointsReason rules', () => {
  const base = { oldLevel: 800, outcome: OUTCOME.WIN, reason: 'CHECKMATE', durationMs: 120000, loserMoves: 20, materialDiff: 0 };
  assert.equal(noPointsReason(base), null);
  assert.equal(noPointsReason({ ...base, outcome: OUTCOME.LOSE, reason: 'GIVE_UP', durationMs: 1000 }), null);
  assert.equal(noPointsReason({ ...base, outcome: OUTCOME.DRAW, reason: 'GIVE_UP', durationMs: 1000 }), null);
  assert.equal(noPointsReason({ ...base, reason: 'GIVE_UP', durationMs: 30000, materialDiff: 2 }), 'FAST_RESIGN_NO_POINTS');
  assert.equal(noPointsReason({ ...base, reason: 'ABANDONING', durationMs: 59999, materialDiff: -4 }), 'FAST_RESIGN_NO_POINTS');
  assert.equal(noPointsReason({ ...base, reason: 'ABANDONING', durationMs: 60000, materialDiff: 0 }), null);
  assert.equal(noPointsReason({ ...base, reason: 'GIVE_UP', durationMs: 30000, materialDiff: 3 }), null);
  assert.equal(noPointsReason({ ...base, reason: 'TIMEOUT', durationMs: 30000, materialDiff: 0 }), null);
  // 2500+ rules
  const high = { ...base, oldLevel: 2500, reason: 'TIMEOUT', durationMs: 300000, loserMoves: 20 };
  assert.equal(noPointsReason({ ...high, fromInvite: true }), 'INVITE_NO_POINTS');
  assert.equal(noPointsReason({ ...high, loserMoves: 9 }), 'TOO_FEW_MOVES');
  assert.equal(noPointsReason({ ...high, loserMoves: 10 }), null);
  assert.equal(noPointsReason({ ...high, wonToday: true }), 'ALREADY_BEAT_TODAY');
  assert.equal(noPointsReason({ ...high, oldLevel: 2499, loserMoves: 2, wonToday: true }), null);
  // fast resign is checked before the 2500+ rules
  assert.equal(noPointsReason({ ...high, reason: 'GIVE_UP', durationMs: 10000, materialDiff: 0, loserMoves: 2 }), 'FAST_RESIGN_NO_POINTS');
});

test('computeScore', () => {
  assert.equal(computeScore(800, 0, 0), 0);
  assert.equal(computeScore(800, 2, 5), 0);
  assert.equal(computeScore(800, 3, 0), 8000000300);
  assert.equal(computeScore(800, 3, 2), 8000000302);
  assert.equal(computeScore(900, 100000, 100), 9009999999);
});

test('streak parsing and buckets', () => {
  const now = new Date(2026, 11, 30, 15, 30, 0); // 30 Dec 2026 local
  assert.equal(parseStreak('3,30122026')?.count, 3);
  assert.equal(parseStreak('3,30122026')?.date.getTime(), new Date(2026, 11, 30).getTime());
  assert.equal(parseStreak('bad'), null);
  assert.equal(parseStreak('x,30122026'), null);
  assert.equal(parseStreak('3,32022026'), null);
  assert.equal(streakBucket('3,30122026', now), 'today');
  assert.equal(streakBucket('3,29122026', now), 'd1');
  assert.equal(streakBucket('3,28122026', now), 'd2');
  assert.equal(streakBucket('3,27122026', now), 'd3');
  assert.equal(streakBucket('3,26122026', now), 'old');
  assert.equal(streakBucket('3,31122026', now), 'invalid');
  assert.equal(streakBucket('', now), 'invalid');
  assert.equal(streakBucket(null, now), 'invalid');
  assert.equal(streakCount('3,28122026', now), 3);
  assert.equal(streakCount('3,26122026', now), 0);
});

test('nextStreak', () => {
  const now = new Date(2026, 11, 30, 23, 59, 0);
  assert.equal(nextStreak(null, now), '1,30122026');
  assert.equal(nextStreak('', now), '1,30122026');
  assert.equal(nextStreak('4,30122026', now), '4,30122026');
  assert.equal(nextStreak('4,29122026', now), '5,30122026');
  assert.equal(nextStreak('4,28122026', now), '5,30122026');
  assert.equal(nextStreak('4,27122026', now), '5,30122026');
  assert.equal(nextStreak('4,26122026', now), '1,30122026');
});

test('badgeData map, pruning and 10-day wins', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);
  assert.deepEqual([...parseBadgeData('20261225:2,20261210:5,junk,20261229:x').entries()], [['20261225', 2], ['20261210', 5]]);
  // today's key is added/1; cutoff = now - 10 days = 2026-12-20, so 20261225 stays and 20261210 is dropped
  assert.equal(nextBadgeData('20261225:2,20261210:5', now), '20261225:2,20261230:1');
  assert.equal(nextBadgeData('20261225:2', now), '20261225:2,20261230:1');
  assert.equal(nextBadgeData('20261230:4', now), '20261230:5');
  assert.equal(nextBadgeData('', now), '20261230:1');
  // the cutoff is "now - 10 days" with the current time of day, like the app's Calendar.add(6, -10):
  // at 12:00 the midnight of 2026-12-20 is already before the cutoff, at exactly 00:00 it is still kept
  assert.equal(nextBadgeData('20261220:1', now), '20261230:1');
  assert.equal(nextBadgeData('20261219:1', now), '20261230:1');
  const midnight = new Date(2026, 11, 30, 0, 0, 0);
  assert.equal(nextBadgeData('20261220:1', midnight), '20261220:1,20261230:1');
  assert.equal(winsLast10Days('20261225:2,20261210:5', now), 2);
  assert.equal(winsLast10Days('20261221:1,20261230:3', now), 4);
  assert.equal(winsLast10Days('', now), 0);
});

test('profileSummary', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);
  const doc = {
    _id: 'u1', username: 'bot', level: 840, oldLevel: 824, score: 8400000321,
    stats: { gamesAll: 5, gamesWins: 4, gamesLosses: 1, gamesDraws: 0 },
    streak: '3,29122026', badgeData: '20261229:2,20261230:2',
  };
  const p = profileSummary(doc, now);
  assert.equal(p.uid, 'u1');
  assert.equal(p.avatarUrl, null);
  assert.equal(p.level, 840);
  assert.equal(profileSummary({ ...doc, avatarUrl: 'https://x/av.png' }, now).avatarUrl, 'https://x/av.png');
  assert.equal(p.streakDays, 3);
  assert.equal(p.badgeWins10d, 4);
  assert.equal(p.stats.gamesWins, 4);
  // empty profile defaults
  const d = profileSummary({}, now);
  assert.equal(d.level, 800);
  assert.equal(d.streakDays, 0);
  assert.equal(d.badgeWins10d, 0);
});

test('settle: win at 800 vs 800 updates stats, rating, score, streak, badge', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);
  const user = {
    level: 800, score: 0, streak: '2,29122026', badgeData: '20261229:2',
    stats: { gamesAll: 4, gamesWins: 2, gamesLosses: 2, gamesDraws: 0 },
  };
  const st = settle({
    user, oppLevel: 800, outcome: OUTCOME.WIN, reason: 'CHECKMATE', durationMs: 90000, materialDiff: 30, loserMoves: 20, now,
  });
  assert.equal(st.oldLevel, 800);
  assert.equal(st.newLevel, 816);
  assert.equal(st.delta, 16);
  assert.equal(st.noPoints, null);
  assert.deepEqual(st.stats, { gamesAll: 5, gamesWins: 3, gamesLosses: 2, gamesDraws: 0 });
  assert.equal(st.score, 8160000300);
  assert.equal(st.streak, '3,30122026');
  assert.equal(st.badgeData, '20261229:2,20261230:1');
  assert.deepEqual(st.fields, {
    timestamp: now.toISOString(),
    streak: '3,30122026',
    badgeData: '20261229:2,20261230:1',
    level: 816,
    oldLevel: 800,
    score: 8160000300,
    lastRankingGame: now.toISOString(),
    stats: { gamesAll: 5, gamesWins: 3, gamesLosses: 2, gamesDraws: 0 },
  });
});

test('settle: loss does not touch badgeData; no-points win keeps old level', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);
  const user = { level: 800, score: 8000000300, streak: '2,30122026', badgeData: '20261229:2', stats: { gamesAll: 5, gamesWins: 3, gamesLosses: 2, gamesDraws: 0 } };
  const loss = settle({ user, oppLevel: 800, outcome: OUTCOME.LOSE, reason: 'CHECKMATE', durationMs: 90000, materialDiff: 2, loserMoves: 20, now });
  assert.equal(loss.newLevel, 784);
  assert.equal(loss.badgeData, null);
  assert.ok(!('badgeData' in loss.fields));
  assert.equal(loss.score, 7840000300);
  assert.equal(loss.streak, '2,30122026');

  const np = settle({ user, oppLevel: 800, outcome: OUTCOME.WIN, reason: 'GIVE_UP', durationMs: 20000, materialDiff: 1, loserMoves: 3, now });
  assert.equal(np.noPoints, 'FAST_RESIGN_NO_POINTS');
  assert.equal(np.newLevel, 800);
  assert.equal(np.wouldBeLevel, 816);
  assert.equal(np.delta, 0);
  assert.equal(np.score, 8000000400);
  assert.deepEqual(np.stats, { gamesAll: 6, gamesWins: 4, gamesLosses: 2, gamesDraws: 0 });
  assert.equal(np.fields.level, 800);
  assert.equal(np.fields.oldLevel, 800);
  assert.equal(np.badgeData, '20261229:2,20261230:1');
});

test('settle: draw adds a draw and half rating', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0);
  const user = { level: 800, streak: null, stats: { gamesAll: 0, gamesWins: 0, gamesLosses: 0, gamesDraws: 0 } };
  const st = settle({ user, oppLevel: 900, outcome: OUTCOME.DRAW, reason: 'STALEMATE', durationMs: 60000, materialDiff: 0, loserMoves: 10, now });
  assert.deepEqual(st.stats, { gamesAll: 1, gamesWins: 0, gamesLosses: 0, gamesDraws: 1 });
  assert.equal(st.noPoints, null);
  assert.equal(st.badgeData, null);
  assert.equal(st.streak, '1,30122026');
  // 800 vs 900: expected 0.3599 -> +0.1401*32 = +4.48 -> 804
  assert.equal(st.newLevel, 804);
  assert.equal(st.score, 0);
});
