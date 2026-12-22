import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mount } from '../review-ui.cjs';
import { api, ci, config, day, enable, from, handlers, item, jira, map, memory, minute, searches,
  site, start, store, stored, svc, time, to } from '../v3/site.mjs';

const { adminHandler: admin, changeCheck } = handlers;
const event = (issue, ...fields) => ({
  issue: { id: issue.id, key: issue.key }, eventType: fields.length ? 'avi:jira:updated:issue' : 'avi:jira:created:issue',
  ...(fields.length ? { changelog: { items: fields.map((fieldId) => ({ fieldId })) } } : {}),
});
const edit = (issue, ...fields) => changeCheck(event(issue, ...fields));
const shift = (i, at) => Object.assign(i.fields, { [from]: time(at), [to]: time(at + 60 * minute) });
const property = (i) => i.props['last-path'];
const comment = (i) => i.comments[0].body.content.flatMap((p) => p.content.map((t) => t.text)).join(' ');
const writes = () => jira.log.filter((r) => /\/comment(?:\/\d+)?$/.test(r.path) && ['POST', 'PUT'].includes(r.method));
const save = (enabled = true, demo = false, previous = !enabled) => admin.saveWorkflow({ payload: { enabled, previous, demo } });
const turnOn = async () => assert.equal((await save()).ok, true);
const getSettings = async () => (await admin.setup({})).data.settings;
const basic = async (options = config) => {
  const a = item('a');
  const b = item('b');
  await enable(options);
  await turnOn();
  jira.log = [];
  return { a, b };
};

test('Workflow · a filtered product event, never an app-identity resolver', () => {
  const file = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
  assert.match(file, /\n  trigger:[^]*function: change-check[^]*avi:jira:created:issue[^]*avi:jira:updated:issue[^]*filter:\s+ignoreSelf: true/);
  assert.match(file, /- key: change-check\s+handler: index.changeCheck/);
  assert.equal(typeof changeCheck, 'function');
  assert.equal(admin.changeCheck, undefined);
  assert.equal(handlers.uiHandler.changeCheck, undefined);
  assert.equal(handlers.uiHandler.saveWorkflow, undefined);
});

site('Workflow · an administrator opts in from the actual checkbox, with stale-view and demo guards', async () => {
  const initial = await getSettings();
  assert.equal(initial.workflowComments, false);
  jira.users.admin.admin = false;
  assert.match((await save()).error, /Only Jira administrators/);
  jira.users.admin.admin = true;
  assert.match((await save('true', false, false)).error, /whether/);
  assert.equal((await save(true, true)).ok, false);
  const reloads = [];
  const render = await mount('workflow', 'WorkflowSetting',
    { enabled: false, demo: false, locked: false, onSaved: () => reloads.push(true) },
    async (name, payload) => {
      const result = await admin[name]({ payload });
      assert.equal(result.ok, true);
      return result.data;
    });
  const label = 'Comment on a change when it creates an outage or leaves a service with no redundancy';
  assert.equal(render().button('Save comment setting').isDisabled, true);
  render().label(label).onChange();
  assert.equal(render().label(label).isChecked, true);
  await render().button('Save comment setting').onClick();
  assert.match(render().text, /Comment setting saved\./);
  assert.equal(render().button('Save comment setting').isDisabled, true);
  assert.deepEqual(reloads, [true]);
  assert.equal((await getSettings()).workflowComments, true);
  assert.match((await save()).error, /Reload/);
  assert.equal((await save(false)).ok, true);
});

