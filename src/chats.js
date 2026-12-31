// The chats of one account, also after their games. Checkmate keeps the chat on the game itself and
// closes both at the game's expireAt, two hours after it was created. Until then the chat is read
// from time to time, and what was written stays here afterwards.

const FAST_MS = 3000;            // somebody wrote, or the game ended, in the last five minutes
const SLOW_MS = 30_000;          // any other open chat
const ALONE_MS = 180_000;        // a quiet chat in which only we wrote, there can be a lot of them
const QUIET_MS = 5 * 60_000;     // a chat without a message is let go after this long
const OPEN_MS = 2 * 3600_000;    // how long Checkmate keeps a game open
const KEEP = 500;
const GONE_MS = 3 * 24 * 3600_000; // Checkmate has removed a game long before this

const answered = (c) => c.messages.some((m) => !m.mine);
const ms = (t) => { const n = Date.parse(t ?? ''); return Number.isFinite(n) ? n : null; };

// The app keeps the whole chat as one text, a line per message: "W: hi".
export function parseChat(text, color) {
  const own = color === 'w' ? 'W' : 'B';
  return String(text || '').split('\n').map((line) => {
    const at = line.indexOf(':');
    return { mine: line.slice(0, Math.max(0, at)) === own, text: line.slice(at + 1).trim() };
  }).filter((m) => m.text);
}

export class ChatLog {
  // read(gameId) answers like getDoc: { ok, status, doc }.
  constructor({ read, save = () => {}, changed = () => {}, current = () => null, now = Date.now }) {
    Object.assign(this, { read, save, changed, current, now });
    this.chats = new Map();
    this.checkedAt = 0; // games that ended before this were looked through for a chat
    this.deleted = new Map(); // game id -> when its chat was deleted, so that it is not recovered
    this.timer = null;
    this.next = new Map();
    this.reading = new Set();
  }

  load(raw) {
    for (const c of Array.isArray(raw?.chats) ? raw.chats : []) {
      if (!c?.gameId || !Array.isArray(c.messages)) continue;
      this.chats.set(c.gameId, { ...c, endedAt: c.endedAt ?? c.lastAt ?? c.startedAt ?? this.now() });
    }
    this.checkedAt = Number(raw?.checkedAt) || 0;
    this.deleted = new Map(Object.entries(raw?.deleted || {}));
  }

  _store() {
    const written = [...this.chats.values()].filter((c) => c.messages.length).sort((a, b) => answered(b) - answered(a) || (b.lastAt || 0) - (a.lastAt || 0));
    for (const c of written.slice(KEEP)) this.chats.delete(c.gameId);
    for (const [id, at] of this.deleted) if (this.now() - at > GONE_MS) this.deleted.delete(id);
    this.save({ checkedAt: this.checkedAt, deleted: Object.fromEntries(this.deleted), chats: written.slice(0, KEEP) });
  }

  get(gameId) { return this.chats.get(gameId) || null; }
  isOpen(c) { return !c.closed && (c.endedAt == null || this.now() < c.expireAt); }
  view(c) {
    const { text, seen, closed, hidden, ...rest } = c;
    return { ...rest, open: this.isOpen(c) };
  }
  list() { return [...this.chats.values()].filter((c) => !c.hidden).map((c) => this.view(c)); }
  _tell(c) { this.changed(c.hidden ? { gameId: c.gameId, gone: true } : this.view(c)); }

  // Delete a chat here. Checkmate and the other player keep theirs. While it is still open it is only
  // hidden, and comes back when the other player writes again.
  remove(gameId) {
    const c = this.chats.get(gameId);
    if (!c) return false;
    if (this.isOpen(c)) { c.hidden = true; this._tell(c); } else { this.deleted.set(gameId, this.now()); this._drop(c); }
    this._store();
    return true;
  }

  // A game begins, or goes on after a restart.
  begin({ gameId, color, opponent, modeLabel, startedAt, expireAt }) {
    const old = this.chats.get(gameId);
    const start = startedAt || this.now();
    const c = {
      gameId, color, opponent, modeLabel, startedAt: start,
      expireAt: ms(expireAt) || start + OPEN_MS,
      result: null, closed: false, text: old?.text || '', seen: 0,
      messages: old?.messages || [], lastAt: old?.lastAt ?? null, endedAt: null,
    };
    this.chats.set(gameId, c);
    this._tell(c);
  }

  end(gameId, result = null) {
    const c = this.chats.get(gameId);
    if (!c || c.endedAt != null) return;
    c.endedAt = this.now();
    c.result = result;
    if (c.messages.length) this._store();
    this._tell(c);
  }

