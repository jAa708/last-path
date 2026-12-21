import assert from 'node:assert/strict';
import { site, api, config, context, item, enable, svc, subject, handlers, stored, payload, jira, edits, store } from './site.mjs';

const pinJql = 'status = "Awaiting implementation" ORDER BY created ASC';
const pin = (change) => { change.fields.status = { name: 'Awaiting implementation' }; };
const reason = /Pinned: Last Path will not move it \(matches the keep-in-place search\)/;

site('keep-in-place JQL combines with label pins, remains visible in read tools and prevents a move', async () => {
  const a = item();
  const b = item('b');
  pin(a);
  jira.pageSize = 1;
  await enable({ ...config, pinJql });
  assert.equal((await svc.sourceOptions()).current.pinJql, pinJql);
  assert.equal(stored(a).pinned, true);
  assert.equal((await svc.issueView(subject(a))).searchPinned, true);
  assert.match((await svc.saveChange(subject(a), payload)).jiraError, reason);
  assert.equal((await svc.board()).changes.find((c) => c.key === a.key).pinned, true);
  assert.match(await handlers.actListCollisions({}), reason);
  assert.match(await handlers.actExplainChange({ issueKey: a.key }), reason);
  assert.match(await handlers.actWhatIfMove({ issueKey: a.key, newStart: '2027-01-05 05:00' }), reason);
  const plan = await svc.propose(context);
  assert.equal(plan.pinnedCount, 1);
  assert.deepEqual(plan.moves.map((m) => m.key), [b.key]);
  pin(b);
  await assert.rejects(svc.apply(context, plan.id), reason);
  assert.equal(edits().length, 0);
  a.labels.push('last-path-pinned');
  await enable({ ...config, sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(stored(a).pinned, true);
  assert.equal(stored(b).pinned, false);
  assert.equal((await svc.issueView(subject(a))).searchPinned, false);
});

site('validation runs even for an empty main result, and a failed replacement keeps the previous mapping', async () => {
  await enable({ ...config, pinJql });
  for (const bad of ['status ?', 'x'.repeat(16001), 42]) {
    const r = await svc.sourceSave({ ...config, pinJql: bad, sourceVersion: (await svc.sourceOptions()).sourceVersion });
    assert.equal(r.ok, false);
    assert.equal((await store.getSettings()).source.pinJql, pinJql);
  }
});

site('a keep-in-place match arriving after the direct user read blocks the PUT via the app search', async (t) => {
  const pair = [item(), item('b')];
  await enable({ ...config, pinJql });
  const plan = await svc.propose(context);
  const moving = pair.find((c) => c.key === plan.moves[0].key);
  const client = api.asUser();
  const app = api.asApp();
  let direct = false;
  let checked = false;
  t.mock.method(api, 'asUser', () => ({ requestJira: async (path, options) => {
    const result = await client.requestJira(path, options);
    if (path.includes('/issue/' + moving.id + '?fields=')) { direct = true; pin(moving); }
    return result;
  } }));
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (direct && path.endsWith('/search/jql') && JSON.parse(options.body).jql.includes('Awaiting implementation')) checked = true;
    return app.requestJira(path, options);
  } }));
  const r = await svc.apply(context, plan.id);
  assert.equal(checked, true);
  assert.match(r.failed[0].reason, reason);
  assert.equal(edits().length, 0);
});

site('F26 · a label arriving during the final app search prevents the Jira PUT', async (t) => {
  const pair = [item(), item('b')];
  await enable({ ...config, pinJql });
  const plan = await svc.propose(context);
  const moving = pair.find((c) => c.key === plan.moves[0].key);
  const client = api.asUser();
  const app = api.asApp();
  let directReads = 0;
  let added = false;
  t.mock.method(api, 'asUser', () => ({ requestJira: async (path, options) => {
    if (path.includes('/issue/' + moving.id + '?fields=')) directReads++;
    return client.requestJira(path, options);
  } }));
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (directReads && path.endsWith('/search/jql') && JSON.parse(options.body).jql.includes('Awaiting implementation')) {
      moving.labels.push('last-path-pinned');
      added = true;
    }
    return app.requestJira(path, options);
  } }));
  const r = await svc.apply(context, plan.id);
  assert.equal(added, true);
  assert.equal(edits().length, 0);
  assert.ok(directReads >= 2);
  assert.match(r.failed[0].reason, /Pinned: Last Path will not move it/);
});

site('a failure checking the app search cannot authorize any edit', async (t) => {
  item(); item('b');
  await enable({ ...config, pinJql });
  const plan = await svc.propose(context);
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (path.endsWith('/search/jql') && JSON.parse(options.body).jql.includes('Awaiting implementation')) {
      return { ok: true, status: 200, text: async () => '{"issues":[]}' };
    }
    return client.requestJira(path, options);
  } }));
  await assert.rejects(svc.apply(context, plan.id), /keep-in-place search/);
  assert.equal(edits().length, 0);
});
