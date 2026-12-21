import assert from 'node:assert/strict';
import { api, fields, from, jira, site, store, svc } from '../site.mjs';

site('Refused demo replacements preserve the older unconfirmed creation receipt', async (t) => {
  jira.createFields = fields.map((field) => ({ ...field, fieldId: field.id }));
  const asApp = api.asApp.bind(api);
  const attempts = [];
  t.mock.method(api, 'asApp', () => {
    const client = asApp();
    return { async requestJira(path, options) {
      if (path !== '/rest/api/3/issue/bulk') return client.requestJira(path, options);
      const request = JSON.parse(options.body);
      attempts.push(Boolean(request.issueUpdates[0].fields[from]));
      const status = attempts.length === 1 ? 503 : attempts.at(-1) ? 400 : 403;
      return {
        ok: false, status,
        text: async () => JSON.stringify({ errorMessages: ['Demo test refusal'] }),
      };
    } };
  });

  const options = { projectKey: 'OPS', tz: 'UTC', confirmReplace: true };
  await assert.rejects(svc.seed(options), /did not confirm demo creation/);
  const pending = (await store.getSettings()).pendingDemo;
  assert.equal(pending.inFlight.length, 25);

  await assert.rejects(svc.seed({ ...options, recoverMissing: true }), /did not accept/);
  assert.deepEqual(attempts.slice(0, 2), [true, true]);
  const recovered = (await store.getSettings()).pendingDemo;
  assert.deepEqual(
    { operationId: recovered?.operationId, inFlight: recovered?.inFlight },
    { operationId: pending.operationId, inFlight: pending.inFlight },
  );
});
