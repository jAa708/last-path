import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import '../backend/register.mjs';

const { default: api } = await import('@forge/api');
const store = await import('../../src/backend/store.js');
const service = await import('../../src/backend/service.js');
const { adminHandler, uiHandler, actCheckWindow } = await import('../../src/index.js');
const { __jira: jira, __kvs: memory } = globalThis;
const context = { accountId: 'reader' };
const epoch = Date.UTC(2026, 11, 21, 16);
const at = (minutes) => epoch + 60_000 * minutes;
const window = (name, start, end) => ({ id: name, name, start: at(start), end: at(end), type: 'maintenance' });
const any = (...cis) => ({ k: 1, of: cis.map((ci) => `ci:${ci}`) });
const named = (name, structure) => ({ id: name.toLowerCase(), name, structure, costPerHour: 600 });
const boardSource = readFileSync(new URL('../../src/frontend/board.jsx', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../../src/frontend/panel.jsx', import.meta.url), 'utf8');
const partsSource = readFileSync(new URL('../../src/frontend/parts.jsx', import.meta.url), 'utf8');
const setupSource = readFileSync(new URL('../../src/frontend/setup.jsx', import.meta.url), 'utf8');

function resetFakeSite() {
  memory.clear();
  jira.issues.clear();
  jira.counters = {};
  jira.projects = { OPS: { key: 'OPS', id: '1', name: 'Operations', projectTypeKey: 'software' } };
  jira.log = [];
  jira.user = context.accountId;
  jira.bulkFails = jira.asUserFails = false;
  jira.users = { reader: { admin: true, perms: { OPS: [
    'BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'DELETE_ISSUES', 'ADD_COMMENTS', 'LINK_ISSUES',
  ] } } };
}

function inFakeSite(title, check) {
  test(title, async (t) => {
    resetFakeSite();
    t.mock.method(Date, 'now', () => epoch);
    t.mock.method(globalThis, 'setTimeout', (fn, _delay, ...args) => queueMicrotask(() => fn(...args)));
    await check(t);
  });
}

function install(services, windows = [window('Night', 0, 360)]) {
  const cis = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  return store.commitMap({ cis, groups: [], services }, { tz: 'UTC' }, windows);
}

async function track(cis, start = 60, end = 120) {
  const issue = jira.createIssue('OPS', `Job ${cis.join(' + ')}`);
  await store.putChange({ id: issue.id, key: issue.key, cis, start: at(start), end: at(end) });
  return issue;
}

const subject = (issue) => ({ issueId: issue.id, issueKey: issue.key });

function sourceBetween(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + 1);
  assert.ok(start >= 0 && end > start, `Missing the code from ${from} to ${to}`);
  return source.slice(start, end);
}

inFakeSite('X4: partial coverage keeps the "outside planned downtime" scope of a checked joint cause', async () => {
  await install([named('Shop', { all: ['ci:c', any('a', 'b')] })]);
  await track(['a']);
  await track(['b']);
  await track(['c']);
  await track(['unmapped']);
  const { totals, windows } = (await uiHandler.board({})).data;
  assert.deepEqual([totals.collisions, totals.coveredCollisions, totals.notFullyChecked], [0, 1, 1]);
  assert.equal(windows[0].coveredCollisions.length, 1);
  assert.equal(windows[0].coveredCollisions[0].allMembersChecked, true);
  const title = boardSource.match(/title=\{(partial \? \(covered \?[^\n]+?'No combination of upcoming changes takes a service down')\}/)?.[1];
  assert.ok(title);
  const caption = runInNewContext(title, { partial: totals.notFullyChecked, covered: totals.coveredCollisions });
  assert.equal(caption, 'No checked combination takes a service down outside planned downtime');
});

inFakeSite('X7: stopping deletions never asserts that an uncertain item is still in Jira', async (t) => {
  const item = jira.createIssue('OPS', 'Demo job', ['last-path-demo']);
  await store.setSettings({ seeded: true, tz: 'UTC', demoIds: [item.id] });
  const getAgent = api.asUser.bind(api);
  t.mock.method(api, 'asUser', () => {
    const agent = getAgent();
    return { async requestJira(path, options) {
      const result = await agent.requestJira(path, options);
      if (options?.method === 'DELETE' && path.endsWith(`/issue/${item.id}`)) {
        assert.equal(result.status, 204);
        throw new Error('Lost receipt');
      }
      return result;
    } };
  });
  const started = await adminHandler.remove({ payload: { deleteIssues: true } });
  assert.deepEqual([started.data.done, started.data.remaining, started.data.unconfirmed], [false, 0, 1]);
  const { data: receipt } = await adminHandler.remove({ payload: { deleteIssues: false } });
  assert.deepEqual([receipt.done, receipt.deleted, receipt.unconfirmed], [true, 0, 1]);
  assert.equal(jira.issues.has(item.id), false);
  const message = setupSource.match(/`Demo removed from Last Path: \$\{plural\(r\.untracked[^\n]+`/)?.[0];
  assert.ok(message);
  const text = runInNewContext(message, { r: receipt, plural: (n, label) => `${n} ${label}${n === 1 ? '' : 's'}` });
  assert.doesNotMatch(text, /still in Jira/);
  assert.match(text, /did not confirm whether an earlier deletion happened.*not deleted stay in Jira/);
});

inFakeSite('X3: different causes per service get a general title and one line per service', async () => {
  await install([
    named('Store', { all: [any('a', 'b'), any('c', 'd')] }),
    named('Payments', { all: [any('a', 'c'), any('b', 'd')] }),
  ]);
  const a = await track(['a']);
  const b = await track(['b']);
  const c = await track(['c']);
  await track(['d']);
  const [card] = (await service.issueView(subject(a))).collisions;
  assert.deepEqual(Object.fromEntries(card.services.map((s) => [s.name, s.alternatives])), {
    Store: [[a.key, b.key]], Payments: [[a.key, c.key]],
  });
  const helpers = sourceBetween(panelSource, 'const others =', '// Per service,');
  const title = runInNewContext(`${helpers}\n'Together ' + partnersTitle(card, key) + ': ' + goesDown(card)`, { card, key: a.key });
  assert.equal(title, 'Together with other changes (the cause for each service is below): Payments + Store go down');
  assert.match(panelSource, /`For \$\{s\.name\}: \$\{s\.alternatives\[0\]\.join\(' \+ '\)\}\.`/);
});

inFakeSite('X5: when the plan counts a no-spare period inside its outage, the plan card says so', async () => {
  await install([named('Shop', any('a', 'b', 'c'))], [window('Early', 0, 105), window('Late', 105, 210)]);
  await track(['a'], 60, 120);
  await track(['b'], 60, 120);
  await track(['c'], 105, 120);
  const { totals, windows } = (await uiHandler.board({})).data;
  const { data: plan } = await uiHandler.propose({ context });
  assert.deepEqual([totals.collisions, windows[0].totals.exposures, totals.exposures], [1, 1, 1]);
  assert.equal(windows[0].exposures[0].services[0].minutes, 45);
  assert.deepEqual([plan.before.collisions, plan.before.exposures], [1, 0]);
  assert.match(boardSource, /The plan counts a period with no spare that leads straight into an outage as part of that outage/);
  assert.match(boardSource, /boardExposures=\{t\.exposures\}/);
});

inFakeSite('X2: the JQL verdict of an occurrence does not depend on when the board is opened', async (t) => {
  let now;
  t.mock.method(Date, 'now', () => now);
  async function publishAt(intermediate) {
    resetFakeSite();
    now = at(0);
    await install([named('Shop', any('a', 'b'))]);
    const a = await track(['a'], 60, 170);
    await track(['b'], 60, 70);
    await service.boardMaintenance();
    assert.equal(a.props['last-path'].verdict, 'outage');
    if (intermediate) {
      now = at(105);
      await service.boardMaintenance();
      assert.equal(a.props['last-path'].verdict, 'outage');
    }
    now = at(200);
    await service.boardMaintenance();
    assert.equal((await service.issueView(subject(a))).status, 'done');
    return a.props['last-path'].verdict;
  }
  assert.deepEqual([await publishAt(false), await publishAt(true)], ['outage', 'outage']);
});

inFakeSite('X9: upcoming changes come first and the timeline does not call finished work safe', async () => {
  await install([named('Shop', any('a', 'b'))], [window('Night', -120, 180)]);
  for (let i = 0; i < 30; i += 1) await track(['a'], -90, -40);
  await track(['a']);
  await track(['b']);
  const { data } = await uiHandler.board({});
  assert.deepEqual([data.totals.changes, data.totals.safe], [2, 0]);
  assert.ok(data.changes.slice(0, 30).every((c) => c.status === 'done'));
  assert.deepEqual(data.changes.slice(30).map((c) => c.status), ['red', 'red']);
  assert.match(boardSource, /Upcoming tracked changes/);
  assert.match(boardSource, /\.\.\.data\.changes\.filter\(\(c\) => c\.status !== 'done'\), \.\.\.\(showDone \? finished : \[\]\)/);
  const timeline = sourceBetween(partsSource, '  const keep = (r)', '  const toggle =');
  const label = partsSource.match(/`Show all changes \(\$\{hidden\} hidden\)`/)?.[0];
  assert.ok(label);
  const text = runInNewContext(`${timeline}\n${label}`, {
    all: false, highlight: [], t: data.windows[0].timeline, plural: (n, noun) => `${n} ${noun}s`,
  });
  assert.equal(text, 'Show all changes (30 hidden)');
});

inFakeSite('X8: the re-slot needs edit permission, and the README asks for it', async () => {
  jira.users.reader.perms.OPS = ['BROWSE_PROJECTS', 'CREATE_ISSUES'];
  const seeded = await adminHandler.seed({ payload: { projectKey: 'OPS', tz: 'America/Bogota' } });
  assert.equal(seeded.data.count, 25);
  const { data: board } = await uiHandler.board({});
  assert.deepEqual([board.totals.collisions, board.editCheckFailed], [3, false]);
  const { data: locked } = await uiHandler.propose({ context });
  assert.equal(locked.moves.length, 0);
  assert.equal(locked.lockedCount, 25);
  jira.users.reader.perms.OPS.push('EDIT_ISSUES');
  const { data: allowed } = await uiHandler.propose({ context });
  assert.ok(allowed.moves.length > 0);
  assert.equal(allowed.after.collisions, 0);
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  assert.match(readme, /able to create, edit and\s+comment on work items/);
});

inFakeSite('The demo tour leads to Payroll, changes k and returns the four san-b findings', async () => {
  const seeded = await adminHandler.seed({ payload: { projectKey: 'OPS', tz: 'America/Bogota' } });
  assert.equal(seeded.data.count, 25);
  const { data: board } = await uiHandler.board({});
  const saturday = board.windows.find((w) => w.id === 'w-sat');
  const payroll = saturday.collisions[2];
  assert.deepEqual(payroll.services.map((s) => s.name), ['Payroll']);
  const patch = payroll.changes.find((c) => c.summary === 'Patch pay-db-2 (database security update)');
  assert.ok(patch);
  const result = await service.issueView({ issueId: patch.id, issueKey: patch.key });
  assert.ok(result.collisions[0].changes.some((c) => c.summary === 'Firmware upgrade on storage array SAN-A'));
  const vote = async (k) => adminHandler.setGroupK({ payload: {
    groupId: 'g-ad', k, topologyVersion: (await adminHandler.setup({})).data.settings.topologyVersion,
  } });
  assert.equal((await vote(2)).ok, true);
  assert.equal((await uiHandler.board({})).data.totals.collisions, 4);
  assert.equal((await vote(1)).ok, true);
  assert.equal((await uiHandler.board({})).data.totals.collisions, 3);
  const action = await actCheckWindow({ configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 });
  assert.match(action, /fits inside the Saturday night window/);
  for (const service of ['Online store', 'Payments API', 'Warehouse scanning']) {
    assert.ok(action.split('\n').some((line) => line.startsWith('Outage') && line.includes(service) && line.includes('san-a')));
  }
  assert.match(action, /Payroll[^\n]+existing schedule already has this risk/);
  assert.match(action, /Planned outage\. This work takes Reporting down on its own/);
});
