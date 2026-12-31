import test from 'node:test';
import assert from 'node:assert/strict';
import { BotManager, mergeAccountRow } from '../src/manager.js';

function stubBot(uid, mode, { busy = false, status = null } = {}) {
  return {
    uid,
    busy,
    status: status || (busy ? 'playing' : 'idle'),
    settings: { mode, autoQueue: false },
    enqueued: [],
    shut: false,
    logs: [],
    addLog(level, msg) { this.logs.push([level, msg]); },
    enqueue(m) { this.busy = true; this.status = 'queuing'; this.enqueued.push(m); return Promise.resolve({ ok: true }); },
    async shutdown() { this.shut = true; },
    snapshot() {
      return { ok: true, account: { uid: this.uid, isAnonymous: true }, accounts: [] };
    },
    summary() {
      return {
        uid: this.uid, username: this.uid, provider: 'anonymous', isAnonymous: true,
        level: 800, status: this.status, busy: this.busy, mode: this.settings.mode,
        modeLabel: this.settings.mode, autoQueue: false, queue: {}, live: null, games: 0,
      };
    },
  };
}

// BotManager with an injected in-memory store, so tests never touch data/ or the network.
function makeManager(bots, storePatch = {}, calls = {}) {
  const removed = new Set();
  const store = {
    listAccounts: () => bots.filter((b) => !removed.has(b.uid)).map((b) => ({ uid: b.uid, provider: 'anonymous', isAnonymous: true, level: 800, connected: true })),
    setActiveAccount: (uid) => { (calls.selected ||= []).push(uid); },
    updateAccountMeta: (uid, patch) => { (calls.meta ||= []).push([uid, patch]); },
    removeStoredAccount: (uid) => { removed.add(uid); (calls.removed ||= []).push(uid); return []; },
    ...storePatch,
  };
  const m = new BotManager({ store });
  for (const b of bots) m.bots.set(b.uid, b);
  m.selectedUid = bots[0]?.uid || null;
  return m;
}

test('mergeAccountRow merges cached metadata with live bot state', () => {
  const meta = {
    uid: 'u1', provider: 'google.com', isAnonymous: false, email: 'a@b.c', displayName: 'Ann',
    username: 'ann', avatarUrl: 'https://x/a.png', level: 1200, addedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-02T00:00:00.000Z', connected: true,
  };
  const summary = {
    uid: 'u1', username: 'ann2', provider: 'google.com', isAnonymous: false, email: 'a@b.c',
    displayName: 'Ann', avatarUrl: null, level: 1234, status: 'playing', statusDetail: '',
    busy: true, mode: '180+2', modeLabel: '3+2', autoQueue: true,
    queue: { active: false, modeId: '180+2', modeLabel: '3+2', coll: null },
    live: { id: 'g1', opponent: 'Bob', color: 'w', modeLabel: '3+2', active: true },
    lastResult: { gameId: 'g0', result: 'win', delta: 16, newLevel: 1234 }, games: 7,
  };
  const row = mergeAccountRow(meta, summary, true);
  assert.equal(row.uid, 'u1');
  assert.equal(row.selected, true);
  assert.equal(row.active, true);
  assert.equal(row.username, 'ann2');
  assert.equal(row.level, 1234);
  assert.equal(row.avatarUrl, 'https://x/a.png'); // falls back to cached metadata
  assert.equal(row.status, 'playing');
  assert.equal(row.busy, true);
  assert.equal(row.mode, '180+2');
  assert.equal(row.modeLabel, '3+2');
  assert.equal(row.autoQueue, true);
  assert.equal(row.live.opponent, 'Bob');
  assert.equal(row.games, 7);
  assert.equal(row.connected, true);
  assert.equal(row.addedAt, meta.addedAt);
});

test('mergeAccountRow handles an account without a live bot (offline) and runtime-only accounts', () => {
  const meta = { uid: 'u2', provider: 'anonymous', isAnonymous: true, level: 800, connected: false };
  const offline = mergeAccountRow(meta, null, false);
  assert.equal(offline.status, 'offline');
  assert.equal(offline.busy, false);
  assert.equal(offline.selected, false);
  assert.equal(offline.isAnonymous, true);
  assert.equal(offline.games, null);
  // a summary whose uid is not in the store still yields a full row
  const only = mergeAccountRow({ uid: 'u3', connected: true }, stubBot('u3', '60+0').summary(), false);
  assert.equal(only.uid, 'u3');
  assert.equal(only.modeLabel, '60+0');
  assert.equal(only.isAnonymous, true);
  assert.equal(only.status, 'idle');
  // busy status without a busy flag still counts as busy
  const queuing = mergeAccountRow({ uid: 'u4' }, { ...stubBot('u4', '60+0').summary(), status: 'queuing', busy: false }, false);
  assert.equal(queuing.busy, true);
  assert.equal(queuing.queue.active, false);
});

test('accountsView marks the selected account and exposes every bot side by side', () => {
  const a = stubBot('a', '60+0');
  const b = stubBot('b', '180+2', { busy: true });
  const m = makeManager([a, b]);
  m.selectedUid = 'b';
  const rows = m.accountsView();
  assert.deepEqual(rows.map((r) => r.uid), ['a', 'b']);
  assert.equal(rows[0].selected, false);
  assert.equal(rows[0].status, 'idle');
  assert.equal(rows[1].selected, true);
  assert.equal(rows[1].status, 'playing');
  assert.equal(rows[1].busy, true);
  assert.equal(rows[1].modeLabel, '180+2');
});

