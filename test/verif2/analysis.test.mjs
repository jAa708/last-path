import assert from 'node:assert/strict';
import { test } from 'node:test';
import engine from '../../src/engine/index.js';
import extras from '../../src/engine/extras.js';

const minute = 60_000;
const job = (key, ci, start = 60, end = 120) => ({ key, cis: [ci], start: start * minute, end: end * minute });

test('W9 — a fact reports two changed verdicts under planned downtime without pricing it twice', () => {
  const topology = {
    cis: ['a', 'b', 'c', 'sole'].map((id) => ({ id })),
    groups: [{ id: 'nodes', name: 'Nodes', k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }],
    services: [{ id: 'shop', name: 'Shop', structure: { all: ['ci:sole', 'grp:nodes'] }, costPerHour: 600 }],
  };
  const changes = [job('A', 'a'), job('B', 'b'), job('C', 'sole')];
  const stricter = { ...topology, groups: [{ ...topology.groups[0], k: 2 }] };
  const baseline = engine.analyze({ topology, changes, now: 0 });
  const variant = engine.analyze({ topology: stricter, changes, now: 0 });
  assert.deepEqual(Object.values(baseline.perChange).map((row) => row.status), ['green', 'green', 'planned']);
  assert.deepEqual(Object.values(variant.perChange).map((row) => row.status), ['red', 'red', 'planned']);
  assert.equal(baseline.totals.downtimeCost, 900);
  assert.equal(variant.totals.downtimeCost, 900);
  assert.equal(variant.coveredCollisions.length, 1);
  const { facts, truncated } = extras.sensitivity({ topology, changes, now: 0 });
  assert.equal(truncated, false);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0].services, ['Shop']);
  assert.deepEqual(facts[0].delta, { outages: 0, exposures: 0, costAtRisk: 0 });
  assert.match(facts[0].sentence, /joint cause.*planned downtime.*Shop.*2 changes get different verdicts/i);
  const reverse = extras.sensitivity({ topology: stricter, changes, now: 0 }).facts.find((f) => f.variantK === 1);
  assert.match(reverse.sentence, /joint cause.*planned downtime.*Shop.*2 changes get different verdicts/i);
  assert.deepEqual(extras.sensitivity({ topology, changes, now: 150 * minute }).facts, []);
});

test('W9 — covered causes matter even when the same jobs were already red on another service', () => {
  const topology = {
    cis: ['a', 'b', 'c', 'sole'].map((id) => ({ id })),
    groups: [{ id: 'nodes', name: 'Nodes', k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }],
    services: [
      { id: 'shop', name: 'Shop', structure: { all: ['ci:sole', 'grp:nodes'] } },
      { id: 'mail', name: 'Mail', structure: { k: 1, of: ['ci:a', 'ci:b'] } },
    ],
  };
  const changes = [job('A', 'a'), job('B', 'b'), job('C', 'sole')];
  const [fact] = extras.sensitivity({ topology, changes, now: 0 }).facts;
  assert.deepEqual(fact.services, ['Shop']);
  assert.match(fact.sentence, /joint cause.*planned downtime/i);
  assert.doesNotMatch(fact.sentence, /different verdicts|Mail/);
});

test('W9 — a hand-off changes a live verdict without changing the merged event or its price', () => {
  const topology = {
    cis: [...'abcdx'].map((id) => ({ id })),
    groups: [{ id: 'nodes', name: 'Nodes', k: 1, of: ['ci:a', 'ci:c', 'ci:x'] }],
    services: [{ id: 'shop', name: 'Shop', structure: { all: [
      { k: 1, of: ['ci:a', 'ci:b'] }, { k: 1, of: ['ci:c', 'ci:d'] }, 'grp:nodes',
    ] } }],
  };
  const opts = { changes: [job('A', 'a'), job('B', 'b', 60, 90), job('C', 'c'), job('D', 'd')], now: 90 * minute, bufferMin: 0 };
  const before = engine.analyze({ topology, ...opts });
  const after = engine.analyze({ topology: { ...topology, groups: [{ ...topology.groups[0], k: 2 }] }, ...opts });
  assert.equal(before.collisions[0].id, after.collisions[0].id);
  assert.deepEqual(before.collisions[0].services[0].intervals, after.collisions[0].services[0].intervals);
  assert.deepEqual([before.perChange.A.status, after.perChange.A.status], ['green', 'red']);
  const [fact] = extras.sensitivity({ topology, ...opts }).facts;
  assert.deepEqual(fact.services, ['Shop']);
  assert.match(fact.sentence, /1 change gets a different verdict on Shop/);
  assert.doesNotMatch(fact.sentence, /planned downtime/);
});

test('W9 — a covered cause confined to a finished slice cannot change a live fact', () => {
  const topology = {
    cis: [...'pacdx'].map((id) => ({ id })),
    groups: [{ id: 'g', name: 'Nodes', k: 1, of: ['ci:a', 'ci:c', 'ci:x'] }],
    services: [{ id: 's', name: 'Shop', structure: { all: [
      'ci:p', { k: 1, of: ['ci:c', 'ci:d'] }, 'grp:g',
    ] } }],
  };
  const changes = [job('P', 'p', 0), job('A', 'a', 0, 60), job('C', 'c', 0), job('D', 'd', 0)];
  assert.equal(extras.sensitivity({ topology, changes, bufferMin: 0, now: 0 }).facts.length, 1);
  assert.deepEqual(extras.sensitivity({ topology, changes, bufferMin: 0, now: 90 * minute }).facts, []);
});

test('bounded cause lists preserve exact service downtime and exclude redundant participants', () => {
  const cis = [...'abcdefgx'].map((id) => ({ id }));
  const structure = { k: 1, of: [...'abcdefg'].map((ci) => `ci:${ci}`).concat({ all: ['ci:a', 'ci:x'] }) };
  const topology = { cis, groups: [], services: [{ id: 'shop', structure }] };
  const changes = [...'abcdefgx'].map((ci) => job(ci.toUpperCase(), ci));
  const result = engine.analyze({ topology, changes, now: 0 });
  assert.equal(result.collisions[0].services[0].minutes, 90);
  assert.equal(result.perChange.X.status, 'green');
  assert.deepEqual(result.perChange.X.collisions, []);
  assert.equal(result.collisions[0].alternativesComplete, false);

  // Because the path ci:a must also be down, the path requiring both a and x
  // is redundant in the logical expression. No minimal outage set needs X.
  const simplified = { k: 1, of: [...'abcdefg'].map((ci) => `ci:${ci}`) };
  const exactTopology = { ...topology, services: [{ id: 'shop', structure: simplified }] };
  const exact = engine.analyze({ topology: exactTopology, changes, now: 0 });
  assert.equal(exact.collisions[0].services[0].minutes, 90);
  // The simplified service no longer has a dependency on X.
  assert.deepEqual(exact.perChange.X.collisions, []);
  assert.deepEqual(exact.perChange.X.unlinkedCis, ['x']);
  assert.equal(exact.perChange.X.status, 'unchecked');
});
