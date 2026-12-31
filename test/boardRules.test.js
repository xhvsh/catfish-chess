import test from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../src/chessUtil.js';
import { checkedKings, premoveSquares } from '../public/boardRules.js';

const letter = (p) => (p.color === 'w' ? p.type.toUpperCase() : p.type);
function position(c) {
  const pos = {};
  for (const p of c.board().flat()) if (p) pos[p.square] = letter(p);
  return pos;
}

test('checks and premove squares agree with chess.js over random games', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let checks = 0;
  for (let g = 0; g < 60; g++) {
    const c = new Chess();
    for (let i = 0; i < 160 && !c.isGameOver(); i++) {
      const moves = c.moves({ verbose: true });
      const pos = position(c);
      const kings = checkedKings(pos);
      assert.equal(kings.length, c.inCheck() ? 1 : 0, c.fen());
      if (kings.length) { checks++; assert.equal(pos[kings[0]], c.turn() === 'w' ? 'K' : 'k'); }
      for (const m of moves) assert.ok(premoveSquares(pos[m.from], m.from).includes(m.to), `${m.san} in ${c.fen()}`);
      c.move(moves[rnd(moves.length)]);
    }
  }
  assert.ok(checks > 50);
});
