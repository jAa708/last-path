// Offline Jira adapter, action and CAB contracts. No live Forge calls.
import assert from 'node:assert/strict';
import { test as run } from 'node:test';
import { readFileSync } from 'node:fs';
import './backend/register.mjs';
import { resolveScope } from '../src/backend/scope.js';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const jira = await import('../src/backend/jira.js');
const KV = globalThis.__kvs;
const J = globalThis.__jira;
const sat = Date.UTC(2027, 0, 9);
const start = '2027-01-09T01:00:00Z';
const ctx = { accountId: 'admin' };
const permissions = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES', 'EDIT_ISSUES'];
const resp = (status, body, delay) => ({
  status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body), headers: { get: () => delay },
});
const adfText = (node) => node.text || (node.content || []).map(adfText).join(' ');
const issue = (key) => [...J.issues.values()].find((x) => x.key === key);

function test(name, fn) {
  run(name, async (t) => {
    J.issues.clear();
    KV.clear();
    J.counters = {};
    J.log = [];
    J.bulkFails = false;
    J.asUserFails = false;
    J.projects = { OPS: { id: '10', key: 'OPS', name: 'Ops', projectTypeKey: 'software' } };
    J.users = { admin: { admin: true, perms: { OPS: [...permissions] } } };
    J.user = ctx.accountId;
    t.mock.method(Date, 'now', () => sat - 3 * 86400_000);
    await fn(t);
  });
}

function intercept(t, identity, route) {
  const get = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const real = get();
    return { requestJira: (path, options = {}) => route(path, options, () => real.requestJira(path, options)) };
  });
}

function topology(ids = ['a', 'b']) {
  KV.set('topology', {
    cis: ids.map((id) => ({ id, name: id })), groups: [],
    services: [{ id: 'shop', name: 'Shop', structure: { k: 1, of: ids.map((id) => 'ci:' + id) }, costPerHour: 600 }],
  });
  KV.set('windows', [{ id: 'w-sat', name: 'Saturday night window', type: 'maintenance', start: sat, end: sat + 360 * 60000 }]);
}
function track(ci, minute = 60, duration = 60) {
  const item = J.createIssue('OPS', 'Maintenance on ' + ci);
  KV.set('chg:' + item.id, {
    id: item.id, key: item.key, summary: item.summary, cis: [ci],
    start: sat + minute * 60000, end: sat + (minute + duration) * 60000,
  });
  return item;
}
function pair() { topology(); return [track('a'), track('b')]; }

test('X22 — resolve a single window consistently and reject missing or ambiguous scope', () => {
  const windows = [{ id: 'w-sat', name: 'Saturday night window' }, { id: 'w-thu', name: 'Thursday evening window' }];
  for (const query of ['this Saturday', 'Saturday', 'saturday night', 'W-SAT', 'sat', 'Saturday night window']) {
    assert.equal(resolveScope(windows, query), windows[0]);
  }
  for (const query of ["Thursday's CAB", 'Thursday’s CAB', 'Thursday evening', 'thu']) assert.equal(resolveScope(windows, query), windows[1]);
  assert.equal(resolveScope(windows, ' '), null);
  assert.throws(() => resolveScope(windows, 'Monday'), /No window matches.*Saturday.*Thursday/);
  assert.throws(() => resolveScope([...windows, { id: 'w-sat2', name: 'Saturday daytime' }], 'Saturday'), /More than one/);
});

test('X4 — compact partial bulk successes skip every failed index', async (t) => {
  let response = {
    issues: [{ id: '10', key: 'OPS-1' }, { id: '11', key: 'OPS-2' }],
    errors: [{ failedElementNumber: 2 }, { failedElementNumber: 0 }, { failedElementNumber: 4 }],
  };
  intercept(t, 'asApp', () => resp(201, response));
  const create = () => jira.createIssues('OPS', '1', Array(5).fill({ summary: 'test', description: [] }));
  await assert.rejects(create(), (e) => {
    assert.equal(e.status, 400);
    assert.deepEqual(e.created.map((x) => x.index), [1, 3]);
    return true;
  });
  // V4: two successes and two explicit failures leave one position unexplained.
  response.errors.pop();
  await assert.rejects(create(), (e) => e.ambiguous && !e.created);
  response = { issues: response.issues, errors: [] };
  await assert.rejects(create(), (e) => e.ambiguous);
  response.errors = [{ failedElementNumber: 8 }];
  await assert.rejects(create(), (e) => e.ambiguous);
});

