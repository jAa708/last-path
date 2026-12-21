import assert from 'node:assert/strict';
import {
  site, svc, store, features, jira, item, enable, config, fields, start, minute, day, map, payload, subject, stored,
  time, context,
} from '../../site.mjs';

const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const screen = (list) => { jira.createFields = list.map((f) => ({ ...f, fieldId: f.id })); };

import { acceptSave, syncLine, newRule, moveNotice, syncTone } from '../../../../src/frontend/forms.js';

site('F1a setup still opens after the demo week passes when one Jira demo work item was deleted', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  jira.issues.delete(row.id); // a tester deletes one demo change in Jira
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  await assert.doesNotReject(svc.setup(), 'setup is where Reset demo and Remove demo live');
});

site('F1b setup still opens after the demo week passes when one demo item lacks a field on its edit screen', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  jira.issues.get(row.id).blocked = [config.startField.id]; // e.g. the item moved to a status/screen without Planned start
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  await assert.doesNotReject(svc.setup());
});

site('F1c an administrator can still open the board after the demo week passes with a deleted demo item', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  jira.issues.delete(row.id);
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  await assert.doesNotReject(svc.board({ persist: true, deferRolloverSync: true }));
});

site('F1d an administrator can still open the board after the demo week passes when a demo item lacks an edit-screen field', async (_, advance) => {
  screen(fields);
  await seed();
  const [row] = await store.listChanges();
  jira.issues.get(row.id).blocked = [config.startField.id];
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  await assert.doesNotReject(svc.board({ persist: true, deferRolloverSync: true }));
});

site('F1e a second Jira administrator who cannot edit the demo project can still open board and setup after the week passes', async (_, advance) => {
  screen(fields);
  await seed();
  jira.users.admin2 = { admin: true, perms: { OPS: ['BROWSE_PROJECTS'] } }; // Jira admin, not in the project's edit role
  advance(5 * day);
  jira.user = 'admin2';
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  const outcomes = [];
  for (const read of [() => svc.board({ persist: true, deferRolloverSync: true }), () => svc.setup()]) {
    outcomes.push(await read().then(() => ({ status: 'fulfilled' }), (reason) => ({ status: 'rejected', reason })));
  }
  assert.deepEqual(outcomes.map((o) => o.status), ['fulfilled', 'fulfilled'], outcomes.map((o) => o.reason?.message).join(' | '));
});

site('F2 setting a rollback time in the sidebar never reverts a date someone moved in Jira', async (_, advance) => {
  const i = item('a');
  await enable();
  const moved = start + 180 * minute; // a colleague moves Planned start/end in the work item itself
  i.fields[config.startField.id] = time(moved);
  i.fields[config.endField.id] = time(moved + 60 * minute);
  advance(5 * minute);
  const view = await svc.issueView(subject(i));
  const d = view.defaults;
  const r = await svc.saveChange(subject(i), { date: d.date, time: d.time, durationMin: d.durationMin, cis: view.change.cis, bufferMin: 90, ...(d.offset ? { offset: d.offset } : {}) });
  assert.equal(r.committed, true);
  assert.equal(r.jiraUpdated, undefined);
  assert.equal(stored(i).bufferMin, 90);
  assert.equal(Date.parse(i.fields[config.startField.id]), moved,
    `Jira's Planned start was overwritten with Last Path's older copy: ${i.fields[config.startField.id]}`);
});

site('F3 a refused write keeps the previous view and displays the field name', async () => {
  const i = item();
  i.blocked = [config.startField.id];
  await enable();
  const r = await svc.saveChange(subject(i), payload);
  assert.equal(r.committed, false);
  let view = await svc.issueView(subject(i));
  let error;
  acceptSave(r, (v) => { view = v; }, (e) => { error = e; });
  assert.ok(Array.isArray(view.cis));
  assert.match(error, /Planned start/);
});

