import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { api, ci, config, enable, features, from, handlers, item, jira, map, memory, payload, site, store,
  stored, subject, svc, to } from '../v3/site.mjs';

const { discover } = await import('../../src/backend/fields.js');
const source = await import('../../src/backend/source.js');
const id = 'customfield_439';
const name = 'Affected services';
const native = { id, name, operations: [], schema: { type: 'array', items: 'service-entity-field',
  custom: 'com.atlassian.jira.plugins.service-entity:service-entity-field-cftype' } };
const warning = 'Not checked · this change names services, not the items it takes down';
const withServices = (value, items = null) => {
  const i = item(items);
  i.fields[id] = value;
  return i;
};
const health = async () => (await handlers.adminHandler.mapHealth({})).data;
const panel = async (view) => (await mount('panel', 'Verdict', { view, links: {} }))().text;

site('Affected services · automatic read-only discovery by type or unique field name, never a writable item field', async () => {
  jira.fields.push({ ...native, name: 'Servicios afectados' });
  const options = await svc.sourceOptions();
  assert.deepEqual(options.affectedServicesField, { id, name: 'Servicios afectados' });
  assert.ok(!options.ciFields.some((f) => f.id === id));
  const refused = await svc.sourceSave({ ...config, ciField: { id, kind: 'text' } });
  assert.equal(refused.ok, false);
  assert.deepEqual(discover([{ id, name: 'AFFECTED SERVICES', schema: { type: 'array' } }]).affectedServicesField,
    { id, name: 'AFFECTED SERVICES' });
  assert.equal(discover([native, { ...native, id: 'customfield_432' }]).affectedServicesField, null);
  assert.equal(discover([native, { ...native, id: 'customfield_432', name: 'Other services' }]).affectedServicesField.id, id);
  assert.equal(discover([{ ...native, schema: { type: 'string' } }]).affectedServicesField, null);
  const i = withServices([{ id: 'a', name: 'Shop' }]);
  await enable({ ...config, affectedServicesField: { id: 'customfield_999' } });
  assert.equal((await store.getSettings()).source.affectedServicesField.id, id);
  assert.equal(stored(i).servicesOnly, true);
});

site('Affected services · id, name, scalar, ARI and ambiguous names match services only', () => {
  const services = [{ id: 's1', name: 'Online store' }, { id: 's2', name: 'Checkout' }, { id: 's3', name: 'Checkout' }];
  const matches = source.matchAffectedServices([
    { id: 's3', name: 'Online store' }, { name: ' Online  STORE ' }, { displayName: 'Checkout' },
    'S2', 'Online store', { ari: 'ari:cloud:graph::service/site/s1' }, { serviceId: 's2' },
    { id: 'unknown', name: 'Online store' }, { id: 'a', name: 'East server' },
  ], services);
  assert.deepEqual(matches.map((s) => s.mapId), ['s3', 's1', undefined, 's2', 's1', 's1', 's2', 's1', undefined]);
  assert.equal(matches[2].name, 'Checkout');
});

site('Affected services · a real CI id in the service field never becomes a CI or a safe verdict', async () => {
  jira.fields.push(native);
  const i = withServices([{ id: 'a', name: 'Shop' }, { id: 'external', name: 'Unmapped service' }]);
  const preview = await svc.sourcePreview(config);
  assert.deepEqual(preview.sample[0].cis, []);
  assert.equal(preview.sample[0].servicesOnlyWarning, warning);
  assert.doesNotMatch(JSON.stringify(preview), /Unmapped service/);
  await enable();
  const view = await svc.issueView(subject(i));
  assert.equal(view.servicesOnlyWarning, warning);
  assert.equal(view.status, 'unchecked');
  assert.equal(view.aloneVerdict.safe, false);
  assert.deepEqual(view.servicesTouched, []);
  assert.equal(view.affectedServices[0].mapId, 'shop');
  const text = await panel(view);
  assert.ok(text.includes(warning));
  assert.match(text, /Add the items it takes down to Affected hardware/);
  assert.match(text, /Affected services in Jira.*Shop.*Unmapped service.*no unique match/);
  assert.doesNotMatch(text, /Takes down|\(no configuration items\)|outside the service map/);
  assert.match(await svc.changeText(i.key), /Tue, Jan 5, 02:00 – 03:00 UTC, plus 30 minutes for rollback\./);
  assert.equal((await features.issueStatus(i.id)).status.value.label, 'Not checked');
  const data = await svc.board();
  assert.equal(data.totals.unchecked, 1);
  assert.equal(data.totals.safe, 0);
  assert.equal(data.changes[0].servicesOnlyWarning, warning);
  const board = await mount('board', 'App', {}, async () => data);
  assert.ok(board().text.includes(warning));
  assert.doesNotMatch(JSON.stringify([data, [...memory.entries()]]), /Unmapped service/);
});

