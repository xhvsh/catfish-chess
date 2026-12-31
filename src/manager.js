import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { MODE_BY_ID, prefsPath } from './config.js';
import { Bot } from './bot.js';
import { EngineTuner } from './engineTuner.js';
import * as firebase from './firebase.js';

const ACTIVE_STATUSES = ['queuing', 'joining', 'playing', 'settling'];

// Merge one account's cached switcher metadata with its live bot summary into the row the
// Accounts panel shows. Pure helper (easy to unit test).
export function mergeAccountRow(meta = {}, summary = null, selected = false) {
  const m = meta || {};
  const s = summary || null;
  const pick = (key, fallback = null) => {
    if (s && s[key] !== undefined && s[key] !== null) return s[key];
    if (m[key] !== undefined && m[key] !== null) return m[key];
    return fallback;
  };
  const uid = m.uid || s?.uid || null;
  const provider = pick('provider');
  const status = s?.status || 'offline';
  const queue = s?.queue || {};
  return {
    uid,
    username: pick('username'),
    provider,
    isAnonymous: s?.isAnonymous ?? m.isAnonymous ?? (provider === 'anonymous'),
    email: pick('email'),
    displayName: pick('displayName'),
    avatarUrl: pick('avatarUrl'),
    level: pick('level'),
    addedAt: m.addedAt || null,
    lastUsedAt: m.lastUsedAt || null,
    selected: !!selected,
    active: !!selected, // backwards-compatible flag: the account shown on the dashboard
    connected: m.connected ?? !!s,
    status,
    statusDetail: s?.statusDetail || '',
    busy: !!s?.busy || ACTIVE_STATUSES.includes(status),
    mode: s?.mode || null,
    modeLabel: s?.modeLabel || s?.mode || null,
    autoQueue: !!s?.autoQueue,
    queue: {
      active: !!queue.active,
      modeId: queue.modeId || null,
      modeLabel: queue.modeLabel || null,
      coll: queue.coll || null,
    },
    live: s?.live || null,
    lastResult: s?.lastResult || null,
    games: s?.games ?? null,
  };
}

// Runs one independent Bot per stored Checkmate account, all at the same time. Selecting an
// account only changes which bot the dashboard is looking at: it never signs any account out
// and never interrupts another account's game or queue.
export class BotManager extends EventEmitter {
  constructor({ store = {}, tuner = null, engineTuningFile = null, cores = null } = {}) {
    super();
    this.bots = new Map(); // uid -> Bot
    this.selectedUid = null;
    // One shared tuner: learned factors and the playing-engine count apply to every bot.
    // Tests use the default memory-only tuner; server.js passes PATHS.engineTuning.
    this.tuner = tuner || new EngineTuner({ file: engineTuningFile, cores });
    this._activeEngines = null;
    // Account storage lives in firebase.js; tests can inject a fake store.
    this._store = {
      ensureAccounts: firebase.ensureAccounts,
      initAccount: firebase.initAccount,
      listAccounts: firebase.listAccounts,
      setActiveAccount: firebase.setActiveAccount,
      updateAccountMeta: firebase.updateAccountMeta,
      createAnonymousAccount: firebase.createAnonymousAccount,
      signInWithPassword: firebase.signInWithPassword,
      signInWithGoogleTokens: firebase.signInWithGoogleTokens,
      removeStoredAccount: firebase.removeStoredAccount,
      ...store,
    };
  }

  // Load every stored account, start one bot for each, and restore the selected account.
  async init() {
    const { uids, activeUid } = await this._store.ensureAccounts();
    // All at once: after a crash a running game has only seconds left, so no account waits for another.
    await Promise.all(uids.map((uid) => this._spawn(uid)));
    this.selectedUid = activeUid && this.bots.has(activeUid) ? activeUid : (uids[0] || null);
    if (this.selectedUid) {
      try { this._store.setActiveAccount(this.selectedUid); } catch { /* cached selection is best effort */ }
    }
    this._syncEngineAllocation();
    return this;
  }

  // How many bots are playing or waiting for a game right now. Idle bots that merely keep
  // a warm Stockfish process do not take CPU away from the active ones.
  _countActiveEngines() {
    let n = 0;
    for (const bot of this.bots.values()) {
      if (typeof bot.isEngineActive === 'function') { if (bot.isEngineActive()) n++; }
      else if (bot.busy) n++;
    }
    return Math.max(1, n);
  }

