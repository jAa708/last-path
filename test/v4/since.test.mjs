import assert from 'node:assert/strict';
import { context, day, evaluationDemo, handlers, item, jira, map, memory, minute, now, site, start, store, svc } from '../v3/site.mjs';
const { kvs } = await import('@forge/kvs');
const news = await import('../../src/backend/since.js');

const snapshots = () => [...memory].filter(([key]) => key.startsWith('seen:'));
const types = (since) => since?.items.map((x) => x.type);
const reader = { accountId: 'reader' };
const track = async (ci = 'a', offset = 0) => {
  const i = item(ci);
  const row = { id: i.id, key: i.key, cis: [ci], start: start + offset * minute, end: start + (offset + 60) * minute };
  await store.putChange(row);
  return row;
};
const shift = (row, delta) => store.putChange({ ...row, start: row.start + delta, end: row.end + delta });
async function board(user = context) {
  jira.user = user.accountId;
  const response = await handlers.uiHandler.board({ context: user, payload: { accountId: 'spoof' } });
  assert.ok(response.ok, response.error);
  return response.data;
}
async function mark(revision, user = context) {
  const response = await handlers.uiHandler.markSeen({ context: user, payload: { revision, accountId: 'spoof', items: [] } });
  assert.ok(response.ok, response.error);
  return response.data.marked;
}

site('Each user reads the same pending changes through current Jira permissions, including after a revocation', async (_, advance) => {
  jira.users.reader = { perms: { OPS: ['BROWSE_PROJECTS'] } };
  const a = await track('a');
  const first = await board();
  assert.equal(first.since, null);
  assert.equal((await board(reader)).since, null);
  assert.equal(snapshots().length, 2);
  const saved = structuredClone(snapshots());
  advance(minute);
  const b = await track('b');
  const c = await track('c');
  const hiddenFor = (row, account) => Object.assign(jira.issues.get(row.id), { security: true, securityUsers: [account] });
  hiddenFor(b, 'admin');
  hiddenFor(c, 'reader');
  const owner = await board();
  const peer = await board(reader);
  assert.deepEqual(types(owner.since), ['new-outage', 'added']);
  assert.deepEqual(owner.since.items[0].keys, [a.key, b.key]);
  assert.deepEqual(peer.since.items[0].keys, [a.key]);
  assert.deepEqual(peer.since.items[1].keys, [c.key]);
  for (const [seen, hidden] of [[owner.since, c], [peer.since, b]]) {
    const text = JSON.stringify(seen);
    assert.equal(seen.at, now);
    assert.equal(seen.label, 'Mon 12:00');
    assert.ok(!text.includes(hidden.key) && !text.includes(hidden.id) && !text.includes(jira.issues.get(hidden.id).summary));
    assert.match(seen.items[1].text, /2 changes added to the schedule: OPS-\d+ and 1 you cannot see/);
  }
  advance(minute);
  assert.deepEqual((await board()).since, owner.since);
  assert.deepEqual(snapshots(), saved, 'visits do not mark news as read');
  assert.equal(await mark(first.revision), false);
  assert.equal(await mark(String(owner.revision)), false);
  assert.deepEqual((await board()).since, owner.since);
  assert.equal(await mark(owner.revision), true);
  assert.equal((await board()).since, null);
  assert.deepEqual((await board(reader)).since, peer.since);
  hiddenFor(c, 'admin');
  assert.ok(!JSON.stringify((await board(reader)).since).includes(c.key));
  assert.doesNotMatch(JSON.stringify(snapshots()), /OPS-|Change \d+|reader|admin|spoof/);
});

site('An edit between the snapshot read and the writer defeats markSeen without a stale write', async (t) => {
  const a = await track();
  const { revision } = await board();
  const old = structuredClone(snapshots());
  const set = kvs.set.bind(kvs);
  let raced = false;
  t.mock.method(kvs, 'set', async (key, ...args) => {
    if (!raced && key === 'schedule-writer') {
      raced = true;
      await shift(a, minute);
    }
    return set(key, ...args);
  });
  assert.equal(await mark(revision), false);
  assert.ok(raced);
  assert.deepEqual(snapshots(), old);
  assert.deepEqual(types((await board()).since), ['moved']);
});

site('One additional snapshot read, no extra Jira requests, no news for text actions or unsigned calls', async (t) => {
  await track();
  const calls = [];
  const get = kvs.get.bind(kvs);
  t.mock.method(kvs, 'get', async (key) => { calls.push(key); return get(key); });
  const read = async (options) => {
    calls.length = 0;
    jira.log = [];
    const b = await svc.board({ facts: false, ...options });
    assert.equal(b.since, null);
    return { jira: jira.log, reads: [...calls] };
  };
  const unsigned = await read({});
  assert.equal(await mark(1, {}), false);
  assert.equal(snapshots().length, 0);
  for (let i = 0; i < 2; i++) {
    const signed = await read(context);
    assert.deepEqual(signed.jira, unsigned.jira);
    assert.equal(signed.reads.filter((key) => key.startsWith('seen:')).length, 1);
    assert.deepEqual(signed.reads.filter((key) => !key.startsWith('seen:')).sort(), unsigned.reads.sort());
  }
  await svc.board({ facts: false, details: false, textOnly: true });
  assert.equal(snapshots().length, 1);
});

