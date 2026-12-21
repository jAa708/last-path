import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import '../backend/register.mjs';

const { default: api } = await import('@forge/api');
const { kvs } = await import('@forge/kvs');
const svc = await import('../../src/backend/service.js');
const feat = await import('../../src/backend/features.js');
const handlers = await import('../../src/index.js');
const jira = await import('../../src/backend/jira.js');
const demo = (await import('../../src/engine/demo.js')).default;

const J = globalThis.__jira;
const KV = globalThis.__kvs;
const MIN = 60_000;
const DAY = 1_440 * MIN;
const SAT = Date.UTC(2027, 0, 9);
const NOW = SAT - 3 * DAY;
const ctx = { accountId: 'admin' };
const all = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'CREATE_ISSUES', 'DELETE_ISSUES', 'ADD_COMMENTS', 'LINK_ISSUES'];

beforeEach((t) => {
  KV.clear();
  J.issues.clear();
  J.counters = {};
  J.log = [];
  J.projects = { OPS: { id: '100', key: 'OPS', name: 'Operations', projectTypeKey: 'software' } };
  J.users = { admin: { admin: true, perms: { OPS: all } } };
  J.user = 'admin';
  t.mock.method(Date, 'now', () => NOW);
});

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const waitGate = () => Promise.withResolvers();
const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const persisted = (issue) => KV.get(`chg:${issue.id}`);
const adfText = (n) => n.type === 'text' ? n.text : (n.content || []).map(adfText).join(' ');

function intercept(t, identity, route) {
  const get = api[identity].bind(api);
  t.mock.method(api, identity, () => {
    const real = get();
    return { requestJira: (path, options = {}) => route(path, options, () => real.requestJira(path, options)) };
  });
}

function topology(structure = { k: 1, of: ['ci:a', 'ci:b'] }) {
  return {
    cis: ['a', 'b', 'c'].map((id) => ({ id, name: id })),
    groups: [],
    services: [{ id: 'shop', name: 'Shop', structure, costPerHour: 600 }],
  };
}

function track(ci, start, end, project = 'OPS') {
  const issue = J.createIssue(project, `Maintenance on ${ci}`);
  KV.set(`chg:${issue.id}`, { id: issue.id, key: issue.key, summary: issue.summary, cis: [ci], start, end, demo: false });
  return issue;
}

function preparePair() {
  KV.set('topology', topology());
  KV.set('windows', [{ id: 'sat', name: 'Saturday', type: 'maintenance', start: SAT, end: SAT + 360 * MIN }]);
  return [track('a', SAT + 60 * MIN, SAT + 90 * MIN), track('b', SAT + 60 * MIN, SAT + 90 * MIN)];
}

function putDemoFixture() {
  KV.set('topology', demo.topology());
  KV.set('settings', { tz: 'UTC', seeded: true, projectKey: 'OPS', saturday: SAT });
  KV.set('windows', demo.windows(SAT));
  for (const change of demo.changes(SAT)) {
    const issue = J.createIssue('OPS', change.summary);
    KV.set(`chg:${issue.id}`, { ...change, id: issue.id, key: issue.key, demo: true, weekOf: SAT });
  }
}

test('fresh site control: board distinguishes no schedule and admin permission is enforced', async () => {
  J.projects = {};
  assert.equal((await svc.board({ persist: true })).empty, true);
  assert.deepEqual(await svc.projects(), []);
  J.users.viewer = { admin: false, perms: {} };
  J.user = 'viewer';
  const r = await handlers.adminHandler.setup({});
  assert.equal(r.ok, false);
  assert.match(r.error, /Only Jira administrators/);
});

test('software project control: load without JSM or a Change type, then repeat after completion', async () => {
  const first = await seed();
  assert.equal(first.count, 25);
  assert.equal(first.issueType, 'Task');
  assert.equal((await seed()).alreadySeeded, true);
  assert.equal(J.issues.size, 25);
});

