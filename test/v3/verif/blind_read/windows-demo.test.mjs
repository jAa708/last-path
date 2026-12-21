import { newRule } from '../../../../src/frontend/forms.js';
import assert from 'node:assert/strict';
import {
  context, fields, from, handlers, jira, site, store, svc,
} from '../../site.mjs';

const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const createScreen = (available) => {
  jira.createFields = available.map((field) => ({ ...field, fieldId: field.id }));
};
const rule = { id: 'r-1', name: 'Tuesday', weekday: 2, start: '01:00', end: '06:00' };
const admin = (method, payload) => handlers.adminHandler[method]({ context, payload });

site('F5 a demo reset can recover if JSM stops offering a mapped field', async () => {
  createScreen(fields);
  await seed();
  assert.equal((await store.getSettings()).source.mode, 'jira');

  for (const issue of jira.issues.values()) issue.blocked = [from];
  const first = await admin('reset');
  assert.equal(first.ok, true);
  assert.match(first.data.settings.demoWarning, /Last Path times/);
  assert.equal((await admin('setup')).data.settings.resetting, false);
  assert.equal((await handlers.uiHandler.board({ context })).ok, true);
  createScreen(fields.filter((field) => field.id !== from)); // A manual reset is now eligible.
  const continued = await admin('reset');
  assert.equal(continued.ok, true, continued.error);
  assert.equal((await store.getSettings()).source.mode, 'manual');
});

site('F6 two admins cannot silently lose a newly saved freeze from a stale form', async () => {
  jira.users.otherAdmin = structuredClone(jira.users.admin);
  const callAs = async (accountId, method, payload) => {
    jira.user = accountId;
    return handlers.adminHandler[method]({ context: { accountId }, payload });
  };
  assert.equal((await admin('windowsSave', { revision: (await svc.windowsGet()).revision, rules: [rule], freezes: [] })).data.ok, true);
  const a = (await callAs('admin', 'windowsGet')).data;
  const b = (await callAs('otherAdmin', 'windowsGet')).data;
  const start = Date.UTC(2027, 0, 10, 2);
  const freeze = { id: 'f-1', name: 'Release freeze', start, end: start + 3600000 };
  const added = await callAs('admin', 'windowsSave', { revision: a.revision, rules: a.rules, freezes: [...a.freezes, freeze] });
  assert.equal(added.data.ok, true);
  const stale = await callAs('otherAdmin', 'windowsSave', {
    revision: b.revision, rules: b.rules.map((entry) => ({ ...entry, name: 'New name' })), freezes: b.freezes,
  });
  const latest = (await callAs('admin', 'windowsGet')).data;
  assert.match(stale.data.errors[0], /Another admin changed the windows/);
  assert.ok(stale.data?.ok === false && latest.freezes.some((entry) => entry.id === freeze.id),
    'The stale save was accepted and erased the freeze.');
});

site('F7 a new demo does not re-import issues from an earlier demo kept in Jira', async () => {
  createScreen(fields);
  const original = await seed();
  const originalIds = new Set((await store.getSettings()).demoIds);
  const removed = await svc.removeDemo({ deleteIssues: false });
  assert.equal(removed.done, true);
  assert.equal(jira.issues.size, original.count);
  const current = await seed();
  const result = await svc.syncNow();
  assert.equal(result.ok, true, result.error);
  const rows = await store.listChanges();
  assert.deepEqual(
    { tracked: rows.length, fromOldDemo: rows.filter((row) => originalIds.has(row.id)).length },
    { tracked: current.count, fromOldDemo: 0 },
  );
});

site('F9 saving an unrelated weekly rule preserves an existing freeze in a repeated hour', async () => {
  await store.setSettings({ ...(await store.getSettings()), tz: 'America/New_York' });
  const end = Date.UTC(2027, 10, 7, 6, 30); // 01:30 with UTC-05, the second occurrence.
  const freeze = { id: 'f-1', name: 'DST freeze', start: Date.UTC(2027, 10, 7, 4, 30), end };
  const first = await admin('windowsSave', { revision: (await svc.windowsGet()).revision, rules: [], freezes: [freeze] });
  assert.equal(first.data.ok, true);
  assert.equal((await admin('windowsGet')).data.freezes[0].end, end);

  const saved = await admin('windowsSave', { revision: (await svc.windowsGet()).revision, rules: [rule], freezes: [{
    id: freeze.id, name: freeze.name, startDate: '2027-11-07', startTime: '00:30',
    endDate: '2027-11-07', endTime: '01:30',
  }] });
  assert.equal(saved.data.ok, true);
  const current = (await admin('windowsGet')).data.freezes[0];
  assert.equal(new Date(current.end).toISOString(), new Date(end).toISOString());
});

site('F12 the remounted editor skips an existing generated rule id', async () => {
  const saved = await admin('windowsSave', { revision: (await svc.windowsGet()).revision, rules: [rule], freezes: [] });
  assert.equal(saved.data.ok, true);
  const loaded = (await admin('windowsGet')).data;
  const next = newRule([...loaded.rules, ...loaded.freezes]);
  const result = await admin('windowsSave', { revision: loaded.revision, rules: [...loaded.rules, next], freezes: loaded.freezes });
  assert.equal(result.data.ok, true);
  assert.notEqual(next.id, rule.id);
});

site('F22 loading a Jira demo changes both child resolver snapshots', async () => {
  createScreen(fields);
  const beforeSource = (await admin('sourceOptions')).data;
  const beforeWindows = (await admin('windowsGet')).data;
  assert.equal(beforeSource.current.mode, 'manual');
  assert.equal(beforeWindows.upcoming.some((window) => window.type === 'freeze'), false);

  await seed();
  assert.equal((await admin('setup')).data.settings.source.mode, 'jira');
  const afterSource = (await admin('sourceOptions')).data;
  const afterWindows = (await admin('windowsGet')).data;
  assert.equal(afterSource.current.mode, 'jira');
  assert.equal(afterWindows.upcoming.filter((window) => window.type === 'maintenance').length, 4);
  assert.equal(afterWindows.upcoming.filter((window) => window.type === 'freeze').length, 1);
});
