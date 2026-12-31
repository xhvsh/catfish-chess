import fs from 'node:fs';
import path from 'node:path';
import { FIREBASE, PATHS, accountTokenPath, normalizeStartingLevel, DEFAULT_STARTING_LEVEL, FALLBACK_STARTING_LEVEL } from './config.js';

const DOCS = FIREBASE.documentsBase;

// A request without an answer is given up after this long, so that a stuck connection cannot use up
// the clock of a running game. The game loop then tries again.
const REQUEST_MS = 8000;

// Tokens of every account this process is running, keyed by uid. Each account has its own
// Firestore client (dbFor(uid)) so any number of accounts can be driven at the same time.
const sessions = new Map(); // uid -> tokens
const refreshing = new Map(); // uid -> in-flight refresh promise
let store = null; // account registry (data/accounts.json)
let ensuring = null;

// Offset between this machine's clock and Google's server clock, learned from HTTP Date headers.
let clockOffset = 0;
export function serverNowMs() { return Date.now() + clockOffset; }
function learnClock(res) {
  const d = res?.headers?.get?.('date');
  if (!d) return;
  const sd = Date.parse(d);
  if (!Number.isFinite(sd)) return;
  const off = sd - Date.now();
  if (off > -120000 && off < 120000 && off > clockOffset) clockOffset = off;
}

// ---------- account switcher storage ----------
//
// data/accounts.json     registry: active uid, display order, cached metadata (no secrets)
// data/accounts/<uid>.json  that account's Firebase tokens (idToken + refreshToken)
// data/account.json      mirror of the active account's tokens (kept for compatibility)

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Unsigned claims from the ID token. Only used to label an account in the switcher; every
// token is validated by Google/Firestore when actually used.
export function jwtClaims(jwt) {
  try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')); } catch { return {}; }
}

function metadataFromToken(a) {
  const c = jwtClaims(a?.idToken);
  const provider = a?.provider || c.firebase?.sign_in_provider || null;
  const identities = c.firebase?.identities || {};
  const google = Array.isArray(identities['google.com']) ? identities['google.com'][0] : null;
  return {
    provider,
    isAnonymous: provider === 'anonymous',
    email: a?.email || c.email || google || null,
    displayName: a?.displayName || c.name || null,
    avatarUrl: a?.photoUrl || a?.avatarUrl || c.picture || null,
  };
}

function defaultStore() { return { activeUid: null, order: [], accounts: {} }; }

function saveStore(s = store) { writeJsonAtomic(PATHS.accounts, s); }

function loadStore() {
  if (store) return store;
  const raw = readJsonFile(PATHS.accounts);
  if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
    const s = defaultStore();
    s.activeUid = raw.activeUid || null;
    s.accounts = raw.accounts;
    s.order = Array.isArray(raw.order) ? raw.order.filter((u) => s.accounts[u]) : Object.keys(s.accounts);
    for (const u of Object.keys(s.accounts)) if (!s.order.includes(u)) s.order.push(u);
    store = s;
    return store;
  }
  store = defaultStore();
  // One-time migration of a single-account install: data/account.json becomes the first entry.
  const legacy = readJsonFile(PATHS.account);
  if (legacy && legacy.localId && legacy.refreshToken) {
    writeJsonAtomic(accountTokenPath(legacy.localId), legacy);
    const now = new Date().toISOString();
    store.accounts[legacy.localId] = { uid: legacy.localId, ...metadataFromToken(legacy), addedAt: now, lastUsedAt: now };
    store.order.push(legacy.localId);
    store.activeUid = legacy.localId;
    saveStore(store);
  }
  return store;
}

// Add or refresh an account's saved tokens + metadata. The account is signed in from this
// point on (its tokens live in the in-memory session map), independent of any other account.
function registerAccountTokens(a) {
  const s = loadStore();
  const derived = metadataFromToken(a);
  const existing = s.accounts[a.localId] || {};
  const now = new Date().toISOString();
  s.accounts[a.localId] = { ...existing, ...derived, uid: a.localId, addedAt: existing.addedAt || now, lastUsedAt: now };
  if (!s.order.includes(a.localId)) s.order.push(a.localId);
  sessions.set(a.localId, a);
  writeJsonAtomic(accountTokenPath(a.localId), a);
  if (!s.activeUid || s.activeUid === a.localId) {
    s.activeUid = a.localId;
    writeJsonAtomic(PATHS.account, a);
  }
  saveStore(s);
  return s.accounts[a.localId];
}

