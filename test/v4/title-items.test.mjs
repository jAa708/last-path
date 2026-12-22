import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { mount, mountTree } from '../review-ui.cjs';
import { api, ci, config, context, day, edits, enable, evaluationDemo, from, handlers, item, jira, memory, minute, now,
  site, start, store, stored, svc, time, to } from '../v3/site.mjs';
import { titleItemReader, titleRangeHistory } from '../../src/backend/titleItems.js';
const { getLookBack, lookBack } = await import('../../src/backend/lookBack.js');

const topology = {
  cis: [
    { id: 'web-1', name: 'East server', assetKey: 'WEB-001' }, { id: 'web-2', name: 'West server' },
    { id: 'web-3', name: 'Server Three' }, { id: 'web-4', name: 'Server Four' },
    { id: 'web', name: 'Backup' }, { id: 'spare-1', name: 'Shared server' }, { id: 'spare-2', name: 'SHARED SERVER' },
    { id: 'db-1' }, { id: 'pay-db-1' }, { id: 'fw-1', name: 'Étage serveur' }, { id: '4' },
  ],
  groups: [{ id: 'web-pair', name: 'East server pool', k: 1, of: ['ci:web-1', 'ci:web-2', 'ci:web-4'] }],
  services: [{ id: 'web-app', name: 'Web app', structure: 'grp:web-pair' }, { id: 'database', name: 'Database', structure: 'ci:db-1' }],
};
const windows = [{ id: 'night', name: 'Night', type: 'maintenance', start, end: start + day }];
const setMap = (settings = {}, map = topology) => store.commitMap(map, { tz: 'UTC', ...settings }, windows);
const read = titleItemReader(topology);
const json = (answer) => JSON.parse(answer.split('```json\n')[1].split('\n```')[0]);
const titled = (title, value = null, at = start) => Object.assign(item(value, at), { summary: title });
const admin = async (name, payload) => {
  const result = await handlers.adminHandler[name]({ context, payload });
  assert.equal(result.ok, true, result.error);
  return result.data;
};

test('title reader uses only complete, distinctive, current and unambiguous aliases', () => {
  assert.deepEqual(read('Patch (wEb-1), WEST  SERVER and WEB-001, then étaGe serveur.').items, ['web-1', 'web-2', 'fw-1']);
  assert.deepEqual(read('Patch website web Backup db-10 xdb-1 prefix/db-1 pay-db-1 DB-1_').items, ['pay-db-1']);
  assert.deepEqual(read('Patch Shared server, East server pool, web-pair and Web app.').items, []);
  assert.deepEqual(read('Patch East server, [db-1].').items, ['web-1', 'db-1']);
  assert.deepEqual(titleItemReader({ cis: [{ id: 'x-1' }, { id: 'x-2', name: 'x-1' }] })('Patch x-1').items, []);
  assert.deepEqual(titleItemReader({ cis: [{ id: 'x-1' }], services: [{ id: 'svc', name: 'x-1' }] })('Patch x-1').items, []);
});

test('title lists retain whole items, ranges report uncertainty and negation removes affected matches', () => {
  assert.deepEqual(read('web-1, web-2 and web-3'), { items: ['web-1', 'web-2', 'web-3'], unclear: false });
  assert.deepEqual(read('web-1 to web-4'), { items: ['web-1', 'web-4'], unclear: true });
  assert.deepEqual(read('web-1..4'), { items: ['web-1'], unclear: true });
  assert.deepEqual(read('web-1–4'), { items: ['web-1'], unclear: true });
  assert.deepEqual(read('Patch web-1 to fix startup'), { items: ['web-1'], unclear: false });
  assert.deepEqual(read('Patch web-1 without touching web-2 and web-3. Then restart web-4.').items, ['web-1', 'web-4']);
  assert.deepEqual(read('No impact on web-2. Restart web-4 except web-2.').items, ['web-4']);
  assert.deepEqual(read('web-1 and west server are not affected. Patch web-4.').items, ['web-4']);
  assert.deepEqual(read('Patch web-2 but do not touch WEB-2').items, []);
  assert.deepEqual(read('Patch web-1 but don’t touch web-2. West server won’t be touched.').items, ['web-1']);
  assert.deepEqual(read('Patch web-1, no impact on web-2. Web-4 (no impact).').items, ['web-1']);
});

