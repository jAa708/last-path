import assert from 'node:assert/strict';
import { api, item, site, store, subject, svc } from '../site.mjs';

site('A verdict PUT started for a first save cannot leave Jira on an older schedule', async (t) => {
  const issue = item();
  const save = (time) => svc.saveChange(subject(issue), {
    date: '2027-01-05', time, durationMin: 60, cis: ['a'],
  });
  await save('02:00');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const asApp = api.asApp.bind(api);
  let first = true;
  t.mock.method(api, 'asApp', () => {
    const client = asApp();
    return { async requestJira(path, options) {
      if (first && options?.method === 'PUT' && path.endsWith('/properties/last-path')) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      return client.requestJira(path, options);
    } };
  });

  const older = save('03:00');
  await entered.promise;
  try {
    await save('04:00').catch((error) => {
      assert.match(error.message, /updating|busy|try again/i,
        'the second edit may be deferred until the pending mirror finishes');
    });
  } finally {
    release.resolve();
    await older;
  }
  const row = await store.getChange(issue.id);
  assert.equal(issue.props['last-path'].start, row.start,
    `Jira retained ${issue.props['last-path'].startIso}, Last Path stored ${new Date(row.start).toISOString()}`);
});
