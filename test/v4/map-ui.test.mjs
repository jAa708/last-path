import test from 'node:test';
import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { config, context, enable, handlers, jira, map, site, store, svc } from '../v3/site.mjs';
import { importMap } from '../../src/engine/extras.js';
import { fakeAssets, selection } from './assets-fixture.mjs';

const input = (value) => ({ target: { value } });
const pick = (field, ...ids) => {
  const picked = ids.map((id) => field.options.find((o) => o.value === id));
  assert.ok(picked.every(Boolean), `Unlisted choice: ${ids}`);
  return field.onChange(field.isMulti ? picked : picked[0]);
};
const submit = async (name, payload) => {
  const r = await handlers.adminHandler[name]({ payload, context });
  if (!r.ok) throw new Error(r.error);
  return r.data;
};
const empty = { cis: [], groups: [], services: [] };
const setup = (props = {}, send = assert.fail) => mount('setup', 'MapImport', {
  tz: 'UTC', topology: empty, topologyVersion: 7, onBusy() {}, onReplaced() {}, ...props,
}, send);
const editMap = async (card) => {
  card().button('Edit the map').onClick();
  return mount('mapEditor', 'MapEditor', card().child('MapEditor'));
};
const renderEditor = (topology, callback) =>
  mount('mapEditor', 'MapEditor', { topology, onEdit: () => true, onPreview: ({ text }) => callback(JSON.parse(text)) });
const remove = (page, table, i) => page.nodes.filter((n) => n.type === 'DynamicTable')[table].props.rows[i].cells.at(-1).content;
const available = (page, name) => page.nodes.some((n) => n.type === name);

