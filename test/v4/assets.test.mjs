import assert from 'node:assert/strict';
import test from 'node:test';
import demo from '../../src/engine/demo.js';
import engine from '../../src/engine/index.js';
import { importMap, exportCsv } from '../../src/engine/extras.js';
import { site, handlers, svc, store, memory, jira, now, minute, day, context, item, enable, stored, subject, payload, config as jiraConfig } from '../v3/site.mjs';
import { buildMap, mapDiff, summarizeMapChange, MAX_OBJECTS } from '../../src/backend/assetsMap.js';
import { attr, fakeAssets, selection, recorded } from './assets-fixture.mjs';
const { ciMatcher } = await import('../../src/backend/fields.js');
const { kvs } = await import('@forge/kvs');

const invoke = async (method, payload = {}) => {
  const r = await handlers.adminHandler[method]({ payload, context });
  assert.equal(r.ok, true, r.error);
  return r.data;
};
const preview = (config = selection) => invoke('assetsPreview', { config });
const apply = (p, config = selection, extra = {}) => invoke('assetsApply', { config, previewHash: p.previewHash, ...extra });
const connect = async () => apply(await preview());
const tick = () => handlers.hourlySync({}, {});

site('Assets · site dropdowns honor the actual schema, type and numeric attributes, including renamed fields', async (t) => {
  const state = fakeAssets(t);
  assert.deepEqual((await invoke('assetsSchemas')).schemas.at(-1), { id: '7', name: 'Riverside service map' });
  state.attrs[52][4].name = 'Min copies';
  state.types[2].name = 'Produits';
  state.attrs[51].push({ id: '271', type: 1, referenceObjectType: { objectSchemaId: '99' } });
  const options = await invoke('assetsOptions', { schemaId: '7' });
  assert.equal(options.types[2].name, 'Produits');
  assert.equal(options.numbers[0].name, 'Min copies');
  assert.deepEqual(options.numbers.map((n) => n.id), ['258', '260', '261', '262']);
  assert.deepEqual(options.texts.filter((n) => n.typeId === '51').map((n) => n.id), ['246', '255', '256']);
  assert.deepEqual(options.references.map((n) => n.id), ['257', '259', '263', '264']);
  assert.equal((await preview()).report.groups, 19);
  assert.match(state.calls.find((r) => r.ql).ql, /objectType = "Produits"/);
  assert.ok(state.calls.every((r) => r.who === 'asUser' && (r.ql ? r.method === 'POST' : r.method === 'GET')));
});

site('Assets · recorded services, group, CIs and demo completion give every demo verdict, cause, time and rate', async (t) => {
  const state = fakeAssets(t);
  const before = await store.getTopology();
  const p = await preview();
  assert.equal(p.ok, true, p.report.errors.join(' '));
  assert.deepEqual(await store.getTopology(), before);
  assert.deepEqual([p.report.cis, p.report.groups, p.report.services], [45, 19, 8]);
  assert.equal(p.diff.cis.added.length, 45);
  assert.deepEqual(p.diff.groups.removed, ['Pair']);
  assert.equal(p.topology.services.find((s) => s.name === 'Payroll').offHoursCostPerHour, 4000);
  assert.deepEqual(p.topology.groups.find((g) => g.id === 'RSM-54').of,
    [{ all: ['ci:pay-db-1', 'ci:san-a'] }, { all: ['ci:pay-db-2', 'ci:san-b'] }]);
  assert.equal(recorded.aqlPage.hasMoreResults, false);
  assert.equal(recorded.aqlPage.total, 72);
  assert.ok(state.calls.some((r) => r.path.includes('startAt=7&maxResults=25')));
  const changes = demo.changes(now).map((c) => ({ ...c, key: c.ref }));
  const analyze = (topology) => engine.analyze({ topology, changes, bufferMin: 30, now: now - 1 });
  const expected = analyze(demo.topology());
  const actual = analyze(p.topology);
  assert.equal(Object.keys(actual.perChange).length, 25);
  assert.deepEqual(actual.totals, expected.totals);
  assert.equal(actual.naiveCount, expected.naiveCount);
  for (const { key } of changes) {
    const { lastPaths, ...a } = actual.perChange[key];
    const { lastPaths: old, ...b } = expected.perChange[key];
    assert.deepEqual(a, b, key);
    const notes = (xs) => xs.map((x) => [x.from, x.to, [...x.items].sort(), [...x.services].sort()]);
    assert.deepEqual(notes(lastPaths), notes(old));
  }
  const describe = (events) => events.map((e) => [e.start, e.end, e.changes, e.alternatives,
    e.services.map((s) => [s.name, s.minutes, s.users, s.costPerHour, s.alternatives]).sort()]);
  for (const kind of ['collisions', 'exposures', 'alone']) assert.deepEqual(describe(actual[kind]), describe(expected[kind]));
  await apply(p);
  const setup = await svc.setup();
  assert.equal(setup.settings.assets.schemaName, 'Riverside service map');
  assert.equal(setup.settings.assets.readAt, now);
  assert.equal(setup.settings.mapSource, 'assets');
  assert.deepEqual(importMap(setup.mapCsv).topology, p.topology);
  assert.doesNotMatch(JSON.stringify([...memory]), /objectAttributeValues|workspaceId|avatar|2026-12-21T/);
});

site('Assets · a scoped AQL filter can select one service and omit a dependency attribute', async (t) => {
  const state = fakeAssets(t);
  state.service = 'Payroll';
  const p = await preview({ ...selection, aql: 'Name = "Payroll"', excluded: ['257'] });
  assert.equal(p.report.services, 1);
  assert.ok(!p.topology.cis.some((c) => c.id === 'san-a'));
  assert.deepEqual(p.topology.groups.find((g) => g.id === 'RSM-54').of, ['ci:pay-db-1', 'ci:pay-db-2']);
  assert.equal(state.calls.find((r) => r.ql).ql, 'objectSchemaId = 7 AND (Name = "Payroll")');
  await assert.rejects(preview({ ...selection, aql: 'Name=x ORDER BY Name' }), /ORDER BY/);
  state.service = 'Gone';
  await assert.rejects(preview(), /no business services/);
});

site('Assets · original key, multi-word label and a bare qualified object all identify the same item', async (t) => {
  const state = fakeAssets(t);
  state.rows.find((r) => r.id === '40').label = 'East server';
  await connect();
  const check = (configurationItems) => handlers.actCheckWindow({ configurationItems, start: '2027-01-05 02:00' });
  assert.match(await check('East server'), /East server down/);
  assert.equal(await check('RSM-40'), await check('East server'));
  const matcher = ciMatcher(await store.getTopology());
  const parsed = matcher.parse([{ objectId: '40', workspaceId: 'w', id: 'w:40' }], { ciField: { kind: 'assets' } });
  assert.deepEqual(parsed.cis, ['East server']);
});

