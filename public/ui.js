// Dashboard layout layer: panels, statistics, game list, copying and small controls.
// app.js and accounts.js own the live data and every action. This file only reads the state they
// announce ("jax:state") and the read-only /api/history endpoint.

import { openReplay } from '/replay.js';
import {
  chatSound, gameEndSound, gameStartSound, illegalSound, lowTimeSound, moveSound,
  premoveSound, previewSound, setMuted, setSound, setVolume, sounds, turnSound,
} from '/sounds.js';
import { drawMessages } from '/message.js';
import { closesDialog } from '/dialog.js';
import { MODES, modeName } from '/modes.js';
import { recordHtml } from '/record.js';
import { hideTip, setTipText, tipAt } from '/tip.js';
import { toast } from '/toast.js';
import { checkedKings, premoveSquares } from './boardRules.js';
import { avatarHtml } from './avatar.js';
import { flagHtml } from './flag.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad2 = (n) => String(n).padStart(2, '0');
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `\u2212${Math.abs(n)}` : '0');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const ICON_COPY = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M9 9h10v11H9zM5 15V4h10"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const ICON_DOWN = '<svg viewBox="0 0 24 24" class="ico chev" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';

let snap = null;    // latest state from app.js
let games = [];     // every recorded game of the shown account, newest first

// ---------------- text ----------------
// app.js and accounts.js write their own strings. Match them to the house style as they land,
// before the browser paints them.

const WORDS = {
  WIN: 'Win', LOSS: 'Loss', DRAW: 'Draw', VOID: 'Unrated', BOT: 'Bot', 'Your move': 'Bot to move', PV: 'Best line',
  '-': '', 'Idle \u00b7 ready': 'Idle', Live: 'Playing', info: 'Info', warn: 'Warning', error: 'Error',
};

function tidy(t) {
  if (t === 'Your move' && snap?.live?.manual) return t;
  if (/^Stockfish is selecting/.test(t) && snap?.live?.manual) return 'Stockfish is analysing';
  const word = WORDS[t.trim()];
  if (word !== undefined) return word;
  const ply = /^(\d+) (?:ply|plies)$/.exec(t);
  if (ply) { const n = Math.ceil(ply[1] / 2); return `${n} ${n === 1 ? 'move' : 'moves'}`; }
  return t
    .replace(/^Live \u00b7 vs /, 'Playing ')
    .replace(/#AU#\w+/g, 'Guest')
    .replace(/(?<![\w+.]|Blitz |Bullet )\d+\+\d+(?![\w+.])/g, modeName)
    .replace(/\s+\u00b7\s+/g, ', ')
    .replace(/ \u2192 /g, ' to ')
    .replace(/\u00b1/g, '');
}

function tidyNode(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    const next = tidy(node.data);
    if (next !== node.data) node.data = next;
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) tidyNode(walk.currentNode);
}

const TIDY = ['statusText', 'accountChip', 'liveTags', 'evalMeta', 'searchStats', 'pvLine', 'moveCount', 'stripTop',
  'stripBottom', 'resultBanner', 'tileLevel', 'tilePeak', 'tileDelta', 'tileRecord', 'tilePeakSub', 'accountHint', 'accountList',
  'engineVersion', 'logList', 'toast', 'queueBtn', 'cancelBtn'];
const tidier = new MutationObserver((list) => {
  for (const m of list) {
    if (m.type === 'characterData') tidyNode(m.target);
    else m.addedNodes.forEach(tidyNode);
  }
});
for (const id of TIDY) {
  const el = $(id);
  tidyNode(el);
  tidier.observe(el, { childList: true, characterData: true, subtree: true });
}

// A guest is already called Guest, so its account type says nothing new.
new MutationObserver(() => {
  for (const t of $('accountList').querySelectorAll('.acc-tag')) t.classList.toggle('same', t.textContent === t.previousElementSibling?.textContent);
}).observe($('accountList'), { childList: true });

// The engine line can be 30 moves long. Keep the first eight so its box never grows or cuts a move.
new MutationObserver(() => {
  const node = $('pvLine').lastChild;
  if (node?.nodeType !== Node.TEXT_NODE) return;
  const line = node.data.trim().split(/\s+/);
  if (line.length > 8) node.data = line.slice(0, 8).join(' ');
}).observe($('pvLine'), { childList: true });

// Queue buttons: name them and put them in order.
function orderModes() {
  const box = $('modes');
  const rank = Object.keys(MODES);
  const fresh = [...box.querySelectorAll('.mode:not([data-named])')];
  if (!fresh.length) return;
  for (const b of fresh) {
    const label = b.querySelector('.mode-label');
    b.dataset.named = label.textContent;
    label.textContent = modeName(label.textContent);
  }
  const at = (b) => (rank.indexOf(b.dataset.named) + 1) || 99;
  box.append(...[...box.children].sort((a, b) => at(a) - at(b)));
}
new MutationObserver(orderModes).observe($('modes'), { childList: true });
orderModes();

// ---------------- pieces ----------------
// The board markup carries a chess glyph per piece. Name the piece so the stylesheet can draw it.

const PIECE = { '\u265a': 'k', '\u265b': 'q', '\u265c': 'r', '\u265d': 'b', '\u265e': 'n', '\u265f': 'p' };
function namePieces() {
  for (const el of $('board').querySelectorAll('.piece:not([data-p])')) el.dataset.p = PIECE[el.textContent[0]] || '';
}
new MutationObserver(namePieces).observe($('board'), { childList: true, subtree: true });
namePieces();

// app.js marks only the opponent's move once they have replied. Keep the bot's own last move marked as well.
function keepOwnMove() {
  const shown = [...$('board').querySelectorAll('.sq.last.opp')].map((el) => el.dataset.sq);
  const live = snap?.live;
  if (shown.length !== 2 || !live?.moves) return;
  const plies = live.moves.flatMap((m) => [m.white, m.black]);
  const at = plies.findLastIndex((m) => m && m.color !== live.color && shown.includes(m.from) && shown.includes(m.to));
  const own = plies[at - 1];
  if (!own || own.color !== live.color) return;
  for (const el of $('board').children) {
    if ((el.dataset.sq === own.from || el.dataset.sq === own.to) && !el.classList.contains('last')) el.classList.add('us-last');
  }
}
new MutationObserver(keepOwnMove).observe($('board'), { childList: true });
addEventListener('jax:state', keepOwnMove);

function boardHtml(fen, flip = false) {
  const rows = String(fen).split(' ')[0].split('/').map((r) => [...r.replace(/\d/g, (d) => ' '.repeat(d))]);
  let html = '';
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = rows[flip ? 7 - r : r]?.[flip ? 7 - f : f] || ' ';
      const sq = 'abcdefgh'[flip ? 7 - f : f] + (flip ? r + 1 : 8 - r);
      html += `<div class="sq ${(r + f) % 2 ? 'dark' : 'light'}" data-sq="${sq}">` +
        (p === ' ' ? '' : `<span class="piece ${p === p.toUpperCase() ? 'w' : 'b'}" data-p="${p.toLowerCase()}"></span>`) + '</div>';
    }
  }
  return html;
}
$('emptyBoard').innerHTML = boardHtml('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');

// ---------------- panels ----------------

const PANELS = [['openAccounts', 'accountsPanel'], ['openSettings', 'settingsPanel']];
function openPanel(id) {
  for (const [btn, panel] of PANELS) {
    const on = panel === id;
    $(panel).hidden = !on;
    $(btn).setAttribute('aria-expanded', String(on));
  }
}
for (const [btn, panel] of PANELS) $(btn).addEventListener('click', () => openPanel($(panel).hidden ? panel : null));
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.panel, dialog, #openRankings') && !PANELS.some(([btn]) => $(btn).contains(e.target))) openPanel(null);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open], .menu.open')) return;
  const open = PANELS.find(([, panel]) => !$(panel).hidden);
  if (open) { openPanel(null); $(open[0]).focus(); }
});

// Rankings has its own script. It takes over from an open panel in the same click, so the page behind never lights up.
// On a tablet or phone Rankings and Settings open below the board, so the page goes up to where the board is.
document.addEventListener('click', (e) => {
  if (e.target.closest('#openRankings')) openPanel(null);
  if (innerWidth < 1180 && e.target.closest('#openSettings, #openRankings')) scrollTo({ top: 0, behavior: 'smooth' });
}, true);

// ---------------- copying ----------------

async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    toast('The browser blocked copying', true);
  }
}

