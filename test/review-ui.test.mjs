import assert from 'node:assert/strict';
import test from 'node:test';
import { mount } from './review-ui.cjs';
import { context, edits, enable, handlers, item, minute, payload, site, start, stored, subject, svc, to } from './v3/site.mjs';

// Same resolver boundary and envelope as the Forge bridge; only Jira/KVS are fakes.
function bridge(resolvers, issue) {
  return async (name, payload) => {
    const result = await resolvers[name]({ payload, context: { ...context, extension: { issue } } });
    if (!result.ok) throw new Error(result.error);
    return result.data;
  };
}

site('F1/F41 · a rendered Jira editor cannot write shifted dates, even if its parent refreshes before saving', async () => {
  const issue = item();
  await enable();
  const call = bridge(handlers.uiHandler, issue);
  const opened = await call('issueView');
  const render = await mount('panel', 'Editor', { view: opened, onSaved: assert.fail }, call);
  await svc.setTimeZone({ previous: 'UTC', tz: 'America/Bogota' });
  const newer = await call('issueView');
  render({ view: newer, onSaved: assert.fail }).id('lp-buffer').onChange({ value: 45 });
  await render().button('Save and check').onClick();
  assert.match(render().text, /time zone changed/);
  assert.equal(edits().length, 0);
  assert.equal(stored(issue).start, Date.parse('2027-01-05T02:00Z'));
});

site('F12/F41 · manual checkbox persists through the resolver and another editor cannot revert it', async () => {
  const issue = item();
  await svc.saveChange(subject(issue), { ...payload, cis: ['a', 'b'] });
  const call = bridge(handlers.uiHandler, issue);
  const view = await call('issueView');
  const label = 'Rolling: one item at a time';
  const old = await mount('panel', 'Editor', { view, onSaved: assert.fail }, call);
  let saved;
  const fresh = await mount('panel', 'Editor', { view, onSaved: (result) => { saved = result; } }, call);
  assert.equal(fresh().label(label).isChecked, false);
  fresh().label(label).onChange();
  assert.equal(fresh().label(label).isChecked, true);
  await fresh().button('Save and check').onClick();
  assert.equal(saved?.rolling, true);
  assert.equal(saved.status, 'green');
  old().id('lp-buffer').onChange({ value: 60 });
  await old().button('Save and check').onClick();
  assert.match(old().text, /edited/);
  assert.equal(stored(issue).rolling, true);
});

site('F10 · a second open admin form cannot remove the first admin’s pin rule', async () => {
  await enable();
  const load = () => mount('connect', 'ChangeSource', { tz: 'UTC' }, bridge(handlers.adminHandler));
  const old = await load();
  const other = await load();
  const pinJql = 'labels = urgent';
  other().id('lp-pin-jql').onChange({ target: { value: pinJql } });
  await other().button('Save and sync').onClick();
  old().id('lp-jql').onChange({ target: { value: 'project = OPS' } });
  await old().button('Save and sync').onClick();
  assert.match(old().text, /Reload Last Path setup/);
  assert.equal((await svc.sourceOptions()).current.pinJql, pinJql);
});

site('F11/F23/F38/F41 · freeze gap, impossible date, two fold choices, reload and equal weekly endpoints', async () => {
  const tz = 'America/New_York';
  await svc.setTimeZone({ previous: 'UTC', tz });
  const render = await mount('connect', 'WindowsEditor', { tz }, bridge(handlers.adminHandler));
  const save = () => render().button('Save windows and freezes');
  render().button('Add a weekly window').onClick();
  render().label('End').onChange('00:00');
  assert.match(render().text, /different start and end/);
  assert.ok(save().isDisabled);
  render().label('End').onChange('06:00');
  render().button('Add a freeze').onClick();
  render().label('Start date').onChange('2027-02-30');
  assert.match(render().text, /does not exist/);
  assert.ok(save().isDisabled);
  render().label('Start date').onChange('2027-03-14');
  render().label('Start time').onChange('02:30');
  assert.match(render().text, /does not exist/);
  assert.ok(save().isDisabled);
  render().label('Start date').onChange('2027-11-07');
  render().label('Start time').onChange('01:15');
  render().label('End date').onChange('2027-11-07');
  render().label('End time').onChange('01:45');
  assert.match(render().text, /occurs twice/);
  for (const field of ['Start UTC offset', 'End UTC offset']) {
    assert.ok(save().isDisabled);
    const pick = render().label(field);
    assert.deepEqual(pick.options.map((o) => o.value), ['-04:00', '-05:00']);
    pick.onChange(pick.options[1]);
  }
  assert.equal(save().isDisabled, false);
  await save().onClick();
  assert.match(render().text, /Saved/);
  const [freeze] = (await svc.windowsGet()).freezes;
  assert.equal(freeze.start, Date.parse('2027-11-07T06:15Z'));
  assert.equal(freeze.end, Date.parse('2027-11-07T06:45Z'));
  assert.equal(render().label('Start UTC offset').value.value, '-05:00');
  render().label('Start time').onChange('01:10');
  assert.equal(render().label('Start UTC offset').value, null);
  assert.ok(save().isDisabled);
});

