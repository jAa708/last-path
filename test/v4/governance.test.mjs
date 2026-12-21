import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { api, context, day, destinations, edits, enable, handlers, item, jira, minute, site, start, store, stored, svc } from '../v3/site.mjs';

const admin = async (name, payload) => {
  const reply = await handlers.adminHandler[name]({ payload, context });
  assert.ok(reply.ok, reply.error);
  return reply.data;
};
const source = () => mount('connect', 'ChangeSource', { tz: 'UTC' }, admin);
const rule = 'Keep matching changes in place';
const preference = 'Prefer exact times inside a booking';
const restriction = 'Only project administrators can apply plans';
const defaults = { preferExact: true, projectAdminsOnly: false };
const permissions = 'ADMINISTER_PROJECTS';
const project = (key, statuses = []) => ({
  key, id: key, name: key, projectTypeKey: 'service_desk', statuses: statuses.map((name) => ({ name })),
});

site('A new connection proposes real visible workflow names and pins matching changes from preview through planning', async () => {
  jira.projects.OPS = project('OPS', ['Approved', 'Peer review', 'Awaiting approval', 'Not approved', 'Awaiting implementation',
    'Scheduled', 'Implementing', 'Approved', 'Cancelled', 'Unscheduled']);
  jira.projects.HIDDEN = project('HIDDEN', ['Confidential approved']);
  const a = item('a');
  a.fields.status.name = 'Awaiting implementation';
  const b = item('b');
  b.fields.status.name = 'Awaiting approval';
  const render = await source();
  const query = 'status in ("Approved", "Awaiting implementation", "Implementing", "Scheduled")';
  assert.equal(render().id('lp-pin-jql').value, query);
  assert.equal(render().label(rule).isChecked, true);
  assert.deepEqual(jira.log.filter((r) => r.path.endsWith('/statuses')).map((r) => [r.who, r.path]),
    [['admin', '/rest/api/3/project/OPS/statuses']]);
  await render().button('Preview').onClick();
  assert.match(render().text, /Pinned by the keep-in-place search/);
  await render().button('Connect and sync').onClick();
  assert.equal((await store.getSettings()).source.pinJql, query);
  assert.ok(stored(a).searchPinned && !stored(b).pinned);
  assert.deepEqual((await svc.propose(context)).moves.map((m) => m.key), [b.key]);
  b.fields.status.name = 'Approved';
  await svc.syncNow();
  assert.equal((await svc.propose(context)).moves.length, 0);
});

site('An administrator can edit or turn off the workflow suggestion without its resurrection on reload', async () => {
  jira.projects.OPS = project('OPS', ['Approved', 'Scheduled']);
  const a = item('a');
  a.fields.status.name = 'Approved';
  const render = await source();
  const custom = 'status = "Approved"';
  render().id('lp-pin-jql').onChange({ target: { value: custom } });
  await render().button('Connect and sync').onClick();
  assert.ok(stored(a).searchPinned);
  assert.equal(render().id('lp-pin-jql').value, custom);
  render().label(rule).onChange();
  await render().button('Preview').onClick();
  assert.doesNotMatch(render().text, /Pinned by the keep-in-place search/);
  await render().button('Save and sync').onClick();
  assert.equal((await store.getSettings()).source.pinJql, undefined);
  assert.equal(stored(a).pinned, false);
  const fresh = await source();
  assert.equal(fresh().label(rule).isChecked, false);
  assert.equal(fresh().id('lp-pin-jql').value, '');
});

site('Workflow names with quotes or backslashes stay literal in JQL across projects', async () => {
  const special = 'Approved "ops" \\ East';
  jira.projects.OPS = project('OPS', [special]);
  jira.projects.WEB = project('WEB', ['CAB approved', 'Awaiting CAB approval']);
  jira.users.admin.perms.WEB = ['BROWSE_PROJECTS'];
  const a = item();
  a.fields.status.name = special;
  const render = await source();
  assert.equal(render().id('lp-pin-jql').value, 'status in (' + JSON.stringify(special) + ', "CAB approved")');
  await render().button('Connect and sync').onClick();
  assert.ok(stored(a).pinned);
});

