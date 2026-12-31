import test from 'node:test';
import assert from 'node:assert/strict';
import { BoardPlayback, BOARD_DWELL, flattenPlies } from '../public/boardPlayback.js';

// One move as the server sends it inside live.moves pairs.
function entry(color, san, from, to, fen, extra = {}) {
  return { san, uci: `${from}${to}`, from, to, color, piece: 'p', captured: null, flags: 'b', fen, ...extra };
}

function pairsFrom(entries) {
  const rows = [];
  entries.forEach((e, i) => {
    const r = Math.floor(i / 2);
    if (!rows[r]) rows[r] = { n: r + 1, white: null, black: null };
    rows[r][i % 2 === 0 ? 'white' : 'black'] = e;
  });
  return rows;
}

// Snapshot shaped like /api/state live for the board playback.
function snap(entries, { id = 'g1', color = 'w', active = true, count = entries.length, fen } = {}) {
  const last = entries[count - 1] || null;
  return {
    id, color, active,
    moves: pairsFrom(entries),
    moveCount: count,
    fen: fen ?? (last ? last.fen : 'FEN0'),
    lastMove: last,
  };
}

test('flattenPlies reads colour from the slot and keeps from/to/fen for replay', () => {
  const entries = [
    entry('w', 'e4', 'e2', 'e4', 'F1', { piece: 'p' }),
    entry('w', 'e5', 'e7', 'e5', 'F2'), // wrong colour field: slot must win
    { san: 'Nf3', uci: 'g1f3', fen: 'F3' }, // no from/to/colour: derived from uci and slot
    { san: null, uci: null, fen: 'F4' },
  ];
  const flat = flattenPlies(pairsFrom(entries));
  assert.equal(flat.length, 4);
  assert.deepEqual(flat.map((p) => (p ? p.i : null)), [0, 1, 2, 3]);
  assert.deepEqual(flat.map((p) => p.color), ['w', 'b', 'w', 'b']);
  assert.equal(flat[0].san, 'e4');
  assert.equal(flat[1].san, 'e5');
  assert.equal(flat[1].from, 'e7');
  assert.equal(flat[1].to, 'e5');
  assert.equal(flat[2].from, 'g1');
  assert.equal(flat[2].to, 'f3');
  assert.equal(flat[2].fen, 'F3');
  assert.equal(flat[3].san, null);
  assert.equal(flat[3].fen, 'F4');
  assert.deepEqual(flat.map((p) => p.fen), ['F1', 'F2', 'F3', 'F4']);
  // trailing empty black slot stays null; empty input is empty output
  const one = flattenPlies(pairsFrom([entry('w', 'e4', 'e2', 'e4', 'F1')]));
  assert.equal(one.length, 2);
  assert.equal(one[1], null);
  assert.deepEqual(flattenPlies([]), []);
  assert.deepEqual(flattenPlies(null), []);
  // uci promotion fallback
  const promo = flattenPlies(pairsFrom([{ san: 'e8=Q', uci: 'e7e8q', fen: 'F9' }]))[0];
  assert.equal(promo.promotion, 'q');
  assert.equal(promo.from, 'e7');
  assert.equal(promo.to, 'e8');
});

// A playback with a clock of its own.
function makePlayback() {
  let now = 0;
  let timer = null;
  let changes = 0;
  const pb = new BoardPlayback({
    now: () => now,
    setTimer: (fn, ms) => (timer = { fn, at: now + ms }),
    clearTimer: () => { timer = null; },
    onChange: () => { changes++; },
  });
  const advance = (ms) => {
    const end = now + ms;
    while (timer && timer.at <= end) { const t = timer; timer = null; now = t.at; t.fn(); }
    now = end;
  };
  return { pb, advance, waiting: () => !!timer, changes: () => changes };
}

const e4 = entry('w', 'e4', 'e2', 'e4', 'F1');
const e5 = entry('b', 'e5', 'e7', 'e5', 'F2');
const nf3 = entry('w', 'Nf3', 'g1', 'f3', 'F3');
const nc6 = entry('b', 'Nc6', 'b8', 'c6', 'F4');

test('real time: shows every move with the snapshot that brings it', () => {
  const pb = new BoardPlayback();
  pb.realTime = true;
  pb.sync(snap([], { fen: 'F0' }));
  assert.deepEqual(pb.view, { gameId: 'g1', fen: 'F0', lastMove: null, ply: 0, revealSeq: 0 });
  assert.equal(pb.opponentLastMove(), null);
  [e4, e5, nf3, nc6].forEach((move, i, all) => {
    pb.sync(snap(all.slice(0, i + 1)));
    assert.equal(pb.view.ply, i + 1);
    assert.equal(pb.view.fen, move.fen);
    assert.equal(pb.view.lastMove.san, move.san);
    assert.equal(pb.view.revealSeq, i + 1);
  });
  // The same snapshot again changes nothing, an older one that comes late does not go back.
  const { view } = pb;
  pb.sync(snap([e4, e5, nf3, nc6]));
  pb.sync(snap([e4, e5]));
  assert.deepEqual(pb.view, view);
});

