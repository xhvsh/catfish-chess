import test from 'node:test';
import assert from 'node:assert/strict';
import {
  squareToPos, posToSquare, playUci, findMoveByFen, rulesOutcome, pliesFromFen, loserMovesFromFen,
  materialDiffFor, materialBalance, GameTracker, replay, isThreefold, positionOccurrences, Chess,
} from '../src/chessUtil.js';
import { START_FEN as START_FEN_FOR_TEST } from '../src/config.js';

test('squareToPos matches Checkmate indexing (live-verified vectors)', () => {
  assert.equal(squareToPos('e2'), 11);
  assert.equal(squareToPos('e4'), 27);
  assert.equal(squareToPos('e7'), 51);
  assert.equal(squareToPos('e5'), 35);
  assert.equal(squareToPos('a7'), 55);
  assert.equal(squareToPos('a5'), 39);
  assert.equal(squareToPos('h1'), 0);
  assert.equal(squareToPos('a1'), 7);
  assert.equal(squareToPos('h8'), 56);
  assert.equal(squareToPos('a8'), 63);
});

test('posToSquare round-trips all 64 squares', () => {
  for (const f of 'abcdefgh') {
    for (let r = 1; r <= 8; r++) {
      const sq = `${f}${r}`;
      assert.equal(posToSquare(squareToPos(sq)), sq);
    }
  }
  assert.equal(posToSquare(11), 'e2');
  assert.equal(posToSquare(27), 'e4');
});

