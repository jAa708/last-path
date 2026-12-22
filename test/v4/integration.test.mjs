import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mount } from '../review-ui.cjs';
import { config, context, edits, enable, features, from, handlers, item, jira, map, minute, payload, site, start, store,
  stored, subject, svc, time, to, destinations } from '../v3/site.mjs';
import { moveNotice, sourceProblem } from '../../src/frontend/forms.js';
import { parseWork, serviceImpacts } from '../../src/backend/work.js';

const book = (ci, labels, offset = 0, length = 60) => {
  const issue = item(ci, start + offset * minute, length);
  issue.labels.push(...labels.map((x) => 'last-path-' + x));
  return issue;
};
const pool = (ids, k = 1) => ({
  cis: [...'abcdefgh'].map((id) => ({ id })), groups: [],
  services: [{ id: 'shop', name: 'Shop', structure: { k, of: [...ids].map((ci) => 'ci:' + ci) },
    costPerHour: 600, offHoursCostPerHour: 120 }],
});
const pack = async () => {
  const { key } = await features.cabPack(context);
  return JSON.stringify([...jira.issues.values()].find((i) => i.key === key).description);
};
const check = (batchSize, rolling, configurationItems = 'a,b,c,d,e,f,g,h') =>
  handlers.actCheckWindow({ configurationItems, start: time(start), batchSize, rolling });
const admin = (name, payload) => handlers.adminHandler[name]({ payload, context });
const bridge = async (name, payload) => {
  const result = await admin(name, payload);
  assert.equal(result.ok, true, result.error);
  return result.data;
};

test('count, percentage and rolling labels round before choosing a winner and reject non-integers', () => {
  const mode = (...labels) => parseWork(labels.map((s) => 'LAST-PATH-' + s), 8);
  for (const [label, expected] of [['rolling', 1], ['batch-1', 1], ['batch-2', 2],
    ['batch-1pct', 1], ['batch-26pct', 3], ['batch-100pct', 8], ['batch-9', 8]]) {
    const result = mode(label);
    assert.equal(result.batchSize, expected);
    assert.equal(result.rolling, expected < 8);
    if (expected === 8) assert.match(result.batchText, /batch covers all items/);
  }
  for (const bad of ['0', '-1', '1.2', 'abc', '150pct', '25%', '0pct', '']) {
    const invalid = mode('batch-' + bad);
    assert.equal(invalid.rolling, false);
    assert.match(invalid.labelWarning, /Ignored invalid labels/);
  }
  const result = mode('rolling', 'batch-25pct', 'batch-3', 'batch-0');
  assert.match(result.batchText, /Rolling \(3 items at a time\).*Using last-path-batch-3/);
  assert.match(result.labelWarning, /last-path-batch-0/);
});

test('durations are positive, unambiguous, and strictly inside the unbuffered booking', () => {
  const mode = (...labels) => parseWork(labels.map((s) => 'last-path-downtime-' + s), 2, start, start + 180 * minute);
  for (const [s, n] of [['20m', 20], ['90m', 90], ['2h', 120], ['1H30M', 90], ['1m', 1]]) assert.equal(mode(s).downtimeMin, n);
  for (const s of ['180m', '3h1m', '0m', '0h0m', '-2h', '1.5h', '1h60m', 'm20', '']) {
    assert.match(mode(s).labelWarning, /shorter than the booked window/);
    assert.equal(mode(s).downtimeMin, undefined);
  }
  assert.equal(mode('20m', '0m').downtimeMin, 20);
  assert.equal(mode('1h30m', '90m').downtimeMin, 90);
  assert.equal(mode('20m', '90m').downtimeMin, undefined);
  assert.match(mode('20m', '90m').labelWarning, /Conflicting/);
});

