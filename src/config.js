import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DATA_DIR = path.join(ROOT, 'data');
const safeId = (uid) => String(uid || '').replace(/[^A-Za-z0-9_-]/g, '_');

export const FIREBASE = Object.freeze({
  apiKey: 'AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  projectId: 'checkmate-17950',
  documentsBase: 'https://firestore.googleapis.com/v1/projects/checkmate-17950/databases/(default)/documents',
  signUpUrl: 'https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  signInWithPasswordUrl: 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  lookupUrl: 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  refreshUrl: 'https://securetoken.googleapis.com/v1/token?key=AIzaSyBRKClWWQ0u4Av4Ubq84-a-a3pRRU6-H70',
  documentRoot: 'projects/checkmate-17950/databases/(default)/documents',
  storageBucket: 'checkmate-17950.appspot.com',
  storageBase: 'https://firebasestorage.googleapis.com/v0/b/checkmate-17950.appspot.com/o',
  // Web client ID from the app's resources (R.string.default_web_client_id); the browser
  // Google popup uses the project's Firebase auth domain, which is authorised for it.
  authDomain: 'checkmate-17950.firebaseapp.com',
  googleClientId: '806087671114-50arcdkqubtgnfg1tubddkv0q8llh4vi.apps.googleusercontent.com',
});

export const PATHS = Object.freeze({
  data: DATA_DIR,
  account: path.join(DATA_DIR, 'account.json'), // mirror of the active account's tokens (legacy path)
  accounts: path.join(DATA_DIR, 'accounts.json'), // account switcher registry (no secrets)
  accountsDir: path.join(DATA_DIR, 'accounts'), // data/accounts/<uid>.json token files
  settings: path.join(DATA_DIR, 'settings.json'), // shared engine settings (+ legacy mode/autoQueue)
  engineTuning: path.join(DATA_DIR, 'engine-tuning.json'), // learned auto-engine multipliers per bucket
  settingsDir: path.join(DATA_DIR, 'settings'), // per-account prefs: data/settings/<uid>.json
  history: path.join(DATA_DIR, 'history.json'), // legacy single-account history (migrated per account)
  historyDir: path.join(DATA_DIR, 'history'), // data/history/<uid>.json
  public: path.join(ROOT, 'public'),
  engine: process.env.STOCKFISH_PATH || path.join(ROOT, 'engine', process.platform === 'win32' ? 'stockfish.exe' : 'stockfish'),
});

// Per-account files so switching accounts never mixes games, ratings or pending sessions.
export const historyPath = (uid) => path.join(PATHS.historyDir, `${safeId(uid)}.json`);
export const chatsPath = (uid) => path.join(PATHS.data, 'chats', `${safeId(uid)}.json`);
export const sessionPath = (uid) => path.join(PATHS.data, 'sessions', `${safeId(uid)}.json`);
export const accountTokenPath = (uid) => path.join(PATHS.accountsDir, `${safeId(uid)}.json`);
export const prefsPath = (uid) => path.join(PATHS.settingsDir, `${safeId(uid)}.json`);

export const SERVER = Object.freeze({
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8787),
});

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Starting Elo for new guest accounts. The app's onboarding offers 400/800/1200/1600/2000,
// but Firestore accepts creating users/<uid> with level 3000 as well (verified live). Catfish
// defaults new guests to 2000 and lets the user pick any other listed starting rating.
export const STARTING_LEVELS = Object.freeze([400, 800, 1200, 1600, 2000, 3000]);
export const DEFAULT_STARTING_LEVEL = 2000;
export const FALLBACK_STARTING_LEVEL = 2000;
export const MIN_LEVEL = 100;
export const MAX_LEVEL = 3000;

// Accept a whole-number level inside the backend's accepted range; blank/invalid falls back.
export function normalizeStartingLevel(value, fallback = DEFAULT_STARTING_LEVEL) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, Math.round(n)));
}

// Checkmate's matchmaker pairs queue requests whose `level` values are within ~500 of each
// other (live pairs observed up to a 499 difference), and the active lobby almost never has
// anyone above ~2600 waiting. A 3000-rated account therefore waits alone and its request is
// removed after ~20s without a match. Catfish keeps the account's real rating untouched but writes
// a capped matchmaking level into the queue request so high-rated guests can still find games.
export const QUEUE_LEVEL_CAP = 2500;
export function queueRequestLevel(level) {
  if (level === null || level === undefined || level === '') return 800;
  const n = Number(level);
  if (!Number.isFinite(n)) return 800;
  return Math.min(QUEUE_LEVEL_CAP, Math.max(MIN_LEVEL, Math.round(n)));
}

