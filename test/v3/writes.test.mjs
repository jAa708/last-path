import assert from 'node:assert/strict';
import { item, enable, site, now, time, from, to, ci, start, payload, config, jira, memory, store, svc, handlers,
  subject, stored, edits, context, minute, day, fields, destinations } from './site.mjs';

site('a Jira sidebar edit uses the viewer identity and refreshes dates, CI and the override', async () => {
  const i = item();
  await enable();
  const { tz, changeVersion } = await svc.issueView(subject(i));
  const view = await handlers.uiHandler.saveChange({
    context: { ...context, extension: { issue: { id: i.id, key: i.key } } }, payload: { ...payload, bufferMin: 0, tz, changeVersion },
  });
  assert.equal(view.data.jiraUpdated, true);
  assert.equal(view.data.committed, true);
  assert.deepEqual(edits().map((e) => e.who), ['admin']);
  assert.equal(Date.parse(i.fields[from]), start + 120 * minute);
  assert.equal(Date.parse(i.fields[to]), start + 165 * minute);
  assert.equal(i.fields[ci], 'West server');
  assert.deepEqual(stored(i).cis, ['b']);
  await svc.syncNow();
  assert.equal(stored(i).bufferMin, 0);
  assert.equal((await svc.saveChange(subject(i), { ...payload, bufferMin: null })).bufferMin, 30);
  assert.ok(!('bufferMin' in stored(i)));
});

site('labels preserve unrelated tags and replace only case-insensitive CI prefixes', async () => {
  const i = item();
  i.labels.push('support', 'CI:a');
  await enable({ ...config, ciField: fields[3], ciPrefix: 'ci:' });
  const v = await svc.saveChange(subject(i), payload);
  assert.equal(v.jiraUpdated, true, v.jiraError);
  assert.deepEqual(i.labels, ['last-path', 'support', 'ci:b']);
  assert.deepEqual(stored(i).cis, ['b']);
});

for (const [n, type, prop] of [[4, 'array', 'name'], [5, 'array', 'value'], [6, 'option', 'value']]) {
  const field = fields[n];
  site('writes ' + field.name + ' with Jira identifiers selected by CI name', async () => {
    const i = item();
    const a = { id: '7', [prop]: 'East server' };
    const b = { id: '8', [prop]: 'WEST SERVER' };
    i.fields[field.id] = type === 'array' ? [a] : a;
    i.editFields = { [field.id]: { allowedValues: [a, b], schema: { type } } };
    await enable({ ...config, ciField: field });
    const r = await svc.saveChange(subject(i), payload);
    assert.equal(r.jiraUpdated, true, r.jiraError);
    assert.deepEqual(i.fields[field.id], type === 'array' ? [b] : b);
    assert.deepEqual(stored(i).cis, ['b']);
  });
}

site('a single option does not silently discard a second requested CI', async () => {
  const i = item();
  i.editFields = { [fields[6].id]: { schema: { type: 'option' } } };
  await enable({ ...config, ciField: fields[6] });
  const r = await svc.saveChange(subject(i), { ...payload, cis: ['a', 'b'] });
  assert.match(r.jiraError, /only one/);
  assert.equal(r.jiraUpdated, false);
  assert.equal(edits().length, 0);
});

site('manual edits remain local even in Jira mode', async () => {
  const i = item();
  i.labels = [];
  await enable();
  const r = await svc.saveChange(subject(i), payload);
  assert.deepEqual([r.committed, r.origin, r.jiraUpdated], [true, 'manual', undefined]);
  assert.equal(edits().length, 0);
});

site('a missing edit screen field is named, and a failed sidebar write does not move the local item', async () => {
  const i = item();
  i.blocked = [from];
  await enable();
  const r = await svc.saveChange(subject(i), payload);
  assert.deepEqual([r.jiraUpdated, r.committed, stored(i).start], [false, false, start]);
  assert.match(r.jiraError, /Planned start is not on the edit screen/);
});

site('even HTTP 204 cannot claim a field Jira silently ignored', async () => {
  const i = item();
  i.ignoreField = ci;
  await enable();
  const r = await svc.saveChange(subject(i), payload);
  assert.equal(r.jiraUpdated, false);
  assert.match(r.jiraError, /confirm/);
});

async function plannedPair() {
  const pair = [item(), item('b')];
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  const i = pair.find((v) => v.key === plan.moves[0].key);
  return { i, plan, target: plan.moves[0].to };
}

