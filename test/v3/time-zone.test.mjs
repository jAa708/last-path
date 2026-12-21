import assert from 'node:assert/strict';
import { site, item, enable, svc, subject, handlers, stored, jira, start, minute, store } from './site.mjs';
import { zoneOptions, reloadEditors } from '../../src/frontend/forms.js';

site('zone selection refreshes setup, board, sidebar, weekly slots and Rovo without moving dates or freezes', async () => {
  const a = item();
  await enable();
  const change = stored(a);
  const freeze = { id: 'f', name: 'Lock', start, end: start + 30 * minute };
  await svc.windowsSave({ revision: (await svc.windowsGet()).revision, freezes: [freeze],
    rules: [{ id: 'w', name: 'Night', weekday: 2, start: '01:00', end: '04:00' }] });
  const first = await svc.windowsGet();
  const tz = 'America/Bogota';
  const { data } = await handlers.adminHandler.setTimeZone({ payload: { tz, previous: 'UTC' } });
  assert.equal(data.tz, tz);
  const next = await svc.windowsGet();
  assert.notEqual(first.revision, next.revision);
  assert.equal(next.upcoming.find((w) => w.id.startsWith('w@')).start, start + 240 * minute);
  assert.equal(next.freezes[0].start, start);
  assert.deepEqual(stored(a), change);
  assert.equal((await svc.setup()).settings.tz, tz);
  assert.match((await svc.board()).changes[0].when, /21:00/);
  assert.match((await svc.issueView(subject(a))).lastPaths[0].text, /21:00.*22:30/);
  assert.match(await handlers.actExplainChange({ issueKey: a.key }), /21:00/);
  assert.equal(reloadEditors({ tz: 'UTC' }, { tz }, true), true);
  assert.ok(zoneOptions('US/Eastern').some((z) => z.value === 'US/Eastern'));
  assert.ok(zoneOptions(tz).length > 100);
});

site('invalid zones, concurrent changes and unauthorized saves cannot replace the time zone', async () => {
  for (const tz of ['Not/Real', '+03:00', '', 3]) await assert.rejects(svc.setTimeZone({ tz, previous: 'UTC' }), /Choose a time zone from the list\./);
  await assert.rejects(svc.setTimeZone({ tz: 'Asia/Tokyo', previous: 'Europe/London' }), /Another admin/);
  jira.users.admin.admin = false;
  await assert.rejects(svc.setTimeZone({ tz: 'Asia/Tokyo', previous: 'UTC' }), /administrators/);
  assert.equal((await store.getSettings()).tz, 'UTC');
});
