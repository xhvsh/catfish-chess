import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { PATHS } from './config.js';

const LOOK_MOVES = 4;

// Thin UCI driver around the Stockfish binary. One search at a time.
export class Stockfish {
  constructor({ path = PATHS.engine, threads = 2, hash = 256, multiPv = 1 } = {}) {
    this.path = path;
    this.threads = threads;
    this.hash = hash;
    this.multiPv = multiPv;
    this.proc = null;
    this.readyPromise = null;
    this.buf = '';
    this.info = null; // latest parsed info line
    this.best = null; // { bestmove, ponder }
    this.moves = []; // the first move of every line of the current search, best first
    this.onLine = null; // optional tap for logging
    this.queue = Promise.resolve();
    this.engineName = null;
    this.engineAuthor = null;
    this._needsNewGame = true; // a freshly spawned engine starts with an empty hash
  }

  _spawn() {
    if (!fs.existsSync(this.path)) throw new Error(`Stockfish binary not found at ${this.path}`);
    const proc = spawn(this.path, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    this.buf = '';
    this._needsNewGame = true;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._onData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', () => {});
    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
        this.readyPromise = null;
      }
    });
    proc.on('error', () => {
      if (this.proc === proc) {
        this.proc = null;
        this.readyPromise = null;
      }
    });
    return proc;
  }

  _send(cmd) {
    if (!this.proc) throw new Error('Stockfish is not running');
    this.proc.stdin.write(cmd + '\n');
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      if (this.onLine) { try { this.onLine(line); } catch { /* ignore */ } }
      if (line.startsWith('id name ')) this.engineName = line.slice(8).trim();
      else if (line.startsWith('id author ')) this.engineAuthor = line.slice(10).trim();
      else if (line.startsWith('info ')) this._parseInfo(line);
      else if (line.startsWith('bestmove ')) this._parseBest(line);
    }
  }

  _parseInfo(line) {
    const tokens = line.split(/\s+/);
    let depth = null, seldepth = null, multiPv = 1, nodes = null, nps = null, timeMs = null, score = null, pv = null, currmove = null, hashfull = null;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === 'depth') depth = Number(tokens[++i]);
      else if (t === 'seldepth') seldepth = Number(tokens[++i]);
      else if (t === 'multipv') multiPv = Number(tokens[++i]);
      else if (t === 'nodes') nodes = Number(tokens[++i]);
      else if (t === 'nps') nps = Number(tokens[++i]);
      else if (t === 'time') timeMs = Number(tokens[++i]);
      else if (t === 'hashfull') hashfull = Number(tokens[++i]);
      else if (t === 'currmove') currmove = tokens[++i];
      else if (t === 'score') {
        const kind = tokens[++i];
        const value = Number(tokens[++i]);
        let bound = null;
        if (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound') bound = tokens[++i];
        score = { type: kind, value, bound };
      } else if (t === 'pv') { pv = tokens.slice(i + 1); break; }
    }
    if (pv?.length && !score?.bound) this.moves[multiPv - 1] = pv[0];
    if (multiPv !== 1) return;
    const cand = { depth, seldepth, nodes, nps, timeMs, hashfull, score, pv, currmove, multiPv };
    // Keep the deepest/richest info for the current search. Prefer lines with a score and pv.
    if (score && pv && pv.length && (!this.info || (depth ?? 0) >= (this.info.depth ?? 0) || !this.info.score)) {
      this.info = cand;
    }
  }

  _parseBest(line) {
    const m = /^bestmove\s+(\S+)(?:\s+ponder\s+(\S+))?/.exec(line);
    if (!m) return;
    this.best = { bestmove: m[1], ponder: m[2] || null };
    if (this._resolveBest) { const r = this._resolveBest; this._resolveBest = null; r(this.best); }
  }

  async start() {
    if (this.proc && this.readyPromise) return this.readyPromise;
    const proc = this._spawn();
    this.readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Stockfish UCI handshake timed out')), 15000);
      const onData = (chunk) => {
        if (String(chunk).includes('uciok')) {
          clearTimeout(timer);
          proc.stdout.off('data', onData);
          resolve();
        }
      };
      proc.stdout.on('data', onData);
      proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Stockfish exited during handshake (${code})`)); });
      this._send('uci');
    });
    try {
      await this.readyPromise;
      this._send(`setoption name Threads value ${this.threads}`);
      this._send(`setoption name Hash value ${this.hash}`);
      this._send(`setoption name MultiPV value ${this.multiPv}`);
      this._send('setoption name UCI_AnalyseMode value false');
      this._send('isready');
    } catch (e) {
      this.readyPromise = null;
      throw e;
    }
    return true;
  }

  async ensure() {
    if (!this.proc || !this.readyPromise) {
      this.info = null;
      this.best = null;
      await this.start();
    }
  }

  // Options are queued behind any running search so UCI is never changed mid-search.
  setOptions({ threads, hash } = {}) {
    const run = async () => {
      await this.ensure();
      let changed = false;
      if (threads != null && threads !== this.threads) { this.threads = threads; this._send(`setoption name Threads value ${threads}`); changed = true; }
      if (hash != null && hash !== this.hash) { this.hash = hash; this._send(`setoption name Hash value ${hash}`); changed = true; }
      if (changed) this._send('isready');
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  // Serialized search: position fen <fen> / go movetime <ms>.
  // `ucinewgame` is only sent at the start of a new game (newGame=true) or on a freshly
  // spawned engine, so the transposition table survives between moves and previews.
  // `look` spends that many ms of the movetime on the best LOOK_MOVES moves first and hands them to
  // `onMoves`. The search itself follows one line only, as several would cost it depth.
  search(fen, { movetime = 700, depth = null, nodes = null, newGame = true, look = 0, onMoves = null, only = null } = {}) {
    const run = async () => {
      await this.ensure();
      const started = Date.now();
      let moves = [];
      const go = async (command) => {
        this.info = null;
        this.best = null;
        this.moves = [];
        const proc = this.proc;
        let onExit = null;
        const done = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this._resolveBest) { this._resolveBest = null; reject(new Error('Stockfish search timed out')); }
          }, Math.max(10000, movetime * 5 + 5000));
          this._resolveBest = (b) => { clearTimeout(timer); resolve(b); };
          onExit = (code) => {
            clearTimeout(timer);
            if (this._resolveBest) { const r = this._resolveBest; this._resolveBest = null; r(null); }
            reject(new Error(`Stockfish exited during search (${code})`));
          };
          proc?.once('exit', onExit);
        });
        this._send(command);
        try {
          return await done;
        } catch (e) {
          // Restart engine on failure so the next call works.
          try { this.proc?.kill(); } catch { /* ignore */ }
          this.proc = null;
          this.readyPromise = null;
          throw e;
        } finally {
          if (onExit) proc?.off?.('exit', onExit);
        }
      };
      if (newGame || this._needsNewGame) {
        this._send('ucinewgame');
        this._needsNewGame = false;
      }
      this._send(`position fen ${fen}`);
      if (look > 0) {
        this._send(`setoption name MultiPV value ${LOOK_MOVES}`);
        await go(`go movetime ${Math.round(look)}`);
        this._send(`setoption name MultiPV value ${this.multiPv}`);
        moves = [...new Set(this.moves.filter(Boolean))];
        try { onMoves?.(moves); } catch { /* only for show */ }
      }
      // `only` limits the search to these moves.
      const best = await go((depth != null ? `go depth ${depth}`
        : nodes != null ? `go nodes ${nodes}`
          : `go movetime ${Math.max(10, Math.round(movetime - look))}`) + (only ? ` searchmoves ${only.join(' ')}` : ''));
      if (!best || !best.bestmove || best.bestmove === '(none)') {
        return {
          bestmove: null,
          ponder: null,
          info: this.info,
          fen,
          elapsedMs: Date.now() - started,
          engine: this.engineName || 'Stockfish',
        };
      }
      return {
        bestmove: best.bestmove,
        moves: [best.bestmove, ...moves.filter((m) => m !== best.bestmove)],
        ponder: best.ponder,
        info: this.info ? { ...this.info } : null,
        fen,
        elapsedMs: Date.now() - started,
        engine: this.engineName || 'Stockfish',
      };
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async stop() {
    try {
      if (this.proc) {
        this._send('stop');
        this._send('quit');
        const proc = this.proc;
        await new Promise((resolve) => {
          const t = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } resolve(); }, 1500);
          proc.once('exit', () => { clearTimeout(t); resolve(); });
        });
      }
    } catch { /* ignore */ }
    this.proc = null;
    this.readyPromise = null;
  }
}

// Convert a UCI score into white-perspective centipawns (mate = ±10000-ish scaled).
export function evalWhite(info, turn) {
  if (!info?.score) return null;
  const { type, value } = info.score;
  const sign = turn === 'w' ? 1 : -1;
  if (type === 'mate') return { type: 'mate', value: value * sign, cp: value > 0 ? 10000 - value * 10 : value < 0 ? -10000 - value * 10 : null };
  return { type: 'cp', value: value * sign, cp: value * sign };
}
