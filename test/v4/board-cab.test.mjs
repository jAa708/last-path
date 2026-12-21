import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { api, config, context, enable, features, from, handlers, item, jira, memory, minute,
  site, start, store, stored, svc, time, to } from '../v3/site.mjs';
const { ciMatcher } = await import('../../src/backend/fields.js');

const admin = async (name, payload) => {
  const response = await handlers.adminHandler[name]({ context, payload });
  if (!response.ok) throw new Error(response.error);
  return response.data;
};
const cab = (payload) => handlers.uiHandler.cabPack({ context, payload });
const byKey = (key) => [...jira.issues.values()].find((i) => i.key === key);
const packs = () => [...jira.issues.values()].filter((i) => i.labels.includes('last-path-cab-pack'));
const choose = (opts = {}) => admin('saveCabDestination', { previous: '', projectId: '2', typeId: '5', ...opts });
async function projects() {
  jira.projects.CAB = { key: 'CAB', id: '2', projectTypeKey: 'business', name: 'Advisory board' };
  jira.users.admin.perms.CAB = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES'];
  jira.types = [{ name: 'Task', id: '3' }, { name: 'Meeting', id: '5' }, { name: 'Sub', id: '4', subtask: true }];
  item('a'); item('b');
  await enable();
}

site('CAB destination · setup offers Jira projects and standard types, saves the selected pair and reloads it', async () => {
  await projects();
  const setup = await mount('setup', 'App', {}, admin);
  const render = () => mount('cab', 'CabDestination', setup().child('CabDestination'), admin);
  const editor = await render();
  assert.equal(editor().id('lp-cab-project').value.value, 'auto');
  const select = editor().id('lp-cab-project');
  assert.equal(select.options[2].label, 'Advisory board (CAB)');
  await select.onChange(select.options[2]);
  const types = editor().id('lp-cab-type');
  assert.deepEqual(types.options.map((o) => o.label), ['Task', 'Meeting']);
  assert.ok(editor().button('Save CAB destination').isDisabled);
  types.onChange(types.options[1]);
  await editor().button('Save CAB destination').onClick();
  assert.match(editor().text, /CAB destination saved/);
  const reopened = await render();
  assert.equal(reopened().id('lp-cab-project').value.value, '2');
  assert.equal(reopened().id('lp-cab-type').value.value, '5');
  // Neither the board nor Rovo supplies this setting.
  const result = await cab({ projectId: '1', projectKey: 'OPS', typeId: '3' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.issueType, 'Meeting');
  const pack = byKey(result.data.key);
  assert.equal(pack.project, 'CAB');
  assert.equal(pack.fields.issuetype.id, '5');
  assert.match(JSON.stringify(pack.description), /Shop/);
  assert.match(JSON.stringify(pack.description), /a restricted change/);
  assert.doesNotMatch(JSON.stringify(pack.description), /OPS-\d+|Change 1\d+/);
  assert.equal(result.data.linkToken, null);
  assert.deepEqual(pack.links, []);
});

site('CAB destination · Rovo respects the site choice and explicit automatic mode restores the original default', async (_, advance) => {
  await projects();
  const setting = await choose();
  assert.match(await handlers.actCabPack({}, { principal: context }), /Created the CAB pack CAB-1/);
  assert.equal(byKey('CAB-1').fields.issuetype.id, '5');
  await admin('saveCabDestination', { previous: setting.version, automatic: true });
  advance(2 * minute);
  const result = await features.cabPack(context);
  assert.equal(result.key, 'OPS-3');
  assert.equal(result.issueType, 'Task');
});

site('CAB destination · all setting operations recheck admin even when called directly', async () => {
  await projects();
  jira.users.admin.admin = false;
  await assert.rejects(admin('cabDestination'), /administrators/);
  await assert.rejects(admin('cabTypes', { projectId: '2' }), /administrators/);
  await assert.rejects(choose(), /administrators/);
  assert.equal(memory.has('cab:destination'), false);
});

site('CAB destination · invalid projects, unavailable types, subtasks and stale forms cannot override the selection', async () => {
  await projects();
  await assert.rejects(choose({ projectId: '88' }), /chosen CAB project/);
  for (const typeId of ['4', '99', '../3']) await assert.rejects(choose({ typeId }), /chosen CAB work type/);
  const choice = await choose();
  await assert.rejects(admin('saveCabDestination', { previous: '', automatic: true }), /Reload/);
  assert.deepEqual(await admin('cabDestination'), choice);
});

site('CAB destination · changing the project before a request returns discards late work types', async () => {
  await projects();
  const pending = Promise.withResolvers();
  const props = { projects: { status: 'ok', list: await admin('projects') } };
  const render = await mount('cab', 'CabDestination', props, (name, p) =>
    name === 'cabTypes' && p.projectId === '1' ? pending.promise : admin(name, p));
  const select = render().id('lp-cab-project');
  const earlier = select.onChange({ value: '1' });
  await select.onChange({ value: '2' });
  pending.resolve([{ id: 'old', name: 'Wrong' }]);
  await earlier;
  assert.deepEqual(render().id('lp-cab-type').options.map((o) => o.value), ['3', '5']);
});

for (const [name, invalidate, reason] of [
  ['no Create', () => { jira.users.admin.perms.CAB = ['BROWSE_PROJECTS']; }, /chosen CAB project/],
  ['no Browse', () => { jira.users.admin.perms.CAB = ['CREATE_ISSUES']; }, /permission to browse/],
  ['reused key', () => { jira.projects.CAB.id = '9'; }, /chosen CAB project/],
  ['removed type', () => { jira.types = [jira.types[0]]; }, /chosen CAB work type/],
  ['blocked type', () => { jira.createFields = [{ fieldId: 'customfield_72', required: true }]; }, /CAB pack in CAB \(Meeting\).*customfield_72/],
]) {
  site('CAB destination · no fallback after ' + name, async () => {
    await projects();
    await choose();
    invalidate();
    const result = await cab();
    assert.equal(result.ok, false);
    assert.match(result.error, reason);
    assert.equal(packs().length, 0);
    assert.equal(jira.log.filter((r) => r.path.endsWith('/issue') && r.method === 'POST').length, 0);
  });
}

site('CAB destination · a Jira rejection is reported for the selected work type without a second attempt', async (t) => {
  await projects();
  await choose();
  const client = api.asApp();
  const requests = [];
  t.mock.method(api, 'asApp', () => ({ requestJira(path, opts) {
    if (path.endsWith('/issue') && opts.method === 'POST') {
      requests.push(JSON.parse(opts.body).fields.issuetype.id);
      return { ok: false, status: 400, text: async () => JSON.stringify({ errorMessages: ['Meeting refused'] }) };
    }
    return client.requestJira(path, opts);
  } }));
  assert.match((await cab()).error, /CAB pack in CAB \(Meeting\).*Meeting refused/);
  assert.deepEqual(requests, ['5']);
});

const mark = 'last-path-moved';
const mentions = (i) => i.comments[0].body.content.flatMap((p) => p.content.filter((x) => x.type === 'mention').map((x) => x.attrs.id));
async function pair(manual = false, owner = 'owner', reporter = 'reporter') {
  const issues = [item('a'), item('b')];
  for (const [n, i] of issues.entries()) {
    i.labels.push('keep', 'ci:' + 'ab'[n]);
    if (owner) i.fields.assignee = { accountId: owner, accountType: 'atlassian' };
    if (reporter) i.fields.reporter = { accountId: reporter, accountType: 'atlassian' };
    if (manual) await store.putChange({ id: i.id, key: i.key, origin: 'manual', summary: i.summary,
      cis: ['ab'[n]], start, end: start + 60 * minute });
  }
  if (!manual) await enable({ ...config, ciField: { id: 'labels', kind: 'labels' }, ciPrefix: 'ci:' });
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  const move = plan.moves[0];
  return { plan, move, moved: byKey(move.key), untouched: issues.find((i) => i.key !== move.key) };
}
const apply = async (plan) => {
  const result = await handlers.uiHandler.apply({ context, payload: {
    planId: plan.id, moveIds: plan.moves.map((m) => m.id), accountId: 'spoofed', assignee: 'spoofed',
  } });
  assert.equal(result.ok, true, result.error);
  return result.data;
};

for (const manual of [true, false]) {
  site('Apply · adds the label as the user and mentions both owners for ' + (manual ? 'manual' : 'Jira') + ' changes', async (t) => {
    const { plan, move, moved, untouched } = await pair(manual);
    const client = api.asUser();
    const writes = [];
    t.mock.method(api, 'asUser', () => ({ requestJira(path, opts) {
      if (opts.method === 'PUT') {
        moved.labels.push('concurrent-label');
        writes.push(JSON.parse(opts.body));
      }
      return client.requestJira(path, opts);
    } }));
    const receipt = await apply(plan);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].update, { labels: [{ add: mark }] });
    assert.deepEqual(Object.keys(writes[0].fields || {}), manual ? [] : [from, to]);
    assert.ok(receipt.applied[0].labelled && receipt.applied[0].commented);
    assert.equal(stored(moved).start, move.to.start);
    assert.equal(Date.parse(moved.fields[from]), manual ? start : move.to.start);
    assert.deepEqual(moved.labels, ['last-path', 'keep', 'ci:' + stored(moved).cis[0], 'concurrent-label', mark]);
    assert.ok(!untouched.labels.includes(mark));
    assert.equal(untouched.comments.length, 0);
    assert.equal(moved.comments.length, 1);
    assert.equal(moved.comments[0].properties[0].value.internal, true);
    assert.deepEqual(mentions(moved), ['admin', 'owner', 'reporter']);
    const text = JSON.stringify(moved.comments);
    assert.match(text, /confirmed “Owners agreed” on the board/);
    assert.match(text, /please re-approve this change if your process requires it/);
    assert.doesNotMatch(text, /spoofed/);
    assert.doesNotMatch(JSON.stringify([...memory.values()]), /"reporter"|"owner"/);
    assert.deepEqual((await svc.board()).totals.unchecked, 0);
  });
}

