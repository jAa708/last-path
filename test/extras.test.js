'use strict';
// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine/index.js');
const X = require('../src/engine/extras.js');
const demo = require('../src/engine/demo.js');

const H = 3600 * 1000;
const MIN = 60 * 1000;
const SAT = Date.UTC(2027, 0, 2, 5, 0); // a Saturday 00:00 in UTC-5
const demoChanges = () => demo.changes(SAT).map((c) => ({ ...c, key: c.ref }));
const SAMPLES = path.join(__dirname, '..', 'samples');

// ---------------------------------------------------------------- explainService

test('explainService marks the cut path on the demo', () => {
  const d = X.explainService(demo.topology(), 'payroll', { 'pay-db-2': ['D01'], 'san-a': ['D02'] });
  assert.equal(d.up, false);
  assert.equal(d.name, 'Payroll');
  // Healthy groups of the series are still listed, left to right.
  assert.deepEqual(d.elements.map((e) => e.id), ['g-core', 'g-fw', 'g-dns', 'g-ad', 'g-pay-app', 'g-pay-db']);
  assert.equal(d.elements[0].state, 'ok');
  const g = d.elements.find((e) => e.id === 'g-pay-db');
  assert.equal(g.state, 'down');
  assert.deepEqual([g.k, g.n, g.upCount, g.spare], [1, 2, 0, -1]);
  assert.deepEqual(g.members, [
    { label: 'pay-db-1 + san-a', cis: ['pay-db-1', 'san-a'], state: 'down', touched: true, by: ['D02'] },
    { label: 'pay-db-2 + san-b', cis: ['pay-db-2', 'san-b'], state: 'down', touched: true, by: ['D01'] },
  ]);
});

test('explainService: a group on its last path is up with no spare', () => {
  const d = X.explainService(demo.topology(), 'payroll', { 'pay-app-1': ['D17'], 'san-a': ['D02'] });
  assert.equal(d.up, true);
  const app = d.elements.find((e) => e.id === 'g-pay-app');
  assert.deepEqual([app.upCount, app.spare, app.state], [2, 0, 'lastPath']);
  assert.equal(d.elements.find((e) => e.id === 'g-pay-db').state, 'lastPath');
});

test('explainService flattens the top-level series and shows CIs in series', () => {
  const d = X.explainService(demo.topology(), 'reporting', { 'san-b': ['NEW', 'NEW'] });
  assert.deepEqual(d.elements.map((e) => `${e.kind}:${e.id}`), ['group:g-core', 'ci:dwh-1', 'ci:san-b']);
  assert.deepEqual(d.elements[2], { kind: 'ci', id: 'san-b', label: 'san-b', state: 'down', by: ['NEW'] });
  assert.equal(d.elements[1].state, 'up');
  assert.equal(d.up, false);
  assert.equal(X.explainService(demo.topology(), 'nope', {}), null);
});

test('explainService: single CI, single group, nested series and nested groups inside a member', () => {
  const topo = {
    cis: ['a', 'b', 'c', 'd', 'x'].map((id) => ({ id, name: id.toUpperCase(), type: 'Server', dc: 'DC1' })),
    groups: [
      { id: 'inner', name: 'Inner pair', k: 1, of: ['ci:c', 'ci:d'] },
      { id: 'outer', name: 'Outer', k: 1, of: [{ all: ['ci:a', 'grp:inner'] }, 'ci:b'] },
    ],
    services: [
      { id: 'one-ci', name: 'One CI', structure: 'ci:x' },
      { id: 'one-group', name: 'One group', structure: 'grp:outer' },
      { id: 'nested', name: 'Nested', structure: { all: [{ all: ['ci:x'] }, { k: 1, of: ['ci:a', 'ci:b'] }] } },
    ],
  };
  const one = X.explainService(topo, 'one-ci', { x: ['C1'] });
  assert.deepEqual(one, { id: 'one-ci', name: 'One CI', up: false, elements: [{ kind: 'ci', id: 'x', label: 'X', state: 'down', by: ['C1'] }] });

  const grp = X.explainService(topo, 'one-group', { c: ['C2'] });
  assert.equal(grp.elements.length, 1);
  const outer = grp.elements[0];
  assert.equal(outer.kind, 'group');
  // The nested group is summarised into the member: still up with d, but the key that hit c is shown.
  assert.deepEqual(outer.members[0], { label: 'A + C + D', cis: ['a', 'c', 'd'], state: 'up', touched: true, by: ['C2'] });
  assert.equal(outer.members[1].touched, false);
  assert.equal(outer.state, 'ok');
  const both = X.explainService(topo, 'one-group', { c: ['C2'], d: ['C3'] });
  assert.equal(both.elements[0].members[0].state, 'down');
  assert.equal(both.elements[0].state, 'lastPath');

  const nested = X.explainService(topo, 'nested', {});
  assert.deepEqual(nested.elements.map((e) => e.kind), ['ci', 'group']);
  assert.equal(nested.elements[1].id, 'inline-1');
  assert.equal(nested.elements[1].name, '1 of 2');
});

// ---------------------------------------------------------------- sensitivity

function sensitivityTest(name, run) {
  test(name, (t) => {
    // Keep only the work cap active in tests that expect a complete comparison.
    t.mock.method(Date, 'now', () => 0);
    t.mock.method(performance, 'now', () => 0);
    run(t);
  });
}

