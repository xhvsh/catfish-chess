// The Chats page. It stays open next to the dashboard and shows the chats of every account side by
// side, each with its own message field until Checkmate closes it. Only chats in which the other
// player wrote something are here.

import { avatarHtml, installAvatarFallback } from '/avatar.js';
import { flagHtml } from '/flag.js';
import { askFirst, drawMessages } from '/message.js';
import { modeName } from '/modes.js';
import { chatSound } from '/sounds.js';
import { toast } from '/toast.js';
import '/tip.js';
import { closesDialog } from '/dialog.js';

const $ = (id) => document.getElementById(id);
const grid = $('chats');
const chats = new Map(); // game id -> chat
const cards = new Map(); // game id -> card on the page
let accounts = [];
let loaded = false;

installAvatarFallback();

// ---------------- what was read ----------------

const READ = 'catfish-chats-read';
let read = null;
try { read = JSON.parse(localStorage.getItem(READ)); } catch { /* starts new */ }
const theirs = (c) => c.messages.filter((m) => !m.mine).length;
const fresh = (c) => Math.max(0, theirs(c) - (read?.[c.gameId] || 0));
function markRead(...some) {
  const news = some.filter((c) => c && fresh(c));
  read ||= {};
  if (!news.length) return false;
  for (const c of news) read[c.gameId] = theirs(c);
  try { localStorage.setItem(READ, JSON.stringify(read)); } catch { /* only this visit */ }
  return true;
}

// ---------------- words ----------------

const nameOf = (c) => { const n = c.opponent?.name || ''; return !n || n.startsWith('#AU#') ? 'Guest' : n; };
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function when(t) {
  const d = new Date(t);
  return d.toDateString() === new Date().toDateString() ? clock(t) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
const RESULT = { win: 'Won', loss: 'Lost', draw: 'Draw' };
function about(c) {
  const parts = [c.endedAt == null ? 'Playing now' : RESULT[c.result] || 'Played', modeName(c.modeLabel), when(c.startedAt)];
  const me = accounts.find((a) => a.uid === c.uid);
  if (accounts.length > 1 && me) parts.push(`as ${me.isAnonymous ? 'Guest' : me.username || 'Account'}`);
  return parts.filter(Boolean).join(', ');
}

// ---------------- delete ----------------

async function remove(c) {
  let r;
  try {
    const res = await fetch('/api/chats/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid: c.uid, gameId: c.gameId }) });
    r = await res.json();
    if (res.status === 404 && r.error === 'This chat is already gone') r.ok = true;
  } catch { r = { ok: false, error: 'Catfish is not running' }; }
  if (r.ok) { chats.delete(c.gameId); renderAll(); }
  return r;
}

const closed = () => [...chats.values()].filter((c) => !c.open && theirs(c));
const dialog = $('deleteDialog');
$('deleteClosed').addEventListener('click', () => {
  const n = closed().length;
  $('deleteTitle').textContent = n === 1 ? 'Delete the closed chat?' : `Delete ${n} closed chats?`;
  dialog.showModal();
});
$('deleteYes').addEventListener('click', async () => {
  dialog.close();
  for (const c of closed()) {
    const r = await remove(c);
    if (!r.ok) { toast(r.error || 'The chat could not be deleted', true); return; }
  }
});
dialog.addEventListener('click', (e) => { if (closesDialog(e, dialog)) dialog.close(); });

// ---------------- one chat ----------------

function makeCard(id) {
  const el = document.createElement('section');
  el.className = 'talk';
  el.innerHTML = `
    <header class="talk-head">
      <span class="talk-face"></span>
      <div class="talk-who"><div class="talk-name"></div><div class="talk-sub"></div></div>
      <span class="talk-until"></span>
      <button class="talk-delete" type="button" aria-label="Delete chat" data-tip="Delete chat"><svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M5 7h14M10 7V4.500h4V7M7 7l1 12.500h8L17 7"/></svg></button>
    </header>
    <div class="chat-list" role="log" tabindex="0" aria-label="Messages"></div>
    <form class="chat-form" autocomplete="off">
      <input class="field" maxlength="500" placeholder="Message" aria-label="Message">
      <button class="btn primary" type="submit" disabled>Send</button>
    </form>`;
  const find = (s) => el.querySelector(s);
  const list = find('.chat-list');
  const input = find('input');
  const send = find('.chat-form button');
  let head = '';
  let busy = false;
  let atEnd = true;

  const buttons = () => { send.disabled = busy || !input.value.trim(); };
  const toEnd = () => { list.scrollTop = list.scrollHeight; };

  async function change(index, old, text) {
    let r;
    try {
      const res = await fetch('/api/chat/edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid: chats.get(id).uid, gameId: id, index, old, text }) });
      r = await res.json();
    } catch { r = { ok: false, error: 'Catfish is not running' }; }
    if (!r.ok) toast(r.error || 'The message could not be changed', true);
    return r.ok;
  }

  function render() {
    const c = chats.get(id);
    const html = avatarHtml(c.opponent?.avatarUrl, nameOf(c)) + flagHtml(c.opponent?.country);
    if (html !== head) {
      head = html;
      find('.talk-face').innerHTML = avatarHtml(c.opponent?.avatarUrl, nameOf(c));
      const name = document.createElement('span');
      name.textContent = nameOf(c) + (c.opponent?.level != null ? ` (${c.opponent.level})` : '');
      name.title = name.textContent;
      find('.talk-name').innerHTML = flagHtml(c.opponent?.country);
      find('.talk-name').prepend(name);
      el.setAttribute('aria-label', `Chat with ${nameOf(c)}`);
    }
    find('.talk-sub').textContent = about(c);
    find('.talk-until').textContent = !c.open ? 'Closed' : c.endedAt == null ? '' : `Until ${clock(c.expireAt)}`;
    find('.talk-until').dataset.tip = c.open ? 'You can write until then' : 'Nobody can write here anymore';
    find('.chat-form').hidden = !c.open;
    el.classList.toggle('closed', !c.open);
    el.classList.toggle('fresh', fresh(c) > 0);
    if (drawMessages(list, c.messages, change) && atEnd) toEnd();
    buttons();
  }

  // Stay at the newest message unless the person scrolled up, also when the card changes its size.
  list.addEventListener('scroll', () => { atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24; });
  new ResizeObserver(() => { if (atEnd) toEnd(); }).observe(list);

  const seen = () => { if (markRead(chats.get(id))) renderAll(); };
  el.addEventListener('pointermove', seen);
  el.addEventListener('pointerdown', seen);
  el.addEventListener('focusin', seen);

  askFirst(find('.talk-delete'), 'Delete?', async () => {
    const r = await remove(chats.get(id));
    if (!r.ok) toast(r.error || 'The chat could not be deleted', true);
  });

  input.addEventListener('input', () => { seen(); buttons(); });
  find('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (busy || !text) return;
    busy = true;
    buttons();
    let r;
    try {
      const res = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid: chats.get(id).uid, gameId: id, text }) });
      r = await res.json();
    } catch { r = { ok: false, error: 'Catfish is not running' }; }
    busy = false;
    if (r.ok) {
      if (input.value.trim() === text) input.value = '';
      toEnd();
    } else toast(r.error || 'The message could not be sent', true);
    buttons();
  });
  return { el, render };
}

