import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, svc, api, subject, payload } = S;

function holdSearch(t) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const started = new Promise((r) => { entered = r; });
  const original = api.asApp;
  t.mock.method(api, 'asApp', () => {
    const inner = original();
    return { requestJira: async (path, options) => {
      // Pause the full sync only. The editor now checks membership for
      // its own item and must be free to make that independent request.
      if (String(path).includes('/search/jql') && JSON.parse(options.body).jql === S.config.jql) {
        entered();
        await gate;
      }
      return inner.requestJira(path, options);
    } };
  });
  return { started, release };
}

site('F8a: a second admin can save the rollback time while Sync now is reading Jira', async (t) => {
  item();
  await enable();
  const slow = holdSearch(t);
  const sync = svc.syncNow();
  await slow.started;
  assert.equal(S.memory.has('schedule-writer'), false);
  const other = await svc.setBuffer({ minutes: 45 }).then(() => 'saved', (e) => e.message);
  slow.release();
  await sync;
  assert.equal(other, 'saved', `second admin gets: "${other}"`);
});

site('F8b: an engineer can save a manual sidebar entry while a sync is running', async (t) => {
  item();
  await enable();
  const manual = item();
  manual.labels = [];                      // not in the JQL: a plain manual entry
  const slow = holdSearch(t);
  const sync = svc.syncNow();
  await slow.started;
  assert.equal(S.memory.has('schedule-writer'), false);
  const other = await svc.saveChange(subject(manual), payload).then(() => 'saved', (e) => e.message);
  slow.release();
  await sync;
  assert.equal(other, 'saved', `sidebar save gets: "${other}"`);
});
