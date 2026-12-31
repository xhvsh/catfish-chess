import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Bot } from '../src/bot.js';
import { GameTracker, playUci, rulesOutcome } from '../src/chessUtil.js';
import { PATHS } from '../src/config.js';
import { Stockfish } from '../src/stockfish.js';

// Scholar's mate is on the board: Qxf7 mates as move `n`.
const mateAt = (n) => `r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 ${n}`;
const MATE = 'h5f7';

function makeBot({ level = 2600, clock = 50000, answer = {} } = {}) {
  const b = new Bot();
  b.addLog = () => {};
  b.emitState = () => {};
  b.profile = { level };
  b.game = { color: 'w', moveTime: 0 };
  b.clocks = { w: { ms: clock, at: 0, ticking: false }, b: { ms: 50000, at: 0, ticking: false } };
  b.turnStart = { w: null, b: null };
  b.tracker = new GameTracker();
  b.asked = [];
  b._searchEngine = async (fen, opts) => { b.asked.push(opts); return { bestmove: 'h5e5', info: { score: { type: 'cp', value: 900 } }, ...answer }; };
  return b;
}

test('an early checkmate waits, and the search leaves it out', async () => {
  const b = makeBot();
  assert.equal((await b._holdMate(mateAt(10), MATE, 100)).bestmove, 'h5e5'); // Black has made 9 moves
  assert.ok(b.asked[0].only.length > 20);
  assert.ok(!b.asked[0].only.includes(MATE));
  assert.equal(b.searching, false);
});

test('the checkmate is played when it counts or cannot wait', async () => {
  const cases = {
    'ten opponent moves': [{}, mateAt(11), MATE],
    'below 2500': [{ level: 2499 }, mateAt(5), MATE],
    'low clock': [{ clock: 9000 }, mateAt(5), MATE],
    'not a checkmate': [{}, mateAt(5), 'h5e5'],
  };
  for (const [name, [opts, fen, uci]] of Object.entries(cases)) {
    const b = makeBot(opts);
    assert.equal(await b._holdMate(fen, uci, 100), null, name);
    assert.equal(b.asked.length, 0, name);
  }
  for (const score of [{ type: 'cp', value: 100 }, { type: 'mate', value: -3 }, null]) {
    assert.equal(await makeBot({ answer: { info: { score } } })._holdMate(mateAt(5), MATE, 100), null);
  }
});

test('an engine error never costs the checkmate', async () => {
  const b = makeBot();
  b._searchEngine = async () => { throw new Error('gone'); };
  assert.equal(await b._holdMate(mateAt(5), MATE, 100), null);
  assert.equal(b.searching, false);
});

test('Black counts from move 10', async () => {
  const fen = (n) => `rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 ${n + 1}`; // after Qh4#
  const from = (n) => `rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 ${n}`;
  assert.equal(playUci(from(9), 'd8h4').after.split(' ')[0], fen(9).split(' ')[0]);
  const make = () => { const b = makeBot({ answer: { bestmove: 'd7d5' } }); b.game.color = 'b'; return b; };
  assert.equal((await make()._holdMate(from(9), 'd8h4', 100)).bestmove, 'd7d5');
  assert.equal(await make()._holdMate(from(10), 'd8h4', 100), null);
});

test('real Stockfish plays on without the checkmate', { skip: !fs.existsSync(PATHS.engine) }, async () => {
  const engine = new Stockfish({ threads: 1, hash: 16 });
  try {
    const fen = '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 8';
    const first = await engine.search(fen, { movetime: 60, look: 10 });
    assert.equal(rulesOutcome(playUci(fen, first.bestmove).after)?.reason, 'CHECKMATE');
    const b = makeBot();
    b._searchEngine = (f, opts) => engine.search(f, opts);
    const r = await b._holdMate(fen, first.bestmove, 60);
    assert.ok(r, 'still winning');
    assert.equal(rulesOutcome(playUci(fen, r.bestmove).after), null);
  } finally { await engine.stop(); }
});
