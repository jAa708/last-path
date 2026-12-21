const test = require('node:test');
const assert = require('node:assert/strict');
const { companies, multiItemInput } = require('../bench/run_bench');
const { EXACT_LIMIT } = require('../src/engine');

test('post-registration inputs are repeatable, include 1–3 distinct items and keep the main denominator', () => {
  assert.equal(EXACT_LIMIT, 7);
  const input = multiItemInput(8);
  assert.deepEqual(input, multiItemInput(8));
  for (const j of input.changes) assert.equal(new Set(j.cis).size, j.cis.length);
  const main = companies(10);
  const extra = companies(10, true);
  assert.equal(main.exactness.rolling, 0);
  assert.equal(main.exactness.itemCounts[0], main.exactness.changes);
  assert.ok(extra.exactness.rolling > 0);
  assert.ok(extra.exactness.itemCounts.every((n) => n > 0));
  for (const { rows, exactness: a } of [main, extra]) {
    assert.equal(a.pass, true);
    assert.equal(a.exactLimit, EXACT_LIMIT);
    assert.equal(a.spanServiceChecks, rows.reduce((n, row) => n + row.spans * row.services, 0));
    assert.equal(a.total, main.exactness.total);
    assert.equal(a.spanServiceChecks, main.exactness.spanServiceChecks);
  }
});
