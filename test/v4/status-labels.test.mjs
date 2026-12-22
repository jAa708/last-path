import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, text } from '../review-ui.cjs';
import { site, svc, context } from '../v3/site.mjs';

// The offline renderer exposes UI Kit props, not pixels. Check both levels:
// the parent can wrap between labels, and each label can wrap within itself.
async function checkLabel(props, expected, tone) {
  const render = await mount('statusLabel', 'StatusLabel', props);
  const label = render();
  assert.equal(label.text, expected);
  assert.equal(label.child('Text').maxLines, undefined);
  assert.equal(label.child('Box').xcss.maxWidth, '100%');
  if (tone) assert.equal(label.child('Box').xcss.backgroundColor, 'color.background.' + tone);
  assert.ok(!label.nodes.some((n) => n.type === 'Lozenge'));
}

test('Window header keeps all six counts readable together, including singular and plural amber', async () => {
  const totals = { changes: 1000, naive: 2345, collisions: 3, exposures: 1, alone: 2, unchecked: 12, freeze: 1, coveredCollisions: 23 };
  const w = { label: 'Saturday night', totals, collisions: [], exposures: [], alone: [] };
  const render = await mount('board', 'WindowHeader', { w });
  const header = render().child('Inline');
  assert.ok(header.shouldWrap);
  const labels = header.children.filter((n) => n.type === 'StatusLabel');
  assert.equal(labels.length, 6);
  await checkLabel(labels[0].props, '3 outages', 'danger');
  await checkLabel(labels[1].props, '1 combination with no spare left', 'warning');
  await checkLabel(labels[2].props, '2 planned outages', 'discovery');
  await checkLabel(labels[3].props, '12 not checked', 'neutral');
  await checkLabel(labels[4].props, '1 change in a freeze', 'warning');
  await checkLabel(labels[5].props, '23 during planned downtime', 'discovery');
  const other = render({ w: { ...w, totals: { exposures: 1000 } } });
  await checkLabel(other.child('StatusLabel'), '1000 combinations with no spare left', 'warning');
});

test('Collision labels keep large amounts and their planned outage attribution intact', async () => {
  const ev = { services: [{ name: 'Billing', minutes: 45, users: 20 }], changes: [], costAtRisk: 123456789 };
  const render = await mount('board', 'Collision', { ev });
  await checkLabel(render().child('StatusLabel'), 'about $123456789 at risk', 'danger');
  await checkLabel(render({ ev: { ...ev, coveredByPlanned: true } }).child('StatusLabel'),
    'counted under the planned outage', 'discovery');
});

test('Plan purposes fit narrow cells and before/after values wrap as a unit', async () => {
  const purpose = await mount('board', 'Purpose', { m: {} });
  for (const [m, label, tone] of [
    [{ kind: 'free' }, 'Frees a slot', 'information'],
    [{ partial: true }, 'Partial improvement', 'warning'],
    [{ kind: 'exact', effect: 'redundancy' }, 'Gives back a spare', 'information'],
    [{ kind: 'exact', effect: 'outage' }, 'Removes an outage', 'success'],
  ]) await checkLabel(purpose({ m }).child('StatusLabel'), label, tone);
  const from = '$123,456,789';
  const to = '$1,000';
  const render = await mount('board', 'Delta', { label: 'At risk', from, to, good: true });
  const group = render().find((p, n) => n.type === 'Inline' && p.shouldWrap, 'wrapping delta');
  assert.deepEqual(group.children.map((n) => n.type), ['Heading', 'Icon', 'Heading']);
  assert.equal(group.children[1].props.glyph, 'arrow-right');
  assert.deepEqual([text(group.children[0]), text(group.children[2])], [from, to]);
});

test('Board table and sidebar use the same wrapping verdict beside a long date', async () => {
  // The shallow renderer passes the status string through verdictOf as the display text.
  const status = 'No spare left';
  const when = 'Saturday 00:00 to Saturday 06:00 (UTC+12:00)';
  const change = { id: '1', status, when, cis: ['a'], partners: [] };
  const data = { changes: [change], totals: { changes: 1, exposures: 1 }, windows: [] };
  const table = await mount('board', 'App', {}, async () => data);
  await checkLabel(table().child('StatusLabel'), status);
  const view = { status, change, collisions: [], exposures: [], servicesTouched: [] };
  const panel = await mount('panel', 'Verdict', { view });
  const header = panel().child('Inline');
  assert.ok(header.shouldWrap);
  assert.equal(text(header.children), status + ' ' + when);
  await checkLabel(panel().child('StatusLabel'), status);
});