test('demo retry reuses all Jira work items after a storage error', async (t) => {
  const set = kvs.set.bind(kvs);
  let failOnce = true;
  t.mock.method(kvs, 'set', async (key, value, opts) => {
    if (key === 'topology' && failOnce) {
      failOnce = false;
      throw new Error('temporary map write failure');
    }
    return set(key, value, opts);
  });
  await assert.rejects(seed, /temporary map write failure/);
  assert.equal(J.issues.size, 25);
  await seed();
  assert.equal(J.issues.size, 25, 'retry created a second set after Jira had already accepted the first');
});

test('concurrent demo loads recheck seeded state under the lock', async (t) => {
  const firstInBulk = waitGate();
  const allowFirstBulk = waitGate();
  const secondInPermissions = waitGate();
  const allowSecondPermissions = waitGate();
  let holdSecond = false;
  intercept(t, 'asApp', async (path, _opts, next) => {
    if (path.endsWith('/issue/bulk') && !holdSecond) {
      firstInBulk.resolve();
      await allowFirstBulk.promise;
    }
    return next();
  });
  intercept(t, 'asUser', async (path, _opts, next) => {
    if (holdSecond && path.includes('projectKey=OPS')) {
      secondInPermissions.resolve();
      await allowSecondPermissions.promise;
    }
    return next();
  });
  const first = seed();
  await firstInBulk.promise;
  holdSecond = true;
  const second = seed();
  await secondInPermissions.promise;
  allowFirstBulk.resolve();
  try { await first; } finally { allowSecondPermissions.resolve(); }
  await second;
  assert.equal(J.issues.size, 25, 'the second tab saw unseeded settings, then took the lock after the first tab released it');
});

test('partial bulk creation binds later successes to their real demo records', async (t) => {
  let partial = true;
  intercept(t, 'asApp', (path, options, next) => {
    if (!partial || !path.endsWith('/issue/bulk')) return next();
    partial = false;
    const issueUpdates = JSON.parse(options.body).issueUpdates;
    assert.match(issueUpdates[0].fields.summary, /Patch pay-db-2/);
    const later = J.createIssue('OPS', issueUpdates[1].fields.summary);
    return response(201, {
      issues: [{ id: later.id, key: later.key }],
      errors: issueUpdates.flatMap((_, i) => i === 1 ? [] : [
        { failedElementNumber: i, elementErrors: { errorMessages: ['Work item was refused'] } },
      ]),
    });
  });
  await assert.rejects(seed, /Created 1 of 25/);
  await seed();
  assert.equal(J.issues.size, 25);
  const mismatches = [...J.issues.values()].filter((i) => i.summary !== persisted(i)?.summary);
  assert.deepEqual(mismatches.map((i) => [i.summary, persisted(i)?.summary]), []);
});

test('remove and delete also deletes demo items previously untracked', async () => {
  putDemoFixture();
  KV.get('settings').demoIds = [...J.issues.keys()];
  const first = J.issues.values().next().value;
  await svc.removeChange({ issueId: first.id, issueKey: first.key });
  const result = await svc.removeDemo({ deleteIssues: true });
  assert.equal(result.deleted, 25);
  assert.equal(J.issues.size, 0);
});

test('reset distinguishes work items the app cannot read from missing items', async (t) => {
  putDemoFixture();
  KV.get('settings').demoRefs = Object.fromEntries([...J.issues.keys()].map((id) => [persisted({ id }).ref, id]));
  const existing = J.issues.values().next().value;
  intercept(t, 'asApp', async (path, options, next) => {
    if (!path.endsWith('/issue/bulkfetch')) return next();
    const body = await (await next()).text().then(JSON.parse);
    body.issues = body.issues.filter((issue) => issue.id !== existing.id);
    body.issueErrors.push({ id: existing.id, error: 'not visible to app' });
    return response(200, body);
  });
  const result = await svc.resetDemo();
  assert.equal(J.issues.has(existing.id), true);
  assert.equal(result.missingDemo, 0, 'reset silently counts an existing but unreadable item as gone');
});

