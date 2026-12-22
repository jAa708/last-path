import assert from 'node:assert/strict';
import test from 'node:test';
import benchmark from '../../bench/simple-rules/run.js';
import rules from '../../bench/simple-rules/rules.js';

function warningCounts({ warnings, belonging, missed }) {
  return { warnings, belonging, missed };
}

test('simple-rules benchmark reproduces the first four A/B companies', () => {
  const first = benchmark.runBenchmark(4);
  assert.deepEqual(benchmark.runBenchmark(4), first);

  const { companies } = first;
  assert.equal(companies.count, 4);
  // These R1 results are the first four rows of bench/results.json, summed.
  assert.deepEqual(warningCounts(companies.plannedR1), { warnings: 81, belonging: 16, missed: 4 });
  assert.deepEqual(warningCounts(companies.rules.R1), { warnings: 109, belonging: 26, missed: 0 });
  const { outages, two, threePlus } = companies.truth;
  assert.deepEqual({ outages, two, threePlus }, { outages: 16, two: 14, threePlus: 2 });
  const { R0, R2, R3, R4, lastPath } = companies.rules;
  assert.deepEqual(warningCounts(R0), { warnings: 289, belonging: 26, missed: 0 });
  assert.deepEqual(warningCounts(R2), { warnings: 0, belonging: 0, missed: 16 });
  assert.deepEqual(warningCounts(R3), { warnings: 33, belonging: 26, missed: 0 });
  assert.deepEqual(warningCounts(R4), { warnings: 17, belonging: 17, missed: 2 });
  assert.deepEqual(warningCounts(lastPath), { warnings: 16, belonging: 16, missed: 0 });
  assert.equal(R4.byShortestCause.threePlus.missed, 2);

  for (const rule of Object.values(companies.rules)) {
    const { two, threePlus } = rule.byShortestCause;
    assert.equal(two.missed + threePlus.missed, rule.missed);
    assert.ok(two.belonging + threePlus.belonging >= rule.belonging);
  }

  assert.equal(first.demo.truth.outages, 3);
  assert.equal(first.patterns.rows.length, 4);
  assert.deepEqual(first.patterns.rows.map(({ truth }) => truth.outages), [1, 1, 1, 1]);
});

test('group rules use nested and series membership with half-open rollback intervals', () => {
  const minute = 60_000;
  const job = (key, start, end, options) => ({
    key, cis: [key.toLowerCase()], start: start * minute, end: end * minute, ...options,
  });
  const topology = {
    groups: [
      { id: 'outer', k: 1, of: ['grp:inner', 'ci:d'] },
      { id: 'inner', k: 1, of: [{ all: ['ci:a', 'ci:b'] }, 'ci:c'] },
    ],
    services: [{ id: 'service', structure: { all: ['grp:outer', 'ci:e'] } }],
  };
  const changes = [
    job('A', 0, 10), job('B', 10, 20, { bufferMin: 25 }),
    job('C', 40, 50), job('D', 14, 22, { bufferMin: 0 }), job('E', 45, 50),
  ];
  const pairs = rules.pairWarnings({ topology, changes, bufferMin: 30 });
  const pairKeys = (rule) => pairs[rule].map((pair) => pair.join('')).sort();
  assert.deepEqual(pairKeys('R0'), ['AB', 'AD', 'BC', 'BD', 'CE']);
  assert.deepEqual(pairKeys('R1'), pairKeys('R0'));
  assert.deepEqual(pairKeys('R2'), []);
  assert.deepEqual(pairKeys('R3'), ['AB', 'AD', 'BC', 'BD']);
  // B and C disable both branches in the inner group. A and B disable the same branch only.
  assert.deepEqual(pairKeys('R4'), ['BC']);
});