const tag = (k, v) => `[${k} "${String(v ?? '?').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;

function score(g) {
  if (g.result === 'draw') return '1/2-1/2';
  if (g.result !== 'win' && g.result !== 'loss') return '*';
  return (g.result === 'win') === (g.color === 'w') ? '1-0' : '0-1';
}

// A move the recorder missed is stored as "?". Nothing after it can be replayed, so stop there.
function moveText(sans) {
  const gap = sans.indexOf('?');
  return (gap < 0 ? sans : sans.slice(0, gap)).map((san, i) => (i % 2 ? san : `${i / 2 + 1}. ${san}`)).join(' ');
}

function pgn(g) {
  const us = { name: g.us, level: g.oldLevel };
  const [white, black] = g.color === 'w' ? [us, g.opponent] : [g.opponent, us];
  const d = new Date(g.startedAt);
  const ok = !Number.isNaN(d.getTime());
  const head = [
    tag('Event', `Checkmate ${g.modeLabel || ''}`.trim()),
    tag('Site', 'Checkmate'),
    tag('Date', ok ? `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}` : '????.??.??'),
    tag('Round', '-'),
    tag('White', white?.name),
    tag('Black', black?.name),
    tag('Result', score(g)),
  ];
  if (white?.level != null) head.push(tag('WhiteElo', white.level));
  if (black?.level != null) head.push(tag('BlackElo', black.level));
  if (g.gameTime) head.push(tag('TimeControl', g.moveTime ? `${g.gameTime}+${g.moveTime}` : g.gameTime));
  if (g.reasonLabel) head.push(tag('Termination', g.reasonLabel));
  // PGN keeps its lines under 80 characters.
  const lines = [''];
  for (const w of `${moveText(g.moves || [])} ${score(g)}`.trim().split(' ')) {
    const last = lines.length - 1;
    if (lines[last] && lines[last].length + w.length + 1 > 79) lines.push(w);
    else lines[last] += (lines[last] ? ' ' : '') + w;
  }
  return `${head.join('\n')}\n\n${lines.join('\n')}\n`;
}

function ourName() {
  const s = snap || {};
  return s.account?.isAnonymous ? 'Guest' : tidy(s.profile?.username || '') || s.account?.displayName || 'Catfish';
}

function liveGame() {
  const l = snap?.live;
  if (!l) return null;
  const us = l.color === 'w' ? l.white : l.black;
  const sans = [];
  for (const row of l.moves || []) for (const m of [row.white, row.black]) if (m?.san) sans.push(m.san);
  return {
    ...l, opponent: { ...l.opponent, name: tidy(l.opponent?.name || 'Unknown') }, us: ourName(), oldLevel: us?.level, moves: sans, finalFen: l.fen,
    result: l.result?.result, reasonLabel: l.result?.reasonLabel,
  };
}

const COPY_ROW =
  `<button type="button" class="btn ghost" data-copy="pgn" title="Copy the full game">${ICON_COPY}PGN</button>` +
  `<button type="button" class="btn ghost" data-copy="moves" title="Copy only the moves">${ICON_COPY}Moves</button>` +
  `<button type="button" class="btn ghost" data-copy="fen" title="Copy this position">${ICON_COPY}FEN</button>`;

function onCopy(e, g) {
  const kind = e.target.closest('[data-copy]')?.dataset.copy;
  if (!kind) return;
  if (!g) { toast('No game to copy yet', true); return; }
  if (kind === 'pgn') copy(pgn(g), 'PGN');
  else if (kind === 'moves') copy(moveText(g.moves || []), 'Moves');
  else copy(g.finalFen || '', 'FEN');
}
$('liveCopy').innerHTML = COPY_ROW;
$('idleCopy').innerHTML = COPY_ROW;
for (const b of $('idleCopy').querySelectorAll('button')) b.disabled = true;
$('liveCopy').addEventListener('click', (e) => onCopy(e, liveGame()));

// ---------------- evaluation, seen from the bot's side ----------------

function renderEval() {
  const ev = snap?.live?.eval;
  const flip = snap?.live?.color === 'b' ? -1 : 1;
  let text = '0.00';
  let verdict = 'No score yet';
  const me = !!snap?.live?.manual;
  const who = me ? 'You' : 'Bot';
  const side = me ? 'You are' : 'Bot';
  let tone = '';
  if (ev?.type === 'mate') {
    const v = ev.value * flip;
    text = `${v < 0 ? '\u2212' : ''}M${Math.abs(ev.value)}`;
    verdict = v < 0 ? `${who} ${me ? 'get' : 'gets'} mated` : `${who} ${me ? 'have' : 'has'} mate`;
    tone = v < 0 ? 'bad' : 'good';
  } else if (ev) {
    const v = ((ev.cp ?? 0) * flip) / 100;
    text = `${v < 0 ? '\u2212' : v > 0 ? '+' : ''}${Math.abs(v).toFixed(2)}`;
    const a = Math.abs(v);
    if (a >= 0.5) tone = v < 0 ? 'bad' : 'good';
    verdict = a < 0.5 ? 'Even' : a >= 4 ? (v > 0 ? `${side} winning` : `${side} losing`) : `${a < 1.5 ? 'Slightly' : 'Clearly'} ${v > 0 ? 'better' : 'worse'}`;
  }
  $('evalBot').textContent = text;
  $('evalVerdict').textContent = verdict;
  $('evalVerdict').parentNode.className = `eval-now ${tone}`;
}

// ---------------- rating chart ----------------

let range = 0;
const chart = $('ratingChart');

function whenText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear() === new Date().getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}${year}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

let points = [];
let place = null;
function renderChart() {
  const W = chart.clientWidth, H = chart.clientHeight;
  if (!W || !H) return;
  let rated = games.filter((g) => g.rated && g.result !== 'void' && g.newLevel != null).reverse();
  if (range) rated = rated.slice(-range);
  points = rated.length ? [{ level: rated[0].oldLevel ?? rated[0].newLevel }, ...rated.map((g) => ({ level: g.newLevel, g }))] : [];
  if (!points.length) {
    place = null;
    chart.innerHTML = '<p class="chart-empty">Shows up after the first rated game</p>';
    return;
  }
  const levels = points.map((p) => p.level);
  const min = Math.min(...levels), max = Math.max(...levels);
  const gap = Math.max(4, (max - min) * 0.06);
  const lo = min - gap, hi = max + gap;
  const left = 44, right = 8, top = 10, bottom = 10;
  const x = (i) => left + (i / (points.length - 1)) * (W - left - right);
  const y = (v) => top + (1 - (v - lo) / (hi - lo)) * (H - top - bottom);
  place = { x, y, W };
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.level).toFixed(1)}`).join('');
  const marks = [...new Set(H > 90 ? [max, Math.round((min + max) / 2), min] : [max, min])];
  chart.innerHTML = `<svg class="${levels.at(-1) > levels[0] ? 'up' : levels.at(-1) < levels[0] ? 'down' : ''}" width="${W}" height="${H}" role="img" aria-label="Rating from ${levels[0]} to ${levels.at(-1)}">` +
    '<defs><linearGradient id="fade" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>' +
    marks.map((v) => `<line class="guide" x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}"/><text x="0" y="${y(v) + 5}">${v}</text>`).join('') +
    `<path class="area" d="${line}L${x(points.length - 1).toFixed(1)} ${H}L${left} ${H}Z"/><path class="line" pathLength="1" d="${line}"/>` +
    '<g class="cursor"><line y1="0" y2="' + H + '"/><circle r="4"/></g></svg>';
}

chart.addEventListener('pointermove', (e) => {
  if (!place) return;
  const box = chart.getBoundingClientRect();
  const first = place.x(0), last = place.x(points.length - 1);
  const i = Math.max(0, Math.min(points.length - 1, Math.round(((e.clientX - box.left - first) / (last - first)) * (points.length - 1))));
  const p = points[i], cx = place.x(i), cy = place.y(p.level);
  const cur = chart.querySelector('.cursor');
  cur.classList.add('on');
  cur.style.transform = `translateX(${cx}px)`;
  cur.querySelector('circle').setAttribute('cy', cy);
  const text = p.g
    ? `${p.level} (${signed(p.g.delta ?? 0)})\n${RESULT[p.g.result]} against ${p.g.opponent?.name || 'unknown'}\n${whenText(p.g.endedAt)}`
    : `${p.level}\nRating before these games`;
  tipAt(text, box.left + cx, box.top + cy - 8);
});
chart.dataset.ownTip = '';
chart.addEventListener('pointerleave', () => { chart.querySelector('.cursor')?.classList.remove('on'); hideTip(); });
new ResizeObserver(renderChart).observe(chart);

// ---------------- segmented controls and menus ----------------

function seg(id, onPick) {
  const root = $(id);
  const set = (v) => { for (const b of root.children) b.setAttribute('aria-pressed', String(b.dataset.v === v)); };
  set([...root.children].find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.v ?? '');
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) { set(b.dataset.v); onPick(b.dataset.v); }
  });
}
seg('chartRange', (v) => { range = Number(v); renderChart(); });

