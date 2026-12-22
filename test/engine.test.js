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
      const byCuts = E.cutSets(svc.structure).some((c) => c.every((x) => down.has(x)));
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
  assert.deepEqual(sso.services.map((s) => s.minutes), [70, 70]); // 40 declared + 30 rollback
  assert.equal(sso.end - sso.start, 360 * 60000); // Any time in the full booking and buffer is still at risk.
  assert.equal(sso.unfixedMinutes, 70);
  assert.ok(demoChanges().every((c) => !Object.hasOwn(c, 'preferExact')));
  const web = res.collisions.find((c) => c.changes.join('+') === 'D05+D06+D07');
  assert.deepEqual(web.services.map((s) => s.id), ['store']);
  assert.deepEqual(res.exposures.map((e) => e.changes.join('+')), ['D08+D09']);
  assert.deepEqual(res.alone.map((e) => e.changes.join('+')), ['D23']);
  assert.equal(res.naiveCount, 38);
  assert.equal(res.perChange.D10.status, 'green');
  assert.equal(res.perChange.D01.status, 'red');
  assert.equal(res.perChange.D08.status, 'amber');
});

test('demo: re-slot clears every collision within the allowed windows', () => {
  const sat = Date.UTC(2027, 0, 2, 5, 0);
  const plan = E.proposeReslot({ topology: demo.topology(), changes: demoChanges(), windows: demo.windows(sat), bufferMin: 30, now: sat - 24 * H });
  assert.equal(plan.before.collisions, 3);
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.moves.length, 6);
  assert.equal(plan.moves.filter((m) => m.kind === 'outage').length, 2);
  assert.equal(plan.moves.filter((m) => m.kind === 'redundancy').length, 2);
  const exact = plan.moves.filter((m) => m.kind === 'exact');
  assert.deepEqual(exact.map((m) => m.key), ['D03', 'D04']);
  assert.deepEqual(exact.map((m) => m.partial), [true, false]);
  for (const m of exact) {
    assert.deepEqual(m.from, { start: sat, end: sat + 330 * 60000 });
    assert.equal(m.to.end - m.to.start, 40 * 60000);
    assert.ok(m.to.start >= sat && m.to.end + 30 * 60000 <= sat + 6 * H);
  }
  assert.equal(exact[0].to.start, sat);
  assert.equal(exact[1].to.start, exact[0].to.end + 30 * 60000);
  assert.equal(plan.after.exposures, 0, 'the optional moves should restore redundancy on the demo');
  const freeze = demo.windows(sat).find((w) => w.type === 'freeze');
  for (const m of plan.moves) assert.ok(!(m.to.start < freeze.end && freeze.start < m.to.end), 'move lands in the freeze');
});

test('re-slot does not treat a proven alternative from a larger outage as a new combination', () => {
  const minute = 60_000;
  const cis = [...'abcdef'].map((id) => ({ id, name: id }));
  const service = (id, k, members) => ({ id, name: id, costPerHour: 60, structure: { k, of: [...members].map((ci) => `ci:${ci}`) } });
  const topology = { cis, groups: [], services: [service('main', 1, 'abce'), service('secondary', 2, 'adef')] };
  const changes = [['A', 40, 70], ['B', 60, 70], ['C', 90, 110], ['D', 20, 70], ['E', 50, 90], ['F', 50, 60]]
    .map(([key, start, end]) => ({ key, start: start * minute, end: end * minute, cis: [key.toLowerCase()] }));
  const input = { topology, changes, now: 0, bufferMin: 0, leadMin: 0, slotMin: 10,
    windows: [{ name: 'Night', start: 0, end: 180 * minute }] };
  const original = E.analyze(input).collisions.find((e) => e.id === 'collision:A+D+E+F');
  assert.ok(original.services.find((s) => s.id === 'secondary').alternatives.some((keys) => S(keys) === S(['A', 'D', 'F'])));
  const plan = E.proposeReslot(input);
  assert.deepEqual(plan.moves.slice(0, 2).map((move) => move.key), ['E', 'D']);
  assert.equal(plan.moves[1].reason, 'A + D + F together take down secondary. Moving D removes the overlap.');
});