// Persist one account's tokens (token refresh / login) and keep its cached metadata fresh.
function saveAccount(a) {
  const uid = a.localId;
  writeJsonAtomic(accountTokenPath(uid), a);
  const s = loadStore();
  if (s.activeUid === uid) writeJsonAtomic(PATHS.account, a);
  const derived = metadataFromToken(a);
  const existing = s.accounts[uid] || {};
  s.accounts[uid] = { ...existing, ...derived, uid, addedAt: existing.addedAt || new Date().toISOString(), lastUsedAt: existing.lastUsedAt || new Date().toISOString() };
  if (!s.order.includes(uid)) s.order.push(uid);
  saveStore(s);
}

async function signUp() {
  const r = await fetch(FIREBASE.signUpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`anonymous sign-up failed (${r.status}): ${JSON.stringify(j).slice(0, 300)}`);
  return { idToken: j.idToken, refreshToken: j.refreshToken, localId: j.localId, at: Date.now(), provider: 'anonymous' };
}

async function doRefresh(refreshToken) {
  const r = await fetch(FIREBASE.refreshUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    signal: AbortSignal.timeout(REQUEST_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = j.error?.message || `HTTP ${r.status}`;
    const expired = code === 'TOKEN_EXPIRED' || code === 'INVALID_REFRESH_TOKEN' || code === 'USER_NOT_FOUND' || code === 'USER_DISABLED';
    const err = new Error(expired ? 'This account session has expired. Sign in again to reconnect it.' : `token refresh failed (${r.status}): ${code}`);
    err.code = code;
    throw err;
  }
  return { idToken: j.id_token, refreshToken: j.refresh_token, localId: j.user_id, at: Date.now() };
}

export function activeAccountUid() {
  const s = loadStore();
  return s.activeUid && s.accounts[s.activeUid] ? s.activeUid : (s.order[0] || null);
}

// Cached switcher metadata for one account (no secrets, no network).
export function accountMeta(uid) {
  if (!uid) return null;
  const s = loadStore();
  return s.accounts[uid] ? { ...s.accounts[uid], uid } : null;
}

export function listAccounts() {
  const s = loadStore();
  return s.order.filter((u) => s.accounts[u]).map((u) => ({
    ...s.accounts[u],
    uid: u,
    connected: !!(sessions.get(u)?.refreshToken || readJsonFile(accountTokenPath(u))?.refreshToken),
  }));
}

export function updateAccountMeta(uid, patch = {}) {
  if (!uid) return null;
  const s = loadStore();
  const existing = s.accounts[uid] || { uid, addedAt: new Date().toISOString() };
  s.accounts[uid] = { ...existing, ...patch, uid };
  if (!s.order.includes(uid)) s.order.push(uid);
  saveStore(s);
  return s.accounts[uid];
}

// Make sure the switcher has at least one usable account (creates an anonymous Guest on a
// fresh install). All stored accounts are then initialised side by side by the manager.
export async function ensureAccounts() {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      let s = loadStore();
      const hasToken = (u) => !!readJsonFile(accountTokenPath(u))?.refreshToken;
      let created = false;
      if (!s.order.some((u) => s.accounts[u] && hasToken(u))) {
        const a = await signUp();
        registerAccountTokens(a);
        updateAccountMeta(a.localId, { startingLevel: DEFAULT_STARTING_LEVEL, isAnonymous: true });
        s = loadStore();
        created = true;
      }
      if (!s.activeUid || !s.accounts[s.activeUid]) {
        s.activeUid = s.order.find((u) => s.accounts[u] && hasToken(u)) || s.order[0] || null;
        saveStore(s);
      }
      return { uids: s.order.filter((u) => s.accounts[u]), activeUid: s.activeUid, created };
    } finally {
      ensuring = null;
    }
  })();
  return ensuring;
}