// Draws a menu for a native select. The select keeps the value and still fires "change".
function menu(select) {
  const root = document.createElement('div');
  root.className = 'menu';
  select.before(root);
  root.append(select);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ghost menu-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  const list = document.createElement('div');
  list.className = 'menu-list';
  list.setAttribute('role', 'listbox');
  root.append(btn, list);
  select.hidden = true;

  const open = (on) => {
    root.classList.remove('up');
    root.classList.toggle('open', on);
    root.classList.toggle('up', on && list.getBoundingClientRect().bottom > innerHeight - 8);
    btn.setAttribute('aria-expanded', String(on));
    if (on) list.querySelector('[aria-selected="true"]')?.focus();
  };
  const draw = () => {
    const label = select.selectedOptions[0]?.textContent || '';
    // Every label is stacked in the button, so its width always fits the longest one.
    btn.innerHTML = `<span class="menu-size">${[...select.options].map((o) => `<span${o.selected ? ' class="on"' : ' aria-hidden="true"'}>${esc(o.textContent)}</span>`).join('')}</span>${ICON_DOWN}`;
    btn.setAttribute('aria-label', `${select.getAttribute('aria-label') || select.labels?.[0]?.textContent || ''}: ${label}`);
    btn.disabled = select.disabled;
    list.innerHTML = [...select.options].map((o) => `<button type="button" role="option" aria-selected="${o.selected}" data-v="${esc(o.value)}">${esc(o.textContent)}</button>`).join('');
  };
  btn.addEventListener('click', () => open(!root.classList.contains('open')));
  list.addEventListener('click', (e) => {
    const o = e.target.closest('button');
    if (!o) return;
    select.value = o.dataset.v;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    draw(); open(false); btn.focus();
  });
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { open(false); btn.focus(); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!root.classList.contains('open')) { open(true); return; }
    const all = [...list.children];
    all[(all.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
  });
  document.addEventListener('pointerdown', (e) => { if (!root.contains(e.target)) open(false); });
  root.addEventListener('focusout', (e) => { if (e.relatedTarget && !root.contains(e.relatedTarget)) open(false); });
  new MutationObserver(draw).observe(select, { childList: true, attributes: true, attributeFilter: ['disabled'] });
  draw();
  return draw;
}
menu($('guestLevel'));

// ---------------- games ----------------

const RESULT = { win: 'Win', loss: 'Loss', draw: 'Draw', void: 'Unrated' };
const ending = (g) => String(g.reasonLabel || g.reason || 'Unknown').replace(' (unrated)', '');
// Why the game ended, said from the bot's side.
function why(g) {
  const lost = g.result === 'loss';
  switch (g.reason) {
    case 'CHECKMATE': return lost ? (g.manual ? 'you were checkmated' : 'bot was checkmated') : 'by checkmate';
    case 'TIMEOUT': return `${lost ? (g.manual ? 'you' : 'bot') : 'opponent'} timed out`;
    case 'GIVE_UP': return `${lost ? (g.manual ? 'you' : 'bot') : 'opponent'} resigned`;
    case 'DRAW_TIMEOUT': return 'game never started';
    default: return ending(g).toLowerCase();
  }
}
const time = (iso) => Date.parse(iso) || 0;

function lengthText(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 3600) return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
  return `${Math.floor(s / 3600)}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`;
}

const COLS = [
  { k: 'when', t: 'Date', v: (g) => time(g.endedAt), h: (g) => whenText(g.endedAt) },
  { k: 'opp', t: 'Opponent', asc: true, v: (g) => (g.opponent?.name || '').toLowerCase(), h: (g) => `<span class="opp"><span class="opp-name">${esc(g.opponent?.name || 'Unknown')}</span>${g.opponent?.level == null ? '' : `<span class="opp-elo">(${esc(g.opponent.level)})</span>`}</span>` },
  { k: 'side', t: 'Side', asc: true, v: (g) => g.color, h: (g) => (g.color === 'w' ? 'White' : 'Black') },
  { k: 'mode', t: 'Time', v: (g) => (g.gameTime || 0) + (g.moveTime || 0) / 100, h: (g) => esc(modeName(g.modeLabel) || g.modeId || '') },
  { k: 'result', t: 'Result', v: (g) => ({ win: 3, draw: 2, loss: 1 }[g.result] || 0), h: (g) => `<span class="res ${esc(g.result)}">${RESULT[g.result] || 'Unrated'}</span><span class="why">${esc(why(g))}</span>` },
  { k: 'moves', t: 'Moves', num: true, v: (g) => g.plies ?? 0, h: (g) => Math.ceil((g.plies ?? 0) / 2) },
  { k: 'len', t: 'Length', num: true, v: (g) => g.durationMs ?? 0, h: (g) => lengthText(g.durationMs) },
  { k: 'delta', t: 'Change', num: true, v: (g) => g.delta ?? 0, h: (g) => (g.result === 'void' ? '0' : `<span class="res ${g.delta > 0 ? 'win' : g.delta < 0 ? 'loss' : ''}">${signed(g.delta ?? 0)}</span>`) },
  { k: 'rating', t: 'Rating', num: true, v: (g) => g.newLevel ?? -1, h: (g) => g.newLevel ?? '' },
];

const PAGE = 200;
const filter = { q: '', result: '', side: '', mode: '', end: '', days: '' };
let sort = { k: 'when', dir: -1 };
let limit = PAGE;
let picked = null;
let shown = [];

function filtered() {
  const q = filter.q.trim().toLowerCase();
  let since = 0;
  if (filter.days) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (Number(filter.days) - 1));
    since = d.getTime();
  }
  const col = COLS.find((c) => c.k === sort.k);
  return games.filter((g) =>
    (!q || (g.opponent?.name || '').toLowerCase().includes(q)) &&
    (!filter.result || g.result === filter.result) &&
    (!filter.side || g.color === filter.side) &&
    (!filter.mode || g.modeLabel === filter.mode) &&
    (!filter.end || ending(g) === filter.end) &&
    (!since || time(g.endedAt) >= since)
  ).sort((a, b) => {
    const x = col.v(a), y = col.v(b);
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sort.dir || time(b.endedAt) - time(a.endedAt);
  });
}

function rateOf(list) {
  const n = (r) => list.filter((g) => g.result === r).length;
  const all = n('win') + n('loss') + n('draw');
  return all ? `${Math.round((n('win') / all) * 100)}%` : '0%';
}

function summary(list) {
  const delta = list.reduce((a, g) => a + (g.result === 'void' ? 0 : g.delta ?? 0), 0);
  const count = list.length === games.length ? games.length : `${list.length} of ${games.length}`;
  return `${count}, ${rateOf(list)} won, ${signed(delta)} rating`;
}

// Until the first games arrive the page shows gray placeholders in the shape of what is coming.
let firstLoad = true;
function doneWaiting() {
  if (!firstLoad) return;
  firstLoad = false;
  document.body.classList.remove('waiting');
}
function skeletonRows() {
  const w = { when: 82, opp: 128, side: 40, mode: 52, result: 140, moves: 22, len: 40, delta: 20, rating: 34 };
  return Array.from({ length: 12 }, (_, i) => `<tr class="sk-row" aria-hidden="true">${COLS.map((c) => `<td class="c-${c.k}${c.num ? ' num' : ''}"><span class="sk" style="width:${w[c.k] - (c.k === 'opp' || c.k === 'result' ? (i * 37) % 48 : 0)}px;height:12px"></span></td>`).join('')}<td class="c-copy"></td></tr>`).join('');
}

function renderGames(fade = false) {
  shown = filtered();
  $('gHead').innerHTML = `<tr>${COLS.map((c) => {
    const on = sort.k === c.k;
    return `<th class="c-${c.k}${c.num ? ' num' : ''}" aria-sort="${on ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" data-k="${c.k}"${c.tip ? ` title="${c.tip}"` : ''}>${c.t}${ICON_DOWN}</button></th>`;
  }).join('')}<th class="c-copy"></th></tr>`;
  $('gBody').innerHTML = shown.length
    ? shown.slice(0, limit).map((g) => `<tr data-id="${esc(g.gameId)}" tabindex="0">${COLS.map((c) => `<td class="c-${c.k}${c.num ? ' num' : ''}">${c.h(g)}</td>`).join('')}<td class="c-copy"><button type="button" class="icon-btn" data-pgn title="Copy as PGN" aria-label="Copy as PGN">${ICON_COPY}</button></td></tr>`).join('')
    : firstLoad ? skeletonRows() : `<tr class="none"><td colspan="${COLS.length + 1}">${games.length ? 'No games match these filters' : 'No games yet'}</td></tr>`;
  $('gSummary').textContent = summary(shown);
  const rest = shown.length - limit;
  $('gMore').hidden = rest <= 0;
  $('gMore').textContent = `Show ${Math.min(rest, PAGE)} more`;
  $('gReset').disabled = !Object.values(filter).some(Boolean);
  $('gCopyAll').disabled = !shown.length;
  if (fade && !reduced.matches) $('gBody').animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
}

