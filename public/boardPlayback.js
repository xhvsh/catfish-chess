// What the live board shows. In real time it always follows the game at once. Otherwise every move
// stays on the board long enough to be seen, so in a fast game the board runs a little behind.

export const BOARD_DWELL = Object.freeze({
  opp: 1000,  // ms a move of the opponent stays before the next one
  us: 600,    // ms a move of ours stays before the next one
});
// The board never runs further behind than this. More new moves than this at once are shown without a slide.
export const MAX_BEHIND = 3;

// live.moves is [{ n, white, black }] with each move carrying san/uci/from/to/fen.
// Flatten it to one descriptor per ply (null for an unknown ply); the colour comes from the
// white/black slot so it is always known. `i` is the 0-based ply index.
export function flattenPlies(moves) {
  const out = [];
  for (const row of moves || []) {
    for (const [slot, color] of [['white', 'w'], ['black', 'b']]) {
      const e = row?.[slot];
      if (!e) { out.push(null); continue; }
      const uci = e.uci || '';
      out.push({
        i: out.length,
        color,
        san: e.san || null,
        uci: uci || null,
        from: e.from || (uci.length >= 4 ? uci.slice(0, 2) : null),
        to: e.to || (uci.length >= 4 ? uci.slice(2, 4) : null),
        promotion: e.promotion || (uci.length > 4 ? uci[4] : null),
        piece: e.piece || null,
        captured: e.captured || null,
        flags: e.flags || null,
        fen: e.fen || null,
      });
    }
  }
  return out;
}

export class BoardPlayback {
  constructor({
    onChange = () => {},  // a held move came onto the board
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = () => Date.now(),
  } = {}) {
    Object.assign(this, { onChange, setTimer, clearTimer, now });
    this.realTime = false;
    this.timer = null;
    this._reset();
  }

  _reset() {
    this._stop();
    this.gameId = null;
    this.plies = [];
    this.ply = 0;          // number of plies on the board
    this.count = 0;        // number of plies in the game
    this.fen = null;       // position on the board
    this.lastMove = null;  // descriptor of the last ply on the board
    this.usColor = 'w';
    this.holdUntil = 0;    // earliest time the next move may replace the shown one
    this.revealSeq = 0;    // goes up with every move that should slide (0 = nothing to animate)
  }

  _stop() {
    if (this.timer != null) this.clearTimer(this.timer);
    this.timer = null;
  }

  get view() {
    return { gameId: this.gameId, fen: this.fen, lastMove: this.lastMove, ply: this.ply, revealSeq: this.revealSeq };
  }

  // The opponent's latest move on the board.
  opponentLastMove() {
    return this.plies.slice(0, this.ply).findLast((p) => p && p.color !== this.usColor) || null;
  }

  _step() {
    this.lastMove = this.plies[this.ply++];
    this.fen = this.lastMove.fen;
    this.revealSeq++;
    this.holdUntil = this.now() + (this.lastMove.color === this.usColor ? BOARD_DWELL.us : BOARD_DWELL.opp);
  }

  // Puts the next move on the board once the shown one has had its time.
  _wait() {
    this._stop();
    if (this.ply >= this.count) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this._step();
      this._wait();
      this.onChange();
    }, Math.max(0, this.holdUntil - this.now()));
  }

  // Feed the latest live snapshot. Calling it again with the same one is harmless.
  sync(live) {
    if (!live?.id) { this._reset(); return; }
    const count = Number(live.moveCount || 0);
    const known = live.id === this.gameId;
    // A snapshot from before the newest move that arrives late.
    if (known && count < this.count) return;
    if (!known) this._reset();
    this.gameId = live.id;
    this.usColor = live.color === 'b' ? 'b' : 'w';
    if (!known || count > this.count) this.plies = flattenPlies(live.moves);
    this.count = count;

    const behind = count - this.ply;
    const from = Math.max(this.ply, count - MAX_BEHIND);
    // A finished game shows its last position together with the result.
    const hold = known && !this.realTime && live.active && behind > 0
      && this.plies.slice(Math.max(0, from - 1), count).every((p) => p?.fen);
    if (hold) {
      if (from > this.ply) {
        this.ply = from;
        this.lastMove = this.plies[from - 1];
        this.fen = this.lastMove.fen;
        this.holdUntil = 0;
      }
      if (this.now() >= this.holdUntil) this._step();
      this._wait();
      return;
    }
    this._stop();
    this.ply = count;
    this.lastMove = (count > 0 ? this.plies[count - 1] : null) || live.lastMove || null;
    this.fen = live.fen || this.lastMove?.fen || null;
    if (known && behind > 0) {
      this.holdUntil = this.now() + (this.lastMove?.color === this.usColor ? BOARD_DWELL.us : BOARD_DWELL.opp);
      if (behind <= MAX_BEHIND) this.revealSeq++;
    }
  }
}
