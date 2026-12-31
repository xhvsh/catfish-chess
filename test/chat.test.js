import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.js';
import { ChatLog } from '../src/chats.js';

// A bot in a game, with a stand-in for the game document that checks its version like Firestore.
function makeBot({ color = 'w', chat } = {}) {
  const b = new Bot();
  b.uid = 'ME';
  b.emitState = () => {};
  b.game = { id: 'g1', color };
  const doc = { v: 1, chat };
  const ut = () => new Date(1e12 + doc.v).toISOString();
  b.server = doc;
  b.write = (text) => { doc.chat = text; doc.v++; };
  b.patches = [];
  b.db = {
    getGame: async () => ({ id: 'g1', chat: doc.chat, _ut: ut() }),
    patchDoc: async (coll, id, fields, paths, opts) => {
      b.beforePatch?.();
      if (opts.updateTime !== ut()) return { ok: false, status: 400 };
      b.patches.push({ coll, id, paths });
      b.write(fields.chat);
      return { ok: true, doc: { _ut: ut() } };
    },
  };
  return b;
}

test('the chat is read as the app writes it, seen from our side', async () => {
  const b = makeBot({ color: 'b', chat: 'W: hi: there\nB: hello' });
  b._takeChat(await b.db.getGame());
  assert.deepEqual(b.chat, [{ mine: false, text: 'hi: there' }, { mine: true, text: 'hello' }]);
});

test('a message is one line added to the chat, and only the chat is written', async () => {
  const b = makeBot({ chat: 'B: hey' });
  assert.deepEqual(await b.sendChat('  good\nluck '), { ok: true });
  assert.equal(b.server.chat, 'B: hey\nW: good luck');
  assert.deepEqual(b.patches, [{ coll: 'games', id: 'g1', paths: ['chat'] }]);
  assert.equal(b.chat.length, 2);
});

test('a message of the opponent that arrives while ours is sent is kept', async () => {
  const b = makeBot();
  b.beforePatch = () => { b.beforePatch = null; b.write('B: first'); };
  assert.equal((await b.sendChat('second')).ok, true);
  assert.equal(b.server.chat, 'B: first\nW: second');
});

test('a message whose answer got lost is not sent twice', async () => {
  const b = makeBot();
  const real = b.db.patchDoc;
  b.db.patchDoc = async (...a) => { await real(...a); b.db.patchDoc = real; return { ok: false, status: 0 }; };
  assert.equal((await b.sendChat('once')).ok, true);
  assert.equal(b.server.chat, 'W: once');
});

test('an older read does not take our message off the screen', async () => {
  const b = makeBot();
  const old = await b.db.getGame();
  await b.sendChat('hi');
  b._takeChat(old);
  assert.equal(b.chat.length, 1);
});

test('empty, long, fast and out of game messages are refused', async () => {
  const b = makeBot();
  assert.equal((await b.sendChat(' \n ')).ok, false);
  assert.equal((await b.sendChat('x'.repeat(501))).ok, false);
  assert.equal((await b.sendChat({})).ok, false);
  assert.equal((await b.sendChat('one')).ok, true);
  assert.equal((await b.sendChat('two')).ok, false);
  b._chatSentAt = 0;
  b.user = { chatReports: 3 };
  assert.equal((await b.sendChat('three')).ok, false);
  b.user = null;
  b.game = null;
  assert.equal((await b.sendChat('four')).ok, false);
  assert.equal(b.server.chat, 'W: one');
});

test('a chat of an earlier game can go on during the next one', async () => {
  const b = makeBot({ chat: 'W: gg' });
  b.chats.begin({ gameId: 'g1', color: 'b', opponent: {}, startedAt: Date.now() });
  b.chats.end('g1', 'win');
  b.game = { id: 'g2', color: 'w' };
  assert.equal((await b.sendChat('thanks', 'g1')).ok, true);
  assert.equal(b.server.chat, 'W: gg\nB: thanks');
  assert.deepEqual(b.chat, []); // not in the chat of the running game
  assert.deepEqual(b.chats.get('g1').messages.map((m) => [m.mine, m.text]), [[false, 'gg'], [true, 'thanks']]);
  b._chatSentAt = 0;
  assert.equal((await b.sendChat('hello', 'unknown')).ok, false);
  b.chats.get('g1').expireAt = Date.now() - 1;
  assert.equal((await b.sendChat('late', 'g1')).error, 'Checkmate closed this chat');
  assert.equal(b.patches.length, 1);
});