site('An extended rollback still shows its continuation and explains the shared count', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  assert.equal((await svc.setBuffer({ minutes: 60 })).ok, true);
  const data = await svc.board();
  const app = await mount('board', 'App', {}, async () => data);
  const section = async (id) => {
    const props = app().find((p, n) => n.type === 'WindowSection' && p.w.id === id, id);
    return (await mount('board', 'WindowSection', props))();
  };
  const saturday = await section('w-sat');
  const outside = await section('other');
  const tail = outside.child('Collision');
  const counts = () => app().nodes.filter((n) => n.type === 'Step').map((n) => n.props.value);
  const original = saturday.find((p, n) => n.type === 'Collision' && p.ev.id === tail.ev.id, 'SSO outage');
  const card = await mount('board', 'Collision', original);
  assert.deepEqual(counts(), [38, 3]);
  assert.equal(original.ev.end, tail.ev.start);
  assert.match(card().text, /each need only 40 minutes of their booked windows/);
  assert.doesNotMatch(card().text, /counts it once/);
  assert.match(card(tail).text, /earlier section.*counts it once/);
  assert.doesNotMatch(card(tail).text, /A plain overlap check misses this one/);
  assert.ok(!card(tail).text.includes(tail.ev.id));
});

test('A window that becomes safe draws its changes at once, and a busy or finished one stays short', async () => {
  const row = (key, status) => ({ key, status, leftPct: 0, widthPct: 10 });
  const render = await mount('parts', 'Timeline', { t: { rows: [row('A-1', 'red'), row('A-2', 'green')], bands: [], ticks: [] } });
  const drawn = (view) => view.nodes.filter((n) => n.type === 'Lane').map((n) => n.props.link);
  assert.deepEqual(drawn(render()), ['A-1']);
  // The same mounted component, after the new times were applied.
  const calm = { t: { rows: [row('A-1', 'green'), row('A-2', 'green')], bands: [], ticks: [] }, highlight: ['A-1'] };
  assert.deepEqual(drawn(render(calm)), ['A-1', 'A-2']);
  render(calm).button('Show only changes at risk').onClick();
  assert.deepEqual(drawn(render(calm)), ['A-1']);
  assert.deepEqual(drawn(render({ t: { rows: [row('A-3', 'done')], bands: [], ticks: [] } })), []);
});

site('Demo shows the SSO outage once on Saturday and explains both exact-time steps in order', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const data = await svc.board();
  const app = await mount('board', 'App', {}, async () => data);
  assert.deepEqual(app().nodes.filter((n) => n.type === 'Step').map((n) => n.props.value), [38, 3]);
  assert.ok(!app().nodes.some((n) => n.type === 'WindowSection' && n.props.w.id === 'other'));
  const props = app().find((p, n) => n.type === 'WindowSection' && p.w.id === 'w-sat', 'Saturday');
  const saturday = (await mount('board', 'WindowSection', props))();
  assert.equal(saturday.nodes.filter((n) => n.type === 'Collision').length, 3);
  const sso = saturday.find((p, n) => n.type === 'Collision' && p.ev.services.some((s) => s.id === 'login'), 'SSO outage');
  assert.equal(sso.ev.end, props.w.end);
  const card = (await mount('board', 'Collision', sso))();
  assert.doesNotMatch(card.text, /counts it once|needs only/);
  assert.equal(card.text.match(/each need only 40 minutes/g)?.length, 1);
  assert.match(card.text, /up to 70 min each\./);
  assert.equal(card.child('CardTitle').tag.text, 'Exact times not set');
  const schedule = (await mount('board', 'WindowSchedule', app().find((p, n) => n.type === 'WindowSchedule' && p.w.id === 'w-sat', 'Saturday schedule')))();
  const timeline = (await mount('parts', 'Timeline', schedule.child('Timeline')))();
  const lanes = timeline.nodes.filter((n) => n.type === 'Lane').map((n) => n.props);
  const band = lanes.find((row) => row.name === 'Exact time not set');
  assert.equal(band.parts[0].pct, 100);
  const booked = band.parts[0].bg;
  assert.equal(booked, 'color.background.accent.blue.subtler');
  assert.ok(lanes.find((row) => row.name === 'Outage').parts.every((part) => part.pct < 100));
  for (const c of sso.ev.changes) {
    assert.equal(lanes.find((row) => row.name.startsWith(c.key + ' · ')).parts[1].bg, booked);
  }
  assert.match((await mount('parts', 'Legend', timeline.child('Legend')))().text, /Exact time not set/);
  const plan = await svc.propose(context);
  const proposal = await mount('board', 'Plan', { plan });
  const rows = proposal().child('DynamicTable').rows.filter((_, i) => plan.moves[i].kind === 'exact');
  assert.equal(rows.length, 2);
  for (const [i, slot, effect] of [
    [0, '00:00 – 00:40', 'Part of the fix'], [1, '01:10 – 01:50', 'Removes an outage'],
  ]) {
    const cell = (key) => rows[i].cells.find((c) => c.key === key).content;
    assert.equal(cell('k').type, 'Checkbox');
    assert.equal(text(cell('why')), 'Set an exact time: the booking becomes these 40 minutes');
    assert.ok(text(cell('f')).includes('00:00 – 05:30'));
    assert.ok(text(cell('t')).includes(slot));
    const purpose = await mount('board', 'Purpose', cell('why').props.children.find((n) => n.type === 'Purpose').props);
    await checkLabel(purpose().child('StatusLabel'), effect);
  }
});
