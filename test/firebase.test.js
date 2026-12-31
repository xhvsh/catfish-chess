import test from 'node:test';
import assert from 'node:assert/strict';
import { toFs, fromFs, plain, fieldsToFs, ref, jwtClaims, authErrorMessage } from '../src/firebase.js';

test('toFs encodes ISO-8601 UTC strings as Firestore timestamps', () => {
  // The app reads game.timestamp / lastMove.timestamp / users.lastRankingGame as Firestore Timestamps
  // (`(Timestamp) map.get(...)`), and the matchmaker queries queue requests by timestamp: a
  // stringValue would make the bot invisible to both.
  assert.deepEqual(toFs('2026-12-30T21:58:30.500Z'), { timestampValue: '2026-12-30T21:58:30.500Z' });
  assert.deepEqual(toFs('2026-12-30T21:58:30Z'), { timestampValue: '2026-12-30T21:58:30Z' });
  assert.deepEqual(toFs('2026-12-30T21:58:30.123456Z'), { timestampValue: '2026-12-30T21:58:30.123456Z' });
  // ordinary strings stay strings
  assert.deepEqual(toFs('2026-12-30'), { stringValue: '2026-12-30' });
  assert.deepEqual(toFs('1,30122026'), { stringValue: '1,30122026' });
  assert.deepEqual(toFs('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'), { stringValue: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1' });
  // nested maps (lastMove) carry the timestamp type too
  const nested = toFs({ playerId: 'u1', positionFrom: 11, positionTo: 27, timestamp: '2026-12-30T21:58:37.586Z' });
  assert.deepEqual(nested.mapValue.fields.timestamp, { timestampValue: '2026-12-30T21:58:37.586Z' });
  assert.deepEqual(nested.mapValue.fields.positionFrom, { integerValue: '11' });
  // fieldsToFs passes raw Firestore values through untouched, plain objects are encoded
  assert.deepEqual(fieldsToFs({ timestamp: { timestampValue: '2026-12-30T21:58:37.586Z' } }), { timestamp: { timestampValue: '2026-12-30T21:58:37.586Z' } });
  assert.deepEqual(fieldsToFs({ timestamp: '2026-12-30T21:58:37.586Z' }), { timestamp: { timestampValue: '2026-12-30T21:58:37.586Z' } });
});

test('toFs keeps numbers, booleans, references, null and arrays', () => {
  assert.deepEqual(toFs(800), { integerValue: '800' });
  assert.deepEqual(toFs(1.5), { doubleValue: 1.5 });
  assert.deepEqual(toFs(true), { booleanValue: true });
  assert.deepEqual(toFs(null), { nullValue: null });
  assert.deepEqual(toFs(ref('users', 'abc')), { referenceValue: 'projects/checkmate-17950/databases/(default)/documents/users/abc' });
  assert.deepEqual(toFs(['a', 'b']), { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } });
});

test('fromFs/plain decode documents with both id and _id', () => {
  const doc = {
    name: 'projects/checkmate-17950/databases/(default)/documents/games/G1',
    createTime: '2026-12-30T21:58:30.535135Z',
    updateTime: '2026-12-30T21:58:31.716119Z',
    fields: {
      status: { stringValue: 'JOINED_B' },
      timestamp: { timestampValue: '2026-12-30T21:58:31.700Z' },
      whitePlayerCurrentTime: { integerValue: '180000' },
      lastMove: { mapValue: { fields: { playerId: { stringValue: 'u1' }, positionFrom: { integerValue: '11' }, positionTo: { integerValue: '27' }, timestamp: { timestampValue: '2026-12-30T21:58:31.700Z' } } } },
    },
  };
  const p = plain(doc);
  assert.equal(p.id, 'G1');
  assert.equal(p._id, 'G1');
  assert.equal(p.status, 'JOINED_B');
  assert.equal(p.timestamp, '2026-12-30T21:58:31.700Z');
  assert.equal(p.whitePlayerCurrentTime, 180000);
  assert.deepEqual(p.lastMove, { playerId: 'u1', positionFrom: 11, positionTo: 27, timestamp: '2026-12-30T21:58:31.700Z' });
  assert.equal(fromFs({ referenceValue: 'projects/x/databases/(default)/documents/users/u9' }), 'u9');
});

test('jwtClaims decodes the unsigned ID-token claims and tolerates junk', () => {
  const payload = { user_id: 'u1', firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['a@b.c'] } } };
  const jwt = `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  assert.deepEqual(jwtClaims(jwt), payload);
  assert.deepEqual(jwtClaims('not-a-jwt'), {});
  assert.deepEqual(jwtClaims(''), {});
  assert.deepEqual(jwtClaims(null), {});
});

test('authErrorMessage maps Firebase identity-toolkit error codes to readable text', () => {
  assert.equal(authErrorMessage({ error: { message: 'EMAIL_NOT_FOUND' } }), 'Wrong email or password');
  assert.equal(authErrorMessage({ error: { message: 'INVALID_PASSWORD' } }), 'Wrong email or password');
  assert.equal(authErrorMessage({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), 'Wrong email or password');
  assert.equal(authErrorMessage({ error: { message: 'INVALID_EMAIL' } }), 'That email address is not valid');
  assert.equal(authErrorMessage({ error: { message: 'TOO_MANY_ATTEMPTS_TRY_LATER' } }), 'Too many attempts. Try again later');
  assert.equal(authErrorMessage({ error: { message: 'USER_DISABLED' } }), 'This account has been disabled');
  assert.equal(authErrorMessage({ error: { message: 'INVALID_IDP_RESPONSE' } }, 'Google sign-in was rejected'), 'Google sign-in was rejected: INVALID_IDP_RESPONSE');
  assert.equal(authErrorMessage({}, 'Sign-in failed'), 'Sign-in failed');
  assert.equal(authErrorMessage(null), 'Sign-in failed');
});