site('reserved prefixes fail in both editors and reserved labels never enter the item list', async () => {
  const ciField = { id: 'labels', name: 'Labels', kind: 'labels' };
  for (const ciPrefix of ['last-', 'LAST-PATH-BATCH-', 'last-path-downtime-', 'last-path-batch-bad-']) {
    const form = { ...config, ciField, ciPrefix, pinJql: '' };
    assert.match(sourceProblem(form, form), /reserves/);
    const result = await svc.sourcePreview(form);
    assert.equal(result.ok, false);
    assert.match(result.error, /reserved labels/);
  }
  const change = book('a', ['batch-25pct', 'downtime-5m', 'batch-bad']);
  change.labels.push('CI:a', 'ci:b');
  await enable({ ...config, ciField, ciPrefix: 'ci:' });
  assert.deepEqual(stored(change).cis, ['a', 'b']);
  assert.equal(stored(change).batchSize, 1);
});

site('preview, property, board, diagram, sidebar, Rovo, MCP and CAB use the same largest wave', async () => {
  await store.commitMap(pool('abc'), { tz: 'UTC', bufferMin: 0 });
  const a = book('a,b,d,e,f,g,h,g', ['rolling', 'batch-1', 'BATCH-25PCT', 'batch-abc', 'downtime-20m'], 0, 360);
  const b = book('c', ['pinned']);
  const preview = (await svc.sourcePreview(config)).sample.find((r) => r.key === a.key);
  const summary = /Rolling \(25 % = 2 of 7 items at a time\).*Using last-path-batch-25pct/;
  assert.match(preview.batchText, summary);
  assert.match(preview.labelWarning, /batch-abc/);
  await enable();
  const board = await svc.board();
  const w = board.windows.find((win) => win.collisions.length);
  const event = w.collisions[0];
  assert.equal(board.totals.collisions, 1);
  assert.equal(event.costAtRisk, 40); // 20 minutes at $120/h, no rollback
  assert.equal(event.unfixedMinutes, 20);
  assert.equal(w.totals.costAtRisk, board.totals.costAtRisk);
  assert.match(w.totals.costBasis, /outside business hours, \$120\/h/);
  assert.deepEqual(event.lastPath.sort(), ['a', 'b', 'c']);
  assert.ok(event.diagrams[0].elements[0].members.every((m) => m.state === 'down'));
  assert.match(event.downtimeText, /needs only 20 minutes of its 6-hour window/);
  const v = await svc.issueView(subject(a));
  assert.equal(v.status, 'red');
  assert.match(v.batchText, summary);
  assert.match(v.labelWarning, /batch-abc/);
  await svc.syncVerdicts();
  assert.equal(a.props['last-path'].batchSize, 2);
  assert.equal(a.props['last-path'].verdict, 'outage');
  for (const text of [await handlers.actListCollisions({}), await handlers.actExplainChange({ issueKey: b.key }),
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: time(start) }), await pack()]) {
    assert.match(text, summary);
    assert.match(text, /batch-abc/);
    assert.match(text, /needs only 20 minutes/);
    assert.match(text, /outside business hours, \$120\/h/);
  }
  const panel = (await mount('panel', 'Verdict', { view: v, links: {} }))();
  assert.match(panel.text, /Rolling \(25 % = 2 of 7 items at a time\)/);
  assert.doesNotMatch(panel.text, /last-path-batch-25pct/);
  assert.match(panel.text, /outside business hours/);
  const finding = await mount('board', 'Collision', { ev: event });
  finding().child('RowActions').onToggle();
  const card = finding();
  assert.match(card.text, /needs only 20 minutes/);
  assert.match(card.text, /outside business hours/);
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].kind, 'exact');
  assert.match(plan.moves[0].batchText, summary);
  assert.equal(plan.after.collisions, 0);
  a.labels = ['last-path', 'last-path-batch-1'];
  assert.equal((await svc.board()).totals.collisions, 0);
  await assert.rejects(svc.apply(context, plan.id), /changed|out of date/);
  assert.equal(edits().length, 0);
});