function renderDetail() {
  const g = games.find((x) => x.gameId === picked);
  if (!g) return;
  const facts = [
    ['Result', `<span class="res ${esc(g.result)}">${RESULT[g.result] || 'Unrated'}</span>`],
    ['Reason', esc(why(g).replace(/^./, (c) => c.toUpperCase()))],
    ['Played as', g.color === 'w' ? 'White' : 'Black'],
    ['Date', whenText(g.endedAt)],
    ['Time control', esc(modeName(g.modeLabel) || g.modeId || 'Unknown')],
    ['Length', `${lengthText(g.durationMs)}, ${Math.ceil((g.plies ?? 0) / 2)} moves`],
    ['Opponent rating', g.opponent?.level ?? 'Unknown'],
    ['Rating', g.oldLevel == null || g.result === 'void' ? 'No change' : `${g.oldLevel} to ${g.newLevel}`],
  ];
  if (g.noPointsLabel || g.noPoints) facts.push(['No points', esc(g.noPointsLabel || g.noPoints)]);
  $('gDetail').innerHTML =
    `<div class="card-head"><h2>${esc(g.opponent?.name || 'Unknown')}</h2><button type="button" class="icon-btn" data-close aria-label="Close">${ICON_CLOSE}</button></div>` +
    (g.finalFen ? `<div class="replay"><div class="board-shell"><div class="board" role="img" aria-label="Board">${boardHtml(g.finalFen, g.color === 'b')}</div></div><div class="replay-bar" hidden></div></div>` : '') +
    `<div class="detail-side"><dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>` +
    `<div class="detail-moves" tabindex="0">${esc(moveText(g.moves || [])) || 'No moves were recorded'}</div><div class="copy-row">${COPY_ROW}</div></div>`;
  playback?.stop();
  playback = null;
  const board = $('gDetail').querySelector('.board');
  if (!board || !g.moves?.length) return;
  openReplay({
    uid: snap?.selectedUid || snap?.account?.uid, gameId: g.gameId, color: g.color, board,
    bar: $('gDetail').querySelector('.replay-bar'), list: $('gDetail').querySelector('.detail-moves'),
    draw: (fen) => boardHtml(fen, g.color === 'b'),
  }).then((r) => { if (r) playback = r; });
}

let playback = null; // the finished game that is open
function pick(id) {
  picked = id;
  renderDetail();
  if (!$('gDetail').open) $('gDetail').showModal();
}
$('gDetail').addEventListener('close', () => playback?.stop());
$('gDetail').addEventListener('keydown', (e) => {
  const go = { ArrowLeft: 'back', ArrowRight: 'next', Home: 'first', End: 'last' }[e.key];
  if (!go || !playback || e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  playback.go(go);
});

const refilter = () => { limit = PAGE; $('gScroll').scrollTop = 0; renderGames(true); };
$('gSearch').addEventListener('input', () => { filter.q = $('gSearch').value; refilter(); });
const menus = [['gResult', 'result'], ['gSide', 'side'], ['gMode', 'mode'], ['gEnd', 'end'], ['gWhen', 'days']].map(([id, key]) => {
  $(id).addEventListener('change', () => { filter[key] = $(id).value; refilter(); });
  return menu($(id));
});
$('gReset').addEventListener('click', () => {
  for (const k in filter) filter[k] = '';
  for (const id of ['gSearch', 'gResult', 'gSide', 'gMode', 'gEnd', 'gWhen']) $(id).value = '';
  menus.forEach((draw) => draw());
  refilter();
});
$('gHead').addEventListener('click', (e) => {
  const k = e.target.closest('button')?.dataset.k;
  if (!k) return;
  sort = { k, dir: sort.k === k ? -sort.dir : COLS.find((c) => c.k === k).asc ? 1 : -1 };
  refilter();
  $('gHead').querySelector(`[data-k="${k}"]`).focus();
});
$('gBody').addEventListener('click', (e) => {
  const id = e.target.closest('tr')?.dataset.id;
  if (!id) return;
  if (e.target.closest('[data-pgn]')) copy(pgn(games.find((g) => g.gameId === id)), 'PGN');
  else pick(id);
});
$('gBody').addEventListener('keydown', (e) => {
  const tr = e.target;
  if (!tr.dataset.id) return;
  if (e.key === 'Enter') { pick(tr.dataset.id); return; }
  const to = e.key === 'ArrowDown' ? tr.nextElementSibling : e.key === 'ArrowUp' ? tr.previousElementSibling : null;
  if (to) { e.preventDefault(); to.focus(); }
});
$('gMore').addEventListener('click', () => { limit += PAGE; renderGames(); });
$('gCopyAll').addEventListener('click', () => copy(shown.map(pgn).join('\n'), `${shown.length} ${shown.length === 1 ? 'game' : 'games'}`));
$('gDetail').addEventListener('click', (e) => {
  if (closesDialog(e, $('gDetail'))) $('gDetail').close();
  else {
    const g = games.find((x) => x.gameId === picked);
    onCopy(e, g && playback ? { ...g, finalFen: playback.fen() } : g);
  }
});

function options(id, all, values) {
  const select = $(id);
  const key = values.join('|');
  if (select.dataset.key === key) return;
  const keep = select.value;
  select.dataset.key = key;
  select.innerHTML = `<option value="">${all}</option>${values.map((v) => `<option value="${esc(v)}">${esc(modeName(v))}</option>`).join('')}`;
  select.value = values.includes(keep) ? keep : '';
}

let loadedKey = '';
let loading = false;
async function loadGames() {
  const s = snap;
  const uid = s?.selectedUid || s?.account?.uid;
  if (!uid || loading) return;
  const key = `${uid}|${s.stats?.tracked}|${s.history?.[0]?.gameId}|${s.history?.[0]?.newLevel}`;
  if (key === loadedKey) return;
  loading = true;
  try {
    const r = await fetch(`/api/history?uid=${encodeURIComponent(uid)}&limit=100000`, { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok || !Array.isArray(j.games)) throw new Error('no games');
    const us = ourName();
    // Checkmate names guests "#AU#" and their id.
    games = j.games.map((g) => ({ ...g, us, opponent: { ...g.opponent, name: tidy(g.opponent?.name || 'Unknown') } })).sort((a, b) => time(b.endedAt) - time(a.endedAt));
    loadedKey = key;
    doneWaiting();
    options('gMode', 'Any time', [...new Set(games.map((g) => g.modeLabel).filter(Boolean))].sort((a, b) => parseFloat(a) - parseFloat(b)));
    options('gEnd', 'Any ending', [...new Set(games.map(ending))].sort());
    filter.mode = $('gMode').value;
    filter.end = $('gEnd').value;
    $('tileRate').textContent = rateOf(games);
    $('tileRateSub').textContent = `White ${rateOf(games.filter((g) => g.color === 'w'))}, Black ${rateOf(games.filter((g) => g.color === 'b'))}`;
    renderGames();
    renderChart();
    renderOpponent();
  } catch { /* the next state update tries again */ } finally { loading = false; }
}
renderGames();

// Who sits on the other side: all their games, and how often this account met them.
function placeCountry(strip, code) {
  const old = strip.querySelector('.flag');
  const html = flagHtml(code);
  if (!html) { old?.remove(); return; }
  if (old?.dataset.code === code) return;
  old?.remove();
  strip.querySelector('.p-level')?.insertAdjacentHTML('afterend', html);
  const el = strip.querySelector('.flag');
  if (el) el.dataset.code = code;
}
function placeCountries() {
  const live = snap?.live;
  const own = snap?.account?.country;
  placeCountry($('idleBottom'), own);
  if (!live) return;
  placeCountry($('stripTop'), live.opponent?.country);
  placeCountry($('stripBottom'), own);
}
for (const id of ['stripTop', 'stripBottom']) new MutationObserver(placeCountries).observe($(id), { childList: true });

function renderOpponent() {
  placeCountries();
  const live = snap?.live;
  const opp = live?.opponent;
  if (!opp) return;
  const met = games.filter((g) => g.opponent?.uid === opp.uid && g.gameId !== live.id);
  const n = (r) => met.filter((g) => g.result === r).length;
  const parts = [];
  if (opp.record) parts.push(['Opponent', 'All games of your opponent', recordHtml(opp.record.wins, opp.record.draws, opp.record.losses)]);
  parts.push(['Against you', 'Your games against them', met.length ? recordHtml(n('win'), n('draw'), n('loss')) : 'First game']);
  const html = parts.map(([k, tip, v]) => `<span title="${tip}"><i>${k}</i><b>${v}</b></span>`).join('');
  // app.js draws the row anew for every game.
  let box = $('stripTop').querySelector('.p-record');
  if (!box) {
    box = document.createElement('div');
    box.className = 'p-record';
    $('stripTop').querySelector('.p-clock')?.before(box);
  }
  if (box.dataset.drawn !== html) { box.dataset.drawn = html; box.innerHTML = html; }
}
new MutationObserver(() => { if (!$('stripTop').querySelector('.p-record')) renderOpponent(); }).observe($('stripTop'), { childList: true });

// ---------------- state ----------------

addEventListener('jax:state', (e) => {
  snap = e.detail;
  if (snap && (snap.status === 'error' || (snap.ready && !(snap.selectedUid || snap.account?.uid)))) { doneWaiting(); renderGames(); }
  if (!snap?.ready) return;
  const st = snap.stats || {};
  $('tileStart').textContent = st.startLevel != null ? `since ${st.startLevel}` : '';
  $('tileStreakSub').textContent = `Best ${st.bestWinStreak ?? 0}`;
  $('tileRecord').innerHTML = recordHtml(st.wins, st.draws, st.losses);
  if (st.peakLevel > st.level) $('tilePeakSub').textContent = `${st.peakLevel - st.level} above now`;
  renderEval();
  renderOpponent();
  loadGames();
});

// ---------------- manual control ----------------
// With manual control on, Stockfish is off for this account and the pieces are moved here, by
// clicking or dragging. The server lists the legal moves and checks each one again.

const board = $('board');
const promo = $('promo');
let held = null;   // square of the chosen piece
let drag = null;
let sent = null;     // the move on its way: { id, fen, from, to, before }
let pre = null;      // the move to play as soon as the opponent has moved: { id, from, to }

async function post(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid: snap?.selectedUid, ...body }) });
    const j = await r.json().catch(() => ({}));
    return r.ok && j.ok ? j : { ok: false, error: j.error || 'That did not work, try again' };
  } catch { return { ok: false, error: 'Catfish is not running' }; }
}
const say = (text) => toast(text, true);

