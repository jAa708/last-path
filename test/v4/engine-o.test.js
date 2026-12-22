'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../../src/engine');
const demo = require('../../src/engine/demo');
const { importMap, whatIf } = require('../../src/engine/extras');

const min = 60_000;
const service = (id, ids) => ({ id, name: id, structure: { k: 1, of: [...ids].map((ci) => 'ci:' + ci) } });
const topology = {
  cis: [...'abcdefxyz'].map((id) => ({ id })),
  groups: [{ id: 'unused', name: 'Unused pair', k: 1, of: ['ci:y', 'ci:z'] }],
  services: [service('Shop', 'ab'), service('Mail', 'cd'), service('Login', 'efx')],
};
const job = (key, cis, start = 30, end = 60) => ({ key, cis: [...cis], start: start * min, end: end * min });
const freeze = { id: 'hold', name: 'Month close', type: 'freeze', start: 75 * min, end: 90 * min };

test('A freeze includes rollback but leaves touching endpoints and unrelated work alone', () => {
  const changes = [
    job('A', 'a'), { ...job('B', 'c'), bufferMin: 15 }, job('C', 'd', 90, 120), job('D', 'e', 75, 80),
  ];
  const r = engine.analyze({ topology, changes, windows: [freeze] });
  assert.deepEqual(changes.map((c) => r.perChange[c.key].status), ['freeze', 'green', 'green', 'freeze']);
  assert.deepEqual(r.perChange.A.freeze, freeze);
  assert.equal(r.perChange.B.freeze, undefined);
  assert.deepEqual(r.totals, engine.analyze({ topology, changes }).totals);
});

test('Stronger findings keep their verdict and the overlapping freeze', () => {
  const changes = [job('A', 'a'), job('B', 'b'), job('C', 'cd'), job('D', 'e'), job('E', 'f'),
    job('F', 'y'), job('G', '?')];
  const { perChange } = engine.analyze({ topology, changes, windows: [freeze] });
  assert.deepEqual(changes.map((c) => perChange[c.key].status),
    ['red', 'red', 'planned', 'amber', 'amber', 'unchecked', 'unchecked']);
  for (const c of changes) assert.equal(perChange[c.key].freeze.id, freeze.id);
});

test('Items in unused groups are unlinked, distinct from unknown items, even in mixed work', () => {
  const A = job('A', 'y');
  const B = job('B', 'az?');
  const C = job('C', 'c');
  const { perChange } = engine.analyze({ topology, changes: [A, B, C] });
  assert.equal(perChange.A.status, 'unchecked');
  assert.deepEqual(perChange.A.unlinkedCis, ['y']);
  assert.equal(perChange.A.unknownCis, undefined);
  assert.equal(perChange.B.status, 'unchecked');
  assert.deepEqual(perChange.B.unlinkedCis, ['z']);
  assert.deepEqual(perChange.B.unknownCis, ['?']);
  assert.equal(perChange.C.status, 'green');
  const preview = whatIf({ topology, candidate: A });
  assert.deepEqual(preview.unlinkedCis, ['y']);
  assert.equal(preview.aloneSafe, null);
  const risk = engine.analyze({ topology, changes: [B, job('D', 'b')] });
  assert.equal(risk.perChange.B.status, 'red');
  assert.deepEqual(risk.perChange.B.unlinkedCis, ['z']);
});

const sat = Date.UTC(2026, 11, 26, 5);
const example = () => ({
  topology: demo.topology(), changes: demo.changes(sat).map((c) => ({ ...c, key: c.ref })),
  windows: demo.windows(sat), now: sat - 1440 * min, bufferMin: 30, timeZone: 'America/Bogota',
});

test('The demo fits including rollback, with 38 overlaps, 3 outages, 1 exposure and six moves to zero', () => {
  const input = example();
  const core = input.changes.find((c) => c.cis.includes('core-sw-2'));
  assert.deepEqual([core.start, core.end], [sat + 285 * min, sat + 330 * min]);
  for (const c of input.changes) {
    assert.ok(input.windows.some((w) => w.type === 'maintenance' && w.start <= c.start &&
      engine.changeEnd(c, input.bufferMin) <= w.end), c.key);
  }
  const r = engine.analyze(input);
  assert.deepEqual([r.naiveCount, r.totals.collisions, r.totals.exposures, r.totals.costAtRisk], [38, 3, 1, 101700]);
  const plan = engine.proposeReslot(input);
  assert.deepEqual([plan.moves.length, plan.after.collisions, plan.after.exposures, plan.after.costAtRisk], [6, 0, 0, 0]);
  const moved = input.changes.map((c) => ({ ...c, ...plan.moves.find((m) => m.key === c.key)?.to }));
  assert.equal(engine.analyze({ ...input, changes: moved }).naiveCount, 25);
  assert.equal(plan.after.noSpareServices, 8);
  const first = plan.moves.find((m) => m.key === 'D03');
  assert.equal(first.partial, true, 'the first write alone still leaves a risk');
  assert.equal(first.clearsInPlan, true);
  assert.match(first.reason, /full plan clears this risk/i);
  assert.doesNotMatch(first.reason, /risk remains/);
});

