// Regression checks for the last blind reading, using the offline Jira and KVS adapters.
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import '../backend/register.mjs';

const store = await import('../../src/backend/store.js');
const service = await import('../../src/backend/service.js');
const features = await import('../../src/backend/features.js');
const { analyze } = await import('../../src/engine/index.js');
const { whatIf } = await import('../../src/engine/extras.js');
const { __jira: jira, __kvs: storage } = globalThis;
const minute = 60_000;
const epoch = Date.UTC(2027, 0, 9);
const at = (m) => epoch + m * minute;
const window = (start, end, id = 'w') => ({ id, name: id, type: 'maintenance', start: at(start), end: at(end) });
const oneOf = (...ids) => ({
  cis: ids.map((id) => ({ id })), groups: [],
  services: [{ id: 'mail', name: 'Mail', structure: { k: 1, of: ids.map((id) => `ci:${id}`) } }],
});
const admin = { tz: 'UTC', tzSet: true };

async function track(summary, cis, start, end) {
  const item = jira.createIssue('OPS', summary);
  await store.putChange({ id: item.id, key: item.key, summary, cis, start: at(start), end: at(end) });
  return item;
}

describe('verdict reproductions', () => {
  beforeEach((t) => {
    storage.clear();
    jira.issues.clear();
    jira.counters = {};
    jira.user = 'owner';
    jira.users = { owner: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'LINK_ISSUES'] } } };
    jira.bulkFails = jira.asUserFails = false;
    t.mock.method(Date, 'now', () => at(0));
  });

  test('V1 partial coverage prevents a Safe claim on the board, window and collision card', async () => {
    await store.commitMap(oneOf('a', 'b'), admin, [window(30, 200)]);
    const item = await track('Partly mapped maintenance', ['a', 'removed-ci'], 45, 100);
    const data = await service.board();
    const w = data.windows[0];
    assert.deepEqual([w.totals.changes, w.totals.safe, w.totals.unchecked], [1, 0, 1]);
    assert.deepEqual([w.collisions.length, w.exposures.length, w.alone.length], [0, 0, 0]);
    assert.equal(w.timeline.rows[0].status, 'unchecked');
    assert.equal(data.changes.find((c) => c.id === item.id).status, 'unchecked');
    assert.deepEqual([data.totals.changes, data.totals.safe, data.totals.unchecked], [1, 0, 1]);
    await track('Second path', ['b'], 60, 90);
    const overlap = await service.board();
    assert.equal(overlap.windows[0].collisions[0].allMembersChecked, false);
    assert.equal((await service.issueView({ issueId: item.id })).collisions[0].allMembersChecked, false);
    assert.equal(overlap.totals.safe, 0);
    assert.equal(overlap.totals.unchecked, 0); // the proven outage wins
    assert.equal(overlap.totals.notFullyChecked, 1);
    assert.equal(overlap.windows[0].totals.notFullyChecked, 1);
    assert.deepEqual(overlap.changes.map((c) => c.status), ['red', 'red']);
    await store.putChange({ ...await store.getChange(item.id), cis: ['a'] });
    const full = await service.board();
    assert.equal(full.windows[0].collisions[0].allMembersChecked, true);
    assert.equal(full.totals.notFullyChecked, 0);
  });

  test('V2 — live loss of redundancy stays amber after the linked outage ends', async () => {
    await store.commitMap(oneOf('a', 'b', 'c'), admin, [window(-20, 220)]);
    const a = await track('Patch A', ['a'], -120, 150);
    const b = await track('Patch B', ['b'], -110, 150);
    await track('Patch C', ['c'], -100, -50);
    const data = await service.board({ facts: false });
    assert.equal(data.totals.collisions, 0);
    assert.equal(data.totals.exposures, 1);
    assert.equal(data.totals.safe, 0);
    assert.equal(data.windows[0].totals.exposures, 1);
    assert.equal(data.windows[0].exposures[0].services[0].name, 'Mail');
    assert.deepEqual(data.changes.map((c) => c.status), ['amber', 'amber', 'done']);
    assert.equal(data.totals.changes, 2);
    assert.deepEqual(data.windows[0].timeline.rows.map((r) => r.status), ['amber', 'amber']);
    const issue = await service.issueView({ issueId: a.id, issueKey: a.key });
    assert.equal(issue.status, 'amber');
    assert.equal(issue.exposures.length, 1);
    assert.equal(await service.currentVerdict(b.id), 'no-redundancy');
    await service.boardMaintenance();
    // JQL keeps the most severe verdict of this occurrence: B took part in the outage with C earlier tonight.
    assert.equal(b.props['last-path'].verdict, 'outage');
    assert.equal(b.props['last-path'].services, 'Mail');
    const plan = await service.propose({ accountId: 'owner' });
    assert.equal(plan.before.exposures, 1);
    assert.equal(plan.unsolvedExposures, 1, 'the two jobs have already started');
  });

  test('V15 both tools refuse fully past work and the sidebar distinguishes completed work from Safe', async () => {
    await store.commitMap(oneOf('a'), admin, [window(-180, 200)]);
    const past = await features.checkWindowText({
      cis: 'a', start: new Date(at(-120)).toISOString(), durationMinutes: 30,
    });
    const future = await features.checkWindowText({
      cis: 'a', start: new Date(at(30)).toISOString(), durationMinutes: 30,
    });
    assert.match(past, /already ended/i);
    assert.doesNotMatch(past, /safe on its own/i);
    assert.match(future, /Planned outage.*takes Mail down/);
    const old = await track('Finished', ['a'], -60, -30);
    const move = await features.whatIfMoveText({ issueKey: old.key, newStart: new Date(at(-60)).toISOString() });
    assert.match(move, /already ended/i);
    assert.doesNotMatch(move, /safe on its own/i);
    const view = await service.issueView({ issueId: old.id });
    assert.equal(view.aloneVerdict.completed, true);
    assert.equal(view.aloneVerdict.safe, false);
    assert.match(await service.changeText(old.key), /already ended/i);
    const live = await features.checkWindowText({ cis: 'a', start: new Date(at(-59)).toISOString(), durationMinutes: 30 });
    assert.match(live, /Planned outage.*Mail/);
  });

  test('V16 the facts cache expires at the last buffered minute within the same hour', async (t) => {
    t.mock.method(Date, 'now', () => at(1));
    await store.commitMap({
      cis: ['a', 'b', 'c'].map((id) => ({ id })),
      groups: [{ id: 'g', name: 'Workers', k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }],
      services: [{ id: 'mail', name: 'Mail', structure: 'grp:g' }],
    }, admin, [window(0, 120)]);
    await track('Patch A and B', ['a', 'b'], -40, 2);
    const before = await service.boardMaintenance();
    assert.ok(before.facts.length > 0);
    t.mock.method(Date, 'now', () => at(31));
    assert.deepEqual((await service.board({ persist: true })).facts, before.facts);
    t.mock.method(Date, 'now', () => at(32));
    const after = await service.board({ persist: true });
    assert.equal(after.totals.changes, 0);
    assert.deepEqual(after.facts, []);
    assert.equal(after.factsPending, true);
    assert.deepEqual((await service.boardMaintenance()).facts, []);
    assert.equal((await service.board({ persist: true })).factsPending, false);
    assert.doesNotMatch(await service.collisionsText(), /Workers/);
  });

  test('V3 — all twelve independently sufficient pairs are flagged even with a bounded cause search', async () => {
    const topology = oneOf('a', 'b');
    const job = (key, ci) => ({ key, cis: [ci], start: at(60), end: at(120) });
    const first = job('A', 'a');
    const others = Array.from({ length: 12 }, (_, index) => job(`B${index.toString().padStart(2, '0')}`, 'b'));
    const result = analyze({ topology, changes: [first, ...others], now: at(0) });
    assert.equal(result.collisions.length, 1);
    assert.equal(result.collisions[0].alternativesComplete, false);
    for (const change of others) {
      assert.equal(analyze({ topology, changes: [first, change] }).perChange[change.key].status, 'red');
      assert.equal(result.perChange[change.key].status, 'red', change.key);
      assert.ok(result.collisions[0].changes.includes(change.key));
      const check = whatIf({ topology, changes: [first, ...others.filter((c) => c !== change)], candidate: change, now: at(0) });
      assert.equal(check.aloneSafe, true);
      assert.equal(check.collisions.length, 1, change.key);
      assert.deepEqual(check.collisions[0].with, ['A']);
      assert.equal(check.collisions[0].already, true);
    }
    await store.commitMap(topology, admin, [window(0, 180)]);
    const items = [];
    for (const job of [first, ...others]) items.push(await track(job.key, job.cis, 60, 120));
    const data = await service.board({ facts: false });
    assert.equal(data.totals.safe, 0);
    assert.equal(data.windows[0].totals.safe, 0);
    assert.equal(data.windows[0].collisions[0].changes.length, items.length);
    assert.ok(data.changes.every((c) => c.status === 'red'));
    assert.ok(data.windows[0].timeline.rows.every((r) => r.status === 'red'));
    const candidate = items.find((i) => i.summary === 'B10');
    const issue = await service.issueView({ issueId: candidate.id, issueKey: candidate.key });
    assert.equal(issue.status, 'red');
    assert.deepEqual(issue.collisions[0].partnerSets, [[items[0].key]]);
    const text = await features.whatIfMoveText({ issueKey: candidate.key, newStart: new Date(at(60)).toISOString() });
    assert.match(text, /Outage.*with OPS-1\b.*Mail/);
    await service.boardMaintenance();
    for (const item of items) {
      assert.equal(item.props['last-path'].verdict, 'outage');
      assert.equal(item.props['last-path'].services, 'Mail');
    }
  });
});
