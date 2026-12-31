// Plays back a finished game in its window: buttons, arrow keys, or a click on a move.

import { checkedKings } from '/boardRules.js';
import { moveSound } from '/sounds.js';

const STEP_MS = 800;
const icon = (d) => `<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="${d}"/></svg>`;
const PLAY = icon('M8 5.500v13l10.500-6.500z');
const PAUSE = icon('M8.500 6v12M15.500 6v12');
const BUTTONS = [
  ['first', 'First position', icon('M7 6v12M17 6l-6 6 6 6')],
  ['back', 'Previous move', icon('M14.500 6l-6 6 6 6')],
  ['play', 'Play', PLAY],
  ['next', 'Next move', icon('M9.500 6l6 6-6 6')],
  ['last', 'Last position', icon('M17 6v12M7 6l6 6-6 6')],
];

const still = matchMedia('(prefers-reduced-motion: reduce)');
const lettersOf = (board) => Object.fromEntries([...board.querySelectorAll('.piece')].map((el) => {
  const p = el.dataset.p;
  return [el.parentNode.dataset.sq, el.classList.contains('w') ? p.toUpperCase() : p];
}));

// `draw(fen)` gives the squares of a position. Returns null when the game cannot be played back.
export async function openReplay({ uid, gameId, color, board, bar, list, draw }) {
  let data;
  try {
    const r = await fetch(`/api/replay?uid=${encodeURIComponent(uid)}&gameId=${encodeURIComponent(gameId)}`);
    data = await r.json();
    if (!r.ok) return null;
  } catch { return null; }
  // The window can be closed, or show another game by now.
  if (!board.isConnected || !data.plies?.length) return null;
  const { plies } = data;
  let at = plies.length;
  let timer = null;

  bar.innerHTML = BUTTONS.map(([k, label, svg]) => `<button type="button" class="btn ghost" data-go="${k}" aria-label="${label}">${svg}</button>`).join('');
  bar.hidden = false;
  list.className = 'moves detail-moves';
  list.innerHTML = plies.map((m, i) => (i % 2 ? '' : `<span class="mv-num">${i / 2 + 1}.</span>`) +
    `<button type="button" class="mv ${m.color === color ? 'us' : 'opp'}" data-ply="${i + 1}">${m.san}</button>`).join('') +
    (data.whole ? '' : '<span class="mv-empty">The rest was not recorded</span>');

  const square = (sq) => board.querySelector(`[data-sq="${sq}"]`);
  function slide(from, to) {
    const a = square(from);
    const b = square(to);
    const piece = b?.querySelector('.piece');
    if (!a || !piece || still.matches) return;
    const p = a.getBoundingClientRect();
    const q = b.getBoundingClientRect();
    b.classList.add('moved');
    piece.animate([{ transform: `translate(${p.left - q.left}px, ${p.top - q.top}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  }

  function show(to) {
    const was = at;
    at = Math.max(0, Math.min(plies.length, to));
    const last = plies[at - 1];
    board.innerHTML = draw(last ? last.fen : data.start);
    for (const sq of last ? [last.from, last.to] : []) square(sq).classList.add('last', last.color === color ? 'us' : 'opp');
    for (const sq of checkedKings(lettersOf(board))) square(sq).classList.add('check');
    // One step slides the piece, also backwards. Castling moves the rook as well.
    if (Math.abs(at - was) === 1) {
      const m = plies[Math.max(at, was) - 1];
      moveSound(at > was ? m.san : '', null, { mine: m.color === color });
      const steps = [[m.from, m.to]];
      if (m.san.startsWith('O-O')) {
        const [h, r] = [m.from[1], m.san.startsWith('O-O-O') ? 'ad' : 'hf'];
        steps.push([r[0] + h, r[1] + h]);
      }
      for (const [from, end] of steps) { if (at > was) slide(from, end); else slide(end, from); }
    }
    for (const b of list.querySelectorAll('.last')) { b.classList.remove('last'); b.removeAttribute('aria-current'); }
    const now = list.querySelector(`[data-ply="${at}"]`);
    if (now) {
      now.classList.add('last');
      now.setAttribute('aria-current', 'true');
      const top = now.offsetTop - list.offsetTop;
      if (top < list.scrollTop + 28 || top > list.scrollTop + list.clientHeight - 56) list.scrollTop = top - list.clientHeight / 2;
    } else list.scrollTop = 0;
    const button = (k) => bar.querySelector(`[data-go="${k}"]`);
    // Not disabled while it has the focus: the keyboard would lose its place.
    for (const k of ['first', 'back']) button(k).setAttribute('aria-disabled', String(at === 0));
    for (const k of ['next', 'last']) button(k).setAttribute('aria-disabled', String(at === plies.length));
  }

  function stop() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
    const b = bar.querySelector('[data-go="play"]');
    b.innerHTML = PLAY;
    b.setAttribute('aria-label', 'Play');
  }
  function play() {
    if (timer !== null) { stop(); return; }
    if (at === plies.length) show(0);
    const b = bar.querySelector('[data-go="play"]');
    b.innerHTML = PAUSE;
    b.setAttribute('aria-label', 'Pause');
    timer = setInterval(() => {
      if (!board.isConnected) { stop(); return; }
      show(at + 1);
      if (at === plies.length) stop();
    }, STEP_MS);
  }
  function go(k) {
    if (k === 'play') { play(); return; }
    stop();
    show(k === 'first' ? 0 : k === 'last' ? plies.length : at + (k === 'next' ? 1 : -1));
  }

  bar.addEventListener('click', (e) => { const k = e.target.closest('[data-go]')?.dataset.go; if (k) go(k); });
  list.addEventListener('click', (e) => {
    const n = e.target.closest('[data-ply]')?.dataset.ply;
    if (n) { stop(); show(Number(n)); }
  });
  show(at);
  return { go, stop, fen: () => plies[at - 1]?.fen || data.start };
}