site('check-window validates both inputs, rounds percentages once, and never writes', async () => {
  await store.commitMap(pool('ab'), { tz: 'UTC' });
  item('a', start + 240 * minute); await enable();
  const answer = await check('25%');
  assert.match(answer, /Rolling \(25 % = 2 of 8 items at a time\)/);
  assert.match(answer, /Planned outage/);
  assert.match(await check(2), /Rolling \(2 items at a time\)/);
  assert.match(await check('1', true), /No service depends on c, d, e, f, g, h in this map/);
  assert.match(await check('1', true, 'a,b'), /On its own: safe/);
  assert.match(await check('12%', 'true'), /1 of 8/);
  assert.match(await check('100%', false), /batch covers all items/);
  assert.match(await check('25%', true), /disagree.*batchSize alone/);
  assert.match(await check(2, false), /disagree/);
  assert.match(await check(2, true, 'a'), /disagree/);
  for (const bad of [false, [], 0, 2.5, '26pct', '0%', '101%', '-3']) assert.match(await check(bad), /whole number.*Nothing was saved/);
  const noBatch = await check();
  for (const blank of [null, '', '   ']) assert.equal(await check(blank), noBatch);
  assert.match(await check('50%', undefined, 'a,a,b'), /1 of 2/);
  assert.equal(edits().length, 0);
});

site('exact time is written and confirmed in Jira once and explained in the plan and internal comment', async () => {
  const a = book('a', ['downtime-20m'], 0, 360);
  const b = book('b', ['pinned']);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.before.costAtRisk, 500); // 20 minutes + 30 rollback at $600/h
  assert.equal(plan.after.costAtRisk, 0);
  const [move] = plan.moves;
  assert.equal(move.kind, 'exact');
  assert.equal(move.key, a.key);
  assert.deepEqual(move.to, { start: start + 90 * minute, end: start + 110 * minute });
  const screen = (await mount('board', 'Plan', { plan }))();
  assert.match(screen.text, /Set an exact time/);
  assert.match(await handlers.actProposeReslot({}, { principal: context }), /Set an exact time for OPS-1/);
  const receipt = await svc.apply(context, plan.id);
  assert.equal(receipt.applied[0].kind, 'exact');
  assert.match(moveNotice(receipt), /Set an exact time for/);
  assert.equal(receipt.after.collisions, 0);
  assert.equal(edits().length, 1);
  assert.equal(edits()[0].who, 'admin');
  assert.equal(Date.parse(a.fields[from]), move.to.start);
  assert.equal(Date.parse(a.fields[to]), move.to.end);
  assert.equal(Date.parse(b.fields[from]), start);
  assert.equal(a.comments[0].properties[0].value.internal, true);
  assert.match(JSON.stringify(a.comments), /set an exact time inside the booked window/);
  assert.equal(stored(a).downtimeMin, undefined);
  assert.match(stored(a).labelWarning, /shorter than/);
  assert.equal((await svc.issueView(subject(a))).labelWarning, undefined);
  await svc.syncNow();
  assert.equal((await svc.propose(context)).moves.length, 0);
  await assert.rejects(svc.apply(context, plan.id), /expired/);
});

