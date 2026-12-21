'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, clipEvent, proposeReslot } = require('../src/engine');
const { whatIf } = require('../src/engine/extras');
const { compileReference } = require('../bench/bruteforce');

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
    lastPaths: [{ services: ['red'], moreServices: 0, items: ['b'], moreItems: 0, from: 0, to: 60 * M }],
  });
  for (const key of ['B', 'C']) {
    assert.deepEqual(result.perChange[key], { key, status: 'green', collisions: [], alone: [], exposures: [], partners: [], lastPaths: [] });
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

test('X7 X25 X26: a hand-off keeps the event id but each window has its own cuts, participants and price', () => {
  const topology = { services: [svc('shop', anyPair, 600)] };
  const changes = [job('A', 'a'), job('B', 'b', -20, 30), job('C', 'c', 30, 90)];
  const result = analyze({ topology, changes, now: 30 * M, bufferMin: 0, includeSlices: true });
  const [event] = result.collisions;
  assert.equal(result.totals.collisions, 1);
  assert.equal(result.totals.costAtRisk, 600);
  assert.deepEqual(result.perChange.A.partners, ['C']);
  assert.deepEqual(result.perChange.C.partners, ['A']);
  assert.equal(result.perChange.B.status, 'green');
  assert.deepEqual(result.naive.map((p) => [p.start, p.end]), [[0, 30 * M], [30 * M, 60 * M]]);
  const previous = clipEvent(event, [[0, 30 * M]], 30 * M);
  assert.equal(previous.past, true);
  assert.deepEqual(previous.changes, ['A', 'B']);
  const second = clipEvent(event, [[30 * M, 60 * M]], 30 * M);
  assert.equal(second.id, previous.id);
  assert.equal(second.past, false);
  assert.deepEqual(second.changes, ['A', 'C']);
  assert.deepEqual(second.alternatives, [['A', 'C']]);
  assert.deepEqual(second.services[0].cutSets, [['a', 'c']]);
  assert.equal(second.services[0].minutes, 30);
  assert.equal(second.costAtRisk, 300);
  assert.equal(clipEvent(event, [[60 * M, 90 * M]]), null);
});

test('X7: clipped costs exclude gaps, duplicate intersections and services absent in this window', () => {
  const topology = { services: [
    { ...svc('shop', { all: [group(1, 'a', 'b'), 'ci:c'] }, 300), users: 20 },
    { ...svc('mail', group(1, 'a', 'b'), 60), users: 7 },
  ] };
  const changes = [job('A', 'a'), job('B', 'b'), job('C', 'c', 20, 40)];
  const [event] = analyze({ topology, changes, bufferMin: 0, includeSlices: true }).collisions;
  const middle = clipEvent(event, [[20 * M, 40 * M]]);
  assert.deepEqual(middle.services.map((s) => s.name), ['mail']);
  assert.equal(middle.usersAffected, 7);
  assert.equal(middle.costAtRisk, 20);
  const merged = clipEvent(event, [[15 * M, 50 * M], [10 * M, 25 * M]]);
  assert.deepEqual(merged.services[0].intervals, [[10 * M, 20 * M], [40 * M, 50 * M]]);
  assert.equal(merged.costAtRisk, 140);
  assert.equal(event.costAtRisk, 260);
});

test('X6: unknown CIs cannot earn green and do not erase risk on the mapped part', () => {
  const services = [svc('pair', group(1, 'a', 'b')), svc('single', 'ci:c'), svc('trio', group(1, 'e', 'f', 'g'))];
  const changes = [job('PART', ['a', 'x']), job('B', 'b'), job('C', ['c', 'x']), job('X', 'x'),
    job('E', ['e', 'x']), job('F', 'f'), job('LATER', ['a', 'x'], 90, 100)];
  const { perChange } = analyzeJobs(services, changes);
  assert.deepEqual(['PART', 'C', 'X', 'E', 'LATER'].map((k) => perChange[k].status),
    ['red', 'planned', 'unchecked', 'amber', 'unchecked']);
  assert.deepEqual(perChange.PART.unknownCis, ['x']);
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

test('V2 — a hand-off cannot hide a live exposure behind the previous participants of an ongoing outage', () => {
  const services = [svc('s', { all: [group(1, 'a', 'b', 'c'), group(1, 'd', 'e')] })];
  const changes = [job('A', 'a'), job('B', 'b'), job('C', 'c', 0, 10), job('D', 'd', 10, 20), job('E', 'e', 10, 20)];
  const before = analyzeJobs(services, changes, 10 * M - 1);
  assert.equal(before.totals.exposures, 0);
  assert.equal(before.runUps.length, 1);
  const during = analyzeJobs(services, changes, 10 * M);
  assert.equal(during.totals.collisions, 1);
  assert.equal(during.totals.exposures, 1);
  assert.deepEqual(during.exposures[0].services[0].intervals, [[20 * M, 60 * M]]);
  assert.deepEqual(['A', 'B', 'C', 'D', 'E'].map((k) => during.perChange[k].status), ['amber', 'amber', 'green', 'red', 'red']);
  assert.equal(analyzeJobs(services, changes, 60 * M).totals.exposures, 0);
});

test('W10 — a service hand-off folds only the part with a matching outage and preserves both witnesses', () => {
  const topology = { services: [svc('s', group(1, 'a', 'b', 'c'))] };
  const changes = [job('A', 'a', 0, 90), job('B', 'b', 0, 60), job('C', 'c', 0, 30), job('D', 'b', 60, 90)];
  for (const includeSlices of [false, true]) {
    const result = analyze({ topology, changes, bufferMin: 0, now: 0, includeSlices });
    assert.deepEqual([result.totals.collisions, result.totals.exposures], [1, 1]);
    const [run] = result.runUps;
    const [exposure] = result.exposures;
    assert.deepEqual(run.of, [result.collisions[0].id]);
    assert.deepEqual(run.services[0].intervals, [[30 * M, 60 * M]]);
    assert.deepEqual(exposure.services[0].intervals, [[60 * M, 90 * M]]);
    assert.deepEqual(causes(run), ['A+B']);
    assert.deepEqual(causes(exposure), ['A+D']);
    assert.equal(result.perChange.D.status, 'amber');
    assert.equal('slices' in run.services[0], includeSlices);
    assert.equal('slices' in exposure.services[0], includeSlices);
  }
});

test('V3 — a planned outage covers the cost and minutes but never masks a simultaneous sufficient pair', () => {
  const topology = { services: [svc('s', { all: [group(1, 'a', 'b'), 'ci:x', group(1, 'y', 'z')] })] };
  const changes = [job('A', 'a'), job('B', 'b'), job('P', 'x'), job('Q', 'x'), job('Y', 'y')];
  const result = analyze({ topology, changes, includeSlices: true, bufferMin: 0 });
  assert.deepEqual(result.totals, { alone: 2, collisions: 0, exposures: 0, costAtRisk: 0, downtimeCost: 60 });
  assert.deepEqual(['A', 'B', 'P', 'Q', 'Y'].map((k) => result.perChange[k].status), ['red', 'red', 'planned', 'planned', 'green']);
  const [pair] = result.coveredCollisions;
  assert.deepEqual(result.perChange.A.collisions, [pair.id]);
  assert.equal(pair.id, 'covered:A+B');
  assert.equal(pair.coveredByPlanned, true);
  assert.equal(clipEvent(pair, [[0, 10 * M]]).costAtRisk, 0);
  assert.deepEqual(pair.alternatives, [['A', 'B']]);
  const [warning] = whatIf({ topology, changes, candidate: changes[0], bufferMin: 0 }).collisions;
  assert.equal(warning.already, true);
  assert.deepEqual(warning.with, ['B']);
});

test('V3 — bounded search includes every possible participant without making up partners or flagging working branches', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 'path' + i);
  const busy = group(ids.length - 1, ...ids); // Every pair is sufficient.
  const topology = { services: [
    svc('outage', { all: [busy, group(1, 'extra', 'spare')] }),
    svc('exposure', { k: 1, of: [busy, 'ci:survivor'] }),
  ] };
  const jobs = ids.map((id) => job(id, id));
  const changes = [...jobs, job('X', 'extra')];
  const result = analyze({ topology, changes, includeSlices: true, bufferMin: 0 });
  assert.equal(result.perChange.X.status, 'green', 'the spare still covers the entire extra branch');
  for (const { key } of jobs) {
    assert.equal(result.perChange[key].status, 'red');
    assert.equal(result.perChange[key].exposures.length, 1);
  }
  for (const event of [result.collisions[0], result.exposures[0]]) {
    assert.deepEqual(event.changes, [...ids].sort());
    const proven = new Set(event.alternatives.flat());
    const other = jobs.find((c) => !proven.has(c.key));
    assert.ok(other, 'the fixture has participants outside the explanation sample');
    const focused = clipEvent(event, [[0, 60 * M]], 0, other.key);
    assert.deepEqual(focused.alternatives, []);
    assert.equal(focused.alternativesComplete, false);
    assert.ok(focused.changes.includes(other.key));
    const what = whatIf({ topology, changes, candidate: other, now: 0, bufferMin: 0 });
    const [warning] = event.type === 'collision' ? what.collisions : what.exposures;
    assert.equal(warning.conservative, true);
    assert.equal(warning.alternativesComplete, false);
    assert.equal(warning.already, true);
    assert.deepEqual(warning.with, []);
  }
});

test('V3 — conservative members are local to their slice, including an ongoing outage with a hand-off', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 'ci' + i);
  const topology = { services: [svc('s', group(ids.length - 1, ...ids))] };
  const old = ids.map((id) => job('old-' + id, id, 0, 30));
  const current = ids.map((id) => job('new-' + id, id, 30, 60));
  const result = analyze({ topology, changes: [...old, ...current], now: 30 * M, bufferMin: 0, includeSlices: true });
  assert.equal(result.collisions.length, 1);
  const [merged] = result.collisions;
  for (const { key } of old) {
    assert.equal(result.perChange[key].status, 'green');
    assert.equal(clipEvent(merged, [[0, 60 * M]], 30 * M, key), null);
  }
  for (const { key } of current) assert.equal(result.perChange[key].status, 'red');
  assert.deepEqual(clipEvent(merged, [[30 * M, 60 * M]]).changes, current.map((c) => c.key).sort());
});