site('Map UI · prefer Assets before text and labels for new connections, retain a connected source', async () => {
  const asset = { id: 'customfield_226', name: 'Inventory', operations: [],
    schema: { type: 'array', custom: 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype' } };
  jira.fields.push(asset, { ...asset, id: 'customfield_227', name: 'Other' });
  const first = await submit('sourceOptions');
  assert.deepEqual(first.ciFields.slice(0, 2).map((f) => f.id), [asset.id, 'customfield_227']);
  assert.deepEqual(first.suggested.ciField, first.ciFields[0]);
  const load = () => mount('connect', 'ChangeSource', {}, submit);
  assert.equal((await load())().id('lp-ci').value.value, asset.id);
  await enable(config);
  assert.equal((await load())().id('lp-ci').value.value, config.ciField.id);
});

site('Map UI · build an empty map on screen, preview the real diff, apply the exact JSON and keep a zero off-hours rate', async () => {
  await store.commitMap(null, { topologyVersion: 7, tzSet: true, tz: 'UTC' }, []);
  const calls = [];
  const app = await mount('setup', 'App', {}, submit);
  const card = await mount('setup', 'MapImport', app().child('MapImport'), async (name, payload) => {
    calls.push([name, payload]);
    return submit(name, payload);
  });
  const editor = await editMap(card);
  for (const [index, id] of ['alpha', 'beta'].entries()) {
    editor().button('Add item').onClick();
    editor().label(`Item ID ${index + 1}`).onChange(input(id));
    editor().label(`Item name ${index + 1}`).onChange(input(`Node ${id}`));
  }
  editor().button('Add group').onClick();
  editor().label('Group name 1').onChange(input('Mirrors'));
  assert.ok(editor().label('Minimum running 1').isDisabled);
  pick(editor().label('Members 1'), 'ci:alpha', 'ci:beta');
  assert.deepEqual(editor().label('Minimum running 1').options.map((o) => o.value), [1, 2]);
  pick(editor().label('Minimum running 1'), 2);
  editor().button('Add service').onClick();
  editor().label('Service name 1').onChange(input('Cash desk'));
  pick(editor().label('Depends on 1'), 'grp:group-1', 'ci:alpha');
  editor().label('Users 1').onChange(input('90'));
  editor().label('Cost per hour 1').onChange(input('5.75'));
  editor().label('Off-hours cost per hour 1').onChange(input('0'));
  await editor().button('Preview').onClick();
  assert.equal(calls[0][1].topologyVersion, 7);
  assert.deepEqual(await store.getTopology(), empty);
  assert.match(card().text, /Items · 2 added.*Groups · 1 added.*Services · 1 added/);
  assert.match(card().label('Changed map entries').value, /Items added · Node alpha, Node beta/);
  await card().button('Replace the service map').onClick();
  assert.deepEqual(calls.map(([name]) => name), ['importPreview', 'importApply']);
  assert.equal(calls[1][1].text, calls[0][1].text);
  assert.equal(calls[1][1].previewHash.length, 64);
  assert.deepEqual(calls[1][1].accept, []);
  const saved = await store.getTopology();
  assert.deepEqual(saved.cis.map(({ id }) => id), ['alpha', 'beta']);
  assert.deepEqual(saved.groups, [{ id: 'group-1', name: 'Mirrors', k: 2, of: ['ci:alpha', 'ci:beta'] }]);
  assert.deepEqual(saved.services, [{ id: 'service-1', name: 'Cash desk', users: 90, costPerHour: 5.75,
    offHoursCostPerHour: 0, structure: { all: ['grp:group-1', 'ci:alpha'] } }]);
  assert.deepEqual(app().child('MapImport').topology, saved);
  assert.match(app().id('lp-export').value, /offHoursCostPerHour=0/);
});

site('Map UI · no quick save outside the demo, stale drafts and edited previews cannot override another map', async () => {
  const app = await mount('setup', 'App', {}, submit);
  assert.equal(app().nodes.some((n) => n.type === 'Select' && n.props.value?.label === '1 of 2'), false);
  const card = await mount('setup', 'MapImport', app().child('MapImport'), submit);
  const editor = await editMap(card);
  await editor().button('Preview').onClick();
  const obsolete = card().button('Replace the service map').onClick;
  editor().label('Group name 1').onChange(input('Replacement'));
  assert.doesNotMatch(card().text, /Replace the service map/);
  await obsolete();
  assert.deepEqual(await store.getTopology(), map);
  await svc.setGroupK('pair', 2);
  await editor().button('Preview').onClick();
  assert.match(card().child('Failure').error, /map changed.*Reload/);
  assert.equal((await store.getTopology()).groups[0].k, 2);
});

site('Map UI · reducing the member count does not lower the minimum or bypass import validation', async () => {
  await store.commitMap(importMap(map).topology, { tz: 'UTC' });
  await svc.setGroupK('pair', 2);
  const app = await mount('setup', 'App', {}, submit);
  const card = await mount('setup', 'MapImport', app().child('MapImport'), submit);
  const editor = await editMap(card);
  pick(editor().label('Members 1'), 'ci:a');
  assert.equal(editor().label('Minimum running 1').value, null);
  await editor().button('Preview').onClick();
  assert.match(card().text, /k must be a whole number/);
  assert.doesNotMatch(card().text, /Replace the service map/);
  pick(editor().label('Minimum running 1'), 1);
  remove(editor(), 0, 1).props.onClick();
  await editor().button('Preview').onClick();
  assert.match(card().label('Changed map entries').value, /Items removed · West server\nGroups changed · Pair/);
  await card().button('Replace the service map').onClick();
  assert.deepEqual((await store.getTopology()).groups[0].of, ['ci:a']);
});

test('Map UI · preserve series, nested thresholds, aliases, assumed k and explicit rates through an unrelated edit', async () => {
  const topology = structuredClone(map);
  const path = { all: ['ci:a', 'ci:c'] };
  const nested = { k: 1, of: ['grp:pair', 'ci:b'] };
  topology.cis[0].assetKey = 'S-41';
  topology.groups[0].of[0] = path;
  topology.groups[0].kAssumed = true;
  topology.services[0].structure = nested;
  topology.services[0].offHoursCostPerHour = 50;
  let received;
  const editor = await renderEditor(topology, (value) => { received = value; });
  const members = editor().label('Members 1');
  assert.equal(members.value[0].label, 'a + c');
  assert.equal(remove(editor(), 0, 2).type, 'Text');
  assert.equal(remove(editor(), 1, 0).type, 'Text');
  members.onChange([...members.value, members.options.find((o) => o.value === 'ci:c')]);
  const deps = editor().label('Depends on 1');
  deps.onChange([...deps.value, deps.options.find((o) => o.value === 'ci:a')]);
  editor().label('Item name 1').onChange(input('New east'));
  editor().button('Preview').onClick();
  assert.deepEqual(received.groups[0].of, [path, 'ci:b', 'ci:c']);
  assert.equal(received.groups[0].kAssumed, true);
  assert.deepEqual(received.services[0].structure, { all: [nested, 'ci:a'] });
  assert.equal(received.cis[0].assetKey, 'S-41');
  assert.equal(received.services[0].offHoursCostPerHour, 50);
  editor().button('Confirm 1 of 3').onClick();
  editor().label('Off-hours cost per hour 1').onChange(input(''));
  editor().button('Preview').onClick();
  assert.equal('kAssumed' in received.groups[0], false);
  assert.equal('offHoursCostPerHour' in received.services[0], false);
  assert.equal(topology.groups[0].of.length, 2);
  for (const bad of ['-1', 'Infinity', 'a']) {
    editor().label('Users 1').onChange(input(bad));
    assert.ok(editor().button('Preview').isDisabled);
  }
});

test('Map UI · add, page, edit and remove items, groups and services without deleting dependencies implicitly', async () => {
  let payload;
  const editor = await renderEditor(map, (value) => { payload = value; });
  remove(editor(), 2, 0).props.onClick();
  remove(editor(), 1, 0).props.onClick();
  remove(editor(), 0, 0).props.onClick();
  for (let i = 0; i < 5; i++) editor().button('Add item').onClick();
  assert.match(editor().text, /7–7 of 7/);
  editor().label('Item ID 7').onChange(input('other'));
  editor().button('Previous items').onClick();
  editor().label('Data centre 1').onChange(input('DC-2'));
  editor().button('Next items').onClick();
  assert.equal(editor().label('Item ID 7').value, 'other');
  editor().button('Preview').onClick();
  assert.deepEqual(payload.services, []);
  assert.deepEqual(payload.groups, []);
  assert.equal(payload.cis[0].id, 'b');
  assert.equal(payload.cis[0].dc, 'DC-2');
  assert.equal(payload.cis.at(-1).id, 'other');
  assert.ok(!payload.cis.some((c) => 'newItem' in c));
});

site('Map UI · site dropdowns through the real Assets resolvers, diff, read-only mode, Read again and explicit switch', async (t) => {
  const siteData = fakeAssets(t);
  const app = await mount('setup', 'App', {}, submit);
  const open = () => mount('setup', 'MapImport', app().child('MapImport'), submit);
  const card = await open();
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  assert.match(picker().text, /only reads Assets.*200 services/);
  await pick(picker().id('lp-assets-schema'), selection.schemaId);
  assert.equal(picker().button('Preview').isDisabled, true);
  pick(picker().id('lp-assets-type'), selection.typeId);
  for (const key of ['minimum', 'users', 'costPerHour', 'offHoursCostPerHour']) {
    const attr = picker().id('lp-assets-' + key);
    assert.equal(attr.value.value, selection[key]);
  }
  assert.match(picker().text, /matched number attributes by name/);
  const refs = picker().nodes.filter((n) => n.type === 'Checkbox' && / · /.test(n.props.label));
  assert.equal(refs.length, 4);
  assert.ok(refs.every((c) => c.props.isChecked));
  await picker().button('Preview').onClick();
  assert.match(card().text, /45 configuration items, 19 redundancy groups and 8 business services/);
  assert.doesNotMatch(card().text, /\(ASSETS\)/);
  assert.match(card().text, /Items · 45 added · 3 removed/);
  assert.deepEqual(await store.getTopology(), map);
  await card().button('Replace the service map').onClick();
  const setupData = app().child('MapImport');
  assert.deepEqual(setupData.assets.config, { ...selection, aql: '' });
  const snapshot = await store.getTopology();
  assert.deepEqual(setupData.topology, snapshot);
  const active = await open();
  assert.match(active().text, /Map read from Assets schema .* on .*45 items, 19 groups, 8 services.*Edit it in Assets, then Read again/);
  assert.doesNotMatch(active().text, /Import CSV or JSON|Edit the map/);
  active().button('View the map').onClick();
  const editor = await mount('mapEditor', 'MapEditor', active().child('MapEditor'));
  assert.doesNotMatch(editor().text, /Preview|Add |Remove/);
  assert.ok(editor().nodes.filter((n) => ['Select', 'Textfield'].includes(n.type)).every((n) => n.props.isDisabled));
  active().button('Close map').onClick();
  await active().button('Read again').onClick();
  assert.match(active().text, /Items · 0 added · 0 removed · 0 changed/);
  assert.deepEqual(await store.getTopology(), snapshot);
  siteData.status = 403;
  await active().button('Read again').onClick();
  assert.match(active().child('Failure').error, /403/);
  assert.doesNotMatch(active().text, /Replace the service map/);
  const failed = await mount('setup', 'App', {}, submit);
  const warning = await mount('setup', 'MapImport', failed().child('MapImport'), submit);
  assert.match(warning().text, /kept the previous map.*403/);
  assert.ok(available(warning(), 'SectionMessage'));
  warning().button('Edit in Last Path instead').onClick();
  assert.equal((await store.getSettings()).mapSource, 'assets');
  await warning().button('Stop reading from Assets').onClick();
  assert.equal((await store.getSettings()).mapSource, 'import');
  assert.deepEqual(await store.getTopology(), snapshot);
  assert.equal(failed().child('MapImport').assets, null);
  const detached = await mount('setup', 'MapImport', failed().child('MapImport'), submit);
  const local = await editMap(detached);
  local().label('Service name 1').onChange(input('New service name'));
  await local().button('Preview').onClick();
  await detached().button('Replace the service map').onClick();
  const saved = await store.getTopology();
  assert.deepEqual(saved.cis, snapshot.cis);
  assert.deepEqual(saved.groups, snapshot.groups);
  assert.equal(saved.services[0].name, 'New service name');
});

test('Map UI · AQL and type are alternatives, references default on, inherited attributes use one checkbox, edits invalidate preview', async () => {
  const calls = [];
  const card = await setup({}, (name, body) => {
    calls.push([name, body]);
    return { format: 'assets', ok: true, report: { cis: 1, groups: 0, services: 1, errors: [], warnings: ['Check this item.'] },
      previewHash: 'saved', orphans: 3 };
  });
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), async (name) => name === 'assetsSchemas'
    ? { schemas: [{ id: '7', name: 'Schema' }] }
    : { types: [{ id: '45', name: 'Job' }], numbers: [],
      references: ['Web', 'Storage'].map((typeName) => ({ id: '12', name: 'Owner', typeName })) });
  await pick(picker().id('lp-assets-schema'), '7');
  pick(picker().id('lp-assets-type'), '45');
  picker().label('Web, Storage · Owner').onChange();
  picker().label('Find business services with AQL').onChange();
  assert.equal(picker().button('Preview').isDisabled, true);
  picker().id('lp-assets-aql').onChange(input('x'.repeat(2001)));
  assert.equal(picker().button('Preview').isDisabled, true);
  const query = 'Name = "Mail"';
  picker().id('lp-assets-aql').onChange(input('  ' + query + '  '));
  await picker().button('Preview').onClick();
  const config = { typeId: '', schemaId: '7', aql: query, minimum: '', users: '', costPerHour: '', offHoursCostPerHour: '', excluded: ['12'] };
  assert.deepEqual(calls, [['assetsPreview', { config }]]);
  assert.match(card().text, /Check this item/);
  const apply = () => card().button('Replace anyway');
  assert.ok(apply().isDisabled);
  await apply().onClick();
  assert.equal(calls.length, 1);
  card().label('I understand: replace the map anyway').onChange();
  const stale = apply().onClick;
  picker().label('Find business services with AQL').onChange();
  assert.doesNotMatch(card().text, /Replace anyway/);
  await stale();
  assert.equal(calls.length, 1);
  await picker().button('Preview').onClick();
  assert.ok(apply().isDisabled);
  card().label('I understand: replace the map anyway').onChange();
  await apply().onClick();
  const byType = { ...config, typeId: '45', aql: '' };
  assert.deepEqual(calls.slice(1), [['assetsPreview', { config: byType }],
    ['assetsApply', { config: byType, previewHash: 'saved', force: true, tz: 'UTC' }]]);
});