site('apply only writes Jira dates, keeps the override inherited, and consumes the plan', async () => {
  const { i, plan, target } = await plannedPair();
  i.blocked = [ci];
  const r = await svc.apply(context, plan.id);
  assert.deepEqual([r.jiraUpdated, r.jiraFailed, r.applied[0].jiraUpdated], [1, 0, true]);
  assert.equal(Date.parse(i.fields[from]), target.start);
  assert.equal(Date.parse(i.fields[to]), target.end);
  assert.equal(edits()[0].who, 'admin');
  assert.equal(stored(i).bufferMin, undefined);
  await assert.rejects(svc.apply(context, plan.id), /expired/);
  assert.equal(edits().length, 1);
});

site('failed Jira move stays in its original slot and receives no move comment', async () => {
  const { i, plan } = await plannedPair();
  i.blocked = [to];
  const r = await svc.apply(context, plan.id);
  assert.deepEqual([r.jiraFailed, r.jiraUpdated, r.failed[0].jiraUpdated], [1, 0, false]);
  assert.match(r.failed[0].jiraError, /Planned end.*edit screen/);
  assert.deepEqual([r.applied, stored(i).start, i.fields[from], i.comments], [[], start, time(start), []]);
  assert.equal(r.after.collisions, 1);
});

site('an intervening Jira edit is reported to Rovo and is never overwritten', async () => {
  const { i, plan } = await plannedPair();
  i.fields[from] = time(start + minute);
  await assert.rejects(svc.applyText(context, plan.id, 'all', destinations(plan.moves)), /schedule changed in Jira/);
  assert.equal(edits().length, 0);
});

site('an intervening Jira CI substitution is not mistaken for the reviewed move', async () => {
  const { i, plan } = await plannedPair();
  i.fields[ci] = 'c';
  await assert.rejects(svc.apply(context, plan.id), /schedule changed in Jira/);
  assert.deepEqual(stored(i).cis, ['c']);
  assert.equal(edits().length, 0);
});

site('a mixed receipt keeps the Jira confirmation attached to the correct move', async () => {
  item();
  item('b');
  item('a', start + 180 * minute);
  item('b', start + 180 * minute);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 2);
  const [first, last] = plan.moves.map((m) => [...jira.issues.values()].find((i) => i.key === m.key));
  first.blocked = [from];
  const result = await svc.apply(context, plan.id);
  assert.deepEqual([result.jiraFailed, result.jiraUpdated], [1, 1]);
  assert.deepEqual(result.applied.map((a) => [a.key, a.jiraUpdated]), [[last.key, true]]);
  assert.deepEqual(result.failed.map((a) => [a.key, a.jiraUpdated]), [[first.key, false]]);
  assert.equal(first.comments.length, 0);
  assert.equal(last.comments[0].properties[0].value.internal, true);
  assert.ok(result.applied.every((a) => a.commented));
  assert.doesNotMatch(JSON.stringify(last.comments), /not changed/);
});

site('neither loss of edit access nor an unrelated account can cause a Jira update', async () => {
  const { plan, i } = await plannedPair();
  await assert.rejects(svc.apply({ accountId: 'other' }, plan.id), /person/);
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  await assert.rejects(svc.saveChange(subject(i), payload), /permission/);
  await assert.rejects(svc.apply(context, plan.id), /permission/);
  assert.equal(edits().length, 0);
});

site('expired plan does not edit Jira', async (_, advance) => {
  const { plan } = await plannedPair();
  advance(60 * minute + 1);
  await assert.rejects(svc.apply(context, plan.id), /expired/);
  assert.equal(edits().length, 0);
});

site('a failed Last Path transaction leaves the plan intact and sends no Jira edit', async () => {
  const { plan } = await plannedPair();
  globalThis.__kvsTransactFails = true;
  try { await assert.rejects(svc.apply(context, plan.id), /TRANSACTION/); }
  finally { globalThis.__kvsTransactFails = false; }
  assert.ok(await store.getPlan(plan.id));
  assert.equal(edits().length, 0);
});

site('a purely manual move counts as neither Jira success nor failure', async () => {
  for (const id of ['a', 'b']) await svc.saveChange(subject(item()), { ...payload, cis: [id] });
  const plan = await svc.propose(context);
  const result = await svc.apply(context, plan.id);
  assert.deepEqual([result.applied[0].jiraUpdated, result.jiraUpdated, result.jiraFailed], [undefined, 0, 0]);
  assert.equal(edits().length, 0);
});

const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const screen = (fields) => { jira.createFields = fields.map((f) => ({ ...f, fieldId: f.id })); };

