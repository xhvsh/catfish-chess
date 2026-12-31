// Catfish: Checkmate Autopilot dashboard client
// Plain ES module, no build step. Talks to the local bot server over /api + SSE.

import { avatarHtml, installAvatarFallback } from './avatar.js';
import { BoardPlayback } from './boardPlayback.js';

installAvatarFallback();

const $ = (id) => document.getElementById(id);

const els = {
  statusPill: $('statusPill'), statusText: $('statusText'),
  engineChip: $('engineChip'), accountChip: $('accountChip'), accountChipAvatar: $('accountChipAvatar'), refreshBtn: $('refreshBtn'),
  tileLevel: $('tileLevel'), tileDelta: $('tileDelta'), tileStart: $('tileStart'),
  tilePeak: $('tilePeak'), tilePeakSub: $('tilePeakSub'),
  tileGames: $('tileGames'), tileRecord: $('tileRecord'), wdlBar: $('wdlBar'),
  tileStreak: $('tileStreak'), tileStreakSub: $('tileStreakSub'),
  liveKicker: $('liveKicker'), liveDot: $('liveDot'), liveTags: $('liveTags'),
  liveBody: $('liveBody'), emptyLive: $('emptyLive'),
  stripTop: $('stripTop'), stripBottom: $('stripBottom'),
  board: $('board'), resultBanner: $('resultBanner'), evalFill: $('evalFill'),
  evalBig: $('evalBig'), evalMeta: $('evalMeta'), searchStats: $('searchStats'), pvLine: $('pvLine'),
  moves: $('moves'), moveCount: $('moveCount'), gameMeta: $('gameMeta'),
  historyBody: $('historyBody'), historyCount: $('historyCount'),
  modes: $('modes'), playHint: $('playHint'), queueBtn: $('queueBtn'), cancelBtn: $('cancelBtn'),
  autoToggle: $('autoToggle'), chart: $('chart'), chartDelta: $('chartDelta'), formDots: $('formDots'),
  engineVersion: $('engineVersion'),
  movetime: $('movetime'), movetimeOut: $('movetimeOut'), analysis: $('analysis'), analysisOut: $('analysisOut'),
  threads: $('threads'), hash: $('hash'),
  logList: $('logList'), toast: $('toast'), clockNow: $('clockNow'),
};

const state = {
  data: null,
  connected: false,
  clockAt: 0,
  topColor: 'b',
  bottomColor: 'w',
  topClock: null,
  bottomClock: null,
  metaElapsed: null,
  boardAnimSeq: 0,
};

const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };

const prefersReducedMotion = () => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
};

const boardPlayback = new BoardPlayback({
  onChange: () => { if (state.data?.ready) renderLive(state.data); },
});
// Real time moves: off, every move stays on the board for a moment.
let realTime = false;
try { realTime = localStorage.getItem('catfish-real-time') === '1'; } catch { /* stays off */ }
$('realTimeMoves').checked = realTime;
$('realTimeMoves').addEventListener('change', (e) => {
  realTime = e.target.checked;
  try { localStorage.setItem('catfish-real-time', realTime ? '1' : '0'); } catch { /* only this visit */ }
  if (state.data?.ready) renderLive(state.data);
});

const NO_POINTS_LABEL = {
  FAST_RESIGN_NO_POINTS: 'fast resignation with little material lost',
  INVITE_NO_POINTS: 'invite game',
  TOO_FEW_MOVES: 'opponent made fewer than 10 moves',
  ALREADY_BEAT_TODAY: 'already beat this opponent today',
};

// ---------------- small helpers ----------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${Math.abs(n)}`;
const pad2 = (n) => String(n).padStart(2, '0');

function fmtClock(ms) {
  ms = Math.max(0, ms);
  if (ms >= 20000) {
    const total = Math.floor(ms / 1000);
    return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
  }
  const s = ms / 1000;
  return s < 10 ? s.toFixed(1) : String(Math.floor(s));
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${pad2(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${pad2(m % 60)}m`;
}

function fmtWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  const isYest = d.toDateString() === yest.toDateString();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return hm;
  if (isYest) return `Yest ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function fmtNodes(n) {
  if (n == null) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}G`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}
function fmtNps(n) {
  if (n == null) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} Mnps`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} knps`;
  return `${n} nps`;
}

function toast(msg, type = 'info', ms = 3000) {
  els.toast.textContent = msg;
  els.toast.className = `toast show ${type === 'error' ? 'error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { els.toast.className = 'toast'; }, ms);
}

async function api(path, body) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) {
      toast(j.error || `Request failed (${res.status})`, 'error');
      return { ok: false, ...j };
    }
    return j;
  } catch (e) {
    toast(`Server unreachable: ${e.message}`, 'error');
    return { ok: false, error: e.message };
  }
}

// ---------------- signature-gated rendering ----------------

const sig = {};
function changed(key, value) {
  const v = typeof value === 'string' ? value : JSON.stringify(value);
  if (sig[key] === v) return false;
  sig[key] = v;
  return true;
}

// ---------------- state intake ----------------