site('The empty board is a baseline, removals stay anonymous, and finished work never appears as removed', async (_, advance) => {
  assert.equal((await board()).since, null);
  const a = await track();
  const b = await track('b');
  const fresh = await board();
  assert.deepEqual(types(fresh.since), ['new-outage', 'added']);
  assert.equal(await mark(fresh.revision), true);
  await store.deleteChange(b.id);
  const changed = await board();
  assert.deepEqual(types(changed.since), ['cleared-outage', 'removed']);
  assert.deepEqual(changed.since.items[0].keys, [a.key]);
  assert.ok(!JSON.stringify(changed.since).includes(b.key));
  assert.equal(await mark(changed.revision), true);
  await store.deleteChange(a.id);
  const empty = await board();
  assert.equal(empty.empty, true);
  assert.deepEqual(types(empty.since), ['removed']);
  assert.deepEqual(empty.since.items[0].keys, []);
  advance(a.end + 30 * minute - now);
  assert.equal((await board()).since, null);
});

site('The identity follows service and issue ids, with no news on renames or reordering', async () => {
  const a = await track();
  await track('b');
  assert.equal((await board()).since, null);
  jira.issues.get(a.id).key = 'OPS-90';
  const topology = structuredClone(map);
  topology.services[0].name = 'Online store';
  await store.commitMap(topology, await store.getSettings());
  assert.equal((await board()).since, null);
  await shift(a, 2 * 60 * minute);
  const data = await board();
  assert.deepEqual(types(data.since), ['cleared-outage', 'moved']);
  assert.match(data.since.items[0].text, /Online store/);
  assert.match(data.since.items[1].text, /OPS-90 moved from Tue 02:00 to Tue 04:00/);
  assert.ok(!JSON.stringify(data.since).includes(a.key));
  jira.issues.get(a.id).security = true;
  const revoked = (await board()).since;
  assert.deepEqual(types(revoked), ['cleared-outage']);
  assert.ok(!JSON.stringify(revoked).includes('OPS-90'));
});

site('A new spare warning, a planned outage and a restored spare are distinct from calendar changes', async () => {
  const topology = structuredClone(map);
  topology.groups[0].of.push('ci:c');
  topology.services.push({ id: 'report', name: 'Reporting', structure: 'ci:c', costPerHour: 10 });
  await store.commitMap(topology, await store.getSettings());
  await track('a');
  await board();
  const b = await track('b');
  await track('c', 360);
  const pending = await board();
  assert.deepEqual(types(pending.since), ['new-no-spare', 'new-planned', 'added']);
  assert.match(pending.since.items[1].text, /Reporting/);
  await mark(pending.revision);
  await shift(b, 120 * minute);
  assert.deepEqual(types((await board()).since), ['cleared-no-spare', 'moved']);
});

site('A lost spare that turns into an outage is reported as the outage, never as cleared', async () => {
  const topology = structuredClone(map);
  topology.groups[0].of.push('ci:c');
  await store.commitMap(topology, await store.getSettings());
  await track('a');
  await track('b');
  const before = await board();
  assert.equal(before.since, null);
  const c = await track('c');
  const worse = await board();
  assert.deepEqual(types(worse.since), ['new-outage', 'added']);
  await mark(worse.revision);
  await shift(c, 120 * minute);
  assert.deepEqual(types((await board()).since), ['new-no-spare', 'cleared-outage', 'moved']);
});

site('The board limits news to eight items with a count after the last and ranks an outage before moves', async () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(await track('a', 100 * i));
  await board();
  for (const row of rows) await shift(row, minute);
  await track('b', 1);
  const { since } = await board();
  assert.equal(since.items.length, 8);
  assert.equal(since.items[0].type, 'new-outage');
  assert.match(since.items.at(-1).text, /and 4 more\.$/);
  assert.doesNotMatch(JSON.stringify(since), /·/);
});

site('Snapshot TTL and logical expiry are 60 days even when storage delays deletion', async (t, advance) => {
  const set = kvs.set.bind(kvs);
  let ttl;
  t.mock.method(kvs, 'set', (key, value, options) => {
    if (key.startsWith('seen:')) ttl = options.ttl;
    return set(key, value, options);
  });
  const a = await track('a', 70 * 1440);
  const first = await board();
  assert.deepEqual(ttl, { value: 60, unit: 'DAYS' });
  await shift(a, minute);
  advance(60 * day - 1);
  assert.deepEqual(types((await board()).since), ['moved']);
  advance(1);
  assert.equal((await board()).since, null);
  assert.ok(snapshots()[0][1].revision > first.revision);
  assert.equal(snapshots()[0][1].at, now + 60 * day);
});

