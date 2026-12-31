// Builds release/catfish-chess-<version>.zip from the committed files plus chess.js, so users need no npm.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from '../src/config.js';

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ref = process.argv[2] || `v${version}`; // a tag, commit or tree
const out = path.join(ROOT, 'release');
const name = `catfish-chess-${version}`;
const dir = path.join(out, name);
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const source = path.join(out, 'source.tar');
execFileSync('git', ['archive', '--format=tar', '-o', source, ref], { cwd: ROOT });
execFileSync(tar, ['-xf', source, '-C', dir]);
fs.rmSync(source);
for (const part of ['package.json', 'LICENSE', 'README.md', 'dist']) {
  fs.cpSync(path.join(ROOT, 'node_modules', 'chess.js', part), path.join(dir, 'node_modules', 'chess.js', part), { recursive: true });
}
const zip = path.join(out, `${name}.zip`);
fs.rmSync(zip, { force: true });
execFileSync(tar, ['-a', '-cf', zip, '-C', out, name]);
fs.rmSync(dir, { recursive: true, force: true });
console.log(`${zip} (${(fs.statSync(zip).size / 1e6).toFixed(1)} MB)`);
