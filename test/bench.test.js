'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze } = require('../src/engine');
const { compileReference, bruteForce } = require('../bench/bruteforce');
const { sanity, checkAlternatives, calendarPairs, calendar, calendarSummary, rates } = require('../bench/run_bench');

const MINUTE = 60000;
const job = (key, start, end, ...cis) => ({ key, start: start * MINUTE, end: end * MINUTE, cis });
const group = (k, ...ids) => ({ k, of: ids.map((id) => 'ci:' + id) });

test('E checks the registered criterion on the demo as registered and describes the shipped demo apart', () => {
  const current = sanity();
  const summary = (run) => [run.warnings, run.outages, run.jointCost, run.pass];
  // The verdict comes from the registered demo (SSO reboots at 02:00 and 02:20); the shipped demo is descriptive.
  assert.deepEqual(summary(current), [38, 3, 249600, true]);
  assert.deepEqual(summary(current.originalBookings), [28, 3, 91500, true]);
  const sso = (run) => run.rows.filter((r) => r.keys.includes('D03')).map((r) => r.minutes);
  assert.deepEqual(sso(current), [360, 360]);
  assert.deepEqual(sso(current.originalBookings), [50, 50]);
});

test('C1: both calendars use the same services, half-open intervals and pair attribution', () => {
  const topology = { services: [
    { id: 'shop', structure: group(1, 'a', 'b') },
    { id: 'mail', structure: group(1, 'a', 'b') },
    { id: 'other', structure: 'ci:c' },
  ] };
  const services = compileReference(topology);
  const changes = [job('A', 0, 60, 'a'), job('B', 60, 120, 'b'), job('C', 0, 120, 'c'), job('D', 150, 180, 'a')];
  const result = analyze({ topology, changes, bufferMin: 30 });
  const plain = calendarPairs(changes, services, 0);
  const buffered = calendarPairs(changes, services, 30);
  assert.deepEqual(plain, []);
  assert.deepEqual(buffered, [['A', 'B']]);
  assert.equal(calendar(result.collisions, plain).missed, 1);
  assert.deepEqual(calendar(result.collisions, buffered), { warnings: 1, outages: 1, belonging: 1, missed: 0, threePlus: 0 });
});

test('C1: a triple counts once, shares are pooled and zero denominators are excluded', () => {
  const events = [{ changes: ['A', 'B', 'C'], alternatives: [['A', 'B', 'C']] }];
  const rows = [calendar(events, [['A', 'B'], ['A', 'C'], ['D', 'E']]), calendar([], [])];
  const { pooled, metrics } = calendarSummary(rows.map((row) => ({ ...row, ...rates(row) })));
  assert.equal(pooled.warningShare, 2 / 3);
  assert.equal(pooled.threePlusShare, 1);
  assert.equal(metrics.warnings.n, 2);
  assert.equal(metrics.warnings.p50, 1.5);
  assert.equal(metrics.warningsPerOutage.n, 1);
  assert.equal(metrics.warningsPerOutage.p50, 3);
});

// Keep the reference fixed while deliberately corrupting explanations
// and the intervals in which the engine claims a cause applies.
function example(structures, changes, bufferMin = 0) {
  const topology = { services: structures.map((structure, i) => ({ id: 's' + i, structure })) };
  const services = compileReference(topology);
  const reference = bruteForce({ services, changes, bufferMin });
  const result = analyze({ topology, changes, bufferMin, includeSlices: true });
  function check() {
    const invalid = [];
    const counts = checkAlternatives({ seed: 1, result, services, changes, bufferMin, reference, invalid });
    return { ...counts, invalid };
  }
  return { result, check };
}

test('benchmark checks each service separately and requires the event union', () => {
  const { result, check } = example([
    group(2, 'a', 'b', 'c'),
    { k: 1, of: ['ci:a', { all: ['ci:b', 'ci:c'] }] },
  ], [job('A', 0, 60, 'a'), job('B', 0, 60, 'b'), job('C', 0, 60, 'c')]);
  const [event] = result.collisions;
  assert.deepEqual(check(), {
    checks: 5, singles: 10, checksByType: { collisions: 5, alone: 0, exposures: 0, runUps: 0, coveredCollisions: 0 }, invalid: [],
  });
  const second = event.services.find((s) => s.id === 's1');
  second.alternatives = event.alternatives;
  assert.deepEqual(check().invalid.map((row) => [row.service, row.keys]), [['s1', ['B', 'C']]]);
  second.alternatives = [];
  assert.match(check().invalid[0].reason, /no service alternatives/);
  event.alternatives = [];
  assert.ok(check().invalid.some((row) => row.reason.includes('union')));
});