site('Affected services · real items and unmapped items retain their own verdicts', async () => {
  jira.fields.push(native);
  const pair = withServices([{ id: 'shop', name: 'External label' }], 'a');
  item('b');
  const unknown = withServices(['Shop'], 'missing-item');
  withServices([]);
  withServices(null);
  withServices({ fieldId: id, value: null });
  await enable();
  const view = await svc.issueView(subject(pair));
  assert.equal(view.status, 'red');
  assert.deepEqual(view.change.cis, ['a']);
  assert.equal(view.servicesOnly, undefined);
  assert.match(await panel(view), /Takes down\s+a\b.*Affected services in Jira.*External label.*Shop/);
  const second = await svc.issueView(subject(unknown));
  assert.equal(second.status, 'unchecked');
  assert.deepEqual(second.change.unknownCis, ['missing-item']);
  assert.match(await panel(second), /Not in the current service map/);
  assert.equal((await health()).servicesOnlyCount, 0);
});

site('Affected services · the administrator sees only the count with confirmed Browse, never service values from the app', async () => {
  jira.fields.push(native);
  withServices([{ id: 'shop' }]);
  withServices(['Third-party service']);
  const hidden = withServices(['Restricted service']);
  hidden.security = true;
  await enable();
  const result = await health();
  assert.equal(result.servicesOnlyCount, 2);
  const render = await mount('setup/serviceMap', 'MapHealth', { health: result });
  assert.match(render().text, /2 changes Last Path cannot check yet/);
  const responses = [result, await svc.board(), await svc.sourceOptions(), await svc.sourcePreview(config)];
  const internal = await source.readCurrent(hidden.id, await store.readState(), undefined, { asAppIdentity: true });
  assert.doesNotMatch(JSON.stringify([responses, internal]), /Third-party service|Restricted service/);
  assert.ok(!JSON.stringify(responses).includes(hidden.key));
  await assert.rejects(svc.issueView(subject(hidden)));
  jira.bulkFails = true;
  const failed = await health();
  assert.equal(failed.servicesOnlyCount, null);
  assert.match(render({ health: failed }).text, /count .* unavailable/);
  jira.users.admin.admin = false;
  assert.equal((await handlers.adminHandler.mapHealth({})).ok, false);
});

site('Affected services · edits to the native field alone refresh the indicator and the JQL verdict', async () => {
  jira.fields.push(native);
  const i = item(null);
  await enable();
  const edit = (field) => handlers.changeCheck({ eventType: 'avi:jira:updated:issue', issue: { id: i.id },
    changelog: { items: [field] } });
  i.fields[id] = { fieldId: id, value: [{ ari: 'ari:cloud:graph::service/site/shop' }] };
  await edit({ fieldId: id });
  assert.equal(stored(i).servicesOnly, true);
  assert.equal(i.props['last-path'].verdict, 'unchecked');
  assert.equal(i.props['last-path'].services, '');
  assert.equal((await svc.issueView(subject(i))).affectedServices[0].mapId, 'shop');
  i.fields[id] = [];
  await edit({ field: name });
  assert.equal(stored(i).servicesOnly, undefined);
  assert.equal((await health()).servicesOnlyCount, 0);
  assert.equal((await svc.issueView(subject(i))).status, 'unchecked');
});

site('Affected services · change source preview, missing dates, and the label prefix fix', async () => {
  jira.fields.push(native);
  const i = withServices(['Shop']);
  i.fields[from] = null;
  const options = { ...config, ciField: { id: 'labels', kind: 'labels' }, ciPrefix: 'host:' };
  await enable(options);
  const view = await svc.issueView(subject(i));
  assert.equal(view.tracked, false);
  assert.equal(view.sourceHint, 'missing-dates');
  const app = await mount('panel', 'App', {}, async () => view);
  assert.match(app().text, /Affected services in Jira.*Shop.*prefix host:/);
  const form = await mount('connect', 'ChangeSource', { tz: 'UTC' }, async (action, payload) =>
    (await handlers.adminHandler[action]({ payload })).data);
  await form().button('Preview').onClick();
  assert.ok(form().text.includes(warning));
  assert.match(form().text, /prefix host:/);
  assert.equal((await health()).servicesOnlyCount, 0);
  assert.ok(i.fields[to]);
});

site('Affected services · an undated search result cannot hide the items of an existing manual booking', async () => {
  jira.fields.push(native);
  const i = withServices(['Shop']);
  i.fields[from] = null;
  await svc.saveChange(subject(i), payload);
  await enable();
  const view = await svc.issueView(subject(i));
  assert.equal(view.origin, 'manual');
  assert.deepEqual(view.change.cis, payload.cis);
  assert.equal(view.servicesOnly, undefined);
  assert.equal(view.affectedServices[0].mapId, 'shop');
  assert.ok(!(await panel(view)).includes(warning));
});

