import assert from 'node:assert/strict';
// Probe: what an administrator reads when Jira refuses the JQL in Preview and in Connect and sync.
import { site, svc, jira, config, item } from '../site.mjs';

site('PP admin preview and save of a JQL Jira refuses', async () => {
  item('a');
  jira.searchError = "Field 'Planned start' does not exist or you do not have permission to view it.";
  const p = await svc.sourcePreview(config);
  assert.deepEqual([p.ok, p.error], [false, jira.searchError]);
  const s = await svc.sourceSave(config);
  assert.deepEqual([s.ok, s.error], [false, jira.searchError]);
});