sensitivityTest('sensitivity on the flat-rate demo: plain facts, sorted by cost, k kept within 1..n, topology untouched', () => {
  const topo = demo.topology();
  for (const service of topo.services) delete service.offHoursCostPerHour;
  const before = JSON.stringify(topo);
  const { facts, truncated } = X.sensitivity({ topology: topo, changes: demoChanges(), bufferMin: 30, now: SAT - H });
  assert.equal(truncated, false);
  assert.equal(JSON.stringify(topo), before, 'the caller topology must not change');
  assert.ok(facts.length >= 10);
  for (const f of facts) {
    assert.ok(f.variantK >= 1 && f.variantK <= f.n, `${f.groupId} ${f.variantK}`);
    assert.equal(f.direction, f.variantK > f.k ? 'stricter' : 'looser');
    assert.equal(Math.abs(f.variantK - f.k), 1);
    assert.ok(f.services.length >= 1);
    assert.match(f.sentence, /^If the group ".+" (must have \d+ of \d+ up|can work with \d+ of \d+) \(not \d+\): .+\.$/);
    assert.doesNotMatch(f.sentence, /last-path warning|replace|at risk/i);
  }
  for (let i = 1; i < facts.length; i += 1) {
    assert.ok(Math.abs(facts[i - 1].delta.costAtRisk) >= Math.abs(facts[i].delta.costAtRisk));
  }
  // Store database needing both paths: SAN-A firmware and the store-db-2 rebuild each take two services down.
  assert.equal(facts[0].groupId, 'g-store-db');
  assert.deepEqual(facts[0].delta, { outages: 2, exposures: 0, costAtRisk: 345000 });
  // Both reboots can miss the 04:45–06:00 core outage. Online store
  // is already down 04:45–05:30, so 45 minutes must be counted only once.
  assert.equal(facts.find((f) => f.groupId === 'g-core').effect.extraCost, (214500 * 75 - 65000 * 45) / 60);
  assert.equal(facts[0].sentence, 'If the group "Store database (primary / replica)" must have 2 of 2 up (not 1): 2 more outages on Online store and Payments API, with about $345,000 more downtime cost.');
  // The web farm going 1-of-4 turns the triple collision into a period with no spare left.
  const web = facts.find((f) => f.groupId === 'g-web' && f.direction === 'looser');
  assert.deepEqual(web.delta, { outages: -1, exposures: 1, costAtRisk: -86667 });
  assert.equal(web.sentence, 'If the group "Store web farm" can work with 1 of 4 (not 2): 1 fewer outage and 1 more period with no spare left on Online store, with about $86,667 less downtime cost.');
  // The amber pair now cuts Payroll and Email and gives login a second cause, separating it from HR.
  const ad = facts.find((f) => f.groupId === 'g-ad' && f.direction === 'stricter');
  assert.equal(ad.delta.outages, 2);
  assert.equal(ad.delta.exposures, -1);
  // Web farm 3-of-4: same outage, longer (80 -> 90 minutes of Online store).
  const web3 = facts.find((f) => f.groupId === 'g-web' && f.direction === 'stricter');
  assert.deepEqual(web3.delta, { outages: 0, exposures: 0, costAtRisk: 10833 });
  assert.match(web3.sentence, /more downtime on Online store, with about \$10,833 more downtime cost\.$/);
  // A new planned outage that swallows a collision leaves the net count at 0 but the sentence still says so.
  const isp = facts.find((f) => f.groupId === 'g-isp');
  assert.equal(isp.delta.outages, 0);
  assert.match(isp.sentence, /a single change on its own takes down Online store, Payments API and Email/);
  assert.match(isp.sentence, /the times with no spare left on Email shift/);
});

sensitivityTest('sensitivity only looks at upcoming changes', () => {
  const topo = demo.topology();
  assert.deepEqual(X.sensitivity({ topology: topo, changes: demoChanges(), bufferMin: 30, now: SAT + 30 * 24 * H }), { facts: [], truncated: false });
  // After Saturday's window only D23 (dwh-1), D24 (web-4) and D25 (store-db-2) are upcoming.
  const { facts } = X.sensitivity({ topology: topo, changes: demoChanges(), bufferMin: 30, now: SAT + 12 * H });
  const groups = [...new Set(facts.map((f) => f.groupId))].sort();
  assert.ok(groups.every((g) => ['g-store-db', 'g-web'].includes(g)), groups.join(','));
  assert.ok(groups.includes('g-store-db'));
  assert.deepEqual(X.sensitivity({ topology: topo, changes: [], bufferMin: 30 }), { facts: [], truncated: false });
});

sensitivityTest('sensitivity never proposes k below 1 or above n', () => {
  const topo = {
    cis: [{ id: 'a' }, { id: 'b' }],
    groups: [{ id: 'g', name: 'Both', k: 2, of: ['ci:a', 'ci:b'] }],
    services: [{ id: 's', name: 'S', users: 1, costPerHour: 600, structure: 'grp:g' }],
  };
  const ch = [{ key: 'A', cis: ['a'], start: 0, end: H }];
  const { facts } = X.sensitivity({ topology: topo, changes: ch, bufferMin: 0 });
  assert.deepEqual(facts.map((f) => [f.variantK, f.direction]), [[1, 'looser']]);
  assert.deepEqual(facts[0].delta, { outages: -1, exposures: 0, costAtRisk: -600 });
});

sensitivityTest('sensitivity charges the union of overlapping planned downtime, including the reverse comparison', () => {
  const topology = {
    cis: [{ id: 'a' }, { id: 'b' }],
    groups: [{ id: 'g', name: 'Internet uplinks', k: 1, of: ['ci:a', 'ci:b'] }],
    services: [{ id: 's', name: 'Store', costPerHour: 600, structure: 'grp:g' }],
  };
  const changes = [{ key: 'A', cis: ['a'], start: 0, end: H }, { key: 'B', cis: ['b'], start: H / 2, end: 1.5 * H }];
  const run = () => X.sensitivity({ topology, changes, bufferMin: 0 }).facts[0];
  // With k=1 the overlap is 30 min ($300). With k=2 the union is 90 min ($900), even though each job lasts 60.
  assert.deepEqual(run().delta, { outages: 1, exposures: 0, costAtRisk: 900 - 300 });
  topology.groups[0].k = 2;
  const looser = run();
  assert.deepEqual(looser.delta, { outages: -1, exposures: 0, costAtRisk: 300 - 900 });
  assert.match(looser.sentence, /can work with 1 of 2 \(not 2\).*\$600 less downtime cost/);
});

function sensitivityWorkload(n) {
  const groups = Array.from({ length: n }, (_, i) => ({ id: `g${i}`, k: 1, of: ['ci:a', 'ci:b'] }));
  const services = [{ id: 's', name: 'S', structure: { all: groups.map((g) => `grp:${g.id}`) } }];
  return { topology: { groups, services }, changes: [{ key: 'A', cis: ['a'], start: 0, end: H }], bufferMin: 0 };
}

