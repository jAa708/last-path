// Every backend and engine file must at least parse. The backend imports @forge modules that only exist on Forge,
// so the other tests cannot load it; this check catches a broken string or bracket before `forge deploy` does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const files = ['src/index.js', ...['src/backend', 'src/engine'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir))
  .filter((f) => f.endsWith('.js')).map((f) => `${dir}/${f}`))];

for (const f of files) {
  test(`parses: ${f}`, () => {
    try {
      execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'pipe', windowsHide: true });
    } catch (e) {
      assert.fail(`${f} does not parse:\n${String(e.stderr || e.message).split('\n').slice(0, 6).join('\n')}`);
    }
  });
}
