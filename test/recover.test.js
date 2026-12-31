import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.js';
import { GameTracker, playUci } from '../src/chessUtil.js';
import { START_FEN } from '../src/config.js';

function makeBot() {
  const b = new Bot();
  b.uid = 'ME';
  b.addLog = () => {};
  b._saveSettings = () => {};
  b.emitState = () => {};
  b.engine = {};
  b.engineInfo.ready = true;
  return b;
}

test('a failed read after a crash does not make the bot forget its game', async () => {
  const b = makeBot();
  const answers = [{ ok: false, status: 0 }, { ok: true, status: 200, doc: { id: 'g1', status: 'JOINED_W', whitePlayer: 'ME' } }];
  b.db = { getDoc: async () => answers.shift() };
  b._loadSession = () => ({ kind: 'game', gameId: 'g1' });
  let cleared = false;
  let played = null;
  b._clearSession = () => { cleared = true; };
  b._playGame = async (id) => { played = id; };
  await b.resumeSession();
  assert.equal(played, 'g1');
  assert.equal(cleared, false);
});

for (const [idle, claims] of [[29_000, false], [30_050, true]]) {
  test(`an opponent idle for ${idle} ms in a 1 minute game ${claims ? 'has lost' : 'still has time'}`, async () => {
    const b = makeBot();
    const e4 = playUci(START_FEN, 'e2e4').after;
    const at = Date.now() - idle;
    b.game = { id: 'g1', color: 'w', gameTime: 60, moveTime: 1, createdTs: at, startedAt: at, white: {}, black: {}, greeted: true };
    b.tracker = new GameTracker(START_FEN);
    b.tracker.observe(e4);
    b.joined = true;
    b._initClocksFromDoc({ lastMove: { timestamp: new Date(at).toISOString() } }, e4);
    b._maybeAnalyse = () => {};
    const written = [];
    b._writeTerminal = async (status, reason) => { written.push([status, reason]); };
    await b._onSnapshot({ id: 'g1', status: 'JOINED_B', gameFEN: e4 });
    assert.deepEqual(written, claims ? [['FINISHED_W', 'TIMEOUT']] : []);
  });
}
