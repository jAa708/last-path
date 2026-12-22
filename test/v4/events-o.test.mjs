import assert from 'node:assert/strict';
import { api, ci, day, enable, handlers, item, jira, map, memory, minute, now, searches,
  site, start, store, stored, subject, svc, time, to } from '../v3/site.mjs';

const fire = (issue, fieldId) => handlers.changeCheck({
  issue: { id: issue.id },
  eventType: fieldId ? 'avi:jira:updated:issue' : 'avi:jira:created:issue',
  ...(fieldId && { changelog: { items: [{ fieldId }] } }),
});
const status = (open) => ({ name: open ? 'Implementing' : 'Done', statusCategory: { key: open ? 'indeterminate' : 'done' } });
const property = (i) => i.props['last-path'];
const writes = () => jira.log.filter((r) => r.path.endsWith('/properties/last-path') && ['PUT', 'DELETE'].includes(r.method));
const setup = async () => {
  await store.commitMap({ ...map, cis: [...map.cis, { id: 'd' }], services: [...map.services,
    { id: 'mail', name: 'Mail', structure: { k: 1, of: ['ci:c', 'ci:d'] } },
  ] }, { tz: 'UTC' });
  await enable();
  await svc.syncVerdicts();
  jira.log = [];
};
const check = async (issue, expected) => {
  assert.equal(property(issue)?.verdict, expected);
  assert.equal(await svc.currentVerdict(issue.id), expected);
};

site('Events O: a hidden draft reaches its service immediately, then moves to another and leaves the search', async () => {
  const b = item('b');
  const d = item('d');
  await setup();
  const draft = item('a', start + day);
  draft.fields[to] = null;
  draft.security = true;
  await fire(draft);
  await check(b, 'unchecked');
  await check(d, 'safe');
  assert.equal(searches().length, 1);
  assert.equal(writes().length, 1);
  assert.ok(jira.log.every((r) => r.who === 'app'));
  assert.equal(property(draft), undefined);
  assert.equal(stored(draft), undefined);
  assert.deepEqual(property(b).cis, ['b']);
  assert.ok(!JSON.stringify(property(b)).includes(draft.key));
  assert.doesNotMatch(JSON.stringify(property(b)), /undated|evidence|JQL|jiraOpen/);
  draft.fields[ci] = 'c';
  await fire(draft, ci);
  await check(b, 'safe');
  await check(d, 'unchecked');
  draft.labels = [];
  await fire(draft, 'labels');
  await check(d, 'safe');
  assert.equal(writes().length, 4);
  assert.ok(writes().every((w) => !w.path.includes('/' + draft.id + '/')));
});

site('Events O: losing dates retires only the old row, fixing them must account for other drafts', async () => {
  const a = item('a', start + 2 * day);
  const b = item('b');
  const d = item('d');
  await setup();
  const end = a.fields[to];
  a.fields[to] = time(start);
  await fire(a, to);
  await check(b, 'unchecked');
  await check(d, 'safe');
  assert.equal(property(a), undefined);
  assert.equal(stored(a), undefined);
  const second = item('a', start + 4 * day);
  second.fields[to] = null;
  await fire(second);
  a.fields[to] = end;
  await fire(a, to);
  await check(a, 'unchecked');
  await check(b, 'unchecked');
  second.fields[to] = time(start + 4 * day + minute);
  await fire(second, to);
  await check(a, 'safe');
  await check(b, 'safe');
  await check(second, 'safe');
  assert.equal(writes().filter((w) => w.method === 'DELETE').length, 1);
});

site('Events O: reopening, moving and closing a hidden overdue change affect only near starts on the same service', async () => {
  const a = item('a', now - 91 * minute);
  a.fields.status = status(false);
  a.security = true;
  const b = item('b', now + 3 * day);
  const later = item('b', now + 3 * day + minute);
  const d = item('d');
  await setup();
  a.fields.status = status(true);
  await fire(a, 'status');
  await check(b, 'unchecked');
  await check(later, 'safe');
  await check(d, 'safe');
  assert.equal(writes().length, 1);
  assert.equal(searches().length, 1);
  assert.ok(!JSON.stringify(property(b)).includes(a.key));
  a.fields[ci] = 'c';
  await fire(a, ci);
  await check(b, 'safe');
  await check(d, 'unchecked');
  a.fields.status = status(false);
  await fire(a, 'status');
  await check(d, 'safe');
  assert.equal(a.comments.length + b.comments.length + d.comments.length, 0);
});