test('Map UI · a late schema response cannot bind the wrong object types or references', async () => {
  const late = Promise.withResolvers();
  const schemas = [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }];
  const picker = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true }, async (name, payload) => {
    if (name === 'assetsSchemas') return { schemas };
    if (payload.schemaId === '1') return late.promise;
    return { types: [{ id: '21', name: 'Current' }], references: [{ typeName: 'Current', id: '1', name: 'Runs on' }] };
  });
  const first = pick(picker().id('lp-assets-schema'), '1');
  await pick(picker().id('lp-assets-schema'), '2');
  late.resolve({ types: [{ id: '9', name: 'Old' }] });
  await first;
  assert.deepEqual(picker().id('lp-assets-type').options, [{ label: 'Current', value: '21' }]);
  assert.equal(picker().label('Current · Runs on').isChecked, true);
});

test('Map UI · keep stale fields visible as missing and require a deliberate replacement', async () => {
  const picker = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true, saved: { ...selection, aql: '', excluded: ['8'] } },
    async (name) => name === 'assetsSchemas' ? { schemas: [{ id: '7', name: 'One' }] } : {
      types: [{ id: '53', name: 'Job' }], references: [{ id: '8', typeName: 'Job', name: 'Staff' }],
      numbers: [selection.minimum, selection.users, selection.costPerHour].map((id) => ({ id, typeId: '53', typeName: 'Job', name: id })),
    });
  assert.equal(picker().label('Job · Staff').isChecked, false);
  assert.ok(picker().button('Preview').isDisabled);
  assert.match(picker().text, /A saved attribute is unavailable/);
  pick(picker().id('lp-assets-offHoursCostPerHour'), '');
  assert.equal(picker().button('Preview').isDisabled, false);
});