test('X34 L7 — a short project page advances by its actual size, a failed page rejects', async (t) => {
  let fail = false;
  intercept(t, 'asUser', (path) => {
    if (path.includes('startAt=1') && fail) return resp(503, { errorMessages: ['List unavailable'] });
    const page = path.includes('startAt=0') ? 0 : 1;
    if (page) assert.match(path, /startAt=1/);
    return resp(200, { startAt: page, total: 2, values: [{ id: '' + page, projectTypeKey: 'software' }] });
  });
  assert.equal((await jira.listProjects()).length, 2);
  fail = true;
  await assert.rejects(jira.listProjects(), /List unavailable/);
});

test('X48 — missing Retry-After waits one second, an oversized request is never retried early', async (t) => {
  let calls = 0;
  const waits = [];
  intercept(t, 'asUser', (_path, _opts, next) => {
    calls++;
    if (calls === 1) return resp(429, {}, null);
    if (calls > 2) return resp(429, {}, '7');
    return next();
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { waits.push(ms); fn(); });
  assert.equal(await jira.isJiraAdmin(), true);
  await assert.rejects(jira.myPermissions(['ADMINISTER'], { deadline: Date.now() + 2000 }), (e) => e.status === 429 && e.deferred);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [1000]);
});

test('D5 U17 J12 — sidebar module and live test output retain the public names', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../scripts/mcp-live-test.mjs', import.meta.url), 'utf8');
  assert.match(manifest, /jira:issueContext:[^]*?title: Outage check\s+label: Last Path/);
  assert.match(script, /writeFileSync\(path\.join\(OUT, 'result\.json'\)/);
  assert.doesNotMatch(script, /RESULTADO\.json/);
});

test('X44 U13 — the admin resolver accepts the exact preview text only', async () => {
  const { adminHandler } = await import('../src/index.js');
  const { TINY_SAMPLE } = await import('../src/backend/features.js');
  assert.equal(TINY_SAMPLE.split('\n')[0], '# Click Preview to see how Last Path reads a map. Replacing the demo map is optional.');
  const payload = { text: TINY_SAMPLE, force: true, tz: 'UTC' };
  const prev = await adminHandler.importPreview({ payload });
  assert.match(prev.data.previewHash, /^[a-f0-9]{64}$/);
  assert.match((await adminHandler.importApply({ payload })).error, /Preview/);
  payload.previewHash = prev.data.previewHash;
  assert.match((await adminHandler.importApply({ payload: { ...payload, text: TINY_SAMPLE + '\n' } })).error, /Preview/);
  assert.equal(KV.has('topology'), false);
  assert.equal((await adminHandler.importApply({ payload })).data.services, 1);
});

test('W13 — new or changed orphans require a fresh preview even if the count is unchanged', async () => {
  const { adminHandler } = await import('../src/index.js');
  const { TINY_SAMPLE: text } = await import('../src/backend/features.js');
  topology();
  const original = KV.get('topology');
  const preview = async () => (await adminHandler.importPreview({ payload: { text } })).data;
  const apply = (review, force) => adminHandler.importApply({ payload: { text, previewHash: review.previewHash, force } });
  const clean = await preview();
  assert.equal(clean.orphans, 0);
  const a = track('a');
  track('b');
  const refusal = { ok: false, error: '2 tracked changes now take down items outside this map. Preview again to review them.' };
  assert.deepEqual(await apply(clean, false), refusal);
  assert.deepEqual(await apply(clean, true), refusal);
  const reviewed = await preview();
  assert.equal(reviewed.orphans, 2);
  KV.get('chg:' + a.id).cis = ['another-item'];
  assert.deepEqual(await apply(reviewed, true), refusal);
  assert.equal(KV.get('topology'), original);
  const fresh = await preview();
  assert.equal((await apply(fresh, true)).data.orphans, 2);
});

