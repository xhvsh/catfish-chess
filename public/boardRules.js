// Small chess geometry for the board: who is in check, and where a premove may go.
// Legal moves come from the server. A position here is an object of square to FEN letter.

const at = (sq) => [sq.charCodeAt(0) - 97, sq.charCodeAt(1) - 49];
const name = (f, r) => String.fromCharCode(97 + f, 49 + r);
const isWhite = (p) => p < 'a';

// Does a piece on `from` attack `to`? Without a position nothing stands in the way.
export function attacks(piece, from, to, pos = null) {
  const [f1, r1] = at(from);
  const [f2, r2] = at(to);
  const df = f2 - f1;
  const dr = r2 - r1;
  const a = Math.abs(df);
  const b = Math.abs(dr);
  if (!a && !b) return false;
  switch (piece.toLowerCase()) {
    case 'n': return a * b === 2;
    case 'k': return a <= 1 && b <= 1;
    case 'p': return a === 1 && dr === (isWhite(piece) ? 1 : -1);
    case 'b': if (a !== b) return false; break;
    case 'r': if (a && b) return false; break;
    case 'q': if (a !== b && a && b) return false; break;
    default: return false;
  }
  if (!pos) return true;
  for (let i = 1; i < Math.max(a, b); i++) if (pos[name(f1 + Math.sign(df) * i, r1 + Math.sign(dr) * i)]) return false;
  return true;
}

// Squares of the kings that are in check.
export function checkedKings(pos) {
  const all = Object.entries(pos);
  return all.filter(([, p]) => p === 'k' || p === 'K')
    .filter(([sq, k]) => all.some(([from, p]) => isWhite(p) !== isWhite(k) && attacks(p, from, sq, pos)))
    .map(([sq]) => sq);
}

// Every square a piece could reach once the opponent has moved, so blocked lines count too.
export function premoveSquares(piece, from) {
  const [f, r] = at(from);
  const out = [];
  for (let i = 0; i < 64; i++) {
    const to = name(i % 8, i >> 3);
    if (attacks(piece, from, to)) out.push(to);
  }
  const white = isWhite(piece);
  if (piece.toLowerCase() === 'p') {
    const step = white ? 1 : -1;
    if (r + step >= 0 && r + step <= 7) out.push(name(f, r + step));
    if (r === (white ? 1 : 6)) out.push(name(f, r + 2 * step));
  }
  if (piece.toLowerCase() === 'k' && from === (white ? 'e1' : 'e8')) out.push(name(2, r), name(6, r));
  return out;
}