function makeLog(docs) {
  const t = { now: 1e12, reads: [], saved: null, news: [] };
  t.log = new ChatLog({
    read: async (id) => { t.reads.push(id); return docs[id] ? { ok: true, status: 200, doc: docs[id] } : { ok: false, status: 404 }; },
    save: (all) => { t.saved = structuredClone(all); }, changed: (c) => t.news.push(c), now: () => t.now,
  });
  return t;
}

test('chats are read after the game, slower when quiet, until Checkmate closes them', async () => {
  const docs = { a: {}, b: {}, c: { chat: 'B: hi' } };
  const t = makeLog(docs);
  for (const gameId of ['a', 'b', 'c']) t.log.begin({ gameId, color: 'w', opponent: {}, startedAt: t.now });
  await t.log.tick();
  assert.deepEqual(t.reads, []); // running games are read by the game itself
  for (const gameId of ['a', 'b', 'c']) t.log.end(gameId);
  await t.log.tick();
  await t.log.tick();
  assert.deepEqual(t.reads, ['a', 'b', 'c']);
  docs.a = { chat: 'B: gg' };
  t.now += 3000;
  await t.log.tick();
  assert.deepEqual(t.log.get('a').messages, [{ mine: false, text: 'gg', at: t.now }]);
  t.now += 6 * 60_000;
  await t.log.tick();
  assert.equal(t.log.get('b'), null); // nobody wrote anything
  t.reads.length = 0;
  t.now += 3000;
  await t.log.tick();
  assert.deepEqual(t.reads, []);
  delete docs.c;
  t.now += 30_000;
  await t.log.tick();
  assert.equal(t.log.view(t.log.get('c')).open, false);
  t.now += 2 * 3600_000;
  await t.log.tick();
  assert.equal(t.log.view(t.log.get('a')).open, false);
  assert.deepEqual(t.saved.chats.map((c) => c.gameId).sort(), ['a', 'c']); // and both are kept

  const again = makeLog({});
  again.log.load(t.saved);
  assert.equal(again.log.get('a').messages[0].text, 'gg');
});

test('old chats are recovered once, and a failed look is repeated', async () => {
  const docs = { a: { chat: 'W: hi\nB: yo' }, b: {} };
  const t = makeLog(docs);
  const ended = new Date(t.now - 1000).toISOString();
  const history = ['a', 'b', 'gone'].map((gameId) => ({ gameId, color: 'b', endedAt: ended, startedAt: ended, result: 'win', opponent: { uid: 'x', name: '#AU#x' } }));
  const real = t.log.read;
  t.log.read = async (id) => (id === 'b' ? { ok: false, status: 503 } : real(id));
  await t.log.recover(history, async () => ({ username: 'Bob' }));
  assert.deepEqual(t.log.list().map((c) => [c.gameId, c.opponent.name, c.messages.length, c.open]), [['a', 'Bob', 2, true]]);
  assert.equal(t.log.checkedAt, 0);
  t.log.read = real;
  await t.log.recover(history);
  assert.equal(t.log.checkedAt, t.now);
  t.now += 3 * 3600_000;
  t.log.checkedAt = t.now;
  t.reads.length = 0;
  await t.log.recover(history);
  assert.deepEqual(t.reads, []);
});

test('a deleted chat stays away, unless it is open and the other player writes again', async () => {
  const docs = { a: { chat: 'B: hi' }, b: { chat: 'B: yo' }, c: { chat: 'B: hey' } };
  const t = makeLog(docs);
  for (const gameId of ['a', 'b', 'c']) { t.log.begin({ gameId, color: 'w', opponent: {}, startedAt: t.now }); t.log.end(gameId); }
  await t.log.tick();
  t.log.remove('a');
  t.log.remove('b');
  assert.deepEqual(t.log.list().map((c) => c.gameId), ['c']);
  assert.deepEqual(t.news.at(-1), { gameId: 'b', gone: true });
  docs.a = { chat: 'B: hi\nW: from me' };
  docs.b = { chat: 'B: yo\nB: still there?' };
  t.now += 3000;
  await t.log.tick();
  assert.deepEqual(t.log.list().map((c) => c.gameId), ['b', 'c']);

  t.now += 3 * 3600_000;
  await t.log.tick();
  assert.equal(t.log.remove('c'), true);
  assert.equal(t.log.remove('c'), false);
  assert.deepEqual(t.saved.chats.map((c) => c.gameId), ['b']);

  // Neither is recovered after a restart, although Checkmate still has the games.
  const again = makeLog(docs);
  again.log.load(t.saved);
  const ended = new Date(t.now).toISOString();
  await again.log.recover(['a', 'c'].map((gameId) => ({ gameId, color: 'w', endedAt: ended })));
  assert.deepEqual(again.reads, []);
});

