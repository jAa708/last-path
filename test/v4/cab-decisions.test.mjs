import assert from 'node:assert/strict';
import { api, config, context, enable, evaluationDemo, features, handlers, item, jira, memory, minute, site, start, store, svc } from '../v3/site.mjs';

const request = (payload) => handlers.uiHandler.cabPack({ context, payload });
const byKey = (key) => [...jira.issues.values()].find((issue) => issue.key === key);
const text = (node) => node.text ?? (node.content || []).map(text).join('');
const tasks = (doc) => doc.content.find((n) => n.type === 'taskList').content;
const writes = () => jira.log.filter((q) => q.method === 'PUT' || (q.method === 'POST' && q.path.endsWith('/issue')));
const track = (i, ci, at = start) => ({ id: i.id, origin: 'manual', key: i.key, summary: i.summary, cis: [ci],
  start: at, end: at + 60 * minute });
async function pair() {
  const issues = [item('a'), item('b')];
  await store.putChanges(issues.map((i, n) => track(i, 'ab'[n])));
  return issues;
}

site('CAB decisions put the demo decisions first, preserve the tables and fit the whole description', async (_, advance) => {
  await evaluationDemo(advance);
  delete jira.createFields; // The demo's creation form has only change fields. Use the normal CAB form now.
  jira.users.admin.perms.ITC.push('LINK_ISSUES');
  const { totals } = await svc.board();
  assert.deepEqual([totals.naive, totals.collisions, totals.costAtRisk], [38, 3, 101700]);
  const response = await request();
  assert.ok(response.ok, response.error);
  const { key, shortened, scopeLabel, olderPacks, linksPending } = response.data;
  assert.deepEqual([shortened, scopeLabel, olderPacks, linksPending], [false, 'All upcoming windows', [], 10]);
  const doc = byKey(key).description;
  assert.deepEqual([doc.type, doc.version], ['doc', 1]);
  const [panel, heading, list] = doc.content;
  assert.match(text(panel), /3 predicted outages with up to \$101,700 at risk \(illustrative off-hours rates\)/);
  assert.equal(text(heading), 'Decisions for this CAB');
  assert.equal(list.type, 'taskList');
  assert.ok(list.content.length >= 10 && list.content.length <= 13);
  assert.equal(new Set([list, ...list.content].map((n) => n.attrs.localId)).size, list.content.length + 1);
  for (const task of list.content) {
    assert.equal(task.type, 'taskItem');
    assert.equal(task.attrs.state, 'TODO');
    assert.equal(task.content[0].type, 'text');
  }
  const decisions = list.content.map(text);
  assert.match(decisions[0], /^Move one of ITC-5 Kernel patch on web-1, ITC-6 Kernel patch on web-2, ITC-7 Deploy store release 8.4 to web-3 or accept that Online store goes down for 80 min on Sat, Dec 26, 04:10\. \$60,000 at risk\./);
  assert.match(decisions[1], /ITC-3 .*ITC-4 .*could go down for up to 70 min/);
  assert.match(decisions[2], /ITC-1 .*ITC-2 .*Payroll goes down for 90 min/);
  assert.match(decisions[3], /^Accept the risk or move one of ITC-8 .*ITC-9 .*no spare left/);
  assert.match(decisions[3], /The pack lists Customer login \(SSO\) under the possible outage from ITC-3 and ITC-4\. ITC-8 and ITC-9 can leave that service with no spare once the outage is cleared\./);
  assert.doesNotMatch(decisions[3], /HR portal|Online store/);
  assert.match(decisions[4], /^Approve ITC-23 .*as downtime for Reporting/);
  for (const fact of decisions.slice(5)) assert.match(fact, /^Confirm with the owner of .+: does it really work with \d+ of \d+ up\?$/);
  assert.ok(decisions.includes('Confirm with the owner of Load balancers: does it really work with 1 of 2 up?'));
  assert.ok(doc.content.findIndex((n) => n.type === 'table') > 2);
  assert.match(text(doc), /38 overlap warnings/);
  assert.doesNotMatch(text(doc), / · |outside business hours, rates by service|from illustrative service rates/);
  assert.equal(text(doc.content.at(-1)), 'Tick each decision when the CAB takes it. Last Path asks before it rewrites a pack that has ticks. Record the reasons as comments.');
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) <= 30_000);
  assert.ok(![...memory.keys()].some((k) => k.startsWith('plan:')), 'CAB must not save an actionable plan');
});