// Refresh (if stale or forced) and return one account's tokens. Concurrent callers for the
// same uid share one in-flight refresh; different accounts refresh independently.
async function refreshTokens(uid, force = false) {
  if (!uid) throw new Error('Missing account id');
  let a = sessions.get(uid);
  if (!a) {
    const tok = readJsonFile(accountTokenPath(uid));
    if (!tok || !tok.refreshToken) throw new Error('This account is missing its saved session. Sign in again to reconnect it.');
    a = { ...tok, localId: tok.localId || uid };
    sessions.set(uid, a);
  }
  const stale = force || !a.idToken || Date.now() - Number(a.at || 0) > 50 * 60 * 1000 || tokenExpiringSoon(a.idToken);
  if (!stale) return a;
  let p = refreshing.get(uid);
  if (!p) {
    p = (async () => {
      try {
        const cur = sessions.get(uid) || a;
        const fresh = await doRefresh(cur.refreshToken);
        const next = { ...cur, ...fresh, localId: fresh.localId || cur.localId || uid };
        sessions.set(uid, next);
        saveAccount(next);
        return next;
      } finally {
        refreshing.delete(uid);
      }
    })();
    refreshing.set(uid, p);
  }
  return p;
}

function tokenExpiringSoon(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return !payload.exp || payload.exp * 1000 - Date.now() < 5 * 60 * 1000;
  } catch {
    return true;
  }
}

// Load one stored account's tokens into this process and make sure they are fresh.
export async function initAccount(uid) {
  if (!uid) throw new Error('Missing account id');
  const s = loadStore();
  if (!s.accounts[uid]) throw new Error('Unknown account');
  let tok = sessions.get(uid) || readJsonFile(accountTokenPath(uid));
  if (!tok || !tok.refreshToken) throw new Error('This account is missing its saved session. Sign in again to reconnect it.');
  sessions.set(uid, { ...tok, localId: tok.localId || uid });
  return refreshTokens(uid, false);
}

// Mark which account the dashboard is currently showing. Purely a view selection: every
// stored account keeps its own running bot and tokens, nothing is signed out.
export function setActiveAccount(uid) {
  const s = loadStore();
  if (!uid || !s.accounts[uid]) throw new Error('Unknown account');
  if (s.activeUid !== uid) { s.activeUid = uid; saveStore(s); }
  const tok = sessions.get(uid) || readJsonFile(accountTokenPath(uid));
  if (tok) writeJsonAtomic(PATHS.account, { ...tok, localId: tok.localId || uid });
  return accountMeta(uid);
}

// Create a brand-new anonymous (Guest) account without signing in anywhere. It is added to
// the switcher but not activated; the caller decides when to switch to it. `level` is the
// starting Elo written to the new user profile (defaults to 2000).
export async function createAnonymousAccount({ level } = {}) {
  const startingLevel = normalizeStartingLevel(level);
  const a = await signUp();
  const meta = registerAccountTokens(a);
  const updated = updateAccountMeta(a.localId, { startingLevel, isAnonymous: true });
  return { ...updated, connected: true };
}

export function authErrorMessage(j, fallback = 'Sign-in failed') {
  const code = String(j?.error?.message || '').split(' ')[0];
  switch (code) {
    case 'EMAIL_NOT_FOUND':
    case 'INVALID_PASSWORD':
    case 'INVALID_LOGIN_CREDENTIALS': return 'Wrong email or password';
    case 'INVALID_EMAIL': return 'That email address is not valid';
    case 'USER_DISABLED': return 'This account has been disabled';
    case 'TOO_MANY_ATTEMPTS_TRY_LATER': return 'Too many attempts. Try again later';
    case 'MISSING_PASSWORD': return 'Enter the account password';
    default: return code ? `${fallback}: ${j.error.message || code}` : fallback;
  }
}

// Sign in to an existing email/password Checkmate account (the app's "email address" login).
export async function signInWithPassword(email, password) {
  const em = String(email || '').trim();
  if (!em || !password) throw new Error('Email and password are required');
  let r;
  try {
    r = await fetch(FIREBASE.signInWithPasswordUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: em, password: String(password), returnSecureToken: true }),
    });
  } catch (e) {
    throw new Error(`Could not reach Firebase: ${e.message}`);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(authErrorMessage(j, 'Sign-in failed'));
  const a = {
    idToken: j.idToken, refreshToken: j.refreshToken, localId: j.localId, at: Date.now(),
    provider: 'password', email: j.email || em, displayName: j.displayName || null, photoUrl: j.photoUrl || null,
  };
  const meta = registerAccountTokens(a);
  return { ...meta, connected: true };
}