test('forced replacement does not certify unchecked work as safe', async () => {
  KV.set('topology', topology());
  const tracked = track('a', SAT + 60 * MIN, SAT + 90 * MIN);
  const result = await feat.importApply(feat.TINY_SAMPLE, [], true, 'UTC');
  assert.equal(result.orphans, 1);
  const board = await svc.board({ facts: false });
  const sidebar = await svc.issueView({ issueKey: tracked.key, issueId: tracked.id });
  const whatIf = await handlers.actWhatIfMove({ issueKey: tracked.key, newStart: 'Saturday 04:00' });
  assert.deepEqual({ safe: board.totals.safe, solo: sidebar.aloneVerdict.safe, claimsSafe: whatIf.includes('safe on its own') },
    { safe: 0, solo: false, claimsSafe: false });
});

test('setup retains the assumed-k badge after import', async () => {
  const csv = [
    'type,id,name,extra', 'service,shop,Shop,', 'ci,a,A,', 'ci,b,B,',
    'group,pair,Pair,', 'member,pair,a,', 'member,pair,b,', 'depends,shop,pair,',
  ].join('\n');
  assert.deepEqual((await feat.importPreview(csv)).report.unconfirmedGroups, ['pair']);
  await feat.importApply(csv, [], false, 'UTC');
  assert.equal((await svc.setup()).groups[0].unconfirmed, true);
});

test('reimport keeps an already established UTC schedule', async () => {
  await feat.importApply(feat.TINY_SAMPLE, [], false, 'UTC');
  const before = KV.get('windows');
  await feat.importApply(feat.TINY_SAMPLE, [], false, 'Asia/Tokyo');
  assert.deepEqual(KV.get('windows'), before);
  assert.equal((await svc.setup()).settings.tz, 'UTC');
});

test('a re-slot uses the editable alternative for a browse-only partner', async () => {
  const [, editable] = preparePair();
  const [first] = J.issues.values();
  first.project = 'VIEW';
  J.users.admin.perms.VIEW = ['BROWSE_PROJECTS'];
  const plan = await svc.propose(ctx);
  assert.deepEqual(plan.moves.map((m) => m.key), [editable.key]);
  assert.deepEqual(KV.get(`plan:${plan.id}`).moves.map((m) => m.id), [editable.id]);
});

test('a plan does not overwrite a save completed during its permission check', async (t) => {
  preparePair();
  const plan = await svc.propose(ctx);
  assert.equal(plan.moves.length, 1);
  const issue = J.issues.get(KV.get(`plan:${plan.id}`).moves[0].id);
  const checked = waitGate();
  const release = waitGate();
  let first = true;
  intercept(t, 'asUser', async (path, _options, next) => {
    if (first && path.includes('EDIT_ISSUES') && path.includes(`issueId=${issue.id}`)) {
      first = false;
      checked.resolve();
      await release.promise;
    }
    return next();
  });
  const applying = svc.apply(ctx, plan.id).then((value) => value, (error) => ({ error: error.message }));
  await checked.promise;
  try {
    await svc.saveChange({ issueId: issue.id, issueKey: issue.key }, { date: '2027-01-09', time: '04:00', durationMin: 30, cis: persisted(issue).cis });
  } finally { release.resolve(); }
  const applied = await applying;
  assert.deepEqual({ start: new Date(persisted(issue).start).toISOString(), rejected: !!applied.error },
    { start: '2027-01-09T04:00:00.000Z', rejected: true });
});

test('an older verdict sync cannot replace the new Jira property', async () => {
  const [issue] = preparePair();
  const stale = await svc.loadAll();
  await svc.saveChange({ issueId: issue.id, issueKey: issue.key }, { date: '2027-01-09', time: '04:00', durationMin: 30, cis: ['a'] });
  assert.equal(issue.props['last-path'].verdict, 'safe');
  await svc.syncVerdicts(stale);
  assert.deepEqual([issue.props['last-path'].startIso, issue.props['last-path'].verdict], ['2027-01-09T04:00:00Z', 'safe']);
});

