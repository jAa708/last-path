import assert from 'node:assert/strict';
import { describe, beforeEach, test } from 'node:test';
import './backend/register.mjs';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const store = await import('../src/backend/store.js');
const state = await import('../src/backend/demoState.js');
const svc = await import('../src/backend/service.js');
const jira = await import('../src/backend/jira.js');
const { adminHandler } = await import('../src/index.js');
const J = globalThis.__jira;
const KV = globalThis.__kvs;
const DAY = 86400_000;
const start = Date.UTC(2027, 0, 6);
const seed = () => state.seed({ projectKey: 'OPS', tz: 'UTC' });
const bulkCalls = () => J.log.filter((r) => r.path.endsWith('/issue/bulk')).length;
const row = (id, at) => ({ id, key: `OPS-${id}`, summary: 'Extra work', start: at, end: at + 3600_000, cis: ['web-1'] });
const cleanupIds = () => [...KV.keys()].filter((key) => key.startsWith('cleanup:'));

function intercept(t, identity, route) {
  const get = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const real = get();
    return { requestJira: (path, options = {}) => route(path, options, () => real.requestJira(path, options)) };
  });
}

describe('durable demo operations and schedule revisions', () => {
  let now;
  beforeEach((t) => {
    KV.clear();
    J.issues.clear();
    J.user = 'owner';
    J.users = { owner: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'DELETE_ISSUES'] } } };
    J.projects = { OPS: { key: 'OPS', id: '1', name: 'Operations', projectTypeKey: 'software' } };
    J.counters = {};
    J.log = [];
    J.bulkFails = false;
    J.asUserFails = false;
    now = start;
    t.mock.method(Date, 'now', () => now);
    // Simulate the pacing delays without sleeping. Inject slow Jira responses separately where needed.
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      now += ms;
      queueMicrotask(() => fn(...args));
    });
  });

  test('X2 rechecks map replacement after the permission lookup', async (t) => {
    intercept(t, 'asUser', async (path, options, next) => {
      if (path.includes('projectKey=OPS')) await store.commitMap({ services: [{ id: 'existing' }], groups: [], cis: [] }, { tz: 'UTC', tzSet: true });
      return next();
    });
    await assert.rejects(seed, /confirm/);
    assert.equal(bulkCalls(), 0);
    assert.equal(KV.get('topology').services[0].id, 'existing');
  });

  test('X3 and U25 lost KVS receipt reuses marked Jira issues, never an unrelated same-title item', async (t) => {
    const other = J.createIssue('OPS', 'Patch pay-db-2 (database security update)', ['last-path-demo']);
    const set = kvs.set.bind(kvs);
    let failures = 2;
    t.mock.method(kvs, 'set', async (key, value, opts) => {
      if (failures && key === 'settings' && Object.keys(value.pendingDemo?.byRef || {}).length === 25) {
        failures--;
        throw new Error('receipt unavailable');
      }
      return set(key, value, opts);
    });
    await assert.rejects(seed, /receipt unavailable/);
    assert.equal(KV.has('topology'), false);
    assert.equal(KV.get('settings').pendingDemo.inFlight.length, 25);
    assert.equal((await seed()).adopted, 25);
    assert.equal(bulkCalls(), 1);
    assert.equal(J.issues.size, 26);
    assert.equal(KV.has(`chg:${other.id}`), false);
    for (const id of KV.get('settings').demoIds) {
      const issue = J.issues.get(id);
      assert.equal(issue.summary, KV.get(`chg:${id}`).summary);
      assert.doesNotMatch(JSON.stringify(issue.description), /issue property/);
    }
  });

  test('X2 and X3 confirmed metadata and create validation failures allow a clean retry', async (t) => {
    let fail = 'metadata';
    intercept(t, 'asApp', (path, opts, next) => {
      if (fail === 'metadata' && path.includes('/createmeta/')) return { ok: true, status: 200, text: async () => '{"issueTypes":[]}' };
      if (fail === 'validation' && path.endsWith('/issue/bulk')) return { ok: false, status: 400, text: async () => '{"errors":{"description":"Not available"}}' };
      return next();
    });
    await assert.rejects(seed, /no issue type/);
    assert.equal(KV.get('settings')?.pendingDemo, undefined);
    fail = 'validation';
    await assert.rejects(seed, /description/);
    assert.equal(KV.get('settings')?.pendingDemo, undefined);
    assert.equal(KV.has('schedule-writer'), false);
    fail = null;
    assert.equal((await seed()).count, 25);
  });

  test('X3 and X54 a failed second seed batch leaves the imported map and existing schedule visible until completion', async (t) => {
    const map = { cis: [{ id: 'web-1' }], groups: [], services: [{ id: 'shop', name: 'Shop', structure: 'ci:web-1' }] };
    const original = J.createIssue('OPS', 'Keep me');
    await store.commitMap(map, { mapSource: 'import', tz: 'UTC', tzSet: true });
    await store.putChange(row(original.id, now + DAY));
    let batches = 0;
    const set = kvs.batchSet.bind(kvs);
    t.mock.method(kvs, 'batchSet', (items) => {
      if (++batches === 2) throw new Error('interrupted staging');
      return set(items);
    });
    const load = () => state.seed({ projectKey: 'OPS', tz: 'Asia/Tokyo', confirmReplace: true });
    await assert.rejects(load, /interrupted staging/);
    assert.deepEqual((await store.readState()).topology, map);
    const partial = await svc.setup();
    assert.equal(partial.changeCount, 1);
    assert.equal(partial.settings.mapSource, 'import');
    assert.deepEqual(partial.settings.pendingDemo, { projectKey: 'OPS' });
    assert.equal((await load()).retained, 1);
    const completed = await svc.setup();
    assert.equal(completed.settings.mapSource, 'demo');
    assert.equal(completed.settings.tz, 'UTC');
    assert.equal(completed.changeCount, 26);
    assert.equal(bulkCalls(), 1);
    assert.equal(KV.has('demo:previous-map'), false);
    assert.ok(KV.has(`chg:${original.id}`));
  });

  test('X3 never reposts when an interrupted Jira response is not yet indexed', async (t) => {
    let indexed = false;
    intercept(t, 'asApp', async (path, opts, next) => {
      if (path.endsWith('/issue/bulk')) {
        assert.equal(KV.get('settings').pendingDemo.inFlight.length, 25);
        await next();
        throw new Error('response lost');
      }
      if (path.endsWith('/search/jql') && !indexed) return { ok: true, status: 200, text: async () => '{"issues":[],"isLast":true}' };
      return next();
    });
    await assert.rejects(seed, /response lost/);
    await assert.rejects(seed, /No second request/);
    indexed = true;
    assert.equal((await seed()).count, 25);
    assert.equal(bulkCalls(), 1);
  });

  test('V4 a request lost before creation allows an admin to replace all slots, with a fresh search', async (t) => {
    let posts = 0;
    intercept(t, 'asApp', (path, opts, next) => {
      if (path.endsWith('/issue/bulk') && ++posts === 1) throw new Error('disconnected before POST');
      return next();
    });
    await assert.rejects(seed, /disconnected/);
    await assert.rejects(seed, /No second request/);
    assert.equal(posts, 1);
    const result = await state.seed({ projectKey: 'OPS', recoverMissing: true });
    assert.deepEqual([posts, result.count, result.adopted, J.issues.size], [2, 25, 0, 25]);
    assert.equal(J.log.filter((r) => r.path.endsWith('/search/jql')).length, 2);
    assert.equal(KV.get('settings').pendingDemo, undefined);
  });

  test('V4 an incomplete bulk response and delayed indexing never silently duplicate or remap successes', async (t) => {
    let delayed = true;
    intercept(t, 'asApp', async (path, opts, next) => {
      const result = await next();
      if (path.endsWith('/issue/bulk')) {
        const { issues } = JSON.parse(await result.text());
        return { ok: true, status: 201, text: async () => JSON.stringify({
          issues: issues.slice(1, 3), errors: [{ failedElementNumber: 0 }],
        }) };
      }
      if (path.endsWith('/search/jql') && delayed) {
        const body = JSON.parse(await result.text());
        body.issues.splice(2);
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      }
      return result;
    });
    await assert.rejects(seed, /incomplete bulk/);
    await assert.rejects(seed, /No second request/);
    assert.equal(KV.get('settings').pendingDemo.inFlight.length, 23);
    delayed = false;
    assert.equal((await state.seed({ projectKey: 'OPS', recoverMissing: true })).adopted, 25);
    assert.equal(bulkCalls(), 1);
    for (const i of J.issues.values()) assert.equal(i.summary, KV.get(`chg:${i.id}`).summary);
  });

  test('V4 a bulk receipt reusing a tracked id cannot overwrite it or put it in the deletion list', async (t) => {
    const prior = J.createIssue('OPS', 'Keep this change');
    const original = row(prior.id, now + DAY);
    await store.putChange(original);
    intercept(t, 'asApp', async (path, options, next) => {
      const response = await next();
      if (!path.endsWith('/issue/bulk')) return response;
      const body = JSON.parse(await response.text());
      body.issues[0] = { id: prior.id, key: prior.key };
      return { ok: true, status: 201, text: async () => JSON.stringify(body) };
    });
    const load = () => state.seed({ projectKey: 'OPS', confirmReplace: true });
    await assert.rejects(load, /conflicting work item/i);
    const pending = KV.get('settings').pendingDemo;
    assert.deepEqual(pending.byRef, {});
    assert.equal(pending.inFlight.length, 25);
    assert.deepEqual((await store.readState()).changes, [original]);
    assert.equal((await load()).adopted, 25);
    assert.equal(bulkCalls(), 1);
    assert.ok(!KV.get('settings').demoIds.includes(prior.id));
    assert.deepEqual(await store.getChange(prior.id), original);
  });

  test('V4 a partial receipt cannot reuse an earlier slot, and duplicate reservations cannot be replayed', async (t) => {
    let first;
    let attempts = 0;
    intercept(t, 'asApp', (path, options, next) => {
      if (!path.endsWith('/issue/bulk')) return next();
      attempts++;
      const { issueUpdates } = JSON.parse(options.body);
      first ||= J.createIssue('OPS', issueUpdates[0].fields.summary);
      return { ok: true, status: 201, text: async () => JSON.stringify({
        issues: [{ id: first.id, key: first.key }],
        errors: issueUpdates.slice(1).map((_, index) => ({ failedElementNumber: index + 1 })),
      }) };
    });
    await assert.rejects(seed, /Created 1 of 25/);
    await assert.rejects(seed, /conflicting work item/i);
    const pending = KV.get('settings').pendingDemo;
    assert.deepEqual(pending.byRef, { D01: { id: first.id, key: first.key } });
    assert.equal(pending.inFlight.length, 24);
    pending.inFlight[1] = pending.inFlight[0];
    await assert.rejects(state.seed({ projectKey: 'OPS', recoverMissing: true }), /conflicting demo slots/i);
    assert.equal(attempts, 2);
    const cancelled = await state.seed({ projectKey: 'OPS', cancelPending: true });
    assert.deepEqual([cancelled.created, cancelled.unconfirmed], [1, 24]);
    assert.ok(J.issues.has(first.id));
  });

  test('V4 a conflicting slot blocks replacement but cancellation keeps the existing map and tracked rows', async (t) => {
    const map = { cis: [{ id: 'web-1' }], services: [], groups: [] };
    const prior = J.createIssue('OPS', 'Original change');
    const old = row(prior.id, now + DAY);
    await store.commitMap(map, { tz: 'UTC', mapSource: 'import' });
    await store.putChange(old);
    intercept(t, 'asApp', async (path, opts, next) => {
      if (!path.endsWith('/issue/bulk')) return next();
      await next();
      const [slot] = JSON.parse(opts.body).issueUpdates;
      const duplicate = J.createIssue('OPS', slot.fields.summary, slot.fields.labels);
      duplicate.props['last-path'] = slot.properties[0].value;
      throw new Error('lost reply');
    });
    await assert.rejects(state.seed({ projectKey: 'OPS', confirmReplace: true }), /lost reply/);
    await assert.rejects(state.seed({ projectKey: 'OPS', recoverMissing: true }), /conflicting demo markers/);
    assert.equal(bulkCalls(), 1);
    J.users.owner.perms.OPS = [];
    const cancelled = await state.seed({ projectKey: 'OPS', cancelPending: true });
    assert.deepEqual(cancelled, { cancelled: true, retained: 1, created: 24, unconfirmed: 1 });
    const snapshot = await store.readState();
    assert.equal(snapshot.settings.pendingDemo, undefined);
    assert.deepEqual(snapshot.topology, map);
    assert.deepEqual(snapshot.changes, [old]);
    assert.equal(J.issues.size, 27);
    await store.withWriter(() => null);
  });

  test('V4 cancelling staged demo batches rolls storage back without deleting Jira work', async (t) => {
    const map = { cis: [{ id: 'web-1' }], services: [], groups: [] };
    await store.commitMap(map, { tz: 'UTC', mapSource: 'import' });
    const prior = row(J.createIssue('OPS', 'Original change').id, now + DAY);
    await store.putChange(prior);
    const set = kvs.batchSet.bind(kvs);
    let batches = 0;
    t.mock.method(kvs, 'batchSet', (items) => {
      if (++batches === 2) throw new Error('storage outage');
      return set(items);
    });
    await assert.rejects(state.seed({ projectKey: 'OPS', confirmReplace: true }), /storage outage/);
    assert.deepEqual(await state.seed({ projectKey: 'OPS', cancelPending: true }),
      { cancelled: true, retained: 1, created: 25, unconfirmed: 0 });
    const snapshot = await store.readState();
    assert.deepEqual(snapshot.topology, map);
    assert.deepEqual(snapshot.changes, [prior]);
    assert.equal(KV.has('demo:previous-map'), false);
    assert.equal(J.issues.size, 26);
    assert.equal(J.log.filter((r) => r.method === 'DELETE').length, 0);
  });

  test('X46 preflight rejects excess work before creating anything and retains exactly 225 existing rows at capacity', async () => {
    let last;
    for (let n = 1; n <= 226; n++) {
      last = J.createIssue('OPS', 'Keep me').id;
      KV.set(`chg:${last}`, row(last, now + DAY));
    }
    const load = () => state.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
    await assert.rejects(load, /keeps 226 existing changes and adds 25.*250/);
    assert.equal(bulkCalls(), 0);
    KV.delete(`chg:${last}`);
    assert.equal((await load()).retained, 225);
    assert.equal((await store.listChanges()).length, 250);
  });

  test('X2 and X33 exactly one contender can reclaim a writer that expired before KVS removed the key', async () => {
    KV.set('schedule-writer', { at: now - 100_000, until: now - 10_000 });
    const claim = () => store.claim('schedule-writer', { value: 90, unit: 'SECONDS' });
    const owners = await Promise.all([claim(), claim(), claim()]);
    assert.equal(owners.filter(Boolean).length, 1);
    assert.equal(await claim(), false);
  });

  test('J9 a saved pre-upgrade freeze is renamed on read without modifying KVS', async () => {
    KV.set('windows', [{ id: 'f-qe', type: 'freeze', name: 'Quarter-end freeze', start: now, end: now + DAY }]);
    assert.equal((await svc.setup()).windows[0].name, 'Change freeze');
    assert.equal(KV.get('windows')[0].name, 'Quarter-end freeze');
  });

  test('X5 and L9 strict change reads serve committed edits and removals even with a stale prefix page', async (t) => {
    const before = row('11', now + DAY);
    const after = row('11', now + 2 * DAY);
    await store.withWriter(() => store.putChange(before));
    const a = await store.readState();
    await store.withWriter(() => store.putChange(after));
    const query = kvs.query.bind(kvs);
    t.mock.method(kvs, 'query', () => {
      const q = query();
      q.getMany = async () => ({ results: [{ key: 'chg:11', value: before }] });
      return q;
    });
    const b = await store.readState();
    assert.deepEqual(b.changes, [after]);
    await store.withWriter(() => store.deleteChange('11'));
    const c = await store.readState();
    assert.deepEqual(c.changes, []);
    assert.ok(a.revision < b.revision && b.revision < c.revision);
  });

  test('X10 unreadable scheduled demo items retain their row and reference for the next reset', async (t) => {
    await seed();
    const id = KV.get('settings').demoIds[0];
    const ref = KV.get(`chg:${id}`).ref;
    let hidden = true;
    intercept(t, 'asApp', async (path, opts, next) => {
      if (!hidden || !path.endsWith('/issue/bulkfetch')) return next();
      const body = JSON.parse(await (await next()).text());
      body.issues = body.issues.filter((i) => i.id !== id);
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    });
    const result = await state.resetDemo();
    assert.equal(result.unreadableDemo, 1);
    assert.equal(result.missingDemo, 0);
    assert.match(result.warning, /Last Path cannot read it/);
    assert.equal(KV.get('settings').demoRefs[ref], id);
    assert.ok(KV.has(`chg:${id}`));
    hidden = false;
    assert.equal((await state.resetDemo()).unreadableDemo, 0);
  });

  test('W1 reset checks the latest drop count under the writer and the admin resolver forwards confirmation', async (t) => {
    assert.equal((await svc.setup()).settings.resetDrops, 0);
    await seed();
    const [one, two] = KV.get('settings').demoIds;
    await store.deleteChanges([one, two]);
    // Re-adding a demo issue from the sidebar no longer marks the row as demo, but reset restores its slot.
    await store.putChange({ ...row(one, now + DAY), demo: false });
    const first = J.createIssue('OPS', 'Added work').id;
    await store.putChange(row(first, now + DAY));
    const setup = (await adminHandler.setup({})).data;
    assert.deepEqual([setup.changeCount, setup.settings.resetDrops], [25, 1]);
    const { id: groupId, k } = setup.groups[0];
    const edited = await adminHandler.setGroupK({ payload: { groupId, k } });
    assert.equal(edited.data.settings.resetDrops, 1);

    const second = J.createIssue('OPS', 'Added after preview').id;
    await store.putChange(row(second, now + DAY));
    t.mock.method(console, 'error', () => {});
    const stale = await adminHandler.reset({ payload: { confirmDrops: edited.data.settings.resetDrops } });
    assert.deepEqual(stale, { ok: false, error: 'The schedule changed: 2 added changes would be taken off. Confirm again.' });
    const latest = await svc.setup();
    assert.deepEqual([latest.changeCount, latest.settings.resetDrops], [26, 2]);
    assert.equal((await store.getSettings()).resetting, undefined);
    const reset = await adminHandler.reset({ payload: { confirmDrops: latest.settings.resetDrops } });
    assert.deepEqual([reset.ok, reset.data.untracked, reset.data.settings.resetDrops], [true, 2, 0]);
    for (const id of [one, two]) assert.equal((await store.getChange(id)).demo, true);
    for (const id of [first, second]) assert.equal(await store.getChange(id), undefined);
  });

  test('V5 reset preserves every extra row through a failed final commit and defers physical cleanup safely', async (t) => {
    await seed();
    const extras = [];
    for (let i = 0; i < 30; i++) {
      const id = J.createIssue('OPS', 'Extra work').id;
      extras.push(id);
      await store.putChange(row(id, now + 2 * DAY));
    }
    const transaction = kvs.transact.bind(kvs);
    let blockCommit = true;
    t.mock.method(kvs, 'transact', () => {
      const tx = transaction();
      if (blockCommit && KV.get('settings').resetting) tx.execute = async () => { throw new Error('publication failed'); };
      return tx;
    });
    await assert.rejects(state.resetDemo({ confirmDrops: 30 }), /publication failed/);
    for (const id of extras) assert.ok(KV.has('chg:' + id));
    const status = await svc.setup();
    assert.deepEqual([status.changeCount, status.settings.seeded, status.settings.resetting], [55, false, true]);
    assert.equal(status.settings.resetDrops, 30);
    await assert.rejects(state.resetDemo(), /30 added changes/);
    await assert.rejects(store.listChanges(), /updating/);
    await assert.rejects(store.getChange(extras[0]), /updating/);
    await assert.rejects(state.removeDemo({ deleteIssues: true }), /updating/);
    blockCommit = false;
    J.bulkFails = true; // Recovery must use the already checked target.
    t.mock.method(console, 'warn', () => {});
    const fault = t.mock.method(kvs, 'batchDelete', () => { throw new Error('cleanup offline'); });
    const result = await state.resetDemo({ confirmDrops: status.settings.resetDrops });
    assert.deepEqual([result.untracked, result.changeCount, result.settings.resetting], [30, 25, false]);
    assert.equal(result.settings.resetDrops, 0);
    assert.equal((await store.readState()).changes.length, 25);
    assert.equal(await store.getChange(extras[0]), undefined);
    assert.ok(KV.has('chg:' + extras[0]));
    fault.mock.restore();
    await store.withWriter(() => store.putChange(row(extras[0], now + 3 * DAY)));
    assert.equal((await store.listChanges()).length, 26);
    for (const id of extras.slice(1)) assert.equal(KV.has('chg:' + id), false);
    assert.equal((await store.getChange(extras[0])).start, now + 3 * DAY);
  });

  test('X9 and L2 denied Jira deletions keep demo ids for retry and clear properties now', async () => {
    await seed();
    J.users.owner.perms.OPS.pop();
    const partial = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([partial.done, partial.notDeleted, partial.remaining], [false, 25, 25]);
    assert.ok([...J.issues.values()].every((i) => !i.props['last-path']));
    J.users.owner.perms.OPS.push('DELETE_ISSUES');
    const retry = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([retry.done, retry.deleted, retry.remaining], [true, 25, 0]);
    assert.equal(J.issues.size, 0);
  });

  test('X38 and L2 slow DELETE budget leaves public progress and only retries outstanding ids', async (t) => {
    await seed();
    const calls = [];
    intercept(t, 'asUser', (path, opts, next) => {
      if (opts.method === 'DELETE') { calls.push(path); now += 1800; }
      return next();
    });
    let progress = await state.removeDemo({ deleteIssues: true });
    assert.ok(progress.remaining > 0 && progress.remaining < 25);
    assert.equal(progress.remaining, J.issues.size);
    assert.equal(KV.get('settings').seeded, false);
    assert.equal((await store.listChanges()).length, 0);
    const status = (await svc.setup()).settings;
    assert.equal(status.seeded, false);
    assert.equal(status.removal.remaining, progress.remaining);
    assert.equal('issueIds' in status.removal, false);
    await assert.rejects(() => store.withWriter(() => store.putChange(row('1', now))), /removal is in progress/);
    for (let n = 0; n < 5 && !progress.done; n++) progress = await state.removeDemo({ deleteIssues: true });
    assert.equal(progress.done, true);
    assert.equal(progress.deleted, 25);
    assert.equal(new Set(calls).size, calls.length);
    assert.equal(J.issues.size, 0);
  });

  test('W7 a masked 404 cannot confirm deletion or authorize another DELETE on Continue', async (t) => {
    const { id } = J.createIssue('OPS', 'Hidden from app');
    await store.setSettings({ seeded: true, demoIds: [id], tz: 'UTC' });
    let deletes = 0, reads = 0;
    intercept(t, 'asUser', (path, opts, next) => {
      if (opts.method !== 'DELETE') return next();
      deletes++;
      throw new Error('reply lost');
    });
    intercept(t, 'asApp', (path, opts, next) => {
      if (!path.includes('/issue/' + id + '?')) return next();
      reads++;
      return { ok: false, status: 404, text: async () => '{}' };
    });
    for (let i = 0; i < 3; i++) {
      const result = await state.removeDemo({ deleteIssues: true });
      assert.deepEqual([result.done, result.deleted, result.remaining, result.unconfirmed], [false, 0, 0, 1]);
      assert.deepEqual([deletes, reads], [1, i]);
      assert.ok(J.issues.has(id));
      assert.deepEqual(await store.pendingCleanup(), [id]);
      assert.equal((await svc.setup()).settings.removal.unconfirmed, 1);
    }
    const left = await state.removeDemo({ deleteIssues: false });
    assert.deepEqual([left.done, left.deleted, left.notDeleted, left.unconfirmed], [true, 0, 0, 1]);
    assert.deepEqual([deletes, reads], [1, 2]);
    assert.deepEqual(await store.pendingCleanup(), [id]);
  });

  for (const status of [202, 207]) test(`W7 DELETE ${status} is not a confirmed deletion`, async (t) => {
    const { id } = J.createIssue('OPS', 'Not deleted yet');
    await store.setSettings({ seeded: true, demoIds: [id], tz: 'UTC' });
    intercept(t, 'asUser', (path, opts, next) => opts.method === 'DELETE'
      ? { ok: true, status, text: async () => '{"errors":["Deletion not confirmed"]}' } : next());
    const pending = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([pending.done, pending.deleted, pending.unconfirmed], [false, 0, 1]);
    assert.ok(J.issues.has(id));
  });

  test('V7 W7 retry checks both sides of a lost DELETE and counts confirmed refusals separately', async (t) => {
    const ids = ['reply lost', 'not sent', 'denied'].map((name) => J.createIssue('OPS', name).id);
    await store.setSettings({ seeded: true, demoIds: ids, tz: 'UTC' });
    let first = true;
    intercept(t, 'asUser', async (path, opts, next) => {
      if (first && opts.method === 'DELETE') {
        if (path.endsWith(ids[0])) await next();
        if (path.endsWith(ids[2])) return { ok: false, status: 403, text: async () => '{}' };
        throw new Error('connection interrupted');
      }
      return next();
    });
    const progress = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([progress.done, progress.deleted, progress.notDeleted, progress.remaining, progress.unconfirmed],
      [false, 0, 1, 1, 2]);
    first = false;
    const result = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([result.done, result.deleted, result.notDeleted, result.remaining, result.unconfirmed],
      [false, 2, 0, 0, 1]);
    assert.deepEqual(await store.pendingCleanup(), [ids[0]]);
    assert.equal(J.issues.size, 0);
    const calls = J.log.filter((r) => r.method === 'DELETE' && r.who === 'owner');
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map((r) => r.path)).size, 3);
  });

  test('V7 Leave can complete after an unconfirmed deletion without claiming success or refusal', async (t) => {
    const { id } = J.createIssue('OPS', 'Hidden from caller');
    await store.setSettings({ seeded: true, demoIds: [id], tz: 'UTC' });
    J.users.owner.perms.OPS = [];
    const pending = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([pending.done, pending.unconfirmed, pending.deleted], [false, 1, 0]);
    intercept(t, 'asApp', (path, opts, next) => {
      if (path.includes('/issue/' + id + '?')) throw new Error('read unavailable');
      return next();
    });
    const result = await state.removeDemo({ deleteIssues: false });
    assert.deepEqual([result.done, result.remaining, result.deleted, result.notDeleted, result.unconfirmed],
      [true, 0, 0, 0, 1]);
    assert.ok(J.issues.has(id));
    assert.equal((await svc.setup()).settings.removal, null);
  });

  test('V7 V10 Leave stops deletion even when a confirmation read would overrun every deadline', async (t) => {
    const ids = ['unknown', 'denied'].map((name) => J.createIssue('OPS', name).id);
    await store.setSettings({ seeded: true, demoIds: ids, tz: 'UTC' });
    let deletes = 0;
    intercept(t, 'asUser', (path, opts, next) => {
      if (opts.method !== 'DELETE') return next();
      deletes++;
      if (path.endsWith(ids[0])) throw new Error('lost response');
      return { ok: false, status: 403, text: async () => '{}' };
    });
    const first = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([first.done, first.remaining, first.unconfirmed], [false, 1, 1]);
    let reads = 0;
    intercept(t, 'asApp', (path, opts, next) => {
      if (path.includes('/issue/' + ids[0] + '?')) { reads++; now += 30_000; }
      return next();
    });
    const left = await state.removeDemo({ deleteIssues: false });
    assert.deepEqual([left.done, left.deleteIssues, left.remaining, left.unconfirmed, left.notDeleted, left.deleted],
      [true, false, 0, 1, 1, 0]);
    assert.deepEqual([reads, deletes, J.issues.size], [0, 2, 2]);
    assert.equal((await svc.setup()).settings.removal, null);
    await store.withWriter(() => null);
  });

  test('V7 V10 a slow confirmation cannot starve other work on Continue', async (t) => {
    const ids = Array.from({ length: 10 }, (_, i) => J.createIssue('OPS', 'Demo ' + i).id);
    await store.setSettings({ seeded: true, demoIds: ids, tz: 'UTC' });
    let initial = true;
    intercept(t, 'asUser', (path, opts, next) => {
      if (initial && opts.method === 'DELETE') {
        if (path.endsWith(ids[0])) throw new Error('connection interrupted');
        return { ok: false, status: 403, text: async () => '{}' };
      }
      return next();
    });
    const first = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([first.remaining, first.unconfirmed], [9, 1]);
    initial = false;
    let slow = true;
    intercept(t, 'asApp', (path, opts, next) => {
      if (slow && path.includes('/issue/' + ids[0] + '?')) now += 15_000;
      return next();
    });
    const second = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([second.deleted, second.remaining, second.unconfirmed, second.done], [9, 0, 1, false]);
    assert.deepEqual([...J.issues.keys()], [ids[0]]);
    slow = false;
    const final = await state.removeDemo({ deleteIssues: true });
    assert.deepEqual([final.deleted, final.remaining, final.unconfirmed, final.done], [10, 0, 0, true]);
  });

  test('V10 a hung transport or response body cannot outlive the Jira wait budget', async (t) => {
    const signals = [];
    intercept(t, 'asUser', (_path, opts) => {
      signals.push(opts.signal);
      const hung = new Promise(() => {});
      return signals.length === 1 ? hung : { ok: true, status: 204, text: () => hung };
    });
    // The fake wall clock stays still. Both requests must settle via the actual deadline timer.
    await Promise.all(['1001', '1002'].map((id) => assert.rejects(jira.deleteIssue(id, now + 300),
      (e) => e.ambiguous === true && !e.deferred)));
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
  });

  test('X38 and L2 property-only removal resumes without deleting user work items', async () => {
    for (let i = 0; i < 120; i++) {
      const item = J.createIssue('OPS', 'My work');
      item.props['last-path'] = { verdict: 'safe' };
      KV.set(`chg:${item.id}`, row(item.id, now + DAY));
    }
    const partial = await state.removeDemo({ deleteIssues: false });
    assert.equal(partial.done, false);
    assert.equal(partial.remaining, [...J.issues.values()].filter((i) => i.props['last-path']).length);
    assert.equal((await svc.setup()).settings.removal.remaining, partial.remaining);
    const final = await state.removeDemo({ deleteIssues: false });
    assert.equal(final.done, true);
    assert.equal(J.issues.size, 120);
    assert.ok([...J.issues.values()].every((i) => !i.props['last-path']));
    assert.equal(cleanupIds().length, 0);
  });

  test('X38 expiration of 250 changes queues cleanup without delaying the board for Jira writes', async () => {
    for (let n = 0; n < 250; n++) {
      const item = J.createIssue('OPS', 'Expired');
      item.props['last-path'] = { verdict: 'safe' };
      KV.set(`chg:${item.id}`, row(item.id, now - 20 * DAY));
    }
    const result = await state.housekeeping(await store.readState());
    assert.equal(result.changes.length, 0);
    assert.equal((await store.listChanges()).length, 0);
    assert.equal(J.log.filter((r) => r.method === 'DELETE').length, 0);
    assert.equal(cleanupIds().length, 250);
    assert.equal(await state.cleanupProperties({ limit: 7 }), 243);
    assert.equal(cleanupIds().length, 243);
  });

  test('X12 a failed confirmation read never deletes a live property and a re-added change cancels stale cleanup', async (t) => {
    const issue = J.createIssue('OPS', 'Restore me');
    issue.props['last-path'] = { verdict: 'safe' };
    await state.markCleanup([issue.id]);
    const get = kvs.get.bind(kvs);
    const method = t.mock.method(kvs, 'get', (key) => {
      if (key === `chg:${issue.id}`) throw new Error('confirmation unavailable');
      return get(key);
    });
    assert.equal(await state.cleanupProperties(), 1);
    method.mock.restore();
    await store.withWriter(() => store.putChange(row(issue.id, now + DAY)));
    assert.equal(await state.cleanupProperties(), 0);
    assert.ok(issue.props['last-path']);
    assert.equal(J.log.filter((r) => r.method === 'DELETE').length, 0);
  });

  test('X12 failed removal property cleanup survives removal completion and retries', async (t) => {
    const issue = J.createIssue('OPS', 'Tracked');
    issue.props['last-path'] = { verdict: 'safe' };
    await store.withWriter(() => store.putChange(row(issue.id, now + DAY)));
    await store.putVerdict(issue.id, { verdict: 'safe' });
    let fail = true;
    intercept(t, 'asApp', (path, opts, next) => {
      if (fail && opts.method === 'DELETE') { fail = false; throw new Error('temporary Jira issue'); }
      return next();
    });
    await state.removeDemo({ deleteIssues: false });
    assert.equal(cleanupIds().length, 1);
    assert.equal(await state.cleanupProperties(), 0);
    assert.equal(KV.has(`vrd:${issue.id}`), false);
    assert.equal('last-path' in issue.props, false);
  });

  test('X12 stale hidden work does not starve later readable property cleanup', async () => {
    for (let n = 1; n <= 45; n++) await store.putVerdict(String(n), { verdict: 'safe' });
    const readable = J.createIssue('OPS', 'Visible now');
    readable.props['last-path'] = { verdict: 'safe' };
    await store.putVerdict(readable.id, { verdict: 'safe' });
    // Keep the unreadable ids lexicographically before the visible stale record.
    const stale = [...Array.from({ length: 45 }, (_, i) => String(i + 1)), readable.id];
    for (let i = 0; i < 3; i++) {
      await state.markStale(stale, 40, now + 10_000);
      await state.cleanupProperties({ limit: 40 });
      now += 1000;
    }
    assert.equal('last-path' in readable.props, false);
    assert.equal(cleanupIds().length, 45);
  });

  test('X32 and L14 interrupted rollover projects the whole target week, then setup and the sidebar refresh all properties', async (t) => {
    await seed();
    const original = await store.readState();
    now = original.settings.saturday + 2 * DAY;
    let batches = 0;
    const set = kvs.batchSet.bind(kvs);
    t.mock.method(kvs, 'batchSet', async (items) => {
      if (++batches === 2) throw new Error('interrupted rollover');
      return set(items);
    });
    await assert.rejects(() => state.keepDemoFresh(original), /interrupted rollover/);
    const pending = await store.readState();
    assert.equal(pending.rolling, true);
    for (const c of pending.changes) assert.equal(c.start, original.changes.find((x) => x.id === c.id).start + 7 * DAY);
    await svc.setup();
    const verify = async (week) => {
      const view = await store.readState();
      assert.equal(view.rolling, false);
      assert.equal(view.settings.saturday, original.settings.saturday + week * 7 * DAY);
      for (const c of view.changes) {
        assert.equal(c.weekOf, view.settings.saturday);
        const value = J.issues.get(c.id).props['last-path'];
        assert.equal(Date.parse(value.startIso), c.start);
        assert.ok(value.verdict);
      }
    };
    await verify(1);
    now += 7 * DAY;
    const item = original.changes[0];
    await svc.issueView({ issueKey: item.key, issueId: item.id }, { persist: true });
    await verify(2);
  });
});
