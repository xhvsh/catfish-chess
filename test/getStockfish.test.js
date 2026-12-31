import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { install } from '../tools/get-stockfish.js';

test('stockfish setup: installs a matching download and leaves nothing of a wrong one', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catfish engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'stockfish'));
  fs.writeFileSync(path.join(dir, 'stockfish', 'stockfish-windows-x86-64-universal.exe'), 'engine');
  fs.writeFileSync(path.join(dir, 'stockfish', 'Copying.txt'), 'license');
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', path.join(dir, 'a.zip'), '-C', dir, 'stockfish']);
  const zip = fs.readFileSync(path.join(dir, 'a.zip'));
  const server = http.createServer((_, res) => res.end(zip)).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  t.after(() => server.close());

  const engine = path.join(dir, 'engine');
  const target = path.join(engine, 'stockfish.exe');
  const options = { target, url: `http://127.0.0.1:${server.address().port}/`, log: () => {} };
  await assert.rejects(install({ ...options, sha256: 'wrong' }), /checksum/);
  assert.deepEqual(fs.readdirSync(engine), []);

  await install({ ...options, sha256: crypto.createHash('sha256').update(zip).digest('hex') });
  assert.deepEqual(fs.readdirSync(engine).sort(), ['stockfish-COPYING.txt', 'stockfish.exe']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'engine');
});
