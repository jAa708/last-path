import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import '../backend/register.mjs';

const { default: api } = await import('@forge/api');
const store = await import('../../src/backend/store.js');
const service = await import('../../src/backend/service.js');
const features = await import('../../src/backend/features.js');
const lifecycle = await import('../../src/backend/demoState.js');
const { __jira: jira, __kvs: storage } = globalThis;

const epoch = Date.UTC(2027, 0, 6);
const minute = 60_000;
const owner = { accountId: 'reviewer' };
const subject = (issue) => ({ issueId: issue.id, issueKey: issue.key });
const response = (status, body) => ({ status, ok: status < 300, text: async () => JSON.stringify(body) });

function intercept(t, identity, handler) {
  const getAgent = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const agent = getAgent();
    return { requestJira: (path, options) => handler(path, options, () => agent.requestJira(path, options)) };
  });
}

async function track(cis) {
  const issue = jira.createIssue('OPS', `Maintenance ${cis.join(' and ')}`);
  await store.putChange({ id: issue.id, key: issue.key, summary: issue.summary, cis,
    start: epoch + 60 * minute, end: epoch + 120 * minute });
  return issue;
}

async function map(structure) {
  await store.commitMap({ cis: ['a', 'b', 'c', 'd'].map((id) => ({ id })), groups: [],
    services: [{ id: 'shop', name: 'Shop', structure, costPerHour: 600 }] }, { tz: 'UTC' },
  [{ id: 'night', name: 'Night', start: epoch, end: epoch + 240 * minute, type: 'maintenance' }]);
}

