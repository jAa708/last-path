'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, proposeReslot } = require('../src/engine');

const M = 60000;
const job = (key, ci, start = 0, end = 60) => ({ key, cis: [ci].flat(), start: start * M, end: end * M });
const svc = (id, structure, costPerHour = 60) => ({ id, name: id, structure, costPerHour });
const group = (k, ...ids) => ({ k, of: ids.map((id) => 'ci:' + id) });
const analyzeJobs = (services, changes, now = null) => analyze({ topology: { services }, changes, bufferMin: 0, now });
const causes = (row) => row.alternatives.map((keys) => keys.join('+')).sort();

test('perChange drops past red, planned and amber events, including their partners, at the end boundary', () => {
  const services = [
    svc('red', group(1, 'a', 'b')), svc('planned', 'ci:b'),
    svc('pastAmber', group(1, 'a', 'c', 'd')), svc('liveAmber', group(1, 'a', 'e', 'f')),
  ];
  const changes = [job('A', 'a'), job('B', 'b', 0, 20), job('C', 'c', 0, 15), job('E', 'e', 30, 50)];
  const result = analyzeJobs(services, changes, 20 * M);
  assert.equal(result.collisions[0].past, true);
  assert.equal(result.alone[0].past, true);
  assert.equal(result.exposures.length, 2);
  assert.deepEqual(result.perChange.A, {
    key: 'A', status: 'amber', collisions: [], alone: [], exposures: ['exposure:A+E'], partners: ['E'],
  });
  for (const key of ['B', 'C']) {
    assert.deepEqual(result.perChange[key], { key, status: 'green', collisions: [], alone: [], exposures: [], partners: [] });
  }
  assert.equal(analyzeJobs(services, changes, 19 * M).perChange.A.status, 'red');
});

const anyPair = group(2, 'a', 'b', 'c');
const needsA = { k: 1, of: ['ci:a', { all: ['ci:b', 'ci:c'] }] };
const abc = [job('A', 'a'), job('B', 'b'), job('C', 'c')];

test('each service gets its own sufficient causes and the event keeps their union', () => {
  const { collisions: [event] } = analyzeJobs([svc('one', anyPair), svc('two', needsA)], abc);
  assert.equal(event.id, 'collision:A+B+C');
  assert.equal(event.alternativesComplete, true);
  assert.deepEqual(causes(event), ['A+B', 'A+C', 'B+C']);
  assert.deepEqual(causes(event.services.find((s) => s.id === 'one')), ['A+B', 'A+C', 'B+C']);
  assert.deepEqual(causes(event.services.find((s) => s.id === 'two')), ['A+B', 'A+C']);
});

test('adjacent outages merge without inventing a pair which never ran together', () => {
  const { collisions: [event] } = analyzeJobs([svc('shop', anyPair)], [
    job('A', 'a'), job('B', 'b', 0, 30), job('C', 'c', 30, 60),
  ]);
  assert.equal(event.id, 'collision:A+B+C');
  assert.deepEqual(event.services[0].intervals, [[0, 60 * M]]);
  assert.deepEqual(causes(event.services[0]), ['A+B', 'A+C']);
  assert.deepEqual(causes(event), causes(event.services[0]));
});

test('splitting an exposure into run-up and standalone services keeps the right causes on each side', () => {
  const services = [svc('folded', { k: 1, of: ['ci:d', anyPair] }), svc('visible', { k: 1, of: ['ci:e', needsA] })];
  const { exposures: [amber], runUps: [run] } = analyzeJobs(services, [...abc, job('D', 'd', 20, 40)]);
  assert.equal(amber.id, 'exposure:A+B+C');
  assert.equal(run.id, 'runup:A+B+C');
  assert.deepEqual(run.services[0].intervals, [[0, 20 * M], [40 * M, 60 * M]]);
  assert.deepEqual(causes(run), ['A+B', 'A+C', 'B+C']);
  assert.deepEqual(causes(amber), ['A+B', 'A+C']);
  for (const event of [amber, run]) {
    assert.equal(event.alternativesComplete, true);
    assert.deepEqual(causes(event), causes(event.services[0]));
  }
});

