const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, proposeReslot } = require('../src/engine');
const service = { id: 'db', name: 'Database', structure: { id: 'nodes', k: 2, of: ['ci:a', 'ci:b', 'ci:c'] } };
const topology = { services: [service] };
const job = { key: 'X', start: 6000000, end: 6600000, cis: ['a'] };
const run = (change, now) => analyze({ topology, changes: [{ ...job, ...change }], now });

test('one change uses the spare on 2 of 3, with inherited, explicit and zero rollback', () => {
  for (const bufferMin of [undefined, 10, 0]) {
    const r = run({ bufferMin });
    const x = r.perChange.X;
    assert.equal(x.status, 'green');
    assert.deepEqual(x.lastPaths, [{ services: ['Database'], moreServices: 0,
      items: ['b', 'c'], moreItems: 0, from: job.start, to: job.end + (bufferMin ?? 30) * 60000 }]);
    assert.equal(r.totals.exposures + r.totals.alone + r.totals.collisions, 0);
  }
  assert.deepEqual(proposeReslot({ topology, changes: [job], windows: [{ start: 1, end: 9e7 }] }).moves, []);
});

test('map health, unknown items and planned outages do not invent last paths', () => {
  assert.deepEqual(run({ cis: ['missing'] }).perChange.X.lastPaths, []);
  assert.deepEqual(run({ cis: ['a', 'b'] }).perChange.X.lastPaths, []);
  const partial = run({ cis: ['missing', 'a'] }).perChange.X;
  assert.equal(partial.status, 'unchecked');
  assert.equal(partial.lastPaths.length, 1);
  const root = { all: [service.structure, { id: 'feed', k: 1, of: ['ci:f'] }] };
  const res = analyze({ topology: { services: [{ ...service, structure: root }] }, changes: [job] });
  assert.deepEqual(res.perChange.X.lastPaths.map((p) => p.items), [['b', 'c']]);
});