site('Assets · ignore cross-schema references and never count the same member twice', async (t) => {
  const state = fakeAssets(t);
  const group = state.rows.find((n) => n.id === '54');
  const members = group.attributes.find((a) => a.objectTypeAttributeId === '259').objectAttributeValues;
  members.push(members[0], { referencedObject: { id: '590', objectKey: 'EX-590', objectType: { objectSchemaId: '9' } } });
  const p = await preview();
  assert.equal(p.topology.groups.find((g) => g.id === 'RSM-54').of.length, 2);
  assert.ok(!state.calls.some((r) => r.ql?.includes('590')));
});

site('Assets · loading and removing the demo pauses, then restores the team connection', async (t) => {
  const state = fakeAssets(t);
  await connect();
  const previous = await store.getTopology();
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  assert.equal((await svc.setup()).settings.assets, null);
  state.calls = [];
  await tick();
  assert.equal(state.calls.length, 0);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal((await svc.setup()).settings.mapSource, 'assets');
  assert.deepEqual(await store.getTopology(), previous);
  await tick();
  assert.ok(state.calls.length);
  assert.ok(state.calls.every((r) => r.who === 'asApp'));
});

site('Assets · numeric fields are optional, missing values warn, changed metadata is an error', async (t) => {
  const state = fakeAssets(t);
  const noMin = await preview({ schemaId: '7', typeId: '53' });
  assert.equal(noMin.report.groups, 0);
  assert.equal(noMin.report.cis, 64);
  assert.equal(noMin.topology.services[0].users, 0);
  state.rows.find((n) => n.id === '54').attributes = state.rows.find((n) => n.id === '54').attributes.filter((a) => a.objectTypeAttributeId !== '258');
  const p = await preview();
  assert.equal(p.report.groups, 18);
  assert.ok(p.report.warnings.some((s) => /RSM-54.*treated as an item/.test(s)));
  state.attrs[52] = [];
  await assert.rejects(preview(), /attribute 258 is missing/);
});

site('Assets · recorded text, aliases, missing mappings, changing metadata and blanks stay distinct', async (t) => {
  const state = fakeAssets(t);
  const config = { ...selection, itemType: '255', location: '256' };
  await assert.rejects(preview({ ...config, itemType: '258' }), /text attribute 258 is missing/);
  await assert.rejects(preview({ ...config, location: '243' }), /text attribute 243 is missing/);
  const p = await preview(config);
  assert.deepEqual(p.notRead, []);
  for (const { id, type, dc } of demo.topology().cis) {
    const row = p.topology.cis.find((c) => c.id === id);
    assert.deepEqual([row.type, row.dc], [type, dc]);
  }
  await apply(p, config);
  const saved = await store.getTopology();
  const unmapped = await preview(selection);
  assert.deepEqual(unmapped.notRead, ['Item types', 'Data centres']);
  assert.deepEqual(unmapped.diff.cis.edits, {});
  assert.deepEqual(unmapped.diff.cis.changed, []);
  assert.equal(unmapped.topology.cis[0].dc, '');
  const field = state.rows.find((r) => r.id === '40').attributes.find((a) => a.objectTypeAttributeId === '256');
  field.objectAttributeValues = [{ value: 'DC2' }, { value: 'DC3' }];
  await assert.rejects(preview(config), /RSM-40.*one text value/);
  field.objectAttributeValues = [];
  const blank = await preview(config);
  assert.ok(blank.report.warnings.includes('Data centres · 1 blank in Assets.'));
  assert.deepEqual(blank.diff.cis.edits, { 'Data centres removed': 1 });
  field.objectAttributeValues = [{ value: '  São Paulo  ' }];
  await assert.rejects(apply(p, config), /changed/);
  assert.deepEqual(await store.getTopology(), saved);
  await tick();
  const changed = await store.getTopology();
  assert.equal(changed.cis.find((c) => c.id === 'pay-db-1').dc, 'São Paulo');
  state.attrs[51] = state.attrs[51].filter((a) => a.id !== '256');
  await tick();
  assert.match((await store.getSettings()).assets.error, /text attribute 256 is missing/);
  assert.deepEqual(await store.getTopology(), changed);
});

site('Assets · a location attribute on only one item type does not report other types as removed', async (t) => {
  const state = fakeAssets(t);
  const config = { ...selection, itemType: '255', location: '256' };
  await apply(await preview(config), config);
  const other = { id: '99', name: 'Disk', objectSchemaId: '7' };
  state.types.push(other);
  state.attrs[99] = state.attrs[51].filter((a) => a.id !== '256');
  const disk = state.rows.find((r) => r.id === '16');
  disk.objectType = other;
  disk.attributes = disk.attributes.filter((a) => a.objectTypeAttributeId !== '256');
  const p = await preview(config);
  assert.deepEqual(p.notRead, ['Data centres · 1 item']);
  assert.deepEqual(p.diff.cis.edits, {});
  assert.equal(p.topology.cis.find((ci) => ci.id === 'san-a').dc, '');
});

test('Assets · confirmed groups use only direct, distinct peers of one object type and preserve series', () => {
  const node = (key, typeId, refs, data) => ({ key, name: key, typeId, typeName: 'Server', refs, ...data });
  const nodes = [
    node('A', '1', ['a', 'b', 'a', 'c', 'existing'], { service: true }),
    node('B', '1', ['a', 'b', 'c'], { service: true }),
    node('Parent', '1', ['A'], { service: true }),
    node('a', '2', ['disk1']), node('b', '2', ['disk2']), node('c', '3', []),
    node('disk1', '2', []), node('disk2', '2', []),
    node('existing', '2', ['leaf'], { minimum: 1 }), node('leaf', '2', []),
  ];
  const initial = buildMap(nodes);
  assert.deepEqual(initial.suggestions.map((s) => [s.service, s.items, s.k]), [['A', ['a', 'b'], null], ['B', ['a', 'b'], null]]);
  const [a, b] = initial.suggestions;
  assert.notEqual(a.id, b.id);
  const result = buildMap([...nodes].reverse(), [{ id: a.id, k: 1 }]);
  const checked = importMap(result.topology);
  assert.ok(checked.ok, checked.report.errors.join(' '));
  const { services, groups } = checked.topology;
  const group = groups.find((g) => g.id === a.id);
  assert.deepEqual(group.of, [{ all: ['ci:a', 'ci:disk1'] }, { all: ['ci:b', 'ci:disk2'] }]);
  assert.deepEqual(services[0].structure.all, ['ci:c', 'grp:existing', 'grp:' + a.id]);
  assert.deepEqual(services[2].structure, services[0].structure);
  assert.deepEqual(services[1].structure, initial.topology.services[1].structure);
  const run = (topology) => engine.analyze({ topology, changes: [
    { key: 'JOB-1', cis: ['disk1'], start: now, end: now + minute },
  ], bufferMin: 0, now: now - 1 });
  assert.deepEqual(run(initial.topology).alone[0].services.map((s) => s.id).sort(), ['A', 'B', 'Parent']);
  assert.deepEqual(run(checked.topology).alone[0].services.map((s) => s.id), ['B']);
});

