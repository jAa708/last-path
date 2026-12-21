// Regression checks for the last blind reading, using the offline Jira and KVS adapters.
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import '../backend/register.mjs';

const { default: api } = await import('@forge/api');
const store = await import('../../src/backend/store.js');
const lifecycle = await import('../../src/backend/demoState.js');
const service = await import('../../src/backend/service.js');
const features = await import('../../src/backend/features.js');
const { __jira: jira, __kvs: storage } = globalThis;
const minute = 60_000;
const epoch = Date.UTC(2027, 0, 6);
const at = (m) => epoch + m * minute;
const map = {
  cis: [{ id: 'a' }, { id: 'b' }], groups: [],
  services: [{ id: 'mail', name: 'Mail', structure: { k: 1, of: ['ci:a', 'ci:b'] } }],
};
const window = { id: 'test', name: 'Test window', type: 'maintenance', start: at(30), end: at(500) };

async function track(ci) {
  const issue = jira.createIssue('OPS', `Patch ${ci}`);
  await store.putChange({ id: issue.id, key: issue.key, summary: issue.summary, cis: [ci], start: at(60), end: at(120) });
  return issue;
}

describe('journey reproductions', () => {
  beforeEach((t) => {
    storage.clear();
    jira.issues.clear();
    jira.counters = {};
    jira.user = 'owner';
    jira.users = { owner: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'CREATE_ISSUES', 'LINK_ISSUES'] } } };
    jira.bulkFails = jira.asUserFails = false;
    t.mock.method(Date, 'now', () => at(0));
  });

  test('V14 sidebar, Explain and what-if retain either sufficient partner', async () => {
    await store.commitMap(map, { tz: 'UTC' }, [window]);
    const a = await track('a');
    const b1 = await track('b');
    const b2 = await track('b');
    const issue = await service.issueView({ issueId: a.id, issueKey: a.key });
    const collision = issue.collisions[0];
    assert.deepEqual(collision.alternatives, [[a.key, b1.key], [a.key, b2.key]]);
    assert.deepEqual(collision.partnerSets, [[b1.key], [b2.key]]);
    const explanation = await service.changeText(a.key);
    assert.match(explanation, /with OPS-2.* or with OPS-3.*Mail/);
    assert.doesNotMatch(explanation, /OPS-2[^\n]+\+ OPS-3/);
    const moved = await features.whatIfMoveText({ issueKey: a.key, newStart: new Date(at(60)).toISOString() });
    assert.match(moved, /with OPS-2.* or with OPS-3.*Mail/);
    b2.security = true;
    const redacted = await service.issueView({ issueId: a.id });
    assert.deepEqual(redacted.collisions[0].partnerSets, [[b1.key]]);
    assert.doesNotMatch(await service.changeText(a.key), /OPS-3/);
  });

  test('V9 Save and Remove confirm their commits when the final details read fails', async (t) => {
    await store.commitMap(map, { tz: 'UTC' }, [window]);
    const issue = jira.createIssue('OPS', 'Independent maintenance');
    const pathOfIssue = `/rest/api/3/issue/${issue.id}?`;
    const original = api.asUser.bind(api);
    let detailsReads = 0;
    t.mock.method(api, 'asUser', () => ({
      requestJira(path, options) {
        if (path.startsWith(pathOfIssue) && ++detailsReads >= 2) {
          return Promise.resolve({ status: 503, ok: false, text: async () => '{"errorMessages":["Temporary Jira read failure"]}' });
        }
        return original().requestJira(path, options);
      },
    }));
    const context = { issueId: issue.id, issueKey: issue.key };
    const payload = { date: '2027-01-06', time: '01:00', durationMin: 15, cis: ['a'] };
    const result = await service.saveChange(context, payload);
    assert.equal(result.committed, true);
    assert.match(result.viewError, /Temporary Jira read failure/);
    const saved = await store.getChange(issue.id);
    assert.equal(saved.start, at(60));
    assert.equal(saved.end, at(75));
    assert.equal(issue.props['last-path'].verdict, 'safe');
    const removed = await service.removeChange(context);
    assert.equal(removed.committed, true);
    assert.match(removed.viewError, /Temporary Jira read failure/);
    assert.equal(await store.getChange(issue.id), undefined);
    assert.equal(issue.props['last-path'], undefined);
  });

  test('V10 W7 an overdue DELETE is checkpointed before the request and remains unconfirmed on a 404', async (t) => {
    // A slow Jira reply is simulated by advancing the clock only inside the request.
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    jira.users.owner.perms.OPS.push('DELETE_ISSUES');
    await store.commitMap(map, { tz: 'UTC' }, [window]);
    const item = await track('a');
    await store.setSettings({ tz: 'UTC', seeded: true, demoIds: [item.id] });
    const original = api.asUser.bind(api);
    let beforeDelete;
    t.mock.method(api, 'asUser', () => ({
      async requestJira(path, options) {
        if (options.method === 'DELETE') beforeDelete = storage.get('settings').removal.unconfirmed;
        const result = await original().requestJira(path, options);
        if (options.method === 'DELETE') now += 30_000;
        return result;
      },
    }));
    const result = await lifecycle.removeDemo({ deleteIssues: true });
    assert.equal(now - epoch, 30_000);
    assert.deepEqual([result.done, result.deleted, result.remaining, result.unconfirmed], [false, 0, 0, 1]);
    assert.equal(beforeDelete, 1);
    assert.equal(storage.get('settings').removal.unconfirmed, 1);
    const retry = await lifecycle.removeDemo({ deleteIssues: true });
    assert.deepEqual([retry.done, retry.deleted, retry.unconfirmed], [false, 0, 1]);
    assert.deepEqual(await store.pendingCleanup(), [item.id]);
  });

  test('V19 CAB warns about refused Task field metadata and creates one Story', async (t) => {
    await store.commitMap(map, { tz: 'UTC' }, [window]);
    await track('a');
    await track('b');
    const original = api.asApp.bind(api);
    let storyReads = 0;
    t.mock.method(api, 'asApp', () => ({
      requestJira(path, options) {
        if (/\/issuetypes\?/.test(path)) {
          return Promise.resolve({ status: 200, ok: true, text: async () => '{"issueTypes":[{"id":"3","name":"Task"},{"id":"4","name":"Story"}]}' });
        }
        if (/\/issuetypes\/3\?/.test(path)) {
          return Promise.resolve({ status: 404, ok: false, text: async () => '{"errorMessages":["Task is no longer available"]}' });
        }
        if (/\/issuetypes\/4\?/.test(path)) storyReads++;
        return original().requestJira(path, options);
      },
    }));
    const result = await features.cabPack({ accountId: 'owner' }, undefined, { deferLinks: true });
    assert.equal(result.issueType, 'Story');
    assert.match(result.typeWarnings.join(' '), /Task.*Task is no longer available/);
    assert.equal(storyReads, 1);
    assert.equal(jira.issues.size, 3);
  });
});
