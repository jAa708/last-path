import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, mountTree, text } from '../review-ui.cjs';
import { config, context, enable, handlers, jira, map, site, store, svc } from '../v3/site.mjs';
import { importMap } from '../../src/engine/extras.js';
import { attr, fakeAssets, selection } from './assets-fixture.mjs';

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
const mapCard = (props, send) => mountTree('setup/serviceMap', 'MapImport', {
  MapPreview: 'setup/serviceMap', VerdictComparison: 'setup/serviceMap',
}, send, props);
const setup = (props = {}, send = assert.fail) => mapCard({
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
// Up to eight edited entries are plain lines. More of them are counted in a table.
const editLines = (page) => page.nodes.filter((n) => n.type === 'Text').map((n) => text(n.props.children))
  .filter((line) => /^(Items|Groups|Services) (added|removed|changed): /.test(line));
const diff = (page, kind) => {
  const table = page.nodes.find((n) => n.type === 'DynamicTable' && n.props.head?.cells?.[0]?.content === 'Map entries');
  if (table) return table.props.rows.find((row) => row.key === kind).cells.slice(1).map(({ content }) => content.props.children[0]);
  const label = { cis: 'Items', groups: 'Groups', services: 'Services' }[kind];
  return ['added', 'removed', 'changed'].map((column) => {
    const line = editLines(page).find((s) => s.startsWith(`${label} ${column}: `));
    return line ? line.split(': ').slice(1).join(': ').split(', ').length : 0;
  });
};
const showNames = (card) => {
  if (card().nodes.some((node) => node.type === 'Button' && node.props.children.includes('Show names'))) {
    card().button('Show names').onClick();
  }
  const lines = editLines(card());
  return lines.length ? lines.join('\n') : card().label('Changed map entries').value;
};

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
  const card = await mapCard(app().child('MapImport'), async (name, payload) => {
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
  assert.deepEqual(diff(card(), 'cis'), [2, 0, 0]);
  assert.deepEqual(diff(card(), 'groups'), [1, 0, 0]);
  assert.deepEqual(diff(card(), 'services'), [1, 0, 0]);
  assert.equal(card().button('Use this map').appearance, 'primary');
  assert.ok(!card().nodes.some((node) => node.props['aria-label'] === 'Changed map entries'));
  assert.match(showNames(card), /Items added: Node alpha, Node beta/);
  await card().button('Use this map').onClick();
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
  app().button('Copy the map as CSV').onClick();
  assert.match(app().id('lp-export').value, /offHoursCostPerHour=0/);
});

site('Map UI · no quick save outside the demo, stale drafts and edited previews cannot override another map', async () => {
  const app = await mount('setup', 'App', {}, submit);
  assert.equal(app().nodes.some((n) => n.type === 'Select' && n.props.value?.label === '1 of 2'), false);
  const card = await mapCard(app().child('MapImport'), submit);
  const editor = await editMap(card);
  await editor().button('Preview').onClick();
  const obsolete = card().button('Use this map').onClick;
  editor().label('Group name 1').onChange(input('Replacement'));
  assert.doesNotMatch(card().text, /Use this map/);
  await obsolete();
  assert.deepEqual(await store.getTopology(), map);
  await svc.setGroupK('pair', 2);
  await editor().button('Preview').onClick();
  assert.match(card().child('Failure').error, /map changed.*Reload/);
  assert.equal((await store.getTopology()).groups[0].k, 2);
});

site('Map import · FilePicker fills the paste box, previews and saves each text encoding', async () => {
  const calls = [];
  const encodings = ['base64', 'data URL', 'plain text', 'percent-encoded data URL'];
  for (const [index, encoding] of encodings.entries()) {
    const id = `node-${index}`;
    const label = `Réplique ${index}`;
    const csv = `type,id,name,extra\nci,${id},${label},\nservice,shop,Shop,\ndepends,shop,${id},\n`;
    const json = JSON.stringify({ cis: [{ id, name: label }], groups: [], services: [{ id: 'shop', name: 'Shop', structure: `ci:${id}` }] });
    const text = encoding === 'plain text' ? json : csv;
    const base64 = Buffer.from(text).toString('base64');
    const data = {
      base64, 'data URL': `data:text/csv;base64,${base64}`, 'plain text': json,
      'percent-encoded data URL': `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`,
    }[encoding];
    const card = await setup({}, async (name, payload) => {
      calls.push([name, payload]);
      return submit(name, payload);
    });
    const file = { data, name: `map-${index}.${text === json ? 'json' : 'csv'}`,
      size: Buffer.byteLength(text), type: text === json ? 'application/json' : 'text/csv' };
    const before = await store.getTopology();
    await card().label('Choose a CSV or JSON file').onChange([file]);
    assert.equal(card().id('lp-map').value, text);
    assert.ok(card().text.includes(file.name));
    assert.deepEqual(calls.at(-1), ['importPreview', { text }]);
    assert.deepEqual(await store.getTopology(), before);
    assert.equal(card().button('Use this map').appearance, 'primary');
    await card().button('Use this map').onClick();
    assert.equal(calls.at(-1)[0], 'importApply');
    assert.equal(calls.at(-1)[1].text, text);
    const saved = await store.getTopology();
    assert.equal(saved.cis[0].id, id);
    assert.equal(saved.cis[0].name, label);
    assert.match(JSON.stringify(saved.services[0].structure), new RegExp(`ci:${id}`));
  }
});

test('Map import · rejects oversized, non-text, and empty files before sending a preview', async () => {
  const card = await setup();
  const limit = 450 * 1024;
  const files = [
    [{ data: '', type: 'text/csv', size: limit + 1 }, /file is too large/],
    [{ data: '\\'.repeat(limit / 2), type: 'text/csv', size: limit / 2 }, /file is too large/],
    [{ data: 'wallpaper', type: 'image/png', size: 9 }, /not readable UTF-8 text/],
    [{ data: 'data:image/png;base64,aGVsbG8=', type: '', size: 5 }, /not readable UTF-8 text/],
    [{ data: 'data:text/csv;base64,/wAB', type: '', size: 3 }, /not readable UTF-8 text/],
    [{ data: 'data:text/csv;base64,', type: 'text/csv', size: 0 }, /file is empty/],
    [{ data: ' \r\n', type: 'text/csv', size: 3 }, /file is empty/],
  ];
  for (const [file, reason] of files) {
    await card().label('Choose a CSV or JSON file').onChange([{ name: 'bad.csv', ...file }]);
    assert.match(card().text, reason);
    assert.match(card().text, /bad\.csv/);
    assert.equal(card().id('lp-map').value, '');
    assert.doesNotMatch(card().text, /Use this map/);
  }
});

site('Map UI · reducing the member count does not lower the minimum or bypass import validation', async () => {
  await store.commitMap(importMap(map).topology, { tz: 'UTC' });
  await svc.setGroupK('pair', 2);
  const app = await mount('setup', 'App', {}, submit);
  const card = await mapCard(app().child('MapImport'), submit);
  const editor = await editMap(card);
  pick(editor().label('Members 1'), 'ci:a');
  assert.equal(editor().label('Minimum running 1').value, null);
  await editor().button('Preview').onClick();
  assert.match(card().text, /k must be a whole number/);
  assert.doesNotMatch(card().text, /Use this map/);
  pick(editor().label('Minimum running 1'), 1);
  remove(editor(), 0, 1).props.onClick();
  await editor().button('Preview').onClick();
  assert.match(showNames(card), /Items removed: West server\nGroups changed: Pair/);
  await card().button('Use this map').onClick();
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
  assert.equal(remove(editor(), 0, 2).type, 'Small');
  assert.equal(remove(editor(), 1, 0).type, 'Small');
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
  editor().button('Confirm minimum of 1').onClick();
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

test('Map editor · searches every section, keeps original indices and shows every owner', async () => {
  const topology = {
    cis: Array.from({ length: 8 }, (_, i) => ({ id: `node-${i}`, name: i === 7 ? 'MATCH item' : `Node ${i}` })),
    groups: [{ id: 'first', name: 'Unused group', k: 1, of: ['ci:node-0'] },
      { id: 'match-group', name: 'Kept group', k: 1, of: ['ci:node-1'] }],
    services: Array.from({ length: 8 }, (_, i) => ({
      id: `service-${i}`, name: i === 0 ? 'Payroll' : i === 7 ? 'Match service' : `Owner ${i}`, structure: 'ci:node-7',
    })),
  };
  let payload;
  const editor = await renderEditor(topology, (value) => { payload = value; });
  const search = () => editor().id('lp-map-search');
  search().onChange(input('  mAtCh '));
  assert.match(editor().text, /Configuration items \(1\).*In use by Payroll and 7 more.*Redundancy groups \(1\).*Business services \(1\)/);
  assert.equal(editor().label('Item name 8').value, 'MATCH item');
  assert.equal(editor().label('Group name 2').value, 'Kept group');
  assert.equal(editor().label('Service name 8').value, 'Match service');
  const deps = editor().label('Depends on 8');
  assert.equal(deps.value[0].label, 'MATCH item (node-7)');
  assert.equal(deps.options.find((o) => o.value === 'grp:match-group').label, 'Kept group (group)');
  editor().label('Data centre 8').onChange(input('Backup DC'));
  editor().label('Group name 2').onChange(input('Updated group'));
  editor().label('Service name 8').onChange(input('Updated service'));
  editor().button('Preview').onClick();
  assert.equal(payload.cis[7].dc, 'Backup DC');
  assert.equal(payload.cis[0].dc, undefined);
  assert.equal(payload.groups[0].name, 'Unused group');
  assert.equal(payload.groups[1].name, 'Updated group');
  assert.equal(payload.services[0].name, 'Payroll');
  assert.equal(payload.services[7].name, 'Updated service');
});

test('Map health · visible missing items open a draft that survives cancel and requires confirmed discard', async () => {
  const health = {
    empty: false, servicesOnlyCount: 0, unmappedHiddenCount: 1,
    unmapped: [{ id: 'pay-db-3', changes: 2 }, { id: 'web-9', changes: 1 }],
    singlePoints: [{ serviceName: 'Payroll', cis: ['old'] }],
  };
  let items;
  const mountHealth = await mount('setup/serviceMap', 'MapHealth', { health, onAddItems: (ids) => { items = ids; } });
  assert.match(mountHealth().text, /pay-db-3 \(2 changes\), web-9 \(1 change\)/);
  assert.match(mountHealth().text, /1 change you cannot see also names unmapped items/);
  assert.match(mountHealth().text, /Any change to these items takes the service down/);
  mountHealth().button('Add these items').onClick();
  const props = { tz: 'UTC', topology: empty, onBusy() {}, onReplaced() {}, draftItems: items };
  const card = await mapCard(props);
  const editor = await mount('mapEditor', 'MapEditor', card().child('MapEditor'));
  assert.equal(editor().label('Item ID 1').value, 'pay-db-3');
  assert.equal(editor().label('Item ID 2').value, 'web-9');
  card().button('Discard edits').onClick();
  assert.equal(card().child('SectionMessage').title, 'Discard your map edits?');
  card().button('Keep editing').onClick();
  assert.ok(card().child('MapEditor'));
  card().button('Discard edits').onClick();
  card().button('Discard edits').onClick();
  assert.equal(available(card(), 'MapEditor'), false);
  card().button('Edit the map').onClick();
  const reopened = await mount('mapEditor', 'MapEditor', card().child('MapEditor'));
  assert.doesNotMatch(reopened().text, /pay-db-3|web-9/);
  assert.match(reopened().text, /Configuration items \(0\)/);
});

test('Service map · reports the last automatic update in the configured time zone', async () => {
  const at = Date.parse('2027-01-05T21:00:00Z');
  const card = await setup({ topology: map, tz: 'America/Bogota',
    assets: { readAt: at, schemaName: 'Inventory', lastChange: { at, added: ['web-5', 'web-6'], removed: ['fw-3'], changed: 0 } } });
  assert.match(card().text, /Map read from Assets schema Inventory.*Updated automatically at 16:00: 2 items added \(web-5, web-6\), 1 removed \(fw-3\)\. Verdicts were recalculated\./);
});

site('Map UI · site dropdowns through the real Assets resolvers, diff, read-only mode, Read again and explicit switch', async (t) => {
  const siteData = fakeAssets(t);
  const app = await mount('setup', 'App', {}, submit);
  const open = () => mapCard(app().child('MapImport'), submit);
  const card = await open();
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  assert.match(picker().text, /only reads Assets.*2,000 objects/);
  await pick(picker().id('lp-assets-schema'), selection.schemaId);
  assert.equal(picker().button('Preview').isDisabled, true);
  pick(picker().id('lp-assets-type'), selection.typeId);
  for (const key of ['minimum', 'users', 'costPerHour', 'offHoursCostPerHour']) {
    const attr = picker().id('lp-assets-' + key);
    assert.equal(attr.value.value, selection[key]);
  }
  assert.match(picker().text, /matched number attributes by name/);
  const refs = picker().nodes.filter((n) => n.type === 'Checkbox' && /\(.+\)$/.test(n.props.label));
  assert.equal(refs.length, 4);
  assert.ok(refs.every((c) => c.props.isChecked));
  await picker().button('Preview').onClick();
  assert.match(card().text, /45 configuration items, 19 redundancy groups and 8 business services/);
  assert.doesNotMatch(card().text, /\(ASSETS\)/);
  assert.deepEqual(diff(card(), 'cis').slice(0, 2), [45, 3]);
  assert.deepEqual(await store.getTopology(), map);
  await card().button('Use this map').onClick();
  const setupData = app().child('MapImport');
  assert.deepEqual(setupData.assets.config, { ...selection, aql: '', itemType: '255', location: '256', overrides: [] });
  const snapshot = await store.getTopology();
  assert.deepEqual(setupData.topology, snapshot);
  const active = await open();
  assert.match(active().text, /Map read from Assets schema .* on .*45 items, 19 groups, 8 services.*Edit it in Assets, then Read again/);
  assert.doesNotMatch(active().text, /Import CSV or JSON|Edit the map/);
  active().button('View the map').onClick();
  const editor = await mount('mapEditor', 'MapEditor', active().child('MapEditor'));
  assert.doesNotMatch(editor().text, /Preview|Add |Remove/);
  assert.ok(editor().nodes.filter((n) => ['Select', 'TypedField'].includes(n.type) && n.props.id !== 'lp-map-search').every((n) => n.props.isDisabled));
  active().button('Close map').onClick();
  await active().button('Read again').onClick();
  assert.deepEqual(diff(active(), 'cis'), [0, 0, 0]);
  assert.deepEqual(await store.getTopology(), snapshot);
  siteData.status = 403;
  await active().button('Read again').onClick();
  assert.match(active().child('Failure').error, /403/);
  assert.doesNotMatch(active().text, /Use this map/);
  const failed = await mount('setup', 'App', {}, submit);
  const warning = await mapCard(failed().child('MapImport'), submit);
  assert.match(warning().text, /kept the previous map.*403/);
  assert.ok(available(warning(), 'SectionMessage'));
  warning().button('Edit in Last Path instead').onClick();
  assert.equal((await store.getSettings()).mapSource, 'assets');
  await warning().button('Stop reading from Assets').onClick();
  assert.equal((await store.getSettings()).mapSource, 'import');
  assert.deepEqual(await store.getTopology(), snapshot);
  assert.equal(failed().child('MapImport').assets, null);
  const detached = await mapCard(failed().child('MapImport'), submit);
  const local = await editMap(detached);
  local().label('Service name 1').onChange(input('New service name'));
  await local().button('Preview').onClick();
  await detached().button('Use this map').onClick();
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
  picker().label('Owner (Web, Storage)').onChange();
  picker().label('Find business services with AQL').onChange();
  assert.equal(picker().button('Preview').isDisabled, true);
  picker().id('lp-assets-aql').onChange(input('x'.repeat(2001)));
  assert.equal(picker().button('Preview').isDisabled, true);
  const query = 'Name = "Mail"';
  picker().id('lp-assets-aql').onChange(input('  ' + query + '  '));
  await picker().button('Preview').onClick();
  const config = { typeId: '', schemaId: '7', aql: query, minimum: '', users: '', costPerHour: '', offHoursCostPerHour: '', itemType: '', location: '', excluded: ['12'] };
  assert.deepEqual(calls, [['assetsPreview', { config }]]);
  assert.match(card().text, /Check this item/);
  const apply = () => card().button('Use this map');
  assert.equal(apply().appearance, 'warning');
  assert.ok(apply().isDisabled);
  await apply().onClick();
  assert.equal(calls.length, 1);
  card().label('Use the map even with these unchecked changes').onChange();
  const stale = apply().onClick;
  picker().label('Find business services with AQL').onChange();
  assert.doesNotMatch(card().text, /Use this map/);
  await stale();
  assert.equal(calls.length, 1);
  await picker().button('Preview').onClick();
  assert.ok(apply().isDisabled);
  card().label('Use the map even with these unchecked changes').onChange();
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
  assert.equal(picker().label('Runs on (Current)').isChecked, true);
});

test('Map UI · keep stale fields visible as missing and require a deliberate replacement', async () => {
  const picker = await mount('assetsPicker', 'AssetsPicker', { onEdit: () => true, saved: { ...selection, aql: '', excluded: ['8'] } },
    async (name) => name === 'assetsSchemas' ? { schemas: [{ id: '7', name: 'One' }] } : {
      types: [{ id: '53', name: 'Job' }], references: [{ id: '8', typeName: 'Job', name: 'Staff' }],
      numbers: [selection.minimum, selection.users, selection.costPerHour].map((id) => ({ id, typeId: '53', typeName: 'Job', name: id })),
    });
  assert.equal(picker().label('Staff (Job)').isChecked, false);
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
  assert.deepEqual(diff(card(), 'services'), [0, 0, 1]);
  const old = card();
  const apply = old.button('Use this map').onClick;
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
  const fields = picker().nodes.filter((n) => n.type === 'Inline' && n.props.space === 'space.200' && n.props.shouldWrap);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].props.children.flat().length, 4);
  assert.ok(fields[0].props.children.flat().every((n) => n.type === 'Box' && n.props.xcss.maxWidth === '340px'));
  pick(field('costPerHour'), '17');
  pick(field('users'), '');
  field('minimum').onChange(null);
  pick(field('offHoursCostPerHour'), '');
  picker().label('Find business services with AQL').onChange();
  picker().label('Find business services with AQL').onChange();
  assert.deepEqual(values(), ['', '', '17', '']);
  assert.doesNotMatch(picker().text, /matched number attributes/);
  await picker().button('Preview').onClick();
  assert.deepEqual(calls, [{ schemaId: '7', typeId: '1', aql: '', minimum: '', users: '', costPerHour: '17', offHoursCostPerHour: '', itemType: '', location: '', excluded: [] }]);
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

test('Map UI · item text suggestions ignore service fields, ambiguity and deliberate clears', async () => {
  const row = (id, name, typeId = '1') => ({ id, typeId, name, typeName: 'Node' });
  const types = [row('1', 'Nodes'), row('2', 'Services')];
  const texts = [row('100', 'TYPE'), row('101', 'Data_Center'), row('102', 'Site', '2'), row('103', 'Location', '2')];
  let sent;
  const read = async (name) => name === 'assetsSchemas' ? { schemas: [row('7', 'Schema')] } : { types, texts };
  const props = { onEdit: () => true, onPreview: (p) => { sent = p.config; } };
  const picker = await mount('assetsPicker', 'AssetsPicker', props, read);
  await pick(picker().id('lp-assets-schema'), '7');
  assert.equal(picker().id('lp-assets-location').value.value, '');
  pick(picker().id('lp-assets-type'), '2');
  assert.equal(picker().id('lp-assets-itemType').value.value, '100');
  assert.equal(picker().id('lp-assets-location').value.value, '101');
  assert.match(picker().text, /matched text attributes by name/);
  pick(picker().id('lp-assets-location'), '');
  await picker().button('Preview').onClick();
  assert.equal(sent.itemType, '100');
  assert.equal(sent.location, '');
  texts.shift();
  const reopened = await mount('assetsPicker', 'AssetsPicker', { ...props, saved: sent }, read);
  assert.equal(reopened().id('lp-assets-location').value.value, '');
  assert.ok(reopened().button('Preview').isDisabled);
  pick(reopened().id('lp-assets-itemType'), '');
  assert.equal(reopened().button('Preview').isDisabled, false);
  for (const label of ['Location', 'Site', 'Data centre']) {
    const type = await mount('assetsPicker', 'AssetsPicker', props, async (name) => name === 'assetsSchemas'
      ? read(name) : { types, texts: [row('77', label)] });
    await pick(type().id('lp-assets-schema'), '7');
    assert.equal(type().id('lp-assets-location').value.value, '77');
  }
});

site('Map UI · review direct peers, refresh verdicts before replacing, then change or clear saved choices', async (t) => {
  const state = fakeAssets(t);
  const app = await mount('setup', 'App', {}, submit);
  const open = () => mapCard(app().child('MapImport'), submit);
  const card = await open();
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  await pick(picker().id('lp-assets-schema'), '7');
  pick(picker().id('lp-assets-type'), '53');
  const kind = (label) => state.rows.find((row) => row.label === label).attributes
    .find((a) => a.objectTypeAttributeId === '255').objectAttributeValues[0];
  const oldKind = kind('dwh-1').value;
  kind('dwh-1').value = kind('san-b').value;
  await picker().button('Preview').onClick();
  assert.match(card().text, /share the same Assets object type and Item type value/);
  assert.ok(card().text.includes(`2 Configuration items (${kind('san-b').value}) san-b, dwh-1`));
  kind('dwh-1').value = oldKind;
  pick(picker().id('lp-assets-itemType'), '');
  await picker().button('Preview').onClick();
  assert.match(card().text, /Suggested redundancy groups.*Without confirmation the service needs all of them.*2 Configuration items san-b, dwh-1/);
  const minimum = 'Minimum running for Reporting · Configuration items (RSM-71)';
  assert.equal(card().label(minimum).value.label, 'Require all (no group)');
  assert.deepEqual(card().label(minimum).options.map((o) => o.value), [0, 1, 2]);
  const stale = card().button('Use this map').onClick;
  pick(card().label(minimum), 1);
  assert.doesNotMatch(card().text, /Use this map|19 redundancy groups/);
  await stale();
  assert.deepEqual(await store.getTopology(), map);
  await card().button('Update preview').onClick();
  assert.match(card().text, /20 redundancy groups/);
  assert.equal(card().label(minimum).value.label, '1 must stay up');
  await picker().button('Preview').onClick();
  assert.equal(card().label(minimum).value.value, 1);
  await card().button('Use this map').onClick();
  assert.equal((await store.getSettings()).assets.config.overrides[0].k, 1);
  const active = await open();
  await active().button('Read again').onClick();
  assert.equal(active().label(minimum).value.value, 1);
  pick(active().label(minimum), 2);
  await active().button('Update preview').onClick();
  assert.deepEqual(diff(active(), 'groups'), [0, 0, 1]);
  await active().button('Use this map').onClick();
  assert.equal((await store.getSettings()).assets.config.overrides[0].k, 2);
  const old = await open();
  const refs = state.rows.find((r) => r.id === '71').attributes.find((a) => a.objectTypeAttributeId === '264');
  refs.objectAttributeValues.pop();
  await old().button('Read again').onClick();
  assert.match(old().child('Failure').error, /Clear group choices/);
  old().button('Change Assets settings').onClick();
  const settings = await mount('assetsPicker', 'AssetsPicker', old().child('AssetsPicker'), submit);
  settings().button('Clear group choices').onClick();
  await settings().button('Preview').onClick();
  assert.doesNotMatch(old().text, /Suggested redundancy groups/);
  assert.match(old().text, /19 redundancy groups/);
  assert.equal((await store.getSettings()).assets.config.overrides[0].k, 2);
  await old().button('Use this map').onClick();
  assert.deepEqual((await store.getSettings()).assets.config.overrides, []);
});

site('Map UI · large catalogues page references and suggestions without forgetting earlier choices', async (t) => {
  const state = fakeAssets(t);
  const groups = 41;
  const service = { id: '999', objectKey: 'WEB-999', label: 'Store', objectType: state.types[2], attributes: [] };
  state.rows = [service];
  state.attrs[53] = [];
  for (let i = 0; i < groups; i++) {
    const web = { id: String(i + 100), name: 'Store web server ' + i, objectSchemaId: '7' };
    state.types.push(web);
    state.attrs[web.id] = [];
    const field = String(300 + i);
    state.attrs[53].push({ id: field, type: 1, name: 'Farm ' + i, referenceObjectType: web });
    const peers = Array.from({ length: 4 }, (_, j) => {
      const id = String(i * 4 + j + 1);
      return { id, objectKey: 'WEB-' + id, label: 'web-' + id, objectType: web, attributes: [] };
    });
    service.attributes.push(attr(field, ...peers));
    state.rows.push(...peers);
  }
  const card = await setup({}, submit);
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  await pick(picker().id('lp-assets-schema'), '7');
  pick(picker().id('lp-assets-type'), '53');
  pick(picker().id('lp-assets-itemType'), '');
  assert.equal(picker().nodes.filter((n) => n.type === 'Checkbox' && /\(.+\)$/.test(n.props.label)).length, 20);
  picker().label('Farm 0 (Business service)').onChange();
  picker().button('Next references').onClick();
  picker().button('Next references').onClick();
  picker().label('Farm 40 (Business service)').onChange();
  picker().button('Previous references').onClick();
  picker().button('Previous references').onClick();
  assert.equal(picker().label('Farm 0 (Business service)').isChecked, false);
  await picker().button('Preview').onClick();
  assert.match(card().text, /1–8 of 39/);
  assert.equal(card().nodes.filter((n) => n.type === 'Select').length, 8);
  const first = card().nodes.find((n) => n.type === 'Select').props;
  pick(first, 2);
  card().button('Next suggestions').onClick();
  const second = card().nodes.find((n) => n.type === 'Select').props;
  pick(second, 3);
  await card().button('Update preview').onClick();
  assert.match(card().text, /9–16 of 39/);
  assert.equal(card().id(second.id).value.value, 3);
  card().button('Previous suggestions').onClick();
  assert.equal(card().id(first.id).value.value, 2);
  await card().button('Use this map').onClick();
  const config = (await store.getSettings()).assets.config;
  assert.deepEqual(config.excluded, ['300', '340']);
  assert.equal(config.overrides.length, 2);
  const map = await store.getTopology();
  assert.equal(map.cis.length, 39 * 4);
  assert.deepEqual(map.groups.map((g) => g.k).sort(), [2, 3]);
});

site('Map UI · same demo in Assets separates links and dependency edits and keeps the verdicts', async (t) => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const recorded = fakeAssets(t);
  const before = await store.getTopology();
  const card = await setup({ topology: before, demoMap: true }, submit);
  card().button('Read the map from Assets').onClick();
  const picker = await mount('assetsPicker', 'AssetsPicker', card().child('AssetsPicker'), submit);
  await pick(picker().id('lp-assets-schema'), selection.schemaId);
  pick(picker().id('lp-assets-type'), selection.typeId);
  await picker().button('Preview').onClick();
  assert.match(card().text, /The map predicts 3 joint outages now and 3 with .* No spare left 1 → 1 Planned 1 → 1.*Same findings as now/);
  assert.deepEqual(diff(card(), 'cis'), [0, 0, 0]);
  assert.match(card().text, /45 items now linked to their Assets objects/);
  assert.doesNotMatch(card().text, /Suggested redundancy groups|2 Configuration items san-b, dwh-1/);
  assert.deepEqual(diff(card(), 'groups'), [0, 0, 0]);
  assert.deepEqual(diff(card(), 'services'), [0, 0, 0]);
  assert.doesNotMatch(card().text, /Assets keys added|Item types changed|Data centres removed|Data centres changed/);
  assert.equal(card().nodes.some((node) => node.props?.['aria-label'] === 'Changed map entries'), false);
  assert.equal(picker().id('lp-assets-itemType').value.value, '255');
  assert.equal(picker().id('lp-assets-location').value.value, '256');
  pick(picker().id('lp-assets-itemType'), '');
  pick(picker().id('lp-assets-location'), '');
  await picker().button('Preview').onClick();
  assert.match(card().text, /Assets did not supply item types.*Assets did not supply data centres/);
  assert.match(card().text, /Reporting \(RSM-71\) 2 Configuration items san-b, dwh-1/);
  assert.doesNotMatch(card().text, /Item types changed|Data centres removed|Data centres changed/);
  assert.doesNotMatch(card().text, /changes every demo verdict/);
  const group = recorded.rows.find((r) => r.label === 'Domain controllers');
  group.attributes.find((a) => a.objectTypeAttributeId === '258').objectAttributeValues[0].value = '2';
  await picker().button('Preview').onClick();
  assert.match(card().text, /The map predicts 3 joint outages now and 5 with .* No spare left 1 → 0 Planned 1 → 1/);
  assert.match(showNames(card), /Groups changed: Domain controllers \(minimum 1 → 2\)/);
  assert.doesNotMatch(showNames(card), /RSM-/);

  const reporting = recorded.rows.find((row) => row.label === 'Reporting');
  const refs = reporting.attributes.find((a) => a.objectTypeAttributeId === '264').objectAttributeValues;
  const original = new Set(refs.map((ref) => ref.referencedObject.id));
  const extra = recorded.rows.filter((row) => row.objectType.id === '51' && !original.has(row.id))
    .sort((a, b) => a.objectKey.localeCompare(b.objectKey)).slice(0, 14);
  for (const row of extra) refs.push({ referencedType: true, referencedObject: { ...row, attributes: [] } });
  await picker().button('Preview').onClick();
  assert.deepEqual(diff(card(), 'cis'), [0, 0, 14]);
  assert.match(card().text, /31 items now linked to their Assets objects/);
  assert.equal(showNames(card).split('\n')[0],
    `Items changed: ${extra.slice(0, 12).map((row) => row.label).join(', ')} and 2 more`);
  assert.deepEqual(await store.getTopology(), before);
});

site('Setup · tracked count reflects the seed and the user sees what happens to SSO labels on removal', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const app = await mount('setup', 'App', {}, async (name, payload) => name === 'remove'
    ? { done: true, untracked: 25, labelFailures: 1 } : submit(name, payload));
  assert.match(app().text, /25 tracked changes.*Find safe times for 3 outages.*SSO reboots only need an exact time/);
  app().button('Remove demo…').onClick();
  assert.match(app().text, /removes last-path-downtime-40m.*edit permission/);
  await app().button('Remove demo and keep work items').onClick();
  const note = app().child('Note').m;
  assert.equal(note.tone, 'warning');
  assert.match(note.text, /could not confirm removal.*1 SSO work item/);
});
