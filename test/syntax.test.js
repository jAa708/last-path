// Load every module with the same offline Forge bindings as the backend checks. This also verifies named imports.
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const files = ['src/index.js', ...['src/backend', 'src/engine'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir))
  .filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`))];

for (const f of files) {
  test(`parses: ${f}`, async () => {
    await import('./backend/register.mjs');
    await import(pathToFileURL(path.join(ROOT, f)).href);
  });
}