site('seed writes the full Jira demo when create metadata contains the mapped fields', async () => {
  screen(fields);
  await seed();
  const { settings, changes, windows } = await store.readState();
  assert.equal(settings.demoSource, true);
  assert.equal(settings.source.lastSync, null);
  assert.equal(settings.source.jql, 'labels = last-path-demo ORDER BY created ASC');
  assert.equal(settings.source.mode, 'jira');
  assert.equal(changes.length, 25);
  assert.equal(windows.length, 5);
  for (const row of changes) {
    const i = jira.issues.get(row.id);
    assert.equal(row.origin, 'jira');
    assert.equal(Date.parse(i.fields[from]), row.start);
    assert.equal(Date.parse(i.fields[to]), row.end);
    assert.equal(i.fields[ci], row.cis.join(', '));
  }
  assert.equal((await svc.syncNow()).sync.tracked, 25);
  assert.equal((await svc.board()).totals.collisions, 3);
});

site('labels are a usable demo CI field and keep the demo search marker', async () => {
  screen([fields[0], fields[1], fields[3]]);
  await seed();
  const [row] = await store.listChanges();
  assert.deepEqual(jira.issues.get(row.id).labels, ['last-path-demo', 'ci:' + row.cis[0]]);
  assert.equal((await svc.syncNow()).sync.updated, 0);
});

site('missing create dates leave the original manual demo and its windows', async () => {
  screen(fields.slice(1));
  await seed();
  const { settings, changes, windows } = await store.readState();
  assert.equal(settings.source.mode, 'manual');
  assert.equal(settings.demoSource, false);
  assert.ok(changes.every((r) => r.origin === 'manual'));
  assert.equal(windows.filter((w) => w.type === 'freeze').length, 1);
  assert.equal((await svc.windowsGet()).freezes.length, 1);
  assert.equal((await svc.windowsSave({ rules: [], freezes: [] })).ok, false);
});

site('reset confirms every demo date and CI as the app and keeps unrelated labels', async () => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  const i = jira.issues.get(row.id);
  i.fields[from] = time(now + day);
  i.fields[ci] = 'broken';
  i.labels = ['other'];
  await svc.resetDemo();
  assert.equal(edits().length, 25);
  assert.ok(edits().every((r) => r.who === 'app'));
  assert.equal(i.fields[ci], row.cis.join(', '));
  assert.equal(Date.parse(i.fields[from]), row.start);
  assert.ok(i.labels.includes('other'));
  assert.ok(i.labels.includes('last-path-demo'));
  assert.equal(memory.get('settings').demoSource, true);
});

site('reset adopts newly available Jira create fields after a manual seed', async () => {
  await seed();
  screen(fields);
  await svc.resetDemo();
  assert.equal((await store.getSettings()).source.mode, 'jira');
  assert.ok((await store.listChanges()).every((r) => r.origin === 'jira'));
});

site('an interrupted demo field reset is resumable without another create', async () => {
  screen(fields);
  await seed();
  const i = [...jira.issues.values()][0];
  i.blocked = [from];
  await svc.resetDemo();
  const local = await store.getSettings();
  assert.equal(local.resetting, undefined);
  assert.equal(local.source.mode, 'manual');
  assert.match(local.demoWarning, /Last Path times/);
  i.blocked = [];
  await svc.resetDemo();
  assert.equal((await store.getSettings()).resetting, undefined);
  assert.equal((await store.getSettings()).demoSource, true);
  assert.equal(jira.issues.size, 25);
});

site('Jira demo rolls to a new week, updates actual Jira dates, and survives the next sync', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  advance(5 * day);
  await svc.board({ persist: true });
  assert.equal(edits().length, 0);
  await svc.demoMaintenance();
  assert.ok(edits().length === 25 && edits().every((e) => e.who === 'app'));
  await svc.syncNow();
  assert.equal(stored(row).start, row.start + 7 * day);
  assert.equal(Date.parse(jira.issues.get(row.id).fields[from]), row.start + 7 * day);
});

site('a regular board viewer cannot shift real demo dates with app authority', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  advance(5 * day);
  jira.users.admin.admin = false;
  assert.equal((await svc.board({ persist: true })).demoWaiting, true);
  await assert.rejects(svc.demoMaintenance(), /administrators/);
  assert.equal(edits().length, 0);
  assert.equal(stored(row).start, row.start);
});

site('removing a Jira demo restores manual mode without deleting retained Jira items', async () => {
  screen(fields);
  await seed();
  await svc.removeDemo({ deleteIssues: false });
  const settings = await store.getSettings();
  assert.equal(settings.source.mode, 'manual');
  assert.equal(settings.demoSource, false);
  assert.equal((await store.listChanges()).length, 0);
  assert.equal(jira.issues.size, 25);
});
