import assert from 'node:assert/strict';
import { config, enable, item, map, site, store, subject, svc } from '../site.mjs';

site('Removing a CI label is allowed when a different, longer label controls JQL membership', async () => {
  const issue = item();
  issue.labels = ['ci:a', 'ci:a-long', 'ci:b'];
  const { settings } = await store.readState();
  await store.commitMap({ ...map, cis: [...map.cis, { id: 'a-long', name: 'Other server' }] }, settings);
  await enable({
    ...config, jql: 'labels = "ci:a-long"', ciField: { id: 'labels', kind: 'labels' }, ciPrefix: 'ci:',
  });
  const view = await svc.issueView(subject(issue));
  assert.equal(view.tracked, true);
  const receipt = await svc.saveChange(subject(issue), {
    ...view.defaults, jiraVersion: view.jiraVersion, cis: ['a-long', 'b'],
  });
  assert.equal(receipt.committed, true, receipt.jiraError);
  assert.deepEqual(issue.labels.sort(), ['ci:a-long', 'ci:b']);
});