// Server regressions and unchanged evidence for the separate screen review. All Jira calls are local.
describe('Round 3c workflow evidence', () => {
  beforeEach((t) => {
    storage.clear();
    jira.issues.clear();
    jira.counters = {};
    jira.projects = { OPS: { key: 'OPS', id: '1', name: 'Operations', projectTypeKey: 'software' } };
    jira.user = owner.accountId;
    jira.users = { reviewer: { admin: true, perms: { OPS: [
      'BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'DELETE_ISSUES', 'LINK_ISSUES',
    ] } } };
    jira.bulkFails = jira.asUserFails = false;
    jira.log.length = 0;
    t.mock.method(Date, 'now', () => epoch);
    t.mock.method(globalThis, 'setTimeout', (fn, _delay, ...args) => queueMicrotask(() => fn(...args)));
  });

  test('W1 reset requires the actual added row count even when the schedule still has 25 rows', async () => {
    await lifecycle.seed({ projectKey: 'OPS', tz: 'UTC' });
    const item = jira.issues.get((await store.getSettings()).demoIds[0]);
    assert.equal((await service.removeChange(subject(item))).committed, true);
    const custom = await track(['san-b']);

    const setup = await service.setup();
    assert.equal(setup.settings.mapSource, 'demo');
    assert.equal(setup.changeCount, 25);
    assert.equal(setup.settings.resetDrops, 1);
    const revision = await store.getRevision();
    for (const confirmDrops of [undefined, 0, true, '1', 2]) {
      await assert.rejects(lifecycle.resetDemo({ confirmDrops }), {
        message: 'The schedule changed: 1 added change would be taken off. Confirm again.',
      });
      assert.equal(await store.getRevision(), revision);
      assert.ok(await store.getChange(custom.id));
      assert.equal(await store.getChange(item.id), undefined);
    }
    const confirmed = await lifecycle.resetDemo({ confirmDrops: setup.settings.resetDrops });
    assert.equal(confirmed.untracked, 1);
    assert.equal(confirmed.settings.resetDrops, 0);
    assert.equal(await store.getChange(custom.id), undefined);
    assert.ok(jira.issues.has(custom.id));
    assert.ok(await store.getChange(item.id));
  });

  test('Leave completes with an unconfirmed deletion and no known remaining work', async (t) => {
    const demo = jira.createIssue('OPS', 'Demo job', ['last-path-demo']);
    await store.setSettings({ seeded: true, tz: 'UTC', demoIds: [demo.id] });
    intercept(t, 'asUser', (path, options, next) => {
      if (options.method === 'DELETE' && path.endsWith(`/issue/${demo.id}`)) throw new Error('Receipt unavailable');
      return next();
    });
    const progress = await lifecycle.removeDemo({ deleteIssues: true });
    assert.deepEqual([progress.done, progress.remaining, progress.unconfirmed], [false, 0, 1]);
    const left = await lifecycle.removeDemo({ deleteIssues: false });
    assert.deepEqual([left.done, left.remaining, left.unconfirmed, left.deleted], [true, 0, 1, 0]);
  });

  test('banner inputs allow zero unchecked rows with incomplete coverage', async () => {
    await map('ci:a');
    await track(['a', 'no-longer-mapped']);
    const result = await service.board();
    assert.deepEqual([result.totals.collisions, result.totals.unchecked, result.totals.notFullyChecked], [0, 0, 1]);
    assert.equal(result.changes[0].status, 'planned');
    assert.equal(result.windows[0].totals.notFullyChecked, 1);
  });

  test('covered joint causes have red rows and zero ordinary collisions', async () => {
    await map({ all: ['ci:c', { k: 1, of: ['ci:a', 'ci:b'] }] });
    await track(['a']);
    await track(['b']);
    await track(['c']);
    const result = await service.board();
    assert.deepEqual([result.totals.collisions, result.totals.coveredCollisions, result.totals.alone], [0, 1, 1]);
    assert.equal(result.changes.filter((row) => row.status === 'red').length, 2);
    assert.equal(result.windows[0].coveredCollisions[0].costAtRisk, 0);
  });

  test('W10 — two service-specific run-up owners retain their own minutes without a standalone exposure', async () => {
    await store.commitMap({
      cis: [...'abcd'].map((id) => ({ id })), groups: [],
      services: [
        { id: 'one', name: 'One', structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:c'] } },
        { id: 'two', name: 'Two', structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:d'] } },
      ],
    }, { tz: 'UTC' }, [{ id: 'night', name: 'Night', start: epoch, end: epoch + 240 * minute, type: 'maintenance' }]);
    const a = await track(['a']);
    const b = await track(['b']);
    const c = await track(['c']);
    const d = await track(['d']);
    await store.putChange({ ...await store.getChange(c.id), end: epoch + 70 * minute });
    await store.putChange({ ...await store.getChange(d.id), start: epoch + 105 * minute });

    const result = await service.board();
    const [window] = result.windows;
    assert.deepEqual([result.totals.collisions, result.totals.exposures], [2, 0]);
    assert.deepEqual([window.totals.collisions, window.totals.exposures], [2, 0]);
    assert.deepEqual(window.exposures, []);
    // One has no spare from 100 to 150. Two has no spare from 60 to 105.
    for (const [name, minutes] of [['One', 50], ['Two', 45]]) {
      const card = window.collisions.find((event) => event.services[0].name === name);
      assert.deepEqual(card.runUps, [{
        changes: [a.key, b.key], services: [{ name, minutes, alternatives: [[a.key, b.key]], alternativesComplete: true }],
        text: `${a.key} + ${b.key} · ${name} with no spare for ${minutes} min`,
      }]);
    }
  });

  test('W8 the sidebar title does not join alternative partners when one set is hidden', async () => {
    await map({ k: 1, of: ['ci:a', 'ci:b'] });
    const a = await track(['a']);
    const b1 = await track(['b']);
    const b2 = await track(['b']);
    b2.security = true;

    const [card] = (await service.issueView(subject(a))).collisions;
    assert.deepEqual(card.partnerSets, [[b1.key]]);
    assert.deepEqual(card.services[0].alternatives, [[a.key, b1.key], [a.key, 'a work item you cannot see']]);
    const panel = readFileSync(new URL('../../src/frontend/panel.jsx', import.meta.url), 'utf8');
    const titleCode = panel.slice(panel.indexOf('const others ='), panel.indexOf('const goesDown ='));
    const title = runInNewContext(`${titleCode}\npartnersTitle(card, key)`, { card, key: a.key });
    assert.equal(title, 'with one of several other changes');
  });

  test('W4 a CAB create that returned 503 after a commit blocks a duplicate retry', async (t) => {
    await map('ci:a');
    await track(['a']);
    let first = true;
    intercept(t, 'asApp', async (path, options, next) => {
      if (first && options.method === 'POST' && path.endsWith('/rest/api/3/issue')) {
        first = false;
        await next();
        return response(503, { errorMessages: ['Reply unavailable'] });
      }
      return next();
    });
    await assert.rejects(() => features.cabPack(owner), /did not confirm creation.*Check the project.*before trying again/);
    assert.equal(storage.has(`cabpack:${owner.accountId}`), true);
    await assert.rejects(() => features.cabPack(owner), /Check Jira/);
    assert.equal([...jira.issues.values()].filter((issue) => issue.labels.includes('last-path-cab-pack')).length, 1);
  });

  test('the empty board can have unfinished Jira cleanup', async (t) => {
    const item = jira.createIssue('OPS', 'Previously tracked job');
    await store.queueCleanup([item.id]);
    intercept(t, 'asApp', (path, options, next) => {
      if (options.method === 'DELETE' && path.endsWith('/properties/last-path')) return response(503, {});
      return next();
    });
    const board = await service.board({ persist: true });
    assert.equal(board.empty, true);
    assert.equal(board.maintenancePending, true);
    const work = await service.boardMaintenance();
    assert.deepEqual([work.syncPending, work.syncRemaining], [true, 1]);
    assert.deepEqual([work.factsFailed, work.syncFailed], [false, true]);
  });
});
