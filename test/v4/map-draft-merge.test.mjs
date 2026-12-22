import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { topology as demoTopology } from '../../src/engine/demo.js';
import { importMap, exportCsv } from '../../src/engine/extras.js';
import { mergeMap } from '../../src/engine/mergeMap.js';

const csv = (...rows) => ['type,id,name,extra', ...rows].join('\n');
const input = (entry) => JSON.stringify(entry);

test('map draft adds a service to the demo using a group present only in the current map', () => {
  const current = demoTopology();
  const original = structuredClone(current);
  const draft = csv('service,payroll-report,Payroll reporting', 'depends,payroll-report,grp:g-core');
  const result = mergeMap(current, draft);

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.added.services, [{ id: 'payroll-report', name: 'Payroll reporting' }]);
  assert.deepEqual(result.topology.services.at(-1).structure, { all: ['grp:g-core'] });
  assert.deepEqual(result.topology.cis, original.cis);
  assert.deepEqual(result.topology.groups, original.groups);
  assert.deepEqual(result.topology.services.slice(0, -1), original.services);
  assert.deepEqual(current, original);
});

test('map draft replaces the same id in place and keeps the entries absent from the draft', () => {
  const current = demoTopology();
  const group = { ...current.groups[0], name: 'Both core switches', k: 2 };
  const draft = input({ groups: [group], cis: [current.cis[0]] });
  const result = mergeMap(current, draft);

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.changed, { services: [], groups: [{ id: group.id, name: group.name }], cis: [] });
  assert.deepEqual(result.topology.groups, [group, ...current.groups.slice(1)]);
  assert.deepEqual(result.topology.cis, current.cis);
  assert.deepEqual(result.topology.services, current.services);
  assert.deepEqual(importMap(JSON.stringify(result.topology)).topology, result.topology);
});

test('map draft reports only changed values after filling importer defaults', () => {
  const current = { cis: [{ id: 'node' }], groups: [{ id: 'path', of: ['ci:node'] }],
    services: [{ id: 'shop', structure: 'grp:path' }] };
  const result = mergeMap(current, input(current));

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.added, { services: [], groups: [], cis: [] });
  assert.deepEqual(result.changed, { services: [], groups: [], cis: [] });
  assert.deepEqual(result.topology.groups[0], { id: 'path', name: 'path', k: 1, kAssumed: true, of: ['ci:node'] });
});

test('map draft uses the importer to check the full merged topology, including cycles involving current groups', () => {
  const current = { cis: [{ id: 'node' }], groups: [{ id: 'a', k: 1, of: ['ci:node'] },
    { id: 'b', k: 1, of: ['grp:a'] }], services: [{ id: 'shop', structure: 'grp:b' }] };
  const result = mergeMap(current, input({ groups: [{ id: 'a', k: 1, of: ['grp:b'] }] }));

  assert.equal(result.ok, false);
  assert.equal(result.topology, null);
  assert.deepEqual(result.errors, [{ path: '$.groups[0].id', message: 'Groups refer to each other in a loop: a -> b -> a.' }]);
});

test('map draft keeps separate CSV errors and their physical lines after a multiline name', () => {
  const result = mergeMap(demoTopology(), csv('service,shipping,"Shipping\nstatus"',
    'depends,shipping,unknown-switch', 'depends,shipping,grp:unknown-group'));

  assert.equal(result.ok, false);
  assert.equal(result.topology, null);
  assert.deepEqual(result.errors, [
    { line: 4, message: "Service 'shipping': unknown reference 'unknown-switch' (no item has that id)." },
    { line: 5, message: "Service 'shipping': unknown reference 'unknown-group' (no group has that id)." },
  ]);
});

test('map draft keeps separate JSON paths for nested missing references in a wrapped draft', () => {
  const draft = input({ topology: { groups: [{ id: 'cache', of: ['ci:missing'] }],
    services: [{ id: 'shipping', structure: { all: ['grp:g-core', { all: ['grp:missing'] }] } }] } });
  const result = mergeMap(demoTopology(), draft);

  assert.equal(result.ok, false);
  assert.equal(result.topology, null);
  assert.deepEqual(result.errors.map(({ path }) => path), ['$.topology.groups[0].of[0]', '$.topology.services[0].structure.all[1].all[0]']);
});

test('map draft cannot overwrite an id belonging to another type or accept repeated rows', () => {
  const current = demoTopology();
  const draft = input({ cis: [{ id: 'g-core' }, { id: 'new' }, { id: 'new' }] });
  const result = mergeMap(current, draft);

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), ['$.cis[2].id', '$.cis[0].id']);
  assert.equal(current.groups[0].id, 'g-core');
});

