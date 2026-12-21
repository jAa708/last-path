// Runs the backend checks (permissions, visibility, plans, demo, import, CAB pack) against a fake Jira and KVS.
// They live in test/backend/checks.mjs and need the @forge imports mapped to fakes, so they run in a child process.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('backend checks against a fake Jira', () => {
  const dir = path.join(__dirname, 'backend');
  const r = spawnSync(process.execPath, ['--no-warnings', '--import', './register.mjs', './checks.mjs'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 300000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const failed = out.split('\n').filter((l) => l.startsWith('FAIL'));
  assert.equal(r.status, 0, `backend checks failed:\n${failed.join('\n') || out.slice(-2000)}`);
  assert.match(out, /\d+ passed, 0 failed/);
});
