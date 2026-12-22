import E from '../../src/engine/index.js';
import test from 'node:test';
import { assertSafeStep } from '../../bench/run_bench.js';
import { mulberry32 } from '../../src/engine/generator.js';
import { compileReference, hasJointOutage, bruteForce } from '../../bench/bruteforce.js';
import assert from 'node:assert/strict';
const M = 60000;
const night = Date.UTC(2027, 0, 2, 5);
const windows = Array.from({ length: 14 }, (_, i) => {
  const start = night + 1440 * M * i;
  return { name: 'Night ' + i, start, end: start + 360 * M, type: 'maintenance' };
});
const job = (key, cis, start, duration) => ({ key, cis, start: night + start * M, end: night + (start + duration) * M });
function pools(count, k) {
  const services = Array.from({ length: count }, (_, i) => ({
    id: 'svc' + i, name: 'Shop ' + i, costPerHour: 60 * (i + 1), users: i + 1,
    structure: { k, of: Array.from({ length: 4 }, (_, j) => 'ci:web-' + (4 * i + j + 1)) },
  }));
  const cis = services.flatMap((s) => s.structure.of.map((ref) => ({ id: ref.slice(3) })));
  return { services, cis };
}
function waveSchedule(seed) {
  const draw = mulberry32(seed);
  const pick = (n) => Math.floor(draw() * n);
  const topology = pools(5, 2);
  const ids = topology.cis.map((c) => c.id);
  const changes = ['A', 'B'].map((key) => ({
    ...job(key, ids, pick(3) * 30, 120 + 30 * pick(5)), rolling: true,
  }));
  for (let i = 0; i < 5; i++) {
    const first = pick(4);
    const second = (first + 1 + pick(3)) % 4;
    const start = (i === 0 ? 2 + pick(3) : pick(9)) * 30;
    changes.push(job('J' + i, [ids[4 * i + first]], start, 30 * (1 + pick(3))),
      job('K' + i, [ids[4 * i + second]], 30 * pick(9) + 1440 * pick(2), 30 * (1 + pick(3))));
  }
  return { topology, changes, windows, now: night - 1440 * M, bufferMin: 30 };
}

// Each job is safe alone. Two empty nights can host any pair, sequentially.
// Moving any given subset there removes all its original effects and adds
// no joint risk. If even that fails, no placement of those keys can clear.
function minimumMoves(input) {
  const { changes, topology, bufferMin } = input;
  const services = compileReference(topology);
  const fails = (indices) => hasJointOutage(services, changes.map((c, i) => {
    const slot = indices.indexOf(i);
    if (slot < 0) return c;
    const start = input.windows[2 + slot].start;
    return { ...c, start, end: start + c.end - c.start };
  }), bufferMin);
  assert.ok(fails([]));
  for (let i = 0; i < changes.length; i++) if (!fails([i])) return 1;
  for (let i = 0; i < changes.length; i++) {
    for (let j = i + 1; j < changes.length; j++) if (!fails([i, j])) return 2;
  }
  return null;
}

// Replay each write independently of the planner. A new exposure minute
// must be covered by a published warning for this service.
function replay(input, plan) {
  let jobs = input.changes;
  const evaluate = () => bruteForce({ ...input, changes: jobs });
  let previous = evaluate();
  const before = previous;
  const seen = new Set();
  for (const move of plan.moves) {
    assert.ok(!seen.has(move.key));
    seen.add(move.key);
    const source = jobs.find((job) => job.key === move.key);
    assert.equal(move.to.end - move.to.start, source.end - source.start);
    assert.ok(input.windows.some((w) => move.to.start >= w.start && move.to.end + 30 * M <= w.end));
    jobs = jobs.map((c) => c.key === move.key ? { ...c, ...move.to } : c);
    const result = evaluate();
    assertSafeStep(previous, result, move.key);
    previous = result;
  }
  assert.ok(!previous.some((r) => r.state.startsWith('outage-')));
  for (const row of previous) {
    if (row.state !== 'no-redundancy-joint') continue;
    const safe = before.some((r) => r.serviceId === row.serviceId && r.state === 'fine'
      && r.start < row.end && row.start < r.end);
    const covered = before.filter((r) => r.serviceId === row.serviceId)
      .reduce((ms, r) => ms + Math.max(0, Math.min(row.end, r.end) - Math.max(row.start, r.start)), 0);
    if (safe || covered < row.end - row.start) {
      const name = input.topology.services.find((s) => s.id === row.serviceId).name;
      assert.ok(plan.newExposures.some((e) => e.services.includes(name)), name);
    }
  }
}

test('overlapping waves reach the step-by-step pass and clear feasible outages', () => {
  const full = process.env.LAST_PATH_WAVES === '60';
  const rows = [];
  for (let seed = 1; seed <= (full ? 60 : 2); seed++) {
    const input = waveSchedule(seed);
    const optimum = minimumMoves(input);
    assert.ok(optimum === 1 || optimum === 2);
    if (seed <= 2) assert.equal(optimum, seed === 1 ? 2 : 1);
    const begin = performance.now();
    const plan = E.proposeReslot(input);
    const ms = performance.now() - begin;
    rows.push({ seed, optimum, ms, moves: plan.moves.length, left: plan.after.collisions,
      truncated: plan.truncated, fallback: plan.rollingFallback });
    if (!plan.after.collisions) replay(input, plan);
  }
  if (full) console.table(rows);
  assert.deepEqual(rows.filter((r) => r.truncated || r.fallback || r.left !== 0 || r.ms > 15000), []);
});

