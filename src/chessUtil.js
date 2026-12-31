import { Chess } from 'chess.js';
import { START_FEN } from './config.js';

// Checkmate position indexing: pos = (rank - 1) * 8 + (7 - file)
// e2 -> 11, e4 -> 27, e7 -> 51, e5 -> 35, a7 -> 55, a5 -> 39
export function squareToPos(square) {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]);
  return (rank - 1) * 8 + (7 - file);
}

export function posToSquare(pos) {
  const p = Number(pos);
  const file = 7 - (p % 8);
  const rank = Math.floor(p / 8) + 1;
  return String.fromCharCode(97 + file) + String(rank);
}

export function uciToMove(uci) {
  const s = String(uci || '').trim();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(s)) return null;
  return {
    from: s.slice(0, 2),
    to: s.slice(2, 4),
    promotion: s.length > 4 ? s[4] : undefined,
  };
}

export function moveToUci(move) {
  if (!move) return null;
  return `${move.from}${move.to}${move.promotion || ''}`;
}

export function turnOf(fen) {
  return String(fen || '').split(' ')[1] || 'w';
}

export function normalizeFen(fen) {
  try {
    const c = new Chess(fen);
    return c.fen();
  } catch {
    return null;
  }
}

// Play a UCI move on a FEN. Returns { san, uci, from, to, promotion, color, fen, before, after, captured, flags } or null.
export function playUci(fen, uci) {
  const mv = uciToMove(uci);
  if (!mv) return null;
  try {
    const c = new Chess(fen);
    const res = c.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    if (!res) return null;
    return {
      san: res.san,
      uci: moveToUci(res),
      from: res.from,
      to: res.to,
      promotion: res.promotion || null,
      color: res.color,
      piece: res.piece,
      captured: res.captured || null,
      flags: res.flags,
      before: fen,
      after: c.fen(),
    };
  } catch {
    return null;
  }
}

// Find the legal move between two consecutive FENs. Returns move object (with san) or null.
export function findMoveByFen(fromFen, toFen) {
  if (!fromFen || !toFen || fromFen === toFen) return null;
  let c;
  try { c = new Chess(fromFen); } catch { return null; }
  let target;
  try { target = new Chess(toFen).fen(); } catch { return null; }
  for (const m of c.moves({ verbose: true })) {
    const copy = new Chess(fromFen);
    const res = copy.move({ from: m.from, to: m.to, promotion: m.promotion });
    if (res && copy.fen() === target) {
      return {
        san: res.san,
        uci: moveToUci(res),
        from: res.from,
        to: res.to,
        promotion: res.promotion || null,
        color: res.color,
        piece: res.piece,
        captured: res.captured || null,
        flags: res.flags,
        before: fromFen,
        after: copy.fen(),
      };
    }
  }
  return null;
}

export function legalMoves(fen) {
  try {
    const c = new Chess(fen);
    return c.moves({ verbose: true }).map((m) => ({
      uci: moveToUci(m), san: m.san, from: m.from, to: m.to, promotion: m.promotion || null, flags: m.flags,
    }));
  } catch {
    return [];
  }
}

// Result object from a FEN + optional list of previous FENs for repetition.
// Order matches GameOnlineActivity.Z0 (case 5):
// checkmate -> 50 move -> threefold -> stalemate -> insufficient material.
export function rulesOutcome(fen, previousFens = []) {
  let c;
  try { c = new Chess(fen); } catch { return null; }
  if (c.isCheckmate()) {
    // side to move is mated
    return c.turn() === 'b'
      ? { status: 'FINISHED_W', reason: 'CHECKMATE', winner: 'w' }
      : { status: 'FINISHED_B', reason: 'CHECKMATE', winner: 'b' };
  }
  if (c.isDrawByFiftyMoves()) return { status: 'DRAW', reason: 'FIFTY_MOVES_RULE', winner: null };
  if (isThreefold(fen, previousFens)) return { status: 'DRAW', reason: 'REPETITION', winner: null };
  if (c.isStalemate()) return { status: 'DRAW', reason: 'STALEMATE', winner: null };
  if (c.isInsufficientMaterial()) return { status: 'DRAW', reason: 'INSUFFICIENT_MATERIAL', winner: null };
  return null;
}

// Count how many times the position part of `fen` has occurred in the game (previousFens are FENs after each prior ply).
export function positionOccurrences(fen, previousFens) {
  const key = positionKey(fen);
  let n = 1; // current
  for (const f of previousFens) {
    if (positionKey(f) === key) n++;
  }
  return n;
}