sensitivityTest('sensitivity budgets the baseline and variants together and only truncates if work remains', (t) => {
  const analyze = t.mock.method(E, 'analyze');
  const untouched = sensitivityWorkload(60);
  untouched.changes[0].cis = ['unrelated'];
  assert.deepEqual(X.sensitivity(untouched), { facts: [], truncated: false });
  assert.equal(analyze.mock.callCount(), 0);
  const complete = X.sensitivity(sensitivityWorkload(59));
  assert.equal(analyze.mock.callCount(), 60);
  assert.equal(complete.truncated, false);
  assert.equal(complete.facts.length, 59);
  analyze.mock.resetCalls();
  const limited = X.sensitivity(sensitivityWorkload(60));
  assert.equal(analyze.mock.callCount(), 60);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.facts, complete.facts);
});

test('sensitivity interrupts a long analysis after three seconds and keeps completed facts', (t) => {
  let time = 0;
  let completed = 0;
  t.mock.method(Date, 'now', () => time);
  t.mock.method(performance, 'now', () => time);
  const analyze = E.analyze;
  t.mock.method(E, 'analyze', (args) => {
    if (completed === 2) time = 3000;
    const res = analyze(args);
    completed += 1;
    return res;
  });
  const { facts, truncated } = X.sensitivity(sensitivityWorkload(3));
  assert.equal(completed, 2, 'the third analysis must stop before it finishes');
  assert.equal(truncated, true);
  assert.deepEqual(facts.map((f) => f.groupId), ['g0']);
});

test('U1 J9: callers can cap fact work and demo freeze wording is date-independent', () => {
  assert.deepEqual(X.sensitivity({ ...sensitivityWorkload(5), budgetMs: 0 }), { facts: [], truncated: true });
  assert.equal(demo.windows(SAT).find((w) => w.type === 'freeze').name, 'Change freeze');
});

// ---------------------------------------------------------------- mapHealth

test('mapHealth on the demo: Reporting single points and the SAN-B blast radius', () => {
  const h = X.mapHealth(demo.topology());
  assert.deepEqual(h.singlePoints, [{ serviceId: 'reporting', serviceName: 'Reporting', cis: ['dwh-1', 'san-b'] }]);
  assert.deepEqual(h.blastRadius[0], {
    ci: 'san-b', down: ['Reporting'], noRedundancy: ['Payroll', 'Online store', 'Payments API', 'Warehouse scanning'],
  });
  assert.deepEqual(h.blastRadius[1], { ci: 'dwh-1', down: ['Reporting'], noRedundancy: [] });
  const sanA = h.blastRadius.find((b) => b.ci === 'san-a');
  assert.deepEqual(sanA, { ci: 'san-a', down: [], noRedundancy: ['Payroll', 'Online store', 'Payments API', 'Warehouse scanning'] });
  for (let i = 1; i < h.blastRadius.length; i += 1) {
    const [a, b] = [h.blastRadius[i - 1], h.blastRadius[i]];
    assert.ok(a.down.length > b.down.length || (a.down.length === b.down.length && a.noRedundancy.length >= b.noRedundancy.length));
  }
  assert.ok(h.blastRadius.every((b) => b.down.length || b.noRedundancy.length));
  assert.deepEqual(h.sharedFate, [], 'the demo keeps primary and replica on separate arrays and data centres');
});

test('mapHealth sharedFate: paths on one storage array and a group inside one data centre', () => {
  const topo = demo.topology();
  topo.groups.find((g) => g.id === 'g-pay-db').of = [{ all: ['ci:pay-db-1', 'ci:san-a'] }, { all: ['ci:pay-db-2', 'ci:san-a'] }];
  topo.cis.find((c) => c.id === 'hr-app-2').dc = 'DC1';
  const h = X.mapHealth(topo);
  const pay = h.sharedFate.find((s) => s.groupId === 'g-pay-db');
  assert.ok(pay, 'paths sharing san-a');
  assert.match(pay.reason, /Both paths of Payroll database \(primary \/ replica\) go through san-a/);
  const hr = h.sharedFate.find((s) => s.groupId === 'g-hr-app');
  assert.ok(hr, 'both HR servers in DC1');
  assert.match(hr.reason, /sit in DC1/);
  assert.equal(h.sharedFate.length, 2);
  // And san-a now takes Payroll down on its own.
  assert.ok(h.singlePoints.find((s) => s.serviceId === 'payroll').cis.includes('san-a'));
});

test('X40: reject a compact exploding map before compiling services, even for unused groups', (t) => {
  const compile = t.mock.method(E, 'compileServices', () => assert.fail('compiled before size check'));
  const topology = { cis: [{ id: 'a' }, { id: 'b' }], groups: [], services: [{ id: 's', structure: 'ci:b' }] };
  let previous = 'ci:a';
  for (let i = 0; i < 15; i += 1) {
    topology.groups.push({ id: 'g' + i, k: 1, of: [previous, { all: [previous, 'ci:b'] }] });
    previous = 'grp:g' + i;
  }
  for (const root of ['ci:b', previous]) {
    topology.services[0].structure = root;
    const result = X.importMap(topology);
    assert.equal(result.ok, false);
    assert.match(result.report.errors.join(' '), /20,000 item references/);
    assert.throws(() => X.mapHealth(topology), /20,000 item references/);
  }
  assert.equal(compile.mock.callCount(), 0);
});

// ---------------------------------------------------------------- importMap / exportCsv

const sig = (res) => JSON.stringify({ c: res.collisions, e: res.exposures, a: res.alone, t: res.totals });

test('importMap round-trip: the exported demo gives back the same map and the same findings', () => {
  const csv = X.exportCsv(demo.topology());
  const r = X.importMap(csv);
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.equal(r.format, 'csv');
  assert.deepEqual([r.report.cis, r.report.groups, r.report.services], [45, 19, 8]);
  assert.deepEqual(r.report.unconfirmedGroups, []);
  assert.deepEqual(r.report.errors, []);
  assert.deepEqual(r.topology, demo.topology());
  const a = E.analyze({ topology: demo.topology(), changes: demoChanges(), bufferMin: 30 });
  const b = E.analyze({ topology: r.topology, changes: demoChanges(), bufferMin: 30 });
  assert.equal(sig(b), sig(a));
  // Windows line endings give the same result.
  const r2 = X.importMap(csv.replace(/\n/g, '\r\n'));
  assert.deepEqual(r2.topology, r.topology);
});

