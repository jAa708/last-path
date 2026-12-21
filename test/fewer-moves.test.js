const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, proposeReslot, safeTransition } = require('../src/engine');
const M = 60000;
const job = (key, item, at, pinned = false, duration = 60) =>
  ({ key, cis: [item], start: at * M, end: (at + duration) * M, pinned });
const service = (id, ...items) => ({ id, name: id, structure: { k: 1, of: items.map((ci) => 'ci:' + ci) } });
const topology = { services: [service('shop', 'a', 'b'), service('mail', 'a', 'c')] };
const windows = [{ name: 'Night', start: 120 * M, end: 300 * M }];
const planFor = (changes, options = {}) => proposeReslot({ topology, changes, windows, bufferMin: 0, ...options });

test('a single move can clear independent outage and no-spare targets beyond the greedy trial limit', () => {
  const services = [service('shop', 'a', 'b'), service('mail', 'a', 'c', 'd')];
  const changes = [job('A', 'a', 120), job('B', 'b', 120, true, 1800), job('C', 'c', 120)];
  const plan = planFor(changes, { topology: { services }, windows: [{ start: 120 * M, end: 1980 * M }] });
  assert.equal(plan.before.exposures, 1);
  assert.equal(plan.before.collisions, 1);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to.start / M]), [['A', 1920]]);
  assert.equal(plan.after.exposures + plan.after.collisions, 0);
});

test('two moves can start with a safe job that frees the only usable slot', () => {
  const changes = [job('A', 'a', 120), job('B', 'b', 120, true), job('C', 'c', 180), job('D', 'b', 240, true)];
  const plan = planFor(changes);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to.start / M]), [['C', 240], ['A', 180]]);
  assert.equal(plan.moves[0].kind, 'free');
  assert.equal(plan.moves[0].resolves, undefined);
  assert.equal(plan.moves[0].reason, 'Frees the slot for A.');
  assert.equal(plan.moves[1].resolves, 'collision:A+B');
  assert.doesNotMatch(plan.moves[1].reason, /redundancy/);
  assert.equal(plan.after.collisions + plan.after.exposures, 0);
  let working = changes;
  for (const move of plan.moves) {
    const next = working.map((c) => c.key === move.key ? { ...c, ...move.to } : c);
    assert.ok(safeTransition(analyze({ topology, changes: working, bufferMin: 0 }),
      analyze({ topology, changes: next, bufferMin: 0 })));
    working = next;
  }
  assert.ok(planFor(changes, { maxMoves: 1 }).after.collisions);
  assert.ok(planFor(changes, { windows: [...windows, { type: 'freeze', start: 240 * M, end: 300 * M }] }).after.collisions);
  assert.ok(planFor(changes.map((c) => c.key === 'C' ? { ...c, locked: true } : c)).after.collisions);
});

test('when two moves cannot clear three disjoint outages, the greedy fallback still resolves them', () => {
  const changes = [];
  const services = [];
  for (const key of ['X', 'Y', 'Z']) {
    changes.push(job(key, key, 120), job(key + 'b', key + 'b', 120));
    services.push(service(key, key, key + 'b'));
  }
  const plan = planFor(changes, { topology: { services } });
  assert.equal(plan.moves.length, 3);
  assert.equal(plan.after.collisions, 0);
});
