// Cross-resolver regressions that require more than the original fourteen reproductions.
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import engine from '../src/engine/index.js';
import './backend/register.mjs';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const store = await import('../src/backend/store.js');
const svc = await import('../src/backend/service.js');
const feat = await import('../src/backend/features.js');
const { adminHandler, uiHandler, actExplainChange, actListCollisions } = await import('../src/index.js');
const { __jira: jira, __kvs: memory } = globalThis;
const epoch = Date.UTC(2027, 0, 6);
const at = (m) => epoch + 60_000 * m;
const ctx = { accountId: 'reader' };
const subject = (it) => ({ issueId: it.id, issueKey: it.key });
const span = (id, start, end) => ({ id, name: id, start: at(start), end: at(end), type: 'maintenance' });
const find = (key) => [...jira.issues.values()].find((item) => item.key === key);
const json = (status, value) => ({ status, ok: status < 300, text: async () => JSON.stringify(value) });
const install = async (windows = [span('Night', 0, 360)]) => {
  await store.commitMap({
    cis: ['a', 'b', 'c', 'd'].map((id) => ({ id })),
    groups: [{ id: 'pair', name: 'Nodes', k: 1, of: ['ci:a', 'ci:b'] }],
    services: [{ id: 'shop', name: 'Shop', structure: 'grp:pair', costPerHour: 600 }],
  }, { tz: 'UTC' }, windows);
};
async function track(ci, start = 60, end = 120) {
  const it = jira.createIssue('OPS', `Job ${ci}`);
  await store.putChange({ id: it.id, key: it.key, cis: [ci], start: at(start), end: at(end) });
  return it;
}
function intercept(t, identity, fn) {
  const get = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const original = get();
    return { requestJira: (path, options) => fn(path, options, () => original.requestJira(path, options)) };
  });
}
function omitSecurity(t, who, omit) {
  intercept(t, who, async (path, _options, next) => {
    const response = await next();
    if (!path.endsWith('/issue/bulkfetch')) return response;
    const body = JSON.parse(await response.text());
    for (const it of body.issues) if (omit(it.id)) delete it.fields.security;
    return json(response.status, body);
  });
}

