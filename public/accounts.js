// Catfish: accounts panel (one bot per account, all running side by side)
// Lists every Checkmate account stored on this PC and its live bot status. "Show" only
// changes which account the dashboard is looking at; every account keeps its own bot, tokens,
// queue and game, so several accounts can search and play at the same time. Each row can
// queue/cancel/remove that account without touching the others. Adding an account (guest,
// email, Google) never interrupts an account that is already playing. All Firebase work for
// the bots happens server-side; the browser SDK is only used for the Google popup, which
// returns an ID token + refresh token that are posted to /api/accounts/google.

import { initializeApp } from './vendor/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from './vendor/firebase-auth.js';
import { avatarHtml, installAvatarFallback } from './avatar.js';

installAvatarFallback();

const $ = (id) => document.getElementById(id);
const els = {
  card: $('accountCard'),
  list: $('accountList'),
  hint: $('accountHint'),
  guestBtn: $('newGuestBtn'),
  guestLevel: $('guestLevel'),
  queueAllBtn: $('queueAllBtn'),
  googleBtn: $('googleBtn'),
  emailForm: $('emailForm'),
  emailInput: $('emailInput'),
  emailPassword: $('emailPassword'),
  emailBtn: $('emailBtn'),
  localHint: $('accountLocalHint'),
  toast: $('toast'),
};

// Public Firebase web config of the Checkmate project (matches src/config.js).
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  authDomain: 'checkmate-17950.firebaseapp.com',
  projectId: 'checkmate-17950',
};