site('the demo gives one booking caveat per finding on the board, sidebar, shared Rovo/MCP actions and CAB pack', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const { saturday, demoRefs } = await store.getSettings();
  const a = jira.issues.get(demoRefs.D03);
  const b = jira.issues.get(demoRefs.D04);
  const expected = `${a.key} and ${b.key} each need only 40 minutes of their booked windows, so setting exact times could clear this risk within those windows.`;
  const board = await svc.board();
  const card = board.windows.flatMap((w) => w.collisions).find((e) => e.changes.some((c) => c.key === a.key));
  const view = await svc.issueView(subject(b));
  const caveat = 'the times inside the bookings are not fixed yet';
  const once = (text, phrase) => assert.equal(text.split(phrase).length, 2, text);
  const prose = (result) => result.split('\n```json')[0];
  assert.deepEqual([card.costAtRisk, view.collisions[0].costAtRisk, board.totals.costAtRisk], [35700, 35700, 101700]);
  const app = await mount('board', 'App', {}, async () => board);
  app().button('How this was checked').onClick();
  assert.match(app().text, /the longest joint outage each service could have \(up to 70 min per service\)/);
  assert.match(app().text, /up to \$101700 at risk, rollback time included, at the illustrative rates in your map/);
  const plan = await svc.propose(context);
  const proposal = await mount('board', 'Plan', { plan });
  proposal().button('How this plan was made').onClick();
  const screen = proposal().text;
  const actionPlan = prose(await handlers.actProposeReslot({}, { principal: context }));
  const planNote = 'at risk at illustrative off-hours rates by service, counting the longest joint outage the bookings allow (up to 70 min per service) while ' + caveat + '.';
  once(screen, 'Before: up to $101700 ' + planNote);
  once(actionPlan, 'Before: up to $101,700 ' + planNote);
  once(actionPlan, 'After: $0 at risk.');
  assert.doesNotMatch(screen, /Estimated from illustrative service rates|Before ·/);
  assert.doesNotMatch(actionPlan, /at risk before|Before ·/);
  assert.equal(card.downtimeText, expected);
  assert.equal(view.collisions[0].downtimeText, expected);
  const finding = await mount('board', 'Collision', { ev: card });
  assert.equal(finding().child('StatusLabel').children[0], 'up to $35700 at risk');
  finding().child('RowActions').onToggle();
  const tile = finding();
  once(tile.text, 'up to 70 min each. 85,000 users on Customer login (SSO), 3,100 on HR portal.');
  once(tile.text.toLowerCase(), caveat);
  once(tile.text, 'up to $35700 at risk at illustrative off-hours rates by service');
  assert.deepEqual([tile.child('CardTitle').title, tile.child('CardTitle').tag.text], ['Customer login (SSO) and HR portal can go down', 'Exact times not set']);
  assert.doesNotMatch(tile.child('CardTitle').when, /Possible overlap/);
  assert.doesNotMatch(tile.text, /outside business hours, rates by service/);
  const sidebar = (await mount('panel', 'Verdict', { view, links: {} }))().text;
  const actionList = prose(await handlers.actListCollisions({}));
  const actionExplain = prose(await handlers.actExplainChange({ issueKey: b.key }));
  const cabinet = await pack();
  const shared = `Customer login (SSO), HR portal (up to 70 min each because ${caveat})`;
  for (const result of [sidebar, actionList, cabinet]) once(result, shared);
  once(actionExplain, `Possible downtime · up to 70 min each because ${caveat}.`);
  for (const result of [tile.text, sidebar, actionList, actionExplain, cabinet]) {
    once(result, expected);
    once(result.toLowerCase(), caveat);
    assert.doesNotMatch(result, /360 min|183,600|249,600/);
    assert.doesNotMatch(result, /needs only 40 minutes/);
  }
  for (const result of [
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: time(saturday) }),
    await handlers.actCheckWindow({ configurationItems: 'san-b', start: time(saturday + 90 * minute), durationMinutes: 60 }),
  ]) {
    once(prose(result), expected);
    assert.match(prose(result), /up to 70 min.*times inside the bookings are not fixed yet/);
  }
});

test('different possible outage lengths stay with their services, and fixed lengths stay exact', () => {
  const durations = [
    { name: 'Login', minutes: 330, unfixed: true, unfixedMinutes: 70 },
    { name: 'HR portal', minutes: 330, unfixed: true, unfixedMinutes: 40 },
    { name: 'Warehouse', minutes: 35 },
  ];
  assert.equal(serviceImpacts(durations),
    'Login (up to 70 min), HR portal (up to 40 min), Warehouse (35 min) · The times inside the bookings are not fixed yet');
  assert.equal(serviceImpacts(durations.slice(-1)), 'Warehouse (35 min)');
  assert.equal(serviceImpacts(durations.slice(0, 1)),
    'Login (up to 70 min because the times inside the bookings are not fixed yet)');
});

site('three declarations keep distinct minutes and identify the pinned change in one sentence', async () => {
  await store.commitMap(pool('abc'), { tz: 'UTC', bufferMin: 0 });
  const a = book('a', ['downtime-1m']);
  const b = book('b', ['downtime-15m', 'pinned']);
  const c = book('c', ['downtime-20m']);
  await enable();
  const hint = async () => (await svc.issueView(subject(a))).collisions[0].downtimeText;
  assert.equal(await hint(), 'These changes need only part of their booked windows (1 minute for OPS-1, 15 minutes for OPS-2, and 20 minutes for OPS-3), but OPS-2 is pinned, so the verdict checks its full window.');
  b.labels = ['last-path', 'last-path-downtime-15m'];
  assert.match(await hint(), /20 minutes for OPS-3\), so setting exact times could clear this risk within those windows\.$/);
  for (const issue of [a, b, c]) issue.labels = ['last-path', 'last-path-downtime-1m', 'last-path-pinned'];
  assert.equal(await hint(), 'OPS-1, OPS-2, and OPS-3 each need only 1 minute of their booked windows, but they are pinned, so the verdict checks their full windows.');
});

