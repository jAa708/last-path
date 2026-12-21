'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze } = require('../src/engine');
const { compileReference, bruteForce, minimalJoint } = require('../bench/bruteforce');
const { checkAlternatives, hardInput, rollingAddendum, assertSafeStep, search, runReslotCase } = require('../bench/run_bench');

test('F43 covered minutes and joint alternatives survive changes in the individually fatal phase', () => {
  const topology = { services: [{ id: 's', structure: { all: ['ci:z', { k: 1, of: ['ci:a', 'ci:b'] }] } }] };
  const changes = [['z','a'], ['b','z'], ['other']].map((cis, i) => ({ key: String(i), cis, start: 0, end: 60000, rolling: true }));
  const services = compileReference(topology);
  const reference = bruteForce({ services, changes, bufferMin: 0 });
  assert.equal(reference[0].state, 'outage-alone');
  assert.equal(reference[0].covered, true);
  const result = analyze({ topology, changes, bufferMin: 0, includeSlices: true });
  function check(value) {
    const invalid = [];
    const r = checkAlternatives({ seed: 0, result: value, services, changes, bufferMin: 0, reference, invalid });
    return [r.checksByType.coveredCollisions, invalid];
  }
  assert.deepEqual(check(result), [1, []]);
  assert.equal(check({ ...result, coveredCollisions: [] })[1][0].reason, 'covered interval mismatch');
  const broken = structuredClone(result);
  const covered = broken.coveredCollisions[0].services[0];
  covered.slices[0].end--;
  assert.match(check(broken)[1][0].reason, /slices/);
  delete covered.slices;
  assert.match(check(broken)[1][0].reason, /slices/);
  result.coveredCollisions[0].services[0].slices[0].members.push('2');
  assert.match(check(result)[1][0].reason, /participants/);
  assert.equal(minimalJoint(services[0], changes), false);
  assert.equal(minimalJoint(services[0], changes.slice(0, 2)), true);
});

test('F36 independent replay rejects an unsafe prefix even with a clean final state', () => {
  const bad = { start: 0, end: 100, state: 'outage-joint', serviceId: 's' };
  assert.throws(() => assertSafeStep([], [bad], 1), /intermediate/);
  assert.throws(() => assertSafeStep([{ ...bad, start: 1 }], [bad], 2), /intermediate/);
  assert.doesNotThrow(() => assertSafeStep([{ ...bad, end: 20 }, { ...bad, start: 20 }], [bad], 3));
  const row = runReslotCase(10001, Date.UTC(2027,0,2));
  assert.equal(row.verifiedSteps, row.greedyMoves);
  assert.ok(row.verifiedSteps > 0);
});

test('F35: a swap that works only simultaneously is excluded from the sequential optimum', () => {
  const m = 60000;
  const services = compileReference({ services: ['ab', 'ax', 'by'].map((id) =>
    ({ id, structure: { k: 1, of: [...id].map((ci) => 'ci:' + ci) } })) });
  const changes = [...'abxy'].map((key, i) => ({ key, cis: [key], start: (i % 2) * m, end: (i % 2 + 1) * m }));
  const slots = [[0, m], [0, m], [0], [m]];
  // A+X and B+Y fail originally. Swapping A and B clears both but the
  // first write in either order causes a new outage on service AB.
  const swap = search(changes, slots, services, 0);
  assert.equal(swap.schedules, 4);
  assert.equal(swap.unsafePairs, 1);
  assert.deepEqual(swap.simultaneous, { moves: 2, delay: 2 });
  assert.equal(swap.best, null);
  // Give B another slot. Only B first can vacate A's new start safely.
  slots[1].push(3 * m);
  const reachable = search(changes, slots, services, 0);
  assert.equal(reachable.schedules, 6);
  assert.equal(reachable.unsafePairs, 1);
  assert.deepEqual(reachable.best, { moves: 2, delay: 3, order: [{ key: 'b', start: 3 * m }, { key: 'a', start: m }] });
  assert.deepEqual(reachable.simultaneous, swap.simultaneous);
});

test('F35: clearing the schedule counts as an optimal tie only at the same move count and delay', () => {
  const saturday = Date.UTC(2027, 0, 2, 5);
  const same = runReslotCase(10001, saturday);
  assert.ok(same.greedyClears && same.matchesOptimum);
  assert.equal(same.optimalOrder.length, same.greedyMoves);
  assert.equal(same.optimalDelayMin, same.greedyDelayMin);
  const more = runReslotCase(10013, saturday);
  assert.ok(more.greedyClears && more.greedyMoves > more.optimalMoves);
  assert.equal(more.matchesOptimum, false);
});

test('motor-9 rolling addendum checks nested groups, repeated items and concurrent fleet patches', () => {
  const pool = new Set(Array.from({ length: 20 }, (_, i) => JSON.stringify(hardInput(i + 1, 'pool').changes)));
  assert.equal(pool.size, 20);
  const run = rollingAddendum(true);
  assert.deepEqual(run.invalid, []);
  assert.deepEqual(run.mismatches, []);
  assert.deepEqual(run.sizes.map((s) => s.cases), [2,2,2]);
  assert.ok(run.serviceChecks > 0 && run.rolling > 0);
  assert.equal(run.pass, true);
});
