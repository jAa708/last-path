'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/engine');
const { whatIf, sensitivity } = require('../src/engine/extras');
const M = 60000;
const pool = (ids, k = 1) => ({ k, of: [...ids].map((ci) => 'ci:' + ci) });
const service = (id, structure) => ({ id, name: id, structure, costPerHour: 3600 });
const job = (key, cis, rolling = false, start = 60, end = 90) =>
  ({ key, cis: [...cis], rolling, start: start * M, end: end * M });
const options = (services, changes) => ({ topology: { services }, changes, bufferMin: 0 });

test('F3: all-down fallback cannot turn a contributor safe or implicate unrelated jobs', () => {
  const group = service('shop', { all: [pool('ab'), pool('cd')] });
  const changes = [job('A', 'abc', true), job('B', 'd'), job('other', 'x')];
  const input = options([group, service('other', pool('xy'))], changes);
  assert.equal(engine.analyze(input).perChange.B.status, 'red');
  const limited = { ...input, rollingBudgetMs: 0 };
  const r = engine.analyze(limited);
  assert.equal(r.perChange.B.status, 'unchecked');
  assert.equal(r.perChange.B.rollingFallback, true);
  assert.equal(r.perChange.other.status, 'green');
  assert.deepEqual(r.perChange.B.partners, []);
  assert.equal(r.rollingTimedOut, true);
  assert.equal(r.alone[0].rollingTimedOut, true);
  assert.equal(whatIf({ ...limited, candidate: changes[1] }).rollingUnchecked, true);
  const crossing = [changes[0], job('B', 'd', false, 30, 120)];
  const live = engine.analyze({ ...limited, changes: crossing, now: 75 * M });
  assert.deepEqual(live.perChange.B.rollingIntervals, [[75 * M, 90 * M]]);
  const past = engine.analyze({ ...limited, now: 90 * M }).perChange.B;
  assert.equal(past.rollingHistoryFallback, true);
  assert.equal(past.rollingHistoryTimedOut, true);
  assert.ok(!past.rollingFallback, 'publication keeps the warning without tainting a later live verdict');
});

test('F3: a time limit on informational notes alone preserves a proven verdict', () => {
  const input = options([service('shop', pool('ab'))], [job('A', 'a', true)]);
  let reads = 0;
  const result = engine.analyze({ ...input, rollingBudget: { expired: () => ++reads > 1 } });
  assert.equal(result.rollingTimedOut, true);
  assert.ok(!result.perChange.A.rollingFallback);
  assert.equal(result.perChange.A.status, 'green');
  assert.equal(result.perChange.A.lastPaths[0].rollingTimedOut, true);
});

test('F8: finished rolling jobs do not block a plan, but live rollback still counts', () => {
  const ids = Array.from({ length: 240 }, (_, i) => 'ci' + i);
  const ended = Array.from({ length: 6 }, (_, i) => job('past' + i, ids, true, 0, 30));
  const input = {
    ...options([service('farm', pool(ids, 234)), service('shop', pool('ab'))],
      [job('A', 'a', false, 120, 150), job('B', 'b', false, 120, 150)]),
    windows: [{ start: 150 * M, end: 240 * M }], now: 60 * M, rollingBudgetMs: 0,
  };
  const baseline = engine.proposeReslot(input);
  assert.equal(baseline.moves.length, 1);
  const changes = [...ended.map((c) => ({ ...c, bufferMin: 30 })), ...input.changes];
  assert.deepEqual(engine.proposeReslot({ ...input, changes }), baseline);
  const live = engine.proposeReslot({ ...input, changes, now: input.now - 1 });
  assert.ok(live.rollingFallback && live.rollingTimedOut);
  assert.equal(live.moves.length, 0);
});

test('review-1: rolling analysis restarts its clock between trials past 1200 ms, still obeying the plan deadline', (t) => {
  const input = {
    ...options([service('shop', pool('ab'))], [job('A', 'ab', true), job('B', 'b')]),
    windows: [{ start: 90 * M, end: 120 * M }], rollingBudgetMs: 1200,
  };
  const expected = engine.proposeReslot(input);
  assert.equal(expected.moves.length, 1);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const windows = [{ get start() { elapsed = 1300; return 90 * M; }, end: 120 * M }];
  assert.deepEqual(engine.proposeReslot({ ...input, windows }), expected);
  assert.ok(elapsed > 1200);
  elapsed = 0;
  const stopped = engine.proposeReslot({ ...input, windows, budgetMs: 1250 });
  assert.equal(stopped.truncated, true);
  assert.equal(stopped.moves.length, 0);
});

