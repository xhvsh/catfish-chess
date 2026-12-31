import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.js';
import { GameTracker, playUci } from '../src/chessUtil.js';
import { START_FEN } from '../src/config.js';

// A game as white with 1. e4 played, where every search waits until the test lets it finish.
function makeBot() {
  const b = new Bot();
  b.uid = 'ME';
  b.addLog = () => {};
  b._saveSettings = () => {};
  b.emitState = () => {};
  const e4 = playUci(START_FEN, 'e2e4').after;
  b.game = { id: 'g1', color: 'w', gameTime: 180, moveTime: 0, createdTs: b.serverNow(), startedAt: b.serverNow(), white: {}, black: {}, greeted: true };
  b.tracker = new GameTracker(START_FEN);
  b.tracker.observe(e4);
  b.joined = true;
  b._initClocksFromDoc({}, e4);
  b.db = { patchDoc: async () => ({ ok: true }) };
  b.engineInfo.ready = true;
  b.engine = {};
  b.lastEval = { type: 'cp', value: 80, cp: 80 };
  b.lastSearchView = { fen: START_FEN, turn: 'w', bestmove: 'e2e4', moves: ['e2e4'] };
  b.finish = null;
  b._searchEngine = () => new Promise((resolve) => { b.finish = resolve; });
  b.reply = playUci(e4, 'e7e5').after;
  return b;
}

for (const [name, info, after] of [
  ['the new score replaces it', { score: { type: 'cp', value: 35 }, pv: ['g1f3'] }, 35],
  ['a search without a score keeps it', null, 80],
]) {
  test(`the score stays up after an opponent move, then ${name}`, async () => {
    const b = makeBot();
    const step = b._onSnapshot({ id: 'g1', status: 'JOINED_B', gameFEN: b.reply });
    while (!b.finish) await new Promise((r) => setTimeout(r, 1));
    assert.equal(b.buildLive().eval.value, 80); // still thinking
    assert.equal(b.buildLive().search.bestmove, 'e2e4');
    b.finish({ bestmove: 'g1f3', info });
    await step;
    assert.equal(b.buildLive().eval.value, after);
    assert.equal(b.buildLive().search.bestmove, 'g1f3');
  });
}