site('A large project list uses a single visible workflow catalogue and a failed lookup is explicit', async (t) => {
  for (const key of ['AA', 'BB', 'CC', 'DD', 'EE']) {
    jira.projects[key] = project(key, ['Ready for implementation']);
    jira.users.admin.perms[key] = ['BROWSE_PROJECTS'];
  }
  assert.equal((await svc.sourceOptions()).suggested.pinJql, 'status in ("Ready for implementation")');
  assert.equal(jira.log.filter((r) => r.path.endsWith('/status')).length, 1);
  assert.ok(!jira.log.some((r) => r.path.endsWith('/statuses')));
  const user = api.asUser();
  t.mock.method(api, 'asUser', () => ({
    requestJira(path, options) {
      if (path.endsWith('/status')) throw new Error('private failure');
      return user.requestJira(path, options);
    },
  }));
  const render = await source();
  assert.match(render().text, /Could not suggest a keep-in-place search/);
  assert.doesNotMatch(render().text, /private failure/);
  assert.equal(render().id('lp-pin-jql').value, '');
});

const windows = [0, day].map((offset, i) => ({
  id: 'night' + i, name: 'Night ' + i, type: 'maintenance', start: start + offset, end: start + offset + 360 * minute,
}));
async function pair(twoProjects = false) {
  await store.commitMap(undefined, await store.getSettings(), windows);
  const a = item('a', start, 330);
  const b = item('b', start, 330);
  if (twoProjects) {
    jira.projects.WEB = project('WEB');
    jira.users.admin.perms.WEB = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADD_COMMENTS'];
    b.key = 'WEB-1';
    b.project = 'WEB';
  }
  for (const issue of [a, b]) issue.labels.push('last-path-downtime-20m');
  await enable();
  return [a, b];
}

site('Real downtime labels follow the same site preference in board and action plans, including after a source save', async () => {
  const setup = await mount('setup', 'App', {}, admin);
  const settings = await mount('connect', 'PlanningSettings', setup().child('PlanningSettings'), admin);
  assert.equal(settings().label(preference).isChecked, true);
  assert.equal(settings().label(restriction).isChecked, false);
  await pair();
  const propose = async () => (await handlers.uiHandler.propose({ context })).data;
  const exact = await propose();
  assert.deepEqual(exact.moves.map((m) => m.kind), ['exact', 'exact']);
  const actionPlan = () => handlers.actProposeReslot({}, { principal: context });
  assert.equal((await actionPlan()).match(/Set an exact time for/g).length, 2);
  settings().label(preference).onChange();
  await settings().button('Save rules for safe times').onClick();
  assert.match(settings().text, /Rules saved\. Plans proposed earlier were discarded\./);
  assert.equal(settings().button('Save rules for safe times').isDisabled, true);
  assert.equal(setup().child('PlanningSettings').preferExact, false);
  await assert.rejects(svc.apply(context, exact.id), /out of date/);
  const next = await propose();
  assert.deepEqual(next.moves.map((m) => m.kind), ['outage']);
  assert.equal(next.moves[0].to.start, windows[1].start);
  assert.doesNotMatch(await actionPlan(), /Set an exact time for/);
  assert.equal((await svc.apply(context, next.id)).jiraUpdated, 1);
});

site('Only Jira administrators can change site policy, and a stale or malformed save cannot undo it', async () => {
  const save = { preferExact: false, projectAdminsOnly: true, previous: defaults };
  jira.users.admin.admin = false;
  await assert.rejects(svc.savePlanning(save), /Jira administrators/);
  jira.users.admin.admin = true;
  await assert.rejects(svc.savePlanning({ ...save, preferExact: 'false' }), /Choose/);
  await assert.rejects(svc.savePlanning({ ...save, projectAdminsOnly: 1 }), /Choose/);
  await admin('savePlanning', save);
  await assert.rejects(svc.savePlanning({ ...defaults, previous: defaults }), /Another administrator/);
  const { settings } = await svc.setup();
  assert.equal(settings.preferExact, false);
  assert.equal(settings.projectAdminsOnly, true);
});

site('Changing site policy inside a demo survives reset and team restoration without a workflow suggestion', async () => {
  jira.projects.OPS = project('OPS', ['Approved']);
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const setup = await mount('setup', 'App', {}, admin);
  const settings = await mount('connect', 'PlanningSettings', setup().child('PlanningSettings'), admin);
  assert.equal((await svc.sourceOptions()).suggested.pinJql, undefined);
  assert.ok(!jira.log.some((r) => r.path.endsWith('/statuses')));
  settings().label(restriction).onChange();
  settings().label(preference).onChange();
  await settings().button('Save rules for safe times').onClick();
  const check = async () => {
    const { settings: s } = await svc.setup();
    assert.equal(s.preferExact, false);
    assert.equal(s.projectAdminsOnly, true);
  };
  await check();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.filter((m) => m.kind === 'exact').length, 0);
  await assert.rejects(svc.apply(context, plan.id), /Only project administrators/);
  await svc.resetDemo();
  await check();
  await svc.removeDemo({ deleteIssues: true });
  await check();
});