test('samples/riverside-map.csv is the current export of the demo', () => {
  const file = fs.readFileSync(path.join(SAMPLES, 'riverside-map.csv'), 'utf8');
  assert.equal(file.replace(/\r\n/g, '\n'), X.exportCsv(demo.topology()));
});

test('importMap reads the Last Path JSON too', () => {
  const r = X.importMap(JSON.stringify(demo.topology(), null, 2));
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.equal(r.format, 'json');
  assert.deepEqual(r.topology, demo.topology());
  const obj = X.importMap({ topology: demo.topology() });
  assert.equal(obj.ok, true);
  const noK = demo.topology();
  delete noK.groups[0].k;
  const r3 = X.importMap(JSON.stringify(noK));
  assert.deepEqual(r3.report.unconfirmedGroups, ['g-core']);
  assert.equal(r3.topology.groups[0].k, 1);
  assert.equal(r3.topology.groups[0].kAssumed, true);
  assert.deepEqual(X.importMap(JSON.stringify(r3.topology)).report.unconfirmedGroups, ['g-core']);
  assert.deepEqual(X.importMap(X.exportCsv(r3.topology)).report.unconfirmedGroups, ['g-core']);
  delete r3.topology.groups[0].kAssumed;
  assert.deepEqual(X.importMap(X.exportCsv(r3.topology)).report.unconfirmedGroups, []);
});

test('importMap: the tiny sample has one unconfirmed group and suggests app-1 + app-2', () => {
  const text = fs.readFileSync(path.join(SAMPLES, 'tiny-map.csv'), 'utf8');
  const r = X.importMap(text);
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.deepEqual(r.report.unconfirmedGroups, ['g-db']);
  assert.deepEqual(r.suggestions, [{ id: 'g-app', name: 'app (suggested)', k: 1, of: ['ci:app-1', 'ci:app-2'], suggested: true }]);
  assert.deepEqual(r.topology.services[0], {
    id: 'shop', name: 'Web shop', users: 5000, costPerHour: 12000, offHoursCostPerHour: 8000,
    structure: { all: ['ci:fw-main', 'ci:app-1', 'ci:app-2', 'grp:g-db'] },
  });
  assert.equal(text.split('\n').filter((l) => l.trim()).length <= 16, true);
});

test('importMap: the JSON sample is the same map as the tiny CSV', () => {
  const read = (name) => X.importMap(fs.readFileSync(path.join(SAMPLES, name), 'utf8'));
  const fromJson = read('tiny-map.json');
  assert.equal(fromJson.ok, true, fromJson.report.errors.join('; '));
  assert.deepEqual(fromJson.topology, read('tiny-map.csv').topology);
  assert.deepEqual(fromJson.report.unconfirmedGroups, ['g-db']);
});

test('importMap tolerates comments, blank lines, spaces, case, quotes and CRLF', () => {
  const text = [
    '﻿# a comment', '', '  Type , ID , Name , Extra  ', '# another',
    'SERVICE, shop , "Shop, online" , users = 10 ; costPerHour = 600',
    'CI, a ,Server A, type=App;dc=DC1', 'ci,b,Server B,', '',
    'Group,g,Pair,k=1', 'member , g , a', 'member,g,b', 'depends,shop,g',
  ].join('\r\n');
  const r = X.importMap(text);
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.equal(r.topology.services[0].name, 'Shop, online');
  assert.equal(r.topology.services[0].users, 10);
  assert.deepEqual(r.topology.groups[0], { id: 'g', name: 'Pair', k: 1, of: ['ci:a', 'ci:b'] });
  assert.deepEqual(r.topology.cis[1], { id: 'b', name: 'Server B', type: '', dc: '' });
});

test('importMap: a group that depends on something carries it on every member path', () => {
  const r = X.importMap('type,id,name,extra\nservice,s,S,\nci,a,a,\nci,b,b,\nci,sw,sw,\ngroup,g,G,k=1\nmember,g,a\nmember,g,b\ndepends,g,sw\ndepends,s,g');
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.deepEqual(r.topology.groups[0].of, [{ all: ['ci:a', 'ci:sw'] }, { all: ['ci:b', 'ci:sw'] }]);
  assert.equal(E.isUp(E.compileServices(r.topology)[0].structure, new Set(['sw'])), false);
});

test('importMap reports errors instead of throwing', () => {
  const errs = (text) => X.importMap(text).report.errors.join(' | ');
  const head = 'type,id,name,extra\n';
  assert.match(errs(`${head}service,s,S,\nci,a,a,\ndepends,s,ghost`), /unknown reference 'ghost'/);
  assert.match(errs(`${head}service,s,S,\ngroup,g1,G1,k=1\ngroup,g2,G2,k=1\nmember,g1,g2\nmember,g2,g1\ndepends,s,g1`), /loop: g1 -> g2 -> g1/);
  assert.match(errs(`${head}service,s,S,\nci,a,a,\ngroup,g,G,k=3\nmember,g,a\ndepends,s,g`), /k must be a whole number from 1 to 1, not 3/);
  assert.match(errs(`${head}service,s,S,\nci,a,a,\nci,a,again,\ndepends,s,a`), /duplicate id 'a'/);
  assert.match(errs(`${head}service,s,S,\nci,a,a,`), /Service 's' has no dependencies/);
  assert.match(errs(`${head}widget,w,W,\nservice,s,S,\nci,a,a,\ndepends,s,a`), /unknown row type 'widget'/);
  assert.match(errs('service,s,S,\nci,a,a,\ndepends,s,a'), /header/);
  assert.match(errs(`${head}service,s,S,\nci,a,a,\ngroup,g,G,k=two\nmember,g,a\ndepends,s,g`), /k must be a whole number/);
  assert.match(errs(`${head}service,s,S,\nservice,t,T,\nci,a,a,\ndepends,s,t\ndepends,t,a`), /'t' is a service/);
  assert.match(errs('{"cis": [{"id": "a"}], "services": [{"id": "s", "structure": "ci:zz"}]}'), /unknown reference 'zz'/);
  assert.match(errs('{"cis": [{"id": "a"}, {"id": "a"}], "services": [{"id": "s", "structure": "ci:a"}]}'), /Duplicate id 'a'/);
  for (const bad of [undefined, null, 42, '', '   ', '{not json', '[1,2]', '\u0000\u0001', 'type,id\n,,,,,,', { cis: 'x' }]) {
    const r = X.importMap(bad);
    assert.equal(r.ok, false, String(bad));
    assert.equal(r.topology, null);
    assert.ok(r.report.errors.length >= 1);
  }
});

