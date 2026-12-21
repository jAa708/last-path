import assert from 'node:assert/strict';
import {
  site, svc, store, jira, item, enable, config, fields, start, minute, day, payload, subject, stored, time, context,
  from, to, edits, handlers,
} from '../site.mjs';
import { acceptSave, syncLine } from '../../../src/frontend/forms.js';

// P1 · A Jira search error (stored JQL now refused) must not stop the sidebar from opening.
site('P1a sidebar of a tracked Jira change still opens when the stored search fails', async (_, advance) => {
  const i = item('a');
  await enable();
  advance(3 * minute);
  jira.searchError = 'The value OPS does not exist for the field project.';
  const r = await handlers.uiHandler.issueView({ context: { ...context, extension: { issue: { id: i.id, key: i.key } } } });
  assert.equal(r.ok, true, `sidebar error: ${r.error}`);
  assert.equal(r.data.tracked, true);
  assert.equal(r.data.origin, 'jira');
  assert.match(r.data.sourceWarning, /out of date/);
  await assert.rejects(svc.saveChange(subject(i), payload), /could not check/);
  assert.deepEqual(edits(), []);
});

site('P1b sidebar of an untracked work item still opens when the stored search fails', async (_, advance) => {
  item('a');
  await enable();
  const other = jira.createIssue('OPS', 'Not a change', []);
  other.fields = { [config.ciField.id]: 'a', status: { name: 'Open' } };
  advance(3 * minute);
  jira.searchError = 'The value OPS does not exist for the field project.';
  const r = await handlers.uiHandler.issueView({ context: { ...context, extension: { issue: { id: other.id, key: other.key } } } });
  assert.equal(r.ok, true, `sidebar error: ${r.error}`);
  assert.equal(r.data.tracked, false);
  assert.match(r.data.sourceWarning, /out of date/);
});

site('P1c a manual site sidebar is unaffected (control)', async () => {
  const i = item('a');
  await svc.saveChange(subject(i), payload);
  const r = await handlers.uiHandler.issueView({ context: { ...context, extension: { issue: { id: i.id, key: i.key } } } });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.sourceWarning, undefined);
});

// P2 · After a refused save (changed in Jira) the editor stays open with its old values. A second Save without
// Re-check must not overwrite Jira, and Re-check must let the user save.
site('P2 refused write, second save from the same open editor, then Re-check', async () => {
  const i = item('a');
  await enable();
  const view = await svc.issueView(subject(i));
  i.fields[from] = time(start + 180 * minute);
  i.fields[to] = time(start + 240 * minute);
  const body = { ...view.defaults, cis: view.change.cis, bufferMin: 60, jiraVersion: view.jiraVersion, time: '03:00' };
  const first = await svc.saveChange(subject(i), body);
  assert.equal(first.committed, false);
  let msg; let editorOpen = true;
  acceptSave(first, () => { editorOpen = false; }, (e) => { msg = e; });
  assert.ok(editorOpen);
  const second = await svc.saveChange(subject(i), body);
  assert.equal(second.committed, false, 'second save from a stale editor must be refused too');
  assert.equal(edits().length, 0);
  assert.equal(Date.parse(i.fields[from]), start + 180 * minute);
  const fresh = await svc.issueView(subject(i));
  assert.equal(fresh.defaults.time, '05:00');
  const third = await svc.saveChange(subject(i), { ...fresh.defaults, cis: fresh.change.cis, bufferMin: 60, jiraVersion: fresh.jiraVersion });
  assert.equal(third.committed, true, JSON.stringify(third));
  assert.match(msg, /changed in Jira/);
});

// P3 · A change added by hand (not in the search) whose work item later enters the search with invalid dates.
site('P3 a manual row whose work item now matches the search with bad dates can still be saved or is told why', async () => {
  item('a');
  await enable();
  const x = jira.createIssue('OPS', 'Hand change', []);
  x.fields = { [config.ciField.id]: 'b', status: { name: 'Open' }, issuetype: { name: 'Change' } };
  const added = await svc.saveChange(subject(x), { ...payload, cis: ['b'] });
  assert.equal(added.committed, true, JSON.stringify(added));
  assert.equal(stored(x).origin, 'manual');
  x.labels.push('last-path');
  x.fields[from] = time(start + 120 * minute);
  x.fields[to] = time(start + 60 * minute); // end before start
  const view = await svc.issueView(subject(x));
  const r = await svc.saveChange(subject(x), { ...view.defaults, cis: view.change.cis, bufferMin: 60, jiraVersion: view.jiraVersion });
  assert.equal(view.sourceHint, 'badDates');
  assert.equal(r.committed, false);
  assert.match(r.jiraError, /end must follow the start/i);
  assert.equal(edits().length, 0);
});

// P4 · Labels with and without the prefix, mixed case, a bare prefix and a word that only starts like it.
site('P4 labels with and without prefix: only resolved, deselected prefixed labels leave', async () => {
  const i = item();
  i.labels = ['last-path', 'ci:a', 'CI:b', 'ci:', 'cicd', 'urgent'];
  await enable({ ...config, ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: 'ci:' });
  assert.deepEqual([...stored(i).cis].sort(), ['a', 'b']);
  const view = await svc.issueView(subject(i));
  const r = await svc.saveChange(subject(i), { ...view.defaults, cis: ['a', 'c'], bufferMin: null, jiraVersion: view.jiraVersion });
  assert.equal(r.committed, true, JSON.stringify(r));
  assert.deepEqual([...i.labels].sort(), ['ci:', 'ci:a', 'ci:c', 'cicd', 'last-path', 'urgent'].sort());
});