site('Assets · local choices are preview-bound, survive renames and stop safely on membership drift', async (t) => {
  const state = fakeAssets(t);
  const first = await preview();
  const [group] = first.suggestions;
  assert.deepEqual(group.items, ['san-b', 'dwh-1']);
  const choice = { id: group.id, k: 1 };
  const config = { ...selection, overrides: [choice] };
  assert.equal(first.topology.groups.some((g) => g.id === group.id), false);
  await assert.rejects(apply(first, config), /changed/);
  for (const invalid of [{}, [choice, choice], [{ ...choice, k: 1.5 }], [{ ...choice, k: 0 }], [{ id: 'RSM-54', k: 1 }]]) {
    await assert.rejects(preview({ ...selection, overrides: invalid }), /group choices/);
  }
  await assert.rejects(preview({ ...selection, overrides: [{ ...choice, k: 3 }] }), /needs 3 of 2/);
  const p = await preview(config);
  assert.equal(p.suggestions[0].k, 1);
  assert.deepEqual(p.topology.groups.find((g) => g.id === choice.id).of, ['ci:san-b', 'ci:dwh-1']);
  await assert.rejects(apply(p, { ...selection, overrides: [{ ...choice, k: 2 }] }), /changed/);
  await apply(p, config);
  const saved = (await store.getSettings()).assets.config;
  assert.deepEqual(saved.overrides, [choice]);
  const revision = await store.getRevision();
  state.rows.reverse();
  const selected = await preview(saved);
  assert.deepEqual(selected.suggestions, p.suggestions);
  await tick();
  assert.equal(await store.getRevision(), revision);
  state.rows.find((r) => r.id === '37').label = 'warehouse';
  await tick();
  const changed = await store.getTopology();
  assert.deepEqual(changed.groups.find((g) => g.id === choice.id).of, ['ci:san-b', 'ci:warehouse']);
  const deps = state.rows.find((r) => r.id === '71').attributes.find((a) => a.objectTypeAttributeId === '264').objectAttributeValues;
  // Same group length, different identity. The new peer was never approved.
  deps[0].referencedObject = { id: '16', objectKey: 'RSM-16', objectType: recorded.types[0] };
  await assert.rejects(preview(saved), /membership changed.*Clear group choices/);
  await tick();
  assert.match((await store.getSettings()).assets.error, /kept the previous map.*membership changed/);
  assert.deepEqual(await store.getTopology(), changed);
  const reset = await preview(selection);
  assert.notEqual(reset.suggestions[0].id, choice.id);
  await apply(reset);
  assert.deepEqual((await store.getSettings()).assets.config.overrides, []);
  assert.ok(state.calls.every((r) => r.method === 'GET' || (r.method === 'POST' && r.ql && r.path.includes('/object/aql?'))));
});

site('Assets · with Item type mapped, direct peers need the same nonblank value and object type', async (t) => {
  const state = fakeAssets(t);
  const config = { ...selection, itemType: '255' };
  const [fallback] = (await preview()).suggestions;
  assert.deepEqual(fallback.items, ['san-b', 'dwh-1']);
  assert.deepEqual((await preview(config)).suggestions, []);
  const choice = { id: fallback.id, k: 1 };
  await assert.rejects(preview({ ...config, overrides: [choice] }), /membership changed/);

  const san = state.rows.find((row) => row.label === 'san-b');
  const dwh = state.rows.find((row) => row.label === 'dwh-1');
  const kind = (row) => row.attributes.find((a) => a.objectTypeAttributeId === '255').objectAttributeValues[0];
  kind(dwh).value = kind(san).value;
  const [peer] = (await preview(config)).suggestions;
  assert.deepEqual([peer.id, peer.itemType, peer.items], [fallback.id, kind(san).value, fallback.items]);

  const other = { id: '99', name: 'Other configuration item', objectSchemaId: '7' };
  state.types.push(other);
  state.attrs[other.id] = state.attrs['51'];
  dwh.objectType = other;
  assert.deepEqual((await preview(config)).suggestions, []);
  dwh.objectType = san.objectType;
  kind(dwh).value = kind(san).value = '';
  assert.deepEqual((await preview(config)).suggestions, []);
  assert.deepEqual((await preview()).suggestions, [fallback]);
});

site('Assets · malformed references, cycles, impossible votes and empty services identify the offending keys', async (t) => {
  const state = fakeAssets(t);
  const find = (id) => state.rows.find((o) => o.id === id);
  find('16').attributes.push(attr(257, { ...find('40'), attributes: [] }));
  await assert.rejects(preview(), /cycle.*RSM-16.*RSM-40/);
  find('16').attributes.pop();
  find('54').attributes.find((a) => a.objectTypeAttributeId === '258').objectAttributeValues[0].value = '3';
  await assert.rejects(preview(), /RSM-54.*3 of 2/);
  find('65').attributes = [];
  await assert.rejects(preview(), /RSM-65.*no dependencies/);
  state.rows = state.rows.filter((n) => n.id !== '37');
  await assert.rejects(preview(), /RSM-37/);
});

site('Assets · page drift, an empty middle page, duplicate objects and cap overrun cannot be applied', async (t) => {
  const state = fakeAssets(t);
  state.onPage = (p) => p.startAt ? { ...p, total: p.total + 1 } : p;
  await assert.rejects(preview(), /incomplete/);
  state.onPage = (p) => ({ ...p, values: [] });
  await assert.rejects(preview(), /incomplete/);
  state.onPage = (p) => ({ ...p, total: MAX_OBJECTS + 1 });
  await assert.rejects(preview(), /2,000 objects near RSM-/);
  state.onPage = (p) => ({ ...p, hasMoreResults: true });
  await assert.rejects(preview(), /incomplete total/);
  state.onPage = (p) => ({ ...p, values: p.values.map(() => p.values[0]) });
  await assert.rejects(preview(), /unexpected object/);
  assert.equal((await store.getTopology()).cis.length, 3);
});

