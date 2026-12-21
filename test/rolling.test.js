'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, proposeReslot } = require('../src/engine');
const { whatIf } = require('../src/engine/extras');
const { mulberry32 } = require('../src/engine/generator');
const { bruteForce, compileReference } = require('../bench/bruteforce');
const { checkAlternatives } = require('../bench/run_bench');
const M = 60000;
const pool = { id: 'pool', k: 2, of: ['ci:a', 'ci:b', 'ci:c'] };
const topology = { services: [{ id: 's', name: 'S', structure: pool }] };
const job = { key: 'X', cis: ['a', 'b', 'c'], start: 120 * M, end: 180 * M, rolling: true };

test('a rolling patch reports one worst phase carrying 2 of 3, without a planned outage', () => {
  const r = analyze({ topology, changes: [job] });
  assert.equal(r.alone.length, 0);
  assert.equal(r.perChange.X.status, 'green');
  assert.deepEqual(r.perChange.X.lastPaths.map((p) => [p.whileDown, p.items]),
    [['a', ['b', 'c']]]);
  const other = { ...job, key: 'Y', start: 190 * M, end: 220 * M };
  const changes = [job, other];
  const both = analyze({ topology, changes });
  assert.equal(both.collisions[0].services[0].minutes, 20);
  assert.deepEqual(both.collisions[0].alternatives, [['X', 'Y']]);
  assert.equal(both.collisions[0].services[0].cutSets[0].length, 2);
  assert.equal(whatIf({ topology, candidate: other, changes: [job] }).collisions.length, 1);
  const plan = proposeReslot({ topology, changes, windows: [{ start: 60 * M, end: 400 * M }] });
  assert.equal(plan.moves.length, 1);
  assert.equal(plan.after.collisions, 0);
});

test('a rolling patch that can cut the entire service is a planned outage', () => {
  const structure = { all: [pool, 'ci:z'] };
  const r = analyze({ topology: { services: [{ id: 's', structure }] }, changes: [{ ...job, cis: ['z', 'a'] }] });
  assert.equal(r.perChange.X.status, 'planned');
  assert.deepEqual(r.alone[0].services[0].cutSets, [['z']]);
  assert.deepEqual(r.perChange.X.lastPaths, []);
});

test('rolling jobs sharing an item cannot double-count it, and identical jobs can jointly expose a spare', () => {
  const changes = Array.from({ length: 9 }, (_, i) => ({ ...job, key: 'P' + i, cis: ['a', 'b'] }));
  const t = { services: [{ id: 's', structure: { ...pool, k: 1 } }] };
  const r = analyze({ topology: t, changes });
  assert.equal(r.exposures.length, 1);
  assert.deepEqual(r.exposures[0].services[0].singlePoints, ['c']);
  assert.equal(r.exposures[0].alternativesComplete, false);
  assert.ok(r.exposures[0].alternatives.every((cause) => cause.length === 2));
  assert.equal(analyze({ topology, changes: changes.map((j) => ({ ...j, cis: ['a'] })) }).collisions.length, 0);
});

test('300 seeded rolling schedules agree with independent enumeration, including shared leaves and per-job buffers', () => {
  const rand = mulberry32(117);
  const ids = ['a', 'b', 'c', 'd', 'e'];
  for (let seed = 1; seed <= 300; seed++) {
    const t = { services: [...topology.services,
      { id: 't', structure: { k: 1, of: [pool, { all: ['ci:a', 'ci:d'] }] } },
      { id: 'u', structure: { all: [{ ...pool, k: 1 }, 'ci:e'] } }] };
    const changes = Array.from({ length: 2 + Math.floor(rand() * 5) }, (_, i) => {
      const start = Math.floor(rand() * 4) * 30 * M;
      return { key: 'J' + i, start, end: start + 60 * M, bufferMin: rand() < 0.5 ? 15 : 0,
        rolling: i === 0 || rand() < 0.6, cis: ids.filter(() => rand() < 0.4) };
    });
    const services = compileReference(t);
    const reference = bruteForce({ services, changes });
    const result = analyze({ topology: t, changes, includeSlices: true });
    assert.equal(result.rollingFallback, false, 'exact comparison on seed ' + seed);
    const invalid = [];
    checkAlternatives({ seed, result, services, changes, bufferMin: 30, reference, invalid });
    assert.deepEqual(invalid, [], 'causes on seed ' + seed);
    // F42: use both outputs' boundaries, including gaps and time outside
    // the reference. A second, incompatible primary state must fail too.
    const fields = { collisions: 'outage-joint', alone: 'outage-alone',
      exposures: 'no-redundancy-joint', runUps: 'no-redundancy-joint' };
    for (const { id } of services) {
      const expected = reference.filter((r) => r.serviceId === id);
      const observed = [];
      const details = [];
      for (const [field, state] of Object.entries(fields)) {
        for (const ev of result[field]) for (const service of ev.services.filter((s) => s.id === id)) {
          for (const [start, end] of service.intervals) observed.push({ start, end, state });
          for (const slice of service.slices) details.push({ ...slice, state });
        }
      }
      const edges = [...new Set([...expected, ...observed, ...details].flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b);
      for (let i = 1; i < edges.length; i++) {
        const active = (s) => s.start <= edges[i - 1] && s.end >= edges[i];
        const ref = expected.find(active);
        const states = (list) => [...new Set(list.filter(active).map((s) => s.state))].sort().join('+') || 'fine';
        const why = JSON.stringify({ seed, id, from: edges[i - 1], to: edges[i], changes });
        assert.equal(states(observed), ref?.state || 'fine', why);
        assert.equal(states(details), ref?.state || 'fine', why);
        const fatal = [...new Set(details.filter(active).flatMap((s) => s.singlePoints))].sort();
        assert.deepEqual(fatal, [...(ref?.singlePoints || [])].sort(), why);
      }
    }
  }
});