  // Re-divide threads and hash whenever accounts start or stop playing. Each bot applies
  // the new values between searches (never mid-search).
  _syncEngineAllocation() {
    const n = this._countActiveEngines();
    if (this._activeEngines === n) return;
    this._activeEngines = n;
    this._syncingAllocation = true;
    try {
      for (const bot of this.bots.values()) {
        if (typeof bot.setActiveEngineCount === 'function') bot.setActiveEngineCount(n);
      }
    } finally {
      this._syncingAllocation = false;
    }
  }

  async _spawn(uid) {
    if (this.bots.has(uid)) return this.bots.get(uid);
    let account = null;
    let initErr = null;
    try {
      account = await this._store.initAccount(uid);
    } catch (e) {
      initErr = e;
    }
    const bot = new Bot(uid, account);
    bot.tuner = this.tuner;
    this.bots.set(uid, bot);
    bot.on('state', () => {
      if (!this._syncingAllocation) this._syncEngineAllocation();
      this.emit('state');
    });
    bot.on('result', (r) => this.emit('result', { uid, ...r }));
    bot.on('chat', (chat) => this.emit('chat', { uid, ...chat }));
    if (initErr) {
      bot._loadSettings();
      bot._migrateLegacyFiles();
      bot._loadHistory();
      bot.addLog('error', `Account could not be initialised: ${initErr.message}`);
      bot._setStatus('error', initErr.message);
    } else {
      try {
        await bot.init();
      } catch (e) {
        bot.addLog('error', `Account init failed: ${e.message}`);
        bot._setStatus('error', e.message);
      }
    }
    return bot;
  }

  // Bot for a uid, or the selected bot when uid is omitted.
  bot(uid = null) {
    return this.bots.get(uid || this.selectedUid) || null;
  }

  // Every chat of every account, for the Chats page.
  chatsView() {
    return [...this.bots.values()].flatMap((bot) => bot.chats.list().map((chat) => ({ uid: bot.uid, ...chat })));
  }

  accountsView() {
    const metas = this._store.listAccounts();
    const byUid = new Map(metas.map((m) => [m.uid, m]));
    const ordered = metas.map((m) => m.uid);
    for (const uid of this.bots.keys()) if (!byUid.has(uid)) ordered.push(uid);
    return ordered.map((uid) => {
      const bot = this.bots.get(uid) || null;
      return mergeAccountRow(byUid.get(uid) || { uid }, bot ? bot.summary() : null, uid === this.selectedUid);
    });
  }

