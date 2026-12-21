import assert from 'node:assert/strict';
import { context, enable, handlers, item, jira, site, store, stored } from '../v3/site.mjs';

async function health() {
  const result = await handlers.adminHandler.mapHealth({ context });
  assert.equal(result.ok, true, result.error);
  return result.data;
}

site('Setup map health ranks missing items from visible changes and counts hidden changes without names', async () => {
  const visible = item('a, zeta, alpha, beta, gamma, delta, epsilon, eta, theta, iota, kappa, lambda');
  item('zeta');
  const hidden = item('private-node, zeta, omega');
  hidden.security = true;
  item(null); // The synthetic no-item marker cannot become a draft item.
  await enable();
  const tracked = stored(visible);
  await store.withWriter(() => store.putChange({ ...tracked, cis: [...tracked.cis, 'zeta'] }));
  jira.log.length = 0;

  const result = await health();
  assert.deepEqual(result.unmapped, [
    { id: 'zeta', changes: 2 },
    ...['alpha', 'beta', 'delta', 'epsilon', 'eta', 'gamma', 'iota', 'kappa', 'lambda'].map((id) => ({ id, changes: 1 })),
  ]);
  assert.equal(result.unmappedHiddenCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-node|omega|no configuration items/);
  const visibilityReads = jira.log.filter(({ path }) => path === '/rest/api/3/issue/bulkfetch');
  assert.equal(visibilityReads.length, 1);
  assert.equal(visibilityReads[0].who, 'admin');

  jira.bulkFails = true;
  const unverified = await health();
  assert.deepEqual(unverified.unmapped, []);
  assert.equal(unverified.unmappedHiddenCount, null);
});

site('Setup map health returns missing visible items even when the map is empty', async () => {
  const change = item('new-node');
  await enable();
  assert.ok(stored(change));
  await store.withWriter(async () => store.commitMap({ cis: [], groups: [], services: [] }, await store.getSettings()));
  const result = await health();
  assert.equal(result.empty, true);
  assert.deepEqual(result.unmapped, [{ id: 'new-node', changes: 1 }]);
  assert.equal(result.unmappedHiddenCount, 0);
});