test('re-slot reason relies on the earlier sequence when a single move would leave a different verdict', () => {
  const minute = 60_000;
  const cis = [...'abcdefg'].map((id) => ({ id, name: id }));
  const service = (id, members, costPerHour) => ({ id, name: id, costPerHour,
    structure: { k: 2, of: [...members].map((ci) => `ci:${ci}`) } });
  const topology = { cis, groups: [], services: [service('main', 'acdg', 160),
    service('secondary', 'bcfg', 60), service('third', 'acdfg', 160)] };
  const changes = [['A', 100, 110], ['B', 60, 90], ['C', 50, 110], ['D', 80, 140], ['E', 60, 70], ['F', 80, 100], ['G', 80, 90]]
    .map(([key, start, end]) => ({ key, start: start * minute, end: end * minute, cis: [key.toLowerCase()] }));
  const input = { topology, changes, now: 0, bufferMin: 0, leadMin: 0, slotMin: 10,
    windows: [{ name: 'Night', start: 0, end: 200 * minute }] };
  const plan = E.proposeReslot(input);
  assert.deepEqual(plan.moves.map((move) => move.key), ['G', 'C', 'A', 'B']);
  assert.equal(plan.moves[3].reason, 'Once C moves in this sequence, B + F leave secondary with no spare. Moving B gives back the spare.');
  const onlyC = changes.map((change) => change.key === 'C' ? { ...change, ...plan.moves[1].to } : change);
  assert.ok(E.analyze({ ...input, changes: onlyC }).collisions.some((e) => e.id === 'collision:B+F+G'));
});

test('what-if: domain controllers needing 2 of 3 turns the amber pair into an outage', () => {
  const topo = demo.topology();
  topo.groups.find((g) => g.id === 'g-ad').k = 2;
  const res = E.analyze({ topology: topo, changes: demoChanges(), bufferMin: 30 });
  assert.ok(res.collisions.some((c) => c.changes.join('+') === 'D08+D09'));
  assert.equal(res.collisions.length, 5);
  // Login now has an alternative cause while HR still depends on the
  // SSO pair alone. Counting their outages separately does not double-bill login.
  const login = res.collisions.find((c) => c.services.some((s) => s.id === 'login'));
  assert.deepEqual(login.alternatives, [['D03', 'D04'], ['D08', 'D09']]);
  assert.equal(login.services.find((s) => s.id === 'login').minutes, 70 + 60);
  assert.equal(res.totals.costAtRisk, 101700 + 30000 + 4000 + 3000);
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
  assert.deepEqual(hit.services.map((s) => s.id).sort(), ['payments', 'store', 'warehouse']);
  // Payroll is one outage with two alternative causes (pay-db-2 or san-b, each with san-a), priced once.
  const pay = res.collisions.find((c) => c.services.some((s) => s.id === 'payroll'));
  assert.equal(pay.changes.join('+'), 'D01+D02+NEW');
  assert.deepEqual(pay.alternatives.map((a) => a.join('+')).sort(), ['D01+D02', 'D02+NEW']);
  // On its own the SAN-B change takes Reporting down (a planned outage), and the board must not call it safe alone.
  assert.ok(res.alone.some((a) => a.changes[0] === 'NEW' && a.services.some((s) => s.id === 'reporting')));
});

const at = (h) => Date.UTC(2027, 0, 2, 5, 0) + h * H;
const topoWith = (mutate) => { const t = demo.topology(); mutate(t); return t; };

test('one outage is priced once even with several alternative causes (web farm 3 of 4)', () => {
  const topo = topoWith((t) => { t.groups.find((g) => g.id === 'g-web').k = 3; });
  const res = E.analyze({ topology: topo, changes: demoChanges(), bufferMin: 30 });
  const store = res.collisions.filter((c) => c.services.some((s) => s.id === 'store'));
  assert.equal(store.length, 1);
  assert.equal(store[0].changes.join('+'), 'D05+D06+D07');
  assert.equal(store[0].alternatives.length, 3);
  assert.equal(store[0].services.find((s) => s.id === 'store').minutes, 90);
  assert.equal(store[0].costAtRisk, 90 * 45000 / 60);
  // Existing imports without off-hours rates still use $65,000/hour.
  for (const service of topo.services) delete service.offHoursCostPerHour;
  const flat = E.analyze({ topology: topo, changes: demoChanges(), bufferMin: 30 });
  assert.equal(flat.collisions.find((c) => c.id === store[0].id).costAtRisk, 97500);
});

test('big groups are exact: 1 of 4 web servers left is amber, all 4 down is red', () => {
  const topo = topoWith((t) => { t.groups.find((g) => g.id === 'g-web').k = 1; });
  const ch = demoChanges();
  const res = E.analyze({ topology: topo, changes: ch, bufferMin: 30 });
  assert.ok(!res.collisions.some((c) => c.services.some((s) => s.id === 'store')));
  const amber = res.exposures.find((e) => e.services.some((s) => s.id === 'store'));
  assert.ok(amber, 'store must be amber with only web-4 left');
  assert.equal(amber.changes.join('+'), 'D05+D06+D07');
  assert.deepEqual(amber.services.find((s) => s.id === 'store').singlePoints, ['web-4']);
  const d05 = ch.find((c) => c.key === 'D05');
  ch.push({ key: 'W4', summary: 'web-4', cis: ['web-4'], start: d05.start + 15 * 60000, end: d05.end });
  const res2 = E.analyze({ topology: topo, changes: ch, bufferMin: 30 });
  const red = res2.collisions.find((c) => c.services.some((s) => s.id === 'store'));
  assert.equal(red.changes.join('+'), 'D05+D06+D07+W4');
});