site('CAB proposals use the planner for editable work and never name private or pinned moves', async () => {
  const [a, b] = await pair();
  const decision = async () => text(tasks(byKey((await features.cabPack(context)).key).description)[0]);
  assert.match(await decision(), /Last Path proposes: OPS-[12] to Tue \d\d:\d\d\./);
  // No free slot in this week's window. Show the date if the next
  // opening is the same weekday and clock time in a different week.
  memory.set('windows', [0, 7].map((days) => ({
    id: 'w' + days, name: 'Week ' + days, type: 'maintenance',
    start: start + days * 1440 * minute, end: start + (days * 1440 + 90) * minute,
  })));
  assert.match(await decision(), /Last Path proposes: OPS-[12] to Tue, Jan 12, 02:00\./);
  a.labels.push('last-path-pinned');
  b.labels.push('last-path-pinned');
  assert.doesNotMatch(await decision(), /Last Path proposes/);
  b.labels = [];
  b.security = true;
  b.securityUsers = ['admin']; // The requester sees more than the CAB project.
  const visible = await decision();
  assert.match(visible, /OPS-1.*a restricted change/);
  assert.doesNotMatch(visible, /OPS-2|Last Path proposes/);
  b.securityUsers = [];
  assert.doesNotMatch(await decision(), /OPS-2|Last Path proposes/);
});

const pinJql = 'status = "Awaiting implementation" ORDER BY created ASC';

site('CAB proposes times after confirming a new keep-in-place match as the app', async (t) => {
  const a = item('a');
  const b = item('b');
  await enable({ ...config, pinJql });
  assert.equal((await store.getChange(a.id)).pinned, false);
  a.fields.status.name = 'Awaiting implementation';
  const client = api.asApp();
  const checks = [];
  t.mock.method(api, 'asApp', () => ({ requestJira(path, options) {
    if (path.endsWith('/search/jql')) {
      const body = JSON.parse(options.body);
      if (body.jql.includes('Awaiting implementation')) checks.push(body.reconcileIssues);
    }
    return client.requestJira(path, options);
  } }));
  const doc = byKey((await features.cabPack(context)).key).description;
  assert.match(text(tasks(doc)[0]), new RegExp(`Last Path proposes: ${b.key} to Tue \\d\\d:\\d\\d\\.`));
  assert.doesNotMatch(text(tasks(doc)[0]), new RegExp(`${a.key} to Tue`));
  assert.deepEqual(checks, [[Number(a.id), Number(b.id)]]);
  assert.ok(![...memory.keys()].some((key) => key.startsWith('plan:')));
});

site('CAB points to the board when Jira cannot confirm keep-in-place matches', async (t) => {
  item('a');
  item('b');
  await enable({ ...config, pinJql });
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira(path, options) {
    if (path.endsWith('/search/jql') && JSON.parse(options.body).jql.includes('Awaiting implementation')) {
      return { ok: true, status: 200, text: async () => '{"issues":[]}' };
    }
    return client.requestJira(path, options);
  } }));
  const doc = byKey((await features.cabPack(context)).key).description;
  assert.doesNotMatch(text(doc), /Last Path proposes|Awaiting implementation/);
  assert.match(text(doc), /The search for proposed times stopped early\. Use “Find safe times” on the Last Path board to continue\./);
  assert.ok(![...memory.keys()].some((key) => key.startsWith('plan:')));
});

