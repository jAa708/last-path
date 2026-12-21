import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { api, config, day, edits, enable, fields, from, item, jira, minute, payload, site,
  start, store, stored, subject, svc, time, to } from '../site.mjs';
import { literals } from '../../../src/backend/jql.js';
import { reloadEditors, syncLine } from '../../../src/frontend/forms.js';

const { boardSource } = await import('../../../src/backend/source.js');
const screen = (name) => readFileSync(new URL(`../../../src/frontend/${name}.jsx`, import.meta.url), 'utf8');
const setup = screen('setup');
const connect = screen('connect');
const panel = screen('panel');
const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });

test('V1, V2, V3 · steps isolate paragraph margins, upcoming times are in a table, rollback uses the same card', () => {
  assert.match(screen('setup/steps'), /<Stack space="space\.050">\s*<Inline[\s\S]*?\{title\}[\s\S]*?<Small>\{text\}<\/Small>/);
  assert.match(screen('parts'), /Small = [^\n]*<Box><Text size="small" color="color\.text\.subtle">/);
  const list = connect.slice(connect.indexOf('Coming up'), connect.indexOf('export function BufferSetting'));
  assert.doesNotMatch(list, /truncate/i);
  assert.match(list, /<DynamicTable[\s\S]*?content: w\.name[\s\S]*?<Lozenge appearance=\{w\.type === 'freeze' \? 'removed' : 'default'\}[\s\S]*?range\(w\.start, w\.end, draftZone/);
  assert.match(list, /showAll \? upcoming/);
  assert.match(connect, /<Box xcss=\{card\}>\s*<Stack space="space.150">\s*<Heading size="medium">Rollback time/);
});

test('N3, V5 · summary refresh leaves editors mounted, full reload replaces all three', () => {
  const prior = { seeded: false, tz: 'UTC', bufferMin: 30 };
  const next = { ...prior, bufferMin: 45, source: { mode: 'jira' } };
  assert.equal(reloadEditors(prior, next, true), false);
  assert.equal(reloadEditors(prior, next, false), true);
  const demo = { ...next, seeded: true };
  assert.equal(reloadEditors(prior, demo, true), true);
  assert.equal(reloadEditors(demo, demo, false), true);
  assert.equal(reloadEditors(demo, prior, true), true);
  assert.match(setup, /if \(!keepDrafts \|\| !setup \|\| setup.settings.seeded !== s.settings.seeded\) setLifecycleGeneration\(n\)/);
  assert.match(setup, /refreshSummary = \(\) => load\(true\)/);
  for (const card of ['ChangeSource', 'WindowsEditor', 'BufferSetting']) {
    assert.match(setup, new RegExp('<' + card + ' key=.*lifecycleGeneration.*on(?:Changed|Saved)=\\{refreshSummary\\}'));
  }
  const sync = connect.slice(connect.indexOf('const syncNow'), connect.indexOf('const dateOptions'));
  assert.match(sync, /setMsg.*syncLine/);
  assert.doesNotMatch(sync, /load\(\)|setForm/);
  assert.match(connect, /call\('setBuffer', \{ minutes: m, previous \}\)/);
  assert.match(connect, /setPrevious\(m\)/);
});

site('N8, N9 · a protected team row and an actual backup have their own messages', async () => {
  const i = item();
  await svc.saveChange(subject(i), payload);
  await seed();
  const view = await svc.issueView(subject(i));
  assert.deepEqual([view.canEdit, view.teamPaused], [false, true]);
  assert.match(panel, /view.teamPaused[\s\S]*?resumes when the demo is removed/);
  await assert.rejects(svc.saveChange(subject(i), payload), /Remove the demo/);
  assert.equal((await svc.setup()).settings.canRestoreTeam, true);
  assert.match(setup, /s.canRestoreTeam[\s\S]*?Restore the team map[\s\S]*?no saved team setup[\s\S]*?all changes off/);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal((await svc.issueView(subject(i))).teamPaused, false);
});

site('N7 · an empty Jira board and Rovo direct only admins to Setup', async () => {
  await enable();
  assert.match(await svc.collisionsText(), /Check the search and planned dates in Last Path setup/);
  assert.match(screen('board'), /isAdmin \? 'Check the search.*: 'Ask a Jira administrator to check the change search/);
});

site('N2, V6 · sync reason persists for admins and is never in a viewer response', async () => {
  item();
  await enable();
  const reason = "Field 'Planned start' does not exist or you do not have permission to view it.";
  jira.searchError = reason;
  assert.equal((await svc.syncNow()).error, reason);
  for (const r of [(await svc.setup()).settings.source, (await svc.sourceOptions()).current, (await svc.board()).source]) {
    assert.deepEqual(r.lastSync.errors, [reason]);
    assert.ok(syncLine(r.lastSync).includes(reason));
  }
  assert.deepEqual((await svc.boardMaintenance()).sourceSync.errors, [reason]);
  jira.users.admin.admin = false;
  for (const r of [(await svc.board()).source.lastSync, (await svc.boardMaintenance()).sourceSync]) {
    assert.deepEqual(r.errors, ['Jira sync could not finish. Contact a Jira administrator.']);
    assert.ok(!JSON.stringify(r).includes(reason));
  }
  await assert.rejects(svc.sourcePreview(config), /administrator/);
});

site('N2, R4, N6 · unverified keys and numeric ids stay hidden in searches and rejection messages', async () => {
  const a = item();
  a.fields[from] = null;
  const b = item('hidden text');
  b.security = true;
  b.securityUsers = [];
  const jql = `key in ("${a.key}", '${b.key}') OR parent = ${b.id} OR component = net-1`;
  const source = { ...config, jql };
  const shown = await boardSource(source, { map: {} }, true);
  assert.equal(shown.jql, `key in ("${a.key}", '[restricted]') OR parent = [restricted] OR component = net-1`);
  await enable();
  jira.searchError = `Invalid work item '${b.key}' (${b.id}).`;
  const safe = "Invalid work item '[restricted]' ([restricted]).";
  const sourceVersion = (await svc.sourceOptions()).sourceVersion;
  for (const response of [await svc.sourcePreview(config), await svc.sourceSave({ ...config, sourceVersion }), await svc.syncNow()]) {
    assert.equal(response.error, safe);
    assert.ok(!JSON.stringify(response).includes(b.key));
  }
  jira.bulkFails = true;
  assert.ok(!(await boardSource(source, { map: {} }, true)).jql.includes(a.key));
});

site('R5 · conversions count visible work only, without inventing search matches', async () => {
  const a = item();
  const hidden = item();
  hidden.security = true;
  hidden.securityUsers = [];
  await enable();
  const { sync } = await svc.sourceSave({ mode: 'manual', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.deepEqual([sync.updated, sync.matched], [1, 0]);
  assert.equal(stored(a).origin, 'manual');
  assert.equal(stored(hidden).origin, 'manual');
  assert.ok(!JSON.stringify(sync).includes(hidden.key));
});

test('R12 · accept complete quoted, unquoted and list operands, ignoring label-like prose', () => {
  const query = `summary ~ "labels = ci:z" AND "Labels" in ('ci:a-long', "CI:b", ci:c) AND labels != 'ci:d'`;
  assert.deepEqual(literals(query).filter((v) => v.field === 'labels').map((v) => v.value), ['ci:a-long', 'CI:b', 'ci:c', 'ci:d']);
});

for (const problem of ['declined', 'past']) {
  site('N4 · manual change entering the search gets an actionable ' + problem + ' reason', async () => {
    const i = item();
    i.labels = [];
    await enable();
    await svc.saveChange(subject(i), payload);
    i.labels.push('last-path');
    if (problem === 'declined') i.fields.status = { name: 'Cancelled' };
    else {
      i.fields[from] = time(start - 20 * day);
      i.fields[to] = time(start - 20 * day + 60 * minute);
    }
    const view = await svc.issueView(subject(i));
    assert.equal(view.sourceHint, problem);
    assert.match(view.sourceWarning, problem === 'past' ? /14 days/ : /cancelled/);
    const r = await svc.saveChange(subject(i), { ...payload, jiraVersion: view.jiraVersion });
    assert.equal(r.jiraError, view.sourceWarning);
    assert.equal(edits().length, 0);
    assert.equal(stored(i).origin, 'manual');
  });
}

site('R1 · the complete local target and recovery mapping exist before the first native reset PUT', async (t) => {
  jira.createFields = fields.map((field) => ({ ...field, fieldId: field.id }));
  await seed();
  const issue = jira.issues.get((await store.getSettings()).demoIds[0]);
  const original = Date.parse(issue.fields[from]);
  issue.fields[from] = time(original + 10 * minute);
  await svc.syncNow();
  const client = api.asApp();
  let observed;
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (!observed && opts.method === 'PUT' && /\/issue\/\d+$/.test(path)) {
      observed = await store.readState();
    }
    return client.requestJira(path, opts);
  } }));
  await svc.resetDemo();
  assert.equal(observed.settings.resetting, undefined);
  assert.equal(observed.settings.retryDemoSource.mode, 'jira');
  assert.equal(observed.changes.find((r) => r.id === issue.id).start, original);
  assert.equal(observed.changes.filter((r) => r.origin === 'manual').length, 25);
  assert.equal((await store.getSettings()).demoSource, true);
});