test('title reader measures 2,000 items against 1,000 titles, including index construction', (t) => {
  const cis = Array.from({ length: 2000 }, (_, i) => ({ id: `edge-node-${i}`, name: `Edge production server ${i}`, assetKey: `SITE-${5000 + i}` }));
  const titles = Array.from({ length: 1000 }, (_, i) => `Restart edge-node-${i} and Edge production server ${i + 1000}, except SITE-${i + 5001}.`);
  const before = performance.now();
  const lookup = titleItemReader({ cis });
  const results = titles.map(lookup);
  t.diagnostic(`2,000 items × 1,000 titles with index: ${(performance.now() - before).toFixed(1)} ms`);
  assert.ok(results.every(({ items, unclear }, i) => items.length === 2 && items[0] === cis[i].id && items[1] === cis[i + 1000].id && !unclear));
});

site('Look back uses named items on closed changes with an empty field and preserves finding provenance', async () => {
  const otherMap = { ...topology, groups: [{ ...topology.groups[0], of: ['ci:web-1', 'ci:web-2'] }] };
  await setMap({ source: config, bufferMin: 0 }, otherMap);
  const past = now - 10 * day;
  const closed = (title, value, at = past) => {
    const issue = titled(title, value, at);
    issue.fields.status = { name: 'Successful', statusCategory: { key: 'done' } };
    return issue;
  };
  const inferred = closed('Patch web-1..4 with special maintenance text', null);
  const explicit = closed('Patch web-1', 'web-2');
  closed('No impact on west server', '');
  closed('Update Backup and Shared server', null);
  closed('Patch web-2', 'unknown hardware');
  titled('Open change web-2', null, past);
  const result = await lookBack({ days: 30 });
  assert.deepEqual([result.read, result.checked, result.readFromTitle, result.calendarWarnings, result.outages], [6, 2, 1, 1, 1]);
  assert.equal(result.partial, true);
  assert.ok(result.notes.includes(titleRangeHistory));
  const flags = (r) => Object.fromEntries(r.findings[0].changes.map(({ key, itemsFromTitle }) => [key, itemsFromTitle]));
  assert.deepEqual(flags(result), { [inferred.key]: true, [explicit.key]: false });
  assert.deepEqual(flags((await getLookBack()).result), flags(result));
  assert.doesNotMatch(JSON.stringify(memory.get('look-back')), /special maintenance text/);
  const text = await handlers.actLookBack({ days: 30 });
  assert.match(text, /Last Path read items from the title of 1 checked change\./);
  assert.match(text, /Items read from the title/);
  assert.equal(json(text).readFromTitle, 1);
  assert.deepEqual(flags(json(text)), flags(result));
  assert.deepEqual(edits(), []);

  const file = 'setup/lookBack';
  const render = await mountTree(file, 'LookBack', { LookBackResult: file, Finding: file }, () =>
    ({ available: true, sample: false, jql: config.jql, days: 30, result }));
  assert.match(render().text, /Last Path checked 2 changes out of 6 it read\..*Last Path read items from the title of 1 checked change\./);
  assert.match(render().text, /special maintenance text.*Items read from the title/);
});

site('sidebar Use action preselects items and saves through the normal Jira editor, also with Affected services', async () => {
  await setMap();
  const services = 'customfield_133';
  jira.fields.push({ id: services, name: 'Affected services', schema: { custom: 'plugin:service-entity-field' } });
  const issue = titled('Patch web-4');
  issue.fields[services] = [{ name: 'Web app' }];
  await enable();
  const call = async (name, payload) => {
    const result = await handlers.uiHandler[name]({ payload, context: { ...context, extension: { issue } } });
    assert.equal(result.ok, true, result.error);
    return result.data;
  };
  const render = await mount('panel', 'App', {}, call);
  const view = render().child('Verdict').view;
  assert.equal(view.status, 'unchecked');
  assert.equal(view.servicesOnly, true);
  const panel = await mountTree('panel', 'App', { Verdict: 'panel', Editor: 'panel' }, call);
  assert.match(panel().text, /The title names web-4, but the change does not list any item, so Last Path has not checked it\./);
  panel().button('Use web-4').onClick();
  assert.deepEqual(panel().id('lp-cis').value.map(({ value }) => value), ['web-4']);
  assert.deepEqual(edits(), []);
  assert.deepEqual(stored(issue).cis, ['(no configuration items)']);
  const save = panel().nodes.find(({ type, props }) => type === 'LoadingButton' && props.children.some((value) => typeof value === 'string' && /^Save\b/.test(value)));
  assert.ok(save);
  await save.props.onClick();
  assert.deepEqual(edits().map(({ who }) => who), ['admin']);
  assert.deepEqual(stored(issue).cis, ['web-4']);
  assert.doesNotMatch(panel().text, /The title names web-4/);
});