export function isThreefold(fen, previousFens) {
  return positionOccurrences(fen, previousFens) >= 3;
}

export function positionKey(fen) {
  const p = String(fen || '').split(' ');
  // repetition compares piece placement, side to move, castling, and ep square (same as the engine's repetition hash)
  return `${p[0]} ${p[1] || 'w'} ${p[2] || '-'} ${p[3] || '-'}`;
}

export function halfmoveClock(fen) {
  const n = Number(String(fen || '').split(' ')[4]);
  return Number.isFinite(n) ? n : 0;
}

export function fullmoveNumber(fen) {
  const n = Number(String(fen || '').split(' ')[5]);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

export function pliesFromFen(fen) {
  const fm = fullmoveNumber(fen);
  const turn = turnOf(fen);
  return (fm - 1) * 2 + (turn === 'b' ? 1 : 0);
}

export function loserMovesFromFen(fen) {
  return Math.floor(pliesFromFen(fen) / 2);
}

const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

// Material balance from white's perspective.
export function materialBalance(fen) {
  const board = String(fen || '').split(' ')[0] || '';
  let diff = 0;
  for (const ch of board) {
    const lower = ch.toLowerCase();
    if (!(lower in PIECE_VALUES)) continue;
    if (ch === lower) diff -= PIECE_VALUES[lower];
    else diff += PIECE_VALUES[lower];
  }
  return diff;
}

export function materialDiffFor(fen, color) {
  const bal = materialBalance(fen);
  return color === 'w' ? bal : -bal;
}

// Build a chess.js game from start FEN + moves (used for SAN history and threefold).
export function replay(moves = [], startFen = START_FEN) {
  const c = new Chess(startFen);
  const out = [];
  for (const m of moves) {
    try {
      const res = typeof m === 'string'
        ? c.move(uciToMove(m) || m)
        : c.move(typeof m === 'object' && m.from ? { from: m.from, to: m.to, promotion: m.promotion } : m);
      if (res) out.push(res);
    } catch { break; }
  }
  return { chess: c, moves: out };
}

// Track a game's FEN history from snapshots. Every time a new FEN is observed, the move
// that produced it is recovered from the previous FEN and appended.
export class GameTracker {
  constructor(startFen = START_FEN) {
    this.startFen = startFen;
    this.fens = [startFen]; // fens[i] = position after i plies
    this.moves = []; // move objects with san
    this.fen = startFen;
  }

  // Returns { changed, move, previousFen } and keeps history in sync.
  observe(fen) {
    if (!fen || fen === this.fen) return { changed: false, move: null, previousFen: null };
    const move = findMoveByFen(this.fen, fen);
    const previousFen = this.fen;
    if (move) {
      this.moves.push(move);
    } else {
      // Unknown jump (e.g. missed snapshot). Preserve basic continuity for repetition counting.
      this.moves.push(null);
    }
    this.fens.push(fen);
    this.fen = fen;
    return { changed: true, move, previousFen };
  }

  previousFens() {
    // positions after plies 0..n-1 (exclude current); start position counts once at index 0
    return this.fens.slice(0, -1);
  }

  get ply() {
    return Math.max(0, this.fens.length - 1);
  }

  // Pairs for UI: [{n, white:{san,uci,from,to,color,piece,captured,flags,fen}, black:...}].
  // `fen` is the position right after that ply, so the dashboard can replay moves it missed.
  _plyView(i) {
    const m = this.moves[i];
    const fen = this.fens[i + 1] || null;
    if (!m) return fen ? { san: null, uci: null, from: null, to: null, color: i % 2 === 0 ? 'w' : 'b', fen } : null;
    return {
      san: m.san,
      uci: m.uci,
      from: m.from,
      to: m.to,
      promotion: m.promotion || null,
      color: m.color || (i % 2 === 0 ? 'w' : 'b'),
      piece: m.piece || null,
      captured: m.captured || null,
      flags: m.flags || null,
      fen,
    };
  }

  movePairs() {
    const rows = [];
    for (let i = 0; i < this.moves.length; i += 2) {
      rows.push({
        n: i / 2 + 1,
        white: this._plyView(i),
        black: this._plyView(i + 1),
      });
    }
    return rows;
  }

  // Rebuild from a full move list / FEN history if we join mid-game.
  reset(fen, plies = null) {
    this.startFen = fen;
    this.fen = fen;
    this.fens = [fen];
    this.moves = [];
  }
}

export { Chess };
