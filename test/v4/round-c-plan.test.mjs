import assert from 'node:assert/strict';
import test from 'node:test';
import { range } from '../../src/backend/time.js';
import { mount, text } from '../review-ui.cjs';
import { context, handlers, jira, site, svc } from '../v3/site.mjs';

const zone = 'America/Bogota';
const cell = (row, key) => row.cells.find((c) => c.key === key).content;

site('Bogotá demo renders the proposed sequence and upcoming windows with unchanged totals', async (_, advance) => {
  advance(Date.UTC(2026, 11, 21, 20) - Date.now());
  jira.projects.ITC = { ...jira.projects.OPS, key: 'ITC' };
  jira.users.admin.perms.ITC = jira.users.admin.perms.OPS;
  await svc.seed({ projectKey: 'ITC', tz: zone, confirmReplace: true });
  const board = await svc.board();
  assert.deepEqual([board.totals.naive, board.totals.collisions, board.totals.costAtRisk], [38, 3, 101700]);
  const app = await mount('board', 'App', {}, async (name) => {
    if (name === 'propose') return svc.propose(context);
    return board;
  });
  await app().button('Find safe times for 3 outages').onClick();
  const props = app().child('Plan');
  const { plan } = props;
  assert.deepEqual([plan.moves.length, plan.before.collisions, plan.after.collisions, plan.before.costAtRisk, plan.after.costAtRisk],
    [6, 3, 0, 101700, 0]);
  const card = await mount('board', 'Plan', props);
  card().button('How this plan was made').onClick();
  const proposal = card();
  const rows = proposal.child('DynamicTable').rows;
  const exact = rows[plan.moves.findIndex((m) => m.key === 'ITC-3')];
  assert.equal(cell(exact, 'k').type, 'Checkbox');
  assert.equal(cell(exact, 'k').props.label, 'ITC-3');
  assert.equal(text(cell(exact, 'why')), 'Set an exact time: the booking becomes these 40 minutes');
  assert.equal(text(cell(exact, 'f')), 'Sat, Dec 26, 00:00 – 05:30');
  assert.equal(text(cell(exact, 't')), 'Sat, Dec 26, 00:00 – 00:40');
  assert.match(proposal.text, /Times are in America\/Bogota \(UTC-05:00\)\./);
  for (const row of rows) assert.doesNotMatch(text(cell(row, 'f')) + text(cell(row, 't')), /UTC/);

  const firstReason = 'ITC-5 + ITC-6 + ITC-7 together take down Online store. Moving ITC-5 removes the overlap.';
  const laterReason = 'Once ITC-5 moves, ITC-6 + ITC-7 leave Online store with no spare. Moving ITC-6 gives back the spare.';
  const onlineStore = board.windows.flatMap((w) => w.collisions).find((c) => c.services.some((s) => s.name === 'Online store'));
  const finding = await mount('board', 'Collision', { ev: onlineStore });
  finding().child('RowActions').onToggle();
  const out = finding();
  assert.match(out.text, /No spare left around this outage · ITC-5 \+ ITC-6/);
  assert.ok(text(cell(rows[0], 's')).includes(firstReason));
  assert.ok(text(cell(rows[plan.moves.findIndex((m) => m.key === 'ITC-6')], 's')).includes(laterReason));
  assert.match(plan.moves.find((m) => m.key === 'ITC-4').reason, /^ITC-3 \+ ITC-4 together take down/);
  const [prose, json] = (await handlers.actProposeReslot({}, { principal: context })).split('\n```json\n');
  assert.ok(prose.includes(firstReason) && prose.includes(laterReason));
  const report = JSON.parse(json.slice(0, -4));
  assert.equal(report.moves.find((m) => m.key === 'ITC-6').reason, laterReason);

  const upcoming = (await mount('connect', 'WindowsEditor', { tz: zone, demo: true }, async (name) => {
    assert.equal(name, 'windowsGet');
    return svc.windowsGet();
  }))();
  const saturday = upcoming.child('DynamicTable').rows.find((row) => cell(row, 'name') === 'Saturday window');
  assert.equal(text(cell(saturday, 'type')), 'Window');
  assert.equal(cell(saturday, 'when'), 'Sat, Dec 26, 00:00 – 06:00 UTC-05:00');
  assert.doesNotMatch(upcoming.text, /UTC-05:00 –/);
});

test('plan time cells keep their offsets when any times use different offsets', async () => {
  const zone = 'America/New_York';
  const utc = (day, hour, min = 0) => Date.UTC(2027, 2, day, hour, min);
  const makeMove = (key, a, b, c, d) => ({ id: key, key, fromLabel: range(a, b, zone), toLabel: range(c, d, zone) });
  const differentRows = [
    makeMove('OPS-1', utc(13, 6), utc(13, 7), utc(13, 8), utc(13, 9)),
    makeMove('OPS-2', utc(14, 8), utc(14, 9), utc(14, 10), utc(14, 11)),
  ];
  const crossing = [makeMove('OPS-1', utc(14, 6, 30), utc(14, 7, 30), utc(14, 8), utc(14, 9))];
  for (const moves of [differentRows, crossing]) {
    const card = await mount('board', 'Plan', { plan: { zone, moves, before: {}, after: {} } });
    card().button('How this plan was made').onClick();
    const view = card();
    assert.match(view.text, /Times are in America\/New_York\./);
    const rows = view.child('DynamicTable').rows;
    assert.deepEqual(rows.map((row) => [text(cell(row, 'f')), text(cell(row, 't'))]),
      moves.map((m) => [m.fromLabel, m.toLabel]));
  }
  assert.match(crossing[0].fromLabel, /01:30 UTC-05:00 – 03:30 UTC-04:00/);
});

test('Coming up keeps both offsets across a clock change and shows UTC once', async () => {
  const windows = async (tz, start, end) => (await mount('connect', 'WindowsEditor', { tz, demo: true }, async () => ({
    upcoming: [{ id: 'freeze', type: 'freeze', name: 'Night freeze', start, end }],
  })))().child('DynamicTable').rows[0];
  const start = Date.UTC(2027, 2, 14, 6, 30);
  const end = Date.UTC(2027, 2, 14, 7, 30);
  const local = await windows('America/New_York', start, end);
  assert.equal(cell(local, 'name'), 'Night freeze');
  assert.equal(text(cell(local, 'type')), 'Freeze');
  assert.equal(cell(local, 'when'), 'Sun, Mar 14, 01:30 UTC-05:00 – 03:30 UTC-04:00');
  const utc = await windows('UTC', start, end);
  assert.equal(cell(utc, 'when'), 'Sun, Mar 14, 06:30 – 07:30 UTC');
  assert.doesNotMatch(cell(utc, 'when'), /UTC –/);
});