site('two equal bookings can be narrowed together without a stale second edit or a hidden extra write', async () => {
  const rows = ['a', 'b'].map((ci) => book(ci, ['downtime-20m'], 0, 360));
  await enable();
  const plan = await svc.propose(context);
  assert.deepEqual(plan.moves.map((m) => m.kind), ['exact', 'exact']);
  const result = await handlers.actApplyReslot({ planId: plan.id, moveIds: 'all', confirmedMoves: destinations(plan.moves) }, { principal: context });
  assert.match(result, /Applied 2 moves/);
  assert.match(result, /Set an exact time/);
  assert.equal(edits().length, 2);
  for (const i of rows) assert.equal(Date.parse(i.fields[to]) - Date.parse(i.fields[from]), 20 * minute);
  assert.equal((await svc.board()).totals.collisions, 0);
});

site('a pinned job with declared downtime stays put and a changed duration invalidates Apply', async () => {
  const a = book('a', ['downtime-20m', 'pinned'], 0, 360);
  book('b', ['pinned']);
  await enable();
  assert.equal((await svc.propose(context)).moves.length, 0);
  assert.match(await svc.changeText(a.key), /pinned, so the verdict checks the full window/);
  a.labels = a.labels.filter((s) => s !== 'last-path-pinned');
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].kind, 'exact');
  a.labels = ['last-path', 'last-path-downtime-30m'];
  await assert.rejects(svc.apply(context, plan.id), /changed/);
  assert.equal(edits().length, 0);
});

site('amber keeps the whole booking, explains the shorter job and permits an end-only edit', async () => {
  await store.commitMap(pool('abc'), { tz: 'UTC', bufferMin: 0 });
  const a = book('a', ['downtime-20m'], 0, 360);
  book('b', ['pinned'], 45);
  await enable();
  const v = await svc.issueView(subject(a));
  assert.equal(v.status, 'amber');
  assert.match(v.exposures[0].downtimeText, /exact time/);
  assert.match(await pack(), /needs only 20 minutes/);
  assert.match((await mount('panel', 'Verdict', { view: v, links: {} }))().text, /needs only 20 minutes/);
  const p = await svc.propose(context);
  assert.equal(p.moves[0].effect, 'redundancy');
  assert.equal(p.moves[0].to.start, start);
  assert.equal((await svc.apply(context, p.id)).after.exposures, 0);
  assert.equal(Date.parse(a.fields[to]), start + 20 * minute);
});

site('a restricted partner contributes to risk but its label details stay out of shared text', async (_t, advance) => {
  const a = book('a', ['downtime-17m', 'batch-abc', 'batch-9'], 0, 360);
  a.security = true;
  const other = book('b', ['downtime-12m']);
  await enable();
  for (const text of [await svc.collisionsText(), await svc.changeText(other.key), await pack()]) {
    assert.doesNotMatch(text, /OPS-1|17 minutes|batch-abc|batch covers/);
    assert.match(text, /OPS-2 needs only 12 minutes of its 1-hour window/);
  }
  a.securityUsers = ['admin'];
  advance(2 * minute);
  assert.match(await svc.collisionsText(), /17 minutes for OPS-1 and 12 minutes for OPS-2/);
  const shared = await pack();
  assert.doesNotMatch(shared, /OPS-1|17 minutes|batch-abc|batch covers/);
  assert.match(shared, /OPS-2 needs only 12 minutes of its 1-hour window/);
});