test('importMap enforces the size limits', () => {
  const lines = ['type,id,name,extra', 'service,s,S,'];
  for (let i = 0; i < 2001; i += 1) lines.push(`ci,c${i},c${i},`);
  lines.push('depends,s,c0');
  const r = X.importMap(lines.join('\n'));
  assert.equal(r.ok, false);
  assert.match(r.report.errors.join(' '), /Too many items: 2,001 \(the limit is 2,000\)/);
  const many = { cis: [{ id: 'a' }], groups: [], services: [] };
  for (let i = 0; i < 101; i += 1) many.services.push({ id: `s${i}`, structure: 'ci:a' });
  assert.match(X.importMap(JSON.stringify(many)).report.errors.join(' '), /Too many services: 101/);
});

test('F32 · exportCsv preserves inline k-of-n nodes without synthesizing extra groups', () => {
  const topo = {
    cis: [{ id: 'a', name: 'A, primary', type: 'x', dc: 'DC1' }, { id: 'b', name: 'B', type: 'x', dc: 'DC2' }, { id: 'c', name: 'C', type: 'x', dc: 'DC1' }],
    groups: [],
    services: [{ id: 's', name: 'S', users: 5, costPerHour: 60, structure: { all: ['ci:c', { k: 1, of: ['ci:a', 'ci:b'] }] } }],
  };
  const r = X.importMap(X.exportCsv(topo));
  assert.equal(r.ok, true, r.report.errors.join('; '));
  assert.deepEqual(r.topology, topo);
  assert.equal(r.topology.cis[0].name, 'A, primary');
  const svc = E.compileServices(r.topology)[0];
  assert.equal(E.isUp(svc.structure, new Set(['a'])), true);
  assert.equal(E.isUp(svc.structure, new Set(['a', 'b'])), false);
  assert.equal(E.isUp(svc.structure, new Set(['c'])), false);
});

test('F33 · quotes in original CSV metadata remain literal, including a separator inside the quotes', () => {
  const text = ['type,id,name,extra', 'service,s,S,', 'ci,a,A,"type=""Rack"";dc=""Tower;2"""',
    'ci,b,B,"type=""Rack"";dc=North"', 'depends,s,a+b'].join('\n');
  const original = X.importMap(text);
  assert.deepEqual(original.report.errors, []);
  assert.deepEqual(original.report.warnings, []);
  assert.deepEqual(original.topology.cis, [
    { id: 'a', name: 'A', type: '"Rack"', dc: '"Tower;2"' },
    { id: 'b', name: 'B', type: '"Rack"', dc: 'North' },
  ]);
  original.topology.cis[1].dc = ' "East"; South\\West  ';
  assert.deepEqual(X.importMap(X.exportCsv(original.topology)).topology, original.topology);
});

