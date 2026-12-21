'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, proposeReslot, safeTransition } = require('../../src/engine');

const M = 60000;
const times = (start, end) => ({ start: start * M, end: end * M });
const job = (key, start, end, options) => ({ key, cis: [key], ...times(start, end), ...options });
const booking = (options) => job('A', 120, 480, { downtimeMin: 20, ...options });
const window = (a, b, type = 'maintenance') => ({ ...times(a, b), type, name: 'Night' });
const pair = (id) => ({ id, name: id, costPerHour: 60, structure: { k: 1, of: [...id].map((ci) => 'ci:' + ci) } });
const scenario = (changes, windows = [window(120, 480)], services = ['AB']) =>
  ({ changes, windows, topology: { services: services.map(pair) }, bufferMin: 0 });

// Check the prefix that would remain in Jira after each successful write.
function replay(input, plan) {
  let changes = input.changes;
  let previous = analyze(input);
  const seen = new Set();
  for (const m of plan.moves) {
    assert.ok(!seen.has(m.key));
    seen.add(m.key);
    const original = changes.find((c) => c.key === m.key);
    assert.ok(!original.locked && !original.pinned);
    if (m.kind === 'exact') {
      assert.ok(original.start <= m.to.start && m.to.end <= original.end);
      assert.equal(m.to.end - m.to.start, original.downtimeMin * M);
      assert.ok(m.to.end - m.to.start < original.end - original.start);
    } else assert.equal(m.to.end - m.to.start, original.end - original.start);
    changes = changes.map((c) => c.key === m.key ? { ...c, ...m.to } : c);
    const next = analyze({ ...input, changes });
    assert.ok(safeTransition(previous, next));
    previous = next;
  }
  for (const key of ['collisions', 'exposures', 'costAtRisk']) assert.equal(plan.after[key], previous.totals[key]);
  return changes;
}

test('a 20-minute reboot can overlap anywhere in its booking, for at most 20 minutes plus rollback', () => {
  const other = job('B', 120, 300, { pinned: true });
  const input = { ...scenario([booking(), other]), bufferMin: 30 };
  const declared = analyze(input);
  const fixed = analyze({ ...input, changes: [job('A', 120, 480), other] });
  assert.deepEqual(declared.perChange, fixed.perChange);
  assert.deepEqual(declared.collisions[0].services[0].intervals, [[120 * M, 330 * M]]);
  assert.equal(declared.collisions[0].services[0].minutes, 50);
  assert.equal(fixed.collisions[0].services[0].minutes, 210);
  const plan = proposeReslot({ ...input, displayKey: (key) => 'ITC-' + key });
  assert.equal(plan.before.costAtRisk, 50); // 20 min declared + 30 rollback at $60/h.
  assert.equal(plan.before.unfixedMinutes, 50);
  assert.equal(plan.after.unfixed, undefined);
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.moves.length, 1);
  const [move] = plan.moves;
  assert.equal(move.kind, 'exact');
  assert.equal(move.effect, 'outage');
  assert.equal(move.window, 'Night');
  assert.deepEqual(move.from, times(120, 480));
  assert.deepEqual(move.to, times(330, 350));
  assert.match(move.reason, /Setting an exact time for ITC-A removes the overlap/);
  const [narrowed] = replay(input, plan);
  // A later conflict can move this now fixed job, never narrow it again.
  const again = proposeReslot({ ...input, changes: [narrowed, job('B', 330, 350, { pinned: true })] });
  assert.equal(again.moves.length, 1);
  assert.equal(again.moves[0].kind, 'outage');
  assert.equal(again.moves[0].to.end - again.moves[0].to.start, 20 * M);
});

test('one exact time beats a much nearer move of the other change to a different window', () => {
  const other = job('B', 120, 140);
  const input = scenario([booking(), other], [window(90, 120), window(360, 420)]);
  const regular = proposeReslot({ ...input, changes: [job('A', 120, 480), other] });
  assert.deepEqual(regular.moves[0].to, times(90, 110));
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.kind, m.to]), [['A', 'exact', times(360, 380)]]);
  replay(input, plan);
});

