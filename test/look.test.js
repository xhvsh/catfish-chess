import test from 'node:test';
import assert from 'node:assert/strict';
import { Stockfish } from '../src/stockfish.js';

// An engine that answers from a script, one entry per "go".
function scripted(answers) {
  const engine = new Stockfish();
  const sent = [];
  engine.ensure = async () => {};
  engine._send = (cmd) => {
    sent.push(cmd);
    if (cmd.startsWith('go ')) setImmediate(() => engine._onData(`${answers.shift().join('\n')}\n`));
  };
  return { engine, sent };
}
const FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

test('look: several moves come first, then one line gets the rest of the time', async () => {
  const { engine, sent } = scripted([
    ['info depth 8 multipv 1 score cp 30 pv d2d4 d7d5', 'info depth 8 multipv 2 score cp 28 pv e2e4 e7e5', 'info depth 8 multipv 3 score cp 20 pv g1f3', 'bestmove d2d4'],
    ['info depth 20 multipv 1 score cp 35 pv e2e4 e7e5 g1f3', 'bestmove e2e4 ponder e7e5'],
  ]);
  let seen = null;
  const r = await engine.search(FEN, { movetime: 100, look: 15, onMoves: (m) => { seen = m; } });
  assert.deepEqual(seen, ['d2d4', 'e2e4', 'g1f3']);
  assert.deepEqual(r.moves, ['e2e4', 'd2d4', 'g1f3']);
  assert.equal(r.bestmove, 'e2e4');
  assert.equal(r.info.depth, 20);
  assert.deepEqual(sent.filter((c) => /^go|MultiPV/.test(c)), ['setoption name MultiPV value 4', 'go movetime 15', 'setoption name MultiPV value 1', 'go movetime 85']);
});

test('look: without it there is one plain search', async () => {
  const { engine, sent } = scripted([['info depth 5 score cp 10 pv e2e4', 'bestmove e2e4']]);
  const r = await engine.search(FEN, { movetime: 50 });
  assert.deepEqual(r.moves, ['e2e4']);
  assert.deepEqual(sent.filter((c) => /^go|MultiPV/.test(c)), ['go movetime 50']);
});