// ---------------- all chats ----------------

function renderAll() {
  // Open chats first, newest game first. New messages do not move a card, so typing is never disturbed.
  const all = [...chats.values()].filter(theirs).sort((a, b) => (b.open - a.open) || (b.startedAt - a.startedAt));
  const ids = new Set(all.map((c) => c.gameId));
  for (const [id, card] of cards) if (!ids.has(id)) { card.el.remove(); cards.delete(id); }
  let next = grid.firstChild;
  for (const c of all) {
    let card = cards.get(c.gameId);
    if (!card) cards.set(c.gameId, card = makeCard(c.gameId));
    if (card.el === next) next = next.nextSibling;
    else grid.insertBefore(card.el, next);
    card.render();
  }
  $('chatsNone').hidden = all.length > 0;
  $('deleteClosed').hidden = !all.some((c) => !c.open);
  $('chatsNone').textContent = loaded ? 'No chats' : 'Loading';
  const n = all.reduce((sum, c) => sum + fresh(c), 0);
  document.title = n ? `(${n}) Catfish Chats` : 'Catfish Chats';
}

// The mouse wheel moves the row sideways, except over messages that can scroll themselves.
grid.addEventListener('wheel', (e) => {
  if (e.deltaX || e.shiftKey || e.ctrlKey) return;
  const list = e.target.closest('.chat-list');
  if (list && list.scrollHeight > list.clientHeight) return;
  if (grid.scrollWidth <= grid.clientWidth) return;
  e.preventDefault();
  grid.scrollLeft += e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
}, { passive: false });

addEventListener('storage', (e) => {
  if (e.key !== READ) return;
  try { read = JSON.parse(e.newValue) || {}; } catch { return; }
  renderAll();
});

async function load() {
  let r;
  try { r = await (await fetch('/api/chats')).json(); } catch { r = null; }
  if (!r?.ok) { setTimeout(load, 1500); return; }
  accounts = r.accounts;
  chats.clear();
  for (const c of r.chats) chats.set(c.gameId, c);
  // On the first visit the old chats are not news.
  if (!read) markRead(...chats.values());
  loaded = true;
  renderAll();
}

const events = new EventSource('/api/events');
events.addEventListener('open', load); // also after Catfish was restarted
events.addEventListener('chat', (e) => {
  if (!loaded) return;
  const c = JSON.parse(e.data);
  if (c.gone) chats.delete(c.gameId); else { chats.set(c.gameId, c); chatSound(c); }
  renderAll();
});