const squareAt = (sq) => board.querySelector(`.sq[data-sq="${sq}"]`);
// The pieces as they stand on the board right now, by square.
function shownPosition() {
  const pos = {};
  for (const el of board.querySelectorAll('.piece')) {
    const p = el.dataset.p || '';
    pos[el.parentNode.dataset.sq] = el.classList.contains('w') ? p.toUpperCase() : p;
  }
  return pos;
}
// The board can run a little behind the game. Only the current position can be played on.
function boardIsCurrent(fen) {
  const want = {};
  fen.split(' ')[0].split('/').forEach((row, r) => {
    let f = 0;
    for (const c of row) { if (c > '0' && c < '9') f += +c; else want['abcdefgh'[f++] + (8 - r)] = c; }
  });
  const has = shownPosition();
  return [...board.children].every((el) => has[el.dataset.sq] === want[el.dataset.sq]);
}
function playable() {
  const live = snap?.live;
  return live?.manual && live.active && live.turn === live.color && !sent && live.legal?.length && boardIsCurrent(live.fen) ? live.legal : [];
}

function closePromo() { promo.hidden = true; }
// While it is not our turn, a move can be set up ahead.
const waiting = () => !!(snap?.live?.manual && snap.live.active && (sent || snap.live.turn !== snap.live.color));
const isOwn = (p) => !!p && (p < 'a') === (snap.live.color === 'w');

// Plays the premove once it is our turn, or drops it when the position no longer allows it.
function firePremove() {
  const live = snap?.live;
  if (!pre) return;
  if (!live?.manual || !live.active || live.id !== pre.id) { pre = null; return; }
  if (sent || live.turn !== live.color || !live.legal?.length) return;
  const moves = live.legal.filter((m) => m.startsWith(pre.from + pre.to));
  pre = null;
  // A pawn that gets to the last rank this way becomes a queen.
  const move = moves.find((m) => m[4] === 'q') || moves[0];
  if (move) sendMove(move);
}
function markBoard() {
  firePremove();
  const legal = playable();
  const pos = shownPosition();
  const ahead = waiting();
  const can = (sq) => (ahead ? isOwn(pos[sq]) : legal.some((m) => m.startsWith(sq)));
  if (held && !can(held)) held = null;
  const goals = !held ? [] : ahead ? premoveSquares(pos[held], held) : legal.filter((m) => m.startsWith(held)).map((m) => m.slice(2, 4));
  const checks = checkedKings(pos);
  for (const el of board.children) {
    const sq = el.dataset.sq;
    el.classList.toggle('can', can(sq));
    el.classList.toggle('sel', sq === held);
    el.classList.toggle('dest', goals.includes(sq));
    el.classList.toggle('check', checks.includes(sq));
  }
  drawArrows();
}

// ---- arrows ----
// While a person plays they work as on chess.com: drag with the right button for an arrow, right click
// for a square, the same again takes it away. Shift, Ctrl and Alt give other colors. A left click on
// the board or a new move clears them all. A premove is a red arrow.
// While Stockfish plays, the arrows show what it is thinking instead.
const arrows = $('arrows');
const idleBoard = $('emptyBoard');
const marked = new Map();  // squares highlighted with a right click: 'e4' and its color
const plans = new Map();   // 'e2e4' and its color
const inkOf = (e) => (e.shiftKey ? 'green' : e.ctrlKey ? 'yellow' : e.altKey ? 'orange' : 'blue');
const toggleInk = (map, key, ink) => { if (map.get(key) === ink) map.delete(key); else map.set(key, ink); };
// Stockfish's own arrows take the board while it plays.
const canDraw = () => !(snap?.live?.active && !snap.live.manual);
let plansFor = null;       // the game they were drawn in
let aim = null;            // the arrow being drawn: { from, to }
let arrowsDrawn = '';
let playedLast = '';

function arrow(from, to, kind) {
  const flip = snap?.live?.color === 'b';
  const mid = (sq) => {
    const f = sq.charCodeAt(0) - 97;
    const r = sq.charCodeAt(1) - 49;
    return flip ? [7.5 - f, r + 0.5] : [f + 0.5, 7.5 - r];
  };
  const [x1, y1] = mid(from);
  const [x2, y2] = mid(to);
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.abs(dx * dy) === 2) {
    // A knight goes two squares straight, then one to the side. Drawn along its long leg.
    const long = Math.abs(dx) === 2 ? [Math.sign(dx), 0] : [0, Math.sign(dy)];
    const side = Math.abs(dx) === 2 ? [0, Math.sign(dy)] : [Math.sign(dx), 0];
    return `<path class="${kind}" transform="matrix(${[...long, ...side, x1, y1].join(' ')})" d="M.3-.09H2.09V.64H2.26L2 1.04 1.74 .64H1.91V.09H.3z"/>`;
  }
  const len = Math.hypot(dx, dy);
  const turn = (Math.atan2(dy, dx) * 180) / Math.PI;
  // One shape for shaft and head, so the see-through color has no darker overlap.
  return `<path class="${kind}" transform="translate(${x1} ${y1}) rotate(${turn})" d="M.3-.09H${len - 0.36}V-.26L${len + 0.04} 0 ${len - 0.36} .26V.09H.3z"/>`;
}
// Its side is green, the opponent's red, the most likely move the strongest. The board can
// run a little behind the game, so the arrows are kept per position and follow the one on the board.
const thoughts = new Map();  // pieces on the board: { sure, list: [[uci, mine, rank]] }
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const piecesOf = (fen) => fen.split(' ')[0].replace(/\d/g, (d) => '.'.repeat(d)).replaceAll('/', '');
function shownPieces() {
  const pos = shownPosition();
  return [...'87654321'].flatMap((r) => [...'abcdefgh'].map((f) => pos[f + r] || '.')).join('');
}
function remember(live) {
  const s = live.search;
  const c = live.considering;
  // The moves it weighs up in a position. A finished search knows better than its first look.
  const add = (x, sure) => thoughts.set(piecesOf(x.fen), { sure, list: x.moves.map((m, i) => [m, x.turn === live.color, i]) });
  if (c?.moves?.length && !thoughts.get(piecesOf(c.fen))?.sure) add(c, false);
  if (!s?.moves?.length) return;
  add(s, true);
  // After its own move: the reply it expects, and what it would play next.
  if (s.turn !== live.color || s.pv?.[0] !== s.bestmove) return;
  const plies = (live.moves || []).flatMap((m) => [m.white, m.black]);
  const at = plies.findLastIndex((p, i) => p?.uci === s.bestmove && p.color === s.turn && piecesOf(i ? plies[i - 1]?.fen || '' : START) === piecesOf(s.fen));
  const [, reply = s.ponder, next] = s.pv;
  if (at >= 0 && reply) thoughts.set(piecesOf(plies[at].fen), { sure: true, list: [[reply, false, 0], ...(next ? [[next, true, 1]] : [])] });
}
function thinking(live) {
  if (!live || live.manual || (!live.active && boardIsCurrent(live.fen))) return '';
  // Drawn last to first, so the best move lies on top.
  return (thoughts.get(shownPieces())?.list || []).map(([m, mine, rank]) => arrow(m.slice(0, 2), m.slice(2, 4), `${mine ? 'ours' : 'theirs'} r${rank}`)).reverse().join('');
}
let landing = 0;
function drawArrows(landed = false) {
  const live = snap?.live;
  if (plansFor !== (live?.id ?? null)) { plans.clear(); marked.clear(); thoughts.clear(); aim = null; plansFor = live?.id ?? null; }
  if (!canDraw()) { plans.clear(); marked.clear(); aim = null; }
  if (live) remember(live);
  const last = live?.lastMove;
  const played = last ? last.from + last.to : '';
  if (played !== playedLast) { plans.clear(); marked.clear(); playedLast = played; }
  let html = thinking(live) + [...plans].map(([p, ink]) => arrow(p.slice(0, 2), p.slice(2), `plan ${ink}`)).join('');
  if (aim?.to && aim.to !== aim.from) html += arrow(aim.from, aim.to, `plan ${aim.ink}`);
  if (pre) html += arrow(pre.from, pre.to, 'premove');
  for (const el of [...board.children, ...idleBoard.children]) {
    const ink = marked.get(el.dataset.sq);
    el.classList.toggle('mark', !!ink);
    if (ink) el.dataset.ink = ink;
  }
  // Without a game the arrows go on the idle board.
  const shell = ($('liveBody').hidden ? idleBoard : board).parentNode;
  if (arrows.parentNode !== shell) shell.append(arrows);
  // The arrow of a move stays until its piece has landed.
  if (!landed && html !== arrowsDrawn && !canDraw() && board.querySelector('.moved .piece')?.getAnimations().length) {
    landing ||= setTimeout(() => { landing = 0; drawArrows(true); }, 170);
    return;
  }
  if (html !== arrowsDrawn) { arrows.innerHTML = html; arrowsDrawn = html; }
}
const squareUnder = (e) => document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#board .sq, #emptyBoard .sq')?.dataset.sq;
for (const el of [board, idleBoard]) el.addEventListener('pointerdown', (e) => {
  if (e.button !== 2 || e.pointerType !== 'mouse' || !canDraw()) return;
  const from = squareUnder(e);
  if (from) aim = { from, to: from, ink: inkOf(e) };
});
for (const el of [board, idleBoard]) el.addEventListener('pointerdown', (e) => {
  if (e.button || (!plans.size && !marked.size)) return;
  plans.clear();
  marked.clear();
  drawArrows();
});
// A right click while a piece hangs from the pointer puts it back.
board.addEventListener('mousedown', (e) => {
  if (e.button !== 2 || !drag) return;
  endDrag();
  held = null;
  markBoard();
});
addEventListener('pointermove', (e) => {
  if (!aim) return;
  const to = squareUnder(e) || null;
  if (to !== aim.to) { aim.to = to; drawArrows(); }
});
addEventListener('pointerup', (e) => {
  if (!aim || e.button !== 2) return;
  const { from, ink } = aim;
  const to = squareUnder(e);
  aim = null;
  if (to === from) {
    // A right click first takes back a chosen piece or a premove. Otherwise it highlights the square.
    if (held || pre) { held = null; pre = null; closePromo(); } else toggleInk(marked, from, ink);
    markBoard();
    return;
  }
  if (to) toggleInk(plans, from + to, ink);
  drawArrows();
  // The browser menu opens after the release, which can be outside the board.
  addEventListener('contextmenu', noMenu, { once: true });
  setTimeout(() => removeEventListener('contextmenu', noMenu), 50);
});
function noMenu(e) { e.preventDefault(); }
for (const el of [board, idleBoard]) el.addEventListener('contextmenu', noMenu);

