// Runs the backend checks (permissions, visibility, plans, demo, import, CAB pack) against a fake Jira and KVS.
// Use the same offline module hook as the reproduction tests. No child process is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
test('backend checks against a fake Jira', async () => {
  await import('./backend/register.mjs');
  const { pass, fail } = await import('./backend/checks.mjs');
  assert.equal(fail, 0);
  assert.ok(pass >= 69);
});