test('aborted property removal remains eligible for retry', async (t) => {
  const [issue] = preparePair();
  await svc.syncVerdicts();
  let fail = true;
  intercept(t, 'asApp', (path, options, next) => {
    if (fail && options.method === 'DELETE' && path.includes(`/issue/${issue.id}/properties/`)) {
      fail = false;
      return response(503, { errorMessages: ['temporary write failure'] });
    }
    return next();
  });
  await svc.removeChange({ issueId: issue.id, issueKey: issue.key });
  await svc.syncVerdicts();
  assert.equal('last-path' in issue.props, false, 'the deleted verdict signature is no longer available to retry cleanup');
});

test('CAB creation falls back to an allowed type after Task is refused', async (t) => {
  preparePair();
  intercept(t, 'asApp', (path, options, next) => {
    if (path.includes('/createmeta/')) return response(200, { issueTypes: [{ id: '3', name: 'Task' }, { id: '4', name: 'Story' }] });
    if (path.endsWith('/issue') && JSON.parse(options.body).fields.issuetype.id === '3') {
      return response(400, { errors: { customfield_10001: 'Required for Task' } });
    }
    return next();
  });
  const result = await feat.cabPack(ctx);
  assert.ok(result.key);
});

test('CAB can choose a writable project when the earliest tracked project is browse-only', async () => {
  track('c', SAT, SAT + 30 * MIN, 'VIEW');
  preparePair();
  J.users.admin.perms.VIEW = ['BROWSE_PROJECTS'];
  const result = await feat.cabPack(ctx);
  assert.match(result.key, /^OPS-/);
});

test('W4 a CAB 503 without a creation still blocks retry until the one-minute claim expires', async (t) => {
  preparePair();
  let failOnce = true;
  intercept(t, 'asApp', (path, _opts, next) => {
    if (failOnce && path.endsWith('/issue')) {
      failOnce = false;
      return response(503, { errorMessages: ['temporary create failure'] });
    }
    return next();
  });
  await assert.rejects(() => feat.cabPack(ctx), /did not confirm creation.*Check the project/);
  t.mock.method(Date, 'now', () => NOW + MIN - 1);
  await assert.rejects(() => feat.cabPack(ctx), /Check Jira/);
  assert.equal([...J.issues.values()].some((i) => i.labels.includes('last-path-cab-pack')), false);
  t.mock.method(Date, 'now', () => NOW + MIN);
  const retry = await feat.cabPack(ctx);
  assert.ok(retry.key);
});

test('CAB links still work after Jira changes a work item key', async () => {
  const [issue, partner] = preparePair();
  issue.key = 'OPS-99';
  const result = await feat.cabPack(ctx);
  const pack = [...J.issues.values()].find((i) => i.key === result.key);
  assert.deepEqual(pack.links.sort(), [issue.key, partner.key].sort());
});

test('CAB size reduction handles an oversized single row', async () => {
  preparePair();
  const input = topology();
  input.services = Array.from({ length: 7 }, (_, i) => ({
    id: `shop-${i}`, name: `Service ${i} ${'long local description '.repeat(245)}`, structure: input.services[0].structure,
  }));
  await feat.importApply(JSON.stringify(input), [], false, 'UTC');
  const result = await feat.cabPack(ctx);
  const pack = [...J.issues.values()].find((i) => i.key === result.key);
  const chars = JSON.stringify(pack.description).length;
  assert.ok(chars <= 30_000, `the created payload still has ${chars} ADF JSON characters`);
});

test('a scoped CAB pack reports counts for the actual selected window', async () => {
  putDemoFixture();
  const result = await feat.cabPack(ctx, 'Sunday');
  const pack = [...J.issues.values()].find((i) => i.key === result.key);
  assert.equal(result.windows, 1);
  assert.match(adfText(pack.description).split(' Sunday night window')[0], /shows 0 overlap warnings.*finds 0 predicted outage/);
});