site('CAB exposes the overlap behind the shorter no-spare list only when its causes can be shared', async () => {
  const cis = ['a', 'b', 'c', 'x', 'y'].map((id) => ({ id, name: id }));
  const groups = [
    { id: 'pool', name: 'Servers', k: 1, of: ['ci:a', 'ci:b', 'ci:c'] },
    { id: 'pair', name: 'Login nodes', k: 1, of: ['ci:x', 'ci:y'] },
  ];
  const services = [
    { id: 'shop', name: 'Shop', structure: 'grp:pool' },
    { id: 'login', name: 'Login', structure: { all: ['grp:pool', 'grp:pair'] } },
  ];
  await store.commitMap({ cis, groups, services }, { tz: 'UTC' }, await store.getWindows());
  const [x, y] = [item('x'), item('y')];
  await store.putChanges([track(x, 'x'), track(y, 'y'), track(item('a'), 'a'), track(item('b'), 'b')]);
  const pack = async () => byKey((await features.cabPack(context)).key).description;
  assert.match(text(await pack()), new RegExp(`The pack lists Login under the outage from ${x.key} and ${y.key}`));

  x.security = true;
  x.securityUsers = ['admin'];
  const restricted = text(await pack());
  assert.match(restricted, /Shop has no spare left/);
  assert.doesNotMatch(restricted, new RegExp(`${x.key}|The pack lists Login`));
});

site('CAB protects every completed task, even one ticked after lookup, until a literal boolean force', async (t) => {
  jira.users.admin.perms.OPS.push('LINK_ISSUES');
  await pair();
  const first = (await request()).data;
  const pack = byKey(first.key);
  const client = api.asUser();
  let clicked = false;
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, opts) {
    const r = await client.requestJira(path, opts);
    if (!clicked && path.includes('issuelinks')) {
      clicked = true;
      tasks(pack.description)[0].attrs.state = 'DONE';
      pack.description.content.push({ type: 'panel', attrs: { panelType: 'info' }, content: [
        { type: 'taskList', attrs: { localId: 'manually-added' }, content: [structuredClone(tasks(pack.description)[0])] },
      ] });
    }
    return r;
  } }));
  const blocked = await request({ force: 'true' });
  assert.ok(blocked.ok, blocked.error);
  assert.equal(clicked, true);
  assert.deepEqual(blocked.data, { key: first.key, windows: 1, scopeLabel: first.scopeLabel,
    olderPacks: [], updated: false, decisionsMarked: 2, linkToken: null });
  assert.match(await handlers.actCabPack({ force: true }, { principal: context }), /2 completed tasks\. Nothing changed/);
  assert.equal(writes().length, 1);
  assert.equal(tasks(pack.description)[0].attrs.state, 'DONE');
  const linked = await handlers.uiHandler.linkCabPack({ context, payload: { linkToken: first.linkToken } });
  assert.equal(linked.data.links, 2, 'a blocked update must not invalidate deferred links');
  const authorized = await request({ force: true });
  assert.ok(authorized.data.updated);
  assert.equal(authorized.data.key, first.key);
  assert.equal(writes().length, 2);
  assert.ok(tasks(pack.description).every((n) => n.attrs.state === 'TODO'));
});