site('Workflow · a created issue immediately gets its JQL property as the app, even with comments off', async (t) => {
  const a = item('a');
  await enable();
  jira.asUserFails = true;
  jira.log = [];
  const b = item('b');
  const search = [];
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (path.endsWith('/search/jql')) search.push(JSON.parse(opts.body));
    return client.requestJira(path, opts);
  } }));
  await edit(b);
  assert.equal(property(a).verdict, 'outage');
  assert.equal(property(b).verdict, 'outage');
  assert.equal(property(b).services, 'Shop');
  assert.deepEqual(search[0].reconcileIssues, [Number(b.id)]);
  assert.deepEqual(stored(b).cis, ['b']);
  assert.equal(writes().length, 0);
  assert.ok(jira.log.every((r) => r.who === 'app'));
  assert.equal(searches().length, 1);
});

site('Workflow · status and label changes only track issues that pass the whole saved search', async () => {
  const { b } = await basic({ ...config, jql: 'labels = last-path OR project = ALT ORDER BY created', excludeRestricted: true });
  const hidden = item();
  hidden.security = true;
  await edit(hidden);
  assert.equal(stored(hidden), undefined);
  assert.equal(property(hidden), undefined);
  await edit(b, 'labels');
  assert.equal(property(b).verdict, 'outage');
  b.labels = [];
  await edit(b, 'labels');
  assert.equal(stored(b), undefined);
  assert.equal(property(b), undefined);
  b.labels = ['last-path'];
  await edit(b, 'labels');
  assert.equal(property(b).verdict, 'outage');
  b.fields.status = { name: 'Declined' };
  await edit(b, 'status');
  assert.equal(stored(b), undefined);
  assert.equal(property(b), undefined);
});

site('Workflow · unrelated projects and non-matches exit after one id probe, before a claim or schedule scan', async (t) => {
  await basic({ ...config, jql: 'project = OPS AND labels = last-path ORDER BY created' });
  const outside = jira.createIssue('OTHER', 'Other project', ['last-path']);
  const noLabel = jira.createIssue('OPS', 'Same project, different work');
  const scans = t.mock.method(memory, 'keys');
  const writes = t.mock.method(memory, 'set');
  const client = api.asApp();
  const probes = [];
  t.mock.method(api, 'asApp', () => ({ requestJira(path, opts) {
    probes.push(JSON.parse(opts.body));
    return client.requestJira(path, opts);
  } }));
  await edit(outside);
  await edit(noLabel, 'labels');
  assert.deepEqual(probes.map((body) => body.reconcileIssues), [[+outside.id], [+noLabel.id]]);
  assert.ok(probes.every((p) => /^id = \d+ AND \(project = OPS AND labels = last-path\)$/.test(p.jql)));
  assert.equal(jira.log.length, 2);
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
});

site('Workflow · a failed admission lookup is retried from live Jira data', async () => {
  await basic();
  const incoming = item('a');
  jira.searchError = 'Unavailable';
  await edit(incoming);
  assert.equal(stored(incoming), undefined);
  assert.ok(memory.has('workflow:retry:' + incoming.id));
  delete jira.searchError;
  await handlers.hourlySync();
  assert.equal(stored(incoming).key, incoming.key);
  assert.equal(memory.has('workflow:retry:' + incoming.id), false);
});

site('Workflow · a burst publishes once, changes the same internal note, then clears it in place', async () => {
  const { a, b } = await basic();
  await Promise.all([edit(b, ci), edit(b, from), edit(b, to), edit(b, 'labels')]);
  assert.equal(searches().length, 1);
  assert.deepEqual(writes().map((r) => r.method), ['POST']);
  assert.equal(b.comments.length, 1);
  assert.match(comment(b), /Together with OPS-1, this change takes Shop down/);
  assert.match(comment(b), /02:00.*03:30 UTC/);
  assert.equal(b.comments[0].properties.find((p) => p.key === 'sd.public.comment').value.internal, true);
  assert.equal(b.comments[0].body.content.at(-1).content[0].marks[0].attrs.href,
    'https://example.atlassian.net/jira/apps/beab026c-3b77-4029-bd1b-0fed859c32bd/offline-env');
  await edit(b, ci);
  assert.equal(writes().length, 1);
  shift(b, start + 30 * minute);
  await Promise.all([edit(b, from), edit(b, to)]);
  assert.equal(property(b).start, start + 30 * minute);
  assert.match(comment(b), /02:30/);
  assert.deepEqual(writes().map((r) => r.method), ['POST', 'PUT']);
  b.fields[ci] = 'c';
  await edit(b, 'Affected hardware');
  assert.equal(property(a).verdict, 'safe');
  assert.equal(property(b).verdict, 'unchecked');
  assert.match(comment(b), /cannot confirm whether the previous risk has cleared/);
  b.fields[ci] = 'a';
  await edit(b, 'Affected hardware');
  assert.equal(property(b).verdict, 'safe');
  assert.match(comment(b), /previous risk has cleared/);
  assert.equal(b.comments.length, 1);
  assert.ok(writes().slice(1).every((r) => r.path.endsWith('/comment/1')));
  assert.ok(jira.log.every((r) => r.who === 'app'));
});