describe('Round 3b server integration', () => {
  beforeEach(async (t) => {
    memory.clear();
    jira.issues.clear();
    jira.log = [];
    jira.counters = {};
    jira.bulkFails = jira.asUserFails = false;
    jira.user = ctx.accountId;
    jira.users = { reader: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'ADD_COMMENTS', 'LINK_ISSUES'] } } };
    t.mock.method(Date, 'now', () => epoch);
    t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
    await install();
  });

  test('demo tour through the resolvers keeps the counts, links, plan references and reset', async (t) => {
    memory.clear();
    t.mock.method(Date, 'now', () => Date.UTC(2026, 11, 20));
    const seed = await adminHandler.seed({ payload: { projectKey: 'OPS', tz: 'UTC' } });
    assert.equal(seed.data.count, 25);
    const { data: b } = await uiHandler.board({});
    const { data: m } = await uiHandler.boardMaintenance({});
    assert.deepEqual([m.syncPending, m.syncRemaining, m.factsFailed], [false, 0, false]);
    const { changes, safe, naive, collisions, exposures, alone, costAtRisk, downtimeCost } = b.totals;
    assert.deepEqual([changes, safe, naive, collisions, exposures, alone, costAtRisk, downtimeCost], [25, 15, 38, 3, 1, 1, 101700, 103200]);
    assert.equal(b.windows[0].totals.costAtRisk, 101700);
    assert.equal(b.windows.some((w) => w.id === 'other'), false);
    assert.equal(b.windows.flatMap((w) => w.collisions).length, collisions);
    assert.equal(b.totals.costBasis, 'outside business hours, rates by service');
    assert.equal([...jira.issues.values()].filter((x) => x.props['last-path']?.verdict === 'outage').length, 7);
    const { data: pack } = await uiHandler.cabPack({ context: ctx });
    const { data: links } = await uiHandler.linkCabPack({ context: ctx, payload: { linkToken: pack.linkToken } });
    assert.deepEqual([links.links, links.linksUnconfirmed, links.notLinked], [10, 0, 0]);
    const { data: p } = await uiHandler.propose({ context: ctx });
    assert.equal(p.moves.length, 6);
    assert.deepEqual(p.moves.filter((m) => m.kind === 'exact').map((m) => m.partial), [true, false]);
    assert.ok(p.moves.filter((m) => m.kind !== 'exact').every((move) => !move.partial));
    const targets = new Set(p.moves.map((move) => move.resolves));
    assert.ok(b.windows[0].collisions.every((card) => card.allMembersChecked && targets.has(card.id)));
    const apply = await uiHandler.apply({ context: ctx, payload: { planId: p.id } });
    assert.ok(apply.data.applied.every((a) => a.commented && !a.commentUnconfirmed));
    const { data: after } = await uiHandler.board({});
    assert.deepEqual([after.totals.collisions, after.totals.exposures, after.totals.alone], [0, 0, 1]);
    assert.equal((await adminHandler.reset({})).ok, true);
    assert.deepEqual((await uiHandler.board({})).data.totals, b.totals);
  });

  test('V2 a window keeps a live amber partner whose participation in the parent ended outside it', async () => {
    await install([span('Late', 100, 300)]);
    memory.get('topology').groups[0].of.push('ci:c');
    const a = await track('a', 10, 250);
    await track('b', 10, 250);
    await track('c', 10, 70);
    const last = await track('a', 100, 170);
    await store.putChange({ ...await store.getChange(last.id), cis: ['a', 'c'] });
    const board = await svc.board();
    const [late] = board.windows;
    assert.equal(late.timeline.rows.find((r) => r.key === a.key).status, 'amber');
    assert.equal(late.totals.safe, 0);
    assert.deepEqual([late.totals.collisions, late.totals.exposures], [1, 1]);
    assert.equal(board.totals.exposures, 1, 'a locally unowned exposure is counted once at site level');
    assert.equal(late.exposures[0].services[0].minutes, 80);
  });

  test('W10 — clipping keeps one owner and promotes only the service with no parent here', async () => {
    await install([span('Early', 0, 105), span('Late', 105, 150)]);
    memory.get('topology').services = ['c', 'd'].map((ci) => ({
      id: ci, name: ci.toUpperCase(), structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:' + ci] },
    }));
    await track('a'); await track('b');
    await track('c', 60, 70);
    await track('d', 105, 120);
    const data = await svc.board();
    const [early, late] = data.windows;
    assert.equal(data.totals.exposures, 1);
    assert.equal(early.totals.exposures, 1);
    assert.deepEqual(early.exposures[0].services.map((s) => [s.name, s.minutes]), [['D', 45]]);
    assert.deepEqual(early.collisions[0].runUps[0].services, [
      { name: 'C', minutes: 5, alternatives: [['OPS-1', 'OPS-2']], alternativesComplete: true },
    ]);
    assert.deepEqual(late.exposures[0].services.map((s) => [s.name, s.minutes]), [['C', 45]]);
    assert.deepEqual(late.collisions[0].runUps, []);
  });

  test('W10 — a promoted service rejoins its standalone sibling with the same participant set', async () => {
    await install([span('Early', 0, 100), span('Late', 100, 200)]);
    memory.get('topology').services = ['c', 'd'].map((ci) => ({
      id: ci, name: ci.toUpperCase(), structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:' + ci] },
    }));
    await track('a', 5, 170); await track('b', 5, 170);
    await track('c', 125, 170);
    const data = await svc.board();
    const [early, late] = data.windows;
    assert.deepEqual([data.totals.exposures, early.totals.exposures, late.totals.exposures], [1, 1, 1]);
    assert.equal(early.exposures[0].id, late.exposures[0].id);
    assert.deepEqual(early.exposures[0].services.map((s) => [s.name, s.minutes]).sort(), [['C', 95], ['D', 95]]);
    assert.deepEqual(late.collisions[0].runUps[0].services, [
      { name: 'C', minutes: 25, alternatives: [['OPS-1', 'OPS-2']], alternativesComplete: true },
    ]);
  });

  test('W10 — two outages on one service share 125 run-up minutes without double-counting', async () => {
    memory.get('topology').groups[0].of.push('ci:c');
    await track('a', 5, 170); await track('b', 5, 170);
    await track('c', 50, 55); await track('c', 120, 125);
    const { windows: [w], totals } = await svc.board();
    assert.deepEqual([w.totals.exposures, totals.exposures], [0, 0]);
    const cards = w.collisions.sort((a, b) => a.start - b.start);
    // The 35 min between outages are the run-up to the second, which also owns its 45-min tail.
    assert.deepEqual(cards.map((c) => c.runUps[0].services[0].minutes), [45, 35 + 45]);
  });

  test('W17 — at the buffered end rows become Done, while JQL retains the last published outage', async (t) => {
    let now = at(150) - 1;
    t.mock.method(Date, 'now', () => now);
    const a = await track('a');
    await track('b');
    await svc.boardMaintenance();
    const property = structuredClone(a.props['last-path']);
    assert.equal(property.verdict, 'outage');
    assert.equal((await feat.issueStatus(a.id)).status.value.label, 'Outage');
    assert.equal((await svc.issueView(subject(a))).status, 'red');
    now = at(150);
    const b = (await uiHandler.board({})).data;
    assert.deepEqual(b.changes.map((c) => c.status), ['done', 'done']);
    assert.deepEqual(b.windows[0].timeline.rows.map((r) => r.status), ['done', 'done']);
    assert.deepEqual([b.totals.safe, b.totals.changes, b.windows[0].totals.safe], [0, 0, 0]);
    assert.equal((await svc.issueView(subject(a))).status, 'done');
    const done = { label: 'Done', type: 'default' };
    assert.deepEqual((await feat.issueStatus(a.id)).status.value, done);
    await svc.boardMaintenance();
    assert.deepEqual(a.props['last-path'], property);
    assert.deepEqual((await feat.issueStatus(a.id)).status.value, done);
    assert.deepEqual((await svc.board({ textOnly: true, details: false })).changes, []);
    // A valid-looking legacy receipt written after rollback must not revive a Safe badge.
    await store.putVerdict(a.id, { revision: b.revision, validUntil: at(300), version: 2, verdict: 'safe' });
    assert.deepEqual((await feat.issueStatus(a.id)).status.value, done);
  });

  test('W17 — a completed planned outage is neutral even on the first mirror pass', async () => {
    memory.get('topology').services[0].structure = 'ci:a';
    const item = await track('a', -90, -30);
    const view = await svc.issueView(subject(item));
    assert.equal(view.status, 'done');
    assert.equal(view.aloneVerdict.completed, true);
    await svc.boardMaintenance();
    assert.equal(item.props['last-path'].verdict, 'planned-outage');
    assert.deepEqual((await feat.issueStatus(item.id)).status.value, { label: 'Done', type: 'default' });
  });

  test('W17 — legacy receipts retain historical risk after another row leaves, but allow rescheduling', async (t) => {
    const a = await track('a');
    const b = await track('b');
    await svc.boardMaintenance();
    delete memory.get('vrd:' + a.id).rowSig;
    t.mock.method(Date, 'now', () => at(151));
    assert.equal((await svc.boardMaintenance()).written, 0);
    await store.deleteChange(b.id);
    await svc.boardMaintenance();
    assert.equal(a.props['last-path'].verdict, 'outage');
    await store.putChange({ ...await store.getChange(a.id), start: at(170), end: at(200) });
    await svc.boardMaintenance();
    assert.equal(a.props['last-path'].verdict, 'safe');
    assert.equal((await feat.issueStatus(a.id)).status.value.label, 'Safe');
  });

  test('W18 — a failed mirror read preserves fresh and cached facts and pending progress through the resolver', async (t) => {
    await track('a');
    const get = kvs.get.bind(kvs);
    let failing = true;
    t.mock.method(kvs, 'get', async (key) => {
      if (failing && key === 'mirror-cursor') throw new Error('Cannot read sync cursor');
      return get(key);
    });
    t.mock.method(console, 'warn', () => {});
    const first = await uiHandler.boardMaintenance({});
    assert.equal(first.ok, true);
    assert.ok(first.data.facts.length);
    for (const { data } of [first, await uiHandler.boardMaintenance({})]) {
      assert.deepEqual(data.facts, first.data.facts);
      assert.deepEqual([data.factsFailed, data.syncFailed, data.syncPending, data.syncRemaining], [false, true, true, 1]);
    }
    failing = false;
    const next = await svc.boardMaintenance();
    assert.deepEqual([next.factsFailed, next.syncFailed, next.syncPending, next.syncRemaining], [false, false, false, 0]);
  });

  test('W18 — individual Jira refusals report sync failure without losing successful writes or facts', async (t) => {
    const a = await track('a');
    await track('b');
    t.mock.method(console, 'warn', () => {});
    intercept(t, 'asApp', (path, options, next) =>
      options.method === 'PUT' && path.includes('/issue/' + a.id + '/') ? json(503, {}) : next());
    const work = await svc.boardMaintenance();
    assert.deepEqual([work.written, work.factsFailed, work.syncFailed, work.syncPending, work.syncRemaining], [1, false, true, true, 1]);
    assert.ok(work.facts.length);
  });

  test('W18 — interrupted cleanup retains the confirmed batches and retries just the unfinished work', async (t) => {
    await track('a');
    const ids = Array.from({ length: 6 }, () => jira.createIssue('OPS', 'Removed').id);
    await store.queueCleanup(ids);
    const del = kvs.batchDelete.bind(kvs);
    t.mock.method(console, 'warn', () => {});
    const fault = t.mock.method(kvs, 'batchDelete', (items) => {
      if (items.some((item) => item.key === 'cleanup:' + ids[5])) throw new Error('Lost final cleanup receipt');
      return del(items);
    });
    const pass = await svc.boardMaintenance();
    assert.ok(pass.facts.length);
    assert.deepEqual([pass.written, pass.syncRemaining, pass.syncPending, pass.syncFailed, pass.factsFailed], [1, 1, true, true, false]);
    assert.deepEqual(await store.pendingCleanup(), [ids[5]]);
    fault.mock.restore();
    const retry = await svc.boardMaintenance();
    assert.deepEqual([retry.written, retry.syncRemaining, retry.syncPending, retry.syncFailed], [0, 0, false, false]);
  });

  test('W18 — a deadline that prevents the queue read cannot report a finished empty-board sync', async (t) => {
    const old = jira.createIssue('OPS', 'Removed');
    await store.queueCleanup([old.id]);
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    const set = kvs.set.bind(kvs);
    t.mock.method(kvs, 'set', async (key, ...args) => {
      if (key === 'facts-cache') now += 17_760;
      return set(key, ...args);
    });
    const result = await svc.boardMaintenance();
    assert.equal(result.syncPending, true);
    assert.equal(result.factsFailed, false);
    assert.deepEqual(await store.pendingCleanup(), [old.id]);
  });

  test('W18 — a revision change after the facts scan pauses the pass instead of certifying another schedule', async (t) => {
    await track('a');
    const revision = await store.getRevision();
    const set = kvs.set.bind(kvs);
    const race = t.mock.method(kvs, 'set', async (key, ...args) => {
      if (key === 'facts-cache') await track('b');
      return set(key, ...args);
    });
    const first = await svc.boardMaintenance();
    race.mock.restore();
    assert.equal(first.revision, revision);
    assert.ok(first.facts.length);
    assert.deepEqual([first.written, first.syncPending, first.syncFailed, first.factsFailed], [0, true, false, false]);
    const second = await svc.boardMaintenance();
    assert.equal(second.revision, revision + 1);
    assert.deepEqual([second.written, second.syncPending], [2, false]);
  });

  test('W27 — planned overlap survives window clipping and stays distinct from rollback-only contact', async () => {
    await install([span('Early', 0, 180), span('Late', 180, 240)]);
    const a = await track('a', 135, 165);
    const b = await track('b', 135, 170);
    const board = await svc.board();
    assert.deepEqual(board.windows.map((w) => [w.naive, w.collisions[0].calendarFlags, w.collisions[0].plannedOverlap]),
      [[1, true, true], [0, false, true]]);
    assert.equal((await svc.issueView(subject(a))).collisions[0].plannedOverlap, true);
    await store.putChange({ ...await store.getChange(b.id), start: at(165) });
    assert.deepEqual((await svc.board()).windows.map((w) => w.collisions[0].plannedOverlap), [false, false]);
    assert.equal((await svc.issueView(subject(a))).collisions[0].plannedOverlap, false);
  });

  test('V3 a sufficient pair covered by planned downtime is named once with no extra cost', async () => {
    memory.get('topology').services[0].structure = { all: ['ci:c', 'grp:pair'] };
    const a = await track('a');
    const b = await track('b');
    await track('c');
    const board = await svc.board();
    for (const t of [board.totals, board.windows[0].totals]) {
      assert.deepEqual([t.safe, t.collisions, t.alone, t.coveredCollisions, t.costAtRisk], [0, 0, 1, 1, 0]);
    }
    assert.equal(board.totals.downtimeCost, 900);
    const [covered] = board.windows[0].coveredCollisions;
    assert.equal(covered.coveredByPlanned, true);
    assert.equal(covered.plannedOverlap, true);
    assert.equal(covered.costAtRisk, 0);
    const issue = await svc.issueView(subject(a));
    assert.equal(issue.collisions[0].id, covered.id);
    assert.deepEqual(issue.collisions[0].partnerSets, [[b.key]]);
    await svc.boardMaintenance();
    assert.equal(a.props['last-path'].verdict, 'outage');
    assert.equal(b.props['last-path'].services, 'Shop');
    assert.match(await svc.changeText(a.key), /already counted as planned downtime/);
  });

  test('V3 unproved participation is conservative across JQL, sidebar, Explain and what-if', async () => {
    const paths = [...'abcdefg'].map((id) => `ci:${id}`);
    paths.push({ all: ['ci:a', 'ci:x'] });
    await store.commitMap({
      cis: [...'abcdefgx'].map((id) => ({ id })), groups: [],
      services: [{ id: 's', name: 'Shop', structure: { k: 1, of: paths } }],
    }, { tz: 'UTC' });
    for (const ci of 'abcdefg') await track(ci);
    const x = await track('x');
    const board = await svc.board();
    assert.equal(board.totals.safe, 0);
    const view = await svc.issueView(subject(x));
    assert.equal(view.status, 'red');
    assert.equal(view.collisions[0].alternativesComplete, false);
    assert.deepEqual(view.collisions[0].partnerSets, []);
    assert.match(await svc.changeText(x.key), /may contribute/i);
    const check = await feat.whatIfMoveText({ issueKey: x.key, newStart: new Date(at(60)).toISOString() });
    assert.match(check, /Outage.*may contribute.*Shop/);
    assert.doesNotMatch(check, /Together with|does not combine/);
    await svc.boardMaintenance();
    assert.deepEqual([x.props['last-path'].verdict, x.props['last-path'].services], ['outage', 'Shop']);
  });

  test('V9 the resolver reports a committed edit even if releasing its writer fails', async (t) => {
    const it = jira.createIssue('OPS', 'Scheduled');
    const context = { ...ctx, extension: { issue: it } };
    const { tz, changeVersion } = (await uiHandler.issueView({ context })).data;
    const payload = { tz, changeVersion, date: '2027-01-06', time: '01:00', durationMin: 30, cis: ['a'] };
    const del = kvs.delete.bind(kvs);
    let dropped = false;
    t.mock.method(console, 'warn', () => {});
    t.mock.method(kvs, 'delete', (key) => {
      if (key !== 'schedule-writer' || dropped) return del(key);
      dropped = true;
      throw new Error('interrupted release');
    });
    const save = await uiHandler.saveChange({ context, payload });
    assert.ok(dropped);
    assert.deepEqual([save.ok, save.data.committed, save.data.viewError, save.data.tracked], [true, true, null, true]);
    await del('schedule-writer'); // Simulate lock expiry.
    const remove = await uiHandler.removeChange({ context });
    assert.deepEqual([remove.ok, remove.data.committed, remove.data.viewError, remove.data.tracked], [true, true, null, false]);
    assert.equal((await uiHandler.saveChange({ context, payload: { ...payload, cis: [] } })).ok, false);
    assert.equal(await store.getChange(it.id), undefined);
  });

  test('V10 an unconfirmed CAB create keeps its claim and a late link is counted separately', async (t) => {
    await track('a'); await track('b');
    let now = epoch;
    let creates = 0;
    t.mock.method(Date, 'now', () => now);
    intercept(t, 'asApp', async (path, _options, next) => {
      const result = await next();
      if (path.endsWith('/issue') && ++creates === 1) now += 21_000;
      if (path.endsWith('/issueLink')) now += 12_000;
      return result;
    });
    await assert.rejects(feat.cabPack(ctx), /did not confirm creation/);
    await assert.rejects(feat.cabPack(ctx), /Check Jira/);
    assert.equal(creates, 1);
    const other = { accountId: 'another' };
    const pack = await feat.cabPack(other, undefined, { deferLinks: true });
    const links = await feat.linkCabPack(other, pack.linkToken);
    assert.deepEqual([links.key, links.links, links.linksUnconfirmed, links.linksFailed, links.linksSkipped], [pack.key, 0, 2, 0, 0]);
  });

  test('V10 a late comment is unconfirmed and does not undo a committed move', async (t) => {
    await track('a'); await track('b');
    const plan = await svc.propose(ctx);
    let now = epoch;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'warn', () => {});
    intercept(t, 'asApp', async (path, _opts, next) => {
      const result = await next();
      if (path.endsWith('/comment')) now += 21_000;
      return result;
    });
    const [result] = (await svc.apply(ctx, plan.id)).applied;
    assert.deepEqual([result.commented, result.commentUnconfirmed], [false, true]);
    const moved = find(result.key);
    assert.equal(moved.comments.length, 1);
    assert.equal((await store.getChange(moved.id)).start, plan.moves[0].to.start);
  });

  test('V11 V12 a time-limited mirror resumes past the entire first group of late requests', async (t) => {
    const group = [];
    for (let i = 0; i < 8; i++) group.push(await track('c'));
    let now = epoch;
    let late = true;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'warn', () => {});
    intercept(t, 'asApp', async (_path, opts, next) => {
      const result = await next();
      if (late && opts.method === 'PUT') { late = false; now += 19_000; }
      return result;
    });
    const first = await svc.boardMaintenance();
    assert.deepEqual([first.written, first.syncPending, first.syncRemaining], [0, true, 8]);
    jira.log.length = 0;
    const retry = await svc.boardMaintenance();
    assert.ok(jira.log.find((r) => r.method === 'PUT').path.includes(`/issue/${group[5].id}/`));
    assert.deepEqual([retry.written, retry.syncPending, retry.syncRemaining], [8, false, 0]);
  });

  test('V11 V12 count stale receipts and cleanup once, even across more than 40 entries', async () => {
    const ids = [];
    for (let i = 0; i < 53; i++) {
      const it = jira.createIssue('OPS', 'No longer scheduled');
      it.props['last-path'] = { verdict: 'safe' };
      ids.push(it.id);
      await store.putVerdict(it.id, { verdict: 'safe' });
    }
    await store.queueCleanup(ids.slice(0, 3));
    const first = await svc.boardMaintenance();
    assert.deepEqual([first.syncPending, first.syncRemaining], [true, 13]);
    const second = await svc.boardMaintenance();
    assert.deepEqual([second.syncPending, second.syncRemaining], [false, 0]);
    assert.equal([...jira.issues.values()].some((it) => it.props['last-path']), false);
  });

  test('V14 services keep different partner sets and never shrink a hidden triple into a pair', async () => {
    const combo = (ids) => ({ all: ids.map((ci) => `ci:${ci}`) });
    memory.get('topology').services = [
      { id: 'one', name: 'One', structure: { k: 1, of: ['ci:a', combo(['b', 'c', 'd'])] } },
      { id: 'two', name: 'Two', structure: { k: 1, of: ['ci:a', 'ci:b', combo(['c', 'd'])] } },
    ];
    const a = await track('a');
    const b = await track('b');
    const c = await track('c');
    const d = await track('d');
    const [card] = (await svc.issueView(subject(a))).collisions;
    assert.deepEqual(card.services[0].partnerSets, [[b.key], [c.key], [d.key]]);
    assert.deepEqual(card.services[1].partnerSets, [[b.key, c.key], [b.key, d.key]]);
    b.security = true;
    const [masked] = (await svc.issueView(subject(a))).collisions;
    assert.deepEqual(masked.services[1].partnerSets, []);
    const explanation = await svc.changeText(a.key);
    assert.match(explanation, /with a work item you cannot see \+ OPS-3.*or with .*OPS-4.*Two/);
    assert.doesNotMatch(explanation, /OPS-2/);
  });

  test('V14 the sidebar shows the selected pair’s own cut when another pair also suffices', async () => {
    memory.get('topology').services[0].structure = { all: ['grp:pair', { k: 1, of: ['ci:c', 'ci:d'] }] };
    await track('a'); await track('b');
    const c = await track('c');
    const d = await track('d');
    const [card] = (await svc.issueView(subject(c))).collisions;
    assert.deepEqual(card.partnerSets, [[d.key]]);
    assert.deepEqual(card.lastPath, ['c', 'd']);
    assert.deepEqual(card.services[0].cutSets, [['c', 'd']]);
  });

  test('V19 a transient metadata failure stops creation and releases the pre-POST claim', async (t) => {
    await track('a'); await track('b');
    let failed = false;
    intercept(t, 'asApp', (path, _opts, next) => {
      if (/issuetypes\/3\?/.test(path) && !failed) {
        failed = true;
        return json(503, { errorMessages: ['Metadata offline'] });
      }
      return next();
    });
    await assert.rejects(feat.cabPack(ctx), /Metadata offline/);
    assert.equal(jira.issues.size, 2);
    assert.equal((await feat.cabPack(ctx)).issueType, 'Task');
  });

  test('V20 missing app security metadata hides CAB names and links and redacts move comments', async (t) => {
    const a = await track('a');
    const b = await track('b');
    let omitAll = false;
    omitSecurity(t, 'asApp', (id) => omitAll || id === b.id);
    const pack = await feat.cabPack(ctx, undefined, { deferLinks: true });
    const doc = JSON.stringify(find(pack.key).description);
    assert.ok(doc.includes(a.key));
    assert.ok(!doc.includes(b.key) && !doc.includes(b.summary));
    assert.equal(pack.linksPending, 1);
    omitAll = true;
    const counts = await feat.linkCabPack(ctx, pack.linkToken);
    assert.deepEqual([counts.links, counts.linksSkipped], [0, 1]);
    const plan = await svc.propose(ctx);
    const result = await svc.apply(ctx, plan.id);
    assert.equal(result.applied[0].commented, true);
    const comment = JSON.stringify(find(result.applied[0].key).comments);
    assert.match(comment, /restricted change/);
    assert.doesNotMatch(comment, /OPS-[12]/);
  });

  test('V20 missing viewer security metadata cannot qualify a change for a shared CAB pack', async (t) => {
    const a = await track('a');
    await track('b');
    omitSecurity(t, 'asUser', (id) => id === a.id);
    const pack = await feat.cabPack(ctx);
    assert.equal(pack.links, 1);
    assert.ok(!JSON.stringify(find(pack.key).description).includes(a.key));
    assert.deepEqual(find(pack.key).links, ['OPS-2']);
  });

  test('V21 migrated finding and move references are opaque and stable across windows, plan and sidebar', async () => {
    await install([span('Early', 0, 90), span('Late', 90, 360)]);
    const a = await track('a');
    const b = await track('b');
    b.security = true;
    delete memory.get('schedule-index').aliases; // Upgrade from the previous schema.
    const original = JSON.stringify([...memory]);
    await actListCollisions({});
    await actExplainChange({ issueKey: a.key });
    assert.equal(JSON.stringify([...memory]), original, 'read-only actions cannot migrate KVS');
    const board = await svc.board();
    const ref = board.windows[0].collisions[0].id;
    assert.match(ref, /^[0-9a-f]{32}$/);
    assert.equal(board.windows[1].collisions[0].id, ref);
    const issue = await svc.issueView(subject(a));
    assert.equal(issue.collisions[0].id, ref);
    const plan = await svc.propose(ctx);
    const [move] = plan.moves;
    assert.equal(move.resolves, ref);
    assert.equal(move.partial, false);
    assert.match(move.id, /^[0-9a-f]{32}$/);
    assert.notEqual(move.id, ref);
    assert.equal((await svc.propose(ctx)).moves[0].id, move.id);
    assert.equal((await store.getPlan(plan.id)).moves[0].id, a.id);
    for (const response of [board, issue, plan]) {
      const text = JSON.stringify(response);
      assert.doesNotMatch(text, /OPS-2|Job b/);
      assert.ok(!text.includes(`"${b.id}"`) && !text.includes(`collision:${a.id}+${b.id}`));
    }
    assert.ok(!move.reason.includes(b.id));
    b.security = false;
    assert.equal((await svc.board()).windows[0].collisions[0].id, ref);
    delete memory.get('schedule-index').aliases; // Same input ids in a different installation.
    assert.notEqual((await svc.board()).windows[0].collisions[0].id, ref);
  });

  test('V25 a shorter outage remains a partial improvement on the plan and in Rovo', async () => {
    await install([span('Only slot', 150, 240)]);
    await track('a', 120, 180);
    await track('b', 0, 180);
    const plan = await svc.propose(ctx);
    assert.equal(plan.moves[0].partial, true);
    assert.equal(plan.after.collisions, 1);
    assert.ok(plan.after.costAtRisk < plan.before.costAtRisk);
    const reply = await svc.proposeText(ctx);
    assert.match(reply, /Partial improvement.*risk remains/);
    assert.doesNotMatch(reply, /Removes an outage/);
  });

  test('V25 moving the same amber cause to another period does not restore redundancy', async () => {
    await store.commitMap({
      cis: [...'abcxy'].map((id) => ({ id })), groups: [],
      services: [
        { id: 'main', name: 'Main', users: 100, structure: { k: 1, of: ['ci:a', 'ci:b', 'ci:x'] } },
        { id: 'side', name: 'Side', users: 1, structure: { k: 1, of: ['ci:a', 'ci:c', 'ci:y'] } },
      ],
    }, { tz: 'UTC' }, [span('Later', 300, 420)]);
    await track('a', 120, 180);
    await track('b', -40, 400);
    await track('c', -40, 200);
    const plan = await svc.propose(ctx);
    assert.equal(plan.before.exposures, 2);
    assert.equal(plan.after.exposures, 1);
    const [move] = plan.moves;
    assert.equal(move.partial, true);
    assert.match(move.reason, /risk remains/);
    await svc.apply(ctx, plan.id);
    const [window] = (await svc.board()).windows;
    assert.equal(move.resolves, window.exposures[0].id);
  });

  test('V27 a facts exception has its own retry state, preserves the mirror and is never cached', async (t) => {
    const it = await track('a'); await track('b');
    const original = engine.analyze;
    const crash = t.mock.method(engine, 'analyze', (input) => {
      if (input.checkBudget) throw new Error('Injected sensitivity failure');
      return original(input);
    });
    t.mock.method(console, 'warn', () => {});
    const result = await uiHandler.boardMaintenance({});
    assert.equal(result.ok, true);
    assert.deepEqual([result.data.factsFailed, result.data.factsPending, result.data.factsTruncated], [true, false, false]);
    assert.equal(result.data.syncFailed, false);
    assert.equal(memory.has('facts-cache'), false);
    assert.equal(it.props['last-path'].verdict, 'outage');
    assert.match(await svc.collisionsText(), /facts scan failed/i);
    const pack = await feat.cabPack(ctx);
    assert.match(JSON.stringify(find(pack.key).description), /facts scan failed/i);
    crash.mock.restore();
    const retry = await svc.boardMaintenance();
    assert.equal(retry.factsFailed, false);
    assert.ok(retry.facts.length);
  });
});
