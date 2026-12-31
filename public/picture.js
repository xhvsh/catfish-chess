// Change an account's name and profile picture. The picture is cropped to a square and redrawn here, so
// only the visible part is sent and hidden data in the file (such as where a photo was taken) is not.

import { closesDialog } from '/dialog.js';

const $ = (id) => document.getElementById(id);
const dialog = $('pictureDialog');
const canvas = $('pictureCanvas');
const ctx = canvas.getContext('2d');
const file = $('pictureFile');
const error = $('pictureError');
const nameInput = $('nameInput');
const SIZE = canvas.width;

let accounts = [];
let uid = null;
let image = null; // the chosen file
let at = { x: 0.5, y: 0.5 }; // which part of it is shown
let busy = false;

addEventListener('jax:state', (e) => { accounts = e.detail?.accounts || accounts; });

const account = () => accounts.find((a) => a.uid === uid) || {};
const isGuest = () => account().isAnonymous === true || account().provider === 'anonymous';
const oldName = () => (isGuest() ? '' : account().username || '');
const renamed = () => !isGuest() && nameInput.value.trim() !== oldName();

const spare = () => {
  const scale = SIZE / Math.min(image.width, image.height);
  return { w: image.width * scale, h: image.height * scale };
};

function draw() {
  if (!image) return;
  const { w, h } = spare();
  // Pictures with see-through parts get the page's black behind them.
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, (SIZE - w) * at.x, (SIZE - h) * at.y, w, h);
}

function render() {
  const url = account().avatarUrl || '';
  const now = $('pictureNow');
  canvas.hidden = !image;
  now.hidden = !!image || !url;
  if (url && now.getAttribute('src') !== url) now.src = url;
  $('pictureNone').hidden = !!image || !!url;
  const movable = !!image && image.width !== image.height;
  canvas.classList.toggle('movable', movable);
  $('pictureText').textContent = movable ? 'Drag the picture to position it.' : isGuest() ? 'Everyone on Checkmate can see this. Guests cannot change their name.' : 'Everyone on Checkmate can see this.';
  const changed = !!image || renamed();
  $('nameRow').hidden = isGuest();
  nameInput.disabled = busy;
  $('pictureSave').hidden = !changed;
  $('pictureRemove').hidden = changed || !url;
  $('picturePick').className = `btn ${changed ? 'ghost' : 'primary'}`;
  $('picturePick').textContent = image ? 'Choose another' : 'Choose a picture';
  $('pictureSave').textContent = busy ? 'Saving' : 'Save';
  for (const b of dialog.querySelectorAll('button')) b.disabled = busy;
}

function fail(text) {
  error.textContent = text;
  error.hidden = !text;
}

async function post(path, body) {
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid, ...body }) });
    return await res.json();
  } catch { return { ok: false, error: 'Catfish is not running' }; }
}

// The name goes first, since it is the one that can be refused.
async function send(name, picture) {
  if (busy) return;
  busy = true;
  fail('');
  render();
  let r = { ok: true };
  if (name !== undefined) {
    r = await post('/api/username', { username: name });
    if (r.ok) accounts = accounts.map((a) => (a.uid === uid ? { ...a, username: r.username } : a));
  }
  if (r.ok && picture !== undefined) r = await post('/api/avatar', { image: picture });
  busy = false;
  if (r.ok) dialog.close();
  else fail(r.error || 'Could not save');
  render();
}

$('accountList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act="picture"]');
  if (!b) return;
  uid = b.dataset.uid;
  image = null;
  nameInput.value = oldName();
  fail('');
  render();
  dialog.showModal();
});

$('picturePick').addEventListener('click', () => file.click());
file.addEventListener('change', async () => {
  const f = file.files[0];
  file.value = '';
  if (!f) return;
  try {
    const next = await createImageBitmap(f);
    image?.close();
    image = next;
    at = { x: 0.5, y: 0.5 };
    fail('');
    draw();
  } catch { fail('This file is not a picture that can be opened. Try a JPG or PNG.'); }
  render();
});
function save() {
  const name = renamed() ? nameInput.value.trim() : undefined;
  if (name !== undefined && !/^[A-Za-z0-9_-]{3,20}$/.test(name)) { fail('Use 3 to 20 letters, numbers, - or _'); nameInput.focus(); return; }
  if (name === undefined && !image) return;
  send(name, image ? canvas.toDataURL('image/jpeg', 0.9).split(',')[1] : undefined);
}
$('pictureSave').addEventListener('click', save);
$('pictureRemove').addEventListener('click', () => send(undefined, null));
nameInput.addEventListener('input', () => { fail(''); render(); });
nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });

canvas.addEventListener('pointerdown', (e) => {
  if (!image || busy) return;
  canvas.setPointerCapture(e.pointerId);
  const from = { px: e.clientX, py: e.clientY, ...at };
  const scale = SIZE / canvas.clientWidth;
  const { w, h } = spare();
  const move = (ev) => {
    const along = (start, moved, over) => (over < 1 ? 0.5 : Math.max(0, Math.min(1, start - (moved * scale) / over)));
    at = { x: along(from.x, ev.clientX - from.px, w - SIZE), y: along(from.y, ev.clientY - from.py, h - SIZE) };
    draw();
  };
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('lostpointercapture', () => canvas.removeEventListener('pointermove', move), { once: true });
});

dialog.addEventListener('click', (e) => { if (!busy && closesDialog(e, dialog)) dialog.close(); });
dialog.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
dialog.addEventListener('close', () => { image?.close(); image = null; });
