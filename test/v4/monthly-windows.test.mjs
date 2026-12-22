import assert from 'node:assert/strict';
import test from 'node:test';
import * as windows from '../../src/backend/windows.js';
import { localParts } from '../../src/backend/time.js';
import { findStarts } from '../../src/backend/planningTools.js';
import { site, svc, features, handlers, store, context, evaluationDemo, item, enable, map, subject } from '../v3/site.mjs';

const { safeStarts } = await import('../../src/backend/panelActions.js');

const hour = 3_600_000;
const day = 24 * hour;
const stamp = (iso) => Date.parse(iso);
const iso = (n) => new Date(n).toISOString().slice(0, 16);
const weekly = { id: 'patch', name: 'Patching', weekday: 2, start: '22:00', end: '04:00' };
const monthly = { ...weekly, repeat: 'second' };
const bogota = 'America/Bogota';
const ny = 'America/New_York';
const read = (reply) => JSON.parse(reply.split('\n\n' + String.fromCharCode(96).repeat(3) + 'json\n')[1].slice(0, -4));

test('the five monthly choices match the local calendar, including fourth and last in four- and five-Tuesday months', () => {
  for (const [month, dates] of [['02', [2, 9, 16, 23, 23]], ['03', [2, 9, 16, 23, 30]]]) {
    const from = stamp('2027-' + month + '-01T05:00Z');
    for (const [i, repeat] of ['first', 'second', 'third', 'fourth', 'last'].entries()) {
      const rules = [{ ...weekly, start: '01:00', end: '04:00', repeat }];
      const result = windows.materialize({ tz: bogota, windowRules: rules }, from,
        { days: new Date(Date.UTC(2027, Number(month), 0)).getUTCDate() });
      assert.deepEqual(result.map((w) => localParts(w.start, bogota).d), [dates[i]], month + ' ' + repeat);
    }
  }
});

test('an overnight opening belongs to the second Tuesday in Bogotá, even after midnight', () => {
  const at = stamp('2027-02-10T07:00Z');
  const settings = { tz: bogota, windowRules: [monthly], bufferMin: 0 };
  const rows = windows.materialize(settings, at, { days: 28 });
  assert.deepEqual(rows.map((w) => [iso(w.start), iso(w.end)]), [['2027-02-10T03:00', '2027-02-10T09:00'], ['2027-03-10T03:00', '2027-03-10T09:00']]);
  const fit = (start, end) => windows.bookingWindow({ settings, windows: [] }, { start, end }).windowFit;
  assert.equal(fit(at, at + 2 * hour), true);
  assert.equal(fit(at, at + 2 * hour + 1), false);
  assert.equal(fit(at - 7 * day, at - 7 * day + hour), false);
});

test('monthly Sunday windows keep their local hours through both New York clock changes', () => {
  const spring = { ...monthly, weekday: 0, start: '00:00', end: '06:00' };
  const fall = { ...spring, repeat: 'first' };
  for (const [rule, date, duration, localDate] of [
    [spring, '2027-03-12T12:00Z', 5, 14], [fall, '2027-11-05T12:00Z', 7, 7],
  ]) {
    const settings = { tz: ny, windowRules: [rule] };
    const [w] = windows.materialize(settings, stamp(date));
    assert.equal(w.end - w.start, duration * hour);
    assert.deepEqual([localParts(w.start, ny).d, localParts(w.start, ny).h, localParts(w.end, ny).h], [localDate, 0, 6]);
    const upcoming = windows.schedulingWindows({ settings, windows: [] }, stamp(date));
    const months = upcoming.map((s) => localParts(s.start, ny).mo);
    assert.ok(months.length >= 3);
    assert.ok(months.every((mo, i) => !i || mo === (months[i - 1] % 12) + 1));
  }
});

test('the draft preview shows three local occurrences, grouping both parts of a DST fold on a single date', () => {
  const rules = [{ ...monthly, weekday: 0, repeat: 'first', start: '01:15', end: '01:45' }, { ...weekly, id: 'each' }];
  const preview = windows.previewWindows(rules, ny, stamp('2027-11-05T12:00Z'));
  assert.deepEqual(preview.get('patch').map((ranges) => ranges.map(({ start }) => iso(start))),
    [['2027-11-07T05:15', '2027-11-07T06:15'], ['2027-12-05T06:15'], ['2028-01-02T06:15']]);
  assert.equal(preview.get('each').length, 3);
});