site('Failed KVS reads and failed Jira visibility checks never replace a baseline or reveal a stale key', async (t) => {
  const row = await track();
  await board();
  const saved = structuredClone(snapshots());
  await shift(row, minute);
  jira.bulkFails = true;
  assert.equal((await board()).since, null);
  jira.bulkFails = false;
  const get = kvs.get.bind(kvs);
  const fault = t.mock.method(kvs, 'get', (key) => key.startsWith('seen:') ? Promise.reject(new Error('storage')) : get(key));
  assert.equal((await board()).since, null);
  fault.mock.restore();
  assert.deepEqual(snapshots(), saved);
  assert.deepEqual(types((await board()).since), ['moved']);
});

site('Load, reset and remove clear every user, including snapshots missed by an eventually consistent scan', async (_, advance) => {
  jira.users.reader = { perms: { OPS: ['BROWSE_PROJECTS'], ITC: ['BROWSE_PROJECTS'] } };
  const visits = async () => {
    assert.equal((await board(reader)).since, null);
    assert.equal((await board()).since, null);
    assert.equal(snapshots().length, 2);
  };
  await visits();
  await evaluationDemo(advance, false);
  assert.equal(snapshots().length, 0);
  await visits();
  const previous = snapshots();
  await svc.resetDemo();
  assert.equal(snapshots().length, 0);
  // Simulate a stale first-visit write completing just after the reset.
  const [key, value] = previous[0];
  memory.set(key, { ...value, changes: [] });
  assert.equal((await board(reader)).since, null);
  memory.delete(key);
  jira.user = 'admin';
  await board();
  assert.equal(snapshots().length, 2);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal(snapshots().length, 0);
  await visits();
});

site('A dense snapshot is bounded without treating omitted findings as new on reload', async () => {
  const changes = Array.from({ length: store.MAX_CHANGES }, (_, i) =>
    ({ id: String(10000 + i), start, end: start + minute }));
  const state = { ...await store.readState(), changes };
  const vis = { map: Object.fromEntries(changes.map(({ id }, i) => [id, { key: 'OPS-' + (i + 1) }])) };
  const result = { exposures: [], runUps: [], alone: [], collisions: changes.map(({ id }, i) =>
    ({ services: [{ id: 's'.repeat(180) + i }], changes: [id, changes[(i + 1) % changes.length].id], end: start + minute })) };
  const read = () => news.boardNews(news.readSeen(state, 'admin'), 'admin', state, vis, now, result, new Set());
  assert.equal(await read(), null);
  const snapshot = snapshots()[0][1];
  assert.equal(snapshot.limited, true);
  assert.equal(snapshot.changes.length, 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 192 * 1024);
  assert.equal(await read(), null);
  // A subsequent move removes two known findings and adds one outside
  // the stored prefix. The omitted tail must remain unknown.
  const after = { ...result, collisions: [...result.collisions.slice(2), {
    services: [{ id: 'zzz' }], changes: ['10000', '10001'], end: start + minute,
  }] };
  state.revision++;
  await news.recordObservation(state, null, now, { accountId: 'admin', moves: [{ id: '10000', to: { start, end: start + minute } }],
    before: { result, exposureIds: new Set() }, after: { result: after, exposureIds: new Set() } });
  result.collisions = after.collisions;
  assert.equal(await read(), null);
});

site('A late first visit cannot overwrite a newer acknowledgement', async () => {
  await track();
  const state = await store.readState();
  const late = news.readSeen(state, 'admin');
  await track('b');
  const fresh = await board();
  assert.equal(await mark(fresh.revision), true);
  const saved = structuredClone(snapshots());
  await news.boardNews(late, 'admin', state, { map: {} }, now);
  assert.deepEqual(snapshots(), saved);
  assert.equal((await board()).since, null);
});

site('A failed snapshot update cannot undo a successful Apply or discard the daily point', async (t) => {
  await track('a');
  await track('b');
  await board();
  const plan = await svc.propose(context);
  const set = kvs.set.bind(kvs);
  t.mock.method(kvs, 'set', (key, ...args) => {
    if (key.startsWith('seen:')) throw new Error('Write refused');
    return set(key, ...args);
  });
  const result = await svc.apply(context, plan.id);
  assert.equal(result.applied.length, 1);
  assert.equal(result.failed.length, 0);
  assert.equal(await store.getPlan(plan.id), undefined);
  assert.equal((await store.readState()).trend[0].outages, 0);
});
