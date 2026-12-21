import assert from 'node:assert/strict';
import { enable, item, site, store, svc, subject } from '../site.mjs';

site('A manual row stays removed even if Jira started matching it after the panel opened', async () => {
  const issue = item();
  issue.labels = [];
  await enable();
  const view = await svc.issueView(subject(issue));
  assert.equal(view.sourceHint, 'not-in-jql');
  const manual = await svc.saveChange(subject(issue), {
    date: '2027-01-05', time: '02:00', durationMin: 60, cis: ['a'],
  });
  assert.deepEqual([manual.tracked, manual.origin, manual.canEdit], [true, 'manual', true]);

  issue.labels = ['last-path'];
  const receipt = await svc.removeChange(subject(issue));
  assert.equal(receipt.committed, true);
  assert.deepEqual({
    trackedInReceipt: receipt.tracked,
    rowInStorage: Boolean(await store.getChange(issue.id)),
  }, { trackedInReceipt: false, rowInStorage: false });
});
