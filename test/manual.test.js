import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot, mergeSettings } from '../src/bot.js';
import { GameTracker, playUci } from '../src/chessUtil.js';
import { START_FEN } from '../src/config.js';

// A bot in the middle of a game as white, with the network and disk replaced.
function makeBot({ manual = true } = {}) {
  const b = new Bot();
  b.uid = 'ME';
  b._saveSettings = () => {};
  b.emitState = () => {};
  b.settings.manual = manual;
  b.settings.engine.analysisMs = 100;
  b.game = { id: 'g1', color: 'w', gameTime: 180, moveTime: 0, createdTs: b.serverNow(), startedAt: b.serverNow(), white: {}, black: {} };
  b.tracker = new GameTracker(START_FEN);
  b.joined = true;
  b._initClocksFromDoc({}, START_FEN);
  b.patches = [];
  b.db = { patchDoc: async (coll, id, fields) => { b.patches.push(fields); return { ok: true }; } };
  b.searches = 0;
  b.engine = { search: async () => { b.searches++; return { bestmove: 'd2d4', info: null }; } };
  b.engineInfo.ready = true;
  b.doc = (fen = b.tracker.fen) => ({ id: 'g1', status: 'JOINED_W', gameFEN: fen });
  return b;
}

test('manual mode analyses, but only the person moves', async () => {
  const b = makeBot();
  await b._onSnapshot(b.doc());
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(b.searches, 1);
  assert.equal(b.lastSearchView.chosenSan, 'd4');
  assert.equal(b.lastSearchView.preview, false);
  assert.equal(b.patches.length, 0);
  const live = b.buildLive();
  assert.equal(live.manual, true);
  assert.equal(live.legal.length, 20);
});

test('a manual move is sent by the game loop, then the turn of the opponent is analysed', async () => {
  const b = makeBot();
  const sent = b.playManual('e2e4', START_FEN);
  assert.equal(b.patches.length, 0);
  await b._onSnapshot(b.doc());
  assert.deepEqual(await sent, { ok: true, san: 'e4' });
  assert.equal(b.patches.length, 1);
  assert.equal(b.patches[0].gameFEN, playUci(START_FEN, 'e2e4').after);
  await b._onSnapshot(b.doc());
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(b.searches, 1);
  assert.equal(b.lastSearchView.preview, true);
  assert.equal(b.patches.length, 1);
  assert.deepEqual(b.buildLive().legal, []);
  assert.equal((await b.playManual('e7e5')).ok, false);
});

test('illegal, stale and double moves are refused', async () => {
  const b = makeBot();
  assert.equal((await b.playManual('e2e5')).ok, false);
  assert.equal((await b.playManual(null)).ok, false);
  assert.equal((await b.playManual('e2e4', 'another position')).ok, false);
  const first = b.playManual('e2e4');
  assert.equal((await b.playManual('d2d4')).ok, false);
  await b._onSnapshot(b.doc());
  assert.equal((await first).ok, true);
  assert.equal(b.patches.length, 1);
});

test('a failed write is reported and can be tried again', async () => {
  const b = makeBot();
  const good = b.db.patchDoc;
  b.db.patchDoc = async () => ({ ok: false, status: 500 });
  const first = b.playManual('e2e4');
  await b._onSnapshot(b.doc());
  assert.equal((await first).ok, false);
  b.db.patchDoc = good;
  const again = b.playManual('e2e4');
  await b._onSnapshot(b.doc());
  assert.equal((await again).ok, true);
});

test('resigning works on the turn of the opponent and names the side that resigns', async () => {
  const b = makeBot();
  const move = b.playManual('e2e4');
  await b._onSnapshot(b.doc());
  await move;
  const r = b.resign();
  await b._onSnapshot(b.doc());
  assert.equal((await r).ok, true);
  assert.equal(b.patches.at(-1).status, 'GIVE_UP_W');
  assert.equal(b.patches.at(-1).resultReason, 'GIVE_UP');
});

test('taking over during a search throws the engine move away, handing back lets it play', async () => {
  const b = makeBot({ manual: false });
  b.settings.autoQueue = true;
  b.engine.search = async () => { b.setManual(true); return { bestmove: 'd2d4', info: null }; };
  await b._onSnapshot(b.doc());
  assert.equal(b.patches.length, 0);
  assert.equal(b.settings.autoQueue, true); // a switch of its own

  b.engine.search = async () => ({ bestmove: 'd2d4', info: null });
  b.setManual(false);
  assert.equal(b.settings.autoQueue, true);
  await b._onSnapshot(b.doc());
  assert.equal(b.patches.length, 1);
});

test('manual moves are refused while Stockfish plays, and the setting is kept per account', async () => {
  const b = makeBot({ manual: false });
  assert.equal((await b.playManual('e2e4')).ok, false);
  assert.equal(mergeSettings({}, { manual: true }).manual, true);
  assert.equal(mergeSettings({ manual: true }).manual, false);
});
