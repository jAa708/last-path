import { previewLine } from '../../../../src/frontend/forms.js';
import assert from 'node:assert/strict';
import { kvs } from '../../../backend/fakes/forge-kvs.mjs';
import {
  api, config, context, day, enable, features, fields, from, handlers, item, jira, minute, start,
  site, store, stored, subject, svc, to,
} from '../../site.mjs';

site('F4 an unfinished source replacement does not relabel old rows as using the new fields', async (t, advance) => {
  const old = item();
  await enable();
  const newFrom = { ...fields[0], id: 'customfield_201', name: 'New start' };
  const newTo = { ...fields[1], id: 'customfield_202', name: 'New end' };
  jira.fields.push(newFrom, newTo);
  for (let i = 0; i < 51; i++) {
    const issue = item();
    issue.labels = ['new-source'];
    issue.fields[newFrom.id] = issue.fields[from];
    issue.fields[newTo.id] = issue.fields[to];
  }
  jira.pageSize = 1;
  // Small pages alone no longer truncate a replacement. Bring the
  // fiftieth page to the deadline and verify the same rollback.
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (path.endsWith('/search/jql') && JSON.parse(options.body).nextPageToken === '49') advance(14700);
    return client.requestJira(path, options);
  } }));
  const result = await svc.sourceSave({
    ...config, jql: 'labels = new-source ORDER BY created DESC', startField: newFrom, endField: newTo,
    sourceVersion: (await svc.sourceOptions()).sourceVersion,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /did not finish/);
  assert.equal(result.sync.partial, true);
  assert.equal(result.sync.matched, 50);
  const view = await svc.issueView(subject(old));
  assert.equal(view.tracked, true);
  assert.equal(view.fromFields.start, 'Planned start');
});