  // The newest text of a chat. A read that is older than what is here changes nothing.
  take(gameId, g, { at = this.now() } = {}) {
    const c = this.chats.get(gameId);
    if (!c) return;
    const seen = ms(g?._ut) || 0;
    if (seen < c.seen) return;
    c.seen = seen;
    const text = typeof g.chat === 'string' ? g.chat : '';
    if (text === c.text) return;
    c.text = text;
    const before = c.messages;
    const now = parseChat(text, c.color);
    // A message keeps its time, also when one before it was deleted or it was edited itself.
    let from = 0;
    c.messages = now.map((m, i) => {
      const k = before.findIndex((old, n) => n >= from && old.mine === m.mine && old.text === m.text);
      if (k >= 0) from = k + 1;
      const old = before[k] || (now.length === before.length && before[i].mine === m.mine ? before[i] : null);
      return { ...m, at: old ? old.at : at };
    });
    const theirs = (all) => all.filter((m) => !m.mine).length;
    if (theirs(c.messages) > theirs(before)) c.hidden = false;
    if (c.messages.length > before.length) c.lastAt = at ?? c.endedAt ?? this.now();
    this._store();
    this._tell(c);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  // Read the open chats of finished games. A running game brings its chat along by itself.
  tick() {
    const now = this.now();
    return Promise.all([...this.chats.values()].map(async (c) => {
      if (c.closed || c.endedAt == null) return;
      if (!this.isOpen(c)) { this._close(c); return; }
      const quiet = now - Math.max(c.lastAt || 0, c.endedAt);
      if (!c.messages.length && quiet > QUIET_MS && this.current() !== c.gameId) { this._drop(c); return; }
      if (this.reading.has(c.gameId) || now < (this.next.get(c.gameId) || 0)) return;
      this.next.set(c.gameId, now + (quiet < QUIET_MS ? FAST_MS : answered(c) ? SLOW_MS : ALONE_MS));
      this.reading.add(c.gameId);
      try {
        const r = await this.read(c.gameId);
        if (this.chats.get(c.gameId) !== c) return;
        if (r.ok) this.take(c.gameId, r.doc);
        else if (r.status === 404) this._close(c);
      } catch { /* read it again next time */ } finally { this.reading.delete(c.gameId); }
    }));
  }

  _drop(c) {
    this.chats.delete(c.gameId);
    this.next.delete(c.gameId);
    this.changed({ gameId: c.gameId, gone: true });
  }

  _close(c) {
    // Only chats with an answer are kept.
    if (!answered(c)) { this._drop(c); this._store(); return; }
    if (c.hidden) { this.deleted.set(c.gameId, this.now()); this._drop(c); this._store(); return; }
    c.closed = true;
    this.next.delete(c.gameId);
    this._store();
    this._tell(c);
  }

  // Find chats of finished games that are not here yet, for as long as Checkmate still has them.
  async recover(history, getUser = async () => null) {
    const began = this.now();
    const todo = history.filter((h) => h?.gameId && !this.chats.has(h.gameId) && !this.deleted.has(h.gameId) && (ms(h.endedAt) || 0) > this.checkedAt - OPEN_MS);
    let failed = false;
    const work = async () => {
      for (let h = todo.shift(); h; h = todo.shift()) {
        const r = await this.read(h.gameId).catch(() => ({ ok: false, status: 0 }));
        if (!r.ok) { if (r.status !== 404) failed = true; continue; }
        const messages = parseChat(r.doc.chat, h.color);
        if (!messages.some((m) => !m.mine) || this.chats.has(h.gameId)) continue;
        const user = h.opponent?.uid ? await getUser(h.opponent.uid).catch(() => null) : null;
        const endedAt = ms(h.endedAt) || this.now();
        const startedAt = ms(h.startedAt) || endedAt;
        const c = {
          gameId: h.gameId, color: h.color, modeLabel: h.modeLabel, startedAt, endedAt, result: h.result || null,
          opponent: {
            uid: h.opponent?.uid || null, name: user?.username || h.opponent?.name || '', level: h.opponent?.level ?? null,
            avatarUrl: user?.avatarUrl || null, country: user?.country || null,
          },
          expireAt: ms(r.doc.expireAt) || startedAt + OPEN_MS, closed: false,
          text: r.doc.chat, seen: ms(r.doc._ut) || 0,
          messages: messages.map((m) => ({ ...m, at: null })), lastAt: endedAt,
        };
        this.chats.set(c.gameId, c);
        this._tell(c);
      }
    };
    await Promise.all(Array.from({ length: 6 }, work));
    if (!failed) this.checkedAt = began;
    this._store();
  }
}
