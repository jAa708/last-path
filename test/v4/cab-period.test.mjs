import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { api, context, features, handlers, item, jira, memory, minute, site, start, store } from '../v3/site.mjs';
const { kvs } = await import('@forge/kvs');

const packs = () => [...jira.issues.values()].filter((i) => i.labels.includes('last-path-cab-pack'));
const posts = () => jira.log.filter((r) => r.method === 'POST' && r.path.endsWith('/issue'));
const request = (scope) => features.cabPack(context, scope);
const board = () => handlers.uiHandler.cabPack({ context });
const link = (linkToken) => handlers.uiHandler.linkCabPack({ context, payload: { linkToken } });
const change = (i, ci) => store.putChange({ id: i.id, key: i.key, origin: 'manual', summary: i.summary,
  start, end: start + 60 * minute, cis: [ci] });
async function pair() {
  jira.users.admin.perms.OPS.push('LINK_ISSUES');
  const a = item('a');
  const b = item('b');
  await change(a, 'a');
  await change(b, 'b');
  return [a, b];
}

site('CAB period · refresh the same pack immediately, keep current links and replace only obsolete ones', async (_t, advance) => {
  const [a, b] = await pair();
  const first = await request();
  const [pack] = packs();
  assert.equal(first.updated, false);
  assert.deepEqual(pack.links.sort(), [a.key, b.key].sort());
  const title = pack.summary;
  const note = jira.createIssue('OPS', 'Unrelated meeting note');
  pack.links.push(note.key);
  pack.fields.issuelinks.push({ id: '202', type: { name: 'Relates' }, outwardIssue: { id: note.id, key: note.key } });
  pack.labels.push('extra');
  await change(b, 'c');
  const c = item('b');
  await change(c, 'b');
  advance(2 * minute);
  const result = await request();
  assert.equal(result.key, first.key);
  assert.equal(result.updated, true);
  assert.equal(result.links, 2);
  assert.equal(result.linksOutdated, 0);
  assert.notEqual(pack.summary, title);
  assert.match(JSON.stringify(pack.description), new RegExp(c.key));
  assert.deepEqual(pack.links.sort(), [a.key, c.key, note.key].sort());
  assert.ok(pack.labels.includes('extra'));
  assert.equal(posts().length, 1);
  assert.equal(jira.log.filter((r) => r.path.endsWith('/issueLink')).length, 3);
  assert.ok(jira.log.some((r) => r.who === 'admin' && r.method === 'PUT' && r.path.endsWith('/issue/' + pack.id)));
  assert.ok(jira.log.some((r) => r.who === 'admin' && r.method === 'DELETE' && r.path.includes('/issueLink/')));
  const rendered = await mount('board', 'PackMessage', { pack: result });
  assert.equal(rendered().child('SectionMessage').title, 'CAB pack updated');
  assert.match(rendered().text, /Updated the open pack OPS-/);
});

site('CAB period · Board and Rovo invalidate old link jobs and remove the last link after resolution', async () => {
  const [, b] = await pair();
  const first = (await board()).data;
  const next = (await board()).data;
  assert.equal(next.updated, true);
  assert.equal(next.key, first.key);
  assert.match((await link(first.linkToken)).error, /older link request/);
  assert.equal((await link(next.linkToken)).data.links, 2);
  const answer = await handlers.actCabPack({}, { principal: context });
  assert.match(answer, /Updated the open CAB pack OPS-3 .*linked to 2 changes/);
  assert.equal(jira.log.filter((r) => r.path.endsWith('/issueLink')).length, 2);
  await change(b, 'c');
  const updated = (await board()).data;
  assert.equal(updated.linksOutdated, 2);
  const done = (await link(updated.linkToken)).data;
  assert.deepEqual([done.links, done.linksOutdated], [0, 0]);
  assert.deepEqual(packs()[0].links, []);
  assert.equal(posts().length, 1);
});

site('CAB period · an older legacy duplicate, a closed pack and other work items are left untouched', async () => {
  const [, b] = await pair();
  const first = await request();
  const [old] = packs();
  const initial = structuredClone(old);
  const legacy = jira.createIssue('OPS', old.summary, [...old.labels], old.description);
  legacy.links = [...old.links];
  legacy.fields.issuelinks = old.fields.issuelinks.map((l) => ({ ...l, id: String(Number(l.id) + 100) }));
  const closed = jira.createIssue('OPS', old.summary, [...old.labels], old.description);
  closed.fields.status = { statusCategory: { key: 'done' } };
  const other = jira.createIssue('OPS', old.summary.replace('2027', '2030'), [...old.labels], old.description);
  const fake = jira.createIssue('OPS', old.summary.replace(/prepared .*/, 'prepared by hand)'), [...old.labels]);
  const unmarked = jira.createIssue('OPS', old.summary);
  jira.pageSize = 1;
  for (const name of memory.keys()) if (name.startsWith('cab:recent:')) memory.delete(name);
  await change(b, 'c');
  const latest = await request();
  assert.notEqual(latest.key, first.key);
  assert.equal(latest.key, legacy.key);
  assert.equal(latest.updated, true);
  assert.deepEqual(legacy.links, []);
  assert.deepEqual(old, initial);
  assert.equal(closed.description, old.description);
  assert.equal(other.description, old.description);
  assert.equal(fake.description, null);
  assert.equal(unmarked.description, null);
  assert.equal(posts().length, 1);
});