test('benchmark rejects a sufficient pair active only in a gap and a nonminimal triple', () => {
  const { result, check } = example([{ all: [group(2, 'a', 'b', 'c'), 'ci:d'] }], [
    job('A', 0, 90, 'a'), job('B', 0, 60, 'b'), job('C', 30, 90, 'c'), job('D', 30, 60, 'd'),
  ]);
  assert.deepEqual(check().invalid, []);
  assert.equal(check().checksByType.alone, 1);
  // Combine the two separate events under one envelope, preserving the gap
  // in the service intervals. B+C coincide only during D's planned outage.
  const alternatives = [['A', 'B'], ['A', 'C'], ['B', 'C']];
  const intervals = result.collisions.flatMap((event) => event.services[0].intervals);
  result.collisions = [{
    id: 'collision:A+B+C', changes: ['A', 'B', 'C'], start: 0, end: 90 * MINUTE, alternatives,
    services: [{ id: 's0', intervals, alternatives }],
  }];
  assert.match(check().invalid[0].reason, /no common service interval/);

  const triple = example([group(2, 'a', 'b', 'c')], [
    job('A', 0, 60, 'a'), job('B', 0, 60, 'b'), job('C', 0, 60, 'c'),
  ]);
  const [collision] = triple.result.collisions;
  collision.alternatives = [...collision.alternatives, ['A', 'B', 'C']];
  collision.services[0].alternatives = collision.alternatives;
  assert.match(triple.check().invalid[0].reason, /redundant member/);
});

test('benchmark allows rollback overlap and rejects alternatives touching only at an endpoint', () => {
  const { result, check } = example([group(2, 'a', 'b', 'c')], [
    job('A', 0, 90, 'a'), job('B', 0, 30, 'b'), job('C', 60, 90, 'c'),
  ], 30);
  const [event] = result.collisions;
  assert.deepEqual(check().invalid, []);
  const [service] = event.services;
  // The reference shows A+B in the first half. If only the later service
  // interval is reported, that cause cannot use the event's wider bounds.
  const original = service.intervals;
  service.intervals = [[60 * MINUTE, 90 * MINUTE]];
  assert.deepEqual(check().invalid.map((row) => row.keys), [['A', 'B']]);
  service.intervals = original;
  event.alternatives = [...event.alternatives, ['B', 'C']];
  event.services[0].alternatives = event.alternatives;
  assert.match(check().invalid[0].reason, /no common service interval/);

  const buffered = example([group(1, 'a', 'b')], [job('A', 0, 30, 'a'), job('B', 30, 60, 'b')], 30);
  assert.equal(buffered.check().checks, 1);
  assert.deepEqual(buffered.check().invalid, []);
});

test('benchmark requires the same joint single point in a real exposure slice', () => {
  // A+B expose z throughout. At first F alone exposes d. Later A+B+D
  // expose d jointly. A+B+C could expose d, but only while F masks it.
  const { result, check } = example([{ all: [group(1, 'x', 'y', 'z'), group(1, 'a', 'b', 'c', 'd')] }], [
    job('A', 0, 60, 'x', 'a'), job('B', 0, 60, 'y', 'b'), job('C', 0, 30, 'y', 'c'),
    job('F', 0, 30, 'a', 'b', 'c'), job('D', 30, 60, 'c'),
  ]);
  const [event] = result.exposures;
  assert.deepEqual(check().invalid, []);
  assert.equal(check().checksByType.exposures, 3);
  event.alternatives = [...event.alternatives, ['A', 'B', 'C']];
  event.services[0].alternatives = event.alternatives;
  assert.match(check().invalid[0].reason, /no matching joint single point/);
});

test('benchmark includes both sides of a run-up and checks its exposed CI', () => {
  const { result, check } = example([group(2, 'a', 'b', 'c', 'd')], [
    job('A', 0, 90, 'a'), job('B', 0, 90, 'b'), job('C', 30, 60, 'c'),
  ]);
  const [runUp] = result.runUps;
  assert.equal(runUp.services[0].intervals.length, 2);
  assert.equal(check().checksByType.runUps, 1);
  assert.deepEqual(check().invalid, []);
  runUp.services[0].singlePoints = ['a'];
  assert.match(check().invalid[0].reason, /no matching joint single point/);
});