test('a change that takes a service down alone is a planned outage, not also a collision partner', () => {
  const ch = [
    { key: 'A', cis: ['pay-db-1', 'pay-db-2'], start: at(1), end: at(2) },
    { key: 'B', cis: ['san-a'], start: at(1), end: at(2) },
  ];
  const res = E.analyze({ topology: demo.topology(), changes: ch, bufferMin: 0 });
  assert.deepEqual(res.alone.map((e) => e.changes.join('+')), ['A']);
  assert.equal(res.collisions.filter((c) => c.services.some((s) => s.id === 'payroll')).length, 0);
});

test('every reported collision really takes its services down, and no single member does', () => {
  const topo = demo.topology();
  const services = E.compileServices(topo);
  const ch = demoChanges();
  const res = E.analyze({ topology: topo, changes: ch, bufferMin: 30 });
  for (const c of res.collisions) {
    for (const s of c.services) {
      const svc = services.find((x) => x.id === s.id);
      for (const alt of s.alternatives) {
        const down = new Set(alt.flatMap((k) => ch.find((x) => x.key === k).cis));
        assert.equal(E.isUp(svc.structure, down), false, `${c.id} ${s.id}`);
        for (const k of alt) assert.equal(E.isUp(svc.structure, new Set(ch.find((x) => x.key === k).cis)), true, `${k} alone`);
      }
    }
  }
});

test('past events do not count as live risk', () => {
  const res = E.analyze({ topology: demo.topology(), changes: demoChanges(), bufferMin: 30, now: at(24 * 8) });
  assert.equal(res.collisions.length, 3);
  assert.ok(res.collisions.every((c) => c.past));
  assert.equal(res.totals.collisions, 0);
  assert.equal(res.totals.costAtRisk, 0);
});

test('re-slot never moves a change that has started or starts within the lead time', () => {
  const sat = Date.UTC(2027, 0, 2, 5, 0);
  const now = at(1) + 10 * 60000; // Saturday 01:10: D01 (01:00) has started, D02 (01:30) is inside the 30-min lead
  const plan = E.proposeReslot({ topology: demo.topology(), changes: demoChanges(), windows: demo.windows(sat), bufferMin: 30, now });
  for (const m of plan.moves) assert.ok(m.from.start > now + 30 * 60000, `${m.key} had already started`);
  for (const m of plan.moves) assert.ok(m.to.start >= now, `${m.key} moved into the past`);
});

test('re-slot skips a collision it cannot fix and still fixes the others', () => {
  const sat = Date.UTC(2027, 0, 2, 5, 0);
  const ch = demoChanges();
  ch.push({ key: 'ISPA', cis: ['isp-a'], start: at(0), end: at(8) }, { key: 'ISPB', cis: ['isp-b'], start: at(0), end: at(8) });
  const plan = E.proposeReslot({ topology: demo.topology(), changes: ch, windows: demo.windows(sat), bufferMin: 30, now: sat - 24 * H });
  assert.ok(plan.after.collisions <= 1, `left ${plan.after.collisions}`);
  assert.ok(plan.moves.length >= 3);
  assert.ok(plan.unsolved.length >= 1);
});

test('ordinary re-slot moves land on the grid and exact starts can use a rollback boundary', () => {
  const sat = Date.UTC(2027, 0, 2, 5, 0);
  const wins = demo.windows(sat);
  const plan = E.proposeReslot({ topology: demo.topology(), changes: demoChanges(), windows: wins, bufferMin: 30, now: sat - 24 * H });
  for (const m of plan.moves) {
    const w = wins.find((x) => x.type !== 'freeze' && m.to.start >= x.start && m.to.start < x.end);
    assert.ok(w, `${m.key} outside windows`);
    if (m.kind === 'exact') assert.equal(m.to.end - m.to.start, 40 * 60000);
    else assert.equal((m.to.start - w.start) % (30 * 60000), 0);
  }
});

test('single points of failure: Reporting depends on dwh-1 and san-b alone', () => {
  const spof = E.singlePointsOfFailure(demo.topology());
  assert.deepEqual(spof.find((s) => s.id === 'reporting').singlePoints, ['dwh-1', 'san-b']);
  assert.deepEqual(spof.find((s) => s.id === 'payroll').singlePoints, []);
});

test('suggested groups from names', () => {
  const g = E.suggestGroups([{ id: 'db-node-1' }, { id: 'db-node-2' }, { id: 'solo' }]);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].of, ['ci:db-node-1', 'ci:db-node-2']);
});