function applyState(s) {
  if (!s) return;
  if (!s.ready) {
    state.data = s;
    els.statusPill.dataset.state = s.status === 'error' ? 'error' : 'offline';
    els.statusText.textContent = s.status === 'error' ? `Error · ${s.error || 'failed to start'}` : 'Starting bot…';
    window.dispatchEvent(new CustomEvent('jax:state', { detail: s }));
    return;
  }
  state.data = s;
  // Only run local clock/elapsed extrapolation while a game is actually live; a finished
  // game's snapshot is frozen server-side and must not tick on the client either.
  state.clockAt = s.live?.clocks && s.live.active ? performance.now() : 0;
  render();
  window.dispatchEvent(new CustomEvent('jax:state', { detail: s }));
}

function render() {
  const s = state.data;
  if (!s || !s.ready) return;
  renderStatus(s);
  renderTiles(s);
  renderPlay(s);
  renderLive(s);
  renderHistory(s);
  renderChart(s);
  renderSettings(s);
  renderLog(s);
}

// ---------------- header / status ----------------

function renderStatus(s) {
  const q = s.queue || {};
  let key = s.status;
  let text = 'Idle · ready';
  if (s.status === 'queuing') { key = 'queuing'; text = `Searching for an opponent · ${q.modeLabel || s.settings?.mode || ''}`; }
  else if (s.status === 'joining') { key = 'joining'; text = 'Joining game…'; }
  else if (s.status === 'playing') {
    key = 'playing';
    const opp = s.live?.opponent;
    text = `Live${opp ? ` · vs ${opp.name}` : ''}`;
  } else if (s.status === 'settling') { key = 'settling'; text = 'Updating rating…'; }
  else if (s.status === 'error') { key = 'error'; text = s.statusDetail || 'Error'; }
  els.statusPill.dataset.state = key;
  els.statusText.textContent = text;

  const eng = s.engine || {};
  els.engineChip.textContent = `${eng.name || 'Stockfish'}${eng.ready ? '' : ' · standby'}`;
  els.accountChip.textContent = s.account?.isAnonymous
    ? `Guest · ${s.profile?.level ?? '-'}`
    : (s.profile?.username ? `${s.profile.username} · ${s.profile.level}` : (s.account?.uid ? s.account.uid.slice(0, 10) : '-'));
  if (els.accountChipAvatar) {
    const acc = s.account || {};
    const av = s.profile?.avatarUrl || acc.avatarUrl || '';
    const who = acc.isAnonymous ? 'Guest' : (s.profile?.username || acc.displayName || acc.email || 'Account');
    const key = `${av}|${who}`;
    if (els.accountChipAvatar.dataset.key !== key) {
      els.accountChipAvatar.dataset.key = key;
      els.accountChipAvatar.innerHTML = avatarHtml(av, who, 'chip-avatar');
    }
  }
}

// ---------------- tiles ----------------

function renderTiles(s) {
  const st = s.stats || {};
  if (!changed('tiles', [st, s.profile?.level, s.profile?.oldLevel])) return;

  els.tileLevel.textContent = st.level ?? '-';
  const delta = st.netDelta ?? 0;
  els.tileDelta.textContent = signed(delta);
  els.tileDelta.className = `delta-chip ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}`;
  els.tileStart.textContent = st.startLevel != null ? `start ${st.startLevel}` : '';

  els.tilePeak.textContent = st.peakLevel ?? '-';
  const peak = st.peakLevel ?? st.level ?? 0;
  const lvl = st.level ?? 0;
  els.tilePeakSub.textContent = peak > lvl ? `${peak - lvl} above current` : (st.ratedTracked > 0 ? 'At your peak' : 'Best level reached');

  els.tileGames.textContent = st.gamesAll ?? 0;
  const rate = st.gamesAll ? Math.round((st.winRate || 0) * 100) : 0;
  els.tileRecord.textContent = `${st.wins ?? 0}W · ${st.draws ?? 0}D · ${st.losses ?? 0}L${st.gamesAll ? ` · ${rate}%` : ''}`;
  const total = Math.max(1, st.gamesAll || 0);
  const [bw, bd, bl] = els.wdlBar.children;
  bw.style.width = st.gamesAll ? `${((st.wins || 0) / total) * 100}%` : '0';
  bd.style.width = st.gamesAll ? `${((st.draws || 0) / total) * 100}%` : '0';
  bl.style.width = st.gamesAll ? `${((st.losses || 0) / total) * 100}%` : '0';

  els.tileStreak.textContent = st.currentWinStreak ?? 0;
  els.tileStreakSub.textContent = `current · best ${st.bestWinStreak ?? 0} · ${st.streakDays ?? 0}d login streak`;
}

// ---------------- play controls ----------------