test('real time: goes straight to the newest of several moves', () => {
  const pb = new BoardPlayback();
  pb.realTime = true;
  pb.sync(snap([e4]));
  // The opponent's move and the reply in one snapshot, and the game ends with it.
  pb.sync(snap([e4, e5, nf3], { active: false }));
  assert.equal(pb.view.ply, 3);
  assert.equal(pb.view.fen, 'F3');
  assert.equal(pb.view.lastMove.san, 'Nf3');
  assert.equal(pb.view.revealSeq, 1);
  assert.equal(pb.opponentLastMove().san, 'e5');
  // Many moves at once: no slide.
  const many = Array.from({ length: 10 }, (_, i) => entry(i % 2 ? 'b' : 'w', `m${i}`, 'a1', 'a2', `M${i}`));
  pb.sync(snap(many));
  assert.equal(pb.view.ply, 10);
  assert.equal(pb.view.fen, 'M9');
  assert.equal(pb.view.revealSeq, 1);
});

test('slowed down: every move stays long enough to see', () => {
  const { pb, advance, waiting, changes } = makePlayback();
  pb.sync(snap([], { fen: 'F0' }));
  pb.sync(snap([e4]));
  assert.equal(pb.view.ply, 1, 'a move with nothing before it shows at once');
  advance(100);
  pb.sync(snap([e4, e5]));
  pb.sync(snap([e4, e5, nf3]));
  assert.equal(pb.view.ply, 1);
  advance(BOARD_DWELL.us - 101);
  assert.equal(pb.view.ply, 1);
  advance(1);
  assert.equal(pb.view.ply, 2);
  assert.equal(pb.view.fen, 'F2');
  pb.sync(snap([e4, e5, nf3])); // the same snapshot does not make it wait longer
  advance(BOARD_DWELL.opp - 1);
  assert.equal(pb.view.ply, 2);
  advance(1);
  assert.equal(pb.view.ply, 3);
  assert.equal(pb.view.revealSeq, 3);
  assert.equal(changes(), 2);
  assert.equal(waiting(), false);
});

test('slowed down: the board never runs more than three moves behind', () => {
  const { pb, advance } = makePlayback();
  const many = Array.from({ length: 10 }, (_, i) => entry(i % 2 ? 'b' : 'w', `m${i}`, 'a1', 'a2', `M${i}`));
  pb.sync(snap([], { fen: 'F0' }));
  pb.sync(snap(many));
  assert.equal(pb.view.ply, 8);
  assert.equal(pb.view.fen, 'M7');
  advance(5000);
  assert.equal(pb.view.ply, 10);
});

test('slowed down: the end of the game and real time both catch up at once', () => {
  for (const finish of ['end', 'switch']) {
    const { pb, advance, waiting } = makePlayback();
    pb.sync(snap([e4]));
    pb.sync(snap([e4, e5]));
    pb.sync(snap([e4, e5, nf3]));
    assert.equal(pb.view.ply, 2);
    if (finish === 'switch') pb.realTime = true;
    pb.sync(snap([e4, e5, nf3], { active: finish === 'switch' }));
    assert.equal(pb.view.fen, 'F3');
    assert.equal(waiting(), false);
    advance(5000);
    assert.equal(pb.view.ply, 3);
  }
});

test('BoardPlayback handles missing positions, new games and playing as Black', () => {
  const pb = new BoardPlayback();
  pb.realTime = true;
  pb.sync(snap([], { color: 'b', fen: 'F0' }));
  pb.sync(snap([e4, e5], { color: 'b' }));
  assert.equal(pb.opponentLastMove().san, 'e4', 'our reply does not hide the opponent move');
  const noFen = { san: 'Nf3', uci: 'g1f3', from: 'g1', to: 'f3', color: 'w' };
  pb.sync(snap([e4, e5, noFen], { color: 'b', fen: 'F3LIVE' }));
  assert.equal(pb.view.fen, 'F3LIVE');
  assert.equal(pb.view.lastMove.san, 'Nf3');
  // The first look at a game shows where it stands, without a slide.
  pb.sync(snap([e4, e5, nf3, nc6], { id: 'g2' }));
  assert.equal(pb.view.gameId, 'g2');
  assert.equal(pb.view.ply, 4);
  assert.equal(pb.view.revealSeq, 0);
  pb.sync(null);
  assert.deepEqual(pb.view, { gameId: null, fen: null, lastMove: null, ply: 0, revealSeq: 0 });
});