test('In the original demo no start for the core switch alone preserves 38 pairs inside maintenance', () => {
  const input = example();
  const changes = input.changes.map((c) => {
    const shift = ({ D11: 30, D13: -15, D17: 30 })[c.key] || 0;
    return { ...c, start: c.start + shift * min, end: c.end + shift * min };
  });
  const core = changes.find((c) => c.ref === 'D22');
  const others = changes.filter((c) => c !== core);
  assert.equal(engine.analyze({ ...input, changes }).naiveCount, 42);
  const fixed = engine.analyze({ ...input, changes: others }).naiveCount;
  // The core switch serves all demo services. Count its planned overlaps
  // with the other jobs at each legal minute, reserving rollback at the end.
  const ranges = input.windows.filter((w) => w.type === 'maintenance').map((w) => {
    const counts = [];
    for (let start = w.start; start + 75 * min <= w.end; start += min) {
      counts.push(fixed + others.filter((c) => c.start < start + 45 * min && start < c.end).length);
    }
    return [counts.length, Math.min(...counts), Math.max(...counts)];
  });
  assert.deepEqual(ranges, [[286, 40, 46], [286, 35, 36], [166, 35, 36], [166, 35, 36]]);
});

test('Single-job spare counts use distinct service IDs before the five-name display limit', () => {
  const services = Array.from({ length: 7 }, (_, i) => ({ ...service('s' + i, 'ab'), name: 'Shared name' }));
  services.push(service('retired', 'cd'), service('extra', 'efx'));
  const changes = [job('old', 'c', 0, 5), job('A', 'a'), job('B', 'a', 100, 120), job('C', 'e')];
  const input = { topology: { services }, changes, now: 10 * min, bufferMin: 0, windows: [] };
  const plan = engine.proposeReslot(input);
  assert.equal(plan.after.noSpareServices, 7);
  assert.equal(plan.before.noSpareServices, 7);
  assert.equal(engine.proposeReslot({ ...input, changes: [changes[3]] }).after.noSpareServices, 0);
  assert.equal(engine.proposeReslot({ ...input, budgetMs: 0 }).after.noSpareServices, null);
  assert.equal(engine.proposeReslot({ ...input, changes: [{ ...job('X', 'ab'), rolling: true }],
    rollingBudgetMs: 0 }).after.noSpareServices, null);
});

test('A partial move can clear its own service even if another service with the same name stays down', () => {
  const services = [service('shop', 'ab'), service('mail', 'cd')].map((s) => ({ ...s, name: 'Shared name' }));
  const changes = ['a', 'b'].map((key) => ({ ...job(key, key, 120, 480), downtimeMin: 20 }));
  for (const key of ['c', 'd']) changes.push({ ...job(key, key, 120, 180), pinned: true });
  const plan = engine.proposeReslot({ topology: { services }, changes, bufferMin: 0,
    windows: [{ name: 'Night', start: 120 * min, end: 480 * min }] });
  assert.equal(plan.after.collisions, 1);
  assert.deepEqual(plan.unsolved, ['collision:c+d']);
  assert.equal(plan.moves[0].partial, true);
  assert.equal(plan.moves[0].clearsInPlan, true);
  assert.match(plan.moves[0].reason, /full plan clears this risk/i);
});

test('Equipment headers get actionable help without overriding a valid or malformed map', () => {
  const message = 'This looks like a list of equipment. Last Path also needs to know which items can replace each other. Start from the template with one service, or ask CAB Prep or your coding agent to draft the map from this list.';
  for (const header of ['Name,CI ID,Class,Type,Location', '\ufeff"CI_ID","NAME","Type"', 'Name,Type,Location',
    'CI ID,Class', 'Name;Type;Location', 'Name\tClass\tLocation', 'ID,Name,Type,Class']) {
    const result = importMap(header + '\nserver-a,123,Server,Physical,London');
    assert.equal(result.ok, false);
    assert.deepEqual(result.report.errors, [message], header);
  }
  assert.deepEqual(importMap('ID,Name,Type,Class').report.errors, [message]);
  assert.ok(importMap('Name,ID,Type,Location\nShop,s,service,\nA,a,ci,\na,s,depends,').ok);
  assert.match(importMap('type,id,name,extra\nwidget,t,T,').report.errors[0], /unknown row type/);
  assert.match(importMap('abc,def\n1,2').report.errors[0], /first line/);
});