function renderPlay(s) {
  const modes = s.modes || [];
  if (changed('modes', modes)) {
    els.modes.innerHTML = modes.map((m) =>
      `<button class="mode" data-mode="${esc(m.id)}" title="${esc(m.title)} · ${m.gameTime}s + ${m.moveTime}s per move"><span class="mode-label">${esc(m.label)}</span><span class="mode-title">${esc(m.title)}</span></button>`
    ).join('');
  }
  const selected = s.settings?.mode;
  const busy = !!s.busy;
  for (const b of els.modes.querySelectorAll('.mode')) {
    b.classList.toggle('selected', b.dataset.mode === selected);
    b.disabled = busy;
  }

  const q = s.queue || {};
  const label = modes.find((m) => m.id === selected)?.label || selected || '';
  let btnText = `Queue ${label}`;
  if (s.status === 'queuing') btnText = `Searching ${q.modeLabel || label}…`;
  else if (s.status === 'joining') btnText = 'Joining game…';
  else if (s.status === 'playing') btnText = 'Game in progress';
  else if (s.status === 'settling') btnText = 'Updating rating…';
  else if (busy) btnText = 'Working…';
  els.queueBtn.textContent = btnText;
  els.queueBtn.disabled = busy;

  const canCancel = s.status === 'queuing' || !!s.settings?.autoQueue;
  els.cancelBtn.hidden = !canCancel;
  els.cancelBtn.textContent = s.status === 'queuing' ? 'Stop searching' : 'Turn off auto';
  els.cancelBtn.classList.toggle('danger', s.status === 'queuing');

  els.playHint.textContent = s.status === 'queuing' && q.coll ? `pool ${q.coll}` : (s.settings?.autoQueue ? 'auto-queue on' : '');
  if (document.activeElement !== els.autoToggle) els.autoToggle.checked = !!s.settings?.autoQueue;
}

// ---------------- live board ----------------

function parseFen(fen) {
  const rows = String(fen || '').split(' ')[0].split('/');
  const grid = [];
  for (let r = 0; r < 8; r++) {
    const row = new Array(8).fill(null);
    let f = 0;
    for (const ch of rows[r] || '') {
      if (ch >= '1' && ch <= '8') f += Number(ch);
      else { if (f < 8) row[f] = ch; f++; }
    }
    grid.push(row);
  }
  return grid;
}

function stripHtml(side, color, who, isBot) {
  const tag = isBot ? '<span class="p-you">BOT</span>' : '';
  const face = who?.avatarUrl ? avatarHtml(who.avatarUrl, who.name, 'p-avatar') : '';
  return `<span class="p-side ${color}">${color.toUpperCase()}</span>` +
    face +
    `<div class="p-id"><div class="p-line"><span class="p-name">${esc(who?.name || '-')}</span>${tag}` +
    `<span class="p-level">${who?.level ? `(${who.level})` : ''}</span></div><div class="p-material"></div></div>` +
    `<span class="p-clock">00:00</span>`;
}

// Below each name: the pieces that player has taken, and by how many points they are ahead.
// The big pieces come first, so a narrow row cuts off pawns.
const PIECES = [['p', 8, 1, 'pawn'], ['n', 2, 3, 'knight'], ['b', 2, 3, 'bishop'], ['r', 2, 5, 'rook'], ['q', 1, 9, 'queen']];
function materialHtml(fen, color) {
  const placed = String(fen || '').split(' ')[0];
  const count = (side, p) => placed.split(side === 'w' ? p.toUpperCase() : p).length - 1;
  const them = color === 'w' ? 'b' : 'w';
  const points = (side) => PIECES.reduce((sum, [p, , value]) => sum + count(side, p) * value, 0);
  const taken = PIECES.map(([p, start]) => Math.max(0, start - count(them, p)));
  // A pawn that became a piece is gone from the board, but nobody took it.
  taken[0] = Math.max(0, taken[0] - PIECES.slice(1).reduce((sum, [p, start]) => sum + Math.max(0, count(them, p) - start), 0));
  const lead = points(color) - points(them);
  const words = PIECES.flatMap(([, , , name], i) => (taken[i] ? [`${taken[i]} ${name}${taken[i] > 1 ? 's' : ''}`] : [])).join(', ');
  return (words ? `<span class="p-taken" role="img" aria-label="Taken: ${words}">${PIECES.map(([p], i) => `<i data-p="${p}"></i>`.repeat(taken[i])).reverse().join('')}</span>` : '') +
    (lead > 0 ? `<b aria-label="Ahead by ${lead}">+${lead}</b>` : '');
}

function castleRook(move) {
  if (!move?.san || !move.color) return null;
  const rank = move.color === 'w' ? '1' : '8';
  if (move.san.startsWith('O-O-O')) return { from: `a${rank}`, to: `d${rank}` };
  if (move.san.startsWith('O-O')) return { from: `h${rank}`, to: `f${rank}` };
  return null;
}