test('playUci handles quiet moves, captures and promotions', () => {
  const e4 = playUci(START_FEN_FOR_TEST, 'e2e4');
  assert.equal(e4.san, 'e4');
  assert.equal(e4.color, 'w');
  assert.equal(e4.after, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  assert.equal(playUci(START_FEN_FOR_TEST, 'e2e5'), null);
  assert.equal(playUci(START_FEN_FOR_TEST, 'nonsense'), null);

  const before = '7k/P7/8/8/8/8/8/7K w - - 0 1';
  const promo = playUci(before, 'a7a8q');
  assert.equal(promo.san, 'a8=Q+');
  assert.equal(promo.promotion, 'q');
  assert.equal(promo.captured, null);
  const capPromo = playUci('1r5k/P7/8/8/8/8/8/7K w - - 0 1', 'a7b8q');
  assert.equal(capPromo.san, 'axb8=Q+');
  assert.equal(capPromo.captured, 'r');
  assert.equal(capPromo.promotion, 'q');
});

test('findMoveByFen recovers the move between two FENs', () => {
  const after = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const m = findMoveByFen(START_FEN_FOR_TEST, after);
  assert.equal(m.san, 'e4');
  assert.equal(m.uci, 'e2e4');
  assert.equal(m.color, 'w');
  assert.equal(findMoveByFen(after, after), null);
  assert.equal(findMoveByFen(START_FEN_FOR_TEST, 'not a fen'), null);
  // castle + capture + promotion
  const c1 = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
  const c2 = 'r3k2r/8/8/8/8/8/8/R4RK1 b kq - 1 1';
  assert.equal(findMoveByFen(c1, c2).san, 'O-O');
  const p1 = '7k/P7/8/8/8/8/8/7K w - - 0 1';
  const p2 = 'Q6k/8/8/8/8/8/8/7K b - - 0 1';
  assert.equal(findMoveByFen(p1, p2).san, 'a8=Q+');
  assert.equal(findMoveByFen(p1, p2).uci, 'a7a8q');
});

test('rulesOutcome: checkmate for both colours', () => {
  // Fool's mate (white is mated)
  const fools = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
  assert.deepEqual(rulesOutcome(fools), { status: 'FINISHED_B', reason: 'CHECKMATE', winner: 'b' });
  // Scholar's mate (black is mated)
  const scholars = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4';
  assert.deepEqual(rulesOutcome(scholars), { status: 'FINISHED_W', reason: 'CHECKMATE', winner: 'w' });
  // Check but not mate
  const check = 'rnb1kbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
  assert.equal(rulesOutcome(check), null);
});

test('rulesOutcome: draw rules and ordering', () => {
  assert.deepEqual(
    rulesOutcome('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'),
    { status: 'DRAW', reason: 'STALEMATE', winner: null },
  );
  assert.deepEqual(
    rulesOutcome('8/8/8/4k3/8/8/8/4K3 w - - 0 1'),
    { status: 'DRAW', reason: 'INSUFFICIENT_MATERIAL', winner: null },
  );
  assert.equal(rulesOutcome('8/8/8/4k3/8/8/4B3/4K3 w - - 0 1').reason, 'INSUFFICIENT_MATERIAL');
  assert.equal(rulesOutcome('8/8/8/4k3/8/8/4N3/4K3 w - - 0 1').reason, 'INSUFFICIENT_MATERIAL');
  assert.equal(rulesOutcome('8/8/8/4k3/8/8/4Q3/4K3 w - - 0 1'), null);
  // fifty-move rule on the 100th halfmove
  assert.deepEqual(
    rulesOutcome('8/8/8/4k3/8/8/R7/4K3 w - - 100 80'),
    { status: 'DRAW', reason: 'FIFTY_MOVES_RULE', winner: null },
  );
  assert.equal(rulesOutcome('8/8/8/4k3/8/8/R7/4K3 w - - 99 80'), null);
  // checkmate takes precedence over the fifty-move counter
  const mated100 = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 100 60';
  assert.equal(rulesOutcome(mated100).reason, 'CHECKMATE');
  // stalemate takes precedence over insufficient material
  const staleInsufficient = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
  assert.equal(rulesOutcome(staleInsufficient).reason, 'STALEMATE');
});

test('threefold repetition detection', () => {
  const tracker = new GameTracker();
  for (const uci of ['g1f3', 'g8f6', 'f3g1', 'f6g8']) tracker.observe(playUci(tracker.fen, uci).after);
  // position after 4 plies appeared twice (start + now)
  assert.equal(positionOccurrences(tracker.fen, tracker.previousFens()), 2);
  assert.equal(isThreefold(tracker.fen, tracker.previousFens()), false);
  assert.equal(rulesOutcome(tracker.fen, tracker.previousFens()), null);
  for (const uci of ['g1f3', 'g8f6', 'f3g1', 'f6g8']) tracker.observe(playUci(tracker.fen, uci).after);
  assert.equal(positionOccurrences(tracker.fen, tracker.previousFens()), 3);
  assert.deepEqual(rulesOutcome(tracker.fen, tracker.previousFens()), { status: 'DRAW', reason: 'REPETITION', winner: null });
  // A different second occurrence (king/rook moved out and back) also counts by position key.
  const t2 = new GameTracker();
  for (const uci of ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f3g1', 'c6b8', 'g1f3', 'b8c6', 'f3g1', 'c6b8']) {
    t2.observe(playUci(t2.fen, uci).after);
  }
  // Position after 1.e4 e5 occurred after plies 2, 6 and 10.
  assert.equal(positionOccurrences(t2.fen, t2.previousFens()), 3);
  assert.equal(rulesOutcome(t2.fen, t2.previousFens()).reason, 'REPETITION');
});

test('plies and move counters from FEN', () => {
  assert.equal(pliesFromFen(START_FEN_FOR_TEST), 0);
  assert.equal(pliesFromFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'), 1);
  assert.equal(pliesFromFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'), 2);
  assert.equal(pliesFromFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'), 3);
  assert.equal(pliesFromFen('8/8/8/4k3/8/8/8/4K3 b - - 0 40'), 79);
  assert.equal(loserMovesFromFen(START_FEN_FOR_TEST), 0);
  assert.equal(loserMovesFromFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'), 1);
  assert.equal(loserMovesFromFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'), 1);
  assert.equal(loserMovesFromFen('8/8/8/4k3/8/8/8/4K3 b - - 0 40'), 39);
});

test('material balance / diff', () => {
  assert.equal(materialBalance(START_FEN_FOR_TEST), 0);
  const after = replay(['e2e4', 'd7d5', 'e4d5']).chess.fen();
  assert.equal(materialBalance(after), 1);
  assert.equal(materialDiffFor(after, 'w'), 1);
  assert.equal(materialDiffFor(after, 'b'), -1);
  const q = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNB1KBNR w KQkq - 1 3';
  // black queen on h4 (+9 for black), white queen missing, no captures -> white -9
  assert.equal(materialDiffFor(q, 'w'), -9);
  assert.equal(materialDiffFor(q, 'b'), 9);
});

test('GameTracker observes moves and builds SAN pairs', () => {
  const t = new GameTracker();
  assert.equal(t.ply, 0);
  assert.equal(t.observe(START_FEN_FOR_TEST).changed, false);
  const m1 = playUci(t.fen, 'e2e4');
  t.observe(m1.after);
  const m2 = playUci(t.fen, 'e7e5');
  t.observe(m2.after);
  const m3 = playUci(t.fen, 'g1f3');
  t.observe(m3.after);
  assert.equal(t.ply, 3);
  const pairs = t.movePairs();
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].n, 1);
  assert.equal(pairs[1].n, 2);
  assert.equal(pairs[1].black, null);
  const flat = [pairs[0].white, pairs[0].black, pairs[1].white];
  assert.deepEqual(flat.map((m) => m.san), ['e4', 'e5', 'Nf3']);
  assert.deepEqual(flat.map((m) => m.uci), ['e2e4', 'e7e5', 'g1f3']);
  assert.deepEqual(flat.map((m) => [m.from, m.to]), [['e2', 'e4'], ['e7', 'e5'], ['g1', 'f3']]);
  assert.deepEqual(flat.map((m) => m.color), ['w', 'b', 'w']);
  assert.deepEqual(flat.map((m) => m.piece), ['p', 'p', 'n']);
  assert.deepEqual(flat.map((m) => m.fen), [m1.after, m2.after, m3.after]);
  assert.equal(flat[0].captured, null);
  assert.deepEqual(flat[0].flags.split(''), ['b']);
  assert.equal(t.previousFens().length, 3); // fens after plies 0,1,2
  assert.equal(t.fens[0], START_FEN_FOR_TEST);

  // A capture records the captured piece and still carries the position after the ply.
  const c = new GameTracker();
  c.observe(playUci(c.fen, 'e2e4').after);
  c.observe(playUci(c.fen, 'd7d5').after);
  const capMove = playUci(c.fen, 'e4d5');
  c.observe(capMove.after);
  const cap = c.movePairs()[1].white;
  assert.equal(cap.san, 'exd5');
  assert.equal(cap.captured, 'p');
  assert.equal(cap.from, 'e4');
  assert.equal(cap.to, 'd5');
  assert.equal(cap.fen, capMove.after);
});

test('chess.js sanity: replay returns SAN list', () => {
  const r = replay(['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5']);
  assert.deepEqual(r.moves.map((m) => m.san), ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5']);
  assert.ok(r.chess instanceof Chess);
});