// Complete a Google sign-in: the dashboard popup returns a Firebase ID token + refresh token
// for the Google-linked Checkmate account. Validate them with Identity Toolkit, then store.
export async function signInWithGoogleTokens({ idToken, refreshToken } = {}) {
  if (!idToken || !refreshToken) throw new Error('Google sign-in did not return a session');
  let r;
  try {
    r = await fetch(FIREBASE.lookupUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
  } catch (e) {
    throw new Error(`Could not reach Firebase: ${e.message}`);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(authErrorMessage(j, 'Google sign-in was rejected'));
  const u = j.users?.[0];
  if (!u?.localId) throw new Error('Google sign-in did not map to a Firebase account');
  const a = {
    idToken, refreshToken, localId: u.localId, at: Date.now(),
    provider: jwtClaims(idToken).firebase?.sign_in_provider || 'google.com',
    email: u.email || null, displayName: u.displayName || null, photoUrl: u.photoUrl || null,
  };
  const meta = registerAccountTokens(a);
  return { ...meta, connected: true };
}

export function removeStoredAccount(uid) {
  const s = loadStore();
  if (!uid || !s.accounts[uid]) throw new Error('Unknown account');
  delete s.accounts[uid];
  s.order = s.order.filter((u) => u !== uid);
  if (s.activeUid === uid) s.activeUid = s.order[0] || null;
  saveStore(s);
  sessions.delete(uid);
  refreshing.delete(uid);
  try { fs.rmSync(accountTokenPath(uid), { force: true }); } catch { /* ignore */ }
  if (s.activeUid) {
    const tok = sessions.get(s.activeUid) || readJsonFile(accountTokenPath(s.activeUid));
    if (tok) writeJsonAtomic(PATHS.account, { ...tok, localId: tok.localId || s.activeUid });
  } else {
    try { fs.rmSync(PATHS.account, { force: true }); } catch { /* ignore */ }
  }
  return listAccounts();
}

// ---------- Firestore value encoding ----------

export const ref = (coll, id) => ({ __ref: `${FIREBASE.documentRoot}/${coll}/${id}` });

export function toFs(value) {
  if (value === null || value === undefined) return { nullValue: null };
  // The app stores every point-in-time field (request/game timestamp, lastMove.timestamp,
  // users.timestamp, users.lastRankingGame) as a Firestore Timestamp; an ISO string sent as
  // stringValue is invisible to `where timestamp ...` queries and crashes the app's
  // `(Timestamp) map.get("timestamp")` casts, so ISO-8601 UTC strings are encoded as timestamps.
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return { timestampValue: value };
    return { stringValue: value };
  }
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) return { integerValue: String(value) };
    if (!Number.isFinite(value)) return { nullValue: null };
    return { doubleValue: value };
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toFs) } };
  if (typeof value === 'object') {
    if (value.__ref) return { referenceValue: value.__ref };
    if (value.__geo) return { geoPointValue: { latitude: value.lat, longitude: value.lng } };
    if (value.__ts) return { timestampValue: value.iso };
    if (value.__int) return { integerValue: String(value.__int) };
    const fields = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) fields[k] = toFs(v);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

export function fromFs(v) {
  if (!v || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('referenceValue' in v) return String(v.referenceValue).split('/').pop();
  if ('geoPointValue' in v) return { lat: v.geoPointValue.latitude, lng: v.geoPointValue.longitude };
  if ('mapValue' in v) {
    const out = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) out[k] = fromFs(x);
    return out;
  }
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs);
  return v;
}

export function plain(doc) {
  if (!doc || !doc.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(doc.fields)) out[k] = fromFs(v);
  const id = doc.name ? String(doc.name).split('/').pop() : undefined;
  out._id = id;
  out.id = id;
  out._ut = doc.updateTime || null;
  out._ct = doc.createTime || null;
  return out;
}

