'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, clipEvent, collisionCost, proposeReslot, safeTransition, rollingBudget } = require('../src/engine');
const { compileReference } = require('../bench/bruteforce');
const { mulberry32 } = require('../src/engine/generator');
const M = 60000;
const pool = (k, ...ids) => ({ k, of: ids.map((id) => 'ci:' + id) });
const service = (id, structure, costPerHour = 600, users = 100) => ({ id, name: id, structure, costPerHour, users });
const job = (key, cis, rolling = false, start = 0, end = 60) => ({ key, cis, rolling, start: start * M, end: end * M });
const examine = (services, changes, options) =>
  analyze({ topology: { services }, changes, bufferMin: 0, includeSlices: true, ...options });

test('F5: a rolling phase that fails alone does not hide a covered joint outage in another phase', () => {
  const both = service('shop', { all: ['ci:z', pool(1, 'a', 'b')] });
  const result = examine([both], [job('X', ['z', 'a'], true), job('Y', ['b'], true)]);
  assert.equal(result.totals.collisions, 0);
  assert.equal(result.totals.downtimeCost, 600);
  assert.equal(result.perChange.Y.status, 'red');
  assert.deepEqual(result.perChange.Y.partners, ['X']);
  assert.deepEqual(result.alone[0].services[0].cutSets, [['z']]);
  const [covered] = result.coveredCollisions;
  assert.deepEqual(covered.changes, ['X', 'Y']);
  assert.equal(covered.costAtRisk, 0);
  assert.deepEqual(covered.services[0].cutSets, [['a', 'b']]);
  assert.deepEqual(covered.services[0].slices[0].choices, { X: 'a', Y: 'b' });
});

test('F5/F15: a larger minimal cause in another phase keeps its own cut and assignment after clipping', () => {
  const both = service('shop', { all: [pool(1, 'a', 'b'), pool(1, 'c', 'b', 'd')] });
  const result = examine([both], [job('X', ['a', 'c'], true), job('Y', ['b']), job('Z', ['d'])]);
  const [ev] = result.collisions;
  assert.deepEqual(ev.alternatives, [['X', 'Y'], ['X', 'Y', 'Z']]);
  const [s] = ev.services;
  assert.deepEqual(s.slices[0].choices, { X: 'a' });
  assert.deepEqual(s.cutSets[0], ['a', 'b']);
  const [focused] = clipEvent(ev, [[0, 30 * M]], 0, 'Z').services;
  assert.deepEqual(focused.slices[0].choices, { X: 'c' });
  assert.deepEqual(focused.cutSets, [['b', 'c', 'd']]);
  assert.deepEqual(focused.alternatives, [['X', 'Y', 'Z']]);
});

test('F14/pantallas-6: price the most costly attainable scenario, including its users and compatible services', () => {
  const changes = [job('X', ['a', 'c'], true), job('Y', ['b', 'd'], true)];
  const services = [service('ab', pool(1, 'a', 'b')), service('cd', pool(1, 'c', 'd'))];
  const equal = examine(services, changes);
  const [ev] = equal.collisions;
  assert.equal(ev.rollingAlternatives, true);
  assert.deepEqual([ev.costAtRisk, ev.usersAffected, equal.totals.downtimeCost, equal.totals.costAtRisk], [600, 100, 600, 600]);
  assert.equal(clipEvent(ev, [[0, 30 * M]]).costAtRisk, 300);
  // Both services on a/b can fail together. A larger number of users
  // on the cheaper c/d scenario must not be added to the costliest one.
  services[1].users = 2000;
  services.push(service('also-ab', pool(1, 'a', 'b'), 300, 80));
  const [triple] = examine(services, changes).collisions;
  assert.deepEqual([triple.costAtRisk, triple.usersAffected], [900, 180]);
  const [joint] = examine([services[0], services[2]], changes).collisions;
  assert.equal(joint.rollingAlternatives, false);
  assert.deepEqual([joint.costAtRisk, joint.usersAffected], [900, 180]);
});

test('F14: compatible choices are required across separate cards, handoffs and planned outages too', () => {
  const changes = [job('X', ['a', 'c'], true), job('Y', ['b']), job('Z', ['d'], false, 30, 60)];
  const services = [service('ab', pool(1, 'a', 'b')), service('cd', pool(1, 'c', 'd'), 1200)];
  const result = examine(services, changes);
  assert.equal(result.collisions.length, 2);
  // First half only a/b, second half a/b OR c/d. 600 / 2 + 1200 / 2.
  assert.deepEqual([result.totals.downtimeCost, result.totals.costAtRisk], [900, 900]);
  const cards = result.collisions.map((ev) => clipEvent(ev, [[15 * M, 45 * M]]));
  assert.equal(collisionCost(cards), 450);
  const plan = examine([service('first', 'ci:a'), service('second', 'ci:c')], changes);
  assert.equal(plan.alone[0].rollingAlternatives, true);
  assert.equal(plan.totals.downtimeCost, 600);
});

