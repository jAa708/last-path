import assert from 'node:assert/strict';
import { enable, item, jira, site, store, subject, svc } from '../site.mjs';

site('A Jira search error leaves a previously saved manual change readable in the sidebar', async () => {
  const issue = item();
  issue.labels = [];
  await enable();
  await svc.saveChange(subject(issue), {
    date: '2027-01-05', time: '02:00', durationMin: 60, cis: ['a'],
  });
  assert.equal((await store.getChange(issue.id)).origin, 'manual');
  assert.equal((await svc.issueView(subject(issue))).tracked, true);

  jira.searchError = 'The configured Jira search is unavailable';
  const view = await svc.issueView(subject(issue));
  assert.deepEqual([view.tracked, view.origin], [true, 'manual']);
});