test('X6 X23 U30 — what-if retains alternative partners and mapped risk without a false Safe', async () => {
  const { actCheckWindow } = await import('../src/index.js');
  topology(); track('b'); track('b');
  const reply = await actCheckWindow({ configurationItems: 'a, unknown', start });
  assert.match(reply, /Not checked.*unknown/);
  assert.doesNotMatch(reply, /safe on its own|OPS-1 \+ OPS-2/i);
  assert.match(reply, /Outage.*incl\. 30-min rollback.*with OPS-1.*or with OPS-2.*Shop/);
  assert.match(await actCheckWindow({ configurationItems: 'unknown', start }), /Not checked/);
});

test('X24 L10 — candidate run-up includes its actual interval, failed visibility is not denial', async (t) => {
  const { actCheckWindow, actWhatIfMove } = await import('../src/index.js');
  topology(['a', 'b', 'c']);
  track('b'); track('c', 90);
  J.bulkFails = true;
  const reply = await actCheckWindow({ configurationItems: 'a', start });
  assert.match(reply, /No redundancy left.*01:00.*01:30/);
  assert.match(reply, /Outage.*01:30/);
  assert.match(reply, /could not confirm visibility/i);
  assert.doesNotMatch(reply, /cannot see|OPS-\d+/);
  J.bulkFails = false;
  intercept(t, 'asUser', () => resp(503, {}));
  assert.match(await actWhatIfMove({ issueKey: 'OPS-1', newStart: start }), /could not confirm what you can see.*Open Last Path once in Jira/i);
});

test('X29 X42 — check-window defaults only omitted durations and requests an offset for a repeated time', async () => {
  const { actCheckWindow } = await import('../src/index.js');
  topology();
  const args = { configurationItems: 'a', start };
  assert.match(await actCheckWindow(args), /01:00 – 02:00/);
  for (const durationMinutes of [0, -10, 4, 10081, null, '', 'abc']) {
    assert.match(await actCheckWindow({ ...args, durationMinutes }), /at least 5 minutes.*10,080 minutes/);
  }
  assert.match(await actCheckWindow({ ...args, durationMinutes: 5 }), /01:00 – 01:05/);
  assert.match(await actCheckWindow({ ...args, durationMinutes: 10080 }), /Jan 9.*Jan 16/);
  KV.set('settings', { tz: 'America/New_York' });
  assert.match(await actCheckWindow({ ...args, start: '2027-11-07 01:30' }), /UTC offset.*-04:00.*-05:00/);
});

test('U15 D5 X6 — dynamic status labels include planned and unchecked, and reject expired cached Safe', async () => {
  const { issueStatus } = await import('../src/backend/features.js');
  const [item] = pair();
  for (const [verdict, label, type] of [
    ['outage', 'Outage', 'removed'], ['no-redundancy', 'No redundancy left', 'moved'],
    ['planned-outage', 'Planned outage', 'new'], ['safe', 'Safe', 'success'], ['unchecked', 'Not checked', 'default'],
  ]) {
    KV.set('vrd:' + item.id, { verdict: 'outage', currentVerdict: verdict, revision: 0, validUntil: sat, version: 3 });
    assert.deepEqual((await issueStatus(item.id)).status.value, { label, type });
  }
  KV.set('vrd:' + item.id, { verdict: 'safe', currentVerdict: 'safe', revision: 0, validUntil: Date.now() - 1, version: 3 });
  assert.equal((await issueStatus(item.id)).status.value.label, 'Outage');
});