test('Map UI · CSV shares the diff and ignores queued edits and double clicks during replacement', async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  const unchanged = { added: [], removed: [], changed: [] };
  const preview = { ok: true, format: 'csv', previewHash: 'hash',
    report: { cis: 2, groups: 1, services: 1, errors: [], warnings: [] },
    diff: { cis: unchanged, groups: unchanged, services: { ...unchanged, changed: ['shop'] } } };
  const card = await setup({}, (name, payload) => {
    calls.push([name, payload]);
    return name === 'importPreview' ? preview : pending.promise;
  });
  const csv = 'type,id,name,extra';
  card().id('lp-map').onChange(input(csv));
  await card().button('Preview').onClick();
  assert.match(card().text, /Services · 0 added · 0 removed · 1 changed/);
  const old = card();
  const apply = old.button('Replace the service map').onClick;
  const one = apply();
  const two = apply();
  old.id('lp-map').onChange(input('wrong'));
  assert.equal(card().id('lp-map').value, csv);
  assert.ok(card().id('lp-map').isDisabled);
  pending.resolve({ cis: 2, groups: 1, services: 1 });
  await Promise.all([one, two]);
  assert.deepEqual(calls, [['importPreview', { text: csv }],
    ['importApply', { text: csv, force: false, previewHash: 'hash', accept: [], tz: 'UTC' }]]);
});