site('manual rows keep their own checkbox and accept a wave or an exact time from Jira labels', async () => {
  const a = book('a', ['batch-1', 'downtime-20m']);
  const b = book('b', ['pinned']);
  for (const i of [a, b]) await svc.saveChange(subject(i), { ...payload, time: '02:00', durationMin: i === a ? 240 : 45,
    cis: i === a ? ['a', 'c'] : ['b'], rolling: false });
  assert.equal(stored(a).batchSize, 1);
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].kind, 'exact');
  assert.equal((await svc.apply(context, plan.id)).after.collisions, 0);
  assert.equal(stored(a).downtimeMin, undefined);
  assert.equal(edits().length, 0);
  a.labels = ['last-path'];
  assert.equal((await svc.issueView(subject(a))).rolling, false);
});

site('business hours are admin-only, reject stale forms, and split the site-local bill everywhere', async () => {
  const hours = { days: [1], from: '21:30', to: '22:30' }; // Tuesday 02:30–03:30 UTC.
  await store.commitMap(pool('ab'), { tz: 'America/Bogota', bufferMin: 0 });
  const a = book('a', ['downtime-40m'], 0, 360);
  book('b', ['pinned']);
  await enable();
  assert.equal(handlers.uiHandler.businessHoursSave, undefined);
  const original = await bridge('businessHoursGet');
  assert.deepEqual(original.hours, { days: [1,2,3,4,5], from: '08:00', to: '18:00' });
  assert.equal((await svc.board()).totals.costAtRisk, 80);
  const obsolete = await svc.propose(context);
  for (const wrong of [{ days: [] }, { days: [7] }, { days: [0,0] }, { from: '24:00' }, { to: hours.from }]) {
    assert.equal((await admin('businessHoursSave', { revision: original.revision, hours: { ...hours, ...wrong } })).ok, false);
  }
  const req = { hours, revision: original.revision };
  jira.users.admin.admin = false;
  for (const method of ['businessHoursGet', 'businessHoursSave']) assert.match((await admin(method, req)).error, /administrators/);
  jira.users.admin.admin = true;
  await bridge('businessHoursSave', req);
  assert.match((await admin('businessHoursSave', req)).error, /Reload/);
  assert.deepEqual((await store.getSettings()).businessHours, hours);
  await assert.rejects(svc.apply(context, obsolete.id), /out of date/);
  const board = await svc.board();
  const plan = await svc.propose(context);
  const v = await svc.issueView(subject(a));
  for (const result of [board.totals, plan.before, v.collisions[0], board.windows.find((w) => w.collisions.length).totals]) {
    assert.equal(result.costAtRisk, 320); // highest available 40 minutes = 10/60 × 120 + 30/60 × 600
    assert.match(result.costBasis, /business hours \$600\/h, off-hours \$120\/h/);
  }
  for (const text of [await svc.collisionsText(), await svc.changeText(a.key), await svc.proposeText(context), await pack(),
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: time(start) })]) {
    assert.match(text, /up to \$320/);
    assert.match(text, /business hours \$600\/h, off-hours \$120\/h/);
  }
  const proposal = await mount('board', 'Plan', { plan });
  proposal().button('How this plan was made').onClick();
  assert.match(proposal().text, /Before: up to \$320 at risk from illustrative service rates \(business hours \$600\/h, off-hours \$120\/h\)/);
});

site('setup card reads the site clock, disables empty days, saves a shift across midnight and shows zero rates', async () => {
  const render = await mount('businessHours', 'BusinessHours', { services: [
    { ...map.services[0], offHoursCostPerHour: 0 },
    { id: 'second', name: 'Second shop', costPerHour: 12.49, offHoursCostPerHour: 12.25 }] }, bridge);
  assert.match(render().text, /Times in UTC/);
  assert.match(render().text, /Changes outside these hours use each service's off-hours rate/);
  assert.match(render().text, /The same rate applies all week for services without an off-hours rate/);
  assert.doesNotMatch(render().text, /offHoursCostPerHour/);
  assert.match(render().text, /\$600 \$0/);
  assert.match(render().text, /\$12\.49 \$12\.25/);
  for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) render().label(day).onChange();
  assert.equal(render().button('Save business hours').isDisabled, true);
  render().label('Saturday').onChange();
  render().label('Business hours from').onChange('22:00');
  render().label('Business hours to').onChange('05:15');
  await render().button('Save business hours').onClick();
  assert.match(render().text, /Business hours saved/);
  assert.deepEqual((await store.getSettings()).businessHours, { days: [6], from: '22:00', to: '05:15' });
});

