import assert from 'node:assert/strict';
import { enable, item, site, svc } from '../site.mjs';

site('Stopping Jira sync reports the visible rows converted to manual', async () => {
  item();
  await enable();

  const receipt = await svc.sourceSave({ mode: 'manual', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(receipt.ok, true, receipt.error);
  assert.equal(receipt.sync.updated, 1);
});
