'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateCompany } = require('../src/engine/generator.js');
const { analyze, compileServices } = require('../src/engine/index.js');

const SEEDS = Array.from({ length: 64 }, (_, i) => i + 1);

function integerIn(value, min, max) {
  assert.ok(Number.isInteger(value) && value >= min && value <= max, value + ' outside ' + min + '..' + max);
}

function ids(items, key = 'id') {
  const unique = new Set(items.map((item) => item[key]));
  assert.equal(unique.size, items.length, 'duplicate ' + key);
  assert.ok([...unique].every((id) => typeof id === 'string' && id.length));
  return unique;
}

function checkTopology({ topology, changes }) {
  const known = ids(topology.cis);
  ids(topology.groups);
  ids(topology.services);
  assert.deepEqual(new Set(topology.cis.map((ci) => ci.dc)), new Set(['DC1', 'DC2']));
  const shapes = new Set();
  for (const group of topology.groups) {
    const paths = group.of[0].all !== undefined;
    shapes.add(paths ? 'paths' : group.k + '/' + group.of.length);
    if (paths) {
      assert.equal(group.k, 1);
      assert.equal(group.of.length, 2);
      for (const member of group.of) {
        assert.equal(member.all.length, 2);
        const pair = member.all.map((ref) => topology.cis.find((ci) => 'ci:' + ci.id === ref));
        assert.equal(pair[0].dc, pair[1].dc);
        assert.deepEqual(pair.map((ci) => ci.type), ['Database', 'Storage array']);
      }
    }
  }
  assert.deepEqual(shapes, new Set(['1/2', '2/3', '2/4', 'paths']));
  const services = compileServices(topology);
  assert.deepEqual(new Set(services.flatMap((s) => [...s.cis])), known, 'all and only declared CIs are reachable');
  for (const svc of services) {
    assert.ok(svc.structure.all.length >= 3);
    integerIn(svc.users, 300, 120000);
    integerIn(svc.costPerHour, 1500, 65000);
  }
  for (const change of changes) {
    assert.ok(change.summary && change.cis.length && change.cis.every((ci) => known.has(ci)));
  }
}

function checkSchedule({ changes, windows, planted }, step) {
  ids(windows);
  const refs = ids(changes, 'ref');
  for (const item of [...windows, ...changes]) {
    integerIn(item.day, 0, 6);
    integerIn(item.startHour * 60 / step, 0, 24 * 60 / step - 1);
    assert.ok(item.startHour * 60 + item.durationMin <= 24 * 60);
    assert.ok(!('start' in item) && !('end' in item), 'expected local time');
  }
  const end = (item) => item.startHour * 60 + item.durationMin;
  for (const c of changes) {
    integerIn(c.durationMin / step, 1, 180 / step);
    assert.ok(windows.some((w) => w.type === 'maintenance' && c.day === w.day
      && c.startHour >= w.startHour && end(c) + 30 <= end(w)));
    for (const other of changes) {
      if (other === c || other.day !== c.day || !c.cis.some((ci) => other.cis.includes(ci))) continue;
      assert.ok(end(c) + 30 <= other.startHour * 60 || end(other) + 30 <= c.startHour * 60);
    }
  }
  integerIn(planted.collisions.length, 2, 4);
  assert.equal(planted.exposures.length, 1);
  for (const keys of [...planted.collisions, ...planted.exposures]) {
    integerIn(keys.length, 2, 3);
    assert.ok(keys.every((key) => refs.has(key)));
  }
}

test('generator repeats a seed independently of call order and caller mutations', () => {
  const original = generateCompany(0);
  const copy = generateCompany(0);
  assert.deepEqual(original, copy);
  copy.topology.groups[0].of.pop();
  copy.changes[0].cis.length = 0;
  assert.notDeepEqual(generateCompany(1), original);
  assert.deepEqual(generateCompany(0), original);
  assert.throws(() => generateCompany(NaN), TypeError);
  assert.throws(() => generateCompany(1, { changeCount: 19 }), RangeError);
});

test('ordinary maps resolve all references, cover both sites and respect size and schedule bounds', () => {
  for (const seed of SEEDS) {
    const company = generateCompany(seed);
    integerIn(company.topology.cis.length, 30, 80);
    integerIn(company.topology.groups.length, 10, 25);
    integerIn(company.topology.services.length, 6, 10);
    integerIn(company.changes.length, 20, 40);
    checkTopology(company);
    checkSchedule(company, 15);
  }
});

test('scaled workload retains valid references and a half-hour grid at every requested size', () => {
  for (const changeCount of [25, 100, 250]) {
    const options = { scaled: true, changeCount };
    const company = generateCompany(20001, options);
    assert.deepEqual(generateCompany(20001, options), company);
    assert.equal(company.changes.length, changeCount);
    assert.equal(company.topology.services.length, 32);
    integerIn(company.topology.cis.length, 168, 232);
    checkTopology(company);
    checkSchedule(company, 30);
  }
});

test('analyze finds joint outages in most seeds and distinguishes harmless overlaps, exposure and planned work', () => {
  let found = 0;
  for (const seed of SEEDS) {
    const { topology, changes, planted } = generateCompany(seed);
    const jobs = changes.map((c) => {
      const start = Date.UTC(2027, 0, 2 + c.day, 5, c.startHour * 60);
      return { ...c, key: c.ref, start, end: start + c.durationMin * 60000 };
    });
    const result = analyze({ topology, changes: jobs, bufferMin: 30 });
    if (result.collisions.length) found += 1;
    // Merging a continuous outage can add partners to the event. A planted
    // cause should still appear among its individual explanations.
    const causes = result.collisions.flatMap((event) => event.alternatives.map((keys) => keys.join()));
    for (const keys of planted.collisions) {
      assert.ok(causes.includes(keys.slice().sort().join()), 'missing cause at seed ' + seed + ' for ' + keys);
    }
    const expected = planted.exposures[0].slice().sort();
    assert.ok(result.exposures.some((event) => event.changes.join() === expected.join()));
    assert.equal(result.alone.length, 1);
    assert.ok(result.naive.some((warning) => warning.changes.every((key) => result.perChange[key].status === 'green')));
  }
  assert.ok(found > SEEDS.length / 2, 'joint outages found in ' + found + ' of ' + SEEDS.length);
});