for (const outcome of [408, 500, 504, 'lost response', 'lost body']) {
  test(`W4 — CAB ${outcome} must not send another POST on fallback or retry`, async (t) => {
    const { cabPack } = await import('../src/backend/features.js');
    pair();
    let posts = 0;
    intercept(t, 'asApp', async (path, opts, next) => {
      if (path.includes('/issuetypes?')) return resp(200, { issueTypes: [{ id: '3', name: 'Task' }, { id: '4', name: 'Story' }] });
      if (path.endsWith('/issue') && opts.method === 'POST') {
        posts += 1;
        const receipt = await next();
        if (outcome === 'lost response') throw new Error('Connection closed');
        if (outcome === 'lost body') return { ...receipt, text: async () => { throw new Error('Body unavailable'); } };
        return resp(outcome, {});
      }
      return next();
    });
    await assert.rejects(cabPack(ctx), /did not confirm creation.*Check the project.*before trying again/);
    await assert.rejects(cabPack(ctx), /Check Jira/);
    assert.equal(posts, 1);
  });
}

test('W4 — a definitive refusal of the CAB POST releases the claim', async (t) => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  let refused = false;
  intercept(t, 'asApp', (path, opts, next) => {
    if (!refused && path.endsWith('/issue') && opts.method === 'POST') {
      refused = true;
      return resp(403, { errorMessages: ['Create denied'] });
    }
    return next();
  });
  await assert.rejects(cabPack(ctx), /Create denied/);
  assert.ok((await cabPack(ctx)).key);
});

test('W4 — storage expiry during claim retirement cannot let two CAB creators through', async (t) => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  const claim = 'cabpack:' + ctx.accountId;
  KV.set(claim, { token: 'old', until: Date.now() - 1 });
  const del = kvs.delete.bind(kvs);
  let competing;
  t.mock.method(kvs, 'delete', async (key) => {
    if (key === claim && !competing) {
      KV.delete(key); // TTL expires in the gap between reading and retiring the old marker.
      competing = cabPack(ctx).catch((error) => error.message);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return del(key);
  });
  const result = await cabPack(ctx);
  assert.ok(result.key);
  assert.match(await competing, /Check Jira/);
  assert.equal(J.log.filter((r) => r.method === 'POST' && r.path.endsWith('/issue')).length, 1);
});

test('X17 L3 — CAB skips missing mandatory fields and falls back after validation with the field named', async (t) => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  const posts = [];
  intercept(t, 'asApp', (path, opts, next) => {
    if (path.includes('/issuetypes?')) return resp(200, { issueTypes: [{ id: '3', name: 'Task' }, { id: '4', name: 'Story' }, { id: '5', name: 'Change' }] });
    if (path.includes('/issuetypes/3?')) return resp(200, {
      fields: [{ fieldId: 'summary' }, { fieldId: 'description' }, { fieldId: 'labels' }, { fieldId: 'customfield_1', name: 'Risk', required: true }],
    });
    if (path.endsWith('/issue')) {
      posts.push(JSON.parse(opts.body).fields.issuetype.id);
      if (posts.length === 1) return resp(422, { errors: { customfield_2: 'Workflow validation rejected the issue' } });
    }
    return next();
  });
  const result = await cabPack(ctx);
  assert.equal(result.issueType, 'Change');
  assert.deepEqual(posts, ['4', '5']);
  assert.match(result.typeWarnings.join(' '), /Task.*customfield_1.*Story.*customfield_2/);
});

test('X19 L3 — required metadata blocks creation with no lingering claim', async (t) => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  let unavailable = true;
  intercept(t, 'asApp', (path, _opts, next) => {
    if (unavailable && path.includes('/issuetypes/3?')) return resp(200, { fields: [{ fieldId: 'summary' }, { fieldId: 'labels' }] });
    return next();
  });
  await assert.rejects(cabPack(ctx), /description unavailable/);
  assert.equal(J.issues.size, 2);
  unavailable = false;
  assert.ok((await cabPack(ctx)).key);
});

