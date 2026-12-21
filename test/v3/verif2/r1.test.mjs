import assert from 'node:assert/strict';
import { api, fields, from, jira, minute, site, store, svc, time, to } from '../site.mjs';

site('Reset and a concurrent rollback setting change leave Jira and Last Path aligned', async (t) => {
  jira.createFields = fields.map((field) => ({ ...field, fieldId: field.id }));
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const seeded = await store.getSettings();
  assert.equal(seeded.demoSource, true);
  const issue = jira.issues.get(seeded.demoIds[0]);
  const originalStart = Date.parse(issue.fields[from]);
  const later = 75 * minute;
  issue.fields[from] = time(originalStart + later);
  issue.fields[to] = time(Date.parse(issue.fields[to]) + later);
  await svc.syncNow();
  assert.equal((await store.getChange(issue.id)).start, originalStart + later);

  let concurrentSetting;
  for (const identity of ['asApp', 'asUser']) {
    const clientFor = api[identity].bind(api);
    t.mock.method(api, identity, () => {
      const client = clientFor();
      return { async requestJira(path, options) {
        if (!concurrentSetting && options?.method === 'PUT' && /\/issue\/\d+$/.test(path)) {
          concurrentSetting = svc.setBuffer({ minutes: 45 }).catch((error) => error.message);
          await concurrentSetting;
        }
        return client.requestJira(path, options);
      } };
    });
  }

  const outcome = await svc.resetDemo().then(() => 'reset completed', (error) => error.message);
  assert.ok(concurrentSetting, 'the rollback setting write was attempted during the Jira PUT');
  assert.equal(outcome, 'reset completed');
  assert.equal((await concurrentSetting).ok, true);
  const live = await store.getSettings();
  assert.deepEqual([live.bufferMin, live.demoSource, live.resetting], [45, true, undefined]);
  assert.equal(Date.parse(issue.fields[from]), originalStart, 'Jira performed the reset');
  assert.equal((await store.getChange(issue.id)).start, originalStart,
    `Last Path retained the edited time after the reset request returned: ${outcome}`);
});
