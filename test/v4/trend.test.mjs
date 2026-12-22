import assert from 'node:assert/strict';
import test from 'node:test';
import { context, day, enable, evaluationDemo, handlers, item, jira, memory, minute, site, start, store, svc } from '../v3/site.mjs';
import { boardTrend, trendPoint, upsertTrend } from '../../src/backend/trend.js';

const risk = { outages: 3, noSpare: 1, costAtRisk: 101700 };
const clear = { outages: 0, noSpare: 0, costAtRisk: 0 };
const history = () => memory.get('schedule-index').trend || [];
const board = () => svc.board({ facts: false, details: false });

test('Daily risk uses site midnight, with one reading even when the local clock repeats', () => {
  const tz = 'America/New_York';
  const readings = { collisions: 3, exposures: 1, costAtRisk: 101700, downtimeCost: 103200, name: 'Private' };
  const at = (h, m) => trendPoint(readings, tz, Date.UTC(2026, 10, 1, h, m));
  const first = at(3, 59);
  assert.deepEqual(first, { day: '2026-10-31', ...risk });
  let days = upsertTrend(undefined, first);
  assert.deepEqual(boardTrend(days), []);
  for (const sample of [at(4, 0), at(5, 30), at(6, 30)]) days = upsertTrend(days, sample);
  assert.deepEqual(days, [first, { day: '2026-11-01', ...risk }]);
  assert.deepEqual(boardTrend(days), [{ day: 'Sat, Oct 31', ...risk }, { day: 'Sun, Nov 1', ...risk }]);
});

test('Daily risk retains 60 observations and displays the newest 14 days with data across New Year', () => {
  let days = [];
  for (let i = 0; i < 65; i++) {
    const point = trendPoint({ collisions: i, exposures: 0, costAtRisk: 0 }, 'UTC', Date.UTC(2026, 10, 1 + i));
    days = upsertTrend(days, point);
  }
  assert.equal(days.length, 60);
  assert.equal(days[0].day, '2026-11-06');
  assert.equal(days[59].day, '2027-01-04');
  const visible = boardTrend(upsertTrend(days, { day: '2026-12-31', ...clear }));
  assert.equal(visible.length, 14);
  assert.deepEqual(visible[0], { day: 'Tue, Dec 22', ...clear, outages: 51 });
  assert.deepEqual(visible.at(-5), { day: 'Thu, Dec 31', ...clear });
  assert.deepEqual(visible.at(-1), { day: 'Mon, Jan 4', ...clear, outages: 64 });
});

test('The board admits only anonymous numeric totals from stored daily points', () => {
  const dayOne = { day: '2026-12-21', ...risk, key: 'OPS-42', summary: 'Private' };
  const points = [dayOne, { ...dayOne, day: '2026-12-22', outages: 'OPS-42' },
    { ...dayOne, day: '2026-12-23', costAtRisk: null }, { ...dayOne, day: '2026-12-32' }];
  assert.deepEqual(boardTrend(points), []);
  assert.deepEqual(boardTrend([...points, { day: '2026-12-25', ...clear }]),
    [{ day: 'Mon, Dec 21', ...risk }, { day: 'Fri, Dec 25', ...clear }]);
});