export function fieldsToFs(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) out[k] = typeof v === 'object' && v !== null && Object.keys(v).length === 1 && Object.keys(v)[0].endsWith('Value')
      ? v
      : toFs(v);
  }
  return out;
}

// ---------- Low level REST ----------

// Firestore REST call made with one account's token. A 401 forces a token refresh for that
// account only and retries once; other accounts are never affected.
export async function fx(uid, method, p, body, { retry = true } = {}) {
  const a = await refreshTokens(uid);
  let r, text;
  try {
    r = await fetch(`${DOCS}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${a.idToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    text = await r.text();
  } catch (e) {
    return { ok: false, status: 0, body: { error: String(e?.message || e) }, network: true };
  }
  learnClock(r);
  if (r.status === 401 && retry) {
    await refreshTokens(uid, true);
    return fx(uid, method, p, body, { retry: false });
  }
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = text; }
  return { ok: r.ok, status: r.status, body: parsed };
}

const enc = (s) => encodeURIComponent(s);

async function getDoc(uid, coll, id) {
  const res = await fx(uid, 'GET', `/${coll}/${enc(id)}`);
  if (res.status === 404) return { ok: false, status: 404, doc: null };
  if (!res.ok) return { ok: false, status: res.status, doc: null, error: res.body };
  return { ok: true, status: res.status, doc: plain(res.body) };
}

async function listDocs(uid, coll, { pageSize = 300, pageToken = null, maxPages = 1 } = {}) {
  const docs = [];
  let token = pageToken;
  for (let page = 0; page < maxPages; page++) {
    const qs = `?pageSize=${pageSize}${token ? `&pageToken=${enc(token)}` : ''}`;
    const res = await fx(uid, 'GET', `/${coll}${qs}`);
    if (!res.ok) return { ok: false, status: res.status, docs, error: res.body };
    for (const d of res.body.documents || []) {
      const p = plain(d);
      if (p) docs.push(p);
    }
    token = res.body.nextPageToken || null;
    if (!token) break;
  }
  return { ok: true, status: 200, docs, nextPageToken: token };
}

async function createDoc(uid, coll, fields, id = null) {
  const p = id ? `/${coll}?documentId=${enc(id)}` : `/${coll}`;
  const res = await fx(uid, 'POST', p, { fields: fieldsToFs(fields) });
  if (!res.ok) return { ok: false, status: res.status, error: res.body, doc: null };
  const doc = plain(res.body);
  return { ok: true, status: res.status, doc, id: doc?._id };
}

async function patchDoc(uid, coll, id, fields, fieldPaths = null, { exists = null, updateTime = null } = {}) {
  const paths = fieldPaths || Object.keys(fields).filter((k) => fields[k] !== undefined);
  const mask = paths.map((k) => `updateMask.fieldPaths=${enc(k)}`).join('&');
  const qs = [mask];
  if (exists === false) qs.push('currentDocument.exists=false');
  // Only write when nobody changed the document since it was read.
  if (updateTime) qs.push(`currentDocument.updateTime=${enc(updateTime)}`);
  const res = await fx(uid, 'PATCH', `/${coll}/${enc(id)}?${qs.join('&')}`, { fields: fieldsToFs(fields) });
  if (!res.ok) return { ok: false, status: res.status, error: res.body, doc: null };
  return { ok: true, status: res.status, doc: plain(res.body) };
}

async function deleteDoc(uid, coll, id) {
  const res = await fx(uid, 'DELETE', `/${coll}/${enc(id)}`);
  return { ok: res.ok || res.status === 404, status: res.status, error: res.ok ? null : res.body };
}

// ---------- Domain helpers (scoped to one account) ----------

async function getUser(uid, targetUid = uid) {
  const r = await getDoc(uid, 'users', targetUid);
  return r.ok ? r.doc : null;
}

async function getGame(uid, gid) {
  const r = await getDoc(uid, 'games', gid);
  return r.ok ? r.doc : null;
}

async function loadBalancer(uid) {
  const r = await getDoc(uid, 'misc', 'load_balancer');
  return r.ok ? r.doc : null;
}

// Upload one account's profile picture to Firebase Storage at avatars/<uid> (the same object
// path Checkmate uses) and return the public download URL to store in users.avatarUrl.
export async function uploadAvatar(uid, bytes, contentType = 'image/png') {
  if (!uid) throw new Error('Missing account id');
  if (!bytes || !bytes.length) throw new Error('Avatar image is empty');
  const objectPath = `avatars/${uid}`;
  const send = async (force) => {
    const a = await refreshTokens(uid, force);
    return fetch(`${FIREBASE.storageBase}?name=${enc(objectPath)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.idToken}`, 'content-type': contentType },
      body: bytes,
    });
  };
  let r = await send(false);
  if (r.status === 401) r = await send(true);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`avatar upload failed (${r.status}): ${JSON.stringify(j).slice(0, 200)}`);
  const token = j.downloadTokens || null;
  if (!token) throw new Error('avatar upload returned no download token');
  return `${FIREBASE.storageBase}/${enc(objectPath)}?alt=media&token=${enc(String(token))}`;
}

async function patchUserAvatar(uid, avatarUrl) {
  return patchDoc(uid, 'users', uid, { avatarUrl: avatarUrl || null }, ['avatarUrl']);
}

// Create a minimal profile for a freshly signed-in account (anonymous guest, or a new
// Google/email account that has no Checkmate user document yet), matching what the app +
// probes write when a user doc does not exist. New guests start at the requested level
// (default 2000); if the backend ever rejects a higher level we fall back to 2000.
async function ensureUserProfile(uid, username = null, { isAnonymous = true, avatarUrl = null, country = 'US', level = null } = {}) {
  const existing = await getUser(uid, uid);
  if (existing) return existing;
  const requested = normalizeStartingLevel(level);
  const candidates = requested > FALLBACK_STARTING_LEVEL ? [requested, FALLBACK_STARTING_LEVEL] : [requested];
  let last = null;
  for (const candidate of candidates) {
    const now = new Date().toISOString();
    const anon = !!isAnonymous;
    const fields = {
      username: username || (anon ? `#AU#${uid}` : `player${Date.now().toString(36)}`),
      country,
      avatarUrl: avatarUrl || null,
      level: candidate,
      notificationToken: `jax-${uid}`,
      isAnonymous: anon,
      createdAt: now,
      timestamp: now,
      stats: { gamesAll: 0, gamesWins: 0, gamesLosses: 0, gamesDraws: 0 },
      score: 0,
      rankingGlobal: 0,
      rankingCountry: 0,
      puzzles: { puzzlesIndex: 0, puzzlesPoints: 0 },
    };
    const res = await createDoc(uid, 'users', fields, uid);
    if (res.ok) return res.doc;
    last = res;
    // Only retry when the level itself may have been rejected; other errors (e.g. 409) fail.
    const rejected = res.status === 400 || res.status === 403 || /level/i.test(JSON.stringify(res.error || ''));
    if (!rejected) break;
  }
  throw new Error(`could not create user profile: ${last?.status} ${JSON.stringify(last?.error ?? '').slice(0, 300)}`);
}