site('F4 after a re-slot on a site that never connected Jira, no move is reported as "Jira dates not changed"', async () => {
  for (const id of ['a', 'b']) await svc.saveChange(subject(item()), { ...payload, cis: [id] });
  const plan = await svc.propose(context);
  assert.ok(plan.moves.length > 0);
  const r = await svc.apply(context, plan.id);
  assert.equal(r.jiraFailed, 0);
  assert.doesNotMatch(moveNotice(r), /Jira/);
  const jiraBad = r.applied.filter((a) => a.jiraUpdated === false);
  assert.equal(jiraBad.length, 0, `the board says: "Jira's dates were not changed on ${jiraBad.map((a) => a.key).join(', ')}; update ${jiraBad.length === 1 ? 'it' : 'them'} by hand."`);
});

site('F5 a sync that Jira refuses is not shown as "Synced just now"', async (_, advance) => {
  item('a');
  await enable();
  advance(3 * minute);
  jira.searchError = "Field 'Planned start' does not exist or you do not have permission to view it.";
  const r = await svc.syncNow();
  assert.equal(r.ok, false);
  const setupText = syncLine(r.sync);
  advance(3 * minute);
  const b = await svc.board({ persist: true });
  const boardText = syncLine(b.source.lastSync);
  for (const line of [setupText, boardText]) {
    assert.match(line, /fail/i);
    assert.doesNotMatch(line, /synced just now/i);
  }
  assert.equal(syncTone(r.sync), 'error');
});

site('F6a with the demo loaded and its own map imported, team windows are editable after removal', async () => {
  await seed(); // the setup page says: load the demo, then connect your own in three steps
  await features.importApply(JSON.stringify(map), [], true, 'UTC');
  const view = await svc.setup();
  assert.equal(view.settings.mapSource, 'import');
  assert.equal(view.settings.seeded, true);
  const rules = [newRule([])];
  const blocked = await svc.windowsSave({ ...(await svc.windowsGet()), rules });
  assert.match(blocked.errors[0], /Remove/i);
  await svc.removeDemo({ deleteIssues: false });
  const r = await svc.windowsSave({ ...(await svc.windowsGet()), rules });
  assert.equal(r.ok, true);
});

site('F6b removing the demo (the only way past F6a) keeps the map the admin imported', async () => {
  await seed();
  await features.importApply(JSON.stringify(map), [], true, 'UTC');
  await svc.removeDemo({ deleteIssues: false });
  const topology = await store.getTopology();
  assert.ok((topology?.cis || []).length > 0, 'the imported service map was cleared together with the demo');
});

const labelSource = { ...config, ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: '' };

site('F7a labels as the CI field with an empty prefix: the label the JQL selects on is not read as a configuration item', async () => {
  const i = item('a');
  i.labels = ['last-path', 'a'];
  assert.equal((await svc.sourceSave(labelSource)).ok, false);
  i.labels.push('ci:a');
  await enable({ ...labelSource, ciPrefix: 'ci:' });
  assert.deepEqual(stored(i).cis, ['a'], `every label became a CI: ${JSON.stringify(stored(i).cis)} (the change shows "Not checked")`);
});

site('F7b ...and a sidebar save keeps the label that makes the change part of the Jira search', async (_, advance) => {
  const i = item('a');
  i.labels = ['last-path', 'a', 'network'];
  assert.equal((await svc.sourceSave(labelSource)).ok, false);
  i.labels.push('ci:a');
  await enable({ ...labelSource, ciPrefix: 'ci:' });
  const r = await svc.saveChange(subject(i), { ...payload, cis: ['a'] });
  assert.equal(r.jiraUpdated, true);
  advance(3 * minute);
  await svc.syncNow();
  assert.ok(i.labels.includes('last-path') && stored(i), `labels after save: ${JSON.stringify(i.labels)}; still tracked: ${!!stored(i)}`);
});