for (const [owner, reporter, expected] of [
  ['admin', 'same', ['admin', 'same']], ['same', 'same', ['admin', 'same']],
  ['owner', 'admin', ['admin', 'owner']], [null, null, ['admin']],
]) {
  site('Apply · deduplicates ADF mentions for ' + JSON.stringify([owner, reporter]), async () => {
    const { plan, moved } = await pair(false, owner, reporter);
    moved.labels.push(mark);
    const receipt = await apply(plan);
    assert.ok(receipt.applied[0].labelled);
    assert.deepEqual(mentions(moved), expected);
    assert.equal(moved.labels.filter((x) => x === mark).length, 1);
  });
}

for (const [assignee, reporter, approvers] of [
  ['atlassian', 'app', ['owner']],
  ['customer', 'atlassian', ['reporter']],
  ['app', 'customer', []],
  [undefined, 'app', []],
]) {
  site('Apply · re-approval only for human owners ' + JSON.stringify([assignee, reporter]), async () => {
    const { plan, moved } = await pair();
    moved.fields.assignee.accountType = assignee;
    moved.fields.reporter.accountType = reporter;
    await apply(plan);
    assert.deepEqual(mentions(moved), ['admin', ...approvers]);
    assert.equal(JSON.stringify(moved.comments).includes('please re-approve'), !!approvers.length);
  });
}