test('map draft points a structural error to its owning JSON field', () => {
  const draft = input({ services: [{ id: 'no-parts' }, { id: 'inline', structure: {
    all: [{ k: 2, of: ['ci:core-sw-1'] }, false],
  } }] });
  const result = mergeMap(demoTopology(), draft);

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), [
    '$.services[0].structure', '$.services[1].structure.all[0].k', '$.services[1].structure.all[1]',
  ]);
});

test('map draft can create the first map using the same defaults and suggestions as the importer', () => {
  const sample = readFileSync(new URL('../../samples/tiny-map.csv', import.meta.url), 'utf8');
  const expected = importMap(sample);
  const result = mergeMap(null, sample);

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.topology, expected.topology);
  assert.deepEqual(result.suggestions, expected.suggestions);
  assert.deepEqual(result.report.unconfirmedGroups, ['g-db']);
});

test('map draft accepts classic CSV over an Assets map and preserves existing item labels', () => {
  const current = { cis: [{ id: 'Core switch', assetKey: 'HW-1', name: 'Core switch' }],
    groups: [{ id: 'core', k: 1, of: ['ci:Core switch'] }], services: [{ id: 'site', structure: 'grp:core' }] };
  const result = mergeMap(current, csv('service,shop,Shop', 'depends,shop,core', 'depends,shop,ci:Core switch'));

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.equal(result.topology.cis[0].assetKey, 'HW-1');
  assert.deepEqual(result.topology.services.at(-1).structure, { all: ['grp:core', 'ci:Core switch'] });
});

test('map draft treats hostile names as values and preserves them through a structured CSV export', () => {
  const name = '# [link](https://example.invalid)\n```json\n' + '🚩'.repeat(5_000);
  const current = { cis: [{ id: 'node' }], groups: [], services: [{ id: 'shop', name, structure: 'ci:node' }] };
  const imported = importMap(current);
  const exported = exportCsv(imported.topology);
  const result = mergeMap(null, exported);

  assert.match(exported, /,extra-json/);
  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.equal(result.topology.services[0].name, name);
  assert.equal(result.added.services[0].name, name);
});

test('map draft keeps the saved name, type, data centre, cost and minimum of an entry it only mentions', () => {
  const current = demoTopology();
  const original = structuredClone(current);
  const app = original.groups.find((g) => g.k === 2);
  const draft = csv('ci,lb-1,lb-1,', 'ci,lb-2,,', 'ci,inv-app-1,inv-app-1,', `group,${app.id},,`,
    ...app.of.map((node) => `member,${app.id},${node.replace('ci:', '')},`),
    'service,invoicing,Invoicing,', 'depends,invoicing,lb-1,', 'depends,invoicing,inv-app-1,', `depends,invoicing,${app.id},`);
  const result = mergeMap(current, draft);

  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.changed, { services: [], groups: [], cis: [] });
  assert.deepEqual(result.topology.cis.filter((c) => c.id.startsWith('lb-')), original.cis.filter((c) => c.id.startsWith('lb-')));
  assert.deepEqual(result.topology.groups.find((g) => g.id === app.id), app);
});

test('map draft still changes what it states: a name, a type or a minimum', () => {
  const current = demoTopology();
  const result = mergeMap(current, csv('ci,lb-1,Edge balancer,type=Appliance', 'group,g-lb,Load balancers,k=2', 'member,g-lb,lb-1,', 'member,g-lb,lb-2,'));
  assert.equal(result.ok, true, result.report.errors.join('\n'));
  const lb = result.topology.cis.find((c) => c.id === 'lb-1');
  assert.deepEqual([lb.name, lb.type, lb.dc], ['Edge balancer', 'Appliance', 'DC1']);
  assert.equal(result.topology.groups.find((g) => g.id === 'g-lb').k, 2);
  assert.deepEqual([result.changed.cis.length, result.changed.groups.length], [1, 1]);
});