function animateSlide(fromEl, toEl, pieceEl, duration = 160) {
  if (!fromEl || !toEl || !pieceEl || prefersReducedMotion() || typeof pieceEl.animate !== 'function') return;
  const from = fromEl.getBoundingClientRect();
  const to = toEl.getBoundingClientRect();
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  if (!dx && !dy) return;
  pieceEl.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) translateY(-2.5%)` },
      { transform: 'translate(0px, 0px) translateY(-2.5%)' },
    ],
    { duration, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
  );
}

// Draw a position. `lm` is the move currently shown on the board (gold for Stockfish, blue
// for the opponent); `oppLm` keeps the opponent's previous move marked in blue even after
// Stockfish has answered. `animate` is set only when a new ply is being revealed.
function drawBoard({ fen, orient, lm, oppLm, usColor, animate = null }) {
  const grid = parseFen(fen);
  const lmOpp = !!lm && lm.color !== usColor;
  const oppMarks = new Set();
  if (oppLm && oppLm !== lm && oppLm.from && oppLm.to) { oppMarks.add(oppLm.from); oppMarks.add(oppLm.to); }
  let html = '';
  for (let rr = 0; rr < 8; rr++) {
    for (let ff = 0; ff < 8; ff++) {
      const gr = orient === 'w' ? rr : 7 - rr;
      const gf = orient === 'w' ? ff : 7 - ff;
      const file = 'abcdefgh'[gf];
      const rank = 8 - gr;
      const sq = file + rank;
      const light = (gf + gr) % 2 === 0;
      const piece = grid[gr][gf];
      let cls = `sq ${light ? 'light' : 'dark'}`;
      if (lm && (sq === lm.from || sq === lm.to)) cls += ` last ${lmOpp ? 'opp' : 'us'}`;
      if (oppMarks.has(sq)) cls += ' opp-last';
      if (animate && sq === animate.to) cls += ' moved';
      html += `<div class="${cls}" data-sq="${sq}">`;
      if (piece) {
        const isWhite = piece === piece.toUpperCase();
        html += `<span class="piece ${isWhite ? 'w' : 'b'}">${GLYPH[piece.toLowerCase()] || ''}</span>`;
      }
      if (rr === 7) html += `<span class="coord file">${file}</span>`;
      if (ff === 0) html += `<span class="coord rank">${rank}</span>`;
      html += '</div>';
    }
  }
  els.board.innerHTML = html;
  if (animate && animate.from && animate.to) {
    const fromEl = els.board.querySelector(`.sq[data-sq="${animate.from}"]`);
    const toEl = els.board.querySelector(`.sq[data-sq="${animate.to}"]`);
    animateSlide(fromEl, toEl, toEl?.querySelector('.piece'));
    // Castling also moves the rook; slide it along with the king.
    const rook = castleRook(animate);
    if (rook) {
      const rf = els.board.querySelector(`.sq[data-sq="${rook.from}"]`);
      const rt = els.board.querySelector(`.sq[data-sq="${rook.to}"]`);
      animateSlide(rf, rt, rt?.querySelector('.piece'));
    }
  }
}

function renderLive(s) {
  const live = s.live;
  const has = !!live;
  // Played by hand, a held move would cost thinking time.
  boardPlayback.realTime = realTime || !!live?.manual;
  boardPlayback.sync(has ? live : null);
  els.liveBody.hidden = !has;
  els.emptyLive.classList.toggle('show', !has);
  els.liveKicker.textContent = has && live.active ? 'Live board' : has ? 'Last game' : 'Live board';
  els.liveDot.classList.toggle('on', has && live.active);

  const tags = [];
  if (has) {
    if (live.modeLabel) tags.push(`<span class="tag gold">${esc(live.modeLabel)}</span>`);
    if (live.color) tags.push(`<span class="tag">${live.color === 'w' ? 'White' : 'Black'}</span>`);
    if (live.active) {
      tags.push(live.waitingFor === 'us'
        ? '<span class="tag green">Your move</span>'
        : '<span class="tag">Opponent to move</span>');
    } else if (live.result) {
      const r = live.result.result;
      tags.push(`<span class="tag ${r === 'win' ? 'green' : r === 'loss' ? 'red' : r === 'draw' ? 'blue' : ''}">${esc(String(r || '').toUpperCase())}</span>`);
    }
    const oppMove = boardPlayback.opponentLastMove();
    if (oppMove?.san) tags.push(`<span class="tag opp-last" title="Opponent's last move">Opponent: ${esc(oppMove.san)}</span>`);
  }
  if (s.engine?.ready === false) tags.push('<span class="tag red">Engine offline</span>');
  const tagsHtml = tags.join('');
  if (changed('liveTags', tagsHtml)) els.liveTags.innerHTML = tagsHtml;

  if (!has) return;

  // ---- board ----
  // The board can run a little behind the game. The opponent's last move stays marked after Stockfish's reply.
  const view = boardPlayback.view;
  const orient = live.color === 'b' ? 'b' : 'w';
  const lm = view.lastMove || null;
  const oppLm = boardPlayback.opponentLastMove();
  if (changed('board', [live.id, orient, view.fen, lm?.i, lm?.from, lm?.to, oppLm?.i, oppLm?.from, oppLm?.to, live.color])) {
    const isReveal = view.revealSeq > 0 && view.revealSeq !== state.boardAnimSeq;
    drawBoard({
      fen: view.fen || live.fen,
      orient,
      lm,
      oppLm,
      usColor: live.color === 'b' ? 'b' : 'w',
      animate: isReveal ? lm : null,
    });
    state.boardAnimSeq = view.revealSeq;
    if (isReveal) dispatchEvent(new CustomEvent('jax:move', { detail: { id: live.id, ply: view.ply, san: lm?.san, mine: lm?.color === live.color, promotion: lm?.promotion || null } }));
  }

  // ---- player strips ----
  const topColor = orient === 'w' ? 'b' : 'w';
  const bottomColor = orient === 'w' ? 'w' : 'b';
  state.topColor = topColor;
  state.bottomColor = bottomColor;
  if (changed('strips', [live.id, topColor, bottomColor, live.white, live.black, live.color])) {
    els.stripTop.innerHTML = stripHtml('top', topColor, topColor === 'w' ? live.white : live.black, topColor === live.color);
    els.stripBottom.innerHTML = stripHtml('bottom', bottomColor, bottomColor === 'w' ? live.white : live.black, bottomColor === live.color);
    state.topClock = els.stripTop.querySelector('.p-clock');
    state.bottomClock = els.stripBottom.querySelector('.p-clock');
    state.metaElapsed = els.gameMeta.querySelector('#metaElapsed');
  }
  const shown = view.fen || live.fen;
  if (changed('material', [live.id, topColor, shown, live.white, live.black])) {
    els.stripTop.querySelector('.p-material').innerHTML = materialHtml(shown, topColor);
    els.stripBottom.querySelector('.p-material').innerHTML = materialHtml(shown, bottomColor);
  }
  els.stripTop.classList.toggle('you', topColor === live.color);
  els.stripBottom.classList.toggle('you', bottomColor === live.color);
  els.stripTop.classList.toggle('turn', !!live.active && live.turn === topColor);
  els.stripBottom.classList.toggle('turn', !!live.active && live.turn === bottomColor);
  tick();

  // ---- eval + engine readout ----
  if (changed('eval', [live.eval, live.search, live.waitingFor, live.active])) {
    const ev = live.eval;
    if (ev) {
      els.evalBig.textContent = ev.text;
      els.evalBig.className = `eval-big ${ev.value > 0 ? 'pos' : ev.value < 0 ? 'neg' : ''}`;
    } else {
      els.evalBig.textContent = '-';
      els.evalBig.className = 'eval-big';
    }
    let fill = 50;
    if (ev) {
      if (ev.type === 'mate') fill = ev.value > 0 ? 100 : ev.value < 0 ? 0 : 50;
      else fill = 100 / (1 + Math.exp(-(ev.cp ?? 0) / 300));
    }
    els.evalFill.style.height = `${Math.max(3, Math.min(97, fill))}%`;

    const srch = live.search;
    if (srch) {
      const meta = srch.preview
        ? `Preview${srch.depth != null ? ` · depth ${srch.depth}` : ''}`
        : `Engine move${srch.chosenSan ? `: ${srch.chosenSan}` : ''}${srch.depth != null ? ` · depth ${srch.depth}` : ''}`;
      els.evalMeta.textContent = meta;
      const bits = [];
      if (srch.nodes != null) bits.push(`${fmtNodes(srch.nodes)} nodes`);
      if (srch.nps != null) bits.push(fmtNps(srch.nps));
      if (srch.elapsedMs != null) bits.push(`${srch.elapsedMs} ms`);
      els.searchStats.textContent = bits.join(' · ');
      const pv = srch.pvSan?.length ? srch.pvSan.join(' ') : (srch.pv || []).join(' ');
      els.pvLine.innerHTML = pv ? `<span class="pv-tag">PV</span>${esc(pv)}` : '';
    } else {
      els.evalMeta.textContent = live.active
        ? (live.waitingFor === 'them' ? 'Opponent is thinking…' : 'Stockfish is selecting a move…')
        : 'No engine analysis';
      els.searchStats.textContent = '';
      els.pvLine.innerHTML = '';
    }
  }

  // ---- moves ----
  // Moves are coloured by side (blue = opponent, gold = Stockfish) and the highlight follows
  // the ply currently shown on the board, so the board and move list stay in step.
  if (changed('moves', [live.id, live.moves?.length || 0, view.ply])) {
    const pairs = live.moves || [];
    if (!pairs.length) {
      els.moves.innerHTML = `<span class="mv-empty">${live.active ? 'Waiting for the first move…' : 'No moves recorded'}</span>`;
      els.moveCount.textContent = '0';
    } else {
      let html = '';
      let count = 0;
      for (const p of pairs) {
        html += `<span class="mv-num">${p.n}.</span>`;
        for (const [slot, color] of [['white', 'w'], ['black', 'b']]) {
          const m = p[slot];
          if (!m) continue;
          const flatIdx = (Number(p.n) - 1) * 2 + (slot === 'white' ? 0 : 1);
          const isShownLast = flatIdx === view.ply - 1;
          const side = color === live.color ? 'us' : 'opp';
          html += `<span class="mv ${side}${isShownLast ? ' last' : ''}">${esc(m.san || '?')}</span>`;
          count++;
        }
      }
      els.moves.innerHTML = html;
      els.moveCount.textContent = `${count} ${count === 1 ? 'ply' : 'plies'}`;
      els.moves.scrollTop = els.moves.scrollHeight;
    }
  }

  // ---- game meta ----
  if (changed('meta', [live.id, live.modeLabel, live.color, live.opponent?.name, live.opponent?.level, live.startedAt])) {
    const opp = live.opponent || {};
    els.gameMeta.innerHTML =
      `<div class="gm"><div class="gm-k">Mode</div><div class="gm-v">${esc(live.modeLabel || '-')} · ${live.color === 'w' ? 'White' : 'Black'}</div></div>` +
      `<div class="gm"><div class="gm-k">Opponent</div><div class="gm-v" title="${esc(opp.uid || '')}">${esc(opp.name || '-')}${opp.level ? ` (${opp.level})` : ''}</div></div>` +
      `<div class="gm"><div class="gm-k">Elapsed</div><div class="gm-v" id="metaElapsed">${fmtDuration(live.elapsedMs)}</div></div>` +
      `<div class="gm"><div class="gm-k">Game</div><div class="gm-v" title="${esc(live.id)}">${esc(String(live.id || '').slice(0, 14))}…</div></div>`;
    state.metaElapsed = els.gameMeta.querySelector('#metaElapsed');
  }
  if (state.metaElapsed) {
    const add = live.active && state.clockAt ? performance.now() - state.clockAt : 0;
    state.metaElapsed.textContent = fmtDuration((live.elapsedMs || 0) + add);
  }

  // ---- result banner ----
  const bannerKey = !live.active && live.result ? [live.id, live.result.result, live.result.delta] : null;
  if (changed('banner', bannerKey)) {
    if (!bannerKey) {
      els.resultBanner.hidden = true;
      els.resultBanner.innerHTML = '';
    } else {
      const r = live.result;
      const cls = ['win', 'loss', 'draw', 'void'].includes(r.result) ? r.result : 'draw';
      let elo = '';
      if (r.result === 'void') elo = '<span>Unrated · no rating change</span>';
      else if (r.oldLevel != null && r.newLevel != null) {
        const d = r.delta ?? (r.newLevel - r.oldLevel);
        elo = `<b>${r.oldLevel}</b> → <b>${r.newLevel}</b> <span class="${d > 0 ? 'up' : d < 0 ? 'down' : ''}">(${signed(d)})</span>`;
      }
      const note = r.noPoints ? `<div class="rb-note">No rating points: ${esc(NO_POINTS_LABEL[r.noPoints] || r.noPoints)}</div>` : '';
      els.resultBanner.className = `result-banner ${cls}`;
      els.resultBanner.innerHTML =
        `<div class="rb-result">${esc(String(r.result || '').toUpperCase())}</div>` +
        `<div class="rb-reason">${esc(r.reasonLabel || r.reason || '')}</div>` +
        (elo ? `<div class="rb-elo">${elo}</div>` : '') + note;
      els.resultBanner.hidden = false;
    }
  }
}

function tick() {
  const s = state.data;
  const live = s?.live;
  if (!live || !live.clocks) return;
  const active = !!live.active;
  const elapsed = active && state.clockAt ? performance.now() - state.clockAt : 0;
  const serverNow = live.clocks.serverNow + elapsed;
  for (const side of ['top', 'bottom']) {
    const color = side === 'top' ? state.topColor : state.bottomColor;
    const c = live.clocks[color];
    const el = side === 'top' ? state.topClock : state.bottomClock;
    if (!c || !el) continue;
    // Clocks only run while the game is live. When the game ends the server sends the frozen
    // remaining times with ticking=false and the display stops right there.
    const ticking = active && !!c.ticking;
    const rem = c.ms - (ticking ? Math.max(0, serverNow - live.clocks.serverNow) : 0);
    el.textContent = fmtClock(rem);
    el.classList.toggle('ticking', ticking);
    el.classList.toggle('low', rem <= 20000 && active);
  }
  if (state.metaElapsed && state.clockAt && active) {
    state.metaElapsed.textContent = fmtDuration((live.elapsedMs || 0) + elapsed);
  }
}

// ---------------- history table ----------------

function renderHistory(s) {
  const games = s.history || [];
  if (!changed('history', [s.history, s.stats?.tracked])) return;
  els.historyCount.textContent = `${s.stats?.tracked ?? games.length} tracked${s.stats?.tracked > games.length ? ` · showing latest ${games.length}` : ''}`;
  if (!games.length) {
    els.historyBody.innerHTML = '<tr class="empty-row"><td colspan="7">No games yet. Queue a time control to start.</td></tr>';
    return;
  }
  els.historyBody.innerHTML = games.map((g) => {
    const res = ['win', 'loss', 'draw', 'void'].includes(g.result) ? g.result : 'void';
    const label = res === 'win' ? 'WIN' : res === 'loss' ? 'LOSS' : res === 'draw' ? 'DRAW' : 'VOID';
    const d = g.delta ?? 0;
    const elo = res === 'void' || g.oldLevel == null
      ? '<span class="h-delta flat">-</span>'
      : `<span class="${g.oldLevel}">${g.oldLevel} → ${g.newLevel}</span> <span class="h-delta ${d > 0 ? 'up' : d < 0 ? 'down' : 'flat'}">${signed(d)}</span>`;
    const note = g.noPoints ? `<span class="h-note" title="${esc(NO_POINTS_LABEL[g.noPoints] || g.noPoints)}">no pts</span>` : '';
    const reason = res === 'void' ? 'Draw timeout' : (g.reasonLabel || g.reason || '');
    return `<tr>` +
      `<td title="${esc(g.endedAt || '')}">${esc(fmtWhen(g.endedAt))}<span class="h-sub">${esc(fmtDuration(g.durationMs))}</span></td>` +
      `<td>${esc(g.modeLabel || g.modeId || '-')}</td>` +
      `<td><span class="h-color ${g.color === 'b' ? 'b' : ''}"></span>${g.color === 'w' ? 'White' : 'Black'}</td>` +
      `<td title="${esc(g.opponent?.uid || '')}">${esc(g.opponent?.name || '-')}<span class="h-sub">${g.opponent?.level ?? ''}</span></td>` +
      `<td><span class="h-badge ${res}">${label}</span><span class="h-sub">${esc(reason)}</span></td>` +
      `<td class="num">${elo}${note}</td>` +
      `<td class="num">${g.plies ?? '-'}</td>` +
      `</tr>`;
  }).join('');
}

// ---------------- rating chart + form ----------------

function renderChart(s) {
  const st = s.stats || {};
  const history = s.history || [];
  if (!changed('chart', [s.history, st.startLevel, st.level, st.peakLevel])) return;

  const delta = st.netDelta ?? 0;
  els.chartDelta.textContent = signed(delta);
  els.chartDelta.className = `delta-chip ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}`;

  const reversed = history.slice().reverse(); // oldest first
  const rated = reversed.filter((g) => g.rated && g.result !== 'void' && g.newLevel != null);
  const pts = [];
  if (rated.length) {
    const capped = (st.tracked ?? 0) > history.length && reversed[0]?.oldLevel != null;
    const first = capped ? reversed[0].oldLevel : (st.startLevel ?? reversed[0].oldLevel ?? rated[0].oldLevel);
    if (first != null) pts.push({ level: first, start: true });
    for (const g of rated) pts.push({ level: g.newLevel, at: g.endedAt });
  }

  if (pts.length < 2) {
    els.chart.innerHTML = `<div class="chart-empty">${pts.length === 1 ? `Rating starts at ${pts[0].level}. The curve appears after your first rated game.` : 'Your rating curve appears here after the first rated game.'}</div>`;
  } else {
    const W = 360, H = 156, padL = 34, padR = 12, padT = 14, padB = 18;
    const levels = pts.map((p) => p.level);
    const lo = Math.min(...levels) - 2;
    const hi = Math.max(...levels) + 2;
    const span = Math.max(hi - lo, 8);
    const x = (i) => padL + (i / (pts.length - 1)) * (W - padL - padR);
    const y = (v) => padT + (1 - (v - lo) / span) * (H - padT - padB);
    const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.level).toFixed(1)}`).join(' ');
    const area = `${line} L${x(pts.length - 1).toFixed(1)},${H - padB} L${x(0).toFixed(1)},${H - padB} Z`;
    const mid = (lo + hi) / 2;
    let dots = '';
    for (let i = 0; i < pts.length; i++) {
      const last = i === pts.length - 1;
      if (pts.length > 26 && !last && i % Math.ceil(pts.length / 26) !== 0) continue;
      dots += `<circle class="chart-dot${last ? ' last' : ''}" cx="${x(i).toFixed(1)}" cy="${y(pts[i].level).toFixed(1)}" r="${last ? 4 : 2.2}"></circle>`;
    }
    const fill = Math.max(4, Math.min(96, ((st.level ?? levels[levels.length - 1]) - Math.max(100, lo - 40)) / (Math.max(100, hi + 40) - Math.max(100, lo - 40)) * 100));
    els.chart.innerHTML =
      `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Rating over time">` +
      `<defs><linearGradient id="chartGrad" x1="0" x2="0" y1="0" y2="1">` +
      `<stop offset="0" stop-color="#e3b25a" stop-opacity="0.34"/><stop offset="1" stop-color="#e3b25a" stop-opacity="0"/>` +
      `</linearGradient></defs>` +
      `<line class="chart-grid" x1="${padL}" x2="${W - padR}" y1="${padT}" y2="${padT}"></line>` +
      `<line class="chart-grid" x1="${padL}" x2="${W - padR}" y1="${y(mid).toFixed(1)}" y2="${y(mid).toFixed(1)}" stroke-dasharray="2 4"></line>` +
      `<line class="chart-grid" x1="${padL}" x2="${W - padR}" y1="${H - padB}" y2="${H - padB}"></line>` +
      `<text class="chart-label" x="2" y="${padT + 3}">${Math.round(hi)}</text>` +
      `<text class="chart-label" x="2" y="${(y(mid) + 3).toFixed(1)}">${Math.round(mid)}</text>` +
      `<text class="chart-label" x="2" y="${H - padB + 3}">${Math.round(lo)}</text>` +
      `<path class="chart-area" d="${area}"></path>` +
      `<path class="chart-line" d="${line}"></path>` +
      dots +
      `</svg>`;
    void fill;
  }

  // form dots (newest first)
  const form = st.form || [];
  els.formDots.innerHTML = form.length
    ? form.map((r) => `<span class="fdot ${esc(r)}" title="${esc(r)}"></span>`).join('')
    : '<span class="muted" style="font-size:11.5px">no games yet</span>';
}