site('setup lists only visible changes and writes just the item field on each still-empty editable issue', async (t) => {
  await setMap();
  const updated = titled('Patch west server');
  const nowFilled = titled('Patch web-4');
  const refused = titled('Patch web-1');
  const hidden = titled('Private web-4');
  hidden.security = true;
  jira.projects.OTHER = { key: 'OTHER', id: '2' };
  jira.users.admin.perms.OTHER = ['BROWSE_PROJECTS'];
  refused.project = 'OTHER';
  const untouched = titled('without touching web-4');
  await enable();
  const { titleItems: listing } = await admin('mapHealth');
  assert.deepEqual([listing.missing, listing.named], [4, 3]);
  assert.deepEqual(new Set(listing.rows.map(({ key }) => key)), new Set([updated.key, nowFilled.key, refused.key]));
  assert.ok(!JSON.stringify(listing).includes(hidden.key));
  nowFilled.fields[ci] = 'db-1';
  const requests = [];
  const requestJira = api.asUser().requestJira;
  t.mock.method(api, 'asUser', () => ({ requestJira(path, options) {
    if (options?.method === 'PUT') requests.push(JSON.parse(options.body).fields);
    return requestJira(path, options);
  } }));
  const result = await admin('addTitleItems', listing);
  assert.equal(result.written, 1);
  assert.deepEqual(Object.fromEntries(result.skipped.map(({ key, reason }) => [key, reason])), {
    [refused.key]: 'You cannot edit this change.', [nowFilled.key]: 'The item field already lists items.',
  });
  assert.deepEqual(requests, [{ [ci]: 'West server' }]);
  assert.deepEqual(edits().map(({ who, path }) => [who, path]), [['admin', `/rest/api/3/issue/${updated.id}`]]);
  assert.equal(nowFilled.fields[ci], 'db-1');
  assert.equal(refused.fields[ci], null);
  assert.equal(untouched.fields[ci], null);
  assert.deepEqual(stored(updated).cis, ['web-2']);
});

site('setup preserves unrelated system labels and rechecks items after permission awaits', async (t) => {
  await setMap();
  const issue = titled('Patch web-4');
  const filled = titled('Patch web-1');
  const mapping = { ...config, ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: 'ci:' };
  await enable(mapping);
  const listing = (await admin('mapHealth')).titleItems;
  assert.deepEqual([listing.missing, listing.named], [2, 2]);
  const requestJira = api.asUser().requestJira;
  t.mock.method(api, 'asUser', () => ({ requestJira(path, options) {
    if (path.includes('/mypermissions?') && path.endsWith(`issueId=${filled.id}`)) filled.labels.push('ci:web-2');
    if (path === `/rest/api/3/issue/${issue.id}` && options.method === 'PUT') issue.labels.push('owner-reviewed');
    return requestJira(path, options);
  } }));
  const result = await admin('addTitleItems', listing);
  assert.equal(result.written, 1);
  assert.deepEqual(result.skipped.map(({ key, reason }) => [key, reason]), [[filled.key, 'The item field already lists items.']]);
  assert.deepEqual(issue.labels, ['last-path', 'owner-reviewed', 'ci:web-4']);
  assert.deepEqual(filled.labels, ['last-path', 'ci:web-2']);
});

site('setup suppresses Assets edits, caps the list at 20 and accepts drafts missing planned dates', async () => {
  await setMap();
  for (let i = 0; i < 21; i++) titled('Patch web-1');
  const draft = titled('Patch web-4');
  draft.fields[from] = draft.fields[to] = null;
  await enable();
  const listing = (await admin('mapHealth')).titleItems;
  assert.deepEqual([listing.missing, listing.named, listing.rows.length], [22, 22, 20]);
  for (const row of listing.rows) if (row.id !== draft.id) jira.issues.get(row.id).fields[ci] = 'web-2';
  assert.ok((await admin('mapHealth')).titleItems.rows.some(({ id }) => id === draft.id));

  jira.fields.find(({ id }) => id === ci).schema.custom = 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype';
  for (const issue of jira.issues.values()) issue.fields[ci] = [];
  await setMap({ source: { ...config, ciField: { ...config.ciField, kind: 'assets' } } });
  await svc.syncNow();
  const assets = (await admin('mapHealth')).titleItems;
  assert.equal(assets.editable, false);
  assert.equal(assets.named, 22);
  assert.deepEqual(assets.rows, []);
  const refusal = await handlers.adminHandler.addTitleItems({ context, payload: listing });
  assert.equal(refusal.error, 'Add the items in Jira.');
  assert.deepEqual(edits(), []);
});