test('a greedy slice marks a merged event incomplete, while single causes stay exact even in busy windows', () => {
  const changes = Array.from({ length: 8 }, (_, i) => job('J' + i, i < 4 ? 'a' : 'b', i === 7 ? 30 : 0));
  const result = analyzeJobs([svc('pair', group(1, 'a', 'b')), svc('alone', 'ci:a'), svc('amber', group(1, 'a', 'b', 'c'))], changes);
  for (const event of [result.collisions[0], result.exposures[0]]) {
    assert.equal(event.alternativesComplete, false);
    assert.deepEqual(causes(event.services[0]), causes(event));
    assert.ok(event.alternatives.every(([a, b]) => Number(a[1]) < 4 && Number(b[1]) >= 4));
  }
  const busy = analyzeJobs([svc('single', { all: ['ci:a', 'ci:b'] })], changes);
  assert.equal(busy.alone.length, 8);
  for (const event of busy.alone) {
    assert.equal(event.alternativesComplete, true);
    assert.deepEqual(event.alternatives, [event.changes]);
    assert.deepEqual(event.services[0].alternatives, [event.changes]);
  }
});

test('a cause keeps a single identity across the exact and greedy paths with mixed-case keys', () => {
  const structure = { all: [group(1, 'x', 'y'), group(1, 'z', 'w')] };
  const changes = ['B', 'a', 'C', 'D', 'E', 'F', 'G', 'H'].map((key, i) => job(key, ['x', 'y'][i] || 'z', i < 7 ? 0 : 1));
  const [event] = analyzeJobs([svc('s', structure)], changes).collisions;
  assert.equal(event.alternativesComplete, false);
  assert.equal(event.alternatives.length, 1);
  assert.equal(event.services[0].alternatives.length, 1);
});

test('downtimeCost prices the live union separately per service while keeping each event amount', () => {
  const services = [svc('shop', { all: ['ci:a', 'ci:b'] }), svc('api', 'ci:a', 120), svc('past', 'ci:c', 600)];
  const changes = [job('A', 'a'), job('B', 'b', 30, 90), job('C', 'c', -60, 0)];
  const result = analyzeJobs(services, changes, 0);
  assert.deepEqual(result.alone.filter((e) => !e.past).map((e) => e.costAtRisk), [180, 60]);
  assert.equal(result.totals.downtimeCost, (90 * 60 + 60 * 120) / 60);
  assert.equal(result.totals.costAtRisk, 0);
  assert.equal(analyzeJobs(services, changes, 90 * M).totals.downtimeCost, 0);
});

test('downtimeCost charges disjoint collision intervals and the planned outage in the gap once', () => {
  const result = analyzeJobs([svc('s', group(1, 'a', 'b'))], [
    job('A', 'a', 0, 90), job('B', 'b', 0, 90), job('C', ['a', 'b'], 30, 60), job('D', ['a', 'b'], 40, 50),
  ]);
  assert.deepEqual(result.collisions[0].services[0].intervals, [[0, 30 * M], [60 * M, 90 * M]]);
  assert.equal(result.totals.costAtRisk, 60);
  assert.equal(result.totals.downtimeCost, 90);
  assert.deepEqual(result.alone.map((e) => e.costAtRisk), [30, 10]);
});

function reslotInput() {
  return {
    topology: { services: [svc('s', group(1, 'a', 'b'))] },
    changes: [job('A', 'a', 120, 140), { ...job('B', 'b', 0, 300), locked: true }],
    windows: [{ start: 0, end: 480 * M, type: 'maintenance', name: 'M' }], bufferMin: 0,
  };
}

test('maxTrials is distinct from a timeout and from an exhausted search', () => {
  const input = reslotInput();
  const bounded = proposeReslot({ ...input, maxTrials: 3 });
  assert.equal(bounded.searchLimited, true);
  assert.equal(bounded.truncated, false);
  assert.deepEqual(bounded.unsolved, []);
  assert.deepEqual(bounded.untried, ['collision:A+B']);
  const wider = proposeReslot(input);
  assert.equal(wider.after.collisions, 0);
  assert.equal(wider.moves[0].to.start, 300 * M);
  assert.deepEqual(wider.untried, []);
  assert.equal(wider.searchLimited, false);

  // Only 30, 60 and 90 are eligible. The original 120 and duplicate slots do not use trials.
  const window = { start: 0, end: 140 * M };
  const exhausted = proposeReslot({ ...input, maxTrials: 3, windows: [window, window] });
  assert.deepEqual(exhausted.unsolved, ['collision:A+B']);
  assert.deepEqual(exhausted.untried, []);
  assert.equal(exhausted.searchLimited, false);
  assert.equal(exhausted.truncated, false);
});