// Mode table mirrored from eo0.java (case 1..9) and LoadBalancerConfig accessors.
// `lb` is the key used in misc/load_balancer as `mode_<lb>_colls` / `mode_<lb>_gpc`.
export const MODES = Object.freeze([
  { id: '600+0', gameTime: 600, moveTime: 0, label: '10+0', title: 'Classic', base: 'game_requests', lb: '600' },
  { id: '300+0', gameTime: 300, moveTime: 0, label: '5+0', title: 'Blitz', base: 'game_requests_other_300', lb: '300' },
  { id: '180+0', gameTime: 180, moveTime: 0, label: '3+0', title: 'Blitz', base: 'game_requests_other_180', lb: '180' },
  { id: '180+2', gameTime: 180, moveTime: 2, label: '3+2', title: 'Blitz', base: 'game_requests_other_180p2', lb: '180p2' },
  { id: '120+1', gameTime: 120, moveTime: 1, label: '2+1', title: 'Bullet', base: 'game_requests_other_120p1', lb: '120p1' },
  { id: '60+0', gameTime: 60, moveTime: 0, label: '1+0', title: 'Bullet', base: 'game_requests_other_60', lb: '60' },
  { id: '60+1', gameTime: 60, moveTime: 1, label: '1+1', title: 'Bullet', base: 'game_requests_other_60p1', lb: '60p1' },
  { id: '1200+0', gameTime: 1200, moveTime: 0, label: '20+0', title: 'Rapid', base: 'game_requests_other_1200', lb: '1200' },
  { id: '1800+0', gameTime: 1800, moveTime: 0, label: '30+0', title: 'Rapid', base: 'game_requests_other_1800', lb: '1800' },
]);

export const MODE_BY_ID = Object.freeze(Object.fromEntries(MODES.map((m) => [m.id, m])));

export function modeFromGameType(gameType) {
  const gt = Number(gameType?.gameTime);
  const mt = Number(gameType?.moveTime || 0);
  return MODES.find((m) => m.gameTime === gt && m.moveTime === mt) || null;
}

// Terminal statuses and how they map onto the bot's result.
export const TERMINAL_STATUSES = Object.freeze(['FINISHED_W', 'FINISHED_B', 'GIVE_UP_W', 'GIVE_UP_B', 'DRAW', 'DRAW_TIMEOUT']);
export const isTerminalStatus = (s) => TERMINAL_STATUSES.includes(s);

export const DRAW_REQ_STATUSES = Object.freeze(['DRAW_REQ_W', 'DRAW_REQ_B']);

// Abandon / inactivity timeout (GameOnlineActivity.b()) in seconds of no FEN change.
export function abandonSeconds(gameTime) {
  switch (Number(gameTime)) {
    case 60: return 10;
    case 120:
    case 180:
    case 300: return 15;
    default: return 30;
  }
}

// Time control used for the inactivity countdown when the app falls back to b().
export const TURN_GRACE_MS = 1500;

// m22.c(): "opponent abandoning" second-stage threshold in ms (real TIMEOUT win).
export function abandonRealMs(gameTime) {
  switch (Number(gameTime)) {
    case 60: return 30000;
    case 120: return 40000;
    case 180: return 50000;
    case 300: return 90000;
    case 600: return 120000;
    case 1200: return 180000;
    case 1800: return 240000;
    default: return 120000;
  }
}

export function abandonStage1Ms(gameTime) {
  return abandonSeconds(gameTime) * 1000;
}

// eo0.java collection selection. Returns { pool, list, source }.
export function selectQueuePool(lb, mode, nowMs = Date.now()) {
  const valid = !!(lb && lb._enabled === true && lb.games_active_last_10_mins_ts && lb.games_active_last_10_mins > 100
    && nowMs - new Date(lb.games_active_last_10_mins_ts).getTime() < 1200000);
  if (!valid) {
    let pool;
    if (mode.id === '600+0') {
      const j = nowMs % 5;
      pool = j === 0 ? 'game_requests' : `game_requests_${j}`;
    } else if (mode.gameTime === 300) pool = 'game_requests_other_300';
    else if (mode.gameTime === 1200) pool = 'game_requests_other_1200';
    else if (mode.gameTime === 1800) pool = 'game_requests_other_1800';
    else pool = 'game_requests_other';
    return { pool, list: [pool], source: 'fallback' };
  }
  const numK = Number(lb[`mode_${mode.lb}_colls`] ?? 0);
  let gpc = Number(lb[`mode_${mode.lb}_gpc`] ?? 0);
  if (!Number.isFinite(gpc) || gpc <= 0) gpc = 1000000;
  const active = Number(lb.games_active_last_10_mins || 0);
  let list;
  if (numK > 0) {
    const i = Math.floor(active / gpc) + 1;
    const iMin = Math.min(numK, i);
    list = [];
    for (let k = 0; k < iMin; k++) list.push(k === 0 ? mode.base : `${mode.base}_${k}`);
  } else {
    list = ['game_requests_other'];
  }
  const pool = list[Math.floor(Math.random() * list.length)];
  return { pool, list, source: 'load_balancer' };
}