site('Affected services · correcting the item field leaves the native service field untouched', async (t) => {
  jira.fields.push(native);
  const i = withServices([{ id: 'shop' }]);
  await enable();
  const view = await svc.issueView(subject(i));
  const editor = await mount('panel', 'Editor', { view });
  assert.doesNotMatch(editor().text, /Outside the map|\(no configuration items\)/);
  const user = api.asUser();
  const puts = [];
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, params) {
    if (params.method === 'PUT') puts.push(JSON.parse(params.body));
    return user.requestJira(path, params);
  } }));
  const result = await svc.saveChange(subject(i), { ...view.defaults, cis: ['b'], jiraVersion: view.jiraVersion });
  assert.equal(result.committed, true);
  assert.ok(puts.some((put) => put.fields?.[ci]));
  assert.ok(puts.every((put) => !(id in (put.fields || {})) && !(id in (put.update || {}))));
  assert.deepEqual(i.fields[id], [{ id: 'shop' }]);
  assert.deepEqual(stored(i).cis, ['b']);
  assert.equal(stored(i).servicesOnly, undefined);
  assert.equal((await health()).servicesOnlyCount, 0);
});

site('Affected services · existing connections discover the new field, rematch on map edits and shed the flag in manual mode', async () => {
  const i = withServices([{ name: 'Shop' }]);
  await enable();
  const settings = await store.getSettings();
  delete settings.source.affectedServicesField;
  await store.setSettings(settings);
  jira.fields.push(native);
  assert.equal((await svc.syncNow()).ok, true);
  assert.equal(stored(i).servicesOnly, true);
  assert.equal((await svc.issueView(subject(i))).affectedServices[0].mapId, 'shop');
  const services = [{ ...map.services[0], id: 'new-service-id' }];
  await store.commitMap({ ...map, services }, await store.getSettings());
  assert.equal((await svc.issueView(subject(i))).affectedServices[0].mapId, 'new-service-id');
  i.fields[ci] = 'a';
  const prepared = await source.prepareMapRefresh(map);
  assert.equal(prepared.rows[0].servicesOnly, undefined);
  assert.deepEqual(prepared.rows[0].cis, ['a']);
  assert.equal(stored(i).servicesOnly, true);
  assert.equal((await svc.sourceSave({ mode: 'manual', sourceVersion: settings.sourceVersion })).ok, true);
  assert.equal(stored(i).servicesOnly, undefined);
});

site('Affected services · the hourly traversal detects a new or removed field without rewriting unaffected jobs', async () => {
  const i = withServices(['Shop']);
  const mapped = item('a');
  await enable();
  const version = stored(mapped).jiraVersion;
  jira.fields.push(native);
  const added = await source.refreshIfDue({ scheduled: true });
  assert.equal(added.updated, 1);
  assert.equal(stored(i).servicesOnly, true);
  assert.equal(stored(mapped).jiraVersion, version);
  jira.fields.pop();
  const removed = await source.refreshIfDue({ scheduled: true });
  assert.equal(removed.updated, 1);
  assert.equal(stored(i).servicesOnly, undefined);
  assert.equal((await svc.issueView(subject(i))).status, 'unchecked');
  assert.equal((await health()).servicesOnlyCount, 0);
});

site('Affected services · only the direct viewer read supplies names and the sidebar omits long tails explicitly', async (t) => {
  jira.fields.push(native);
  const i = withServices(['Private service from application search']);
  await enable();
  const user = api.asUser();
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, params) {
    const result = await user.requestJira(path, params);
    if (!path.includes('/issue/' + i.id + '?') || !path.includes(id)) return result;
    const body = JSON.parse(await result.text());
    body.fields[id] = Array.from({ length: 111 }, (_, n) => ({ name: 'Viewer service ' + n }));
    return { ...result, text: async () => JSON.stringify(body) };
  } }));
  const view = await svc.issueView(subject(i));
  assert.equal(view.affectedServices.length, 100);
  assert.equal(view.affectedServicesOmitted, 11);
  assert.match(await panel(view), /Viewer service 0.*remaining affected services \(11\)/);
  assert.doesNotMatch(JSON.stringify(view), /Private service/);
  assert.doesNotMatch(JSON.stringify([...memory.entries()]), /Private service|Viewer service/);
});

site('Affected services · reader tools keep service-only changes unchecked, omit private labels and restrict the health count', async () => {
  jira.fields.push(native);
  const i = withServices([{ id: 'a', name: 'Private service' }]);
  const hidden = withServices(['Private service 2']);
  hidden.security = true;
  await enable();
  const responses = await Promise.all([
    handlers.actExplainChange({ issueKey: i.key }), handlers.actListCollisions({}),
    handlers.actWhatIfMove({ issueKey: i.key, newStart: '2027-01-05 03:30' }), handlers.actMapHealth({}),
  ]);
  const [explanation, list, move, report] = responses.map((s) => JSON.parse(s.match(/```json\n([\s\S]*?)\n```$/)[1]));
  assert.equal(explanation.verdict, 'unchecked');
  assert.deepEqual(explanation.items, []);
  assert.equal(list.verdict, 'unchecked');
  assert.equal(move.verdict, 'unchecked');
  assert.equal(report.servicesOnlyCount, 1);
  for (const s of responses.slice(0, 3)) assert.ok(s.includes(warning));
  assert.doesNotMatch(responses.join(' '), /Private service|\(no configuration items\)/);
  assert.ok(!responses.join(' ').includes(hidden.key));
});
