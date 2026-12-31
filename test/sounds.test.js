import assert from 'node:assert/strict';
import test from 'node:test';

// The sounds module is browser code. These tests load it fresh for each case with the small
// browser surface it touches, so the saved master volume, fixed mix and effective gain are checked.
let loads = 0;
async function load(saved, opts = {}) {
  const items = new Map();
  if (saved !== undefined) items.set('catfish-sounds', JSON.stringify(saved));
  const played = [];
  const gains = [];
  globalThis.localStorage = {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => { items.set(key, String(value)); },
    removeItem: (key) => { items.delete(key); },
  };
  globalThis.addEventListener = () => {};
  globalThis.document = { hidden: false };
  globalThis.Audio = class {
    constructor() {
      this.volume = 1;
      this.currentTime = 0;
      this.preload = '';
      this.src = '';
      this.crossOrigin = null;
      this.cloned = false;
    }
    load() {}
    pause() {}
    play() {
      played.push({ src: this.src, volume: this.volume, cloned: this.cloned, crossOrigin: this.crossOrigin });
      return Promise.resolve();
    }
    cloneNode() {
      const copy = new Audio();
      copy.src = this.src;
      copy.preload = this.preload;
      copy.crossOrigin = this.crossOrigin;
      copy.cloned = true;
      return copy;
    }
  };
  if (opts.webAudio) {
    globalThis.AudioContext = class {
      constructor() {
        this.state = 'running';
        this.destination = { name: 'destination' };
      }
      resume() { this.state = 'running'; return Promise.resolve(); }
      createMediaElementSource(el) {
        return { el, connect(target) { this.target = target; return target; } };
      }
      createGain() {
        const node = { gain: { value: 1 }, connect() {} };
        gains.push(node);
        return node;
      }
    };
  } else {
    delete globalThis.AudioContext;
    delete globalThis.webkitAudioContext;
  }
  const mod = await import(`../public/sounds.js?case=${++loads}`);
  return { mod, items, played, gains };
}

const voices = (played) => played.filter((p) => p.cloned);
const saved = (items) => JSON.parse(items.get('catfish-sounds'));

test('sounds: fixed mix keeps the tuned levels and master defaults to 100%', async () => {
  const { mod } = await load();
  assert.equal(mod.DEFAULT_VOLUME, 1);
  assert.equal(mod.MAX_VOLUME, 2);
  assert.equal(mod.sounds.volume, 1);
  assert.deepEqual(mod.SOUND_MIX, {
    start: 0.85, end: 1, capture: 0.4, castle: 0.65, premove: 1,
    self: 0.85, opponent: 0.95, check: 0.9, promote: 0.85,
    notify: 1, illegal: 0.3, low: 0.5,
  });
  assert.deepEqual(Object.keys(mod.SOUND_MIX).sort(), Object.keys(mod.SOUND_URLS).sort());
  assert.equal(mod.sounds.volumes, undefined);
  assert.equal(mod.setSoundVolume, undefined);
});

test('sounds: old saved settings keep switches and reset the master to 100%', async () => {
  const { mod, items } = await load({
    move: false, chat: true, turn: true, end: false, low: false,
    volume: 0.8, volumes: { capture: 0.4 },
  });
  assert.equal(mod.sounds.move, false);
  assert.equal(mod.sounds.chat, true);
  assert.equal(mod.sounds.turn, true);
  assert.equal(mod.sounds.end, false);
  assert.equal(mod.sounds.low, false);
  assert.equal(mod.sounds.volume, 1);

  mod.setVolume(1);
  const stored = saved(items);
  assert.equal(stored.version, 2);
  assert.equal(stored.volume, 1);
  assert.equal(stored.chat, true);
  assert.equal(stored.volumes, undefined);
});