test('Rovo and MCP resolve a natural-language Thursday CAB scope', async () => {
  putDemoFixture();
  const result = await handlers.actListCollisions({ scope: "Thursday's CAB" });
  assert.match(result.split('\n')[0], /In Thursday evening window/);
});

test('repeated local times need a zone offset in Rovo and MCP', () => {
  const settings = { tz: 'America/New_York' };
  assert.equal(feat.parseWhen('2027-11-07T01:30:00-04:00', settings), Date.UTC(2027, 10, 7, 5, 30));
  assert.equal(feat.parseWhen('2027-11-07T01:30:00-05:00', settings), Date.UTC(2027, 10, 7, 6, 30));
  assert.ok(Number.isNaN(feat.parseWhen('2027-11-07 01:30', settings)), 'the tool chooses one of two possible instants');
});

test('an impossible calendar date is rejected even with an explicit offset', () => {
  const actual = feat.parseWhen('2027-02-30T01:30:00Z', { tz: 'UTC' });
  assert.ok(Number.isNaN(actual), `normalized to ${new Date(actual).toJSON()}`);
});

test('check-window does not silently lengthen requested two-minute work', async () => {
  KV.set('topology', topology());
  const result = await handlers.actCheckWindow({ configurationItems: 'a', start: '2027-01-09T01:00:00Z', durationMinutes: 2 });
  assert.match(result.split('\n')[0], /01:02|at least 5 minutes|minimum.*5 minutes/i);
});

test('weekly demo rollover preserves the real duration through a spring-forward', async (t) => {
  const tz = 'America/New_York';
  const sat = Date.UTC(2027, 2, 6, 5);
  const sundayLocalOne = sat + 25 * 60 * MIN;
  t.mock.method(Date, 'now', () => sat + DAY);
  const initial = { topology: topology(), windows: [], settings: { seeded: true, saturday: sat, tz },
    changes: [{ id: '10900', demo: true, weekOf: sat, start: sundayLocalOne, end: sundayLocalOne + 120 * MIN, cis: ['a'] }] };
  const [shifted] = (await svc.keepDemoFresh(initial, { persist: false })).changes;
  assert.equal(new Date(shifted.start).toISOString(), '2027-03-14T06:00:00.000Z');
  assert.equal((shifted.end - shifted.start) / MIN, 120);
});

test('a concurrent board load never returns the old week during demo rollover', async (t) => {
  putDemoFixture();
  t.mock.method(Date, 'now', () => SAT + 10 * DAY);
  const writing = waitGate();
  const release = waitGate();
  const batch = kvs.batchSet.bind(kvs);
  t.mock.method(kvs, 'batchSet', async (items) => {
    writing.resolve();
    await release.promise;
    return batch(items);
  });
  const first = svc.board({ persist: true, facts: false });
  await writing.promise;
  let second;
  try { second = await svc.board({ persist: true, facts: false }); } finally { release.resolve(); }
  const current = await first;
  assert.equal(current.totals.collisions, 3);
  assert.equal(second.totals.collisions, current.totals.collisions);
});

test('two admins can update different redundancy groups without losing a save', async () => {
  const input = topology('grp:g1');
  input.groups = ['g1', 'g2'].map((id) => ({ id, name: id, k: 1, of: ['ci:a', 'ci:b'] }));
  KV.set('topology', input);
  await Promise.all([svc.setGroupK('g1', 2), svc.setGroupK('g2', 2)]);
  assert.deepEqual(KV.get('topology').groups.map((group) => group.k), [2, 2]);
});

test('overnight labels show the calendar date on both sides', async () => {
  KV.set('topology', topology());
  KV.set('settings', { tz: 'Asia/Tokyo' });
  const issue = track('a', Date.UTC(2027, 0, 9, 14, 30), Date.UTC(2027, 0, 9, 16));
  const board = await svc.board({ facts: false });
  const row = board.changes.find((c) => c.id === issue.id);
  assert.match(row.when, /Sat, Jan 9.*23:30.*Sun, Jan 10.*01:00/);
});