test('F14/F36: independently classify and price simultaneous choices across 200 seeded nested maps', () => {
  const rand = mulberry32(1019);
  const ci = () => 'abcdef'[Math.floor(rand() * 6)];
  const node = (level) => {
    if (!level || rand() < 0.3) return 'ci:' + ci();
    const n = 2 + Math.floor(rand() * 3);
    return { k: 1 + Math.floor(rand() * n), of: Array.from({ length: n }, () => node(level - 1)) };
  };
  for (let i = 0; i < 200; i++) {
    const services = Array.from({ length: 4 }, (_, k) => service('S' + k, node(2), 100 * (k + 1)));
    const jobs = Array.from({ length: 5 }, (_, k) => job('J' + k, [ci(), ci()], rand() < 0.75));
    const actual = examine(services, jobs);
    const reference = compileReference({ services });
    // An individually sufficient phase makes the primary outage planned,
    // even if another choice can also cause a joint cut. Derive this from
    // the raw jobs and the independent predicates before pricing each row.
    const planned = new Set(reference.filter((s) => jobs.some((j) =>
      j.rolling ? j.cis.some((ci) => !s.up(new Set([ci]))) : !s.up(new Set(j.cis)))).map((s) => s.id));
    const joint = new Set();
    let all = 0;
    let risk = 0;
    function visit(at, down) {
      const next = jobs[at];
      if (next) {
        for (const ids of next.rolling ? next.cis.map((id) => [id]) : [next.cis]) visit(at + 1, new Set([...down, ...ids]));
        return;
      }
      let cost = 0;
      let jointCost = 0;
      for (const [k, svc] of reference.entries()) if (!svc.up(down)) {
        cost += services[k].costPerHour;
        if (!planned.has(svc.id)) {
          joint.add(svc.id);
          jointCost += services[k].costPerHour;
        }
      }
      all = Math.max(all, cost);
      risk = Math.max(risk, jointCost);
    }
    visit(0, new Set());
    assert.equal(actual.rollingFallback, false);
    const observed = (events) => new Set(events.flatMap((e) => e.services.map((s) => s.id)));
    assert.deepEqual(observed(actual.alone), planned, 'planned case ' + i);
    assert.deepEqual(observed(actual.collisions), joint, 'joint case ' + i);
    assert.deepEqual([actual.totals.downtimeCost, actual.totals.costAtRisk], [all, risk], 'case ' + i);
  }
});

test('F16/F30/motor-3/7: new single faults, including shared hosts, replace internal group counts and paths', () => {
  const services = [
    service('redundant', { k: 1, of: [pool(1, 'a', 'b'), 'ci:c'] }),
    service('host', { k: 1, of: [{ all: ['ci:web1', 'ci:h1'] }, { all: ['ci:web2', 'ci:h1'] }, 'ci:h2'] }),
    service('inline', { all: [{ ...pool(1, 'a', 'b'), id: 'same' }, { ...pool(1, 'd', 'e'), id: 'same' }, 'ci:base'] }),
  ];
  const { perChange: { X } } = examine(services, [job('X', ['a', 'd', 'h2'])]);
  assert.equal(X.status, 'green');
  assert.deepEqual(X.lastPaths.map((p) => [p.services, p.items]), [[['host'], ['h1']], [['inline'], ['b', 'e']]]);
  assert.doesNotMatch(JSON.stringify(X.lastPaths), /group|same|inline\.0|base/);
});

test('F7/motor-6: group identical risks and cap both lists on a 999-of-1000 rolling farm', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => 'host-' + i);
  const services = Array.from({ length: 8 }, (_, i) => service('farm' + i, pool(999, ...ids)));
  const result = examine(services, [job('X', ids, true)]);
  assert.equal(result.rollingFallback, false);
  const notes = result.perChange.X.lastPaths;
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.equal(note.whileDown, 'host-0');
  assert.deepEqual([note.services.length, note.moreServices, note.items.length, note.moreItems], [5, 3, 5, 994]);
  assert.ok(Buffer.byteLength(JSON.stringify(notes)) < 1000);
});

test('motor-6: worst single phase maximizes new fatal items instead of taking the first or the union', () => {
  const both = service('shop', { all: [pool(1, 'a', 'b'), pool(2, 'c', 'd', 'e')] });
  const result = examine([both], [job('X', ['a', 'c', 'c'], true)]);
  const [note] = result.perChange.X.lastPaths;
  assert.equal(note.whileDown, 'c');
  assert.deepEqual(note.items, ['d', 'e']);
});