test('setup selection starts checked and shows skipped changes and their reasons', async () => {
  const rows = [1, 2, 3].map((n) => ({ id: String(n), key: `OPS-${n}`, title: `Patch web-${n}`, items: [`web-${n}`], unclear: false }));
  const calls = [];
  const render = await mount('setup/serviceMap', 'TitleItems', { candidates: { missing: 12, named: 9, rows, stamp: 'r', editable: true },
    onRefresh: () => calls.push('refresh') }, (name, payload) => {
    calls.push([name, payload]);
    return { written: 1, skipped: [{ id: '3', reason: 'You cannot edit this change.' }] };
  });
  assert.match(render().text, /12 changes do not say which items they take down\. The titles of 9 name them\./);
  const second = render().label('OPS-2 · Patch web-2 · web-2');
  assert.equal(second.isChecked, true);
  second.onChange();
  assert.equal(render().label(second.label).isChecked, false);
  await render().button('Add the items to 2 changes').onClick();
  assert.match(render().text, /Added items to 1 change\. OPS-3 · You cannot edit this change\./);
  assert.deepEqual(calls, [['addTitleItems', { rows: [{ id: '1', items: ['web-1'], unclear: false }, { id: '3', items: ['web-3'], unclear: false }], stamp: 'r' }], 'refresh']);
});

site('the three planning tools warn anonymously and a proven failure still wins', async () => {
  await setMap();
  const hidden = titled('Patch web-4 with private details', null, start + 3 * minute);
  hidden.security = true;
  await enable();
  const input = { configurationItems: 'web-1', start: time(start + 120 * minute), earliestStart: time(start + 120 * minute), durationMinutes: 60 };
  const warning = 'A change on the same services names items only in its title, so it was not compared.';
  const answers = await Promise.all([handlers.actDeploymentGate(input), handlers.actCheckWindow(input), handlers.actSuggestSafeStart(input)]);
  assert.deepEqual(answers.map((answer) => json(answer).verdict), ['unchecked', 'unchecked', 'unchecked']);
  assert.equal(json(answers[0]).gate, 'review');
  assert.deepEqual(json(answers[2]).starts, []);
  for (const answer of answers) {
    assert.ok(json(answer).warnings.includes(warning));
    assert.ok(answer.split('```')[0].includes(warning));
    assert.ok(!answer.includes(hidden.key) && !answer.includes(hidden.summary));
  }
  const board = await svc.board({ facts: false });
  assert.equal(board.totals.collisions, 0);
  const fail = json(await handlers.actDeploymentGate({ ...input, configurationItems: 'web-1, web-2, web-4' }));
  assert.equal(fail.gate, 'fail');
  assert.ok(fail.warnings.includes(warning));
  assert.ok(!json(await handlers.actDeploymentGate({ ...input, configurationItems: 'db-1' })).warnings.includes(warning));
  const rename = () => handlers.changeCheck({ issue: { id: hidden.id }, eventType: 'avi:jira:updated:issue',
    changelog: { items: [{ fieldId: 'summary' }] } });
  hidden.summary = 'Patch without touching web-4';
  await rename();
  assert.equal(json(await handlers.actDeploymentGate(input)).gate, 'pass');
  hidden.summary = 'Patch web-4';
  await rename();
  assert.equal(json(await handlers.actDeploymentGate(input)).gate, 'review');
  hidden.fields[ci] = 'db-1';
  await svc.syncNow();
  assert.equal(json(await handlers.actDeploymentGate(input)).gate, 'pass');
});

site('Jira-backed demo retains planning and history figures without title suggestions', async (_, advance) => {
  await evaluationDemo(advance);
  const board = await svc.board({ facts: false });
  assert.deepEqual([board.totals.changes, board.totals.naive, board.totals.collisions], [25, 38, 3]);
  assert.equal((await svc.propose(context)).moves.length, 6);
  assert.equal((await admin('mapHealth')).titleItems, undefined);
  const history = await lookBack({ days: 90 });
  assert.deepEqual([history.checked, history.calendarWarnings, history.outages, history.readFromTitle], [232, 122, 4, 0]);
  assert.ok(history.findings.every(({ changes }) => changes.every(({ itemsFromTitle }) => itemsFromTitle === false)));
});