test('the first pass yields on time even with an explicit high trial cap', (t) => {
  let clock = 0;
  t.mock.method(Date, 'now', () => ++clock);
  const topology = { services: [
    { id: 'pair', structure: { k: 1, of: ['ci:a', 'ci:b'] } },
    { id: 'spare', structure: { k: 1, of: ['ci:x', 'ci:y', 'ci:z'] } },
  ] };
  const changes = ['a', 'b', 'x', 'y'].map((id) => ({ ...job(id, [id], 0, 60), locked: id !== 'a' }));
  const plan = E.proposeReslot({ topology, changes, windows, now: night - 1440 * M, budgetMs: 260, maxTrials: 1e6 });
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.after.exposures, 1);
  assert.equal(plan.moves[0].key, 'a');
  assert.equal(plan.truncated, false);
});

test('a timeout looking for a better move keeps the earlier checked partial improvement', (t) => {
  let clock = 0;
  t.mock.method(Date, 'now', () => ++clock);
  const topology = { services: [
    { id: 'pair', costPerHour: 60, structure: { k: 1, of: ['ci:a', 'ci:b'] } },
    { id: 'fixed', structure: { k: 1, of: ['ci:x', 'ci:y'] } },
  ] };
  const changes = [job('a', ['a'], 0, 180), { ...job('b', ['b'], 0, 180), locked: true },
    ...['x', 'y'].map((id) => ({ ...job(id, [id], 0, 60), locked: true }))];
  const input = { topology, changes, windows: windows.slice(0, 1), now: night - 1440 * M,
    budgetMs: 100, slotMin: 1, maxTrials: 200 };
  const plan = E.proposeReslot(input);
  assert.equal(plan.truncated, true);
  assert.equal(plan.moves.length, 1);
  assert.ok(plan.after.costAtRisk < plan.before.costAtRisk);
  const next = changes.map((c) => c.key === 'a' ? { ...c, ...plan.moves[0].to } : c);
  assertSafeStep(bruteForce(input), bruteForce({ ...input, changes: next }), 'a');
});

test('a safe pair that needs a prerequisite survives an unrelated pinned exposure', () => {
  const pair = (id) => ({ id, name: id, structure: { k: 1, of: [...id].map((c) => 'ci:' + c) } });
  const topology = { services: [pair('AB'), pair('AC'), pair('XYZ')] };
  const changes = [job('A', ['A'], 120, 60),
    { ...job('C', ['C'], 180, 90), downtimeMin: 30 },
    ...['B', 'X', 'Y'].map((c) => ({ ...job(c, [c], 120, 60), pinned: true }))];
  const input = { topology, changes, now: night - 1440 * M, bufferMin: 0,
    windows: [{ start: night + 180 * M, end: night + 270 * M }] };
  const plan = E.proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => m.key), ['C', 'A']);
  assert.equal(plan.moves[0].freesFor, 'A');
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.after.exposures, 1);
  assert.deepEqual(plan.newExposures, []);
  let previous = E.analyze(input);
  for (const move of plan.moves) {
    Object.assign(changes.find((c) => c.key === move.key), move.to);
    const next = E.analyze(input);
    assert.ok(E.safeTransition(previous, next));
    previous = next;
  }
});

function threeWaves(count = 10) {
  const topology = pools(count, 3);
  const ids = topology.cis.map((c) => c.id);
  const changes = ['A', 'B', 'C'].map((key) => ({ ...job(key, ids, 0, 90), rolling: true }));
  for (let i = 0; i < 10; i++) changes.push(job('J' + i, [ids[4 * Math.floor(i / 2) + i % 2]], 150, 60));
  return { topology, changes, windows, now: night - 1440 * M, bufferMin: 30 };
}

test('three overlapping 40-item waves keep all ten pools checked, with one choice per wave', () => {
  const input = threeWaves();
  const result = E.analyze({ ...input, includeSlices: true });
  assert.equal(result.rollingFallback, false);
  assert.equal(Object.values(result.perChange).filter((r) => r.rollingFallback).length, 0);
  assert.equal(result.totals.collisions, 6);
  const waves = result.collisions.find((e) => e.changes.includes('A'));
  assert.equal(waves.services.length, 10);
  assert.equal(waves.rollingAlternatives, true);
  // Each service needs two distinct failures. Three waves can bring
  // down just one pool at once, even though every pool is at risk.
  assert.equal(waves.costAtRisk, 600 * 2);
  assert.equal(waves.usersAffected, 10);
  assert.equal(E.clipEvent(waves, [[night, night + 30 * M]]).costAtRisk, 300);
  const plan = E.proposeReslot(input);
  assert.equal(plan.rollingFallback, false);
  assert.equal(plan.after.collisions, 0);
});

test('simultaneous costs respect other jobs, and waves can serve different pools', () => {
  const input = threeWaves();
  input.changes = input.changes.slice(0, 3);
  for (let i = 0; i < 10; i++) input.changes.push(job('F' + i, ['web-' + (4 * i + 1)], 0, 90));
  const result = E.analyze(input);
  assert.equal(result.rollingFallback, false);
  // With one fixed failure per pool the three waves can bring down
  // three pools. Their combined maximum uses the three highest rates.
  assert.equal(result.totals.costAtRisk, (600 + 540 + 480) * 2);
});