test('F8/motor-1: two nested farms and 22 series pairs stay exact with bounded work', () => {
  const ids = (letter) => Array.from({ length: 30 }, (_, i) => letter + i);
  const sites = service('shop', { k: 1, of: [pool(28, ...ids('a')), pool(28, ...ids('b'))] });
  const changes = Array.from({ length: 4 }, (_, i) => job('J' + i, [...ids('a'), ...ids('b')], true));
  const pairs = Array.from({ length: 22 }, (_, i) => ['a' + i, 'b' + i]);
  const work = pairs.map((pair, i) => job('J' + i, pair, true));
  const all = service('all', { k: 22, of: pairs.map((p) => pool(1, ...p)) });
  for (const [svc, jobs] of [[sites, changes], [all, work]]) {
    let ticks = 0;
    const result = examine([svc], jobs, { checkBudget() { if (++ticks > 300000) throw new Error('too much work'); } });
    assert.equal(result.rollingFallback, false);
    assert.equal(result.alone.length + result.collisions.length + result.exposures.length, 0);
  }
});

test('F8: exhaustion retries the span conservatively, marks the affected event and never authorizes a move', () => {
  const topology = { services: [service('shop', pool(1, 'a', 'b'))] };
  const changes = [job('X', ['a', 'b'], true, 120, 180)];
  const actual = analyze({ topology, changes, includeSlices: true, rollingBudget: rollingBudget(0) });
  assert.ok(actual.rollingFallback);
  assert.equal(actual.perChange.X.status, 'planned');
  assert.ok(actual.alone[0].rollingFallback);
  assert.ok(actual.alone[0].services[0].slices[0].rollingFallback);
  assert.deepEqual(actual.alone[0].services[0].cutSets, [['a', 'b']]);
  assert.ok(clipEvent(actual.alone[0], [[120 * M, 150 * M]]).rollingFallback);
  assert.equal(safeTransition(actual, actual), false);
  const plan = proposeReslot({ topology, changes, windows: [{ start: 60 * M, end: 240 * M }], rollingBudgetMs: 0 });
  assert.deepEqual(plan.moves, []);
  assert.ok(plan.rollingFallback);
  assert.ok(plan.truncated);
  assert.throws(() => analyze({ topology, changes, checkBudget() { throw new Error('external deadline'); } }), /external deadline/);
});

test('F6: replay the two consolidated destinations in their validated order, including the intermediate schedule', () => {
  const topology = { services: ['03', '625', '025', '102'].map((ids, i) => service('s' + i, pool(1, ...ids), i + 1)) };
  const changes = [['5', 240, 270], ['302', 300, 390], ['0', 150, 180], ['23', 180, 270], ['61', 300, 390],
    ['4', 180, 270], ['651', 120, 150], ['5', 180, 270]].map(([ids, start, end], i) => job('J' + i, [...ids], false, start, end));
  const input = { topology, changes, bufferMin: 0, windows: [{ start: 120 * M, end: 420 * M }] };
  const plan = proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, m.to.start / M]), [['J3', 300], ['J4', 210]]);
  let current = analyze(input);
  for (const m of plan.moves) {
    Object.assign(changes.find((c) => c.key === m.key), m.to);
    const after = analyze(input);
    assert.ok(safeTransition(current, after), m.key);
    current = after;
  }
  assert.equal(current.totals.collisions, 0);
  assert.equal(current.totals.exposures, plan.after.exposures);
});

test('motor-4/8: prefer the exposure-free prefix even when the short search runs on a slower clock', (t) => {
  const topology = { services: [
    service('S0', { k: 2, of: ['ci:d', pool(1, 'f', 'e'), pool(1, 'd', 'b')] }),
    service('S1', { k: 1, of: [{ all: ['ci:c', 'ci:c'] }, pool(1, 'c', 'f', 'a')] }),
  ] };
  const changes = [{ ...job('J0', ['e'], false, 180, 210), bufferMin: 15 },
    { ...job('J1', ['a'], true, 60, 90), pinned: true, bufferMin: 15 }, job('J2', ['f'], true, 90, 150),
    job('J3', ['c', 'f'], true, 210, 270), job('J4', ['d'], true, 120, 180)];
  const windows = [{ start: 60 * M, end: 360 * M }, { start: 600 * M, end: 900 * M },
    { type: 'freeze', start: 690 * M, end: 880 * M }];
  const input = { topology, changes, windows, bufferMin: 0 };
  const first = proposeReslot(input);
  assert.deepEqual(first.moves.map((m) => [m.key, m.to.start / M]), [['J3', 300], ['J2', 240]]);
  let reads = 0;
  t.mock.method(Date, 'now', () => ++reads > 25 ? 2500 : 0);
  assert.deepEqual(proposeReslot(input), first);
  assert.ok(reads > 25);
  Object.assign(changes[3], first.moves[0].to);
  assert.deepEqual(analyze(input).exposures.map((e) => e.id).sort(), ['exposure:J1+J2', 'exposure:J2+J4']);
});
