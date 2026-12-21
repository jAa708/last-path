'use strict';

// Small, invented schedules only. Run with "node bench/real-calendars/test.js" or call from run.js.
const assert = require('node:assert/strict');
const { calendar, csv } = require('./data');
const { engine } = require('./paths');
const { analyze } = require(engine('index.js'));
const { build, measure, sample, settings, headline, REPS, simulate } = require('./model');
const { compare } = require('./oracle');
const { distribution, rates } = require('./summary');

function calendars() {
  assert.deepEqual(csv('\uFEFFid,title\r\n1,"A, ""B""\nC"\r\n'), [{ id: '1', title: 'A, "B"\nC' }]);
  assert.throws(() => csv('id,title\n1,"missing end'));
  const { pairs, stats } = calendar([
    { key: 'a', start: 0, end: 100, ids: ['x', 'y'] },
    { key: 'b', start: 99, end: 200, ids: ['x', 'y'] },
    { key: 'c', start: 100, end: 150, ids: ['z'] },
    { key: 'd', start: 150, end: 201, ids: [] },
    { key: 'e', start: 500, end: 86400000, ids: [] },
  ]);
  assert.deepEqual(pairs, [{ a: 'a', b: 'b', same: true }, { a: 'b', b: 'c', same: false }]);
  assert.deepEqual(stats, { start: 0, end: 86400000, days: 1, windows: 5, unlisted: 2,
    overlapWindows: 4, pairs: 3, same: 1, unknown: 1, comparable: 2 });
}

function check(topology, changes) {
  const input = { topology, changes, includeSlices: true, bufferMin: 0, now: null, planning: true };
  const result = analyze(input);
  const test = compare(input, result);
  assert.deepEqual(test.examples, []);
  assert.equal(test.mismatches, 0);
  const { pairs } = calendar(changes);
  const counts = measure(pairs, result);
  assert.deepEqual(counts, measure(pairs, analyze({ ...input, planning: false })));
  function reject(edit) {
    const broken = structuredClone(result);
    edit(broken);
    assert.ok(compare(input, broken).mismatches > 0);
  }
  return { test, counts, reject };
}

function verdicts() {
  const service = (id, group) => ({ id, structure: { all: ['grp:' + group] } });
  const pool = (id, members) => ({ id, k: 1, of: members.map(ci => 'ci:' + ci) });
  const topology = { groups: [pool('g', ['a', 'b', 'c'])], services: [service('x', 'g')] };
  const changes = [
    { key: 'A', start: 0, end: 500, cis: ['a'], ids: ['x'] },
    { key: 'B', start: 100, end: 400, cis: ['b'], ids: ['x'] },
    { key: 'C', start: 200, end: 201, cis: ['c'], ids: ['x'] },
    { key: 'D', start: 800, end: 900, cis: ['c'], ids: ['x'] },
  ];
  const amber = check(topology, changes.slice(0, 2));
  assert.equal(amber.counts.amber, 1);
  amber.reject(r => {
    const s = r.exposures[0].services[0];
    s.singlePoints = s.slices[0].singlePoints = ['a'];
  });

  // A one-millisecond outage splits the amber period. The run-up is folded
  // into the red card and all three pairs are retained.
  const red = check(topology, changes);
  assert.deepEqual(red.test.states, { fine: 3, 'outage-joint': 1, 'outage-alone': 0, 'no-redundancy-joint': 2 });
  assert.deepEqual(red.counts, { red: 1, amber: 0, planned: 0, runUps: 1, covered: 0,
    partial: 0, linked: 3, disjointLinked: 0, plannedOnly: 0, noise: 0 });
  red.reject(r => { r.runUps = []; });
  red.reject(r => { r.collisions[0].services[0].intervals.push([500, 800]); });

  // X and Y use a shared pair. P is individually fatal and covers their
  // joint cause. Two jobs replacing the same Z member count as one loss.
  const shared = {
    groups: [pool('g', ['a', 'b']), pool('h', ['c', 'd'])],
    services: [service('x', 'g'), service('y', 'g'), service('z', 'h')],
  };
  const jobs = [
    ['P', ['a', 'b'], ['x', 'y']], ['X', ['a'], ['x']], ['Y', ['b'], ['y']],
    ['Z1', ['c'], ['z']], ['Z2', ['c'], ['z']],
  ].map(([key, cis, ids]) => ({ key, cis, ids, start: 0, end: 1 }));
  const planned = check(shared, jobs);
  assert.equal(planned.test.covered, 2);
  assert.deepEqual(planned.counts, { red: 0, amber: 0, planned: 1, runUps: 0, covered: 1,
    partial: 0, linked: 1, disjointLinked: 1, plannedOnly: 4, noise: 5 });
  planned.reject(r => { r.coveredCollisions = []; });
}