site('Apply · the actor is credited once and is never asked to re-approve', async () => {
  const { plan, moved } = await pair(false, 'admin', 'last-path');
  moved.fields.reporter.accountType = 'app';
  await apply(plan);
  assert.deepEqual(mentions(moved), ['admin']);
  assert.doesNotMatch(JSON.stringify(moved.comments), /re-approve/);
});

site('Apply · a failed owner check as the caller omits the request but keeps the internal note', async (t) => {
  const { plan, moved } = await pair();
  const client = api.asUser();
  let reads = 0;
  t.mock.method(api, 'asUser', () => ({ requestJira(path, opts) {
    if (path.includes('/issue/' + moved.id + '?fields=') && path.includes('assignee')) {
      reads++;
      throw new Error('Owner fields unavailable');
    }
    return client.requestJira(path, opts);
  } }));
  await apply(plan);
  assert.equal(reads, 1);
  assert.deepEqual(mentions(moved), ['admin']);
  assert.equal(moved.comments[0].properties[0].value.internal, true);
  assert.doesNotMatch(JSON.stringify(moved.comments), /re-approve/);
});

site('Apply · Rovo names the caller and asks for re-approval without claiming a board tick', async () => {
  const { plan, move, moved } = await pair();
  assert.match(await handlers.actProposeReslot({}, { principal: context }), /last-path-moved.*assignee and reporter.*re-approve/);
  await handlers.actApplyReslot({ planId: plan.id, moveIds: 'all', confirmedMoves: `${move.key} → ${move.toLabel}` }, { principal: context });
  assert.deepEqual(mentions(moved), ['admin', 'owner', 'reporter']);
  assert.doesNotMatch(JSON.stringify(moved.comments), /Owners agreed/);
  assert.match(JSON.stringify(moved.comments), /re-approve/);
  assert.ok(moved.labels.includes(mark));
});