site('P4b a CI label that the search uses literally cannot be deselected; the refusal reaches the editor', async () => {
  const i = item();
  i.labels = ['ci:a', 'ci:b'];
  await enable({ ...config, jql: 'labels = ci:a', ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: 'ci:' });
  const view = await svc.issueView(subject(i));
  const r = await svc.saveChange(subject(i), { ...view.defaults, cis: ['b'], bufferMin: null, jiraVersion: view.jiraVersion });
  assert.equal(r.committed, false);
  assert.match(r.jiraError, /part of the Jira search/);
  assert.ok(i.labels.includes('ci:a'));
});

// P5 · Demo week roll-over with a refused write, seen by a non-admin first, then by an admin.
site('P5 demo roll-over with one refused write: non-admin sees waiting, admin maintenance falls back, nothing stuck', async (_, advance) => {
  jira.createFields = fields.map((f) => ({ ...f, fieldId: f.id }));
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const [row] = await store.listChanges();
  jira.issues.get(row.id).blocked = [config.startField.id];
  advance(5 * day);
  jira.users.viewer = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'viewer';
  const seen = await svc.board({ persist: true });
  assert.equal(seen.demoWaiting, true);
  jira.user = 'admin';
  await svc.demoMaintenance();
  const s = await svc.setup();
  assert.equal(s.settings.resetting, false);
  assert.match(s.settings.demoWarning || '', /Last Path times/);
  const b = await svc.board({ persist: true });
  assert.equal(b.demoWaiting, false);
  const rows = await store.listChanges();
  assert.ok(rows.every((c) => c.origin === 'manual'));
  // Jira items that did accept the new week now disagree with Last Path's local week only if some were written.
  const written = rows.filter((c) => Date.parse(jira.issues.get(c.id).fields[from]) === c.start).length;
  assert.ok(written < rows.length);
  assert.equal(rows.length, 25);
  const reset = await svc.resetDemo();
  assert.equal(reset.settings.resetting, false);
  const removed = await svc.removeDemo({ deleteIssues: false });
  assert.equal(removed.done, true);
});

// P6 · A non-admin viewer on Jira mode: no JQL, counts only over what they can see.
site('P6 non-admin viewer sees no JQL and no site-wide counts', async () => {
  item('a');
  const hidden = jira.createIssue('SEC', 'Secret', ['last-path']);
  hidden.fields = { [config.ciField.id]: 'b', [from]: time(start), [to]: time(start + 60 * minute), status: { name: 'Open' } };
  jira.projects.SEC = { key: 'SEC', id: '2', name: 'Sec', projectTypeKey: 'service_desk' };
  await enable();
  jira.users.viewer = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'viewer';
  const b = await svc.board({ persist: true });
  assert.equal(b.source.jql, '');
  assert.equal(b.source.lastSync.matched, 1);
  assert.ok(!JSON.stringify(b).includes(hidden.key));
});

// P7 · Apply when an unrelated Jira change only changed status (no date, no CI): what happens?
site('P7 apply after a status-only edit on an unrelated Jira change', async () => {
  const pair = [item('a'), item('b')];
  const unrelated = item('c', start + 3 * day);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  unrelated.fields.status = { name: 'Implementing' };
  const outcome = await svc.apply(context, plan.id);
  assert.equal(outcome.jiraUpdated, 1);
  assert.equal(outcome.applied[0].key, plan.moves[0].key);
  assert.equal(stored(pair.find(i => i.key === plan.moves[0].key)).start, plan.moves[0].to.start);
});

// The app may publish verdict properties. No work item fields are edited.
site('P8 rollback-only save never changes Jira fields', async () => {
  const i = item('a');
  await enable();
  const view = await svc.issueView(subject(i));
  const r = await svc.saveChange(subject(i), { ...view.defaults, cis: view.change.cis, bufferMin: 90, jiraVersion: view.jiraVersion });
  assert.equal(r.committed, true);
  assert.equal(edits().length, 0);
  assert.equal(stored(i).bufferMin, 90);
});

// P9 · Empty board in Jira mode for a non-admin: what the screen helper says.
site('P9 empty board in Jira mode, non-admin', async () => {
  const i = item('a');
  i.fields[from] = null;
  await enable();
  jira.users.viewer = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'viewer';
  const b = await svc.board({ persist: true });
  assert.equal(b.empty, true);
  assert.match(syncLine(b.source.lastSync), /1 work item without planned dates/);
  assert.match(await svc.collisionsText(), /Ask a Jira administrator/);
});

// P10 · Remove demo on a demo loaded by the previous version (no team snapshot, no teamIds).
site('P10 legacy demo removal: what the confirmation promises vs what happens', async () => {
  const own = item('a');
  await svc.saveChange(subject(own), payload);
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const s = await store.getSettings();
  delete s.teamIds;
  await store.setSettings(s);
  await store.forgetTeam();
  assert.equal((await svc.setup()).settings.canRestoreTeam, false);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal(stored(own), undefined);
  assert.equal((await store.getTopology()).cis.length, 0);
});