test('queueAll queues every idle account in its own mode and skips busy ones', async () => {
  const a = stubBot('a', '60+0');
  const b = stubBot('b', '180+2');
  const c = stubBot('c', '600+0', { busy: true });
  const m = makeManager([a, b, c]);
  const r = m.queueAll();
  assert.equal(r.ok, true);
  assert.deepEqual(r.queued, ['a', 'b']);
  assert.deepEqual(r.skipped.map((s) => s.uid), ['c']);
  assert.deepEqual(a.enqueued, ['60+0']);
  assert.deepEqual(b.enqueued, ['180+2']);
  assert.deepEqual(c.enqueued, []);
  assert.equal(a.busy, true);
  assert.equal(b.busy, true);

  // calling again right away skips the two accounts that are now searching
  const r2 = m.queueAll();
  assert.deepEqual(r2.queued, []);
  assert.deepEqual(r2.skipped.map((s) => s.uid), ['a', 'b', 'c']);
  assert.deepEqual(a.enqueued, ['60+0']);
});

test('queueAll with an explicit mode overrides each account mode; unknown mode is rejected', () => {
  const a = stubBot('a', '60+0');
  const b = stubBot('b', '180+2');
  const m = makeManager([a, b]);
  assert.equal(m.queueAll('nope').ok, false);
  const r = m.queueAll('300+0');
  assert.equal(r.ok, true);
  assert.deepEqual(a.enqueued, ['300+0']);
  assert.deepEqual(b.enqueued, ['300+0']);
});

test('removeAccount refuses the last account and a busy target without touching others', async () => {
  const a = stubBot('a', '60+0');
  const solo = makeManager([a]);
  const r1 = await solo.removeAccount('a');
  assert.equal(r1.ok, false);
  assert.match(r1.error, /last account/);
  assert.equal(solo.bots.size, 1);
  assert.equal(a.shut, false);

  const b = stubBot('b', '60+0', { busy: true });
  const c = stubBot('c', '60+0');
  const calls = {};
  const m = makeManager([b, c], {}, calls);
  const r2 = await m.removeAccount('b');
  assert.equal(r2.ok, false);
  assert.equal(r2.busy, true);
  assert.equal(m.bots.size, 2);
  assert.equal(calls.removed, undefined);
  const r3 = await m.removeAccount('nope');
  assert.equal(r3.ok, false);
  assert.equal(r3.error, 'Unknown account');
});

test('removeAccount drops one idle account and selects another if it was shown', async () => {
  const a = stubBot('a', '60+0');
  const b = stubBot('b', '180+2');
  const calls = {};
  const m = makeManager([a, b], {}, calls);
  m.selectedUid = 'a';
  const r = await m.removeAccount('a');
  assert.equal(r.ok, true);
  assert.deepEqual(calls.removed, ['a']);
  assert.equal(a.shut, true);
  assert.equal(m.bots.has('a'), false);
  assert.equal(m.selectedUid, 'b');
  assert.deepEqual(calls.selected, ['b']);
  assert.equal(r.accounts.length, 1);
  assert.equal(r.accounts[0].selected, true);
});

test('select only changes the visible account, even when that account is busy', () => {
  const a = stubBot('a', '60+0');
  const b = stubBot('b', '180+2', { busy: true });
  const calls = {};
  const m = makeManager([a, b], {}, calls);
  assert.equal(m.select('missing').ok, false);
  assert.equal(m.selectedUid, 'a');
  assert.deepEqual(calls.selected, undefined);
  const r = m.select('b');
  assert.equal(r.ok, true);
  assert.equal(r.selectedUid, 'b');
  assert.equal(m.selectedUid, 'b');
  assert.deepEqual(calls.selected, ['b']);
  assert.equal(r.accounts.find((x) => x.uid === 'b').selected, true);
  assert.equal(r.accounts.find((x) => x.uid === 'b').status, 'playing');
  assert.equal(r.accounts.find((x) => x.uid === 'a').selected, false);
  // A failing store write leaves the selection untouched and reports the error.
  const m2 = makeManager([a, b], { setActiveAccount: () => { throw new Error('disk full'); } });
  const r2 = m2.select('b');
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'disk full');
  assert.equal(m2.selectedUid, 'a');
});

test('addAnonymousAccount forwards the requested starting Elo to the account store', async () => {
  const calls = [];
  const spawned = [];
  const m = makeManager([], {
    createAnonymousAccount: async (opts) => {
      calls.push(opts);
      return { uid: `new${calls.length}`, startingLevel: opts?.level ?? 2000, connected: true };
    },
  });
  m._spawn = async (uid) => {
    const b = stubBot(uid, '60+0');
    m.bots.set(uid, b);
    spawned.push(b);
    return b;
  };
  const r = await m.addAnonymousAccount({ activate: false, level: 2000 });
  assert.equal(r.ok, true);
  assert.equal(r.uid, 'new1');
  assert.deepEqual(calls[0], { level: 2000 });
  assert.equal(m.bots.has('new1'), true);
  assert.match(spawned[0].logs.map((l) => l[1]).join(' '), /starting Elo 2000/);

  const r2 = await m.addAnonymousAccount({ activate: true });
  assert.equal(r2.ok, true);
  assert.deepEqual(calls[1], { level: null });
  assert.equal(m.selectedUid, 'new2');
  assert.equal(r2.switched, true);
});