site('F4 a failed replacement save keeps the previous source and schedule usable', async (t) => {
  const old = item();
  await enable();
  const next = item('b');
  next.labels = ['new-source'];
  const original = kvs.transact.bind(kvs);
  t.mock.method(kvs, 'transact', () => {
    const transaction = original();
    const set = transaction.set.bind(transaction);
    transaction.set = (key, value) => {
      if (key === 'chg:' + next.id) {
        transaction.execute = async () => { throw new Error('Simulated KVS write failure'); };
      }
      return set(key, value);
    };
    return transaction;
  });
  const result = await svc.sourceSave({ ...config, jql: 'labels = new-source ORDER BY created DESC',
    sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(result.ok, false);
  assert.match(result.error, /Simulated KVS write failure/);
  const { settings, changes } = await store.readState();
  assert.deepEqual({ jql: settings.source.jql, ids: changes.map((row) => row.id) },
    { jql: config.jql, ids: [old.id] });
});

site('F10 Jira issues removed as expired stay out of the schedule on the next sync', async () => {
  const old = item('a', start - 25 * day);
  const recent = item('b');
  await enable({ ...config, jql: 'labels = last-path ORDER BY created ASC' });
  const board = await handlers.uiHandler.board({ context });
  assert.equal(board.ok, true, board.error);
  assert.equal(stored(old), undefined);
  assert.ok(stored(recent));
  const next = await svc.syncNow();
  assert.equal(next.ok, true);
  assert.equal(next.sync.added, 0);
  assert.equal(stored(old), undefined);
});

site('F10 expired Jira issues do not consume all 1,000 slots for a current one', async () => {
  for (let i = 0; i < store.MAX_CHANGES; i++) item('a', start - 25 * day);
  const recent = item('b');
  const first = await enable({ ...config, jql: 'labels = last-path ORDER BY created ASC' });
  assert.equal(first.matched, 1001);
  const b = await handlers.uiHandler.board({ context });
  assert.equal(b.ok, true, b.error);
  const next = await svc.syncNow();
  assert.equal(next.ok, true, next.error);
  assert.ok(stored(recent), 'The only current change is still missing after the second full traversal.');
});

site('F14 a failed source read keeps the last success separate on a non-admin board', async (_t, advance) => {
  item();
  const first = await enable();
  advance(3 * minute);
  jira.users.admin.admin = false; // Keeps ordinary project browse access.
  jira.searchError = 'Temporary Jira search error';
  const response = await handlers.uiHandler.board({ context });
  assert.equal(response.ok, true, response.error);
  assert.equal(response.data.isAdmin, false);
  assert.equal(response.data.changes.length, 1);
  assert.deepEqual(response.data.source.lastSync.errors,
    ['Jira sync could not finish. Contact a Jira administrator.']);
  assert.equal(response.data.source.lastSync.lastSuccessAt, first.at);
  assert.equal(response.data.source.lastSync.at, Date.now());
  assert.equal(response.data.source.lastSync.partial, true);
});

site('F15 saving CIs mapped from labels does not remove the source membership label', async () => {
  const issue = item();
  issue.labels.push('ci:b');
  await enable({ ...config, ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: 'ci:' });
  const view = await svc.issueView(subject(issue));
  assert.deepEqual(view.change.unknownCis, []);
  const result = await svc.saveChange(subject(issue), { ...view.defaults, cis: ['a'], bufferMin: 60 });
  assert.equal(result.committed, true);
  assert.equal(result.jiraUpdated, true);
  const next = await svc.syncNow();
  assert.equal(next.ok, true, next.error);
  assert.deepEqual({ membershipLabel: issue.labels.includes('last-path'), removed: next.sync.removed, tracked: !!stored(issue) },
    { membershipLabel: true, removed: 0, tracked: true });
});

site('F17 a valid partial preview shows the lower bound and sample', async () => {
  jira.pageSize = 1;
  for (let i = 0; i < 51; i++) item();
  const response = await handlers.adminHandler.sourcePreview({ context, payload: config });
  assert.equal(response.ok, true);
  assert.equal(response.data.ok, true);
  assert.equal(response.data.count, 50);
  assert.equal(response.data.sample.length, 10);
  assert.equal(response.data.partial, true);
  assert.match(previewLine(response.data), /At least 50/);
});

site('F18 a temporary absence of one Jira date preserves the change rollback override', async () => {
  const issue = item();
  await enable();
  const view = await svc.issueView(subject(issue));
  const saved = await svc.saveChange(subject(issue), { ...view.defaults, cis: view.change.cis, bufferMin: 60 });
  assert.equal(saved.committed, true);
  assert.equal(stored(issue).bufferMin, 60);

  const priorEnd = issue.fields[to];
  issue.fields[to] = null;
  const missing = await svc.syncNow();
  assert.equal(missing.sync.skipped.noDates, 1);
  issue.fields[to] = priorEnd;
  const restored = await svc.syncNow();
  assert.equal(restored.ok, true, restored.error);
  assert.equal((await svc.issueView(subject(issue))).bufferMin, 60);
});

site('F20 source sync and verdict agree about the exact id of a mapped CI', async () => {
  await features.importApply(JSON.stringify({
    cis: [{ id: 'DB-a', name: 'Primary' }, { id: 'db-a', name: 'Replica' }],
    groups: [{ id: 'pair', name: 'Pair', k: 1, of: ['ci:DB-a', 'ci:db-a'] }],
    services: [{ id: 'shop', name: 'Shop', structure: 'grp:pair' }],
  }), [], false, 'UTC');
  const issue = item('DB-a');
  const sync = await enable();
  const view = await svc.issueView(subject(issue));
  assert.deepEqual(view.change.cis, ['DB-a']);
  assert.equal(sync.unknownCount, view.change.unknownCis.length ? 1 : 0,
    'The sync reports an unknown CI while the verdict uses it as an exact id.');
});

site('F21 saving an item in the source query with missing dates does not silently switch it to manual', async () => {
  const issue = item();
  issue.fields[to] = null;
  await enable();
  const initial = await svc.issueView(subject(issue));
  assert.equal(initial.tracked, false);
  assert.equal(initial.sourceHint, 'missing-dates');
  const saved = await svc.saveChange(subject(issue), {
    date: '2027-01-05', time: '02:00', durationMin: 60, cis: ['a'], bufferMin: null, jiraVersion: initial.jiraVersion,
  });
  assert.deepEqual([saved.committed, saved.origin, saved.jiraUpdated], [true, 'jira', true]);
  assert.equal(Date.parse(issue.fields[to]), start + 60 * minute);
});