  // Show a different account on the dashboard. Never blocked by any account being busy and
  // never changes any account's tokens or running game.
  select(uid) {
    if (!uid || !this.bots.has(uid)) return { ok: false, error: 'Unknown account' };
    try {
      this._store.setActiveAccount(uid);
      this._store.updateAccountMeta(uid, { lastUsedAt: new Date().toISOString() });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    this.selectedUid = uid;
    const bot = this.bots.get(uid);
    this.emit('state');
    return {
      ok: true, uid, selectedUid: uid, unchanged: false,
      account: bot.snapshot().account, accounts: this.accountsView(),
    };
  }

  _finishAdd(bot, activate) {
    if (activate && this.select(bot.uid).ok) {
      return { ok: true, added: true, switched: true, uid: bot.uid, account: bot.snapshot().account, accounts: this.accountsView() };
    }
    this.emit('state');
    return { ok: true, added: true, switched: false, uid: bot.uid, account: bot.snapshot().account, accounts: this.accountsView() };
  }

  async addAnonymousAccount({ activate = true, level = null } = {}) {
    const meta = await this._store.createAnonymousAccount({ level });
    const bot = await this._spawn(meta.uid);
    bot.addLog('info', `Added guest account ${meta.uid.slice(0, 10)}…${meta.startingLevel ? ` (starting Elo ${meta.startingLevel})` : ''}`);
    return this._finishAdd(bot, activate);
  }

  async addEmailAccount(email, password, { activate = true } = {}) {
    const meta = await this._store.signInWithPassword(email, password);
    const bot = await this._spawn(meta.uid);
    bot.addLog('info', `Signed in with email as ${meta.email || meta.displayName || meta.uid.slice(0, 10)}`);
    return this._finishAdd(bot, activate);
  }

  async addGoogleAccount({ idToken, refreshToken } = {}, { activate = true } = {}) {
    const meta = await this._store.signInWithGoogleTokens({ idToken, refreshToken });
    const bot = await this._spawn(meta.uid);
    bot.addLog('info', `Signed in with Google as ${meta.email || meta.displayName || meta.uid.slice(0, 10)}`);
    return this._finishAdd(bot, activate);
  }

  // Remove one account from Catfish. Only its own bot must be idle; other accounts keep running.
  async removeAccount(uid) {
    if (!uid || !this.bots.has(uid)) return { ok: false, error: 'Unknown account' };
    if (this.bots.size <= 1) return { ok: false, error: 'Cannot remove the last account. Add another account first' };
    const bot = this.bots.get(uid);
    if (bot.busy || ACTIVE_STATUSES.includes(bot.status)) {
      return { ok: false, busy: true, error: 'This account is busy. Finish or cancel its game/queue before removing it' };
    }
    try {
      this._store.removeStoredAccount(uid);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    try { await bot.shutdown(); } catch { /* ignore */ }
    this.bots.delete(uid);
    this._syncEngineAllocation();
    try { fs.rmSync(prefsPath(uid), { force: true }); } catch { /* ignore */ }
    if (this.selectedUid === uid) {
      this.selectedUid = this.bots.keys().next().value || null;
      if (this.selectedUid) {
        try { this._store.setActiveAccount(this.selectedUid); } catch { /* ignore */ }
      }
    }
    this.emit('state');
    return { ok: true, removed: uid, selectedUid: this.selectedUid, accounts: this.accountsView() };
  }

  // Queue every idle account at once, each in its own selected time control (or in `modeId`
  // when given). Accounts that are already searching or playing are left untouched.
  queueAll(modeId = null) {
    if (modeId !== null && modeId !== undefined && !MODE_BY_ID[modeId]) return { ok: false, error: 'Unknown mode' };
    const queued = [];
    const skipped = [];
    for (const bot of this.bots.values()) {
      if (bot.busy) { skipped.push({ uid: bot.uid, reason: 'busy', status: bot.status }); continue; }
      // Played by hand: several games at once would run out of time.
      if (bot.settings?.manual) { skipped.push({ uid: bot.uid, reason: 'manual' }); continue; }
      const mode = modeId || bot.settings.mode;
      if (!MODE_BY_ID[mode]) { skipped.push({ uid: bot.uid, reason: 'unknown mode' }); continue; }
      queued.push(bot.uid);
      bot.enqueue(mode).catch((e) => bot.addLog('error', `Queue crashed: ${e.message}`));
    }
    if (queued.length) {
      this._syncEngineAllocation();
      this.emit('state');
    }
    return { ok: true, queued, skipped, accounts: this.accountsView() };
  }

  // Per-account mode / auto-queue, shared engine settings across every bot.
  updateSettings(uid, patch = {}) {
    const bot = this.bots.get(uid || this.selectedUid);
    if (!bot) return { ok: false, error: 'Unknown account' };
    const r = bot.updateSettings(patch);
    if (r.ok && r.engineChanged) {
      for (const other of this.bots.values()) {
        if (other !== bot) other.applyEngineSettings(bot.settings.engine, bot.settings.engineAuto);
      }
    }
    if (r.ok && patch.autoChat) {
      for (const other of this.bots.values()) if (other !== bot) other.applyAutoChat(bot.settings.autoChat);
    }
    return { ...r, uid: bot.uid };
  }

  async syncProfile(uid) {
    const bot = this.bots.get(uid || this.selectedUid);
    if (!bot) return { ok: false, error: 'Unknown account' };
    const profile = await bot.syncProfile();
    this.emit('state');
    return { ok: true, uid: bot.uid, profile };
  }

  // Dashboard snapshot: the selected account's full state plus every account's runtime row.
  snapshot() {
    const bot = this.bots.get(this.selectedUid) || null;
    const base = bot ? bot.snapshot() : {
      ok: true, now: Date.now(), status: 'starting', statusDetail: '', busy: false,
      account: null, profile: null, queue: {}, live: null, result: null,
      engine: { name: null, ready: false, error: null, lastSearch: null }, settings: {},
      modes: [], stats: {}, history: [], logs: [],
    };
    return { ...base, selectedUid: this.selectedUid, accounts: this.accountsView() };
  }

  health() {
    const bots = [...this.bots.values()];
    const selected = this.bots.get(this.selectedUid) || bots[0] || null;
    const engBot = bots.find((b) => b.engineInfo.ready) || selected;
    return {
      ok: true,
      status: selected?.status || 'idle',
      error: null,
      engine: engBot ? { ...engBot.engineInfo } : { name: null, ready: false, lastSearch: null, error: null },
      busy: bots.some((b) => b.busy),
      accounts: bots.length,
      running: bots.filter((b) => b.busy).length,
    };
  }

  async shutdown() {
    await Promise.all([...this.bots.values()].map((b) => b.shutdown().catch(() => {})));
  }
}