test('Map UI · Preview and Cancel stay together below the full-width selects, including after a failed read', async () => {
  const card = await setup();
  card().button('Read the map from Assets').onClick();
  assert.doesNotMatch(card().text, /Cancel/);
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), async (name) => {
    if (name === 'assetsSchemas') return { schemas: [{ id: '1', name: 'North' }] };
    throw new Error('Access refused');
  });
  assert.ok(picker().button('Preview').isDisabled);
  await pick(picker().id('lp-assets-schema'), '1');
  assert.match(picker().text, /Read the map from Assets.*Access refused.*Retry.*Preview Cancel$/);
  picker().button('Cancel').onClick();
  assert.match(card().text, /Read the map from Assets/);
  assert.equal(available(card(), 'AssetsPicker'), false);
});

test('Map UI · number suggestions respect object types, inherited attributes and deliberate clears', async () => {
  const row = (id, name, typeId = '1') => ({ id, typeId, name, typeName: 'Business service with a long name' });
  const a = { types: [row('1', 'Web'), row('2', 'Mail'), row('5', 'Shop')], numbers: [
    row('11', 'K', '3'), row('11', 'K', '4'), row('12', 'uSeRs'), row('13', 'Hourly cost'),
    row('14', 'After-Hours COST'), row('15', 'users', '2'), row('16', 'Off hours cost per hour', '2'),
    row('17', 'network'), row('18', 'Active users'), row('19', 'backup hourly cost'),
    row('20', 'Cost per hour (off-hours)', '5'),
  ] };
  const calls = [];
  const picker = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true, onPreview: (c) => calls.push(c.config) },
    async (name) => name === 'assetsSchemas' ? { schemas: [row('7', 'Schema')] } : a);
  await pick(picker().id('lp-assets-schema'), '7');
  const field = (key) => picker().id('lp-assets-' + key);
  const values = () => ['minimum', 'users', 'costPerHour', 'offHoursCostPerHour'].map((key) => field(key).value.value);
  assert.deepEqual(values(), ['11', '', '13', '']);
  pick(field('type'), '5');
  assert.deepEqual(values(), ['11', '', '', '20']);
  pick(field('type'), '2');
  assert.deepEqual(values(), ['11', '15', '', '16']);
  pick(field('type'), '1');
  assert.deepEqual(values(), ['11', '12', '13', '14']);
  const stacks = picker().nodes.filter((n) => n.type === 'Stack' && n.props.children.flat().length === 4 &&
    n.props.children.flat().every((row) => row.type === 'Stack' && row.props.children.some((c) => c.type === 'Select')));
  assert.equal(stacks.length, 1);
  pick(field('costPerHour'), '17');
  pick(field('users'), '');
  field('minimum').onChange(null);
  pick(field('offHoursCostPerHour'), '');
  picker().label('Find business services with AQL').onChange();
  picker().label('Find business services with AQL').onChange();
  assert.deepEqual(values(), ['', '', '17', '']);
  assert.doesNotMatch(picker().text, /matched number attributes/);
  await picker().button('Preview').onClick();
  assert.deepEqual(calls, [{ schemaId: '7', typeId: '1', aql: '', minimum: '', users: '', costPerHour: '17', offHoursCostPerHour: '', excluded: [] }]);
});

