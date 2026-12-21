import assert from 'node:assert/strict';
import { edits, enable, from, item, minute, site, start, subject, svc, to } from '../site.mjs';

site('A rollback-only edit publishes the resulting outage verdict to Jira', async () => {
  const a = item('a', start, 60);
  const b = item('b', start + 75 * minute, 60);
  await svc.setBuffer({ minutes: 0 });
  await enable();
  await svc.syncVerdicts();
  assert.notEqual(a.props['last-path'].verdict, 'outage');
  assert.notEqual(b.props['last-path'].verdict, 'outage');
  const planned = [Date.parse(a.fields[from]), Date.parse(a.fields[to])];

  const view = await svc.issueView(subject(a));
  const result = await svc.saveChange(subject(a), {
    ...view.defaults, cis: view.change.cis, jiraVersion: view.jiraVersion, bufferMin: 30,
  });
  assert.equal(result.committed, true);
  assert.deepEqual([Date.parse(a.fields[from]), Date.parse(a.fields[to])], planned);
  assert.equal(await svc.currentVerdict(a.id), 'outage');
  assert.deepEqual([
    a.props['last-path'].verdict,
    b.props['last-path'].verdict,
  ], ['outage', 'outage']);
  const inherited = await svc.saveChange(subject(a), {
    ...result.defaults, cis: result.change.cis, jiraVersion: result.jiraVersion, bufferMin: null,
  });
  assert.equal(inherited.bufferOverride, null);
  assert.equal(inherited.bufferMin, 0);
  for (const issue of [a, b]) assert.notEqual(issue.props['last-path'].verdict, 'outage');
  assert.deepEqual(edits(), []);
});