test('X8 X22 X53 U26 D24 — scope, date, concise names, ADF panel and independent partial-facts notice', async () => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  KV.get('topology').groups = Array.from({ length: 61 }, (_, i) => ({ id: 'g' + i, name: 'Group ' + i, k: 1, of: ['ci:a', 'ci:b'] }));
  await assert.rejects(cabPack(ctx, 'Friday'), /No window matches.*Saturday/);
  assert.equal(J.issues.size, 2);
  const result = await cabPack(ctx, 'this Saturday');
  const pack = issue(result.key);
  assert.match(pack.summary, /^CAB pack for Saturday night window, Jan 9, 2027, 00:00 – 06:00 UTC \(prepared /);
  assert.equal(pack.description.content[0].type, 'panel');
  const content = adfText(pack.description);
  assert.match(content, /finds 1 predicted outage .*shows 1 overlap warning /);
  assert.match(content, /OPS-1 Maintenance on a/);
  assert.match(content, /partial: more groups may matter/);
  assert.doesNotMatch(content, /\(s\)/);
  KV.get('windows').push({ id: 'w-sun', name: 'Sunday night window', start: sat + 86400_000, end: sat + 2 * 86400_000 });
  const sunday = await cabPack({ accountId: 'reviewer' }, 'Sunday');
  const empty = adfText(issue(sunday.key).description);
  assert.match(empty, /finds no joint outage\..*No changes are scheduled in this window/);
  assert.doesNotMatch(empty, /Every change.*safe|OPS-1/);
});

test('X7 X8 — the second CAB window prices only its overlap with a spanning outage', async () => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  KV.set('windows', [
    { id: 'first', name: 'First', start: sat, end: sat + 90 * 60000 },
    { id: 'next', name: 'Second', start: sat + 90 * 60000, end: sat + 180 * 60000 },
  ]);
  const result = await cabPack(ctx, 'next');
  const text = adfText(issue(result.key).description);
  assert.match(text, /finds 1 predicted outage.*\$600 at risk/);
  assert.match(text, /Shop \(60 min\).*01:30.*02:30/);
  assert.doesNotMatch(text, /First/);
});

test('W15 — concurrent CAB link calls post once and replay the receipt only for the authorized owner', async (t) => {
  const { uiHandler } = await import('../src/index.js');
  const [a, b] = pair();
  const { key, linkToken } = (await uiHandler.cabPack({ context: ctx })).data;
  const link = (context = ctx) => uiHandler.linkCabPack({ context, payload: { linkToken } });
  const replies = await Promise.all([link(), link(), link()]);
  assert.deepEqual(issue(key).links.sort(), [a.key, b.key]);
  const winner = replies.find((reply) => reply.ok);
  assert.equal(winner.data.links, 2);
  for (const reply of replies) {
    if (reply.ok) assert.deepEqual(reply, winner);
    else assert.match(reply.error, /already linking/i);
  }
  assert.deepEqual(await link(), winner);
  assert.equal((await link({ accountId: 'other' })).ok, false);
  J.users.admin.perms.OPS = [];
  assert.equal((await link()).ok, false);
  J.users.admin.perms.OPS = [...permissions];
  const expires = Date.now() + 3_600_000;
  t.mock.method(Date, 'now', () => expires);
  assert.match((await link()).error, /expired/);
  assert.equal(J.log.filter((r) => r.path.endsWith('/issueLink')).length, 2);
});