// ---------------- settings ----------------

function setRangeFill(input) {
  const min = Number(input.min), max = Number(input.max), v = Number(input.value);
  input.style.setProperty('--fill', `${((v - min) / (max - min)) * 100}%`);
}

function renderSettings(s) {
  const eng = s.engine || {};
  const cfg = s.settings?.engine || {};
  els.engineVersion.textContent = eng.name ? `${eng.name}${eng.ready ? '' : ' · standby (starts on queue)'}` : '-';

  const sync = (input, value, out, fmt) => {
    if (document.activeElement === input) return;
    if (value == null) return;
    input.value = value;
    if (out) out.textContent = fmt(value);
    setRangeFill(input);
  };
  sync(els.movetime, cfg.movetimeMs, els.movetimeOut, (v) => `${v} ms`);
  sync(els.analysis, cfg.analysisMs, els.analysisOut, (v) => (Number(v) === 0 ? 'off' : `${v} ms`));
  sync(els.threads, cfg.threads);
  sync(els.hash, cfg.hash);
}

const selUid = () => state.data?.selectedUid || state.data?.account?.uid || null;

async function pushEngine() {
  const engine = {
    movetimeMs: Number(els.movetime.value),
    analysisMs: Number(els.analysis.value),
    threads: Number(els.threads.value),
    hash: Number(els.hash.value),
  };
  await api('/api/settings', { uid: selUid(), engine });
}

