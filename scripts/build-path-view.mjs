// Bundles the path view for Forge. Its page and styles live in static/path-view; only app.js is generated.
// Usage: npm run build:path-view. The bundle names its sources, and a test fails when it is out of date.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const SOURCES = ['path-view/main.js', 'path-view/model.js'];
export const stamp = () => {
  const hash = createHash('sha256');
  for (const f of SOURCES) hash.update(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n'));
  return hash.digest('hex').slice(0, 16);
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = 'static/path-view/app.js';
  const args = ['path-view/main.js', '--bundle', '--minify', '--format=iife', '--target=es2022', '--legal-comments=none', `--outfile=${out}`];
  const [command, ...before] = process.env.ESBUILD ? [process.env.ESBUILD] : ['npx', '--yes', 'esbuild@0.28.2'];
  execFileSync(command, [...before, ...args], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  const file = new URL(`../${out}`, import.meta.url);
  writeFileSync(file, `/* path-view sources ${stamp()} */\n${readFileSync(file, 'utf8')}`);
}