site('Assets · 2,000 reachable objects fit in 81 clamped AQL pages and number 2,001 is refused by key', async (t) => {
  const state = fakeAssets(t);
  assert.equal(MAX_OBJECTS, 2000);
  const objects = Array.from({ length: 2000 }, (_, i) => ({
    id: String(i + 1), objectKey: 'CI-' + (i + 1), label: 'edge-' + i, objectType: recorded.types[0],
  }));
  const service = { id: '2001', objectKey: 'CI-2001', label: 'Fleet', objectType: recorded.types[2],
    attributes: [attr(264, ...objects.slice(0, 1999))] };
  state.rows = [service, ...objects.map((o) => ({ ...o, attributes: [] }))];
  state.page = 25;
  const p = await preview();
  assert.ok(p.ok, p.report.errors.join(' '));
  assert.equal(p.report.cis, 1999);
  assert.equal(p.suggestions[0].items.length, 1999);
  const pages = state.calls.filter((r) => r.ql);
  assert.equal(pages.length, 1 + Math.ceil(1999 / 25));
  assert.equal(new Set(pages.slice(1).map((r) => r.ql)).size, 20);
  assert.ok(pages.slice(1).every((r) => r.ql.split(',').length <= 100));
  assert.ok(Buffer.byteLength(JSON.stringify(p.topology)) <= 200000);
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 5000000);
  await apply(p);
  assert.ok([...memory.values()].every((v) => Buffer.byteLength(JSON.stringify(v)) < 240 * 1024));
  state.calls = [];
  state.page = 100;
  await tick();
  assert.equal(state.calls.filter((r) => r.ql).length, 21);
  assert.ok(state.calls.every((r) => r.who === 'asApp'));
  assert.equal((await store.getSettings()).assets.error, '');
  service.attributes = [attr(264, ...objects)];
  await assert.rejects(preview(), /2,000 objects near CI-2000/);
  await tick();
  assert.match((await store.getSettings()).assets.error, /kept the previous map.*2,000/);
  assert.deepEqual(await store.getTopology(), p.topology);
});

site('Assets · 500 local groups on 1,000 peers fit the existing KVS and resolver ceilings', async (t) => {
  const state = fakeAssets(t);
  const types = Array.from({ length: 500 }, (_, i) => ({ id: String(i + 100), name: 'Web ' + i, objectSchemaId: '7' }));
  state.types.push(...types);
  for (const type of types) state.attrs[type.id] = [];
  const items = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i + 1), objectKey: 'CI-' + (i + 1), label: 'edge-' + i, objectType: types[Math.floor(i / 2)],
  }));
  const service = { id: '2001', objectKey: 'CI-2001', label: 'Fleet', objectType: recorded.types[2], attributes: [attr(264, ...items)] };
  state.rows = [service, ...items.map((row) => ({ ...row, attributes: [] }))];
  state.page = 25;
  const { suggestions } = await preview();
  const config = { ...selection, overrides: suggestions.map(({ id }) => ({ id, k: 1 })) };
  const p = await preview(config);
  assert.ok(p.ok, p.report.errors.join(' '));
  assert.equal(p.report.groups, 500);
  assert.ok(Buffer.byteLength(JSON.stringify({ config, previewHash: p.previewHash })) < 500000);
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 5000000);
  await apply(p, config);
  assert.equal((await store.getSettings()).assets.config.overrides.length, 500);
  assert.ok([...memory.values()].every((v) => Buffer.byteLength(JSON.stringify(v)) < 240 * 1024));
  assert.ok(Buffer.byteLength(JSON.stringify(await svc.setup())) < 5000000);
  await assert.rejects(preview({ ...selection, overrides: [...config.overrides, config.overrides[0]] }), /500 groups/);
});

site('Assets · an incomplete final page, timeout or data outside the requested ID batch cannot replace a map', async (t, advance) => {
  const state = fakeAssets(t);
  const before = await store.getTopology();
  const p = await preview();
  const last = state.calls.filter((r) => r.ql).at(-1).ql;
  state.onPage = (page, ql) => ql === last && page.isLast ? { ...page, isLast: false } : page;
  await assert.rejects(apply(p), /incomplete/);
  state.onPage = (page, ql) => {
    if (ql === last && page.isLast) advance(13000);
    return page;
  };
  await assert.rejects(preview(), /timed out.*Narrow/);
  await assert.rejects(apply(p), /timed out.*Narrow/);
  assert.deepEqual(await store.getTopology(), before);
  state.onPage = (page, ql) => ql.includes('objectId IN') ? { ...page, values: [{ id: '999' }, ...page.values.slice(1)] } : page;
  await assert.rejects(apply(p), /incomplete/);
  assert.deepEqual(await store.getTopology(), before);
  state.onPage = null;
  await apply(p);
  state.onPage = (page, ql) => {
    if (ql === last && page.isLast) advance(23000);
    return page;
  };
  await tick();
  assert.equal((await store.getSettings()).assets.error, '');
  state.rows.find((r) => r.id === '40').label = 'do not publish';
  state.onPage = (page, ql) => {
    if (ql === last && page.isLast) advance(24000);
    return page;
  };
  await tick();
  assert.match((await store.getSettings()).assets.error, /timed out/);
  assert.deepEqual(await store.getTopology(), p.topology);
});

site('Assets · stale excluded references and malformed numbers require a new selection or a correction', async (t) => {
  const state = fakeAssets(t);
  await assert.rejects(preview({ ...selection, excluded: ['5678'] }), /excluded Assets reference/);
  const g = state.rows.find((r) => r.id === '54');
  const original = g.attributes;
  g.attributes = [attr(258, 'wrong'), attr(259)];
  await assert.rejects(preview(), /RSM-54.*number/);
  g.attributes = [attr(258, 1), attr(259, { id: '99' })];
  await assert.rejects(preview(), /RSM-54.*incomplete reference/);
  g.attributes = [...original, attr(258, 2)];
  await assert.rejects(preview(), /RSM-54.*repeated attributes/);
});

test('Assets · a missing item marker can never name a CI, even on a JSON re-import', () => {
  for (const name of ['(no configuration items)', '(Assets object 41)', '(unidentified Assets object)', '(Assets label and key disagree)']) {
    const { topology, warnings } = buildMap([{ key: 'T-1', name: 'Shop', service: true, refs: ['T-2'] }, { key: 'T-2', name, refs: [] }]);
    assert.match(warnings[0], /T-2/);
    assert.equal(topology.cis[0].id, 'T-2');
    assert.equal(importMap(topology).ok, true);
    topology.cis[0].id = name;
    topology.services[0].structure = 'ci:' + name;
    assert.equal(importMap(topology).ok, false);
  }
});

