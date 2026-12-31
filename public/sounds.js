// Chess.com theme sounds, played from the public chesscomfiles URLs.
// The browser only lets a page make sound after the first click or key press.

const BASE = 'https://images.chesscomfiles.com/chess-themes/sounds/_MP3_/default/';
export const SOUND_URLS = Object.freeze({
  start: `${BASE}game-start.mp3`,
  end: `${BASE}game-end.mp3`,
  capture: `${BASE}capture.mp3`,
  castle: `${BASE}castle.mp3`,
  premove: `${BASE}premove.mp3`,
  self: `${BASE}move-self.mp3`,
  opponent: `${BASE}move-opponent.mp3`,
  check: `${BASE}move-check.mp3`,
  promote: `${BASE}promote.mp3`,
  notify: `${BASE}notify.mp3`,
  illegal: `${BASE}illegal.mp3`,
  low: `${BASE}tenseconds.mp3`,
});

// Fixed level of each recording, tuned once in Settings. The one master volume slider scales
// all of them; there are no per-sound controls.
export const SOUND_MIX = Object.freeze({
  start: 0.85, end: 1, capture: 0.4, castle: 0.65, premove: 1,
  self: 0.85, opponent: 0.95, check: 0.9, promote: 0.85,
  notify: 1, illegal: 0.3, low: 0.5,
});

const KEY = 'catfish-sounds';
const HEARD = 'catfish-heard';
const VERSION = 2;
export const DEFAULT_VOLUME = 1;
export const MAX_VOLUME = 2;
// `move` covers every sound made by a chess move (also castle, capture, check, promote, premove,
// illegal and the start of a game), `end` the end of a game, `low` the ten-seconds warning.
// `muted` silences all of them and leaves the switches and the volume as they are.
export const sounds = { move: true, chat: true, turn: false, end: true, low: true, muted: false, volume: DEFAULT_VOLUME };
const clampVolume = (v) => {
  if (v === null || v === '') return DEFAULT_VOLUME;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_VOLUME, n)) : DEFAULT_VOLUME;
};
const read = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (!saved || typeof saved !== 'object') return;
    for (const k of ['move', 'chat', 'turn', 'end', 'low']) if (typeof saved[k] === 'boolean') sounds[k] = saved[k];
    sounds.muted = saved.muted === true;
    // Version 1 saved a 0..1 master (default 80%) and per-sound levels. Those are gone; start
    // the new 0..200% slider at its 100% default once, keeping only the on/off switches.
    sounds.volume = saved.version === VERSION ? clampVolume(saved.volume) : DEFAULT_VOLUME;
  } catch { /* as they are */ }
};
read();
addEventListener('storage', (e) => { if (e.key === KEY) { read(); if (sounds.muted) hush(); } });
function save() {
  try { localStorage.setItem(KEY, JSON.stringify({ version: VERSION, ...sounds })); } catch { /* only this visit */ }
}

export function setVolume(v) {
  sounds.volume = clampVolume(v);
  save();
}

const playing = new Set(); // sounds that can still be heard
function hush() {
  for (const a of playing) a.pause();
  playing.clear();
}
export function setMuted(on) {
  sounds.muted = !!on;
  save();
  if (on) hush();
}

let unlocked = false;
const players = new Map(); // name -> one preloaded Audio element
function player(name) {
  let a = players.get(name);
  if (!a) {
    a = new Audio();
    // The same origin headers allow the Web Audio gain below to boost a sound past 100%.
    a.crossOrigin = 'anonymous';
    a.preload = 'auto';
    a.src = SOUND_URLS[name];
    a.load?.();
    players.set(name, a);
  }
  return a;
}
// Start fetching them as soon as the page loads.
for (const name of Object.keys(SOUND_URLS)) player(name);

let ctx = null;
function audioContext() {
  if (ctx) return ctx;
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) return null;
  try { ctx = new AC(); } catch { ctx = null; }
  return ctx;
}
function resume(c) {
  if (c?.state !== 'suspended' || !c.resume) return;
  try { c.resume()?.catch?.(() => {}); } catch { /* ignore */ }
}

function unlock() {
  if (unlocked) return;
  unlocked = true;
  resume(audioContext());
  // A muted play on the first gesture unlocks playback for the sounds that arrive later.
  try {
    const a = player('self');
    a.volume = 0;
    a.play().then(() => { a.pause(); a.currentTime = 0; a.volume = 1; }).catch(() => { a.volume = 1; });
  } catch { /* no sound here */ }
}
for (const type of ['pointerdown', 'keydown']) addEventListener(type, unlock, { capture: true, passive: true });