test('new defaults use the weekend names, legacy rules remain weekly and monthly rules are not weekly defaults', () => {
  const defaults = windows.defaultRules();
  assert.deepEqual(defaults.map(({ name, start, end }) => [name, start, end]),
    [['Saturday window', '00:00', '06:00'], ['Sunday window', '00:00', '06:00']]);
  const config = { tz: bogota, windowRules: [{ ...weekly, name: 'Old saved name' }] };
  const at = stamp('2027-02-04T05:00Z');
  assert.equal(windows.schedulingWindows({ settings: config, windows: [] }, at).length, 4);
  assert.equal(windows.materialize(config, at)[0].name, 'Old saved name');
  assert.equal(windows.usingDefaults({ windowRules: defaults }), true);
  const oldDefaults = defaults.map((r) => ({ ...r, name: r.name.replace(' window', ' night window') }));
  assert.equal(windows.usingDefaults({ windowRules: oldDefaults }), true);
  assert.deepEqual(windows.projectWindows({ settings: { tz: bogota, windowRules: oldDefaults }, windows: [] })
    .settings.windowRules, oldDefaults);
  assert.equal(windows.usingDefaults({ windowRules: defaults.map((r) => ({ ...r, repeat: 'weekly' })) }), true);
  assert.equal(windows.usingDefaults({ windowRules: [{ ...defaults[0], repeat: 'second' }, defaults[1]] }), false);
});

site('saving and importing keep the repeat on the stored rule and setup returns it', async () => {
  const version = (await svc.windowsGet()).revision;
  const bad = await svc.windowsSave({ revision: version, rules: [{ ...monthly, repeat: 'fifth' }], freezes: [] });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /how often it repeats/);
  assert.equal((await svc.windowsGet()).revision, version);
  const good = await svc.windowsSave({ revision: version, rules: [monthly], freezes: [] });
  assert.equal(good.ok, true);
  assert.deepEqual((await store.getSettings()).windowRules, [monthly]);
  assert.deepEqual((await svc.windowsGet()).rules, [monthly]);
  assert.deepEqual((await svc.setup()).settings.windowRules, [monthly]);
  await features.importApply(features.TINY_SAMPLE, [], false, bogota);
  assert.deepEqual((await svc.windowsGet()).rules, [monthly]);
});

site('the board, fit, gate and plan use the same monthly Tuesday and include rollback', async () => {
  const at = stamp('2027-01-12T22:00Z');
  item('a', at + hour / 2); item('b', at + hour / 2);
  await enable();
  await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [monthly], freezes: [] });
  const board = await svc.board();
  assert.deepEqual(board.windows.filter((w) => w.id !== 'other').map((w) => iso(w.start)), ['2027-01-12T22:00', '2027-02-09T22:00', '2027-03-09T22:00', '2027-04-13T22:00']);
  assert.match(board.windows[0].label, /Jan 12.*22:00.*Jan 13.*04:00/);
  const input = (when) => ({ configurationItems: 'a', start: new Date(when).toISOString(), durationMinutes: 30 });
  const fit = (when) => handlers.actCheckWindow(input(when)).then(read);
  const gate = (when) => handlers.actDeploymentGate(input(when)).then(read);
  assert.equal((await fit(at + 4 * hour)).windowFit, true);
  // It fits the window. What is left to ask is the number of the pair, not the time.
  assert.deepEqual((await gate(at + 4 * hour)).reasons.map((r) => r.code), ['minimum-not-confirmed']);
  assert.equal((await fit(at - 7 * day)).windowFit, false);
  assert.equal((await gate(at - 7 * day)).gate, 'fail');
  const plan = await svc.propose(context);
  assert.ok(plan.moves.length);
  assert.ok(plan.moves.every((m) => m.to.start >= at && m.to.end <= at + 6 * hour));
});

site('safe starts search past four weeks to the next monthly opening after a freeze', async (_, advance) => {
  const from = stamp('2027-03-10T09:01Z');
  advance(from - Date.now());
  await store.commitMap(map, { tz: bogota, windowRules: [monthly], freezes: [{
    id: 'hold', name: 'April freeze', start: stamp('2027-04-14T03:00Z'), end: stamp('2027-04-14T09:00Z'),
  }] }, []);
  const existing = item('a', from + day);
  await enable();
  const search = { configurationItems: 'a', earliestStart: new Date(from).toISOString(), durationMinutes: 60 };
  const response = read(await handlers.actSuggestSafeStart(search));
  const expected = ['2027-05-12T03:00', '2027-06-09T03:00'];
  const firstTwo = (slots) => slots.slice(0, 2).map(({ start }) => start.slice(0, 16));
  assert.deepEqual(firstTwo(response.starts), expected);
  assert.deepEqual(firstTwo((await safeStarts(subject(existing))).starts), expected);
});

