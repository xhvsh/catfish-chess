// Installs Stockfish into engine/ from the official release. Nothing is kept unless its checksum matches.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PATHS } from '../src/config.js';

const BASE = 'https://github.com/official-stockfish/Stockfish/releases/download/sf_19/';
const BUILDS = {
  x64: ['stockfish-windows-x86-64-universal.zip', '3c8bf1f9ea66a09350a40df4f632288285ac206d99f33ab5842c408fc30b48a7'],
  arm64: ['stockfish-windows-arm64-universal.zip', '8372ad3f0d7276deb2c70f801f541ec7db463219fc6d9c7592864e542aa4f401'],
};

export async function install({ target, url, sha256, log = console.log }) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const work = fs.mkdtempSync(path.join(dir, 'download-'));
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`the download answered ${res.status}`);
    const zip = path.join(work, 'stockfish.zip');
    const file = fs.createWriteStream(zip);
    const hash = crypto.createHash('sha256');
    const total = Number(res.headers.get('content-length')) || 0;
    let done = 0;
    let shown = 0;
    for await (const chunk of res.body) {
      hash.update(chunk);
      if (!file.write(chunk)) await new Promise((r) => { file.once('drain', r); });
      done += chunk.length;
      const part = total ? Math.floor((done / total) * 4) * 25 : 0;
      if (part > shown) { shown = part; log(`  ${part}%`); }
    }
    await new Promise((resolve, reject) => { file.on('error', reject); file.end(resolve); });
    if (hash.digest('hex') !== sha256) throw new Error('the download does not match the official checksum');

    // Windows has its own tar, which also reads zip files. One from Git would not.
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const run = spawnSync(tar, ['-xf', zip, '-C', work], { encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`could not unpack it: ${run.error?.message || run.stderr}`);
    const files = fs.readdirSync(work, { recursive: true }).map((f) => path.join(work, f));
    const exe = files.find((f) => /^stockfish.*\.exe$/i.test(path.basename(f)));
    if (!exe) throw new Error('there is no Stockfish in the download');
    for (const [name, to] of [['copying.txt', 'stockfish-COPYING.txt'], ['authors', 'stockfish-AUTHORS.txt']]) {
      const from = files.find((f) => path.basename(f).toLowerCase() === name);
      if (from) fs.copyFileSync(from, path.join(dir, to));
    }
    fs.renameSync(exe, target);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  if (fs.existsSync(PATHS.engine)) return console.log('Stockfish is already installed.');
  const build = BUILDS[process.arch];
  if (process.platform !== 'win32' || !build) {
    throw new Error('this installer is for Windows. Install Stockfish yourself and set STOCKFISH_PATH to it');
  }
  console.log('Downloading Stockfish 19 from its official release (about 80 MB)...');
  await install({ target: PATHS.engine, url: BASE + build[0], sha256: build[1] });
  console.log('Stockfish is installed.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`Stockfish was not installed: ${e.message}`); process.exitCode = 1; });
}
