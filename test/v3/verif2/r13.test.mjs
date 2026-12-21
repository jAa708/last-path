import assert from 'node:assert/strict';
import { api, enable, item, site, store, subject, svc } from '../site.mjs';

site('A transient miss in a targeted sidebar lookup cannot erase a tracked outage', async (t) => {
  const a = item('a');
  item('b');
  await enable();
  assert.equal((await svc.board()).totals.collisions, 1);

  const asApp = api.asApp.bind(api);
  let targetedMisses = 0;
  t.mock.method(api, 'asApp', () => {
    const client = asApp();
    return { async requestJira(path, options) {
      if (path === '/rest/api/3/search/jql' &&
          JSON.parse(options.body).jql.startsWith(`id = ${a.id} AND`)) {
        targetedMisses += 1;
        return { ok: true, status: 200, text: async () => '{"isLast":true,"issues":[]}' };
      }
      return client.requestJira(path, options);
    } };
  });

  const view = await svc.issueView(subject(a));
  assert.ok(targetedMisses);
  assert.match(view.sourceWarning, /next full sync/);
  const board = await svc.board();
  const beforeFullSync = { row: Boolean(await store.getChange(a.id)), collisions: board.totals.collisions };
  const sync = await svc.syncNow();
  assert.equal(sync.ok, true, sync.error);
  assert.equal((await svc.board()).totals.collisions, 1, 'the full Jira search still finds the pair');
  assert.deepEqual(beforeFullSync,
    { row: true, collisions: 1 }, `The targeted search returned ${targetedMisses} temporary miss(es)`);
});