let auth = null;
try {
  auth = getAuth(initializeApp(FIREBASE_CONFIG));
} catch (e) {
  console.warn('[accounts] Firebase popup SDK unavailable:', e?.message || e);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let last = null;
let busyAction = false;

function toast(msg, type = 'info', ms = 3200) {
  if (!els.toast) return;
  els.toast.textContent = msg;
  els.toast.className = `toast show ${type === 'error' ? 'error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { els.toast.className = 'toast'; }, ms);
}

async function post(path, body) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) return { ok: false, ...j, error: j.error || `Request failed (${res.status})` };
    return j;
  } catch (e) {
    return { ok: false, error: `Server unreachable: ${e.message}` };
  }
}

async function refreshState() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    const s = await r.json();
    if (s) { last = s; render(); }
  } catch { /* server still starting */ }
}

const isGuest = (a) => a.isAnonymous === true || a.provider === 'anonymous';
const isBusy = (a) => a?.busy === true || ['queuing', 'joining', 'playing', 'settling'].includes(a?.status);

function titleOf(a) {
  if (isGuest(a)) return 'Guest';
  const uname = a.username && !String(a.username).startsWith('#AU#') ? a.username : null;
  return uname || a.displayName || (a.email ? String(a.email).split('@')[0] : 'Account');
}

function subOf(a) {
  const bits = [];
  if (isGuest(a)) {
    bits.push(`Guest ID ${String(a.uid || '').slice(0, 10)}…`);
  }
  if (a.level != null && Number.isFinite(Number(a.level))) bits.push(`Level ${a.level}`);
  if (a.games != null && Number.isFinite(Number(a.games))) bits.push(`${a.games} game${Number(a.games) === 1 ? '' : 's'}`);
  // Last, so a long address is what gets cut when the row is narrow.
  if (!isGuest(a) && a.email) bits.push(a.email);
  return bits.join(' · ');
}

function providerTag(a) {
  if (isGuest(a)) return 'Guest';
  if (a.provider === 'google.com') return 'Google';
  if (a.provider === 'password') return 'Email';
  return 'Checkmate';
}

function runtimeOf(a) {
  const q = a.queue || {};
  const st = a.status || 'idle';
  if (st === 'queuing') return { key: 'queuing', text: `Searching ${q.modeLabel || a.modeLabel || ''}`.trim() };
  if (st === 'joining') return { key: 'joining', text: a.statusDetail || 'Joining…' };
  if (st === 'playing') {
    const opp = a.live?.opponent;
    return { key: 'playing', text: opp ? `Playing vs ${opp}` : 'Playing', title: a.live?.modeLabel || '' };
  }
  if (st === 'settling') return { key: 'settling', text: 'Updating rating…' };
  if (st === 'error') return { key: 'error', text: 'Error', title: a.statusDetail || '' };
  if (st === 'offline') return { key: 'offline', text: 'Offline' };
  if (a.autoQueue) return { key: 'idle', text: 'Idle · auto-queue on' };
  return { key: 'idle', text: 'Idle' };
}

function rowControls(a, accounts) {
  const selected = a.selected === true;
  const st = a.status || 'idle';
  const busy = isBusy(a);
  let html = '';
  if (selected) html += '<span class="acc-badge active">Shown</span>';
  else html += `<button class="btn ghost acc-btn" type="button" data-act="select" data-uid="${esc(a.uid)}" title="Show this account on the dashboard (its bot keeps running either way)">Show</button>`;

  if (st === 'queuing' || (!busy && a.autoQueue && st === 'idle')) {
    html += `<button class="btn ghost danger acc-btn" type="button" data-act="cancel" data-uid="${esc(a.uid)}" title="${st === 'queuing' ? 'Cancel this account\'s search (other accounts are not affected)' : 'Turn off auto-queue for this account'}">Cancel</button>`;
  } else if (!busy) {
    const label = a.modeLabel ? `Queue ${a.modeLabel}` : 'Queue';
    html += `<button class="btn ghost acc-btn" type="button" data-act="queue" data-uid="${esc(a.uid)}" title="Queue this account (${esc(a.modeLabel || a.mode || '')}) without touching other accounts">${esc(label)}</button>`;
  } else if (a.autoQueue) {
    html += `<button class="btn ghost acc-btn" type="button" data-act="cancel" data-uid="${esc(a.uid)}" title="Turn off auto-queue for this account (the current game continues)">Auto off</button>`;
  }

  if (!busy && accounts.length > 1) {
    html += `<button class="btn ghost danger acc-btn" type="button" data-act="remove" data-uid="${esc(a.uid)}" title="Remove from Catfish (its history stays on this PC)">Remove</button>`;
  }
  return html;
}

function render() {
  if (!els.list) return;
  const accounts = Array.isArray(last?.accounts) ? last.accounts : [];
  const running = accounts.filter(isBusy).length;
  const ready = !!(last && last.ready);

  if (!last || !ready) {
    els.hint.textContent = last?.status === 'error' ? 'Bot failed to start' : '';
  } else if (busyAction) {
    els.hint.textContent = 'Working…';
  } else {
    els.hint.textContent = `${accounts.length} account${accounts.length === 1 ? '' : 's'}${running ? ` · ${running} running` : ''}`;
  }

  if (!accounts.length) {
    els.list.innerHTML = ready ? '<div class="account-empty">No accounts yet.</div>' : `<div class="sk-in" role="status" aria-label="Loading accounts"><div class="account-row"><span class="sk account-avatar"></span><div class="account-info"><span class="sk" style="width:120px;height:14px"></span><span class="sk" style="width:170px;height:12px;margin-top:8px"></span></div></div><div class="account-row"><span class="sk account-avatar"></span><div class="account-info"><span class="sk" style="width:96px;height:14px"></span><span class="sk" style="width:150px;height:12px;margin-top:8px"></span></div></div><div class="account-row"><span class="sk account-avatar"></span><div class="account-info"><span class="sk" style="width:110px;height:14px"></span><span class="sk" style="width:160px;height:12px;margin-top:8px"></span></div></div></div>`;
  } else {
    els.list.innerHTML = accounts.map((a) => {
      const selected = a.selected === true || a.uid === last?.selectedUid || a.uid === last?.account?.uid;
      const title = titleOf(a);
      const rt = runtimeOf(a);
      const busy = isBusy(a);
      return `<div class="account-row${selected ? ' active' : ''}${busy ? ' busy' : ''}" data-uid="${esc(a.uid)}">` +
        `<button type="button" class="avatar-btn" data-act="picture" data-uid="${esc(a.uid)}" title="Edit profile" aria-label="Edit the profile of ${esc(title)}">${avatarHtml(a.avatarUrl, title, 'account-avatar')}<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M4 8.500h3.500L9 6h6l1.500 2.500H20V19H4zM12 10.500a3 3 0 1 0 0 6a3 3 0 1 0 0-6z"/></svg></button>` +
        `<div class="account-info">` +
          `<div class="account-name"><button type="button" class="account-title" data-act="picture" data-uid="${esc(a.uid)}" title="Edit profile">${esc(title)}</button><span class="acc-tag">${esc(providerTag(a))}</span></div>` +
          `<div class="account-sub" title="${esc(a.uid || '')}">${esc(subOf(a) || a.uid || '')}</div>` +
          `<div class="account-runtime"><span class="acc-status ${esc(rt.key)}" title="${esc(rt.title || '')}"><i></i>${esc(rt.text)}</span></div>` +
        `</div>` +
        `<div class="account-btns">${busyAction ? rowControls(a, accounts).replace(/<button /g, '<button disabled ') : rowControls(a, accounts)}</div>` +
        `</div>`;
    }).join('');
  }

  const locked = busyAction || !ready;
  if (els.guestBtn) els.guestBtn.disabled = locked;
  if (els.guestLevel) els.guestLevel.disabled = locked;
  if (els.queueAllBtn) {
    els.queueAllBtn.disabled = locked;
    els.queueAllBtn.title = 'Queue every idle account at once, each in its own time control';
  }
  if (els.googleBtn) {
    els.googleBtn.disabled = locked;
    els.googleBtn.title = location.hostname === 'localhost' ? 'Sign in with a Google account' : 'Open the dashboard at http://localhost:8787 to use Google sign-in';
  }
  if (els.emailBtn) els.emailBtn.disabled = locked;
  if (els.emailInput) els.emailInput.disabled = locked;
  if (els.emailPassword) els.emailPassword.disabled = locked;
}