test('pantallas-19/20 · read-only Assets has no orphan label or separator and Jira rolling is discoverable', async () => {
  const view = { origin: 'jira', assets: true, cis: [], initialCis: [], fromFields: { start: 'Start', end: 'End' } };
  const render = await mount('panel', 'Editor', { view });
  assert.match(render().text, /add the Jira label last-path-rolling/);
  assert.match(render().text, /Items come from the Assets field. Edit them in Jira\./);
  assert.doesNotMatch(render().text, /Jira\. ·/);
  assert.equal(render().nodes.some(({ props }) => props.labelFor === 'lp-cis' || props.id === 'lp-cis'), false);
  const rolling = await mount('panel', 'Editor', { view: { ...view, initialCis: ['a'], rolling: true } });
  assert.match(rolling().text, /Rolling \(one item at a time\).* · a/);
});

test('F9/F29 · board has no last-path counter, shows search warnings and retires a recovered warning', async () => {
  const pinWarning = 'Pin lookup failed.';
  const source = { mode: 'jira', lastSync: { matched: 0, tracked: 0, pinWarning } };
  const board = {
    revision: 1, source, changes: [], freezes: [], windows: [],
    totals: { lastPathChanges: 19, collisions: 0, safe: 0, changes: 0, naive: 0, exposures: 0, alone: 0 },
    warning: pinWarning + ' Check the prefix.', syncPending: true,
  };
  const render = await mount('board', 'App', {}, async (name) => name === 'board' ? board : { revision: 1, sourceSync: { matched: 0, tracked: 0 } });
  const sourceLine = async () => (await mount('board', 'SourceLine', render().child('SourceLine')))().text;
  assert.doesNotMatch(render().text, /last path|Pin lookup failed/);
  assert.match(render().text, /Check the prefix/);
  assert.match(await sourceLine(), /Pin lookup failed/);
  await render().child('SyncNote').onContinue();
  assert.doesNotMatch(render().text + await sourceLine(), /Pin lookup failed/);
  assert.match(render().text, /Check the prefix/);

  for (const tracked of [true, false]) {
    const sidebar = await mount('panel', 'App', {}, async () => ({
      tracked, pinned: true, searchPinned: true, warning: pinWarning, cis: ['a'], sourceHint: 'missing-dates',
    }));
    assert.match(sidebar().text, /Pinned: Last Path will not move it \(matches the keep-in-place search\).*Pin lookup failed/);
    assert.doesNotMatch(sidebar().text, /Add to change schedule/);
  }
});

test('F7/F14/F17 · grouped notes follow the solo verdict, separate from rolling outage scenarios', async () => {
  const ev = {
    rollingAlternatives: true, rollingCuts: 'Rolling work. Shop loses a and b. Billing loses c and d.',
    changes: [{ key: 'OPS-1' }, { key: 'OPS-2' }], costAtRisk: 900,
    services: ['Shop', 'Billing'].map((name) => ({ name, minutes: 90, users: 100 })),
  };
  const card = await mount('board', 'Collision', { ev });
  assert.match(card().child('CardTitle').title, /can go down in different rolling phases/);
  assert.match(card().text, /worst single scenario.*\$900/);
  const view = {
    key: 'OPS-1', change: { when: 'Sat', cis: ['a', 'c'] }, status: 'red',
    servicesTouched: ['Shop'], rolling: true, aloneVerdict: { safe: true },
    lastPaths: [{ text: 'On its last path, on its own.' }], lastPathsOmitted: 2,
    exposures: [], collisions: [ev],
  };
  const panel = await mount('panel', 'Verdict', { view, links: {} });
  assert.match(panel().text, /Takes down.*On its own.*safe.*On its last path.*2 more last-path notes.*Billing loses c and d\./);
  const fallback = await mount('board', 'RollingNote', { ev: { rollingFallback: true } });
  assert.match(fallback().text, /checked as all items down: too many rolling combinations/);
  assert.match(fallback({ ev: { rollingFallback: true, rollingTimedOut: true } }).text, /time limit was reached/);
});