test('map draft that knows less about a saved group does not remove what each member needs', () => {
  const current = demoTopology();
  const saved = current.groups.find((group) => group.id === 'g-pay-db');
  const pair = ['member,g-pay-db,pay-db-1', 'member,g-pay-db,pay-db-2'];
  const invoicing = ['service,invoicing,Invoicing', 'depends,invoicing,g-pay-db'];
  const result = mergeMap(current, csv('group,g-pay-db,Payroll database pair,k=1', ...pair, ...invoicing));
  assert.equal(result.ok, true, result.report.errors.join('\n'));
  assert.deepEqual(result.topology.groups.find((group) => group.id === 'g-pay-db').of, saved.of);
  assert.deepEqual(result.kept, [{ id: 'g-pay-db', name: saved.name }]);
  assert.deepEqual(result.changed.groups, []);
  assert.ok(result.report.warnings.some((w) => /more detail on the map/.test(w)));

  // The same description under a new id points at the saved group.
  const renamed = mergeMap(current, csv('group,g-inv-db,Invoicing database', 'member,g-inv-db,pay-db-1', 'member,g-inv-db,pay-db-2',
    'service,invoicing,Invoicing', 'depends,invoicing,g-inv-db'));
  assert.deepEqual(renamed.added.groups, []);
  assert.deepEqual(renamed.reused, [{ name: 'Invoicing database', id: 'g-pay-db', savedName: saved.name, detailed: true }]);
  assert.deepEqual(renamed.topology.services.at(-1).structure, { all: ['grp:g-pay-db'] });

  // A stated minimum is a new fact and still counts.
  const both = mergeMap(current, csv('group,g-pay-db,,k=2', ...pair, ...invoicing));
  assert.deepEqual(both.changed.groups, [{ id: 'g-pay-db', name: saved.name }]);
  assert.equal(both.topology.groups.find((group) => group.id === 'g-pay-db').k, 2);
  assert.deepEqual(both.topology.groups.find((group) => group.id === 'g-pay-db').of, saved.of);

  // Different members are a real change, not a shorter description.
  const other = mergeMap(current, csv('group,g-pay-db,Payroll database', 'member,g-pay-db,pay-db-1', 'member,g-pay-db,dns-1', ...invoicing));
  assert.deepEqual(other.kept, []);
  assert.deepEqual(other.changed.groups, [{ id: 'g-pay-db', name: 'Payroll database' }]);
});

test('map draft warns when a service needs two items that cover for each other on the map', () => {
  const current = demoTopology();
  const wrong = mergeMap(current, csv('service,invoicing,Invoicing', 'depends,invoicing,pay-db-1', 'depends,invoicing,pay-db-2'));
  assert.equal(wrong.ok, true, wrong.report.errors.join('\n'));
  assert.equal(wrong.doubts.length, 1);
  assert.match(wrong.doubts[0], /"Invoicing" needs pay-db-1 and pay-db-2 at the same time here\. In "Payroll database \(primary \/ replica\)" they cover for each other\..*depend on g-pay-db instead/);
  assert.ok(wrong.report.warnings.includes(wrong.doubts[0]));
  for (const rows of [['depends,invoicing,g-pay-db'], ['depends,invoicing,pay-db-1', 'depends,invoicing,dns-1'], ['depends,invoicing,pay-db-1', 'depends,invoicing,san-a']]) {
    assert.deepEqual(mergeMap(current, csv('service,invoicing,Invoicing', ...rows)).doubts, [], rows.join());
  }
  const both = { ...current, groups: current.groups.map((group) => group.id === 'g-pay-db' ? { ...group, k: 2 } : group) };
  assert.deepEqual(mergeMap(both, csv('service,invoicing,Invoicing', 'depends,invoicing,pay-db-1', 'depends,invoicing,pay-db-2')).doubts, []);
});

test('map draft uses a saved group with the same members instead of a second one with its own minimum', () => {
  const current = demoTopology();
  const draft = (k) => csv('ci,inv-db-1,Invoicing database,', `group,g-inv-lb,Invoicing load balancers,${k}`, 'member,g-inv-lb,lb-2,', 'member,g-inv-lb,lb-1,',
    'service,invoicing,Invoicing,', 'depends,invoicing,g-inv-lb,', 'depends,invoicing,inv-db-1,');
  for (const k of ['', 'k=1']) {
    const result = mergeMap(current, draft(k));
    assert.equal(result.ok, true, result.report.errors.join('\n'));
    assert.deepEqual(result.added.groups, []);
    assert.deepEqual(result.reused, [{ name: 'Invoicing load balancers', id: 'g-lb', savedName: 'Load balancers' }]);
    assert.deepEqual(result.topology.services.at(-1).structure, { all: ['grp:g-lb', 'ci:inv-db-1'] });
    assert.ok(result.report.warnings.some((w) => /same members as "Load balancers"/.test(w)));
  }
  const stricter = mergeMap(current, draft('k=2'));
  assert.deepEqual(stricter.added.groups, [{ id: 'g-inv-lb', name: 'Invoicing load balancers' }], 'a different minimum is a different requirement');
  assert.deepEqual(stricter.reused, []);
});