site('the demo keeps its counts and every occurrence stays on its original date', async (_, advance) => {
  await evaluationDemo(advance);
  const board = await svc.board();
  const totals = board.totals;
  const stored = await store.getWindows();
  assert.deepEqual(stored.filter((w) => w.type === 'maintenance').map((w) => w.name),
    ['Saturday window', 'Sunday window', 'Tuesday evening window', 'Thursday evening window']);
  assert.equal(stored.filter((w) => w.type === 'freeze').length, 1);
  assert.deepEqual(stored.map(({ id, start, end }) => [id, iso(start), iso(end)]), [
    ['w-sat', '2026-12-26T05:00', '2026-12-26T11:00'],
    ['w-sun', '2026-12-27T05:00', '2026-12-27T11:00'],
    ['w-tue', '2026-12-30T03:00', '2026-12-30T07:00'],
    ['w-thu', '2027-01-01T03:00', '2027-01-01T07:00'],
    ['f-qe', '2026-12-28T13:00', '2026-12-30T01:00'],
  ]);
  const plan = await svc.propose(context);
  const counts = { changes: totals.changes, overlaps: totals.naive, outages: totals.collisions,
    moves: plan.moves.length, after: plan.after.collisions, weekendWindows: stored.filter((w) => ['w-sat', 'w-sun'].includes(w.id)).length,
    allMaintenance: stored.filter((w) => w.type === 'maintenance').length };
  assert.deepEqual(counts, { changes: 25, overlaps: 38, outages: 3, moves: 6, after: 0, weekendWindows: 2, allMaintenance: 4 });
  console.log('DEMO', JSON.stringify(counts));
});


test('the cutoff describes the local search horizon and includes the full last opening', () => {
  const at = stamp('2027-03-10T09:01Z');
  const state = { settings: { tz: bogota, windowRules: [monthly] }, windows: [] };
  const rows = windows.schedulingWindows(state, at);
  assert.equal(iso(windows.safeStartHorizon(state, at, rows)), '2027-06-18T09:01');
  assert.match(windows.noSafeTimeText(state, at, rows), /No safe time found through Fri, Jun 18, 04:01 UTC-05:00\./);
  const last = { id: 'ends-later', name: 'Last opening', weekday: 3, start: '03:00', end: '07:00' };
  const onlyWeekly = { settings: { tz: bogota, windowRules: [last] }, windows: [] };
  const openings = windows.schedulingWindows(onlyWeekly, at);
  assert.equal(iso(windows.safeStartHorizon(onlyWeekly, at, openings)), '2027-04-07T12:00');
});

site('the plan can move an outage to a later monthly date when the first date is frozen', async (_, advance) => {
  const from = stamp('2027-03-10T09:01Z');
  advance(from - Date.now());
  const blocked = stamp('2027-04-14T03:00Z');
  await store.commitMap(map, { tz: bogota, windowRules: [monthly], freezes: [{
    id: 'hold', name: 'April freeze', start: blocked, end: blocked + 6 * hour,
  }] }, []);
  item('a', blocked); item('b', blocked);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.after.collisions, 0);
  assert.equal(plan.moves.length, 1);
  assert.match(plan.moves[0].toLabel, /Tue, May 11, 22:00/);
});

test('safe-start search with 250 changes returns three starts for either cadence', (testContext) => {
  const t = stamp('2027-03-10T09:01Z');
  testContext.mock.method(Date, 'now', () => t - 1);
  const changes = Array.from({ length: 250 }, (_, i) => ({
    id: 'job-' + i, cis: [i % 2 ? 'a' : 'b'], start: t + (2 + i * 7) * hour, end: t + (3 + i * 7) * hour,
  }));
  for (const rule of [weekly, monthly]) {
    const settings = { tz: bogota, bufferMin: 30, windowRules: [rule] };
    const state = { topology: map, settings, changes, windows: [] };
    const request = { state, list: ['a'], mode: {}, t, tz: bogota, dur: 60, known: new Set(['a', 'b', 'c']) };
    const run = () => {
      let report;
      findStarts(request, windows.schedulingWindows(state, t), (value) => { report = value; });
      assert.equal(report.starts.length, 3);
    };
    run();
    if (process.env.LP_MONTHLY_BENCHMARK === '1') {
      for (let i = 0; i < 10; i++) run();
      const samples = Array.from({ length: 50 }, () => {
        const start = performance.now();
        run();
        return performance.now() - start;
      }).sort((a, b) => a - b);
      const label = rule.repeat || 'weekly';
      console.log('BENCH', label, 'n=50 median=' + ((samples[24] + samples[25]) / 2).toFixed(3) + ' ms p95=' + samples[47].toFixed(3) + ' ms');
    }
  }
});