site('Workflow · the warning clears on A when B moves away, with no new note on B', async () => {
  const { a, b } = await basic();
  await edit(a, ci);
  shift(b, start + day);
  await edit(b, from, to);
  assert.match(comment(a), /previous risk has cleared/);
  assert.equal(a.comments.length, 1);
  assert.equal(b.comments.length, 0);
  shift(b, start);
  await edit(b, from, to);
  assert.equal(a.comments.length, 1);
  assert.match(comment(a), /takes Shop down/);
});

site('Workflow · an unknown item on B cannot establish that A is now clear', async () => {
  const { a, b } = await basic();
  await edit(a, ci);
  b.fields[ci] = 'not-in-the-map';
  await edit(b, ci);
  assert.match(comment(a), /cannot confirm whether/);
  assert.equal(a.comments.length, 1);
});

site('Workflow · no event loop for comments, properties, unrelated fields, app edits and malformed ids', async () => {
  const { b } = await basic();
  await changeCheck({ ...event(b), selfGenerated: true });
  await changeCheck({ ...event(b, ci), isSelfGenerated: true });
  await changeCheck({ ...event(b, ci), historyMetadata: { type: 'last-path:edit' } });
  await changeCheck({ ...event(b, ci), comment: {} });
  const moved = event(b, from, to, 'labels');
  moved.changelog.historyMetadata = { type: 'last-path:edit' };
  await changeCheck(moved);
  await edit(b, 'last-path', 'property', 'comment', 'description', 'summary');
  await changeCheck({ eventType: 'avi:jira:updated:issue', issue: b });
  await edit({ id: '101 OR project = X' });
  await changeCheck({ eventType: 'avi:jira:created:comment', issue: b });
  assert.deepEqual(jira.log, []);
  assert.equal(memory.has('workflow:latest:' + b.id), false);
});

site('Workflow · a re-slot marks its actual user PUT so a returned event cannot run a second check', async (t) => {
  await basic();
  const client = api.asUser();
  const requests = [];
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, options) {
    if (options.method === 'PUT') requests.push({ path, body: JSON.parse(options.body) });
    return client.requestJira(path, options);
  } }));
  const context = { accountId: jira.user };
  const plan = await svc.propose(context);
  const result = await svc.apply(context, plan.id);
  assert.equal(result.applied.length, 1);
  const [write] = requests;
  assert.equal(write.body.historyMetadata.type, 'last-path:edit');
  const moved = event({ id: write.path.split('/').at(-1) }, ...Object.keys(write.body.fields), 'labels');
  moved.changelog.historyMetadata = write.body.historyMetadata;
  jira.log = [];
  await changeCheck(moved);
  assert.deepEqual(jira.log, []);
});

site('Workflow · never names a partner with issue security or from a different project', async () => {
  const { a, b } = await basic();
  a.security = true;
  await edit(b, from);
  assert.doesNotMatch(comment(b), /OPS-1/);
  assert.match(comment(b), /another change/);
  a.security = false;
  a.project = 'ALT';
  a.key = 'ALT-1';
  await edit(b, to);
  assert.doesNotMatch(comment(b), /ALT-1|OPS-1/);
});