test('Assets · series of CIs, nested services and groups, duplicate links, labels, aliases and Unicode survive export', () => {
  const node = (n, name, links, fields) => ({ key: 'MAP-' + n, name, refs: links.map((x) => 'MAP-' + x), ...fields });
  const raw = buildMap([
    node(1, 'Billing', [2, 3], { service: true }), node(2, 'Checkout', [3], { service: true }),
    node(3, 'Group', [4, 5, 4], { minimum: 1 }), node(4, 'Main', [6]), node(5, 'main', []),
    node(6, 'Réseau 1', [7]), node(7, 'MAP-4', []),
  ]);
  const parsed = importMap(raw.topology);
  assert.equal(parsed.ok, true, parsed.report.errors.join(' '));
  const map = parsed.topology;
  assert.deepEqual(map.cis.map((c) => c.id), ['MAP-4', 'MAP-5', 'Réseau 1', 'MAP-7']);
  assert.deepEqual(map.groups[0].of, [{ all: ['ci:MAP-4', 'ci:Réseau 1', 'ci:MAP-7'] }, 'ci:MAP-5']);
  assert.deepEqual(map.services[0].structure, { all: ['grp:MAP-3'] });
  assert.deepEqual(importMap(exportCsv(map)).topology, map);
  const matcher = ciMatcher(map);
  const read = (elements) => matcher.parse(elements, { ciField: { kind: 'assets' } });
  assert.deepEqual(read([{ label: 'Main', objectKey: 'MAP-5' }]).cis, ['MAP-5']);
  assert.deepEqual(read([{ objectKey: 'MAP-6' }]).cis, ['Réseau 1']);
  assert.deepEqual(read([{ label: 'MAP-4', objectKey: 'MAP-7' }]).cis, ['MAP-7']);
  assert.deepEqual(read([{ label: 'Réseau 1', objectKey: 'OTHER-6' }]).cis, []);
  assert.equal(matcher.label('Réseau 1'), 'MAP-6');
  assert.deepEqual(read([{ label: 'Main' }]).cis, []);
  assert.deepEqual(read([{ label: 'Réseau 1', objectKey: 'MAP-4' }]).cis, []);
  assert.deepEqual(matcher.parse(['ci:MAP-6'], { ciField: { kind: 'labels' }, ciPrefix: 'ci:' }).cis, ['Réseau 1']);
});

for (const [status, message] of [[401, /Authorize/], [403, /permissions/], [404, /available/], [429, /rate limit/]]) {
  site('Assets · clear ' + status + ' without returning a private response body', async (t) => {
    const state = fakeAssets(t);
    state.status = status;
    const r = await handlers.adminHandler.assetsSchemas({});
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(String(status)));
    assert.match(r.error, message);
    assert.doesNotMatch(r.error, /PRIVATE/);
  });
}

site('Assets · every admin resolver checks permissions before any read or write', async (t) => {
  const state = fakeAssets(t);
  jira.users.admin.admin = false;
  for (const method of ['assetsSchemas', 'assetsOptions', 'assetsPreview', 'assetsApply', 'switchMapSource']) {
    assert.equal(handlers.uiHandler[method], undefined);
    await assert.rejects(invoke(method), /Only Jira administrators/);
  }
  assert.equal(state.calls.length, 0);
});

site('Assets · apply requires the exact preview, re-reads the graph, locks CSV and k until explicitly disconnected', async (t) => {
  const state = fakeAssets(t);
  const p = await preview();
  await assert.rejects(apply({}), /preview is missing/);
  await assert.rejects(apply(p, { ...selection, excluded: ['257'] }), /changed/);
  state.rows.find((o) => o.id === '16').label = 'Array A';
  await assert.rejects(apply(p), /changed/);
  const next = await preview();
  await apply(next);
  const setup = await svc.setup();
  const version = setup.settings.topologyVersion;
  await assert.rejects(svc.setGroupK('RSM-54', 2, version), /Edit it in Assets/);
  const csv = await invoke('importPreview', { text: setup.mapCsv });
  await assert.rejects(invoke('importApply', { text: setup.mapCsv, previewHash: csv.previewHash }), /Edit in Last Path instead/);
  await assert.rejects(invoke('switchMapSource', { topologyVersion: version - 1 }), /source changed/);
  await invoke('switchMapSource', { topologyVersion: version });
  await svc.setGroupK('RSM-54', 2, version + 1);
  state.calls = [];
  await tick();
  assert.equal(state.calls.length, 0);
  assert.equal((await store.getSettings()).assets, undefined);
});

site('Assets · hourly app read keeps old graph on 403, timeout or invalid k and recovers without churning plans', async (t, advance) => {
  const state = fakeAssets(t);
  await tick();
  assert.equal(state.calls.length, 0);
  await connect();
  const map = await store.getTopology();
  const initial = await store.getRevision();
  state.calls = [];
  state.status = 403;
  await tick();
  assert.ok(state.calls.length > 0 && state.calls.every((r) => r.who === 'asApp'));
  assert.match((await svc.setup()).settings.assets.error, /403/);
  assert.match((await svc.board()).mapWarning, /403/);
  assert.deepEqual(await store.getTopology(), map);
  state.status = 0;
  state.onPage = (page) => { advance(10000); return page; };
  await tick();
  assert.match((await svc.board()).mapWarning, /timed out/);
  state.onPage = null;
  const k = state.rows.find((o) => o.id === '54').attributes.find((a) => a.objectTypeAttributeId === '258').objectAttributeValues[0];
  k.value = '4';
  await tick();
  assert.match((await svc.board()).mapWarning, /RSM-54/);
  assert.deepEqual(await store.getTopology(), map);
  k.value = '1';
  await tick();
  assert.equal((await store.getSettings()).assets.error, '');
  assert.equal(await store.getRevision(), initial);
  k.value = '2';
  advance(3600000);
  await tick();
  assert.equal((await store.getTopology()).groups.find((g) => g.id === 'RSM-54').k, 2);
  assert.equal((await store.getSettings()).assets.readAt, now + 3630000);
  assert.equal(await store.getRevision(), initial + 1);
});