// One independent Firestore client per account: every call is authenticated with that
// account's own token, so bots for different accounts can run at the same time.
export function dbFor(uid) {
  if (!uid) throw new Error('dbFor(uid) requires an account id');
  return Object.freeze({
    uid,
    fx: (method, p, body, opts) => fx(uid, method, p, body, opts),
    refresh: (force = false) => refreshTokens(uid, force),
    getDoc: (coll, id) => getDoc(uid, coll, id),
    listDocs: (coll, opts) => listDocs(uid, coll, opts),
    createDoc: (coll, fields, id = null) => createDoc(uid, coll, fields, id),
    patchDoc: (coll, id, fields, fieldPaths = null, opts) => patchDoc(uid, coll, id, fields, fieldPaths, opts),
    deleteDoc: (coll, id) => deleteDoc(uid, coll, id),
    getUser: (targetUid = uid) => getUser(uid, targetUid),
    getGame: (gid) => getGame(uid, gid),
    loadBalancer: () => loadBalancer(uid),
    ensureUserProfile: (username = null, opts = {}) => ensureUserProfile(uid, username, opts),
    uploadAvatar: (bytes, contentType = 'image/png') => uploadAvatar(uid, bytes, contentType),
    patchUserAvatar: (url) => patchUserAvatar(uid, url),
  });
}
