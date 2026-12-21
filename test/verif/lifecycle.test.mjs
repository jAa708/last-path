// Regression checks for the last blind reading, using the offline Jira and KVS adapters.
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import '../backend/register.mjs';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const lifecycle = await import('../../src/backend/demoState.js');
const store = await import('../../src/backend/store.js');
const service = await import('../../src/backend/service.js');
const features = await import('../../src/backend/features.js');
const { __jira: jira, __kvs: storage } = globalThis;
const minute = 60_000;
const day = 1_440 * minute;
const epoch = Date.UTC(2027, 0, 6);
const seed = () => lifecycle.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });

function intercept(t, identity, handler) {
  const original = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const agent = original();
    return {
      requestJira: (path, options = {}) => handler(path, options, () => agent.requestJira(path, options)),
    };
  });
}

const json = (status, body) => ({ status, ok: status < 300, text: async () => JSON.stringify(body) });
const add = (item, time, cis) => store.putChange({
  id: item.id, key: item.key, summary: item.summary, start: time, end: time + 60 * minute, cis,
});

describe('lifecycle reproductions', () => {
  beforeEach((t) => {
    storage.clear();
    jira.issues.clear();
    jira.counters = {};
    jira.projects = { OPS: { key: 'OPS', id: '1', name: 'Operations', projectTypeKey: 'software' } };
    jira.user = 'owner';
    jira.users = { owner: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'DELETE_ISSUES', 'LINK_ISSUES'] } } };
    jira.bulkFails = jira.asUserFails = false;
    jira.log.length = 0;
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      now += ms;
      queueMicrotask(() => fn(...args));
    });
  });

  test('V4 a lost partial response is reconciled by slot and only confirmed missing slots are retried', async (t) => {
    let posts = 0;
    let firstId;
    intercept(t, 'asApp', async (path, options, next) => {
      if (!path.endsWith('/issue/bulk')) return next();
      posts++;
      const updates = JSON.parse(options.body).issueUpdates;
      if (posts > 1) {
        assert.equal(updates.length, 24);
        assert.ok(updates.every((u) => u.properties[0].value.ref !== 'D01'));
        return next();
      }
      const [first] = updates;
      const created = jira.createIssue('OPS', first.fields.summary, first.fields.labels);
      firstId = created.id;
      created.props['last-path'] = first.properties[0].value;
      throw new Error('The partial response was lost in transit');
    });
    await assert.rejects(seed, /did not confirm demo creation/);
    await assert.rejects(seed, /No second request/);
    assert.equal(storage.get('settings').pendingDemo.byRef.D01?.id, firstId);
    assert.equal(storage.get('settings').pendingDemo.inFlight.length, 24);
    assert.deepEqual((await service.setup()).settings.pendingDemo, { projectKey: 'OPS', recovered: 1, unconfirmed: 24 });
    await assert.rejects(store.withWriter(() => null), /Demo loading is in progress/);
    assert.equal(posts, 1);
    const result = await lifecycle.seed({ projectKey: 'OPS', recoverMissing: true });
    assert.deepEqual([result.count, result.adopted, jira.issues.size, posts], [25, 1, 25, 2]);
    assert.equal(storage.get('settings').demoRefs.D01, firstId);
    assert.equal(storage.get('settings').pendingDemo, undefined);
    await store.withWriter(() => null);
  });

  test('V5 an interrupted reset blocks mixed reads and keeps unrelated rows until a successful retry', async (t) => {
    await seed();
    const secondBatchId = storage.get('settings').demoIds[19];
    const firstBatchId = storage.get('settings').demoIds[0];
    const start = epoch + 6 * day;
    for (const id of [firstBatchId, secondBatchId]) {
      const item = storage.get(`chg:${id}`);
      await store.putChange({ ...item, start, end: start + 60 * minute });
    }
    const extra = jira.createIssue('OPS', 'Unrelated maintenance');
    await add(extra, start, ['san-b']);
    const original = kvs.batchSet.bind(kvs);
    const fault = t.mock.method(kvs, 'batchSet', (items) => {
      if (items.some(({ key }) => key === `stage:${secondBatchId}`)) throw new Error('second reset batch unavailable');
      return original(items);
    });
    await assert.rejects(lifecycle.resetDemo({ confirmDrops: 1 }), /second reset batch unavailable/);
    assert.equal((await service.setup()).settings.resetting, false);
    assert.ok(storage.has(`chg:${extra.id}`));
    const unchanged = await store.readState();
    assert.equal(unchanged.changes.length, 26);
    for (const id of [firstBatchId, secondBatchId]) assert.equal(unchanged.changes.find((c) => c.id === id).start, start);
    assert.equal((await service.board()).changes.length, 26);
    await store.withWriter(() => null);
    fault.mock.restore();
    const completed = await lifecycle.resetDemo({ confirmDrops: 1 });
    assert.equal(completed.untracked, 1);
    assert.equal(completed.settings.resetting, false);
    const snapshot = await store.readState();
    const byId = new Map(snapshot.changes.map((c) => [c.id, c]));
    assert.equal(byId.size, 25);
    assert.notEqual(byId.get(firstBatchId).start, start);
    assert.notEqual(byId.get(secondBatchId).start, start);
    assert.equal(byId.has(extra.id), false);
    assert.equal(snapshot.settings.seeded, true);
    assert.equal(snapshot.rolling, false);
  });

  test('V7 W7 a lost removal receipt stays unconfirmed when Jira can no longer show those items', async (t) => {
    await seed();
    const original = kvs.set.bind(kvs);
    let loseOnce = true;
    t.mock.method(kvs, 'set', (key, value, options) => {
      if (loseOnce && key === 'settings' && value.removal?.deleted) {
        loseOnce = false;
        throw new Error('removal receipt unavailable');
      }
      return original(key, value, options);
    });
    await assert.rejects(lifecycle.removeDemo({ deleteIssues: true }), /removal receipt unavailable/);
    const n = 25 - jira.issues.size;
    assert.equal(n, 5);
    const pending = (await service.setup()).settings.removal;
    assert.deepEqual([pending.remaining, pending.unconfirmed], [20, 5]);
    const retry = await lifecycle.removeDemo({ deleteIssues: true });
    assert.deepEqual([jira.issues.size, retry.remaining, retry.unconfirmed, retry.deleted, retry.done], [0, 0, 5, 20, false]);
    const left = await lifecycle.removeDemo({ deleteIssues: false });
    assert.deepEqual([left.unconfirmed, left.deleted, left.done], [5, 20, true]);
    assert.equal(jira.log.filter((r) => r.method === 'DELETE' && r.who === 'owner').length, 25);
    assert.equal((await service.setup()).settings.removal, null);
    assert.deepEqual(await store.pendingCleanup(), []);
  });

  test('V11 V12 maintenance passes the first 40 denied properties, counts retries and drains', async (t) => {
    await store.commitMap({ cis: [{ id: 'a' }], groups: [], services: [] }, { tz: 'UTC' }, []);
    const blocked = new Set();
    for (let i = 0; i < 45; i++) {
      const item = jira.createIssue('OPS', `Maintenance ${i}`);
      await add(item, epoch + day + i * minute, ['a']);
      if (i < 40) blocked.add(item.id);
    }
    let rejected = 0;
    intercept(t, 'asApp', async (path, options, next) => {
      const match = path.match(/\/issue\/(\d+)\/properties\/last-path$/);
      if (options.method === 'PUT' && match && blocked.has(match[1])) {
        rejected++;
        return json(403, { errorMessages: ['Unavailable'] });
      }
      return next();
    });
    t.mock.method(console, 'warn', () => {});
    const first = await service.boardMaintenance();
    assert.deepEqual([first.written, first.syncPending, first.syncRemaining], [0, true, 45]);
    const second = await service.boardMaintenance();
    assert.deepEqual([second.written, second.syncPending, second.syncRemaining], [5, true, 40]);
    const mirrorAttempts = jira.log.filter(({ method, path }) => method === 'PUT' && path.endsWith('/properties/last-path'));
    assert.ok(rejected >= 40 && rejected <= 75);
    assert.equal(mirrorAttempts.length, 5);
    assert.equal([...jira.issues.values()].filter((i) => i.props['last-path']).length, 5);
    blocked.clear();
    const last = await service.boardMaintenance();
    assert.deepEqual([last.written, last.syncPending, last.syncRemaining], [40, false, 0]);
  });

  test('V13 the collapsed lozenge projects the same week as the sidebar without persisting it', async (t) => {
    await seed();
    const oldWeek = storage.get('settings').saturday;
    const id = storage.get('settings').demoRefs.D01;
    const item = jira.issues.get(id);
    t.mock.method(Date, 'now', () => oldWeek + 3 * day);
    storage.set(`vrd:${id}`, { verdict: 'safe', revision: await store.getRevision(), validUntil: oldWeek + 8 * day });
    const before = await features.issueStatus(id);
    assert.equal(storage.get('settings').saturday, oldWeek);
    const view = await service.issueView({ issueId: id, issueKey: item.key }, { persist: true });
    const after = await features.issueStatus(id);
    assert.equal(before.status.value.label, 'Outage');
    assert.equal(view.status, 'red');
    assert.equal(after.status.value.label, 'Outage');
    assert.ok(storage.get('settings').saturday > oldWeek);
  });
});
