import test from 'node:test';
import assert from 'node:assert/strict';
import E from '../../src/engine/index.js';
import { compileReference, minimalJoint } from '../../bench/bruteforce.js';
import { mulberry32 } from '../../src/engine/generator.js';
import { whatIf } from '../../src/engine/extras.js';

const M = 60000;
const night = Date.UTC(2027, 0, 2, 5);
const job = (key, cis, start, duration) => ({ key, cis, start: night + start * M, end: night + (start + duration) * M });
function rackJobs() {
  const ids = Array.from({ length: 8 }, (_, i) => 'web-' + (i + 1));
  const topology = { services: [{ id: 'shop', name: 'Shop', structure: { k: 1, of: ids.map((id) => 'ci:' + id) } }] };
  const changes = [job('Rack1', ids.slice(0, 4), 0, 60), job('Rack2', ids.slice(4), 0, 60),
    ...[0, 1, 2, 4, 5, 6].map((i) => job(ids[i], [ids[i]], 0, 60))];
  return { topology, changes };
}

test('adding an eighth job cannot implicate a patch entirely covered by required rack jobs', () => {
  const input = rackJobs();
  for (const n of [7, 8]) {
    const changes = input.changes.slice(0, n);
    const result = E.analyze({ ...input, changes });
    assert.deepEqual(result.collisions[0].changes, ['Rack1', 'Rack2']);
    assert.equal(result.perChange['web-5'].status, 'green');
    assert.equal(result.collisions[0].services[0].minutes, 90);
    assert.deepEqual(whatIf({ ...input, changes, candidate: changes[5] }).collisions, []);
  }
});

test('a patch can be in an alternative cause even if removing it leaves the service down', () => {
  const input = rackJobs();
  input.changes.push(job('web-8', ['web-8'], 0, 60));
  const result = E.analyze(input);
  assert.equal(result.perChange['web-5'].status, 'red');
  assert.equal(result.perChange['web-1'].status, 'green');
  assert.equal(result.collisions[0].services[0].minutes, 90);
});

test('one patch per server on a large flat pool has a direct witness for every patch', () => {
  const ids = Array.from({ length: 40 }, (_, i) => 'node-' + i);
  const topology = { services: [{ id: 's', name: 'Shop', structure: { k: 29, of: ids.map((id) => 'ci:' + id) } }] };
  const changes = ids.map((id) => job(id, [id], 0, 60));
  const result = E.analyze({ topology, changes, includeSlices: true });
  for (const c of changes) {
    assert.equal(result.perChange[c.key].status, 'red');
    assert.ok(result.perChange[c.key].partners.length >= 11);
  }
});

test('a bounded attribution leaves service minutes intact and warns without an outage headline', () => {
  // Both end pairs are easy to find. Witnessing the other branch
  // requires every one of the 24 intervening patches.
  const middle = Array.from({ length: 24 }, (_, i) => 'node-' + i);
  const pool = (ids) => ({ k: 1, of: ids.map((id) => 'ci:' + id) });
  const structure = { all: [pool(['a', 'b']), pool(middle), pool(['y', 'z'])] };
  const topology = { services: [{ id: 's', name: 'Shop', structure }] };
  const changes = ['a', 'b', ...middle, 'y', 'z'].map((id) => job(id, [id], 0, 60));
  const result = E.analyze({ topology, changes, includeSlices: true });
  const possible = changes.find((c) => result.perChange[c.key].mayContribute);
  assert.ok(possible);
  const pc = result.perChange[possible.key];
  assert.equal(pc.status, 'unchecked');
  assert.deepEqual(pc.partners, []);
  const [event] = result.collisions;
  assert.deepEqual(pc.collisions, [event.id]);
  assert.equal(event.services[0].minutes, 90);
  assert.ok(E.clipEvent(event, [[night, night + M]], night, possible.key));
  const [warning] = whatIf({ topology, changes, candidate: possible }).collisions;
  assert.equal(warning.conservative, true);
  assert.deepEqual(warning.with, []);
});

test('membership and fixed-phase witnesses match independent enumeration above seven jobs', () => {
  let checks = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const rand = mulberry32(80000 + seed);
    const ids = [...'abcdefgh'];
    const leaf = () => ids[Math.floor(rand() * ids.length)];
    const pool = (k, items) => ({ k, of: [...items].map((id) => 'ci:' + id) });
    const structure = seed % 2 ? pool(1 + seed % 4, ids) : { k: 1, of: [pool(2, 'abcde'), pool(1, 'defgh')] };
    const topology = { services: [{ id: 's', name: 'S', structure }] };
    const changes = ids.map((id, i) => ({
      ...job('J' + i, rand() < 0.5 ? [id, leaf()] : [id], 0, 60), rolling: i < 2,
    }));
    const [service] = compileReference(topology);
    const result = E.analyze({ topology, changes, includeSlices: true });
    const expected = new Set();
    for (let mask = 1; mask < 256; mask++) {
      const subset = changes.filter((_, i) => mask & (1 << i));
      if (minimalJoint(service, subset)) for (const c of subset) expected.add(c.key);
    }
    for (const c of changes) {
      assert.ok(!result.perChange[c.key].mayContribute);
      assert.equal(result.perChange[c.key].status === 'red', expected.has(c.key), seed + ' ' + c.key);
      checks++;
    }
    const [slice] = result.collisions[0].services[0].slices;
    for (const [i, keys] of slice.alternatives.entries()) {
      const subset = changes.filter((c) => keys.includes(c.key)).map((c) =>
        c.rolling ? { ...c, rolling: false, cis: [slice.witnesses[i][c.key]] } : c);
      assert.ok(minimalJoint(service, subset), seed + ' ' + keys.join('+'));
    }
  }
  assert.equal(checks, 1200);
});