test('untried includes amber targets skipped by a move limit or an incomplete search', () => {
  const input = reslotInput();
  input.topology.services.push(svc('amber', group(1, 'a', 'b', 'c')));
  for (const limits of [{ maxMoves: 0 }, { maxTrials: 0 }, { budgetMs: 0 }]) {
    const plan = proposeReslot({ ...input, ...limits });
    assert.deepEqual(plan.untried, ['collision:A+B', 'exposure:A+B']);
    assert.deepEqual(plan.unsolved, []);
    assert.deepEqual(plan.unsolvedExposures, []);
    assert.equal(plan.truncated, limits.budgetMs === 0);
    assert.equal(plan.searchLimited, limits.maxTrials === 0);
  }
  const empty = proposeReslot({ ...input, windows: [] });
  assert.deepEqual(empty.unsolved, ['collision:A+B']);
  assert.deepEqual(empty.unsolvedExposures, ['exposure:A+B']);
  assert.deepEqual(empty.untried, []);
});

test('re-slot breaks a cost tie by getting a job out of the outage instead of just shortening it', () => {
  const input = {
    topology: { services: [svc('farm', group(2, 'a', 'b', 'c', 'd'))] },
    changes: [job('A', 'a'), job('B', 'b'), job('C', 'c', 0, 90), job('D', 'd', 30, 90)],
    windows: [{ start: 0, end: 150 * M, name: 'M' }], bufferMin: 0, now: -60 * M,
  };
  // Moving C to 30 or A to 90 both leave 30 minutes of downtime. Only the second lets D clear it next.
  const one = proposeReslot({ ...input, maxMoves: 1 });
  assert.equal(one.after.costAtRisk, 30);
  assert.deepEqual(one.untried, ['collision:B+C+D']);
  const plan = proposeReslot(input);
  assert.equal(plan.after.collisions, 0);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to.start / M]), [['A', 90], ['D', 60]]);
});

test('the deadline is checked while enumerating slots, even if every slot is frozen', (t) => {
  let probes = 0;
  t.mock.method(Date, 'now', () => probes >= 3 ? 100 : 0);
  const input = reslotInput();
  input.windows.push({ type: 'freeze', get start() { probes += 1; return 0; }, end: 480 * M });
  const plan = proposeReslot({ ...input, budgetMs: 100 });
  assert.equal(probes, 3);
  assert.equal(plan.truncated, true);
  assert.equal(plan.searchLimited, false);
  assert.deepEqual(plan.unsolved, []);
  assert.deepEqual(plan.untried, ['collision:A+B']);
});

test('a timeout within a long trial keeps the previous complete analysis and never commits the trial', (t) => {
  let enumerated = false;
  let reads = 0;
  t.mock.method(Date, 'now', () => reads > 0 ? 100 : 0);
  const input = reslotInput();
  input.windows = [{ get start() { enumerated = true; return 300 * M; }, end: 480 * M }];
  input.topology.services.push(...Array.from({ length: 300 }, (_, i) => svc('aux' + i, 'ci:x')));
  Object.defineProperty(input.changes[1], 'cis', { get() { if (enumerated) reads += 1; return ['b']; } });
  const plan = proposeReslot({ ...input, budgetMs: 100 });
  assert.ok(reads > 0 && reads < 300, 'aborted inside the analysis');
  assert.equal(plan.truncated, true);
  assert.deepEqual(plan.untried, ['collision:A+B']);
  assert.deepEqual(plan.unsolved, []);
  assert.deepEqual(plan.moves, []);
  assert.equal(plan.before.collisions, 1);
  assert.deepEqual(plan.after, plan.before);
});

test('a long initial analysis can stop before a baseline exists without reporting zero risk', (t) => {
  const input = reslotInput();
  let reads = 0;
  t.mock.method(Date, 'now', () => reads > 0 ? 100 : 0);
  Object.defineProperty(input.changes[0], 'cis', { get() { reads += 1; return ['a']; } });
  input.topology.services.push(...Array.from({ length: 300 }, (_, i) => svc('aux' + i, 'ci:x')));
  const plan = proposeReslot({ ...input, budgetMs: 100 });
  assert.ok(reads > 0 && reads < 300);
  assert.equal(plan.truncated, true);
  assert.equal(plan.before.collisions, null);
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.unsolved, []);
});