test('jira-8 · spreadsheet operators, apostrophes and leading whitespace round-trip as data, including ids', () => {
  const names = ['=SUM(1,2)', '+1', '-2', '@field', "'=literal", '  =SUM(3)', '\t+3', '＝1', 'first\r\nsecond'];
  const topo = X.importMap({
    cis: names.map((name, i) => ({ id: '-' + i, name, type: '=a', dc: '@area' })),
    groups: [{ id: '-g', name: '=Group', of: ['ci:-0', 'ci:-1'] }],
    services: [{ id: '-s', name: '+Service', structure: { all: ['grp:-g', 'ci:-2'] } }],
  }).topology;
  const csv = X.exportCsv(topo);
  assert.match(csv, /ci,'-0,"'=SUM\(1,2\)",/);
  assert.match(csv, /group,'-g,'=Group,/);
  assert.match(csv, /service,'-s,'\+Service,/);
  assert.match(csv, /ci,'-4,''=literal,/);
  for (const line of csv.split('\n').filter((s) => s && !s.startsWith('#'))) {
    const cells = line.match(/"(?:[^"]|"")*"|[^,"]+/g);
    for (const field of cells) assert.doesNotMatch(field.replace(/^"/, ''), /^\s*[=+@＝＋－＠-]/);
  }
  const reread = X.importMap(csv.replace(/\n/g, '\r\n'));
  assert.deepEqual(reread.topology, topo);
  assert.deepEqual(reread.report.unconfirmedGroups, ['-g']);
  // The original format never interpreted apostrophes.
  assert.equal(X.importMap("type,id,name,extra\nci,a,'=A,\nservice,s,S,\ndepends,s,a").topology.cis[0].name, "'=A");
});

test('F32 · a large quote-heavy or multiline service map fits the Forge import envelope', () => {
  for (const ci of [{ type: '"'.repeat(99000) }, { name: '\n'.repeat(98000) }]) {
    const { topology } = X.importMap({ cis: [{ id: 'a', ...ci }], services: [{ id: 's', structure: 'ci:a' }] });
    const text = X.exportCsv(topology);
    if (ci.type) assert.ok(text.includes('base64:'));
    assert.ok(Buffer.byteLength(JSON.stringify({ text, accept: [], previewHash: '0'.repeat(64) })) <= 450 * 1024);
    assert.ok(text.split('\n').length <= 50000);
    const restored = X.importMap(text);
    assert.equal(restored.ok, true, restored.report.errors.join(' '));
    assert.deepEqual(restored.topology, topology);
  }
});

test('F32 · structured export handles long owner ids and preserves repeated and nested series', () => {
  const refs = Array.from({ length: 300 }, (_, i) => 'ci:c' + i);
  const { topology } = X.importMap({
    cis: refs.map((r) => ({ id: r.slice(3) })),
    services: [{ id: 's'.repeat(3000), structure: { all: refs } }],
  });
  assert.ok(topology);
  assert.ok(X.exportCsv(topology).length < 450 * 1024);
  topology.services.push({ id: 's', name: 'S', users: 0, costPerHour: 0,
    structure: { all: ['ci:c0', 'ci:c0', { all: ['ci:c1'] }] } });
  assert.deepEqual(X.importMap(X.exportCsv(topology)).topology, topology);
});

test('F32 · extended CSV retains id, reference, data shape and topology validation', () => {
  const errors = (row) => X.importMap(['type,id,name,extra-json', 'ci,a,A,{}',
    'service,s,S,"{""structure"":""ci:a""}"', row].join('\n')).report.errors.join(' ');
  for (const [row, expected] of [
    ['ci,a,Again,{}', /duplicate id/], ['ci,a+b,Name,{}', /invalid id/],
    ['ci,b,Name,base64:!', /valid settings object/], ['ci,b,Name,[]', /valid settings object/],
    ['ci,b,Name,"{""id"":""override""}"', /own column/], ['ci,b,Name,{},x', /four columns/],
    ['member,g,a,{}', /in extra-json/], ['service,t,T,"{""structure"":""ci:missing""}"', /unknown reference/],
    ['group,g,G,"{""k"":2,""of"":[""ci:a""]}"', /k must be a whole number/],
  ]) assert.match(errors(row), expected);
});

// ---------------------------------------------------------------- timeline

test('timeline clips to the window, rounds to 0.1 and sorts by start', () => {
  const W = { start: 0, end: 6 * H };
  const changes = [
    { key: 'LATE', start: 5 * H, end: 7 * H, status: 'red' },          // runs past the end
    { key: 'EARLY', start: -1 * H, end: 1 * H, status: 'green' },      // starts before the window
    { key: 'MID', start: 2 * H, end: 3 * H, status: 'amber' },
    { key: 'OUT', start: 8 * H, end: 9 * H, status: 'green' },         // outside
    { key: 'BUF', start: -2 * H, end: -10 * MIN, status: 'planned' },  // only its buffer is in the window
  ];
  const t = X.timeline({ window: W, changes, events: [], bufferMin: 30, freezes: [] });
  assert.deepEqual(t.rows.map((r) => r.key), ['BUF', 'EARLY', 'MID', 'LATE']);
  assert.deepEqual(t.rows.find((r) => r.key === 'EARLY'), { key: 'EARLY', leftPct: 0, widthPct: 16.7, bufferPct: 8.3, status: 'green' });
  assert.deepEqual(t.rows.find((r) => r.key === 'MID'), { key: 'MID', leftPct: 33.3, widthPct: 16.7, bufferPct: 8.3, status: 'amber' });
  assert.deepEqual(t.rows.find((r) => r.key === 'LATE'), { key: 'LATE', leftPct: 83.3, widthPct: 16.7, bufferPct: 0, status: 'red' });
  assert.deepEqual(t.rows.find((r) => r.key === 'BUF'), { key: 'BUF', leftPct: 0, widthPct: 0, bufferPct: 5.6, status: 'planned' });
  for (const r of t.rows) assert.ok(r.leftPct + r.widthPct + r.bufferPct <= 100);
});

test('timeline bands for freezes and analysis events', () => {
  const W = { start: 0, end: 10 * H };
  const t = X.timeline({
    window: W,
    changes: [],
    bufferMin: 0,
    events: [
      { type: 'collision', start: 1 * H, end: 2 * H, services: [{ name: 'Payroll' }] },
      { type: 'exposure', start: 9 * H, end: 12 * H, services: [{ name: 'Email' }, { name: 'HR portal' }] },
      { type: 'alone', start: 11 * H, end: 12 * H, services: [{ name: 'Reporting' }] },
    ],
    freezes: [{ start: -5 * H, end: 0.5 * H, name: 'Quarter-end freeze' }],
  });
  assert.deepEqual(t.bands, [
    { type: 'freeze', leftPct: 0, widthPct: 5, label: 'Quarter-end freeze' },
    { type: 'collision', leftPct: 10, widthPct: 10, label: 'Payroll' },
    { type: 'exposure', leftPct: 90, widthPct: 10, label: 'Email, HR portal' },
  ]);
  assert.deepEqual(X.timeline({ window: { start: 5, end: 5 }, changes: [], events: [] }), { rows: [], bands: [] });
});

test('timeline on the demo Saturday window uses the analysis events as they come', () => {
  const ch = demoChanges();
  const res = E.analyze({ topology: demo.topology(), changes: ch, bufferMin: 30 });
  const t = X.timeline({ window: { start: SAT, end: SAT + 6 * H }, changes: ch, events: [...res.collisions, ...res.exposures, ...res.alone], bufferMin: 30, freezes: [] });
  assert.equal(t.rows.length, 22); // the 22 Saturday changes; Sunday, Tuesday and Thursday are outside
  // The SSO bookings fill the lane only when rollback is included.
  assert.deepEqual(t.rows.filter((r) => ['D03', 'D04'].includes(r.key)).map((r) => [r.widthPct, r.bufferPct]),
    [[91.7, 8.3], [91.7, 8.3]]);
  assert.deepEqual(t.rows.filter((r) => r.unfixed).map((r) => r.key), ['D03', 'D04']);
  assert.deepEqual(t.bands, [
    { type: 'booked', leftPct: 0, widthPct: 100, label: 'Customer login (SSO), HR portal' },
    { type: 'collision', leftPct: 25, widthPct: 25, label: 'Payroll' },
    { type: 'exposure', leftPct: 58.3, widthPct: 16.7, label: 'Payroll, Email' },
    { type: 'collision', leftPct: 69.4, widthPct: 22.3, label: 'Online store' },
  ]);
});

test('timeline clips each interval, keeps gaps and merges touching or overlapping bands only within a lane', () => {
  const events = [
    { type: 'collision', start: -50, end: 120, intervals: [[80, 120], [-50, 10]], services: ['S'] },
    { type: 'collision', intervals: [[15, 25], [10, 20]], services: [{ name: 'T' }, { name: 'S' }] },
    { type: 'exposure', start: 12, end: 40, services: ['U'] },
    { type: 'alone', start: 5, end: 50, intervals: [], services: ['V'] },
    { type: 'alone', intervals: [[-10, 0], [100, 105], [50, 50], [40, 25]], services: ['W'] },
  ];
  const freezes = [{ start: 30, end: 55, name: 'F' }, { start: 55, end: 70, name: 'F' }];
  const original = JSON.stringify({ events, freezes });
  const { bands } = X.timeline({ window: { start: 0, end: 100 }, events, freezes });
  assert.deepEqual(bands, [
    { type: 'freeze', leftPct: 30, widthPct: 40, label: 'F' },
    { type: 'collision', leftPct: 0, widthPct: 25, label: 'S, T' },
    { type: 'exposure', leftPct: 12, widthPct: 28, label: 'U' },
    { type: 'collision', leftPct: 80, widthPct: 20, label: 'S' },
  ]);
  assert.equal(JSON.stringify({ events, freezes }), original);
});

test('X7: timeline names only services with a real interval in this window', () => {
  const events = [{ type: 'collision', start: 0, end: 100, services: [
    { name: 'Old', intervals: [[0, 50]] }, { name: 'Here', intervals: [[60, 70], [90, 100]] },
  ] }];
  const { bands } = X.timeline({ window: { start: 50, end: 100 }, events });
  assert.deepEqual(bands, [
    { type: 'collision', label: 'Here', leftPct: 20, widthPct: 20 },
    { type: 'collision', label: 'Here', leftPct: 80, widthPct: 20 },
  ]);
});

// ---------------------------------------------------------------- whatIf

test('X6 X23: a partly mapped candidate keeps the cut for each separate explanation', () => {
  const topology = { services: [{ id: 's', name: 'Shop', structure: { k: 2, of: ['ci:a', 'ci:b', 'ci:c'] } }] };
  const changes = ['b', 'c'].map((ci) => ({ key: ci.toUpperCase(), cis: [ci], start: 0, end: H }));
  const candidate = { key: 'X', cis: ['a', 'unknown'], start: 0, end: H };
  const result = X.whatIf({ topology, changes, candidate, bufferMin: 0 });
  assert.equal(result.aloneSafe, null);
  assert.deepEqual(result.unknownCis, ['unknown']);
  assert.equal(result.collisions[0].already, true);
  assert.deepEqual(result.collisions[0].alternatives, [['B'], ['C']]);
  assert.deepEqual(result.collisions[0].alternativeCuts, [['a', 'b'], ['a', 'c']]);
  topology.services.push({ id: 'single', name: 'Single', structure: 'ci:a' });
  const single = X.whatIf({ topology, changes, candidate, bufferMin: 0 });
  assert.equal(single.aloneSafe, false);
  assert.deepEqual(single.aloneServices, ['Single']);
});

test('whatIf: SAN-B work during the SAN-A firmware collides on several services and takes Reporting down alone', () => {
  const topo = demo.topology();
  const ch = demoChanges();
  const before = JSON.stringify([topo, ch]);
  const d02 = ch.find((c) => c.key === 'D02');
  const w = X.whatIf({ topology: topo, changes: ch, candidate: { key: 'WHAT-IF', cis: ['san-b'], start: d02.start, end: d02.end }, bufferMin: 30 });
  assert.equal(JSON.stringify([topo, ch]), before, 'inputs must not change');
  assert.equal(w.aloneSafe, false);
  assert.deepEqual(w.aloneServices, ['Reporting']);
  const san = w.collisions.find((c) => c.with.join('+') === 'D02');
  assert.equal(san.already, false);
  assert.deepEqual(san.services.slice().sort(), ['Online store', 'Payments API', 'Warehouse scanning']);
  assert.deepEqual(san.lastPath, ['san-a', 'san-b']);
  const pay = w.collisions.find((c) => c.services.includes('Payroll'));
  // D01 + D02 already cause the outage. Only D02 combines with the proposed job.
  assert.deepEqual(pay.with, ['D02']);
  assert.equal(pay.already, true);
  assert.deepEqual(pay.lastPath, ['san-a', 'san-b'], 'the proposed change must be part of the explained cut');
  assert.ok(w.collisions.every((c) => !c.with.includes('WHAT-IF')));
  assert.deepEqual(w.servicesTouched, ['Payroll', 'Online store', 'Payments API', 'Warehouse scanning', 'Reporting']);
});

test('whatIf: a quiet slot is safe, and a key that matches a planned change replaces it', () => {
  const topo = demo.topology();
  const ch = demoChanges();
  const wed = SAT + 4 * 24 * H + 2 * H;
  const safe = X.whatIf({ topology: topo, changes: ch, candidate: { key: 'WHAT-IF', cis: ['web-1'], start: wed, end: wed + H }, bufferMin: 30 });
  assert.deepEqual(safe, { aloneSafe: true, aloneServices: [], collisions: [], exposures: [], lastPaths: [], servicesTouched: ['Online store'] });
  // Moving D07 (web-3) to Wednesday removes the triple web collision from its own result.
  const moved = X.whatIf({ topology: topo, changes: ch, candidate: { key: 'D07', cis: ['web-3'], start: wed, end: wed + H }, bufferMin: 30 });
  assert.deepEqual(moved.collisions, []);
  // Next to D08 (ad-dc-1) and D09 (ad-dc-2), one more domain controller is an outage of everything that logs in.
  const d08 = ch.find((c) => c.key === 'D08');
  const dc = X.whatIf({ topology: topo, changes: ch, candidate: { cis: ['ad-dc-3'], start: d08.start + 40 * MIN, end: d08.end }, bufferMin: 30 });
  assert.ok(dc.collisions.length >= 1);
  assert.ok(dc.collisions[0].with.includes('D08') && dc.collisions[0].with.includes('D09'));
  const bad = X.whatIf({ topology: topo, changes: ch, candidate: { cis: [], start: 1, end: 0 } });
  assert.equal(bad.aloneSafe, false);
  assert.ok(bad.error);
});

test('V15 — whatIf refuses finished work at the end of rollback but counts a live buffer', () => {
  const topology = { services: [
    { id: 's', name: 'Shop', structure: { k: 1, of: ['ci:a', 'ci:b'] } },
    { id: 'e', name: 'Email', structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:c'] } },
    { id: 'r', name: 'Reporting', structure: 'ci:b' },
  ] };
  const changes = [{ key: 'A', cis: ['a'], start: 0, end: H }];
  const candidate = { key: 'B', cis: ['b'], start: 0, end: H };
  const run = (now) => X.whatIf({ topology, changes, candidate, bufferMin: 30, now });
  const live = run(H);
  assert.equal(live.collisions[0].already, false);
  assert.equal(live.exposures[0].already, false);
  assert.deepEqual(live.aloneServices, ['Reporting']);
  assert.equal(run(H + 30 * MIN - 1).collisions.length, 1);
  const finished = run(H + 30 * MIN);
  assert.equal(finished.aloneSafe, false);
  assert.match(finished.error, /already ended/);
  assert.deepEqual([finished.collisions, finished.exposures, finished.aloneServices], [[], [], []]);
});

test('whatIf distinguishes an existing collision from a new one in the same event by service', () => {
  const topology = { services: [
    { id: 's1', name: 'First', structure: { k: 2, of: ['ci:a', 'ci:b', 'ci:c'] } },
    { id: 's2', name: 'Second', structure: { k: 1, of: ['ci:c', { all: ['ci:a', 'ci:b'] }] } },
  ] };
  const changes = ['a', 'b', 'c'].map((ci) => ({ key: ci.toUpperCase(), cis: [ci], start: 0, end: H }));
  // Move C to its current slot. Its previous occurrence must be left out of the baseline.
  const { collisions } = X.whatIf({ topology, changes, candidate: changes[2], bufferMin: 0 });
  assert.deepEqual(collisions.map((e) => [e.services, e.already]), [[['First'], true], [['Second'], false]]);
});

test('whatIf splits a merged outage at the original outage boundaries and at the end of the candidate', () => {
  const topology = { services: [{ id: 's', name: 'Shop', structure: { k: 1, of: ['ci:a', 'ci:b'] } }] };
  const changes = [{ key: 'A', cis: ['a'], start: 0, end: 4 * H }, { key: 'B', cis: ['b'], start: H, end: 2 * H }];
  const candidate = { key: 'C', cis: ['b'], start: 0, end: 3 * H };
  const run = () => X.whatIf({ topology, changes, candidate, bufferMin: 0 }).collisions
    .map((e) => [e.start / H, e.end / H, e.with, e.already]);
  assert.deepEqual(run(), [[0, 1, ['A'], false], [1, 2, ['A'], true], [2, 3, ['A'], false]]);
  changes[1].end = 4 * H;
  assert.deepEqual(run(), [[0, 1, ['A'], false], [1, 3, ['A'], true]]);
});

test('whatIf counts previous exposure in a run-up and excludes unrelated services', () => {
  const topology = { services: [
    { id: 's', name: 'Shop', structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:c'] } },
    { id: 'e', name: 'Email', structure: { k: 1, of: ['ci:a', 'ci:d', 'ci:e'] } },
  ] };
  const changes = [
    { key: 'A', cis: ['a'], start: 0, end: 2 * H },
    { key: 'B', cis: ['b'], start: 0, end: 2 * H },
    { key: 'C', cis: ['c'], start: H, end: 2 * H },
  ];
  const candidate = { key: 'X', cis: ['b', 'd'], start: 0, end: H };
  const { exposures, collisions } = X.whatIf({ topology, changes, candidate, bufferMin: 0 });
  assert.deepEqual(collisions, []);
  assert.equal(exposures.length, 2);
  assert.deepEqual(exposures.find((e) => e.already), { with: ['A'], services: ['Shop'], start: 0, end: H, singlePoints: ['c'], already: true });
  assert.deepEqual(exposures.find((e) => !e.already), { with: ['A'], services: ['Email'], start: 0, end: H, singlePoints: ['e'], already: false });
});

test('whatIf lists all exposed points in each interval as partners join or leave', () => {
  const structure = { all: [{ k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }, { k: 1, of: ['ci:d', 'ci:e', 'ci:f'] }] };
  const topology = { services: [{ id: 's', name: 'Shop', structure }] };
  const changes = [{ key: 'A', cis: ['a'], start: 0, end: 2 * H }, { key: 'B', cis: ['d'], start: H, end: 2 * H }];
  const candidate = { key: 'X', cis: ['b', 'e'], start: 0, end: 2 * H };
  const { exposures } = X.whatIf({ topology, changes, candidate, bufferMin: 0 });
  assert.deepEqual(exposures.map((e) => [e.start, e.end, e.singlePoints]), [[0, H, ['c']], [H, 2 * H, ['c', 'f']]]);
  assert.deepEqual(exposures[1].alternatives, [['A'], ['B']]);
  assert.deepEqual(exposures[1].alternativePoints, [['c'], ['f']]);
});

test('whatIf separates new and existing single points on the same service in the same interval', () => {
  const structure = { all: [{ k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }, { k: 1, of: ['ci:d', 'ci:e', 'ci:f'] }] };
  const topology = { services: [{ id: 's', name: 'Shop', structure }] };
  const changes = ['a', 'b', 'd'].map((ci) => ({ key: ci.toUpperCase(), cis: [ci], start: 0, end: H }));
  const run = (cis) => X.whatIf({ topology, changes, candidate: { key: 'X', cis, start: 0, end: H }, bufferMin: 0 })
    .exposures.map((e) => [e.singlePoints, e.already, e.with]);
  assert.deepEqual(run(['e']), [[['f'], false, ['D']]]);
  assert.deepEqual(run(['b', 'e']), [[['c'], true, ['A']], [['f'], false, ['D']]]);
});