for (const manual of [true, false]) {
  site('Admin-only applies per selected project on board and Rovo before any ' + (manual ? 'local move' : 'Jira edit'), async () => {
    await svc.savePlanning({ ...defaults, projectAdminsOnly: true, previous: defaults });
    const [a, b] = await pair(true);
    if (manual) await admin('sourceSave', { mode: 'manual', sourceVersion: (await svc.sourceOptions()).sourceVersion });
    assert.equal((await store.getSettings()).projectAdminsOnly, true);
    jira.users.admin.perms.OPS.push(permissions);
    const plan = await svc.propose(context);
    assert.equal(plan.moves.length, 2);
    assert.match(plan.warning, /Only project administrators can apply plans/);
    const payload = { planId: plan.id, projectAdminsOnly: false };
    const board = await handlers.uiHandler.apply({ context, payload: { ...payload, moveIds: plan.moves.map((m) => m.id) } });
    assert.match(board.error, /WEB-1.*Only project administrators/);
    const rovo = () => handlers.actApplyReslot({ ...payload, moveIds: 'all', confirmedMoves: destinations(plan.moves) }, { principal: context });
    assert.match(await rovo(), /WEB-1.*Only project administrators/);
    const checks = jira.log.filter((r) => r.path.includes(permissions));
    assert.ok(checks.every((r) => r.who === 'admin'));
    for (const issue of [a, b]) {
      assert.ok(checks.some((r) => r.path.includes('issueId=' + issue.id)));
      assert.equal(stored(issue).end, windows[0].end - 30 * minute);
      assert.deepEqual(issue.comments, []);
    }
    assert.equal(edits().length, 0);
    assert.ok(await store.getPlan(plan.id));
    if (manual) {
      // Permission for a move that was not selected is not needed.
      const selection = plan.moves.filter((m) => m.key === a.key).map((m) => m.id);
      assert.equal((await svc.apply(context, plan.id, selection)).applied.length, 1);
      assert.equal(stored(b).end, windows[0].end - 30 * minute);
    } else {
      jira.users.admin.perms.WEB.push(permissions);
      assert.match(await rovo(), /Applied 2 moves/);
      assert.equal(edits().length, 2);
    }
  });
}

site('A missing or malformed administer-projects grant fails closed even for a global Jira administrator', async (t) => {
  await pair();
  await svc.savePlanning({ ...defaults, projectAdminsOnly: true, previous: defaults });
  const plan = await svc.propose(context);
  const user = api.asUser();
  for (const grant of [undefined, 'false']) {
    const mock = t.mock.method(api, 'asUser', () => ({
      requestJira: (path, options) => path.includes(permissions) ? {
        ok: true, status: 200, text: async () => JSON.stringify({ permissions: {
          ADMINISTER_PROJECTS: { havePermission: grant }, EDIT_ISSUES: { havePermission: true }, BROWSE_PROJECTS: { havePermission: true },
        } }),
      } : user.requestJira(path, options),
    }));
    await assert.rejects(svc.apply(context, plan.id), /Only project administrators/);
    mock.mock.restore();
  }
  assert.equal(edits().length, 0);
});

site('A project transfer after permission checks cannot carry an old grant into a new project', async (t) => {
  await pair(true);
  await svc.savePlanning({ ...defaults, projectAdminsOnly: true, previous: defaults });
  jira.users.admin.perms.OPS.push(permissions);
  jira.users.admin.perms.WEB.push(permissions);
  jira.users.admin.perms.NEW = ['BROWSE_PROJECTS', 'EDIT_ISSUES'];
  const plan = await svc.propose(context);
  const [move] = plan.moves;
  const issue = [...jira.issues.values()].find((row) => row.key === move.key);
  const user = api.asUser();
  let granted = false;
  t.mock.method(api, 'asUser', () => ({
    async requestJira(path, options) {
      if (granted && path.startsWith('/rest/api/3/issue/' + issue.id + '?fields=')) {
        issue.key = 'NEW-1';
        issue.project = 'NEW';
      }
      const response = await user.requestJira(path, options);
      if (path.includes(permissions)) granted = true;
      return response;
    },
  }));
  const receipt = await svc.apply(context, plan.id, [move.id]);
  assert.equal(issue.key, 'NEW-1');
  assert.equal(receipt.applied.length, 0);
  assert.equal(edits().length, 0);
  assert.equal(stored(issue).end, start + 330 * minute);
});