site('CAB keeps one-window and all-window packs independent and reports only older visible open matches', async () => {
  await pair();
  const { windows } = await svc.board();
  const all = (await request()).data;
  const night = (await request({ windowName: windows[0].label })).data;
  assert.notEqual(all.key, night.key);
  assert.match(night.scopeLabel, /^Night, Tue, Jan 5/);
  assert.equal((await request({ windowName: 'night' })).data.key, night.key);
  assert.equal((await request({ windowName: night.scopeLabel })).data.key, night.key);
  assert.equal((await request({ windowName: all.scopeLabel })).data.key, all.key);
  const pack = byKey(all.key);
  const copy = () => jira.createIssue('OPS', pack.summary, [...pack.labels], structuredClone(pack.description));
  const older = copy();
  const hidden = copy();
  hidden.security = true;
  const done = copy();
  done.fields.status = { statusCategory: { key: 'done' } };
  const newest = copy();
  jira.pageSize = 1;
  const result = (await request()).data;
  assert.equal(result.key, newest.key);
  assert.deepEqual(result.olderPacks, [older.key, pack.key]);
  assert.equal(JSON.stringify(result).includes(hidden.key), false);
  assert.deepEqual((await request({ windowName: 'Night' })).data.olderPacks, []);
});

site('CAB scope identifies same-time windows even after punctuation is normalized', async () => {
  await pair();
  const [original] = memory.get('windows');
  memory.set('windows', [{ ...original, name: 'First · Shift' }, { ...original, name: 'First. Shift', id: 'second' }]);
  const first = (await request({ windowName: 'night' })).data;
  const second = (await request({ windowName: 'second' })).data;
  assert.notEqual(first.key, second.key);
  assert.notEqual(byKey(first.key).summary, byKey(second.key).summary);
  assert.equal((await request({ windowName: 'night' })).data.key, first.key);
  assert.equal((await request({ windowName: 'second' })).data.key, second.key);
});

site('CAB outside uses common window dates and never borrows a private date', async () => {
  const at = start + 1440 * minute;
  const restricted = item('b', at);
  restricted.security = true;
  restricted.securityUsers = ['admin'];
  await store.putChanges([track(item('a'), 'a', at + 1440 * minute), track(restricted, 'b', at)]);
  const outside = async () => (await request({ windowName: 'other' })).data.key;
  const key = await outside();
  assert.match(byKey(key).summary, /outside maintenance windows.*Jan 5, 2027/);
  assert.doesNotMatch(byKey(key).summary, /Jan 6/);
  restricted.securityUsers = [];
  assert.equal(await outside(), key);
  memory.set('windows', []);
  const undated = await outside();
  const all = (await request()).data.key;
  assert.notEqual(key, undated);
  assert.notEqual(undated, all);
  restricted.securityUsers = ['admin'];
  assert.equal(await outside(), undated);
  assert.equal((await request()).data.key, all);
  assert.doesNotMatch(byKey(all).summary, /Jan [67]/);
});

site('CAB includes one decision for a spanning outage and retains both clipped tables', async () => {
  await pair();
  const split = start + 20 * minute;
  const [original] = memory.get('windows');
  memory.set('windows', [{ ...original, end: split }, { ...original, start: split, id: 'late', name: 'Later' }]);
  const doc = byKey((await request()).data.key).description;
  assert.equal(tasks(doc).filter((n) => text(n).includes('accept that Shop goes down')).length, 1);
  assert.match(text(doc), /Shop \(20 min\).*Shop \(70 min\)/);
});

site('CAB uses the same decisions as bullets only when Jira refuses task nodes on create or update', async (t) => {
  await pair();
  const attempts = [];
  for (const who of ['asUser', 'asApp']) {
    const client = api[who]();
    t.mock.method(api, who, () => ({ requestJira(path, opts) {
      if (path.endsWith('/issue') || opts.method === 'PUT') {
        const doc = JSON.parse(opts.body).fields.description;
        attempts.push(doc);
        if (doc.content[2].type === 'taskList') {
          return { ok: false, status: who === 'asApp' ? 400 : 422,
            text: async () => JSON.stringify({ errors: { description: 'Unsupported taskList' } }) };
        }
      }
      return client.requestJira(path, opts);
    } }));
  }
  const created = (await request()).data;
  const refreshed = (await request()).data;
  assert.ok(created.taskListFallback && refreshed.taskListFallback);
  assert.equal(created.key, refreshed.key);
  assert.equal(attempts.length, 4);
  for (const i of [0, 2]) {
    const list = attempts[i + 1].content[2];
    assert.equal(list.type, 'bulletList');
    assert.deepEqual(list.content.map(text), tasks(attempts[i]).map(text));
    assert.ok(Buffer.byteLength(JSON.stringify(attempts[i + 1])) <= 30_000);
  }
});