site('Events O: an earlier read can have persisted the new Jira status before the product event arrives', async () => {
  const a = item('a', now - 91 * minute);
  a.fields.status = status(false);
  const b = item('b');
  await setup();
  for (const open of [true, false]) {
    a.fields.status = status(open);
    await svc.refreshPins(await store.readState(), { [a.id]: { jiraOpen: open } }, true);
    assert.equal(stored(a).jiraOpen, open);
    await fire(a, 'status');
    await check(b, open ? 'unchecked' : 'safe');
  }
  assert.equal(writes().length, 2);
});

site('Events O: a sidebar can discover lost dates before the product event arrives', async () => {
  const a = item('a', start + day);
  const b = item('b');
  await setup();
  const end = a.fields[to];
  a.fields[to] = null;
  await svc.issueView(subject(a), { persist: true });
  assert.equal(stored(a), undefined);
  await fire(a, to);
  await check(b, 'unchecked');
  assert.equal(property(a), undefined);
  await fire(a, to);
  assert.equal(writes().filter((w) => w.method === 'DELETE').length, 1);
  a.fields[to] = end;
  await svc.issueView(subject(a), { persist: true });
  assert.ok(stored(a));
  await fire(a, to);
  await check(b, 'safe');
  await check(a, 'safe');
});

site('Events O: existing private notes follow non-overlapping changes without new conversations', async () => {
  const a = item('a');
  const b = item('b');
  await setup();
  await handlers.adminHandler.saveWorkflow({ payload: { enabled: true, previous: false, demo: false } });
  await fire(b, ci);
  a.fields[ci] = 'b';
  await fire(a, ci);
  const note = () => JSON.stringify(b.comments[0].body);
  assert.match(note(), /previous risk has cleared/);
  const draft = item('a', start + day);
  draft.security = true;
  draft.fields[to] = null;
  await fire(draft);
  assert.match(note(), /incomplete or invalid planned dates/);
  assert.ok(!note().includes(draft.key));
  draft.fields.status = { name: 'Declined' };
  await fire(draft, 'status');
  assert.match(note(), /previous risk has cleared/);
  assert.equal(b.comments.length, 1);
  assert.equal(draft.comments.length + a.comments.length, 0);
});

site('Events O: a busy writer and a larger group keep the five-write limit and leave work for maintenance', async () => {
  const peers = Array.from({ length: 8 }, (_, i) => item('b', start + i * day));
  await setup();
  const draft = item('a');
  draft.fields[to] = null;
  await store.withClaim('property-mirror', () => fire(draft));
  assert.equal(writes().length, 0);
  assert.ok(memory.has('workflow:retry:' + draft.id));
  await handlers.hourlySync();
  for (const peer of peers) await check(peer, 'unchecked');
  assert.ok(!memory.has('workflow:retry:' + draft.id));
  jira.log = [];
  draft.labels = [];
  await fire(draft, 'labels');
  assert.ok(writes().length > 0 && writes().length <= 5);
  assert.ok(memory.has('workflow:retry:' + draft.id));
  await handlers.hourlySync();
  for (const peer of peers) await check(peer, 'safe');
  assert.ok(!memory.has('workflow:retry:' + draft.id));
});

site('Events O: an inconclusive search cannot remove a draft warning', async (t) => {
  const draft = item('a');
  draft.fields[to] = null;
  const b = item('b');
  await setup();
  draft.labels = [];
  const client = api.asApp();
  const failure = t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (path.endsWith('/search/jql') && !JSON.parse(opts.body).reconcileIssues) {
      return { ok: false, status: 403, text: async () => '{}' };
    }
    return client.requestJira(path, opts);
  } }));
  await fire(draft, 'labels');
  await check(b, 'unchecked');
  assert.equal(writes().length, 0);
  assert.ok(memory.has('workflow:retry:' + draft.id));
  failure.mock.restore();
  await handlers.hourlySync();
  await check(b, 'safe');
});

site('Events O: a draft leaving the search waits for the last page before clearing the other change', async () => {
  const b = item('b');
  const draft = item('a');
  draft.fields[to] = null;
  for (let i = 0; i < 12; i++) item('c').fields[to] = null;
  await setup();
  jira.pageSize = 1;
  draft.labels = [];
  await fire(draft, 'labels');
  assert.ok((await store.getSettings()).sourceCursor);
  assert.equal(await store.workflowPending(), true);
  await check(b, 'unchecked');
  await handlers.hourlySync();
  await check(b, 'safe');
  assert.equal(await store.workflowPending(), false);
});