site('Hourly checks and Apply update one site point per day without inventing readings between visits', async (_, advance) => {
  await evaluationDemo(advance);
  const before = await board();
  assert.deepEqual(before.trend, []);
  assert.deepEqual([before.totals.naive, before.totals.collisions, before.totals.exposures, before.totals.costAtRisk],
    [38, 3, 1, 101700]);
  assert.deepEqual(history(), []);
  await handlers.hourlySync();
  assert.deepEqual(history(), [{ day: '2026-12-21', ...risk }]);
  assert.deepEqual((await board()).trend, []);

  advance(day);
  await svc.boardMaintenance();
  assert.deepEqual((await board()).trend, []);
  advance(day);
  await handlers.hourlySync();
  const previous = { day: 'Mon, Dec 21', ...risk };
  const current = { day: 'Wed, Dec 23', ...risk };
  assert.deepEqual((await board()).trend, [previous, current]);
  jira.users.reader = { perms: {} };
  jira.user = 'reader';
  const restricted = await board();
  assert.deepEqual(restricted.changes, []);
  assert.deepEqual(restricted.trend, [previous, current]);
  jira.user = 'admin';

  const plan = await svc.propose(context);
  const result = await svc.apply(context, plan.id);
  assert.equal(result.applied.length, 6);
  assert.deepEqual([result.after.collisions, result.after.exposures, result.after.costAtRisk], [0, 0, 0]);
  assert.deepEqual(history(), [{ day: '2026-12-21', ...risk }, { day: '2026-12-23', ...clear }]);
  assert.deepEqual((await board()).trend, [previous, { day: 'Wed, Dec 23', ...clear }]);
  const stale = await store.getRevision();
  await svc.resetDemo();
  assert.deepEqual(history(), []);
  // A reading computed before the reset can arrive after the new schedule.
  await store.withWriter(() => store.recordTrend(stale, { day: '2026-12-23', ...clear }));
  assert.deepEqual(history(), []);
  assert.deepEqual((await board()).trend, []);
});

site('A requested Rovo move records the checked result only after a successful write', async (_, advance) => {
  const job = await evaluationDemo(advance);
  const ask = (start) => handlers.actSetChangeWindow({ key: job.key, start }, { principal: context });
  assert.match(await ask('2026-12-26 03:40'), /outage/i);
  assert.deepEqual(history(), []);
  assert.match(await ask('2026-12-27 02:00'), /3 outages → 2/);
  const { totals } = await board();
  assert.deepEqual(history(), [{ day: '2026-12-21', outages: 2, noSpare: 2, costAtRisk: totals.costAtRisk }]);
});

site('An incomplete hourly search leaves a gap even when an older schedule is cached', async (_, advance) => {
  item('a', start + day);
  item('b', start + day);
  await enable();
  jira.searchError = 'Read failed';
  await handlers.hourlySync();
  assert.equal((await store.getSettings()).source.lastSync.partial, true);
  assert.deepEqual(history(), []);
  delete jira.searchError;
  advance(day);
  await handlers.hourlySync();
  // The fixture prices 60 minutes of work plus 30 minutes of rollback at $600/hour.
  assert.deepEqual(history(), [{ day: '2027-01-05', outages: 1, noSpare: 0, costAtRisk: 900 }]);
  assert.deepEqual((await board()).trend, []);
});

site('Hourly no-spare counts include the same standalone warning promoted by a window boundary as the board', async (_, advance) => {
  await evaluationDemo(advance, false);
  const { topology, windows, settings } = await store.readState();
  const sat = windows.find((w) => w.id === 'w-sat');
  const split = sat.start + 250 * minute;
  await store.commitMap(topology, settings, [{ ...sat, end: split }, { ...sat, id: 'late', start: split }]);
  const { totals, revision } = await board();
  assert.equal(totals.exposures, 2);
  await handlers.hourlySync();
  assert.equal(await store.getRevision(), revision, 'a daily observation must not invalidate a plan');
  assert.deepEqual(history(), [{ day: '2026-12-21', ...risk, noSpare: 2 }]);
});

site('Loading and removing the demo separate site history from sample readings', async (_, advance) => {
  await handlers.hourlySync();
  assert.deepEqual(history(), [{ day: '2027-01-04', ...clear }]);
  await evaluationDemo(advance, false);
  assert.deepEqual(history(), []);
  await handlers.hourlySync();
  assert.deepEqual(history(), [{ day: '2026-12-21', ...risk }]);
  await svc.removeDemo({ deleteIssues: false });
  assert.deepEqual(history(), []);
  assert.deepEqual((await board()).trend, []);
});