test('review-1: each sensitivity variant gets a fresh rolling budget inside the overall cap', (t) => {
  const groups = ['a', 'b'].map((id) => ({ id, ...pool('xy') }));
  const input = { changes: [job('A', 'x', true)], rollingBudgetMs: 1200,
    topology: { groups, services: groups.map((g) => service(g.id, 'grp:' + g.id)) } };
  const expected = sensitivity(input);
  assert.equal(expected.facts.length, 2);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const analyze = engine.analyze;
  t.mock.method(engine, 'analyze', (args) => {
    elapsed += 700;
    return analyze(args);
  });
  assert.deepEqual(sensitivity(input), expected);
  assert.ok(elapsed > 1200);
  elapsed = 0;
  const stopped = sensitivity({ ...input, budgetMs: 2000 });
  assert.ok(stopped.truncated);
  assert.equal(stopped.facts.length, 1);
});

test('review-1: the fixed rolling step cap is distinct from a clock timeout', (t) => {
  t.mock.method(performance, 'now', () => 0);
  // Each job may stop either one of the two services, never both.
  // Enumerating these simultaneous choices must still be bounded.
  const changes = Array.from({ length: 32 }, (_, i) => job('J' + i, 'ab', true));
  const input = options([service('a', 'ci:a'), service('b', 'ci:b')], changes);
  let ticks = 0;
  const result = engine.analyze({ ...input, checkBudget() { ticks++; } });
  assert.equal(result.rollingFallback, true);
  assert.equal(!!result.rollingTimedOut, false);
  assert.ok(ticks >= 250000 && ticks < 260000);
});

test('F17: the same two rolling jobs can expose e OR f, each with its own witness', () => {
  const changes = [job('A', 'ac', true), job('B', 'bd', true)];
  const input = options([service('shop', { all: [pool('abe'), pool('cdf')] })], changes);
  const [event] = engine.analyze({ ...input, includeSlices: true }).exposures;
  const expected = [
    { choices: { A: 'a', B: 'b' }, singlePoints: ['e'] },
    { choices: { A: 'c', B: 'd' }, singlePoints: ['f'] },
  ];
  const phases = (rows) => rows.map(({ choices, singlePoints }) => ({ choices, singlePoints }));
  assert.deepEqual(phases(event.services[0].phasePoints), expected);
  assert.deepEqual(phases(engine.clipEvent(event, [[60 * M, 75 * M]], 0, 'A').services[0].phasePoints), expected);
  const rows = whatIf({ ...input, candidate: changes[0] }).exposures;
  assert.deepEqual(phases(rows), expected);
  assert.ok(rows.every((r) => r.with.join() === 'B'));
});

test('F17: focusing an exposure retains only witnesses involving the selected change', () => {
  const changes = [job('A', 'ac', true), job('B', 'b'), job('AB', 'b', true), job('C', 'd')];
  const input = options([service('shop', { all: [pool('abe'), pool('cdf')] })], changes);
  const [event] = engine.analyze({ ...input, includeSlices: true }).exposures;
  const focus = (key) => engine.clipEvent(event, [[60 * M, 75 * M]], 0, key).services[0];
  assert.deepEqual(focus('AB').phasePoints, [{ members: ['A', 'AB'], choices: { AB: 'b', A: 'a' }, singlePoints: ['e'] }]);
  assert.deepEqual(focus('C').phasePoints, [{ members: ['A', 'C'], choices: { A: 'c' }, singlePoints: ['f'] }]);
  assert.equal(focus('A').phasePoints.length, 3);
});

test('F18: price a ten-second outage and a five-second clip on exact elapsed time', () => {
  const changes = [job('A', 'a'), job('B', 'b')].map((c) => ({ ...c, end: c.start + 10000 }));
  const input = options([service('shop', pool('ab'))], changes);
  const result = engine.analyze({ ...input, includeSlices: true });
  const [outage] = result.collisions;
  assert.deepEqual([outage.costAtRisk, result.totals.costAtRisk, result.totals.downtimeCost], [10, 10, 10]);
  assert.ok(outage.services[0].minutes > 0);
  assert.equal(engine.clipEvent(outage, [[outage.start, outage.start + 5000]]).costAtRisk, 5);
  const plan = engine.proposeReslot({ ...input, windows: [{ start: 90 * M, end: 120 * M }] });
  assert.deepEqual([plan.before.costAtRisk, plan.after.costAtRisk], [10, 0]);
});

test('F33: flag newly exposed service-minutes even when the same pair was already amber', () => {
  const input = {
    ...options([service('shop', pool('abd')), service('orders', pool('ac'))],
      [job('A', 'a'), { ...job('B', 'b', false, 60, 120), locked: true }, { ...job('C', 'c'), locked: true }]),
    windows: [{ start: 90 * M, end: 120 * M }],
  };
  assert.deepEqual(engine.proposeReslot({ ...input, maxMoves: 0 }).newExposures, []);
  const plan = engine.proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to.start / M]), [['A', 90]]);
  assert.deepEqual([plan.before.exposures, plan.after.exposures], [1, 1]);
  assert.deepEqual(plan.newExposures, [{ id: 'exposure:A+B', changes: ['A', 'B'], services: ['shop'] }]);
});