function sound(name) {
  if (!unlocked || sounds.muted || !SOUND_URLS[name]) return;
  const level = (SOUND_MIX[name] ?? 0.85) * sounds.volume;
  if (level <= 0) return;
  if (document.hidden && name !== 'notify' && name !== 'end') return;
  const base = player(name);
  // A fresh element per play lets two sounds (capture + check, move-check + game-end) overlap,
  // and lets the same sound ring again at once on fast moves without cutting itself off.
  const a = base.cloneNode(false);
  a.crossOrigin = 'anonymous';
  a.volume = 1;
  let boosted = false;
  const c = audioContext();
  if (c) {
    try {
      resume(c);
      const source = c.createMediaElementSource(a);
      const gain = c.createGain();
      gain.gain.value = level;
      source.connect(gain);
      gain.connect(c.destination);
      boosted = true;
    } catch { boosted = false; }
  }
  // HTMLAudioElement tops out at 1. Web Audio gain takes the master slider up to 200%.
  if (!boosted) a.volume = Math.min(1, Math.max(0, level));
  try { a.currentTime = 0; } catch { /* not loaded yet */ }
  playing.add(a);
  a.onended = () => playing.delete(a);
  a.play().catch(() => {
    if (!playing.delete(a)) return; // muted before it started
    // Autoplay was still blocked; try once on the next gesture.
    if (!unlocked) return;
    const retry = () => { if (!sounds.muted) a.play().catch(() => {}); };
    addEventListener('pointerdown', retry, { once: true, capture: true });
  });
}

function ring(tune) {
  for (const name of Array.isArray(tune) ? tune : [tune]) sound(name);
}

export function setSound(kind, on) {
  sounds[kind] = on;
  save();
  if (!on) return;
  unlock();
  const preview = { move: 'self', chat: 'notify', turn: 'notify', end: 'end', low: 'low' }[kind];
  if (preview) sound(preview);
}

// Hear the current master volume right away (used when its slider is released).
export function previewSound() {
  unlock();
  sound('self');
}

// `id` names what happened. The dashboard and the Chats page can both be open, only one rings.
export async function play(kind, id, tune = kind) {
  if (!sounds[kind] || !unlocked) return;
  const claim = () => {
    try {
      const heard = JSON.parse(localStorage.getItem(HEARD)) || [];
      if (heard.includes(id)) return false;
      localStorage.setItem(HEARD, JSON.stringify([...heard, id].slice(-80)));
    } catch { /* then it can ring twice */ }
    return true;
  };
  if (navigator.locks ? await navigator.locks.request(HEARD, claim) : claim()) ring(tune);
}

// The sounds a SAN move makes. `opts.mine` selects move-self or move-opponent; capture, castle,
// promotion and check are layered like Chess.com does.
export function moveTune(san, opts = {}) {
  const text = String(san || '');
  const names = [];
  if (text.startsWith('O-O')) names.push('castle');
  else if (text.includes('=') || opts.promotion) {
    names.push('promote');
    if (text.includes('x') || opts.capture) names.push('capture');
  } else if (text.includes('x') || opts.capture) names.push('capture');
  else names.push(opts.mine === false ? 'opponent' : 'self');
  if ((text.includes('+') || text.includes('#')) && !opts.skipCheck) names.push('check');
  return names;
}

// Moves are heard while a game is on screen. Without an `id` it always sounds, for the replay.
export function moveSound(san, id = null, opts = {}) {
  if (!sounds.move || document.hidden || !unlocked) return;
  const tune = moveTune(san, opts);
  if (id) play('move', id, tune); else ring(tune);
}

export function gameStartSound(id) { play('move', `start ${id}`, 'start'); }
export function gameEndSound(id, checkmate = false) { play('end', `end ${id}`, checkmate ? ['check', 'end'] : 'end'); }
export function premoveSound() { if (sounds.move && !document.hidden) sound('premove'); }
export function illegalSound() { if (sounds.move && !document.hidden) sound('illegal'); }
export function lowTimeSound(id) { play('low', id, 'low'); }
export function turnSound(id) { play('turn', id, 'notify'); }

// A chat as the server sends it. Old messages are not news.
export function chatSound(chat) {
  const theirs = (chat.messages || []).filter((m) => !m.mine);
  const last = theirs.at(-1);
  if (last?.at && Date.now() - last.at < 15_000) play('chat', `chat ${chat.gameId} ${theirs.length}`, 'notify');
}