site('Apply · no permission to comment still permits the guarded label, never a note', async () => {
  const { plan, moved } = await pair();
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS', 'EDIT_ISSUES'];
  const result = await apply(plan);
  assert.equal(result.applied[0].commented, false);
  assert.ok(moved.labels.includes(mark));
  assert.equal(moved.comments.length, 0);
});

site('Apply · a local transaction failure emits no Jira label and no agreement', async () => {
  const { plan, moved } = await pair(true);
  globalThis.__kvsTransactFails = true;
  try { await assert.rejects(svc.apply(context, plan.id, [plan.moves[0].id]), /TRANSACTION/); }
  finally { globalThis.__kvsTransactFails = false; }
  assert.equal(stored(moved).start, start);
  assert.ok(!moved.labels.includes(mark));
  assert.equal(moved.comments.length, 0);
  assert.equal(jira.log.filter((r) => r.method === 'PUT' && r.who === 'admin').length, 0);
});

site('Apply · revoking edit and comment rights after local commit blocks both effects', async (t) => {
  const { plan, move, moved } = await pair(true);
  const client = api.asUser();
  t.mock.method(api, 'asUser', () => ({ requestJira(path, opts) {
    if (stored(moved).start === move.to.start) jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
    return client.requestJira(path, opts);
  } }));
  const receipt = await apply(plan);
  assert.equal(stored(moved).start, move.to.start);
  assert.equal(receipt.applied[0].commented, false);
  assert.equal(receipt.applied[0].labelled, false);
  assert.match(receipt.warning, /last-path-moved/);
  assert.ok(!moved.labels.includes(mark));
  assert.equal(moved.comments.length, 0);
  assert.equal(jira.log.filter((r) => r.method === 'PUT' && !r.path.includes('/properties/')).length, 0);
});

site('Apply · an ambiguous label edit gets one confirmation read as the user and no duplicate PUT', async (t) => {
  const { plan, moved } = await pair(true);
  const client = api.asUser();
  let writes = 0;
  let reads = 0;
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, opts) {
    const result = await client.requestJira(path, opts);
    if (opts.method === 'PUT') {
      writes++;
      throw new Error('Lost label receipt');
    }
    if (writes && path.includes('/issue/' + moved.id + '?fields=') && path.includes('labels')) reads++;
    return result;
  } }));
  const receipt = await apply(plan);
  assert.deepEqual([writes, reads], [1, 1]);
  assert.ok(moved.labels.includes(mark));
  assert.ok(receipt.applied[0].labelled && receipt.applied[0].commented);
});

site('Apply · a Jira refusal of Labels also blocks the dates, with no note', async () => {
  const { plan, moved } = await pair();
  moved.blocked = ['labels'];
  const result = await apply(plan);
  assert.deepEqual(result.applied, []);
  assert.match(result.failed[0].reason, /last-path-moved/);
  assert.equal(moved.fields[from], time(start));
  assert.equal(stored(moved).start, start);
  assert.equal(moved.comments.length, 0);
});

