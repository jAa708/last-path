import assert from 'node:assert/strict';
import { config, enable, from, item, site, svc } from '../site.mjs';

site('Setup retains a JQL key the admin can browse even before the issue has dates', async () => {
  const issue = item();
  issue.fields[from] = null;
  const jql = `key = ${issue.key}`;
  const report = await enable({ ...config, jql });
  assert.equal(report.skipped.noDates, 1);

  const options = await svc.sourceOptions();
  assert.equal(options.current.jql, jql);
});