site('F8a the sidebar of a change already in the Jira search does not ask to add it by hand', async (_, advance) => {
  item('a');
  await enable();
  const fresh = item('b', start + 60 * minute); // created after the last sync, with planned times
  advance(3 * minute);
  const view = await svc.issueView(subject(fresh));
  assert.ok(view.tracked && view.origin === 'jira', `tracked=${view.tracked}, sourceHint=${view.sourceHint}: panel.jsx:262 says "This work item is not in the change schedule. Add its planned window..."`);
});

site('F8b Re-check in the sidebar shows the window currently in Jira', async (_, advance) => {
  const i = item('a');
  await enable();
  i.fields[config.startField.id] = time(start + 180 * minute);
  i.fields[config.endField.id] = time(start + 240 * minute);
  advance(10 * minute);
  const view = await svc.issueView(subject(i)); // what Re-check calls
  assert.equal(view.defaults.time, '05:00', `the sidebar still checks ${view.change.when} (Jira says 05:00-06:00)`);
});

site('F9 an empty board in Jira mode has the reason nothing is tracked', async () => {
  const i = item('a');
  i.fields[config.startField.id] = null;
  i.fields[config.endField.id] = null;
  await enable();
  const b = await svc.board({ persist: true });
  assert.equal(b.empty, true);
  assert.equal(b.source.mode, 'jira');
  assert.equal(b.source.lastSync.skipped.noDates, 1);
  assert.match(syncLine(b.source.lastSync), /1 work item without planned dates/);
});

site('F10 a weekly window added after reopening setup can be saved', async () => {
  let r = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [{ id: 'r-1', name: 'Thursday patching', weekday: 4, start: '22:00', end: '02:00' }], freezes: [] });
  assert.equal(r.ok, true);
  const { rules, revision } = await svc.windowsGet();
  r = await svc.windowsSave({ revision, rules: [...rules, newRule(rules)], freezes: [] });
  assert.equal(r.ok, true, `refused with: ${(r.errors || []).join(' ')}`);
});

site('F11 a JQL over the 1,000 cap is not described as a sync that "continues on the next refresh"', async () => {
  for (let n = 0; n < 1005; n++) item('a', start + (n % 50) * 2 * day / 50, 30);
  const sync = await enable();
  assert.equal(sync.skipped.overCap, 5);
  const text = syncLine(sync);
  assert.doesNotMatch(text, /continues on the next refresh/, text);
});

site('F13 "Reset demo" does not silently disconnect the Jira search the admin set up', async () => {
  const i = item('a');
  await enable();
  await seed();
  assert.equal((await svc.sourceSave(config)).ok, false);
  await svc.resetDemo();
  await svc.removeDemo({ deleteIssues: false });
  assert.equal(stored(i).origin, 'jira');
  const s = await store.getSettings();
  assert.equal(s.source.mode, 'jira', `after Reset demo the change source is "${s.source.mode}" and the JQL is ${JSON.stringify(s.source.jql ?? null)}`);
});

site('F14 the setup preview explains a skipped work item in words, not an internal code', async () => {
  const i = item('a');
  i.fields[config.startField.id] = null;
  const p = await svc.sourcePreview(config);
  assert.equal(p.ok, true);
  assert.doesNotMatch(p.sample[0].problem, /^(noDates|badDates|declined)$/, `connect.jsx:120 prints "${p.sample[0].problem}" in the table`);
});

site('F12 two admins editing windows at once: the second save does not silently drop the first one', async () => {
  const a = await svc.windowsGet();
  const b = await svc.windowsGet();
  await svc.windowsSave({ revision: a.revision, rules: [...a.rules, { id: 'r-a', name: 'Tuesday DB window', weekday: 2, start: '01:00', end: '03:00' }], freezes: a.freezes });
  const r = await svc.windowsSave({ revision: b.revision, rules: [...b.rules, { id: 'r-b', name: 'Friday network window', weekday: 5, start: '23:00', end: '01:00' }], freezes: b.freezes });
  const names = (await svc.windowsGet()).rules.map((x) => x.name);
  assert.ok(r.ok === false && names.includes('Tuesday DB window'), `after both saves: ${names.join(', ')}`);
});