site('Assets · a late hourly read cannot reconnect a source the admin just disconnected', async (t) => {
  const state = fakeAssets(t);
  await connect();
  state.rows.find((r) => r.id === '40').label = 'new-name';
  state.onPage = async (p) => {
    if (!p.startAt && state.onPage) {
      state.onPage = null;
      await invoke('switchMapSource', { topologyVersion: 1 });
    }
    return p;
  };
  await tick();
  assert.equal((await store.getSettings()).mapSource, 'import');
  assert.ok((await store.getTopology()).cis.some((c) => c.id === 'pay-db-1'));
});

site('Assets · only a changed automatic map appears in setup and on the board for 24 hours', async (t, advance) => {
  const state = fakeAssets(t);
  await connect();
  assert.equal((await svc.setup()).settings.assets.lastChange, undefined);
  assert.equal((await svc.board()).mapChange, undefined);
  await tick();
  assert.equal((await svc.board()).mapChange, undefined);

  state.rows.find((row) => row.id === '16').label = 'new-array';
  advance(60 * minute);
  const at = Date.now();
  await tick();
  const update = (await svc.setup()).settings.assets.lastChange;
  assert.deepEqual(update, { at, added: ['new-array'], removed: ['san-a'], changed: 3 });
  assert.deepEqual((await svc.board()).mapChange, update);
  advance(60 * minute);
  await tick();
  assert.deepEqual((await svc.setup()).settings.assets.lastChange, update);
  advance(day - 60 * minute - 1);
  assert.deepEqual((await svc.board()).mapChange, update);
  advance(1);
  assert.equal((await svc.board()).mapChange, undefined);
  assert.deepEqual((await svc.setup()).settings.assets.lastChange, update);
});

test('Assets · the automatic trace bounds item ids and records dependency-only edits', () => {
  const cis = (prefix) => Array.from({ length: 12 }, (_, i) => ({ id: `${prefix}-${String(i).padStart(2, '0')}` }));
  const previous = { cis: cis('before'), services: [], groups: [{ id: 'pair', k: 1, of: ['ci:a', 'ci:b'] }] };
  const next = { ...previous, cis: cis('after'), groups: [{ id: 'pair', k: 2, of: ['ci:b', 'ci:a'] }] };
  assert.deepEqual(summarizeMapChange(previous, next, now), {
    at: now,
    added: cis('after').slice(0, 10).map(({ id }) => id),
    removed: cis('before').slice(0, 10).map(({ id }) => id),
    changed: 1,
  });
  assert.equal(summarizeMapChange(previous, { ...previous, groups: [{ ...previous.groups[0], of: ['ci:b', 'ci:a'] }] }, now), undefined);
});

site('Assets · a Jira item matched by key rebinds atomically and a failed publication changes neither map nor change', async (t) => {
  fakeAssets(t);
  const c = item();
  c.labels.push('ci:RSM-16');
  await enable({ ...jiraConfig, ciField: { kind: 'labels', id: 'labels', name: 'Labels' }, ciPrefix: 'ci:' });
  const before = structuredClone(stored(c));
  const p = await preview();
  assert.equal(p.orphans, 0);
  assert.equal(p.verdicts.before.unchecked, 1);
  assert.equal(p.verdicts.after.unchecked, 0);
  assert.equal(p.verdicts.same, false);
  globalThis.__kvsTransactFails = true;
  try { await assert.rejects(apply(p), /TRANSACTION_FAILED/); }
  finally { globalThis.__kvsTransactFails = false; }
  assert.deepEqual(stored(c), before);
  assert.equal((await store.getTopology()).cis.length, 3);
  await apply(p);
  assert.deepEqual(stored(c).cis, ['san-a']);
});

site('Assets · slow staging aborts before publication, slow promotion leaves a complete resumable map', async (t, advance) => {
  fakeAssets(t);
  const jobs = Array.from({ length: 16 }, () => item('RSM-16'));
  await enable();
  const before = await store.readState();
  const p = await preview();
  assert.equal(p.orphans, 0);
  const batch = kvs.batchSet.bind(kvs);
  let slow = 'stage:';
  let staged = 0;
  t.mock.method(kvs, 'batchSet', async (rows) => {
    const result = await batch(rows);
    if (rows[0].key.startsWith('stage:')) staged++;
    if (rows[0].key.startsWith(slow)) advance(20000);
    return result;
  });
  await assert.rejects(apply(p), /timed out/);
  assert.equal(staged, 1);
  assert.deepEqual(await store.readState(), before);
  assert.equal([...memory.keys()].some((key) => key.startsWith('stage:')), false);
  slow = 'chg:';
  await apply(p);
  assert.equal(memory.get('schedule-index').staged.length, jobs.length);
  const committed = await store.readState();
  assert.deepEqual(committed.topology, p.topology);
  assert.equal(committed.changes.length, jobs.length);
  assert.ok(committed.changes.every((c) => c.cis.length === 1 && c.cis[0] === 'san-a'));
  slow = 'none:';
  await store.withWriter(async () => {});
  assert.equal(memory.get('schedule-index').staged, undefined);
  assert.deepEqual(await store.readState(), committed);
});

site('Assets · an orphan requires explicit confirmation bound to that preview', async (t) => {
  const state = fakeAssets(t);
  item('a, san-a');
  await enable();
  const p = await preview();
  assert.equal(p.orphans, 1);
  await assert.rejects(apply(p), /outside this map/);
  await apply(p, selection, { force: true });
  assert.equal((await svc.board()).totals.unchecked, 1);
  const group = state.rows.find((o) => o.id === '54');
  group.attributes.find((a) => a.objectTypeAttributeId === '258').objectAttributeValues[0].value = '2';
  await tick();
  assert.equal((await store.getTopology()).groups.find((g) => g.id === 'RSM-54').k, 2);
  const update = (await store.getSettings()).assets.lastChange;
  assert.deepEqual(update, { at: now, added: [], removed: [], changed: 1 });
  state.rows.find((o) => o.id === '16').label = 'new-label';
  await tick();
  assert.match((await svc.board()).mapWarning, /1 tracked change/);
  assert.deepEqual((await store.getSettings()).assets.lastChange, update);
  assert.ok((await store.getTopology()).cis.some((c) => c.id === 'san-a'));
});