test('sounds: version 2 master volume loads from 0 to 200% and clamps bad values', async () => {
  assert.equal((await load({ version: 2, volume: 1.75 })).mod.sounds.volume, 1.75);
  assert.equal((await load({ version: 2, volume: 5 })).mod.sounds.volume, 2);
  assert.equal((await load({ version: 2, volume: -1 })).mod.sounds.volume, 0);
  assert.equal((await load({ version: 2, volume: 'nope' })).mod.sounds.volume, 1);
  assert.equal((await load({ version: 2 })).mod.sounds.volume, 1);
  assert.equal((await load({ volume: 1.5 })).mod.sounds.volume, 1);
});

test('sounds: setVolume clamps to 200% and saves one master volume', async () => {
  const { mod, items } = await load();
  mod.setVolume(1.5);
  assert.equal(mod.sounds.volume, 1.5);
  let stored = saved(items);
  assert.equal(stored.version, 2);
  assert.equal(stored.volume, 1.5);
  assert.equal(stored.volumes, undefined);

  mod.setVolume(9);
  assert.equal(mod.sounds.volume, 2);
  assert.equal(saved(items).volume, 2);

  mod.setVolume(-3);
  assert.equal(mod.sounds.volume, 0);
  assert.equal(saved(items).volume, 0);
});

test('sounds: Web Audio gain takes a sound up to 200%', async () => {
  const { mod, played, gains } = await load(undefined, { webAudio: true });
  mod.setVolume(2);
  mod.previewSound();
  assert.equal(gains.length, 1);
  assert.ok(Math.abs(gains[0].gain.value - 1.7) < 1e-9); // your move: 85% x 200%
  const voice = voices(played).at(-1);
  assert.equal(voice.src, mod.SOUND_URLS.self);
  assert.equal(voice.crossOrigin, 'anonymous');
  assert.equal(voice.volume, 1); // gain node controls the level

  mod.premoveSound();
  assert.ok(Math.abs(gains.at(-1).gain.value - 2) < 1e-9); // premove: 100% x 200%

  mod.illegalSound();
  assert.ok(Math.abs(gains.at(-1).gain.value - 0.6) < 1e-9); // illegal: 30% x 200%

  mod.setVolume(0);
  const before = gains.length;
  mod.previewSound();
  assert.equal(gains.length, before);
});

test('sounds: without Web Audio the HTML element falls back and is capped at 100%', async () => {
  const { mod, played } = await load();
  mod.setVolume(2);
  mod.previewSound();
  const loud = voices(played).at(-1);
  assert.equal(loud.src, mod.SOUND_URLS.self);
  assert.ok(Math.abs(loud.volume - 1) < 1e-9); // 1.7 would exceed HTMLAudioElement.volume

  mod.setVolume(0.5);
  mod.previewSound();
  const quiet = voices(played).at(-1);
  assert.ok(Math.abs(quiet.volume - 0.425) < 1e-9); // 85% x 50%
});

test('sounds: switches and the master volume share one saved record', async () => {
  const { mod, items } = await load();
  mod.setVolume(1.25);
  mod.setSound('chat', true);
  const stored = saved(items);
  assert.equal(stored.version, 2);
  assert.equal(stored.chat, true);
  assert.equal(stored.volume, 1.25);
  assert.equal(stored.volumes, undefined);
});

test('sounds: mute silences everything, stops what is playing and keeps the other settings', async () => {
  const { mod, items, played } = await load({ version: 2, chat: false, volume: 1.5 });
  let stopped = 0;
  mod.previewSound();
  Audio.prototype.pause = () => { stopped++; };
  const before = voices(played).length;
  mod.setMuted(true);
  assert.equal(stopped, 1);
  mod.previewSound();
  mod.premoveSound();
  mod.moveSound('e4');
  assert.equal(voices(played).length, before);
  assert.equal(saved(items).muted, true);
  assert.equal(saved(items).chat, false);
  assert.equal(saved(items).volume, 1.5);

  mod.setMuted(false);
  mod.previewSound();
  assert.equal(voices(played).length, before + 1);
  assert.equal((await load({ version: 2, muted: true })).mod.sounds.muted, true);
});
