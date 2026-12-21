import assert from 'node:assert/strict';
import { config, enable, from, item, site, store, svc } from '../site.mjs';
import { previewLine } from '../../../src/frontend/forms.js';

site('The preview cannot promise times and risks for a hidden result without planned dates', async () => {
  item();
  const withoutDates = item();
  withoutDates.security = true;
  withoutDates.securityUsers = [];
  withoutDates.fields[from] = null;

  const preview = await svc.sourcePreview(config);
  assert.deepEqual([preview.ok, preview.count, preview.hiddenCount], [true, 1, 1]);
  await enable();
  assert.equal(await store.getChange(withoutDates.id), undefined);
  assert.doesNotMatch(previewLine(preview), /board shows their times and risks/i);
});