for (const [why, mutate] of [
  ['a new project and key', (a, b) => { b.project = 'NEW'; b.key = 'NEW-1'; }],
  ['a new project even if Jira returns the old key', (a, b) => { b.project = 'NEW'; }],
  ['a newly restricted partner', (a) => { a.security = true; }],
]) {
  site('Workflow · final audience check suppresses stale keys after ' + why, async (t) => {
    const { a, b } = await basic();
    const client = api.asApp();
    const race = t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
      if (path.endsWith('/serverInfo')) mutate(a, b);
      return client.requestJira(path, opts);
    } }));
    await edit(b, ci);
    assert.equal(writes().length, 0);
    race.mock.restore();
    await edit(b, ci);
    assert.doesNotMatch(comment(b), /OPS-1/);
    assert.match(comment(b), /another change/);
  });
}

site('Workflow · security alone invalidates every active reference, including beyond the first four peers', async () => {
  const b = item('b');
  const peers = Array.from({ length: 6 }, () => item('a'));
  await enable();
  await turnOn();
  for (const a of peers) {
    await edit(a, ci);
    assert.ok(comment(a).includes(b.key));
  }
  const revision = await store.getRevision();
  b.security = true;
  await edit(b, 'security');
  assert.equal(await store.getRevision(), revision);
  assert.equal(peers.filter((a) => comment(a).includes(b.key)).length, 2);
  await handlers.hourlySync();
  assert.equal(peers.filter((a) => comment(a).includes(b.key)).length, 0);
  assert.ok(peers.every((a) => a.comments.length === 1));
});

const deny = (t, predicate) => {
  const client = api.asApp();
  return t.mock.method(api, 'asApp', () => ({ async requestJira(path, options) {
    if (predicate(path, options)) return { ok: false, status: 403, text: async () => '{}' };
    return client.requestJira(path, options);
  } }));
};

site('Workflow · a denied property on a neighbour cannot block the edited issue or its comment', async (t) => {
  const { a, b } = await basic();
  const refusal = deny(t, (path) => path.endsWith('/' + a.id + '/properties/last-path'));
  await edit(b, ci);
  assert.equal(property(a), undefined);
  assert.equal(property(b).verdict, 'outage');
  assert.match(comment(b), /takes Shop down/);
  assert.ok(memory.has('workflow:retry:' + b.id));
  refusal.mock.restore();
  await handlers.hourlySync();
  assert.equal(property(a).verdict, 'outage');
  assert.equal(writes().length, 1);
});

site('Workflow · five persistent comment refusals cannot starve clearance after a move', async (t) => {
  const denied = Array.from({ length: 5 }, () => item('a', start + 2 * day));
  item('b', start + 2 * day);
  const { a, b } = await basic();
  deny(t, (path) => denied.some((issue) => path.endsWith('/' + issue.id + '/comment')));
  for (const issue of denied) await edit(issue, ci);
  assert.ok(denied.every((issue) => memory.has('workflow:retry:' + issue.id)));
  await edit(a, ci);
  shift(b, start + day);
  await handlers.hourlySync();
  assert.match(comment(a), /The previous risk has cleared/);
  assert.equal(a.comments.length, 1);
});

site('Workflow · a prior clearance is revised when the next edit makes it impossible to confirm', async () => {
  const { a, b } = await basic();
  await edit(a, ci);
  b.fields[ci] = 'a';
  await edit(b, ci);
  assert.match(comment(a), /The previous risk has cleared/);
  b.fields[ci] = 'unknown';
  await edit(b, ci);
  assert.match(comment(a), /cannot confirm whether/);
  assert.equal(a.comments.length, 1);
});

