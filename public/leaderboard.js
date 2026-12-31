// Checkmate rankings panel.
//
// Self-contained UI layer for /api/leaderboard: injects its own topbar button,
// stylesheet and slide-over panel so the rest of the dashboard layout is untouched.
// Shows the official world/country rank, the live rating and the projected rank
// for the next daily leaderboard update, plus the top-10 leaders.

import { flagHtml } from './flag.js';
import { recordHtml } from '/record.js';

const POLL_MS = 60_000;
const FORCE_ON_OPEN_AFTER_MS = 15_000;
const DUE_RETRY_MS = 90_000;

const state = {
  open: false,
  data: null,
  error: null,
  loading: false,
  receivedAt: 0,
  tab: 'world',
  requestSeq: 0,
  dueFiredFor: 0,
};
let lastSnap = null;
let pollTimer = null;
let tickTimer = null;

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '-';
}
function signed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return `${n > 0 ? '+' : n < 0 ? '−' : '±'}${Math.abs(n).toLocaleString('en-US')}`;
}
function pct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : null;
}
function fmtAgo(seconds) {
  if (!(seconds >= 0)) return 'just now';
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
function fmtCountdown(ms) {
  if (!(ms > 0)) return 'due now';
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function uidOf(snap) {
  return snap?.selectedUid || snap?.account?.uid || null;
}
function sigOf(snap) {
  const st = snap?.stats || {};
  return [uidOf(snap) || '-', st.gamesAll ?? 0, st.level ?? 0, st.wins ?? 0, st.draws ?? 0].join('|');
}

// ---------- DOM scaffolding ----------

function injectCss() {
  if (document.querySelector('link[data-jax-leaderboard]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/leaderboard.css';
  link.dataset.jaxLeaderboard = '';
  document.head.appendChild(link);
}

const ICON_REFRESH = '<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v4.5h-4.5"/></svg>';

function makeOpenButton() {
  if ($('openRankings')) return $('openRankings');
  const btn = document.createElement('button');
  btn.className = 'btn plain';
  btn.type = 'button';
  btn.id = 'openRankings';
  btn.setAttribute('aria-controls', 'rankingsPanel');
  btn.setAttribute('aria-expanded', 'false');
  btn.textContent = 'Rankings';
  const anchor = $('openSettings') || $('openAccounts');
  if (anchor?.parentNode) anchor.parentNode.insertBefore(btn, anchor);
  else (document.querySelector('.topbar') || document.body).appendChild(btn);
  return btn;
}

function makePanel() {
  let panel = $('rankingsPanel');
  if (panel) return panel;
  panel = document.createElement('section');
  panel.className = 'panel';
  panel.id = 'rankingsPanel';
  panel.setAttribute('aria-label', 'Checkmate rankings');
  panel.hidden = true;
  panel.innerHTML = `
    <div class="lb-head">
      <div class="lb-title">
        <h2>Rankings</h2>
        <div class="lb-meta">
          <span class="lb-live" id="lbLive" data-state="idle"><i class="lb-dot"></i><span id="lbLiveText">Loading</span></span>
          <span class="lb-next" id="lbNext"></span>
        </div>
      </div>
      <div class="lb-head-actions">
        <button class="icon-btn lb-refresh" id="lbRefresh" type="button" title="Refresh rankings" aria-label="Refresh rankings">${ICON_REFRESH}</button>
      </div>
    </div>
    <div class="lb-body" id="lbBody"></div>`;
  const anchor = $('settingsPanel');
  if (anchor?.parentNode) anchor.parentNode.insertBefore(panel, anchor.nextSibling);
  else document.body.appendChild(panel);
  $('lbRefresh', panel)?.addEventListener('click', () => load({ force: true, manual: true }));
  panel.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-lb-tab]');
    if (tab) {
      const next = tab.dataset.lbTab === 'country' ? 'country' : 'world';
      if (next === state.tab) return;
      const from = panel.querySelector('[data-lb-tab][aria-pressed="true"]')?.getBoundingClientRect();
      state.tab = next;
      renderBody();
      slideTab(panel, from);
      return;
    }
    if (e.target.closest('[data-lb-action="retry"]')) load({ force: true });
  });
  return panel;
}

// The list is drawn anew with every tab, so the white background starts at the old tab and
// slides to the new one.
function slideTab(panel, from) {
  const tab = panel.querySelector('[data-lb-tab][aria-pressed="true"]');
  if (!tab) return;
  tab.focus({ preventScroll: true });
  if (!from || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const to = tab.getBoundingClientRect();
  const timing = { duration: 320, easing: 'cubic-bezier(.16, 1, .3, 1)' };
  tab.animate([
    { left: `${from.left - to.left}px`, width: `${from.width}px` },
    { left: '0px', width: `${to.width}px` },
  ], { ...timing, pseudoElement: '::before' });
  tab.animate([{ color: '#a0a0a0' }, { color: '#000' }], timing);
  panel.querySelectorAll('.lb-list, .lb-mine').forEach((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 }));
}

// ---------- data loading ----------

function selectedUid() {
  return uidOf(lastSnap);
}

async function load({ force = false, manual = false } = {}) {
  const seq = ++state.requestSeq;
  state.loading = true;
  updateChrome();
  try {
    const uid = selectedUid();
    const qs = new URLSearchParams();
    if (uid) qs.set('uid', uid);
    if (force) qs.set('refresh', '1');
    const res = await fetch(`/api/leaderboard?${qs.toString()}`, { cache: 'no-store' });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (seq !== state.requestSeq) return;
    if (!res.ok || !body?.ok) {
      const raw = body?.error || `Leaderboard request failed (${res.status})`;
      throw new Error(/unknown account/i.test(raw) ? 'No account selected yet.' : raw);
    }
    const sameUid = state.data?.uid === body.uid;
    if (!sameUid) state.tab = 'world';
    state.data = body;
    state.error = null;
    state.receivedAt = Date.now();
  } catch (e) {
    if (seq !== state.requestSeq) return;
    state.error = e?.message || 'Leaderboard is unavailable';
  } finally {
    if (seq === state.requestSeq) {
      state.loading = false;
      render();
    }
  }
}

// ---------- rendering helpers ----------

function avatarHtml(url, name, cls = 'lb-avatar') {
  const clean = String(name || '').replace(/^#AU#/, '').trim();
  const initial = esc((clean || '?').charAt(0).toUpperCase());
  if (url && /^https:\/\//i.test(String(url))) {
    return `<span class="${cls} avatar-fallback" data-initial="${initial}"><img src="${esc(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()"></span>`;
  }
  return `<span class="${cls} avatar-fallback" aria-hidden="true">${initial}</span>`;
}

// Checkmate stores guests as "#AU#" and an id.
function playerName(name) {
  return /^#AU#/.test(String(name || '')) ? 'Guest' : String(name || 'Unknown');
}

function deltaHtml(delta) {
  const n = Number(delta);
  if (delta == null || !Number.isFinite(n) || n === 0) return '';
  return `<span class="lb-delta ${n > 0 ? 'up' : 'down'}" title="${n > 0 ? 'Up' : 'Down'} ${num(Math.abs(n))} places">${n > 0 ? '\u25b2' : '\u25bc'} ${num(Math.abs(n))}</span>`;
}

// Your place now and where you land at the next update, side by side.
function renderYou(data) {
  const a = data.account;
  const o = data.official;
  const p = a.isAnonymous ? null : data.projected;
  const rules = data.rules || {};
  const country = a.countryName || a.country || null;
  const place = (rank) => (rank ? `#${num(rank)}` : 'None');
  const row = (label, now, next, delta) => `<tr><th scope="row">${label}</th><td>${now}</td><td>${next}${delta}</td></tr>`;

  const rows = [row('World', place(o.rankGlobal), p ? place(p.rankGlobal) : 'None', a.isRanked ? deltaHtml(p?.deltaGlobal) : '')];
  if (country) rows.push(row(flagHtml(a.country) || esc(country), place(o.rankCountry), p ? place(p.rankCountry) : 'None', a.isRanked ? deltaHtml(p?.deltaCountry) : ''));
  const gain = p && a.rankedRating ? p.rating - a.rankedRating : 0;
  rows.push(row('Rating', a.rankedRating ? num(a.rankedRating) : 'None', num(p ? p.rating : a.rating),
    gain ? `<span class="lb-delta ${gain > 0 ? 'up' : 'down'}">${signed(gain)}</span>` : ''));

  const left = Math.max(0, (rules.minWins ?? 3) - (a.wins || 0));
  let note = 'The next place is an estimate from your rating right now. New games by other players are not counted.';
  if (a.isAnonymous) note = 'Guests are not ranked. Sign in with Google or email to enter the rankings.';
  else if (!p) note = `Not ranked yet. You need ${esc(rules.minWins ?? 3)} online wins in total and a game in the last ${esc(rules.activityDays ?? 30)} days${left ? `, so ${left} more ${left === 1 ? 'win' : 'wins'}` : ''}.`;

  const better = [];
  if (pct(o.betterThanGlobal) && o.rankGlobal) better.push(`<div><dt>${pct(o.betterThanGlobal)}</dt><dd>of players worldwide</dd></div>`);
  if (pct(o.betterThanCountry) && o.rankCountry) better.push(`<div><dt>${pct(o.betterThanCountry)}</dt><dd>of players in ${esc(country || 'your country')}</dd></div>`);

  return `<section class="lb-you-card" aria-label="Your ranking">
    <div class="lb-me">
      ${avatarHtml(a.avatarUrl, playerName(a.username), 'lb-avatar lg')}
      <div class="lb-me-id"><strong>${esc(playerName(a.username))}</strong>${recordHtml(a.wins, a.draws, a.losses, num)}</div>
    </div>
    <table class="lb-places">
      <thead><tr><td></td><th scope="col">Now</th><th scope="col">Next update</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table>
    ${better.length ? `<div class="lb-better"><h3>You are ahead of</h3><dl>${better.join('')}</dl></div>` : ''}
    <p class="lb-note">${note}</p>
  </section>`;
}

function rowHtml(l, extra = '') {
  return `<li class="lb-row${l.isYou ? ' you' : ''}${extra}">
    <span class="lb-rank">${l.rank != null ? num(l.rank) : ''}</span>
    ${avatarHtml(l.avatarUrl, playerName(l.username))}
    <span class="lb-player"><span class="lb-player-name">${esc(playerName(l.username))}</span>${l.isYou ? '<span class="lb-you">You</span>' : ''}</span>
    <span class="lb-cc">${flagHtml(l.country)}</span>
    <span class="lb-wins">${num(l.wins)} wins</span>
    <span class="lb-rating">${num(l.rating)}</span>
  </li>`;
}

// The top ten, with your own row always under it when you are further down.
function renderLeaders(data) {
  const rk = data.rankings;
  const a = data.account;
  const o = data.official;
  const hasCountry = !!rk.country;
  if (state.tab === 'country' && !hasCountry) state.tab = 'world';
  const countryTab = state.tab === 'country' && hasCountry;
  const rows = (countryTab ? rk.leadersCountry : rk.leadersGlobal) || [];
  const countryName = rk.countryName || rk.country || 'Country';
  const total = countryTab ? o.totalCountry : o.totalGlobal;
  const myRank = countryTab ? o.rankCountry : o.rankGlobal;
  const mine = myRank && !rows.some((l) => l.isYou)
    ? rowHtml({ rank: myRank, username: a.username, avatarUrl: a.avatarUrl, country: a.country, wins: a.wins, rating: a.rankedRating ?? a.rating, isYou: true }, ' mine')
    : '';

  return `<section class="lb-leaders" aria-label="Top players">
    <div class="lb-card-head">
      <h3>Top ${rows.length || ''} <span>${total ? `of ${num(total)}` : ''}</span></h3>
      <div class="seg lb-tabs" role="group" aria-label="Region">
        <button type="button" data-lb-tab="world" aria-pressed="${!countryTab}">World</button>
        ${hasCountry ? `<button type="button" data-lb-tab="country" aria-pressed="${countryTab}">${flagHtml(rk.country, { label: false })}${esc(countryName)}</button>` : ''}
      </div>
    </div>
    ${rows.length ? `<ol class="lb-list">${rows.map((l) => rowHtml(l)).join('')}</ol>` : '<p class="lb-note">No ranked players yet.</p>'}
    ${mine ? `<ol class="lb-list lb-mine">${mine}</ol>` : ''}
  </section>`;
}

function renderSkeleton() {
  // The same boxes as the loaded page, so nothing moves when the rankings arrive.
  const bar = (w, h = 12) => `<span class="sk" style="width:${w}px;height:${h}px"></span>`;
  const ranked = !!lastSnap?.account && !lastSnap.account.isAnonymous;
  const names = [96, 148, 104, 84, 92, 78, 98, 88, 108, 94];
  const line = (w) => `<li class="lb-row"><span class="lb-rank">${bar(14)}</span><span class="sk lb-avatar"></span><span class="lb-player">${bar(w)}</span><span class="lb-cc"><span class="sk flag"></span></span><span class="lb-wins">${bar(60)}</span><span class="lb-rating">${bar(38)}</span></li>`;
  return `<section class="lb-you-card sk-in" aria-hidden="true">
    <div class="lb-me"><span class="sk lb-avatar lg"></span><div class="lb-me-id lb-sk-id">${bar(96, 14)}${bar(72)}</div></div>
    <table class="lb-places">
      <thead><tr><td></td><th>${bar(28)}</th><th>${bar(72)}</th></tr></thead>
      <tbody>${[40, 32, 44].map((w) => `<tr><th>${bar(w)}</th><td>${bar(56, 14)}</td><td>${bar(64, 14)}</td></tr>`).join('')}</tbody>
    </table>
    ${ranked ? `<div class="lb-better">${bar(104, 14)}<dl>${`<div class="lb-sk-pct">${bar(64, 20)}${bar(120)}</div>`.repeat(2)}</dl></div>` : ''}
    <div class="lb-note lb-sk-note">${bar(260)}${bar(190)}${ranked ? bar(230) : ''}</div>
  </section>
  <section class="lb-leaders sk-in" role="status" aria-label="Loading rankings">
    <div class="lb-card-head">${bar(128, 14)}<span class="sk lb-sk-tabs"></span></div>
    <ol class="lb-list">${names.map(line).join('')}</ol>
    ${ranked ? `<ol class="lb-list lb-mine">${line(72)}</ol>` : ''}
  </section>`;
}

function renderBody() {
  const body = $('lbBody');
  if (!body) return;
  const panel = $('rankingsPanel');
  const scroll = panel ? panel.scrollTop : 0;
  const waited = !!body.querySelector('.sk');
  if (state.data) {
    body.innerHTML = `${renderYou(state.data)}${renderLeaders(state.data)}`;
    if (state.error) {
      body.insertAdjacentHTML('afterbegin', `<p class="lb-note lb-warn">Showing saved rankings. ${esc(state.error)}</p>`);
    }
  } else if (state.error) {
    body.innerHTML = `<div class="lb-empty">
      <p>${esc(state.error)}</p>
      <button class="btn ghost small" type="button" data-lb-action="retry">Try again</button>
    </div>`;
  } else {
    body.innerHTML = renderSkeleton();
  }
  if (panel) panel.scrollTop = scroll;
  if (waited && !body.querySelector('.sk') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const el of body.children) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
  }
}

function liveState() {
  if (state.data) {
    if (state.data.stale || state.error) return 'stale';
    return 'live';
  }
  if (state.error) return 'error';
  return 'idle';
}

function updateChrome() {
  const live = $('lbLive');
  const text = $('lbLiveText');
  const refresh = $('lbRefresh');
  if (!live || !text) return;
  const mode = liveState();
  if (live.dataset.state !== mode) live.dataset.state = mode;
  const age = state.data ? Math.max(0, (Number(state.data.ageMs) || 0) / 1000 + (Date.now() - state.receivedAt) / 1000) : 0;
  let label;
  if (state.loading && !state.data) label = 'Loading';
  else if (state.data) {
    label = `${mode === 'stale' ? 'Saved copy, checked' : 'Checked'} ${fmtAgo(age)}`;
  } else if (state.error) label = 'Unavailable';
  else label = 'Loading';
  text.textContent = label;
  live.title = state.error || '';
  if (refresh) {
    refresh.disabled = state.loading;
    refresh.setAttribute('aria-busy', state.loading ? 'true' : 'false');
  }
}

function updateNext() {
  const el = $('lbNext');
  if (!el) return;
  const rk = state.data?.rankings;
  const nextMs = rk?.nextUpdateAt ? Date.parse(rk.nextUpdateAt) : NaN;
  if (!Number.isFinite(nextMs)) {
    el.textContent = '';
    return;
  }
  const left = nextMs - Date.now();
  el.textContent = left > 0 ? `Next update in ${fmtCountdown(left)}` : 'Update due now';
  el.title = `Checkmate updates its rankings about once a day, next around ${fmtDateTime(rk.nextUpdateAt) || ''}`;
}

function tick() {
  updateChrome();
  updateNext();
  const rk = state.data?.rankings;
  const nextMs = rk?.nextUpdateAt ? Date.parse(rk.nextUpdateAt) : NaN;
  if (Number.isFinite(nextMs) && Date.now() >= nextMs && state.open && !state.loading) {
    if (state.dueFiredFor !== nextMs && Date.now() - state.dueFiredFor > DUE_RETRY_MS) {
      state.dueFiredFor = nextMs;
      load({ force: true });
    }
  }
}

function render() {
  renderBody();
  updateChrome();
  updateNext();
}

// ---------- panel open / close ----------

function startTimers() {
  stopTimers();
  tickTimer = setInterval(tick, 1000);
  pollTimer = setInterval(() => {
    if (state.open && !state.loading) load({ force: false });
  }, POLL_MS);
}
function stopTimers() {
  if (tickTimer) clearInterval(tickTimer);
  if (pollTimer) clearInterval(pollTimer);
  tickTimer = null;
  pollTimer = null;
}

function openRankings() {
  const panel = makePanel();
  const btn = $('openRankings');
  state.open = true;
  panel.hidden = false;
  btn?.setAttribute('aria-expanded', 'true');
  const uid = selectedUid();
  if (state.data && uid && state.data.uid !== uid) {
    state.data = null;
    state.error = null;
    state.tab = 'world';
  }
  render();
  startTimers();
  const oldEnough = Date.now() - state.receivedAt > FORCE_ON_OPEN_AFTER_MS;
  load({ force: !state.data || oldEnough });
}

function closeRankings({ focus = false } = {}) {
  const panel = $('rankingsPanel');
  const btn = $('openRankings');
  if (!state.open || !panel) return;
  state.open = false;
  panel.hidden = true;
  btn?.setAttribute('aria-expanded', 'false');
  stopTimers();
  if (focus) btn?.focus();
}

function toggleRankings() {
  if (state.open) closeRankings();
  else openRankings();
}

// ---------- wiring ----------

let lastSig = null;
function onState(e) {
  const snap = e.detail;
  if (!snap?.ready) return;
  lastSnap = snap;
  const sig = sigOf(snap);
  if (sig === lastSig) return;
  const prev = lastSig;
  lastSig = sig;
  if (!state.open || prev === null) return;
  const uid = uidOf(snap);
  if (state.data && uid && state.data.uid !== uid) {
    state.data = null;
    state.error = null;
    state.tab = 'world';
    render();
  }
  if (!state.loading) load({ force: true });
}

function init() {
  injectCss();
  const btn = makeOpenButton();
  makePanel();
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleRankings();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!state.open) return;
    const t = e.target;
    // The other two buttons close it on click, together with opening their own panel.
    if (t.closest?.('#rankingsPanel, #openRankings, #openAccounts, #openSettings')) return;
    closeRankings();
  }, true);
  document.addEventListener('click', (e) => {
    if (!state.open) return;
    // Accounts/Settings are mutually exclusive with Rankings, including keyboard activation.
    if (e.target.closest?.('#openAccounts, #openSettings')) closeRankings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.open) return;
    if (document.querySelector('dialog[open]')) return;
    closeRankings({ focus: true });
  });
  addEventListener('jax:state', onState);
  // Restore the open panel if the dashboard re-rendered the topbar/panel away.
  // (ui.js only toggles its own panels, so this is just a safety net for hot reloads.)
  window.addEventListener('jax:leaderboard-refresh', () => { if (state.open) load({ force: true }); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();

export { load as _loadLeaderboard, state as _leaderboardState };
