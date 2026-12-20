'use strict';
// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine/index.js');
const demo = require('../src/engine/demo.js');

const S = (s) => JSON.stringify(s);
const H = 3600 * 1000;

test('series: every CI is its own cut set', () => {
  assert.equal(S(E.cutSets({ all: ['ci:a', 'ci:b'] })), S([['a'], ['b']]));
});

test('1-of-2: the pair is the only cut set', () => {
  assert.equal(S(E.cutSets({ k: 1, of: ['ci:a', 'ci:b'] })), S([['a', 'b']]));
});

test('2-of-3: any two members', () => {
  assert.equal(S(E.cutSets({ k: 2, of: ['ci:a', 'ci:b', 'ci:c'] })), S([['a', 'b'], ['a', 'c'], ['b', 'c']]));
});

test('two paths sharing a SAN: the SAN alone is a single point of failure', () => {
  const s = { k: 1, of: [{ all: ['ci:db1', 'ci:san'] }, { all: ['ci:db2', 'ci:san'] }] };
  assert.equal(S(E.cutSets(s)), S([['san'], ['db1', 'db2']]));
});

test('primary/replica on separate SANs: four cross pairs', () => {
  const s = { k: 1, of: [{ all: ['ci:db1', 'ci:sanA'] }, { all: ['ci:db2', 'ci:sanB'] }] };
  assert.equal(S(E.cutSets(s)), S([['db1', 'db2'], ['db1', 'sanB'], ['db2', 'sanA'], ['sanA', 'sanB']]));
});

test('2-of-4 web farm: triples only', () => {
  const cuts = E.cutSets({ k: 2, of: ['ci:w1', 'ci:w2', 'ci:w3', 'ci:w4'] });
  assert.equal(cuts.length, 4);
  assert.ok(cuts.every((c) => c.length === 3));
});

test('cut sets agree with direct evaluation on every outage pattern of the demo payroll structure', () => {
  const services = E.compileServices(demo.topology());
  for (const svc of services.filter((s) => ['payroll', 'login', 'warehouse'].includes(s.id))) {
    const cis = [...svc.cis];
    // every subset of up to 3 CIs
    const subsets = [[]];
    for (let size = 1; size <= 3; size += 1) subsets.push(...E.combinations(cis, size));
    for (const sub of subsets) {
      const down = new Set(sub);
      const byCuts = svc.cuts.some((c) => c.every((x) => down.has(x)));
      assert.equal(!E.isUp(svc.structure, down), byCuts, `${svc.id} down=${sub.join(',')}`);
    }
  }
});

test('minimal covers', () => {
  const ch = [{ key: 'A', cis: ['x'] }, { key: 'B', cis: ['y'] }, { key: 'C', cis: ['x', 'y'] }];
  assert.equal(S(E.minimalCovers(['x', 'y'], ch)), S([['C'], ['A', 'B']]));
});

function demoChanges() {
  const sat = Date.UTC(2027, 0, 2, 5, 0); // a Saturday 00:00 in UTC-5
  return demo.changes(sat).map((c) => ({ ...c, key: c.ref }));
}

test('demo: exactly the planted red collisions, amber exposure and planned outage', () => {
  const res = E.analyze({ topology: demo.topology(), changes: demoChanges(), bufferMin: 30 });
  const reds = res.collisions.map((c) => c.changes.join('+')).sort();
  assert.deepEqual(reds, ['D01+D02', 'D03+D04', 'D05+D06+D07']);
  const pay = res.collisions.find((c) => c.changes.join('+') === 'D01+D02');
  assert.deepEqual(pay.services.map((s) => s.id), ['payroll']);
  const sso = res.collisions.find((c) => c.changes.join('+') === 'D03+D04');
  assert.deepEqual(sso.services.map((s) => s.id).sort(), ['hr', 'login']);
  const web = res.collisions.find((c) => c.changes.join('+') === 'D05+D06+D07');
  assert.deepEqual(web.services.map((s) => s.id), ['store']);
  assert.deepEqual(res.exposures.map((e) => e.changes.join('+')), ['D08+D09']);
  assert.deepEqual(res.alone.map((e) => e.changes.join('+')), ['D23']);
  assert.ok(res.naiveCount >= 20, `naive overlap warnings: ${res.naiveCount}`);
  assert.equal(res.perChange.D10.status, 'green');
  assert.equal(res.perChange.D01.status, 'red');
  assert.equal(res.perChange.D08.status, 'amber');
});

test('demo: re-slot clears every collision within the allowed windows', () => {
  const sat = Date.UTC(2027, 0, 2, 5, 0);
  const plan = E.proposeReslot({ topology: demo.topology(), changes: demoChanges(), windows: demo.windows(sat), bufferMin: 30, now: sat - 24 * H });
  assert.equal(plan.before.collisions, 3);
  assert.equal(plan.after.collisions, 0);
  assert.ok(plan.moves.length >= 3 && plan.moves.length <= 4, `moves: ${plan.moves.length}`);
  const freeze = demo.windows(sat).find((w) => w.type === 'freeze');
  for (const m of plan.moves) assert.ok(!(m.to.start < freeze.end && freeze.start < m.to.end), 'move lands in the freeze');
});

test('what-if: making the web farm 1-of-4 removes the triple collision', () => {
  const topo = demo.topology();
  topo.groups.find((g) => g.id === 'g-web').k = 1;
  const res = E.analyze({ topology: topo, changes: demoChanges(), bufferMin: 30 });
  assert.ok(!res.collisions.some((c) => c.changes.join('+') === 'D05+D06+D07'));
});

test('a new change on SAN-B during the SAN-A firmware takes several services down', () => {
  const ch = demoChanges();
  const sanA = ch.find((c) => c.key === 'D02');
  ch.push({ key: 'NEW', summary: 'SAN-B controller swap', cis: ['san-b'], start: sanA.start, end: sanA.end });
  const res = E.analyze({ topology: demo.topology(), changes: ch, bufferMin: 30 });
  const hit = res.collisions.find((c) => c.changes.join('+') === 'D02+NEW');
  assert.ok(hit, 'SAN-A + SAN-B collision expected');
  assert.deepEqual(hit.services.map((s) => s.id).sort(), ['payments', 'payroll', 'reporting', 'store', 'warehouse'].filter((x) => x !== 'reporting').sort());
});

test('suggested groups from names', () => {
  const g = E.suggestGroups([{ id: 'db-node-1' }, { id: 'db-node-2' }, { id: 'solo' }]);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].of, ['ci:db-node-1', 'ci:db-node-2']);
});