site('Workflow · amber is a joint risk, one change using standby capacity gets no note', async () => {
  await store.commitMap({ ...map, groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:c'] }] }, { tz: 'UTC' });
  const a = item('a');
  await enable();
  await turnOn();
  await edit(a, ci);
  assert.equal(a.comments.length, 0);
  const b = item('b');
  await edit(b);
  assert.equal(property(b).verdict, 'no-redundancy');
  assert.match(comment(b), /leaves Shop with no redundancy/);
  assert.doesNotMatch(comment(b), /takes Shop down/);
});

for (const [why, set] of [
  ['label pin', (b) => b.labels.push('LAST-PATH-PINNED')],
  ['search pin', (b) => { b.fields.status = { name: 'Approved' }; }],
  ['done status', (b) => { b.fields.status = { name: 'Listo', statusCategory: { key: 'done' } }; }],
  ['resolution', (b) => { b.fields.resolution = { name: 'Fixed' }; }],
]) {
  site('Workflow · mirrors the verdict but suppresses comments for a ' + why, async () => {
    const { b } = await basic({ ...config, pinJql: 'status = Approved' });
    set(b);
    await edit(b, 'labels');
    assert.equal(property(b).verdict, 'outage');
    assert.equal(b.comments.length, 0);
  });
}

site('Workflow · pins added during comment preparation still suppress the write', async (t) => {
  const { b } = await basic();
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (path.endsWith('/serverInfo')) b.labels.push('last-path-pinned');
    return client.requestJira(path, opts);
  } }));
  await edit(b, ci);
  assert.equal(b.comments.length, 0);
});

site('Workflow · a completed occurrence gets no warning or clearance even if its status is open', async (t, advance) => {
  const { b } = await basic();
  advance(2 * day);
  await edit(b, ci);
  assert.equal(property(b).verdict, 'outage');
  assert.equal(b.comments.length, 0);
});

site('Workflow · app timeouts preserve the schedule, mark the board stale and retry from live data', async (t, advance) => {
  const { b } = await basic();
  const client = api.asApp();
  const slow = t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (path.endsWith('/search/jql')) advance(19500);
    return client.requestJira(path, opts);
  } }));
  shift(b, start + day);
  await edit(b, from);
  assert.equal(stored(b).start, start);
  assert.equal((await store.getSettings()).source.lastSync.continuing, true);
  assert.ok(memory.has('workflow:retry:' + b.id));
  assert.equal(property(b), undefined);
  assert.equal(b.comments.length, 0);
  slow.mock.restore();
  assert.match((await svc.board()).warning, /automatic change check is pending/);
  await handlers.hourlySync();
  assert.equal(stored(b).start, start + day);
  assert.equal(property(b).verdict, 'safe');
  assert.equal(memory.has('workflow:retry:' + b.id), false);
  assert.doesNotMatch((await svc.board()).warning, /automatic change check is pending/);
});

for (const [why, pending] of [
  ['incomplete search', { partial: true, continuing: true }],
  ['stale pins', { pinWarning: 'The keep-in-place search failed. Showing the last saved pins.' }],
]) {
  site('Workflow · a clearance waits for a complete sync after ' + why, async () => {
    const { b } = await basic();
    await edit(b, ci);
    const settings = await store.getSettings();
    Object.assign(settings.source.lastSync, pending);
    await store.setSettings(settings);
    shift(b, start + day);
    await edit(b, from, to);
    assert.match(comment(b), /cannot confirm whether/);
    assert.doesNotMatch(comment(b), /The previous risk has cleared/);
    const before = await store.getRevision();
    await handlers.hourlySync();
    assert.equal(await store.getRevision(), before);
    assert.match(comment(b), /The previous risk has cleared/);
    assert.equal(b.comments.length, 1);
  });
}