test('W15 — losing a final link receipt cannot reopen the job or discard the winner’s counts', async (t) => {
  const { uiHandler } = await import('../src/index.js');
  pair();
  const { key, linkToken } = (await uiHandler.cabPack({ context: ctx })).data;
  const link = () => uiHandler.linkCabPack({ context: ctx, payload: { linkToken } });
  const save = kvs.set.bind(kvs);
  let interrupted = false;
  t.mock.method(kvs, 'set', (name, ...args) => {
    if (issue(key).links.length && !interrupted) {
      interrupted = true;
      throw new Error('Receipt store unavailable');
    }
    return save(name, ...args);
  });
  assert.equal((await link()).data.links, 2);
  assert.equal(interrupted, true);
  assert.match((await link()).error, /already linking/i);
  assert.equal(issue(key).links.length, 2);

  // A call admitted in the last second can finish checking permissions
  // after the job and even the unconfirmed claim have expired.
  let now = Date.now() + 3_599_000;
  t.mock.method(Date, 'now', () => now);
  intercept(t, 'asUser', async (path, _options, next) => {
    const result = await next();
    if (path.includes('/mypermissions')) now += 2_500;
    return result;
  });
  assert.match((await link()).error, /expired/);
  assert.equal(issue(key).links.length, 2);
});

test('X37 L16 — UI returns key before any link call, then reports failures and rechecks permissions', async (t) => {
  const { uiHandler } = await import('../src/index.js');
  const [item] = pair();
  const result = await uiHandler.cabPack({ context: ctx });
  assert.equal(result.ok, true, result.error);
  const { key, linkToken, linksPending, links } = result.data;
  assert.equal(linksPending, 2);
  assert.equal(links, 0);
  assert.ok(linkToken);
  assert.equal(issue(key).links.length, 0);
  const link = (context) => uiHandler.linkCabPack({ context, payload: { linkToken } });
  assert.equal((await link({ accountId: 'other' })).ok, false);
  J.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  assert.equal((await link(ctx)).data.linkPermission, false);
  J.users.admin.perms.OPS = [...permissions];
  item.security = true;
  item.securityUsers = ['admin'];
  intercept(t, 'asApp', (path, _opts, next) => path.endsWith('/issueLink') ? resp(400, { errorMessages: ['Link type unknown'] }) : next());
  const final = await link(ctx);
  assert.equal(final.ok, true, final.error);
  assert.deepEqual([final.data.links, final.data.linksSkipped, final.data.linksFailed, final.data.linksPending, final.data.notLinked], [0, 1, 1, 0, 2]);
});

test('X37 — failure to save the link task still returns the created CAB key', async (t) => {
  const { uiHandler } = await import('../src/index.js');
  pair();
  const original = kvs.set.bind(kvs);
  t.mock.method(kvs, 'set', (key, ...args) => {
    if (key.startsWith('cab-links:')) throw new Error('storage unavailable');
    return original(key, ...args);
  });
  const result = await uiHandler.cabPack({ context: ctx });
  assert.ok(issue(result.data.key));
  assert.deepEqual([result.data.linkToken, result.data.linksSkipped], [null, 2]);
});

test('X37 X48 — rate-limited links respect the budget and never lose the created key', async (t) => {
  const { cabPack } = await import('../src/backend/features.js');
  pair();
  let attempts = 0;
  intercept(t, 'asApp', (path, _opts, next) => {
    if (!path.endsWith('/issueLink')) return next();
    attempts++;
    return resp(429, {}, '45');
  });
  const result = await cabPack(ctx);
  assert.ok(issue(result.key));
  assert.deepEqual([result.linksFailed, attempts, result.notLinked], [2, 2, 2]);
});

test('X21 — UTF-8 ADF stays inside the byte budget with long names, without a dangling table heading', async () => {
  const { cabPack } = await import('../src/backend/features.js');
  topology();
  KV.get('topology').services[0].name = '服務'.repeat(800);
  for (let i = 0; i < 20; i++) {
    track('a', 2 + 100 * i); track('b', 2 + 100 * i);
  }
  const result = await cabPack(ctx);
  const adf = issue(result.key).description;
  assert.ok(Buffer.byteLength(JSON.stringify(adf)) <= 30000);
  assert.equal(result.shortened, true);
  for (const [i, n] of adf.content.entries()) {
    if (n.type === 'heading' && (n.attrs.level === 3 || adfText(n).startsWith('Facts to verify'))) {
      assert.equal(adf.content[i + 1].type, 'table');
    }
  }
});