// ---------------- event log ----------------

function renderLog(s) {
  const logs = (s.logs || []).slice().reverse(); // newest first
  if (!changed('log', logs)) return;
  if (!logs.length) {
    els.logList.innerHTML = '<div class="log-empty">Nothing logged yet.</div>';
    return;
  }
  els.logList.innerHTML = logs.slice(0, 60).map((l) => {
    const t = new Date(l.t);
    const hms = Number.isNaN(t.getTime()) ? '' : `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;
    const lvl = ['info', 'warn', 'error'].includes(l.level) ? l.level : 'info';
    return `<div class="log-item"><span class="log-t">${hms}</span><span class="log-l ${lvl}">${lvl}</span><span class="log-m">${esc(l.msg)}</span></div>`;
  }).join('');
}

// ---------------- events ----------------

els.modes.addEventListener('click', async (e) => {
  const btn = e.target.closest('.mode');
  if (!btn || btn.disabled) return;
  await api('/api/settings', { uid: selUid(), mode: btn.dataset.mode });
});

els.queueBtn.addEventListener('click', async () => {
  const s = state.data;
  if (!s) return;
  els.queueBtn.disabled = true;
  const r = await api('/api/queue', { uid: selUid(), mode: s.settings?.mode });
  if (!r.ok) renderPlay(s);
});

els.cancelBtn.addEventListener('click', async () => {
  await api('/api/cancel', { uid: selUid() });
});

els.autoToggle.addEventListener('change', async () => {
  const on = els.autoToggle.checked;
  const r = await api('/api/auto', { uid: selUid(), enabled: on, mode: state.data?.settings?.mode });
  if (!r.ok) els.autoToggle.checked = !on;
});

els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.classList.add('spin');
  setTimeout(() => els.refreshBtn.classList.remove('spin'), 450);
  await api('/api/sync', { uid: selUid() });
});

els.movetime.addEventListener('input', () => { els.movetimeOut.textContent = `${els.movetime.value} ms`; setRangeFill(els.movetime); });
els.analysis.addEventListener('input', () => { els.analysisOut.textContent = Number(els.analysis.value) === 0 ? 'off' : `${els.analysis.value} ms`; setRangeFill(els.analysis); });
els.movetime.addEventListener('change', pushEngine);
els.analysis.addEventListener('change', pushEngine);
els.threads.addEventListener('change', pushEngine);
els.hash.addEventListener('change', pushEngine);

// ---------------- connection ----------------

let pollTimer = null;

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (state.connected) return;
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      const j = await res.json();
      if (j && j.ready) applyState(j);
    } catch { /* server still down */ }
  }, 1500);
}

function connect() {
  let es;
  try { es = new EventSource('/api/events'); } catch { startPolling(); return; }
  es.addEventListener('state', (e) => {
    try {
      const s = JSON.parse(e.data);
      if (s.ready) state.connected = true;
      applyState(s);
    } catch { /* ignore malformed frame */ }
  });
  es.addEventListener('chat', (e) => { try { dispatchEvent(new CustomEvent('jax:chat', { detail: JSON.parse(e.data) })); } catch { /* ignore malformed frame */ } });
  es.onopen = () => { state.connected = true; };
  es.onerror = () => { state.connected = false; startPolling(); };
  setTimeout(() => { if (!state.data) startPolling(); }, 1800);
}

// fetch an initial snapshot right away; SSE takes over as soon as it connects
fetch('/api/state', { cache: 'no-store' })
  .then((r) => r.json())
  .then((s) => applyState(s))
  .catch(() => {});
connect();

setInterval(tick, 100);
setInterval(() => { els.clockNow.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }, 1000);
els.clockNow.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
