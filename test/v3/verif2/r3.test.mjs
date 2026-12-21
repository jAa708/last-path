import assert from 'node:assert/strict';
import { enable, item, map, site, store, svc, subject } from '../site.mjs';

site('Editing a text CI field works when two valid IDs have the same display name', async () => {
  const issue = item('a');
  const topology = {
    ...map,
    cis: map.cis.map((ci) => ({ ...ci, name: 'Shared Display Name' })),
  };
  const { settings } = await store.readState();
  await store.commitMap(topology, settings);
  await enable();
  const view = await svc.issueView(subject(issue));
  assert.deepEqual(view.change.cis, ['a']);

  const receipt = await svc.saveChange(subject(issue), {
    ...view.defaults, jiraVersion: view.jiraVersion, cis: ['b'],
  });
  assert.equal(receipt.committed, true, receipt.jiraError);
  assert.deepEqual((await store.getChange(issue.id)).cis, ['b']);
});