function maps() {
  const ids = Array.from({ length: 17 }, (_, i) => 's' + (100 + i));
  const jobs = [...ids.map(id => [id]), ids].map((list, i) =>
    ({ key: 'w' + i, start: i, end: i + 2, ids: list }));
  const page = { h: 4, ids, jobs, pairs: calendar(jobs).pairs };
  assert.equal(REPS, 200);
  assert.equal(settings.length, 27);
  const reference = build(page, 7, headline);
  assert.deepEqual(reference, build(page, 7, headline));
  assert.notDeepEqual(reference, build(page, 8, headline));
  for (const s of settings) {
    const draws = sample(page.h, s.j);
    assert.deepEqual(draws, sample(page.h, s.j));
    assert.equal(new Set(draws).size, 2);
    assert.ok(draws.every(r => Number.isInteger(r) && r >= 0 && r < REPS));
    const { input, slots, sharedSlots } = build(page, 7, s);
    const { groups, cis, services } = input.topology;
    assert.equal(slots, reference.slots);
    assert.equal(services.length, ids.length);
    const used = new Map(groups.map(g => ['grp:' + g.id, []]));
    const members = groups.flatMap(g => g.of.map(ci => ci.slice(3)));
    assert.deepEqual(members, cis.map(ci => ci.id));
    assert.equal(new Set(members).size, members.length);
    for (const g of groups) {
      assert.ok(s.sizes.includes(g.of.length) && g.k >= 1 && g.k < g.of.length);
      if (s.rule === 'tight') assert.equal(g.k, g.of.length - 1);
      if (s.rule === 'loose') assert.equal(g.k, 1);
    }
    services.forEach(({ structure: { all } }, i) => {
      assert.ok(all.length >= 1 && all.length <= 3);
      all.forEach((ref, pos) => used.get(ref).push(pos));
      const change = input.changes[i];
      assert.equal(change.cis.length, 1);
      assert.ok(groups.some(g => all.includes('grp:' + g.id) && g.of.includes('ci:' + change.cis[0])));
    });
    let shared = 0;
    for (const owners of used.values()) {
      assert.ok(owners.length <= 8 && new Set(owners).size === 1);
      if (owners.length > 1) shared += owners.length;
    }
    assert.equal(sharedSlots, shared);
    if (!s.p) assert.equal(shared, 0);
    const bulk = input.changes.at(-1).cis;
    assert.equal(new Set(bulk).size, bulk.length);
    assert.ok(bulk.every(ci => members.includes(ci)));
    if (!s.p) assert.equal(bulk.length, ids.length);
    if (s.p === 0.75) assert.ok(shared > 0 && bulk.length < ids.length);
  }
  const empty = simulate({ h: 1, ids: [], jobs: [], pairs: [] }, 0, headline, compare);
  assert.ok(Object.values(empty.counts).every(n => n === 0));
  assert.equal(empty.check.mismatches, 0);
}

function workload() {
  const stats = { days: 60, pairs: 4, same: 1, overlapWindows: 5, comparable: 3, unknown: 1 };
  const counts = { red: 1, amber: 0, planned: 3, noise: 1, linked: 1,
    disjointLinked: 1, plannedOnly: 1, sharedSlots: 2, slots: 3 };
  const row = rates({ stats }, counts);
  assert.equal(row.noiseAll, 1 / 4);
  assert.equal(row.noiseComparable, 1 / 3);
  assert.deepEqual([row.warnings, row.overlappingWindows, row.reviewed], [2, 2.5, 2.5]);
  assert.deepEqual([row.saved3, row.saved5, row.saved10, row.gross5], [-1.5, -2.5, -5, 2.5]);
  assert.deepEqual(distribution([10, null, 0]), { n: 2, mean: 5, p10: 1, p50: 5, p90: 9 });
  assert.equal(distribution([null]).p50, null);
}

module.exports = function selfTest() {
  calendars();
  verdicts();
  maps();
  workload();
};

if (require.main === module) {
  module.exports();
  console.log('Synthetic calendar, engine, oracle and map checks passed.');
}
