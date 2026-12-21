'use strict';

// Run from repo with `node bench/repro_exposure.js`. No generated data needed.
// Two long jobs bracket a short third job. Each removes one different server.
const assert = require('node:assert/strict');
const { analyze } = require('../src/engine');
const { bruteForce } = require('./bruteforce');

const MINUTE = 60000;
const cis = ['a', 'b', 'c', 'd'].map((id, i) => ({
  id, name: id, type: 'Server', dc: i % 2 ? 'DC2' : 'DC1',
}));
const topology = {
  cis,
  groups: [{ id: 'pool', name: 'Pool', k: 2, of: cis.map(({ id }) => 'ci:' + id) }],
  services: [{ id: 'shop', name: 'Shop', users: 500, costPerHour: 6000, structure: { all: ['grp:pool'] } }],
};
const changes = [['A', 0, 90], ['B', 0, 90], ['C', 30, 60]].map(([key, start, end]) => ({
  key, cis: [key.toLowerCase()], start: start * MINUTE, end: end * MINUTE,
}));
const input = { topology, changes, bufferMin: 30 };
const result = analyze(input);
const reference = bruteForce(input);
assert.deepEqual(reference.map(({ start, end, state }) => [start / MINUTE, end / MINUTE, state]), [
  [0, 30, 'no-redundancy-joint'], [30, 90, 'outage-joint'], [90, 120, 'no-redundancy-joint'],
]);

const ranges = (events) => events.flatMap((e) =>
  e.services.flatMap((s) => s.intervals.map(([a, b]) => [a / MINUTE, b / MINUTE])));
console.log('Minutes from the first start, including rollback. The right endpoint is excluded.');
console.log('Reference:', reference.map((r) => [r.start / MINUTE, r.end / MINUTE, r.state]));
console.log('Engine joint outages:', ranges(result.collisions));
console.log('Engine joint exposures:', ranges(result.exposures));
console.log('Engine run-ups (no redundancy just before or after that outage):', ranges(result.runUps || []));

// Dropping C leaves the exact same two exposed servers throughout the interval.
// This control distinguishes blanket suppression from an inability to detect A+B.
const control = analyze({ ...input, changes: changes.slice(0, 2) });
console.log('Engine joint exposures without C:', ranges(control.exposures));