async function run(fn) {
  if (busyAction) return;
  busyAction = true;
  render();
  try {
    await fn();
  } catch (e) {
    toast(e?.message || String(e), 'error');
  } finally {
    busyAction = false;
  }
  await refreshState();
}

// ---------------- actions ----------------

els.guestBtn.addEventListener('click', () => run(async () => {
  const level = els.guestLevel ? Number(els.guestLevel.value) : undefined;
  const r = await post('/api/accounts/anonymous', { activate: true, ...(Number.isFinite(level) ? { level } : {}) });
  if (!r.ok) return toast(r.error || 'Could not create a guest account', 'error', 4500);
}));

if (els.queueAllBtn) {
  els.queueAllBtn.addEventListener('click', () => run(async () => {
    const r = await post('/api/queue-all', {});
    if (!r.ok) return toast(r.error || 'Could not queue accounts', 'error');
    const n = Array.isArray(r.queued) ? r.queued.length : 0;
    const skip = Array.isArray(r.skipped) ? r.skipped.length : 0;
    if (!n) toast(skip ? 'All accounts are already busy' : 'No accounts to queue');
  }));
}

els.list.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || btn.disabled) return;
  const { act, uid } = btn.dataset;
  if (act === 'select') {
    run(async () => {
      const r = await post('/api/select', { uid });
      if (!r.ok) return toast(r.error || 'Could not show that account', 'error', 4500);
    });
  } else if (act === 'queue') {
    run(async () => {
      const r = await post('/api/queue', { uid });
      if (!r.ok) return toast(r.error || 'Could not queue that account', 'error', 4500);
    });
  } else if (act === 'cancel') {
    run(async () => {
      const r = await post('/api/cancel', { uid });
      if (!r.ok) return toast(r.error || 'Could not cancel', 'error', 4500);
    });
  } else if (act === 'remove') {
    if (!window.confirm('Remove this account from Catfish? Its games stay on this PC and come back if you sign in to it again. Other accounts keep running.')) return;
    run(async () => {
      const r = await post('/api/accounts/remove', { uid });
      if (!r.ok) return toast(r.error || 'Could not remove account', 'error');
    });
  }
});

els.emailForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const email = els.emailInput.value.trim();
  const password = els.emailPassword.value;
  if (!email || !password) return toast('Enter the account email and password', 'error');
  run(async () => {
    const r = await post('/api/accounts/email', { email, password });
    if (!r.ok) return toast(r.error || 'Sign-in failed', 'error', 4500);
    els.emailPassword.value = '';
  });
});

function googleError(e) {
  const code = String(e?.code || '');
  switch (code) {
    case 'auth/popup-blocked': return 'The sign-in popup was blocked. Allow popups for this page and try again';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request': return 'Google sign-in was cancelled';
    case 'auth/unauthorized-domain': return 'Open the dashboard at http://localhost:8787 to sign in with Google';
    case 'auth/operation-not-allowed': return 'Google sign-in is not enabled for this project';
    case 'auth/account-exists-with-different-credential': return 'This email is already linked to a different sign-in method in Checkmate';
    case 'auth/network-request-failed': return 'Network error while signing in with Google';
    default: return e?.message || 'Google sign-in failed';
  }
}

els.googleBtn.addEventListener('click', () => {
  if (location.hostname !== 'localhost') {
    els.localHint.hidden = false;
    toast('Open http://localhost:8787 to sign in with Google', 'error', 4500);
    return;
  }
  if (!auth) return toast('Google sign-in is unavailable in this browser', 'error');
  if (busyAction || !last?.ready) return;
  busyAction = true;
  render();
  // signInWithPopup must be the first async call of the click gesture, otherwise the browser
  // blocks the popup.
  (async () => {
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider);
      const idToken = await cred.user.getIdToken();
      const refreshToken = cred.user.refreshToken;
      await signOut(auth).catch(() => {});
      if (!refreshToken) throw new Error('Google sign-in did not return a refresh token');
      const r = await post('/api/accounts/google', { idToken, refreshToken });
      if (!r.ok) toast(r.error || 'Google sign-in failed', 'error', 5000);
    } catch (e) {
      toast(googleError(e), 'error', 5000);
    } finally {
      busyAction = false;
      await refreshState();
    }
  })();
});

// ---------------- wiring ----------------

// Google sign-in only works from the browser origin "http://localhost:<port>" (Firebase
// authorised domains). Point the user there when the dashboard was opened via 127.0.0.1.
if (location.hostname !== 'localhost' && els.localHint) {
  els.localHint.hidden = false;
  els.localHint.innerHTML = 'Google sign-in needs the dashboard opened at <code>http://localhost:8787</code>. Anonymous and email accounts work from any address.';
}

window.addEventListener('jax:state', (e) => {
  if (!e.detail) return;
  last = e.detail;
  render();
});

refreshState();
setInterval(() => { if (!last) refreshState(); }, 2000);
