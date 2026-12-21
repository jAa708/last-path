import assert from 'node:assert/strict';
import { api, enable, item, minute, site, store } from '../site.mjs';
const { refreshIfDue } = await import('../../../src/backend/source.js');

site('An old overlapping search failure cannot overwrite the newer successful receipt', async (t, advance) => {
  item();
  await enable();
  const revision = await store.getRevision();
  advance(3 * minute);

  const firstSearch = Promise.withResolvers();
  const release = Promise.withResolvers();
  const asApp = api.asApp.bind(api);
  let searches = 0;
  t.mock.method(api, 'asApp', () => {
    const client = asApp();
    return { async requestJira(path, options) {
      if (path === '/rest/api/3/search/jql' && ++searches === 1) {
        firstSearch.resolve();
        await release.promise;
        return {
          ok: false, status: 400,
          text: async () => JSON.stringify({ errorMessages: ['Temporary search refusal'] }),
        };
      }
      return client.requestJira(path, options);
    } };
  });

  const first = refreshIfDue();
  await firstSearch.promise;
  let second;
  try {
    second = await refreshIfDue();
    if (second) assert.deepEqual(second.errors, []);
    assert.equal(await store.getRevision(), revision);
  } finally {
    release.resolve();
    await first;
  }
  if (!second) {
    assert.equal(searches, 1, 'a single-flight implementation may decline the overlapping search');
    return;
  }
  const final = (await store.getSettings()).source.lastSync;
  assert.deepEqual({ errors: final.errors, lastSuccessAt: final.lastSuccessAt },
    { errors: [], lastSuccessAt: second.lastSuccessAt });
});