test('F6/F34 · re-checking the prerequisite keeps the validated order and purpose, even after a partial selection', async () => {
  let applied;
  const plan = {
    moves: [{ id: '3', key: 'OPS-3', kind: 'free', reason: 'Frees the slot for OPS-1.' }, { id: '1', key: 'OPS-1' }],
    before: {}, after: {}, warning: 'Check the prefix.',
  };
  const render = await mount('board', 'Plan', { plan, applying: false, onApply: (ids) => { applied = ids; } });
  const purpose = await mount('board', 'Purpose', render().find((p, n) => n.type === 'Purpose' && p.m.id === '3'));
  assert.equal(purpose().text, 'Frees a slot');
  const notes = await mount('board', 'PlanNotes', render().child('PlanNotes'));
  assert.match(notes().text, /Check the prefix/);
  assert.match(render().text, /last-path-pinned.*keep-in-place search.*Frees the slot for OPS-1/);
  render().label('OPS-3').onChange();
  assert.match(render().text, /estimates cover the full plan/);
  render().button('Apply 1 move').onClick();
  assert.deepEqual(applied, ['1']);
  render().label('OPS-3').onChange();
  render().button('Apply 2 moves').onClick();
  assert.deepEqual(applied, ['3', '1']);
});

site('F38/F24 · submit a subset on the board, keep the refused plan and retry just that move', async () => {
  const issues = [0, 180].flatMap((offset) => ['a', 'b'].map((id) => item(id, start + offset * minute)));
  await enable();
  const send = bridge(handlers.uiHandler);
  const requests = [];
  const app = await mount('board', 'App', {}, async (name, args) => {
    if (name === 'apply') requests.push(args);
    return send(name, args);
  });
  await app().button('Plan re-slot').onClick();
  const props = app().child('Plan');
  const card = await mount('board', 'Plan', props);
  const [skip, move] = props.plan.moves;
  const row = issues.find((i) => i.key === move.key);
  row.blocked = [to];
  card().label(skip.key).onChange();
  await card().button('Apply 1 move').onClick();
  assert.equal(app().child('Plan').plan.id, props.plan.id);
  assert.match(app().text, /No moves were applied/);
  delete row.blocked;
  await card(app().child('Plan')).button('Apply 1 move').onClick();
  assert.deepEqual(requests, [1, 2].map(() => ({ planId: props.plan.id, moveIds: [move.id] })));
  assert.deepEqual(edits().map((r) => r.path), [1, 2].map(() => '/rest/api/3/issue/' + row.id));
  assert.match(app().text, /2 outages → 1/);
  assert.ok(app().text.includes('Moved ' + move.key));
  assert.equal(app().nodes.some((n) => n.type === 'Plan'), false);
  assert.equal(issues.find((i) => i.key === skip.key).comments.length, 0);
});

site('F32 · the board and Rovo identify the move whose unmapped work was not checked', async () => {
  const a = item('a, currently-unmapped');
  item('b').labels.push('last-path-pinned');
  await enable();
  const plan = await svc.propose(context);
  const card = await mount('board', 'Plan', { plan });
  assert.equal(plan.moves[0].key, a.key);
  assert.match(card().text, /Only mapped items were checked.*currently-unmapped/);
  assert.match(plan.warning, /estimates cover only/);
  const text = await handlers.actProposeReslot({}, { principal: context });
  assert.match(text, /move OPS-1 .*Only mapped items were checked.*currently-unmapped/);
  assert.match(text, /estimates cover only/);
});

test('F9 · editor prevents another Save after a PUT whose result could not be verified', async () => {
  const view = { origin: 'jira', fromFields: { start: 'Start', end: 'End' }, initialCis: ['a'],
    defaults: { date: '2027-01-05', time: '02:00', durationMin: 60 }, cis: [{ id: 'a' }] };
  let attempts = 0;
  const card = await mount('panel', 'Editor', { view, onSaved: assert.fail }, async () => {
    attempts++;
    return { committed: false, unconfirmed: true, jiraError: 'Check Jira first.' };
  });
  await card().button('Save and check').onClick();
  assert.match(card().text, /Check Jira first/);
  assert.equal(card().button('Save and check').isDisabled, true);
  await card().button('Save and check').onClick();
  assert.equal(attempts, 1);
});