site('CAB period · a closed pack is replaced and separate windows on the same date never overwrite one another', async () => {
  await pair();
  const first = await request();
  packs()[0].fields.status = { statusCategory: { key: 'done' } };
  const second = await request();
  assert.equal(second.updated, false);
  assert.notEqual(second.key, first.key);
  memory.get('windows').push({ id: 'later', name: 'Later', type: 'maintenance', start: start + 6 * 60 * minute,
    end: start + 9 * 60 * minute });
  const night = await request('Night');
  const later = await request('Later');
  assert.notEqual(night.key, later.key);
  assert.equal((await request('Later')).key, later.key);
  assert.equal((await request('Night')).key, night.key);
});

site('CAB period · a failed search, a hidden pack, denied Edit or a refused update cannot trigger another POST', async () => {
  await pair();
  await request();
  const [pack] = packs();
  const previous = structuredClone(pack);
  jira.searchError = 'Hidden Jira data OPS-998';
  await assert.rejects(request(), (e) => /could not check/.test(e.message) && !e.message.includes('OPS-998'));
  delete jira.searchError;
  pack.security = true;
  await assert.rejects(request(), /Could not open/);
  delete pack.security;
  const user = jira.users.admin;
  user.perms.OPS = user.perms.OPS.filter((p) => p !== 'EDIT_ISSUES');
  await assert.rejects(request(), /permission to edit/);
  user.perms.OPS.push('EDIT_ISSUES');
  pack.blocked = ['description'];
  await assert.rejects(request(), /description/);
  delete pack.blocked;
  assert.equal(posts().length, 1);
  assert.deepEqual(pack, previous);
});

site('CAB period · callers without Link can update the body and a later authorized refresh reconciles stale links', async () => {
  const [, b] = await pair();
  await request();
  const [pack] = packs();
  await change(b, 'c');
  jira.users.admin.perms.OPS = jira.users.admin.perms.OPS.filter((p) => p !== 'LINK_ISSUES');
  const updated = await request();
  assert.deepEqual([updated.updated, updated.linksOutdated, updated.linkPermission], [true, 2, false]);
  assert.equal(pack.links.length, 2);
  assert.match(JSON.stringify(pack.description), /finds no joint outage/);
  jira.users.admin.perms.OPS.push('LINK_ISSUES');
  assert.equal((await request()).linksOutdated, 0);
  assert.deepEqual(pack.links, []);
});

site('CAB period · concurrent callers cannot both create the same pack', async (t) => {
  await pair();
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (opts.method === 'POST' && path.endsWith('/issue')) {
      entered.resolve();
      await proceed.promise;
    }
    return client.requestJira(path, opts);
  } }));
  const first = request();
  await entered.promise;
  try {
    await assert.rejects(features.cabPack({ accountId: 'second' }), /already in progress/);
  } finally { proceed.resolve(); }
  const receipt = await first;
  assert.equal((await features.cabPack({ accountId: 'second' })).key, receipt.key);
  assert.equal(posts().length, 1);
});

site('CAB period · an empty search index after creation triggers a direct check, not another POST', async (t) => {
  await pair();
  const original = await request();
  const [pack] = packs();
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (!path.endsWith('/search/jql')) return client.requestJira(path, opts);
    assert.deepEqual(JSON.parse(opts.body).reconcileIssues, [Number(pack.id)]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ issues: [], isLast: true }) };
  } }));
  const refreshed = await request();
  assert.equal(refreshed.key, original.key);
  assert.equal(posts().length, 1);
  pack.fields.status = { statusCategory: { key: 'done' } };
  assert.notEqual((await request()).key, original.key);
});

site('CAB period · a register failure after a confirmed POST preserves the receipt and guard', async (t) => {
  await pair();
  const set = kvs.set.bind(kvs);
  t.mock.method(kvs, 'set', (name, ...args) => {
    if (name.startsWith('cab:recent:')) throw new Error('Store unavailable');
    return set(name, ...args);
  });
  const created = await request();
  assert.equal(created.key, packs()[0].key);
  assert.equal(created.linkError, true);
  assert.deepEqual([created.linksSkipped, created.links], [2, 0]);
  await assert.rejects(request(), /Check Jira/);
  assert.equal(posts().length, 1);
});

site('CAB period · an unconfirmed creation also protects other callers while the issue is missing from search', async (t) => {
  await pair();
  const client = api.asApp();
  let creates = 0;
  t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
    if (path.endsWith('/issue') && opts.method === 'POST') {
      creates += 1;
      throw new Error('No confirmation');
    }
    return client.requestJira(path, opts);
  } }));
  await assert.rejects(request(), /did not confirm creation/);
  await assert.rejects(features.cabPack({ accountId: 'second' }), /Check Jira/);
  assert.equal(creates, 1);
});