site('Editor · same parser, diff, stale draft refusal and zero off-hours round trip in CSV and JSON', async () => {
  const initial = await svc.setup();
  const draft = structuredClone(initial.topology);
  draft.cis.splice(2, 1, { id: 'added', name: 'Spare' });
  draft.groups[0].of.push('ci:added');
  draft.groups[0].k = 2;
  draft.services[0].offHoursCostPerHour = 0;
  const text = JSON.stringify(draft);
  const p = await invoke('importPreview', { text, topologyVersion: 0 });
  assert.deepEqual(p.diff.cis.added, ['Spare']);
  assert.deepEqual(p.diff.cis.removed, ['Backup']);
  assert.deepEqual(p.diff.cis.changed, []);
  assert.deepEqual(p.diff.groups.changed, ['Pair (minimum 1 → 2)']);
  assert.deepEqual(p.diff.services.changed, ['Shop']);
  await invoke('importApply', { text, previewHash: p.previewHash });
  await assert.rejects(invoke('importPreview', { text, topologyVersion: 0 }), /changed/);
  const map = await store.getTopology();
  assert.equal(map.services[0].offHoursCostPerHour, 0);
  const tiny = 'type,id,name,extra\nci,a,A,\nservice,s,S,costPerHour=80;offHoursCostPerHour=0\ndepends,s,a,';
  const csv = exportCsv(importMap(tiny).topology);
  assert.match(csv, /costPerHour=80;offHoursCostPerHour=0/);
  assert.equal(importMap(csv).topology.services[0].offHoursCostPerHour, 0);
  const old = importMap(tiny.replace(';offHoursCostPerHour=0', '')).topology.services[0];
  assert.equal(old.offHoursCostPerHour ?? old.costPerHour, 80);
  draft.groups[0].k = 4;
  const bad = await invoke('importPreview', { text: JSON.stringify(draft) });
  assert.equal(bad.ok, false);
  assert.match(bad.report.errors.join(' '), /whole number/);
});

test('Map diff · nested references follow changes of group ID, duplicates stay separate, edits remain visible', () => {
  const before = { cis: [{ id: 'x', name: 'East' }, { id: 'y', name: 'West' }],
    groups: [{ id: 'g', name: 'Web', k: 1, of: ['ci:x', 'ci:y'] }, { id: 'p', name: 'Parent', k: 1, of: ['grp:g'] }],
    services: [{ id: 's', name: 'Shop', structure: { all: ['grp:p'] } }] };
  const after = structuredClone(before);
  const [web, parent] = after.groups;
  web.id = 'A-1';
  web.of.reverse();
  parent.id = 'A-2';
  parent.of = ['grp:A-1'];
  after.services = [{ id: 'A-3', name: 'Shop', structure: { all: ['grp:A-2'] } }];
  const unchanged = { added: [], removed: [], changed: [] };
  assert.deepEqual(mapDiff(before, after).services, unchanged);
  assert.deepEqual(mapDiff(before, after).groups, unchanged);
  web.k = 2;
  assert.deepEqual(mapDiff(before, after).groups.changed, ['Web (minimum 1 → 2)']);
  after.services[0].structure.all.push('ci:y');
  assert.deepEqual(mapDiff(before, after).services.changed, ['Shop']);
  after.groups.push({ id: 'A-4', name: 'Web', k: 1, of: ['ci:x'] });
  assert.deepEqual(mapDiff(before, after).groups.added, ['Web', 'Web']);
  assert.deepEqual(mapDiff(before, after).groups.removed, ['Web']);
  after.groups[2].id = 'g';
  assert.deepEqual(mapDiff(before, after).groups.added, ['Web']);
  assert.deepEqual(mapDiff(before, after).groups.removed, []);
  assert.deepEqual(mapDiff(before, after).groups.changed, ['Parent', 'Web']);
  const draft = structuredClone(before);
  draft.groups[0].of.reverse();
  assert.deepEqual(mapDiff(before, draft).groups.changed, ['Web']);
  draft.cis[0].name = 'Primary';
  draft.cis[0].assetKey = 'AS-1';
  assert.deepEqual(mapDiff(before, draft).cis.edits, { 'Names changed': 1, 'Assets keys added': 1 });
  assert.equal(mapDiff(draft, before).cis.edits['Assets keys removed'], 1);
});

test('Map diff · Assets details and item names are separate from changes to dependency paths', () => {
  const before = { cis: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C', assetKey: 'AS-3' }, { id: 'd', name: 'D' }],
    groups: [{ id: 'g', name: 'Pair', k: 1, of: ['ci:a', 'ci:b'] }],
    services: [{ id: 's', name: 'Shop', structure: { all: ['grp:g', 'ci:d'] } }] };
  const after = structuredClone(before);
  after.cis[0].assetKey = 'AS-1';
  after.cis[1].assetKey = 'AS-2';
  after.cis[2].dc = 'DC2';
  after.cis[3].name = 'Renamed';
  after.groups[0].id = 'AS-5';
  after.groups[0].of = ['ci:a', 'ci:c'];
  after.services[0].structure.all = ['ci:d', 'grp:AS-5'];
  const diff = mapDiff(before, after, { config: { location: '256' } });
  assert.deepEqual(diff.services.changed, []);
  assert.deepEqual(diff.groups.changed, ['Pair']);
  assert.deepEqual(diff.cis.changed, ['B', 'C', 'Renamed']);
  assert.deepEqual(diff.cis.topology, { added: [], removed: [], changed: ['B', 'C'] });
  assert.equal(diff.cis.linked, 1);
  assert.equal(diff.cis.detailsUpdated, 0);
  after.groups[0].of = ['ci:b', 'ci:a'];
  const details = mapDiff(before, after, { config: { location: '256' } }).cis;
  assert.deepEqual(details.topology.changed, []);
  assert.deepEqual(details.changed, ['Renamed']);
  assert.equal(details.linked, 2);
  assert.equal(details.detailsUpdated, 1);
});

test('Map diff · changed service and parent group links show the items reached through named groups', () => {
  const before = {
    cis: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    groups: [{ id: 'ga', name: 'A path', k: 1, of: ['ci:a'] }, { id: 'gb', name: 'B path', k: 1, of: ['ci:b'] },
      { id: 'gc', name: 'C path', k: 1, of: ['ci:c'] }, { id: 'parent', k: 1, of: ['grp:ga'] }],
    services: [{ id: 's', structure: { all: ['grp:parent'] } }],
  };
  const after = structuredClone(before);
  after.groups[0].id = 'AS-1';
  after.groups[3].of = ['grp:AS-1'];
  const items = () => mapDiff(before, after, {}).cis.topology.changed;
  assert.deepEqual(items(), []);
  after.services[0].structure.all.push('grp:gc');
  assert.deepEqual(items(), ['c']);
  after.services[0].structure.all.shift();
  assert.deepEqual(items(), ['a', 'c']);
  after.services[0].structure.all = ['grp:parent'];
  after.groups[3].of = ['grp:gb'];
  assert.deepEqual(items(), ['a', 'b']);
});

