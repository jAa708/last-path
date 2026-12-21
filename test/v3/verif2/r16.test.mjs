import assert from 'node:assert/strict';
import { api, ci, context, enable, from, item, site, store, svc, to } from '../site.mjs';

site('Apply does not report a confirmed Jira date move as unapplied when a CI changes during read-back', async (t) => {
  const pair = [item('a'), item('b')];
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  const move = plan.moves[0];
  const issue = pair.find((candidate) => candidate.key === move.key);
  const asUser = api.asUser.bind(api);
  t.mock.method(api, 'asUser', () => {
    const client = asUser();
    return { async requestJira(path, options) {
      const response = await client.requestJira(path, options);
      if (options?.method === 'PUT' && path === '/rest/api/3/issue/' + issue.id && response.ok) {
        issue.fields[ci] = 'c';
      }
      return response;
    } };
  });

  const receipt = await svc.apply(context, plan.id);
  assert.deepEqual([Date.parse(issue.fields[from]), Date.parse(issue.fields[to])], [move.to.start, move.to.end]);
  assert.equal((await store.getChange(issue.id)).start, move.to.start);
  assert.deepEqual((await store.getChange(issue.id)).cis, ['c']);
  assert.match(receipt.warning, /plan again/i);
  assert.deepEqual(receipt.failed, []);
  assert.equal(receipt.after.collisions, (await svc.board()).totals.collisions);
  assert.equal(receipt.jiraUpdated, 1,
    `Jira applied both dates, but the receipt was ${JSON.stringify(receipt.failed)}`);
});