async function sendMove(uci) {
  const { id, fen } = snap.live;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const move = { id, fen, from, to, before: null };
  // Show the move at once. The board draws it again when the server has it.
  if (boardIsCurrent(fen)) {
    move.before = board.innerHTML;
    const piece = squareAt(from).querySelector('.piece');
    const taken = squareAt(to).querySelector('.piece');
    const kind = piece.dataset.p;
    const isCastle = kind === 'k' && from[0] === 'e' && 'cg'.includes(to[0]);
    const isCapture = !!taken || (kind === 'p' && from[0] !== to[0]);
    const put = (el, sq) => { squareAt(sq).querySelector('.piece')?.remove(); squareAt(sq).prepend(el); };
    put(piece, to);
    moveSound(isCastle ? (to[0] === 'g' ? 'O-O' : 'O-O-O') : '', `move ${id} ${snap.live.moveCount + 1}`, {
      mine: true, capture: isCapture, promotion: uci[4] || null,
    });
    if (uci[4]) piece.dataset.p = uci[4];
    // Taking in passing removes a pawn beside the target. Castling brings the rook along.
    if (kind === 'p' && from[0] !== to[0] && !taken) squareAt(to[0] + from[1]).querySelector('.piece')?.remove();
    if (kind === 'k' && from[0] === 'e' && 'cg'.includes(to[0])) {
      const rook = squareAt((to[0] === 'g' ? 'h' : 'a') + from[1]).querySelector('.piece');
      if (rook) put(rook, (to[0] === 'g' ? 'f' : 'd') + from[1]);
    }
  }
  sent = move;
  held = null;
  closePromo();
  markBoard();
  const r = await post('/api/move', { uci, fen: move.fen });
  if (r.ok) return;
  if (sent === move) {
    sent = null;
    pre = null;
    if (move.before && snap?.live?.fen === move.fen) board.innerHTML = move.before;
    markBoard();
  }
  illegalSound();
  say(r.error);
}

function tryMove(from, to) {
  if (waiting()) {
    const piece = shownPosition()[from];
    if (!piece || !premoveSquares(piece, from).includes(to)) return false;
    pre = { id: snap.live.id, from, to };
    held = null;
    premoveSound();
    markBoard();
    return true;
  }
  const moves = playable().filter((m) => m.startsWith(from + to));
  if (!moves.length) return false;
  if (moves.length === 1) { sendMove(moves[0]); return true; }
  const { color } = snap.live;
  promo.innerHTML = [['q', 'Queen'], ['n', 'Knight'], ['r', 'Rook'], ['b', 'Bishop']]
    .map(([p, label]) => `<button type="button" data-uci="${from}${to}${p}" aria-label="${label}"><span class="piece ${color}" data-p="${p}"></span></button>`).join('');
  promo.style.left = `${squareAt(to).offsetLeft}px`;
  promo.hidden = false;
  return true;
}
promo.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && playable().includes(b.dataset.uci)) sendMove(b.dataset.uci);
  else closePromo();
});

function endDrag() {
  if (!drag) return;
  drag.piece.style.transform = '';
  drag.el.classList.remove('drag');
  drag = null;
}
board.addEventListener('pointerdown', (e) => {
  if (e.button || !e.isPrimary) return;
  closePromo();
  const el = e.target.closest('.sq');
  if (!el) return;
  const sq = el.dataset.sq;
  // A new click takes back a premove. Clicking another own piece picks that one instead.
  pre = null;
  if (held && held !== sq && !(waiting() && el.classList.contains('can')) && tryMove(held, sq)) return;
  if (!el.classList.contains('can')) {
    if (held && held !== sq && !waiting() && playable().length && el.querySelector('.piece')) illegalSound();
    held = null;
    markBoard();
    return;
  }
  e.preventDefault();
  drag = { el, sq, piece: el.querySelector('.piece'), x: e.clientX, y: e.clientY, again: held === sq, moved: false };
  held = sq;
  markBoard();
});
addEventListener('pointermove', (e) => {
  if (!drag || !e.isPrimary) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 5) return;
  drag.moved = true;
  drag.el.classList.add('drag');
  // The piece hangs from the pointer by its middle.
  const r = drag.el.getBoundingClientRect();
  drag.piece.style.transform = `translate(${e.clientX - r.left - r.width / 2}px, ${e.clientY - r.top - r.height / 2}px)`;
});
addEventListener('pointerup', (e) => {
  if (!drag || !e.isPrimary) return;
  const { sq, moved, again } = drag;
  endDrag();
  if (moved) {
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#board .sq');
    if (over && over.dataset.sq !== sq && !tryMove(sq, over.dataset.sq) && playable().length) illegalSound();
  } else if (again) { held = null; markBoard(); }
});
addEventListener('pointercancel', endDrag);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && (held || pre)) { endDrag(); held = null; pre = null; closePromo(); markBoard(); } });

// A redraw replaces every square: put the marks back, and do not slide a move that was made by hand.
new MutationObserver((list) => {
  if (!list.some((m) => m.target === board)) return;
  endDrag();
  closePromo();
  if (sent && squareAt(sent.to)?.matches('.last.us') && squareAt(sent.from)?.matches('.last.us')) {
    sent = null;
    for (const a of board.getAnimations({ subtree: true })) a.finish();
  }
  markBoard();
}).observe(board, { childList: true });

// The switch sits next to the name under the board. app.js redraws that strip, so put it back each time.
const row = $('manualRow');
const toggle = $('manualToggle');
function placeManual() {
  const strip = $('liveBody').hidden ? $('idleBottom') : $('stripBottom');
  if (row.parentNode === strip) return;
  const clock = strip.querySelector('.p-clock');
  if (clock) clock.before(row); else strip.append(row);
}
new MutationObserver(placeManual).observe($('stripBottom'), { childList: true });