test('each occupied maintenance window receives its collision', async () => {
  preparePair();
  KV.set('windows', [
    { id: 'a', name: 'First', start: SAT, end: SAT + 90 * MIN },
    { id: 'b', name: 'Second', start: SAT + 90 * MIN, end: SAT + 180 * MIN },
  ]);
  track('c', SAT + 95 * MIN, SAT + 100 * MIN);
  const board = await svc.board({ facts: false });
  const second = board.windows.find((w) => w.id === 'b');
  assert.ok(second.timeline.bands.some((band) => band.type === 'collision'));
  assert.equal(second.collisions.length, 1, 'the second window has an outage band and a “safe” card state');
});

test('calendar warnings belong to the window with the actual overlap', async () => {
  KV.set('topology', topology());
  KV.set('windows', [
    { id: 'a', name: 'First', start: SAT, end: SAT + 60 * MIN },
    { id: 'b', name: 'Second', start: SAT + 60 * MIN, end: SAT + 240 * MIN },
  ]);
  track('a', SAT + 30 * MIN, SAT + 100 * MIN);
  track('b', SAT + 70 * MIN, SAT + 100 * MIN);
  const board = await svc.board({ facts: false });
  assert.deepEqual(board.windows.map((w) => w.naive), [0, 1]);
});

test('the project picker can reach a creatable project beyond the first 500', async (t) => {
  const values = Array.from({ length: 501 }, (_, i) => ({ id: String(i), key: `PROJ${i}`, name: `Project ${i}`, projectTypeKey: 'software' }));
  intercept(t, 'asUser', (path, _opts, next) => {
    if (!path.includes('/project/search')) return next();
    const url = new URL(path, 'http://jira.local');
    const start = Number(url.searchParams.get('startAt'));
    const end = start + Number(url.searchParams.get('maxResults'));
    return response(200, { values: values.slice(start, end), isLast: end >= values.length });
  });
  assert.equal((await jira.listProjects()).length, 501);
});

test('a normal proposal uses a bounded KVS value for a full 250-change schedule', async (t) => {
  preparePair();
  const topo = KV.get('topology');
  const checklist = Array.from({ length: 120 }, (_, n) => `site-router-${String(n + 1).padStart(3, '0')}`);
  topo.cis.push(...checklist.map((id) => ({ id, name: id })));
  for (let n = 0; n < 248; n += 1) {
    const issue = track('c', SAT + 180 * MIN, SAT + 240 * MIN);
    persisted(issue).cis = checklist;
  }
  const set = kvs.set.bind(kvs);
  t.mock.method(kvs, 'set', async (key, value, opts) => {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > 240 * 1024) throw new Error(`KVS value ${bytes} bytes exceeds ${240 * 1024}`);
    return set(key, value, opts);
  });
  assert.equal((await svc.propose(ctx)).moves.length, 1);
});

test('board response stays within the front-end payload limit on a supported schedule', async () => {
  const cis = Array.from({ length: 100 }, (_, i) => ({ id: `server-${i}`, name: `${i}: ${'hardware location labels '.repeat(46)}` }));
  const service = { id: 'shop', name: 'Shop', structure: { k: 99, of: cis.map((c) => `ci:${c.id}`) } };
  const input = { cis, groups: [], services: [service] };
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 200_000);
  await feat.importApply(JSON.stringify(input), [], false, 'UTC');
  for (let n = 0; n < 50; n += 1) {
    const start = SAT + 90 * MIN * n;
    track('server-0', start, start + 30 * MIN);
    track('server-1', start, start + 30 * MIN);
  }
  const result = await svc.board({ facts: false });
  assert.equal(result.totals.collisions, 50);
  const bytes = Buffer.byteLength(JSON.stringify({ ok: true, data: result }));
  assert.ok(bytes <= 5_000_000, `the resolver response has ${bytes} UTF-8 bytes`);
});
