// Integration tests for the service and the real resolver wiring, with offline Jira and KVS.
import assert from 'node:assert/strict';
import { describe, beforeEach, test } from 'node:test';
import './backend/register.mjs';
import { parseWhen, parseTime, range, zoneLabel } from '../src/backend/time.js';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const svc = await import('../src/backend/service.js');
const feat = await import('../src/backend/features.js');
const { uiHandler, actListCollisions } = await import('../src/index.js');
const KV = globalThis.__kvs;
const J = globalThis.__jira;
const MIN = 60_000;
const SAT = Date.UTC(2027, 0, 9);
const ctx = { accountId: 'admin' };
const sid = (it) => ({ issueId: it.id, issueKey: it.key });
const saved = (it) => KV.get(`chg:${it.id}`);
function track(ci, start = 60, duration = 30, project = 'OPS') {
  const it = J.createIssue(project, 'Maintenance');
  KV.set(`chg:${it.id}`, { ...it, cis: [ci], start: SAT + start * MIN, end: SAT + (start + duration) * MIN });
  return it;
}
const pair = () => [track('a'), track('b')];
function intercept(t, identity, fn) {
  const get = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const who = get();
    return { requestJira: (path, options) => fn(path, options, () => who.requestJira(path, options)) };
  });
}

describe('Round 3 board and schedule contracts', () => {
  let now;
  beforeEach((t) => {
    KV.clear();
    J.issues.clear();
    J.counters = {};
    J.log = [];
    J.bulkFails = false;
    J.asUserFails = false;
    J.user = 'admin';
    J.projects = { OPS: { id: '1', key: 'OPS', name: 'Ops', projectTypeKey: 'software' } };
    J.users = { admin: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADD_COMMENTS', 'CREATE_ISSUES'] } } };
    now = SAT - 3 * 1440 * MIN;
    t.mock.method(Date, 'now', () => now);
    KV.set('topology', {
      cis: ['a', 'b', 'spare'].map((id) => ({ id, name: id })),
      groups: [{ id: 'g', name: 'Group', k: 1, of: ['ci:a', 'ci:b'] }],
      services: [{ id: 's', name: 'Shop', costPerHour: 600, structure: 'grp:g' }],
    });
    KV.set('windows', [{ id: 'w-sat', name: 'Saturday night window', start: SAT, end: SAT + 360 * MIN }]);
  });

  test('U1 L15 U11 board renders before mirror and facts, returns admin status and sorts immediately after apply', async () => {
    const empty = await uiHandler.board({});
    assert.ok(empty.data.empty && empty.data.isAdmin);
    const [one] = pair();
    track('spare', 45);
    const first = (await uiHandler.board({})).data;
    assert.equal(first.totals.collisions, 1);
    assert.equal(first.maintenancePending, true);
    assert.equal(first.factsPending, true);
    assert.equal(one.props['last-path'], undefined);
    const second = (await uiHandler.boardMaintenance({})).data;
    assert.deepEqual([second.revision, second.written, second.syncPending, second.factsPending], [first.revision, 3, false, false]);
    assert.ok(second.facts.length);
    assert.equal(one.props['last-path'].verdict, 'outage');
    assert.deepEqual((await uiHandler.board({})).data.facts, second.facts);
    J.users.admin.admin = false;
    const plan = (await uiHandler.propose({ context: ctx })).data;
    const result = await uiHandler.apply({ context: ctx, payload: { planId: plan.id } });
    assert.ok(result.ok, result.error);
    const b = (await uiHandler.board({})).data;
    assert.equal(b.isAdmin, false);
    assert.equal(b.totals.collisions, 0);
    assert.equal(b.changes.find((r) => r.key === plan.moves[0].key).start, plan.moves[0].to.start);
    assert.deepEqual(b.changes.map((r) => r.start), b.changes.map((r) => r.start).sort((a, z) => a - z));
    assert.ok(b.revision > first.revision);
  });

  test('X5 X33 X41 X54 a confirmed k even if unchanged clears the assumption and invalidates a plan', async () => {
    const before = KV.get('topology');
    before.groups[0].kAssumed = true;
    KV.set('settings', { mapSource: 'import', seeded: true });
    pair();
    const plan = await svc.propose(ctx);
    assert.ok((await svc.setup()).groups[0].unconfirmed);
    const setup = await svc.setGroupK('g', 1);
    assert.equal(setup.settings.mapSource, 'import');
    assert.equal(setup.groups[0].unconfirmed, false);
    assert.equal(KV.get('topology').groups[0].kAssumed, undefined);
    await assert.rejects(svc.apply(ctx, plan.id), /out of date.*Plan again/);
  });

  test('X5 removal and same-value sidebar saves each invalidate the reviewed revision', async () => {
    const [it] = pair();
    const stale = await svc.propose(ctx);
    await svc.saveChange(sid(it), { date: '2027-01-09', time: '01:00', durationMin: 30, cis: ['a'] });
    await assert.rejects(svc.apply(ctx, stale.id), /out of date/);
    const next = await svc.propose(ctx);
    await svc.removeChange(sid(it));
    await assert.rejects(svc.apply(ctx, next.id), /out of date/);
    assert.equal(saved(it), undefined);
  });

  test('X47 the final transaction guard rechecks both lead times after KVS reads', async (t) => {
    now = SAT - 40 * MIN;
    pair();
    const plan = await svc.propose(ctx);
    const m = plan.moves[0];
    const earliest = Math.min(m.from.start, m.to.start);
    now = earliest - 31 * MIN;
    const transact = kvs.transact.bind(kvs);
    t.mock.method(kvs, 'transact', () => { now += 2 * MIN; return transact(); });
    await assert.rejects(svc.apply(ctx, plan.id), /30-minute lead time.*Plan again/);
    assert.equal(saved(KV.get(`plan:${plan.id}`).moves[0]).start, m.from.start);
    assert.ok(KV.has(`plan:${plan.id}`));
  });

  test('X15 L4 U19 browse-only work remains in the analysis and an apply refusal identifies the key', async () => {
    const [a] = pair();
    const plan = await svc.propose(ctx);
    J.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
    const b = await svc.board({ facts: false });
    assert.equal(b.totals.collisions, 1);
    assert.ok(b.changes.every((c) => !c.canEdit));
    assert.equal((await svc.issueView(sid(a))).canEdit, false);
    assert.equal((await svc.propose(ctx)).moves.length, 0);
    await assert.rejects(svc.apply(ctx, plan.id), new RegExp(plan.moves[0].key));
    const pack = J.createIssue('OPS', 'Agenda', ['last-path-cab-pack']);
    const view = await uiHandler.issueView({ context: { ...ctx, extension: { issue: pack } } });
    assert.ok(view.data.isCabPack && !view.data.tracked && !view.data.canEdit);
  });

  test('X6 U6 U15 unchecked work is never Safe in search, board, sidebar or text, mapped outages still win', async () => {
    const a = track('a');
    saved(a).cis.push('missing');
    await svc.syncVerdicts();
    const v = await svc.issueView(sid(a));
    assert.ok(v.aloneVerdict.unchecked && !v.aloneVerdict.safe);
    assert.equal(a.props['last-path'].verdict, 'unchecked');
    assert.equal((await feat.issueStatus(a.id)).status.value.label, 'Not checked');
    const b = await svc.board({ facts: false });
    assert.deepEqual([b.totals.unchecked, b.totals.safe, b.windows[0].totals.unchecked], [1, 0, 1]);
    assert.match(await svc.collisionsText('Saturday'), /Not checked.*missing/);
    assert.doesNotMatch(await svc.changeText(a.key), /is safe/i);
    track('b');
    await svc.syncVerdicts();
    assert.equal(a.props['last-path'].verdict, 'outage');
    assert.equal((await svc.issueView(sid(a))).status, 'red');
    assert.match(await svc.changeText(a.key), /Not checked.*missing[^]*Shop/);
  });

  test('X7 X26 U30 scoped minutes, costs, calendar pairs and rollback labels use the actual intervals', async () => {
    pair();
    KV.set('windows', [
      { id: 'one', name: 'Early', start: SAT, end: SAT + 75 * MIN },
      { id: 'two', name: 'Late', start: SAT + 75 * MIN, end: SAT + 105 * MIN },
    ]);
    const b = await svc.board({ facts: false });
    assert.deepEqual(b.windows.map((w) => w.totals.costAtRisk), [150, 300, 150]);
    assert.deepEqual(b.windows.map((w) => w.naive), [1, 1, 0]);
    assert.deepEqual(b.windows.map((w) => w.collisions[0].services[0].minutes), [15, 30, 15]);
    assert.deepEqual([b.totals.collisions, b.totals.costAtRisk, b.totals.naive], [1, 600, 1]);
    assert.doesNotMatch(b.windows[0].collisions[0].when, /rollback/);
    assert.match(b.windows[1].collisions[0].when, /incl. 30-min rollback/);
    assert.match(await svc.collisionsText('two'), /In Late.*1 overlap warning.*\$300/);
    assert.match(await actListCollisions({ scope: 'Monday' }), /No window matches.*Early.*Late/);
  });

  test('X25 W17 a merged live hand-off keeps only the historical JQL outage on the completed job', async () => {
    const a = track('a', 0);
    const b = track('b', 0, 100);
    const next = track('a', 60, 40);
    now = SAT + 70 * MIN;
    await svc.syncVerdicts();
    assert.deepEqual([a.props['last-path'].verdict, a.props['last-path'].services], ['outage', 'Shop']);
    const finished = await svc.issueView(sid(a));
    assert.equal(finished.status, 'done');
    assert.deepEqual(finished.collisions, []);
    const [event] = (await svc.issueView(sid(b))).collisions;
    assert.deepEqual(event.changes.map((c) => c.id).sort(), [b.id, next.id].sort());
  });

  test('L9 a re-check in flight rereads after concurrent untracking', async (t) => {
    const [it] = pair();
    let remove = true;
    intercept(t, 'asUser', async (path, options, next) => {
      if (remove && path.endsWith('/issue/bulkfetch')) {
        remove = false;
        await svc.removeChange(sid(it));
      }
      return next();
    });
    const snapshot = await svc.issueView(sid(it));
    assert.equal(snapshot.tracked, false);
    assert.equal(saved(it), undefined);
  });

  test('L10 U5 X53 failed visibility differs from denial, and partial facts with zero hits are explicit', async () => {
    pair();
    J.bulkFails = true;
    const b = await svc.board({ facts: false });
    assert.deepEqual([b.hiddenCount, b.unverifiedCount, b.visibilityFailed], [0, 2, true]);
    await svc.boardMaintenance();
    KV.set('facts-cache', { ...KV.get('facts-cache'), truncated: true, facts: [] });
    const text = await svc.collisionsText();
    assert.match(text, /could not confirm visibility/);
    assert.match(text, /partial: more groups may matter/);
    assert.doesNotMatch(text, /cannot see|hidden by|\(s\)|OPS-/);
    J.bulkFails = false;
    J.users.admin.perms.OPS = [];
    const denied = await svc.board({ facts: false });
    assert.deepEqual([denied.hiddenCount, denied.unverifiedCount, denied.visibilityFailed], [2, 0, false]);
  });

  test('X27 L13 time labels handle midnight, offsets and changes during a single range', async () => {
    const tz = 'America/New_York';
    const march = Date.UTC(2027, 2, 14, 6, 30);
    assert.match(range(march, march + 120 * MIN, tz), /01:30 UTC-05:00.*04:30 UTC-04:00/);
    assert.match(range(SAT, SAT + 6 * 60 * MIN, tz), /Jan 8.*Jan 9/);
    assert.equal(zoneLabel(tz, march), 'UTC-05:00');
    assert.equal(zoneLabel(tz, march + 120 * MIN), 'UTC-04:00');
    KV.set('settings', { tz, saturday: SAT });
    const it = track('a');
    saved(it).start = march + 120 * MIN;
    saved(it).end = march + 180 * MIN;
    assert.equal((await svc.issueView(sid(it))).zone, 'UTC-04:00');
    assert.match((await svc.board({ facts: false })).changes[0].when, /UTC-04:00/);
  });

  test('X29 X30 half-hour fold has two explicit choices, gaps and impossible ISO dates have none', async () => {
    const tz = 'Australia/Lord_Howe';
    KV.set('settings', { tz });
    const date = '2027-04-04';
    const time = '01:45';
    const input = { date, time, durationMin: 30, cis: ['a'] };
    const it = J.createIssue('OPS', 'Late shift');
    const fold = parseTime(`${date} ${time}`, { tz });
    assert.ok(Number.isNaN(fold.ms));
    assert.deepEqual(fold.offsets, ['+11:00', '+10:30']);
    await assert.rejects(svc.saveChange(sid(it), input), /happens twice.*offset/);
    for (const offset of fold.offsets) {
      await svc.saveChange(sid(it), { ...input, offset });
      assert.equal(saved(it).start, parseWhen(`${date}T${time}${offset}`, { tz }));
    }
    for (const invalid of ['2027-02-29T05:05+02:00', '2027-02-30 01:30Z', '2027-10-03 02:15', '2027-03-01T12:00:60Z']) {
      assert.ok(Number.isNaN(parseWhen(invalid, { tz })), invalid);
    }
  });

  test('L11 day numbers, month names and both clock orders use the intended demo week', () => {
    const settings = { tz: 'UTC', saturday: Date.UTC(2026, 11, 26) };
    for (const phrase of ['Saturday 26 December 01:30', '26 Dec 01:30', 'Dec 26 1:30 am', 'Sat Dec 26 01:30',
      'Saturday, Dec 26 at 1:30am', 'Saturday 1.30am', 'Sat at 1:30 am', '1:30 am Saturday']) {
      assert.equal(parseWhen(phrase, settings), settings.saturday + 90 * MIN, phrase);
    }
    assert.ok(Number.isNaN(parseWhen('Monday 26 December 01:30', settings)));
    assert.equal(parseWhen('Jan 1 01:30', settings), Date.UTC(2027, 0, 1, 1, 30));
  });

  test('X11 a successful Jira write followed by a failed cache receipt cannot freeze an old property', async (t) => {
    const [it] = pair();
    const update = (time) => svc.saveChange(sid(it), { date: '2027-01-09', time, durationMin: 30, cis: ['a'] });
    await svc.syncVerdicts();
    const real = kvs.set.bind(kvs);
    let fail = true;
    t.mock.method(kvs, 'set', (key, ...args) => {
      if (key === `vrd:${it.id}` && fail) { fail = false; throw new Error('missing receipt'); }
      return real(key, ...args);
    });
    await update('04:00');
    assert.equal(it.props['last-path'].verdict, 'safe');
    await update('01:00');
    assert.equal(it.props['last-path'].verdict, 'outage');
    assert.equal(KV.get(`vrd:${it.id}`).verdict, 'outage');
  });

  test('X11 a mirror paused between batches stops after a newer revision commits', async (t) => {
    const jobs = Array.from({ length: 6 }, (_, i) => track('spare', 30 * i));
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let hold = true;
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
      if (hold && ms === 450) {
        hold = false;
        entered.resolve();
        resume.promise.then(fn);
      } else queueMicrotask(fn);
    });
    const older = svc.syncVerdicts();
    await entered.promise;
    const it = jobs.at(-1);
    try {
      await svc.saveChange(sid(it), { date: '2027-01-09', time: '04:00', durationMin: 30, cis: ['spare'] });
    } finally { resume.resolve(); }
    assert.equal(await older, 5);
    assert.equal(it.props['last-path'].startIso, '2027-01-09T04:00:00Z');
    assert.equal(KV.get(`vrd:${it.id}`).revision, (await svc.loadAll()).revision);
  });

  test('U1 X32 L14 the UI renders the new week before publishing every new start in boardMaintenance', async (t) => {
    t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
    await svc.seed({ projectKey: 'OPS', confirmReplace: true, tz: 'UTC' });
    now = KV.get('settings').saturday + 9 * 1440 * MIN;
    J.log = [];
    const { data: b } = await uiHandler.board({});
    assert.ok(b.maintenancePending && b.factsPending);
    assert.equal(b.totals.collisions, 3);
    assert.ok(b.changes.every((r) => r.start > now));
    assert.ok(!J.log.some((entry) => entry.method === 'PUT'));
    const { data: m } = await uiHandler.boardMaintenance({});
    assert.deepEqual([m.written, m.revision, m.syncPending], [25, b.revision, false]);
    for (const c of b.changes) assert.equal(J.issues.get(c.id).props['last-path'].start, c.start);
  });

  test('X35 X36 the full 250-row response and cache stay bounded with very long CI ids', async (t) => {
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => { now += ms; queueMicrotask(fn); });
    const id = 'a'.repeat(36_000);
    KV.get('topology').cis.push({ id, name: 'Rack' });
    const [it] = pair();
    saved(it).cis.push(id);
    for (let i = 0; i < 248; i += 1) track(id, 180);
    const b = await uiHandler.board({});
    assert.ok(b.ok, b.error);
    assert.equal(b.data.changes.length, 250);
    assert.ok(b.data.changes.some((row) => row.cisOmitted));
    assert.ok(Buffer.byteLength(JSON.stringify(b)) < 4_000_000);
    const plan = await svc.propose(ctx);
    assert.match(KV.get(`plan:${plan.id}`).scheduleSig, /^[0-9a-f]{64}$/);
    assert.ok((await svc.boardMaintenance()).syncPending);
    assert.ok(Buffer.byteLength(JSON.stringify(it.props['last-path'])) < 32_768);
    assert.equal(it.props['last-path'].verdict, 'outage');
    assert.match(KV.get('facts-cache').sig, /^[0-9a-f]{64}$/);
    for (const value of KV.values()) assert.ok(Buffer.byteLength(JSON.stringify(value)) < 240 * 1024);
  });

  test('X36 diagram omissions are counted without losing cards or inflating totals', async () => {
    const topology = KV.get('topology');
    topology.cis[0].name = 'á'.repeat(55_000);
    for (let i = 0; i < 30; i += 1) { track('a', i * 90); track('b', i * 90); }
    const result = await uiHandler.board({});
    assert.equal(result.data.totals.collisions, 30);
    const cards = result.data.windows.flatMap((w) => w.collisions);
    assert.equal(cards.length, 30);
    assert.ok(cards.some((c) => c.diagramsOmitted > 0));
    assert.ok(cards.every((c) => c.diagrams.length + c.diagramsOmitted === 1));
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4_000_000);
  });
});