test('a shorter end alone restores lost redundancy and uses one trial', () => {
  const input = scenario([booking(), job('B', 150, 180)], [window(120, 480)], ['ABC']);
  const plan = proposeReslot({ ...input, maxTrials: 1 });
  assert.deepEqual([plan.before.exposures, plan.after.exposures], [1, 0]);
  const [move] = plan.moves;
  assert.equal(move.kind, 'exact');
  assert.equal(move.effect, 'redundancy');
  assert.deepEqual(move.to, times(120, 140));
  assert.match(move.reason, /restores redundancy/);
  replay(input, plan);
});

test('the only safe gap can start off-grid, exactly after a rollback and before a freeze', () => {
  const changes = [booking({ bufferMin: 8 }), job('B', 120, 170, { pinned: true, bufferMin: 7 })];
  const input = { ...scenario(changes, [window(160, 300), window(205, 300, 'freeze')]), bufferMin: 90 };
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves[0].to, times(177, 197));
  replay(input, plan);
  for (const windows of [[window(160, 300), window(204, 300, 'freeze')], [window(160, 204)], [],
    [window(460, 540), window(460, 461, 'freeze')], [window(461, 540)]]) {
    assert.deepEqual(proposeReslot({ ...input, windows }).moves, []);
  }
  // Work ends exactly at the booking edge, rollback still fits maintenance.
  assert.deepEqual(proposeReslot({ ...input, windows: [window(460, 488)] }).moves[0].to, times(460, 480));
});

test('two booked jobs can be ordered inside the same night, each with its own rollback', () => {
  const changes = [booking({ bufferMin: 7 }), job('B', 120, 480, { downtimeMin: 17, bufferMin: 11 })];
  const input = scenario(changes, [window(120, 175)]);
  const plan = proposeReslot(input);
  assert.equal(plan.before.costAtRisk, Math.min(20 + 7, 17 + 11));
  assert.deepEqual(plan.moves.map((m) => [m.key, m.kind, m.to]), [
    ['A', 'exact', times(120, 140)], ['B', 'exact', times(147, 164)],
  ]);
  assert.equal(plan.moves[0].partial, true);
  assert.equal(plan.after.collisions, 0);
  replay(input, plan);
  // A single exact slot would merely shorten the outage.
  assert.deepEqual(proposeReslot({ ...input, maxMoves: 1 }).moves, []);
  assert.deepEqual(proposeReslot({ ...input, windows: [window(120, 174)] }).moves, []);
});

test('the shorter job can go first even if its booking was listed second', () => {
  const input = scenario([booking(), job('B', 120, 480, { downtimeMin: 11 })]);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to]), [
    ['B', times(120, 131)], ['A', times(131, 151)],
  ]);
  replay(input, plan);
});

test('two exact times still resolve this outage when an unrelated pinned outage cannot move', () => {
  const changes = [booking(), job('B', 120, 480, { downtimeMin: 20 }),
    job('C', 120, 180, { pinned: true }), job('D', 120, 180, { pinned: true })];
  const input = scenario(changes, [window(120, 480)], ['AB', 'CD']);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => m.kind), ['exact', 'exact']);
  assert.equal(plan.after.collisions, 1);
  assert.deepEqual(plan.unsolved, ['collision:C+D']);
  replay(input, plan);
  const limited = proposeReslot({ ...input, maxTrials: 2 });
  assert.deepEqual(limited.moves, []);
  assert.equal(limited.searchLimited, true);
  assert.deepEqual(limited.untried, ['collision:A+B']);
});

test('one exact time and a move take precedence over two full relocations', () => {
  const input = scenario([booking(), job('B', 150, 480, { pinned: true }), job('C', 240, 270),
    job('D', 240, 270, { pinned: true })], [window(120, 180), window(300, 360), window(600, 1000)], ['AB', 'CD']);
  const plan = proposeReslot(input);
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.moves.length, 2);
  assert.deepEqual(plan.moves.filter((m) => m.kind === 'exact').map((m) => m.key), ['A']);
  replay(input, plan);
});

test('the short search prefers a safe exact-time pair by default but can keep a one-move relocation', () => {
  const input = scenario([booking(), job('B', 120, 480, { downtimeMin: 20 })], [window(120, 480), window(600, 960)]);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.kind, m.to]), [['exact', times(120, 140)], ['exact', times(140, 160)]]);
  replay(input, plan);
  for (const options of [{ preferExact: false }, { maxMoves: 1 }, { maxTrials: 5 }]) {
    const alternative = proposeReslot({ ...input, ...options });
    assert.deepEqual(alternative.moves.map((m) => [m.kind, m.to]), [['outage', times(600, 960)]]);
    replay(input, alternative);
  }
});

