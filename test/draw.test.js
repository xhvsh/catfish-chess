import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.js';
import { GameTracker, playUci } from '../src/chessUtil.js';
import { START_FEN } from '../src/config.js';

// A bot in a game as white after 1. e4, with a game document that checks its version like Firestore.
function makeBot({ manual = false } = {}) {
  const b = new Bot();
  b.uid = 'ME';
  b._saveSettings = () => {};
  b.emitState = () => {};
  b.settings.manual = manual;
  b.settings.engine.analysisMs = 0;
  b.game = { id: 'g1', color: 'w', gameTime: 180, moveTime: 0, createdTs: b.serverNow(), startedAt: b.serverNow(), white: {}, black: {} };
  const fen = playUci(START_FEN, 'e2e4').after;
  b.tracker = new GameTracker(START_FEN);
  b.tracker.observe(fen);
  b.joined = true;
  b._initClocksFromDoc({}, fen);
  b.lastFenChangeTs = b.serverNow();
  b.moveCount = { w: 1, b: 0 };
  b._gameMetrics = {};
  b.doc = { id: 'g1', status: 'JOINED_B', gameFEN: fen, _ut: '1' };
  b.db = {
    patchDoc: async (coll, id, fields, paths, opts = {}) => {
      if (opts.updateTime && opts.updateTime !== b.doc._ut) return { ok: false, status: 400 };
      b.doc = { ...b.doc, ...fields, _ut: `${b.doc._ut}1` };
      return { ok: true };
    },
  };
  b.handleEnd = async () => { b.gameFinished = true; };
  b.tick = (g = b.doc) => b._onSnapshot({ ...g });
  return b;
}

test('offering a draw works while Stockfish plays, once per move', async () => {
  const b = makeBot();
  await b.tick();
  assert.deepEqual(b.buildLive().draw, { offeredBy: null, canOffer: true });
  const sent = b.draw('offer');
  await b.tick();
  assert.deepEqual(await sent, { ok: true });
  assert.equal(b.doc.status, 'DRAW_REQ_W');
  assert.deepEqual(b.buildLive().draw, { offeredBy: 'us', canOffer: false });
  b.doc.status = 'JOINED_B'; // declined
  await b.tick();
  assert.match((await b.draw('offer')).error, /move before/);
  b.moveCount.w = 2;
  assert.equal(b.buildLive().draw.canOffer, true);
  b._drawOffers.count = 3;
  assert.match((await b.draw('offer')).error, /3 times/);
});

test('declining puts back the status from before the offer', async () => {
  const b = makeBot({ manual: true });
  await b.tick();
  b.doc.status = 'DRAW_REQ_B';
  await b.tick();
  assert.equal(b.buildLive().draw.offeredBy, 'them');
  const sent = b.draw('decline');
  await b.tick();
  assert.equal((await sent).ok, true);
  assert.equal(b.doc.status, 'JOINED_B');
  assert.equal(b.buildLive().draw.offeredBy, null);
});

test('accepting ends the game as an agreed draw', async () => {
  const b = makeBot();
  assert.equal((await b.draw('accept')).ok, false);
  b.doc.status = 'DRAW_REQ_B';
  await b.tick();
  const sent = b.draw('accept');
  await b.tick();
  assert.equal((await sent).ok, true);
  assert.equal(b.doc.status, 'DRAW');
  assert.equal(b.doc.resultReason, 'DRAW');
  assert.equal(b._gameMetrics.byHand, true);
});

test('an offer never overwrites a game that ended meanwhile', async () => {
  const b = makeBot();
  await b.tick();
  const read = { ...b.doc };
  b.doc = { ...b.doc, status: 'GIVE_UP_B', _ut: '2' };
  const sent = b.draw('offer');
  await b.tick(read);
  assert.equal(b.doc.status, 'GIVE_UP_B');
  await b.tick();
  assert.equal(b.gameFinished, true);
  b._settleIntent({ ok: false, error: 'The game is over' });
  assert.equal((await sent).ok, false);
});

test('resigning works while Stockfish plays', async () => {
  const b = makeBot();
  const sent = b.resign();
  await b.tick();
  assert.equal((await sent).ok, true);
  assert.equal(b.doc.status, 'GIVE_UP_W');
});