// Without a game the board still shows who plays and at which time control.
let idleDrawn = '';
function renderIdle() {
  const me = snap.account || {};
  const mode = snap.settings?.mode || '';
  const plan = snap.modes?.find((m) => m.id === mode);
  const min = plan ? plan.gameTime / 60 : 0;
  const name = tidy(me.username || me.displayName || 'Guest');
  const key = JSON.stringify([name, me.level, me.avatarUrl, mode]);
  if (key !== idleDrawn) {
    idleDrawn = key;
    const strip = (color, who, face, level) => `<span class="p-side ${color}">${color.toUpperCase()}</span>${face}<span class="p-name">${esc(who)}</span>` +
      `<span class="p-level">${level ? `(${esc(level)})` : ''}</span><span class="p-clock">${min ? `${min}:00` : '0:00'}</span>`;
    $('idleTop').innerHTML = strip('b', 'Opponent', '', null);
    $('idleBottom').innerHTML = strip('w', name, me.avatarUrl ? avatarHtml(me.avatarUrl, name, 'p-avatar') : '', me.level);
    $('idleMode').textContent = modeName(plan?.label || '');
    placeCountries();
  }
  $('idleState').textContent = snap.status === 'queuing' ? 'Searching' : snap.status === 'joining' ? 'Starting' : 'No game yet';
}

function renderManual() {
  renderIdle();
  placeManual();
  const live = snap.live;
  const on = !!snap.settings?.manual;
  // An older server does not know manual control yet.
  row.hidden = snap.settings?.manual === undefined;
  // The switch is Stockfish itself: on means it plays, off means the person does.
  toggle.checked = !on;
  row.dataset.tip = on ? 'Let Stockfish play' : 'Play it yourself';
  const mine = !!live?.active && live.turn === live.color;
  renderEnding();
  for (const t of $('liveTags').children) {
    if (/^(Your move|Bot to move)$/.test(t.textContent)) t.textContent = on ? 'Your move' : 'Bot to move';
  }
  if (sent && (!live?.active || live.id !== sent.id || (mine && live.fen !== sent.fen))) sent = null;
  markBoard();
}
addEventListener('jax:state', () => { if (snap?.ready) queueMicrotask(renderManual); });

toggle.addEventListener('change', async (e) => {
  const r = await post('/api/manual', { enabled: !e.target.checked });
  if (!r.ok) { e.target.checked = !e.target.checked; say(r.error); }
});

// ---------------- resign and draw ----------------
// Both end the game for good, so the page always asks first.

const askBox = $('askDialog');
const ASK = {
  resign: { title: 'Resign this game?', text: 'It counts as a loss.', yes: 'Resign', path: '/api/resign', body: {}, ok: (live) => !!live },
  offer: { title: 'Offer a draw?', text: 'The game ends in a draw if your opponent accepts.', yes: 'Offer draw', path: '/api/draw', body: { action: 'offer' }, ok: (live) => !!live?.draw?.canOffer },
  accept: { title: 'Accept the draw?', text: 'The game ends now and counts as a draw.', yes: 'Accept draw', path: '/api/draw', body: { action: 'accept' }, ok: (live) => live?.draw?.offeredBy === 'them' },
};
let asking = null;   // { what, game }
let endBusy = false;
const gameKey = () => (snap?.live?.active ? `${snap.selectedUid} ${snap.live.id}` : null);

function ask(what) {
  const q = ASK[what];
  asking = { what, game: gameKey() };
  $('askTitle').textContent = q.title;
  $('askText').textContent = q.text;
  $('askYes').textContent = q.yes;
  askBox.showModal();
  // A double click must not answer the question it opened.
  $('askYes').disabled = true;
  setTimeout(() => { $('askYes').disabled = false; }, 600);
}
async function endAction(path, body) {
  if (endBusy) return;
  endBusy = true;
  renderEnding();
  const r = await post(path, body);
  endBusy = false;
  if (!r.ok) say(r.error);
  renderEnding();
}
function renderEnding() {
  const live = snap?.live?.active ? snap.live : null;
  const draw = live?.draw;
  $('drawBtn').disabled = endBusy || !draw?.canOffer;
  $('drawText').textContent = draw?.offeredBy === 'us' ? 'Draw offered' : 'Offer draw';
  $('resignBtn').disabled = endBusy || !live;
  $('drawOffer').hidden = draw?.offeredBy !== 'them';
  $('offerText').textContent = 'Your opponent offers a draw';
  $('offerYes').disabled = $('offerNo').disabled = endBusy;
  // The question goes away with the game or the offer it was about.
  if (askBox.open && (asking?.game !== gameKey() || !ASK[asking.what].ok(live))) askBox.close();
}
$('resignBtn').addEventListener('click', () => ask('resign'));
$('drawBtn').addEventListener('click', () => ask('offer'));
$('offerYes').addEventListener('click', () => ask('accept'));
$('offerNo').addEventListener('click', () => endAction('/api/draw', { action: 'decline' }));
askBox.addEventListener('click', (e) => { if (closesDialog(e, askBox)) askBox.close(); });
$('askYes').addEventListener('click', () => {
  const q = ASK[asking.what];
  askBox.close();
  endAction(q.path, q.body);
});

// ---------------- chat ----------------
// Shares its place with the move list. The chat belongs to one game: a new game starts empty.

const chatBox = $('chatBox');
const chatList = $('chatList');
const chatInput = $('chatInput');
const chatTabs = [$('tabMoves'), $('tabChat')];
const idleTabs = [$('idleTabMoves'), $('idleTabChat')];  // the same tabs without a game
let chatFor = null;    // account and game on screen
let chatRead = 0;      // messages of the opponent that were seen
let chatBusy = false;

// The move list stays at the newest move, unless the person scrolled up. app.js jumps to the end
// with every move, and a hidden list loses its place.
const moveList = $('moves');
let movesUp = false;
let movesTop = 0;
let movesGame = null;
function placeMoves() {
  if (moveList.hidden) return;
  const id = snap?.live?.id ?? null;
  if (id !== movesGame) { movesGame = id; movesUp = false; }
  moveList.scrollTop = movesUp ? movesTop : moveList.scrollHeight;
}
moveList.addEventListener('scroll', () => {
  if (moveList.hidden || !moveList.clientHeight) return;
  movesTop = moveList.scrollTop;
  movesUp = moveList.scrollHeight - movesTop - moveList.clientHeight > 24;
});
new MutationObserver(placeMoves).observe(moveList, { childList: true });
new ResizeObserver(placeMoves).observe(moveList);

function showTab(chat) {
  // Both views switch together, so the chosen tab is still open when the game starts.
  for (const tabs of [chatTabs, idleTabs]) {
    tabs.forEach((t, i) => {
      const on = (i === 1) === chat;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
  }
  for (const id of ['moves', 'moveCount', 'idleMoves', 'idleCount']) $(id).hidden = chat;
  for (const id of ['chatBox', 'idleChat']) $(id).hidden = !chat;
  renderChat();
  if (chat) chatList.scrollTop = chatList.scrollHeight;
  else placeMoves();
}

function renderChat() {
  const live = snap?.live;
  const list = live?.chat || [];
  const key = live ? `${snap.selectedUid} ${live.id}` : null;
  if (key !== chatFor) {
    chatInput.value = '';
    chatRead = 0;
    chatFor = key;
    drawMessages(chatList, []);
  }
  // Stay at the newest message unless the person scrolled up to read.
  const atEnd = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight < 24;
  if (list.length) chatList.querySelector('.chat-none')?.remove();
  const { uid, id } = { uid: snap?.selectedUid, id: live?.id };
  const drew = drawMessages(chatList, list, async (index, old, text) => {
    const r = await post('/api/chat/edit', { uid, gameId: id, index, old, text });
    if (!r.ok) say(r.error);
    return r.ok;
  });
  if (drew && atEnd) chatList.scrollTop = chatList.scrollHeight;
  if (!list.length && !chatList.firstChild) {
    const none = document.createElement('p');
    none.className = 'chat-none';
    none.textContent = 'No messages yet';
    chatList.append(none);
  }
  const theirs = list.filter((m) => !m.mine).length;
  if (!chatBox.hidden) chatRead = theirs;
  const fresh = Math.max(0, theirs - chatRead);
  $('chatNew').hidden = !fresh;
  $('chatNew').textContent = fresh > 9 ? '9+' : String(fresh);
  $('tabChat').setAttribute('aria-label', fresh ? `Chat, ${fresh} new` : 'Chat');
  $('chatSend').disabled = chatBusy || !live || !chatInput.value.trim();
}
addEventListener('jax:state', () => { if (snap) queueMicrotask(renderChat); });

chatTabs.forEach((t, i) => t.addEventListener('click', () => {
  showTab(i === 1);
  if (i === 1 && matchMedia('(pointer: fine)').matches) chatInput.focus();
}));
idleTabs.forEach((t, i) => t.addEventListener('click', () => showTab(i === 1)));
for (const tabs of [chatTabs, idleTabs]) {
  tabs[0].parentElement.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const chat = chatBox.hidden;
    showTab(chat);
    tabs[chat ? 1 : 0].focus();
  });
}
chatInput.addEventListener('input', renderChat);
$('chatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text || chatBusy) return;
  const at = chatFor;
  chatBusy = true;
  renderChat();
  const r = await post('/api/chat', { text });
  chatBusy = false;
  // The text stays in the box when it could not be sent.
  if (!r.ok) say(r.error);
  else if (chatFor === at && chatInput.value.trim() === text) chatInput.value = '';
  chatList.scrollTop = chatList.scrollHeight;
  renderChat();
});