test('negative changes to risk keep the direction of the comparison and its rate basis', async () => {
  const facts = [{ groupId: 'g', sentence: 'About $49 less downtime cost (outside business hours).',
    effect: { extraCost: -49, extraOutages: -1, costBasis: 'outside business hours' } }];
  const { text } = (await mount('board', 'Facts', { facts }))();
  assert.match(text, /\$49 less downtime cost \(outside business hours\)/);
  assert.doesNotMatch(text, /\+\$?-/);
});

site('an unselected manual neighbour cannot change its batch between proposal and Apply', async () => {
  const two = pool('ab');
  two.services.push({ ...pool('acde').services[0], id: 'second', name: 'Second shop' });
  await store.commitMap(two, { tz: 'UTC' });
  const a = item(), b = book('b', ['pinned']), c = book('c', ['batch-1', 'pinned']);
  for (const [row, cis, time, durationMin] of [[a, ['a'], '02:00', 60], [b, ['b'], '02:00', 60], [c, ['c','d','e'], '00:00', 90]]) {
    await svc.saveChange(subject(row), { ...payload, time, durationMin, cis });
  }
  const proposal = await svc.propose(context);
  assert.equal(proposal.moves[0].to.start, start - 90 * minute);
  c.labels.push('last-path-batch-3');
  await assert.rejects(svc.apply(context, proposal.id), /changed/);
  assert.equal(stored(a).start, start);
});

site('a blank item list stays unchecked without blocking an unrelated exact time', async () => {
  const blank = book('', ['batch-25pct']);
  book('a', ['downtime-20m'], 0, 120);
  book('b', ['pinned'], 0, 40);
  await enable();
  const view = await svc.issueView(subject(blank));
  assert.equal(view.status, 'unchecked');
  assert.match(view.batchText, /no listed items/);
  const result = await svc.apply(context, (await svc.propose(context)).id);
  assert.equal(result.applied[0].kind, 'exact');
});

site('a two-minute interruption survives a later buffer-only edit in the sidebar', async () => {
  const issue = book('a', ['downtime-2m'], 0, 240);
  book('b', ['pinned']);
  await enable();
  await svc.apply(context, (await svc.propose(context)).id);
  const view = await svc.issueView(subject(issue));
  assert.equal(view.defaults.durationMin, 2);
  let saved;
  const render = await mount('panel', 'Editor', { view, onSaved: (v) => { saved = v; } },
    (name, args) => svc.saveChange(subject(issue), args, { editor: true }));
  render().id('lp-buffer').onChange({ value: 15 });
  await render().button('Save').onClick();
  assert.equal(saved?.bufferMin, 15);
  assert.equal(edits().length, 1);
});

site('a wave covering the fleet is simultaneous on every read and invalid downtime stays visible', async () => {
  const row = book('a,b', ['batch-100pct', 'downtime-0m', 'downtime-1h']);
  await enable();
  const v = await svc.issueView(subject(row));
  assert.equal(v.rolling, false);
  assert.equal(v.status, 'planned');
  for (const text of [v.batchText + v.labelWarning, await svc.collisionsText(), await svc.changeText(row.key), await pack()]) {
    assert.match(text, /batch covers all items/);
    assert.match(text, /downtime-0m/);
    assert.match(text, /downtime-1h/);
  }
});

test('the shared Rovo and MCP check-window action describes the optional batch input and retains all scopes', () => {
  const file = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replaceAll('\r', '');
  assert.match(file, /batchSize:\n +title: Maximum items down at once\n +type: string\n +required: false/);
  assert.match(file, /rovo:mcp:[\s\S]*?- check-window/);
  assert.match(file, /Set an exact time/);
  // The Jira round added exactly the five read-only Assets scopes; nothing else may appear.
  assert.equal(file.split('permissions:\n')[1].split('app:\n')[0], '  scopes:\n    - read:jira-work\n    - write:jira-work\n    - storage:app\n'
    + '    - read:servicedesk-request\n    - read:cmdb-object:jira\n    - read:cmdb-schema:jira\n    - read:cmdb-type:jira\n    - read:cmdb-attribute:jira\n');
});