test('own messages can be edited and deleted, and nothing else changes', async () => {
  const b = makeBot({ chat: 'W: one\nB: W: two\nW: one\nB: end' });
  b.beforePatch = () => { b.beforePatch = null; b.write(`${b.server.chat}\nB: new`); };
  assert.deepEqual(await b.editChat('g1', 2, 'one', ' three:\n3 '), { ok: true });
  assert.equal(b.server.chat, 'W: one\nB: W: two\nW: three: 3\nB: end\nB: new');
  assert.equal((await b.editChat('g1', 0, 'one', null)).ok, true);
  assert.equal(b.server.chat, 'B: W: two\nW: three: 3\nB: end\nB: new');
  const kept = b.server.chat;
  assert.equal((await b.editChat('g1', 0, 'W: two', 'x')).ok, false); // theirs
  assert.equal((await b.editChat('g1', 1, 'one', 'x')).ok, false);    // says something else by now
  assert.equal((await b.editChat('g1', 9, 'one', null)).ok, false);
  assert.equal((await b.editChat('g1', 1, 'three: 3', '  ')).ok, false);
  assert.equal((await b.editChat('nope', 1, 'three: 3', null)).ok, false);
  assert.equal(b.server.chat, kept);
});

test('deleting the only message leaves no empty text behind, the app cannot read one', async () => {
  const b = makeBot({ color: 'b', chat: 'B: oops' });
  b._takeChat(await b.db.getGame());
  assert.equal((await b.editChat('g1', 0, 'oops', null)).ok, true);
  assert.equal(b.server.chat, null);
  assert.deepEqual(b.chat, []);
});

test('messages keep their times when others are edited or deleted', () => {
  const t = makeLog({});
  t.log.begin({ gameId: 'a', color: 'w', opponent: {}, startedAt: t.now });
  const say = (chat) => { t.now += 1000; t.log.take('a', { chat }); return t.log.get('a').messages.map((m) => (m.at - 1e12) / 1000); };
  say('W: a');
  say('W: a\nB: b');
  assert.deepEqual(say('W: a\nB: b\nW: c'), [1, 2, 3]);
  assert.deepEqual(say('W: a2\nB: b\nW: c'), [1, 2, 3]);
  assert.deepEqual(say('B: b\nW: c'), [2, 3]);
  assert.deepEqual(say('B: b\nW: c\nB: b'), [2, 3, 6]);
});

test('the automatic message is sent once at the start, unless something was written already', async () => {
  const b = makeBot({ color: 'b' });
  assert.equal(b.settings.autoChat.start, ''); // off until somebody sets it
  await b._autoSay('start', b.game);
  assert.equal(b.server.chat, undefined);
  b.settings.autoChat = { start: 'hello', end: 'gg' };
  await b._autoSay('start', b.game);
  await b._autoSay('start', b.game);
  assert.equal(b.server.chat, 'B: hello');
  // Right after another message it waits its turn instead of getting lost.
  b._chatSentAt = Date.now() + 300;
  b.gameFinished = true;
  await b._autoSay('end', b.game);
  assert.equal(b.server.chat, 'B: hello\nB: gg');
});

test('a chat nobody answered is not kept', async () => {
  const docs = { a: { chat: 'W: hello' }, b: { chat: 'W: hello\nB: hi' } };
  const t = makeLog(docs);
  for (const gameId of ['a', 'b']) { t.log.begin({ gameId, color: 'w', opponent: {}, startedAt: t.now }); t.log.end(gameId); }
  await t.log.tick();
  t.now += 6 * 60_000;
  await t.log.tick();
  t.reads.length = 0;
  t.now += 31_000;
  await t.log.tick();
  assert.deepEqual(t.reads, ['b']);
  t.now += 2 * 3600_000;
  await t.log.tick();
  assert.deepEqual(t.saved.chats.map((c) => c.gameId), ['b']);
});