// ---------------- dark board ----------------

const darkBoard = $('darkBoard');
try { darkBoard.checked = localStorage.getItem('catfish-dark-board') === '1'; } catch { /* stays bright */ }
document.documentElement.toggleAttribute('data-dark-board', darkBoard.checked);
darkBoard.addEventListener('change', () => {
  document.documentElement.toggleAttribute('data-dark-board', darkBoard.checked);
  try { localStorage.setItem('catfish-dark-board', darkBoard.checked ? '1' : '0'); } catch { /* only this visit */ }
});

// ---------------- piece set ----------------

const PIECE_SETS = [...$('pieceSets').children].map((b) => b.dataset.set);
function setPieces(name) {
  const set = PIECE_SETS.includes(name) ? name : PIECE_SETS[0];
  document.documentElement.dataset.pieces = set;
  for (const b of $('pieceSets').children) b.setAttribute('aria-pressed', String(b.dataset.set === set));
  try { localStorage.setItem('jax:pieces', set); } catch { /* the choice just is not kept */ }
}
let savedSet = null;
try { savedSet = localStorage.getItem('jax:pieces'); } catch { /* use the first set */ }
setPieces(savedSet);
$('pieceSets').addEventListener('click', (e) => {
  const b = e.target.closest('.piece-set');
  if (b) setPieces(b.dataset.set);
});

// ---------------- tooltips ----------------

// Labels from the other scripts, said in a few words. Account and game ids get no label.
const TIPS = [
  [/^Show this account on the dashboard.*/, 'Show on the board'],
  [/^Cancel this account's search.*/, 'Stop searching'],
  [/^Turn off auto-queue.*/, 'Turn off auto queue'],
  [/^Queue this account \((.*?)\).*/, (_, mode) => (mode ? `Queue ${modeName(mode)}` : 'Queue this account')],
  [/^Remove from Catfish.*/, 'Remove from Catfish'],
  [/^Queue every idle account.*/, 'Queue all idle accounts'],
  [/^Checkmate updates its rankings.*/, 'Updates once a day'],
  [/^Sign in with a Google account$/, ''],
  [/^Open the dashboard at http:\/\/(\S+).*/, 'Only works on $1'],
  [/^\w+ \u00b7 (\d+)s \+ (\d+)s per move$/, (_, s, add) => (+add ? `${s / 60} min, +${add} s a move` : `${s / 60} min each`)],
  [/^[A-Za-z0-9]{20,}$|^\d{4}-\d\d-\d\dT.*/, ''],
  [/^already beat this opponent today$/, 'Already beat them today'],
  [/^opponent made fewer than 10 moves$/, 'Under 10 moves'],
  [/^(win|loss|draw)$/, (r) => r[0].toUpperCase() + r.slice(1)],
  [/^void$/, 'Unrated'],
];
function tipText(text) {
  const hit = TIPS.find(([find]) => find.test(text));
  return hit ? text.replace(hit[0], hit[1]) : tidy(text);
}
setTipText(tipText);

// ---------------- remove confirmation ----------------
// accounts.js asks with the browser's confirm box. Ask in the page first, then let it continue.

const dialog = $('confirmDialog');
let removeUid = null;
$('accountList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act="remove"]');
  if (!b || b.disabled || removeUid === b.dataset.uid) return;
  e.stopPropagation();
  removeUid = b.dataset.uid;
  dialog.showModal();
}, true);
$('confirmYes').addEventListener('click', () => {
  const b = $('accountList').querySelector(`button[data-act="remove"][data-uid="${CSS.escape(removeUid || '')}"]`);
  const ask = window.confirm;
  window.confirm = () => true;
  try { b?.click(); } finally { window.confirm = ask; dialog.close(); }
});
dialog.addEventListener('click', (e) => { if (closesDialog(e, dialog)) dialog.close(); });
dialog.addEventListener('close', () => { removeUid = null; });

// The first state can arrive before this file has loaded.
if (!snap) {
  fetch('/api/state', { cache: 'no-store' }).then((r) => r.json())
    .then((s) => { if (!snap) dispatchEvent(new CustomEvent('jax:state', { detail: s })); }).catch(() => {});
}

// ---------------- automatic messages ----------------

const autoFields = { start: $('autoStart'), end: $('autoEnd') };
const autoWaiting = new Set(); // fields being saved
addEventListener('jax:state', () => {
  for (const [when, field] of Object.entries(autoFields)) {
    const text = snap?.settings?.autoChat?.[when];
    if (text !== undefined && field !== document.activeElement && !autoWaiting.has(when)) field.value = text;
  }
});
for (const [when, field] of Object.entries(autoFields)) {
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) field.blur(); });
  field.addEventListener('change', async () => {
    autoWaiting.add(when);
    const text = field.value.trim();
    const r = await post('/api/settings', { autoChat: { [when]: text } });
    autoWaiting.delete(when);
    if (r.ok) toast(text ? 'Message saved' : 'Message turned off'); else say(r.error);
  });
}

// ---------------- sounds ----------------

const muteBtn = $('muteBtn');
function showMuted() {
  const label = sounds.muted ? 'Unmute sounds' : 'Mute sounds';
  muteBtn.setAttribute('aria-pressed', String(sounds.muted));
  muteBtn.setAttribute('aria-label', label);
  muteBtn.dataset.tip = label;
}
muteBtn.addEventListener('click', () => { setMuted(!sounds.muted); showMuted(); });
addEventListener('storage', showMuted); // muted in another tab
showMuted();

const soundVolume = $('soundVolume');
const soundVolumeOut = $('soundVolumeOut');
if (soundVolume) {
  const showVolume = (pct) => {
    const min = Number(soundVolume.min) || 0;
    const max = Number(soundVolume.max) || 100;
    const fill = max > min ? ((pct - min) / (max - min)) * 100 : 0;
    soundVolume.value = String(pct);
    soundVolumeOut.textContent = `${pct}%`;
    soundVolume.style.setProperty('--fill', `${Math.max(0, Math.min(100, fill))}%`);
  };
  showVolume(Math.round(sounds.volume * 100));
  soundVolume.addEventListener('input', () => {
    const pct = Number(soundVolume.value);
    setVolume(pct / 100);
    // Moving the volume means wanting to hear it.
    if (sounds.muted) { setMuted(false); showMuted(); }
    showVolume(pct);
  });
  soundVolume.addEventListener('change', () => previewSound());
}
for (const [kind, id] of [['move', 'soundMove'], ['chat', 'soundChat'], ['turn', 'soundTurn'], ['end', 'soundEnd'], ['low', 'soundLow']]) {
  const box = $(id);
  if (!box) continue;
  box.checked = sounds[kind];
  box.addEventListener('change', (e) => setSound(kind, e.target.checked));
}
addEventListener('jax:chat', (e) => chatSound(e.detail));
// A move made here was already heard when the piece was set down.
addEventListener('jax:move', ({ detail: m }) => moveSound(m.san, `move ${m.id} ${m.ply}`, {
  mine: m.mine, promotion: m.promotion,
  // The sound for the end of the game already has a check in it.
  skipCheck: !!m.san?.includes('#') && sounds.end,
}));
let heardGame = null; // the running game, so an old result makes no sound when the page opens
let lowGame = null;
const lowHeard = new Set();
function warnLowTime(live) {
  if (!live?.active || !live.clocks) return;
  if (lowGame !== live.id) { lowGame = live.id; lowHeard.clear(); }
  for (const c of ['w', 'b']) {
    const cl = live.clocks[c];
    if (!cl?.ms) continue;
    const id = `low ${live.id} ${c}`;
    if (cl.ms <= 10_000 && !lowHeard.has(id)) { lowHeard.add(id); lowTimeSound(id); }
  }
}
addEventListener('jax:state', () => {
  const live = snap?.live;
  if (!live) return;
  if (live.active) {
    if (heardGame !== live.id) { heardGame = live.id; gameStartSound(live.id); }
    if (live.manual && live.turn === live.color) turnSound(`turn ${live.id} ${live.moveCount}`);
    warnLowTime(live);
  } else if (heardGame === live.id && live.result?.gameId === live.id) {
    heardGame = null;
    const how = live.result.result;
    if (how !== 'void') gameEndSound(live.id, String(live.resultReason || '').toUpperCase() === 'CHECKMATE');
  }
});