test('V3 — exhaustive membership with seven distinct failure sets, conservative superset above that limit', () => {
  // The last path shares A with the first. Losing spare alone cannot contribute to a
  // minimal outage, even when that path and every other path have failed.
  for (const required of ['ABCDEF', 'ABCDEFG']) {
    const paths = [...required].map((ci) => 'ci:' + ci);
    paths.push({ all: ['ci:A', 'ci:spare'] });
    const topology = { services: [svc('s', { k: 1, of: paths })] };
    const changes = [...required].map((id) => job(id, id));
    changes.push(job('duplicate', 'B'), job('extra', 'spare'));
    const [reference] = compileReference(topology);
    const up = (jobs) => reference.up(new Set(jobs.flatMap((c) => c.cis)));
    const expected = new Set();
    for (let mask = 1; mask < 2 ** changes.length; mask += 1) {
      const subset = changes.filter((_, i) => mask & (1 << i));
      if (!up(subset) && subset.every((c) => up(subset.filter((x) => x !== c)))) {
        for (const c of subset) expected.add(c.key);
      }
    }
    assert.deepEqual(expected, new Set([...required, 'duplicate']));
    const result = analyze({ topology, changes, bufferMin: 0 });
    for (const key of expected) assert.equal(result.perChange[key].status, 'red');
    assert.ok(!result.collisions[0].alternatives.flat().includes('extra'));
    const { collisions } = whatIf({ topology, changes, candidate: changes.at(-1), bufferMin: 0 });
    if (paths.length === 7) {
      assert.equal(result.perChange.extra.status, 'green');
      assert.equal(collisions.length, 0);
    } else {
      assert.equal(result.perChange.extra.status, 'red');
      assert.equal(collisions[0].conservative, true);
      assert.deepEqual(collisions[0].with, []);
    }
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
  assert.equal(wider.moves[0].partial, false);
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

test('X49: even a cheaper partial overlap cannot add new downtime minutes or move a planned outage', () => {
  const input = reslotInput();
  input.changes = [job('A', 'a', 120, 180), { ...job('B', 'b', 0, 180), locked: true }];
  // Moving A to 150 would shorten the joint outage and add 30 min of downtime on reporting.
  input.windows = [{ start: 150 * M, end: 210 * M }];
  input.topology.services.push(svc('reporting', 'ci:a'));
  assert.deepEqual(proposeReslot(input).moves, []);
  input.topology.services.pop();
  const partial = proposeReslot(input);
  assert.equal(partial.after.costAtRisk, 30);
  assert.equal(partial.moves[0].partial, true);
  assert.match(partial.moves[0].reason, /risk remains/);
  // A 10-minute overlap at the start of B is entirely outside the original downtime.
  input.changes[1].start = 80 * M;
  input.windows = [{ start: 30 * M, end: 90 * M }];
  assert.deepEqual(proposeReslot(input).moves, []);
});

test('V21 V25 — partial redundancy moves use display keys without replacing digits in service names', () => {
  const input = {
    topology: { services: [{ ...svc('Region 10001', group(1, 'a', 'b', 'x')), users: 10 }, svc('Other', group(1, 'a', 'c', 'y'))] },
    changes: [job('10000', 'a', 120, 180), { ...job('10001', 'b', 0, 180), locked: true }, { ...job('10002', 'c', 0, 150), locked: true }],
    windows: [{ start: 150 * M, end: 210 * M, name: 'M' }], bufferMin: 0,
    displayKey: (key) => key === '10000' ? 'OPS-1' : 'a hidden change',
  };
  const plan = proposeReslot(input);
  assert.equal(plan.before.exposures, 2);
  assert.equal(plan.after.exposures, 1);
  const [move] = plan.moves;
  assert.equal(move.kind, 'redundancy');
  assert.equal(move.partial, true);
  assert.match(move.reason, /OPS-1 \+ a hidden change.*Region 10001.*risk remains/);
  assert.doesNotMatch(move.reason, /10000|10002|10001 \+/);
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