site('Map preview · equal counts with different participants are flagged without disclosing keys or changing Jira', async () => {
  const a = item('a');
  item('b');
  item('c');
  await enable();
  const previous = await store.getTopology();
  const draft = structuredClone(previous);
  draft.groups[0].of = ['ci:b', 'ci:c'];
  jira.log = [];
  const p = await invoke('importPreview', { text: JSON.stringify(draft) });
  assert.equal(p.verdicts.before.collisions, 1);
  assert.deepEqual(p.verdicts.after, p.verdicts.before);
  assert.equal(p.verdicts.same, false);
  assert.ok(!JSON.stringify(p.verdicts).includes(a.key));
  assert.ok(!jira.log.some((r) => r.method === 'PUT'));
  assert.deepEqual(await store.getTopology(), previous);
  const state = await store.readState();
  assert.equal((await svc.compareMapVerdicts({ ...state, currentTopology: previous, currentChanges: state.changes }, draft, now)).timedOut, true);
});

site('Map preview · site rollback and run-ups split across windows follow board counts', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const { topology, windows, settings } = await store.readState();
  const sat = windows.find((w) => w.id === 'w-sat');
  // D05 and D06 start ten minutes before D07. Isolate this run-up
  // so it becomes a standalone amber card in one of the two windows.
  const split = sat.start + 250 * 60000;
  await store.commitMap(topology, settings, [{ ...sat, end: split }, { ...sat, id: 'later', start: split }]);
  const totals = (await svc.board()).totals;
  assert.equal(totals.exposures, 2);
  const p = await invoke('importPreview', { text: JSON.stringify(topology) });
  for (const field of ['collisions', 'exposures', 'alone']) assert.equal(p.verdicts.after[field], totals[field]);
  assert.equal(p.verdicts.same, true);
});

site('Map preview · a continuous outage can switch live partners while keeping the same count and interval', async () => {
  const pair = (a, b) => ({ k: 1, of: ['ci:' + a, 'ci:' + b] });
  const map = (x, y) => ({ cis: [...'abpq'].map((id) => ({ id, name: id })), groups: [],
    services: [{ id: 's', name: 'Shop', structure: { all: [pair(x, 'p'), pair(y, 'q')] } }] });
  await store.commitMap(map('a', 'b'), { bufferMin: 0, tz: 'UTC' });
  const a = item('a', now - 120 * minute, 180);
  const b = item('b', now - 120 * minute, 180);
  item('p', now - 120 * minute, 60);
  item('q', now - 60 * minute, 120);
  await enable();
  const verdicts = async () => {
    const board = await svc.board();
    return [a, b].map((issue) => board.changes.find((row) => row.id === issue.id).status);
  };
  assert.deepEqual(await verdicts(), ['green', 'red']);
  const text = JSON.stringify(map('b', 'a'));
  const p = await invoke('importPreview', { text });
  assert.deepEqual(p.verdicts.before, p.verdicts.after);
  assert.equal(p.verdicts.same, false);
  await invoke('importApply', { text, previewHash: p.previewHash });
  assert.deepEqual(await verdicts(), ['red', 'green']);
});

site('Map preview · a planned outage on a different service with the same name is a new finding', async () => {
  const map = (x, y) => ({ cis: [{ id: 'a' }, { id: 'b' }], groups: [], services: [
    { id: 'east', name: 'Shop', structure: 'ci:' + x }, { id: 'west', name: 'Shop', structure: 'ci:' + y },
  ] });
  await store.commitMap(map('a', 'b'), { tz: 'UTC' });
  item('a');
  await enable();
  const { verdicts } = await invoke('importPreview', { text: JSON.stringify(map('b', 'a')) });
  assert.deepEqual(verdicts.before, verdicts.after);
  assert.equal(verdicts.after.alone, 1);
  assert.equal(verdicts.same, false);
});

site('Map preview · a service left out of the new map is no longer checked, not safer', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const topology = demo.topology();
  const without = { ...topology, services: topology.services.filter((s) => s.name !== 'Payroll') };
  const removed = (await invoke('importPreview', { text: JSON.stringify(without) })).verdicts;
  assert.deepEqual([removed.newlyDown, removed.noLongerDown, removed.noLongerChecked], [[], [], ['Payroll']]);
  // A third way to run Payroll's database is a real reason for it to stay up.
  const spare = { ...topology, cis: [...topology.cis, { id: 'pay-db-3' }],
    groups: topology.groups.map((g) => g.id === 'g-pay-db' ? { ...g, of: [...g.of, 'ci:pay-db-3'] } : g) };
  const safer = (await invoke('importPreview', { text: JSON.stringify(spare) })).verdicts;
  assert.deepEqual([safer.newlyDown, safer.noLongerDown, safer.noLongerChecked], [[], ['Payroll'], []]);
});

site('Map preview · a due local demo week is projected without advancing the stored week', async (_, advance) => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const { saturday } = await store.getSettings();
  advance(14 * day);
  const { verdicts } = await invoke('importPreview', { text: JSON.stringify(demo.topology()) });
  assert.deepEqual([verdicts.after.collisions, verdicts.after.exposures, verdicts.after.alone], [3, 1, 1]);
  assert.equal(verdicts.same, true);
  assert.equal((await store.getSettings()).saturday, saturday);
});

site('Map preview · visible manual batch label edits are read once for both maps and never persisted', async () => {
  const row = item('a');
  await svc.saveChange(subject(row), { ...payload, cis: ['a', 'b'] });
  row.labels.push('last-path-batch-1');
  const text = JSON.stringify(await store.getTopology());
  const { verdicts } = await invoke('importPreview', { text });
  assert.equal(verdicts.before.alone, 0);
  assert.equal(verdicts.same, true);
  assert.equal(stored(row).batchSize, undefined);
  jira.bulkFails = true;
  const failed = await invoke('importPreview', { text });
  assert.match(failed.verdicts.warning, /could not refresh labels/);
  assert.equal(failed.verdicts.before.alone, 1);
});

test('Map diff · a single Assets dependency compares equal to the same bare group reference', () => {
  const group = (id) => ({ id, name: 'Replicas', k: 1, of: ['ci:x', 'ci:y'] });
  const service = (id, structure) => ({ id, name: 'Gateway', structure });
  const diff = mapDiff({ groups: [group('g')], services: [service('s', 'grp:g')] },
    { groups: [group('A-1')], services: [service('A-2', { all: ['grp:A-1'] })] }, true);
  assert.deepEqual(diff.services, { added: [], removed: [], changed: [] });
});
