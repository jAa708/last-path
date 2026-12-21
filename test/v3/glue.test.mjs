// The joins between the v3 screens and the server: a freeze typed as a local date and time, setup's three-step status,
// and the plan saying whether applying it writes Jira's own dates.
import assert from 'node:assert/strict';
import { site, svc, store, item, enable, start, minute, map } from './site.mjs';

site('a freeze typed as local date and time is stored as the instant in the site time zone', async () => {
  await store.setSettings({ ...(await store.getSettings()), tz: 'America/Bogota' });
  const r = await svc.windowsSave({ revision: (await svc.windowsGet()).revision,
    rules: [{ id: 'r1', name: 'Night', weekday: 2, start: '00:00', end: '06:00' }],
    freezes: [{ id: 'f1', name: 'Quarter end', startDate: '2027-01-08', startTime: '08:00', endDate: '2027-01-09', endTime: '20:00' }],
  });
  assert.equal(r.ok, true, (r.errors || []).join(' '));
  const s = await store.getSettings();
  assert.equal(s.freezes[0].start, Date.UTC(2027, 0, 8, 13, 0)); // 08:00 in Bogota is 13:00 UTC
  assert.equal(s.freezes[0].end, Date.UTC(2027, 0, 10, 1, 0)); // 20:00 in Bogota is 01:00 UTC the next day
});

site('a freeze without dates is refused with a reason, and nothing is saved', async () => {
  const before = await store.getSettings();
  const r = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [], freezes: [{ id: 'f1', name: 'Freeze', startDate: '', startTime: '08:00', endDate: '', endTime: '20:00' }] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /needs a start date and an end date/);
  assert.deepEqual((await store.getSettings()).freezes, before.freezes);
});

site('setup reports the change source and the weekly windows for its three steps', async () => {
  item('a');
  await enable();
  await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [{ id: 'r1', name: 'Night', weekday: 2, start: '00:00', end: '06:00' }], freezes: [] });
  const view = await svc.setup();
  assert.equal(view.settings.source.mode, 'jira');
  assert.ok(view.settings.source.lastSync && view.settings.source.lastSync.tracked >= 1);
  assert.deepEqual(view.settings.windowRules.map((r) => r.name), ['Night']);
});

site('setup on a site that never connected says the changes are entered by hand', async () => {
  const view = await svc.setup();
  assert.deepEqual(view.settings.source, { mode: 'manual', lastSync: null });
});

site("a plan that moves a change read from Jira says applying it writes Jira's dates", async () => {
  item('a', start, 60);
  item('b', start + 10 * minute, 60);
  await enable();
  const plan = await svc.propose({ accountId: 'admin' });
  assert.ok(plan.moves.length > 0, 'the two overlapping changes on the pair are an outage to move');
  assert.equal(plan.writesJira, true);
  assert.ok(map.groups.length);
});