site('CAB stops before creation or update when access changes during the planner permission check', async (t) => {
  jira.users.admin.perms.OPS.push('LINK_ISSUES');
  const [a] = await pair();
  const client = api.asUser();
  let restrict = true;
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, opts) {
    const response = await client.requestJira(path, opts);
    if (restrict && path.endsWith('/permissions/check')) a.security = true;
    return response;
  } }));
  const blocked = async () => {
    const result = await request();
    assert.equal(result.ok, false);
    assert.match(result.error, /could not confirm that every named change/);
    assert.doesNotMatch(result.error, /OPS-|Change \d/);
  };
  await blocked();
  assert.equal(writes().length, 0);
  restrict = false;
  a.security = false;
  const prior = (await request()).data;
  restrict = true;
  await blocked();
  assert.equal(writes().length, 1);
  a.security = false;
  const links = await handlers.uiHandler.linkCabPack({ context, payload: { linkToken: prior.linkToken } });
  assert.equal(links.data.links, 2);
});

for (const change of ['restrict', 'tick']) {
  site('CAB rechecks names and completed decisions before retrying a rejected PUT: ' + change, async (t) => {
    jira.users.admin.perms.OPS.push('LINK_ISSUES');
    const [a] = await pair();
    const first = (await request()).data;
    const pack = byKey(first.key);
    let attempts = 0;
    const client = api.asUser();
    t.mock.method(api, 'asUser', () => ({ requestJira(path, opts) {
      if (opts.method === 'PUT' && ++attempts === 1) {
        if (change === 'restrict') a.security = true;
        else tasks(pack.description)[0].attrs.state = 'DONE';
        return { ok: false, status: 422, text: async () => JSON.stringify({ errors: { description: 'Unsupported taskItem' } }) };
      }
      return client.requestJira(path, opts);
    } }));
    const result = await request();
    assert.equal(attempts, 1);
    if (change === 'restrict') {
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.error, /OPS-/);
      a.security = false;
    } else {
      assert.equal(result.data.decisionsMarked, 1);
      assert.equal(tasks(pack.description)[0].attrs.state, 'DONE');
    }
    const links = await handlers.uiHandler.linkCabPack({ context, payload: { linkToken: first.linkToken } });
    assert.equal(links.data.links, 2);
  });
}

site('CAB never discloses a newly created issue that Jira hides by default', async (t) => {
  await pair();
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    const response = await client.requestJira(path, opts);
    if (path.endsWith('/issue')) byKey('OPS-3').security = true;
    return response;
  } }));
  const result = await request();
  assert.equal(result.ok, false);
  assert.match(result.error, /could not confirm your access/);
  assert.doesNotMatch(result.error, /OPS-3/);
  assert.equal((await request()).ok, false);
  assert.equal(writes().length, 1);
});

site('CAB shortens a large task list at a whole item and still fits the UTF-8 limit', async () => {
  const rows = [];
  for (let i = 0; i < 115; i++) {
    const at = start + i * 110 * minute;
    for (const ci of ['a', 'b']) rows.push(track(item(ci, at), ci, at));
  }
  await store.putChanges(rows);
  const result = await features.cabPack(context);
  const doc = byKey(result.key).description;
  assert.equal(result.shortened, true);
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) <= 30_000);
  assert.ok(tasks(doc).length > 0 && tasks(doc).length < 115);
  assert.match(text(doc), /more decisions on the Last Path board/);
  assert.match(text(doc), /This pack was shortened/);
  assert.equal(text(doc.content.at(-1)).endsWith('Record the reasons as comments.'), true);
});