site('Workflow · an unmapped item is not a clearance, a later map revision can resolve it', async () => {
  const { b } = await basic();
  await edit(b, ci);
  b.fields[ci] = 'new-item';
  await edit(b, ci);
  assert.equal(property(b).verdict, 'unchecked');
  assert.match(comment(b), /cannot confirm whether/);
  const catalogue = { ...map, cis: [...map.cis, { id: 'new-item' }] };
  await store.commitMap(catalogue, await store.getSettings());
  await handlers.hourlySync();
  assert.equal(property(b).verdict, 'unchecked');
  assert.match(comment(b), /cannot confirm whether/);
  const other = { id: 'other', name: 'Mail', structure: { k: 1, of: ['ci:c', 'ci:new-item'] } };
  await store.commitMap({ ...catalogue, services: [...map.services, other] }, await store.getSettings());
  await handlers.hourlySync();
  assert.match(comment(b), /The previous risk has cleared/);
  assert.equal(b.comments.length, 1);
});

site('Workflow · a changed schedule with no product event still clears a previous warning on maintenance', async () => {
  const { a, b } = await basic();
  await edit(a, ci);
  shift(b, start + day);
  await handlers.hourlySync();
  assert.match(comment(a), /The previous risk has cleared/);
  assert.equal(b.comments.length, 0);
});

site('Workflow · a missing POST receipt is recovered by token, never by a second POST', async (t) => {
  const { b } = await basic();
  const client = api.asApp();
  const lost = t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    const response = await client.requestJira(path, opts);
    if (path.endsWith('/comment') && opts.method === 'POST') throw new Error('Connection lost');
    return response;
  } }));
  await edit(b, ci);
  assert.equal(b.comments.length, 1);
  assert.ok(memory.has('workflow:retry:' + b.id));
  lost.mock.restore();
  shift(b, start + day);
  await edit(b, to);
  assert.equal(b.comments.length, 1);
  assert.match(comment(b), /previous risk has cleared/);
  assert.deepEqual(writes().map((r) => r.method), ['POST', 'PUT']);
});

site('Workflow · the demo switch cannot change the real site or post to a retained team row', async () => {
  const real = item('a');
  await store.putChange({ id: real.id, key: real.key, cis: ['a'], start, end: start + minute });
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const setup = await getSettings();
  assert.equal(setup.workflowComments, true);
  const id = (await store.getSettings()).demoIds[0];
  const demo = jira.issues.get(id);
  demo.fields.status = { name: 'Open' };
  await edit(demo, 'labels');
  assert.equal(demo.comments.length, 1);
  await edit(real, 'labels');
  assert.equal(real.comments.length, 0);
  assert.equal((await save(false, true)).ok, true);
  assert.equal((await getSettings()).workflowComments, false);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal((await getSettings()).workflowComments, false);
});

site('Workflow · a tracked manual change also gets a fresh property and label pins', async () => {
  const a = item('a');
  const b = item('b');
  for (const [issue, id] of [[a, 'a'], [b, 'b']]) {
    await store.putChange({ id: issue.id, key: issue.key, cis: [id], start, end: start + minute });
  }
  await turnOn();
  b.labels.push('last-path-pinned');
  await edit(b, 'labels');
  assert.equal(property(b).verdict, 'outage');
  assert.equal(stored(b).pinned, true);
  assert.equal(writes().length, 0);
  b.labels.pop();
  await edit(b, 'labels');
  assert.equal(stored(b).pinned, false);
  assert.equal(writes().length, 1);
  assert.equal(searches().length, 0);
});

site('Workflow · a busy property writer leaves a manual event visible as pending until the hourly retry', async () => {
  const a = item('a');
  await store.putChange({ id: a.id, key: a.key, cis: ['a'], start, end: start + minute });
  await store.withClaim('property-mirror', () => edit(a, 'labels'));
  assert.equal(property(a), undefined);
  assert.match((await svc.board()).warning, /automatic change check is pending/);
  await handlers.hourlySync();
  assert.equal(property(a).verdict, 'safe');
  assert.doesNotMatch((await svc.board()).warning, /automatic change check is pending/);
});