test('Map UI · saved omissions stay empty and multiple possible minimums require a choice', async () => {
  const saved = { ...selection, minimum: '', aql: '' };
  const rows = ['Minimum', 'Required'].map((name, i) => ({ id: String(i + 1), typeId: '52', name }));
  const read = async (name) => name === 'assetsSchemas' ? { schemas: [{ id: '7', name: 'North' }] }
    : { types: [{ id: '53', name: 'Service' }], numbers: rows };
  const picker = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true }, read);
  await pick(picker().id('lp-assets-schema'), '7');
  assert.equal(picker().id('lp-assets-minimum').value.value, '');
  rows.shift();
  const reopened = await mount('assetsPicker', 'AssetsPicker', { saved, onEdit: () => true }, read);
  assert.equal(reopened().id('lp-assets-minimum').value.value, '');
  const fresh = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true }, read);
  await pick(fresh().id('lp-assets-schema'), '7');
  assert.equal(fresh().id('lp-assets-minimum').value.value, '2');
});

site('Map UI · same demo in Assets keeps verdicts and explains all item edits, a stricter group changes the count', async (t) => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const recorded = fakeAssets(t);
  const before = await store.getTopology();
  const card = await setup({ topology: before, demoMap: true }, submit);
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  await pick(picker().id('lp-assets-schema'), selection.schemaId);
  pick(picker().id('lp-assets-type'), selection.typeId);
  await picker().button('Preview').onClick();
  assert.match(card().text, /With this map: 3 outages, 1 combination with no redundancy left, 1 planned outage — same as now/);
  assert.match(card().text, /Groups · 0 added · 0 removed · 0 changed Services · 0 added · 0 removed · 0 changed/);
  assert.match(card().text, /Assets keys added · 45 items/);
  assert.match(card().text, /Item types changed · 45 items/);
  assert.match(card().text, /Data centres removed · 45 items/);
  assert.doesNotMatch(card().text, /changes every demo verdict/);
  const group = recorded.rows.find((r) => r.label === 'Domain controllers');
  group.attributes.find((a) => a.objectTypeAttributeId === '258').objectAttributeValues[0].value = '2';
  await picker().button('Preview').onClick();
  assert.match(card().text, /With this map: 5 outages, 0 combinations with no redundancy left, 1 planned outage — now: 3 outages/);
  assert.match(card().label('Changed map entries').value, /Groups changed · Domain controllers/);
  assert.doesNotMatch(card().label('Changed map entries').value, /RSM-/);
  assert.deepEqual(await store.getTopology(), before);
});

site('Setup · tracked count reflects the seed and the user sees what happens to SSO labels on removal', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const app = await mount('setup', 'App', {}, async (name, payload) => name === 'remove'
    ? { done: true, untracked: 25, labelFailures: 1 } : submit(name, payload));
  assert.match(app().text, /25 tracked changes.*Set an exact time.*40 minutes/);
  app().button('Remove demo…').onClick();
  assert.match(app().text, /removes last-path-downtime-40m.*edit permission/);
  await app().button('Remove demo and keep work items').onClick();
  const note = app().child('Note').m;
  assert.equal(note.tone, 'warning');
  assert.match(note.text, /could not confirm removal.*1 SSO work item/);
});