for (const manual of [true, false]) {
  site('Apply · reports unconfirmed label separately after a confirmed ' + (manual ? 'manual' : 'Jira') + ' move', async () => {
    const { plan, move, moved } = await pair(manual);
    moved.ignoreField = 'labels';
    const receipt = await apply(plan);
    assert.match(receipt.warning, /did not confirm the last-path-moved label/);
    assert.ok(receipt.applied[0].commented);
    assert.equal(receipt.applied[0].labelled, false);
    assert.equal(stored(moved).start, move.to.start);
    assert.equal(jira.log.filter((r) => r.method === 'PUT' && r.who === 'admin').length, 1);
  });
}

site('Apply · a legacy item label prefix never turns the move marker into a configuration item', async () => {
  const parse = ciMatcher({ cis: [{ id: 'moved' }, { id: 'a' }] }).parse;
  assert.deepEqual(parse(['LaSt-PaTh-Moved', 'last-path-a'], { ciField: { kind: 'labels' }, ciPrefix: 'last-path-' }),
    { cis: ['a'], unknown: [] });
});

site('Board · one checkbox per move, and Apply says what it writes and asks for the owners\' agreement', async () => {
  const { plan, move } = await pair();
  const card = await mount('board', 'Plan', { plan });
  assert.equal(card().child('DynamicTable').head.cells[0].content, 'Move');
  assert.equal(card().label(move.key).isChecked, true);
  assert.doesNotMatch(card().text, /owners.*agreed/);
  card().button('Apply 1 move').onClick();
  assert.match(card().text, /last-path-moved.*assignee and the reporter.*re-approve/);
  assert.equal(card().label('The owners of these changes agreed').isChecked, false);
  card().button('Cancel').onClick();
  card().label(move.key).onChange();
  assert.ok(card().button('Apply 0 moves').isDisabled);
});

site('Board · the three numbers and the night lead, the method opens on demand, one consistent amber count', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const data = await svc.board();
  const app = await mount('board', 'App', {}, async () => data);
  assert.equal(data.totals.exposures, 1);
  assert.equal(data.changes.filter((c) => c.status === 'amber').length, 2);
  const steps = () => app().nodes.filter((n) => n.type === 'Step').map((n) => [n.props.value, n.props.label]);
  assert.deepEqual(steps(), [[38, 'calendar warnings'], [3, 'combinations take a service down']]);
  assert.equal(app().child('Frame').resource, 'path-view');
  assert.equal(app().child('SourceLine').expanded, false);
  assert.doesNotMatch(app().text, /lastPathVerdict|rollback time after/);
  const saturday = app().find((p, n) => n.type === 'WindowSchedule' && p.w.id === 'w-sat');
  const window = await mount('board', 'WindowSchedule', saturday);
  assert.ok(window().child('Timeline').t);
  const header = await mount('board', 'WindowHeader', { w: saturday.w });
  assert.match(header().text, /1 combination with no redundancy left/);
  assert.match(app().text, /1 combination with no redundancy left/);
  // Only windows with something to look at get cards. The rest is one line.
  assert.deepEqual(app().nodes.filter((n) => n.type === 'WindowSection').map((n) => n.props.w.id), ['w-sat', 'w-sun']);
  assert.match(app().text, /Nothing to look at in Tuesday evening window \(1 change\) and Thursday evening window \(1 change\)\./);
  app().button('How this was checked').onClick();
  assert.equal(app().child('SourceLine').expanded, true);
  assert.match(app().text, /rollback time after.*lastPathVerdict/);
  assert.doesNotMatch(app().text + window().text, /case(s)? with no redundancy|part of a case/);
  app().button('How this was checked').onClick();
  assert.doesNotMatch(app().text, /lastPathVerdict/);
});

site('Board · map health failures stay visible whether the schedule is empty or populated', async () => {
  const check = async () => {
    const data = { ...await svc.board(), mapWarning: 'Assets read failed.' };
    const render = await mount('board', 'App', {}, async () => data);
    assert.match(render().text, /Assets read failed/);
    assert.equal(render().find((p) => p.title === 'Map health').appearance, 'warning');
  };
  await check();
  await pair();
  await check();
});