test('the greedy search also prefers exact times for ordinary declared changes, with relocation as a fallback', () => {
  // An unrelated pinned outage rules out a complete short plan.
  const changes = [booking(), job('B', 120, 480, { downtimeMin: 20 }),
    job('C', 120, 180, { pinned: true }), job('D', 120, 180, { pinned: true })];
  const input = scenario(changes, [window(120, 480), window(600, 960)], ['AB', 'CD']);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.kind, m.to]), [['exact', times(120, 140)], ['exact', times(140, 160)]]);
  assert.deepEqual(plan.unsolved, ['collision:C+D']);
  replay(input, plan);
  // The site can decline the extra write. A freeze still prevents
  // narrowing even when the site would prefer exact slots.
  for (const options of [{ maxMoves: 1 }, { windows: [...input.windows, window(150, 480, 'freeze')] },
    { preferExact: false }]) {
    const fallback = proposeReslot({ ...input, ...options });
    assert.deepEqual(fallback.moves.map((m) => [m.kind, m.to]), [['outage', times(600, 960)]]);
    replay({ ...input, ...options }, fallback);
  }
});

test('an exact-time preference leaves enough moves for independent outages', () => {
  const changes = [booking(), job('B', 120, 480, { downtimeMin: 20 }),
    ...[...'CDEF'].map((key) => job(key, 120, 180))];
  const input = scenario(changes, [window(120, 480), window(600, 960)], ['AB', 'CD', 'EF']);
  const plan = proposeReslot({ ...input, maxMoves: 3 });
  assert.equal(plan.after.collisions, 0);
  assert.deepEqual(plan.moves.map((m) => m.kind), ['outage', 'outage', 'outage']);
  replay(input, plan);
});

test('an exact time can free a slot, without claiming to solve the outage by itself', () => {
  const input = scenario([job('A', 120, 180), job('B', 120, 180, { pinned: true }),
    job('C', 180, 270, { downtimeMin: 30 })], [window(180, 270)], ['AB', 'AC']);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.kind]), [['C', 'exact'], ['A', 'outage']]);
  assert.equal(plan.moves[0].effect, 'free');
  assert.equal(plan.moves[0].freesFor, 'A');
  assert.equal(plan.moves[0].resolves, undefined);
  assert.equal(plan.after.collisions, 0);
  replay(input, plan);
});

test('no partial narrowing inside an unavoidable outage, full relocation still available', () => {
  const input = scenario([booking(), job('B', 120, 480, { pinned: true })]);
  assert.deepEqual(proposeReslot(input).moves, []);
  const plan = proposeReslot({ ...input, windows: [...input.windows, window(600, 960)] });
  assert.deepEqual(plan.moves.map((m) => [m.kind, m.to]), [['outage', times(600, 960)]]);
  replay(input, plan);
});

test('ineligible changes, invalid durations and exhausted search limits cannot authorize narrowing', () => {
  const fixed = job('B', 150, 180, { pinned: true });
  for (const options of [{ pinned: true }, { locked: true },
    ...[0, -1, 1.5, 360, 361, '20', NaN, Infinity].map((downtimeMin) => ({ downtimeMin }))]) {
    assert.deepEqual(proposeReslot(scenario([booking(options), fixed])).moves, []);
  }
  const input = scenario([booking(), fixed]);
  for (const options of [{ now: 90 * M }, { now: 120 * M }, { maxTrials: 0 }, { maxMoves: 0 }, { budgetMs: 0 }]) {
    const plan = proposeReslot({ ...input, ...options });
    assert.deepEqual(plan.moves, []);
    assert.equal(plan.truncated, options.budgetMs === 0);
  }
});

test('the greedy fallback can also set exact times, clearing outages before redundancy', () => {
  const input = scenario(['A', 'C', 'E'].flatMap((key, i) => [
    job(key, 120, 480, { downtimeMin: 20 }), job('BDF'[i], 150, 180, { pinned: true }),
  ]), [window(120, 480), window(600, 960)], ['ABX', 'CD', 'EF']);
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.kind, m.effect]), [
    ['exact', 'outage'], ['exact', 'outage'], ['exact', 'redundancy'],
  ]);
  assert.equal(plan.after.collisions + plan.after.exposures, 0);
  replay(input, plan);
});
