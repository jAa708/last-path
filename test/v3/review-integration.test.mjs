import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { api, config, context, destinations, edits, enable, features, handlers, item, jira, minute, now, payload, site, start, store, stored, subject, svc, time } from './site.mjs';

const pool = (ids) => ({ k: 1, of: [...ids].map((ci) => 'ci:' + ci) });
const shape = (items, services) => ({
  cis: [...items].map((id) => ({ id })), groups: [],
  services: services.map((structure, n) => ({ id: 's' + n, name: 'Service ' + n, structure, costPerHour: 600, users: 100 })),
});
const roll = (cis) => {
  const i = item(cis);
  i.labels.push('last-path-rolling');
  return i;
};
async function document() {
  const pack = await features.cabPack(context);
  return JSON.stringify([...jira.issues.values()].find((i) => i.key === pack.key).description);
}
const check = (configurationItems, rolling) => handlers.actCheckWindow({ configurationItems, rolling, start: time(start) });

site('F5 two phases produce a planned outage and a covered pair in every read surface', async () => {
  await store.commitMap(shape('abz', [{ all: ['ci:z', pool('ab')] }]), { tz: 'UTC' });
  const x = roll('z,a');
  const y = item('b');
  await enable();
  const view = await svc.issueView(subject(y));
  assert.equal(view.status, 'red');
  assert.equal(view.collisions[0].coveredByPlanned, true);
  assert.deepEqual(view.collisions[0].lastPath.sort(), ['a', 'b']);
  const facts = await handlers.actListCollisions({});
  assert.match(facts, /Planned downtime also covers 1 joint finding/);
  assert.match(facts, /a and b are down at the same time/);
  assert.match(await handlers.actExplainChange({ issueKey: y.key }), /Exact changes for Service 0 · OPS-1 \+ OPS-2/);
  assert.match(await handlers.actWhatIfMove({ issueKey: y.key, newStart: time(start) }), /a and b down/);
  assert.match(await document(), /Joint risks during planned downtime/);
  await svc.syncVerdicts();
  assert.equal(y.props['last-path'].verdict, 'outage');
  assert.ok(x.props['last-path'].services.includes('Service 0'));
});

site('F14 one feasible bill and visible alternative phases across board, MCP and CAB', async () => {
  await store.commitMap(shape('abcd', [pool('ab'), pool('cd')]), { tz: 'UTC', bufferMin: 0 });
  roll('a,c'); roll('b,d');
  await enable();
  const board = await svc.board();
  const w = board.windows.find((w) => w.collisions.length);
  const c = w.collisions[0];
  assert.deepEqual([board.totals.costAtRisk, w.totals.costAtRisk, c.costAtRisk, c.usersAffected], [600,600,600,100]);
  assert.ok(c.rollingAlternatives);
  const text = await handlers.actListCollisions({});
  assert.match(text, /different rolling phases/);
  assert.match(text, /\$600 at risk/);
  const pack = await document();
  assert.match(pack, /Service 0 \(60 min\) or Service 1 \(60 min\)/);
  assert.doesNotMatch(pack, /1,200/);
});

site('F15 F35 displayed cuts agree with diagrams and CAB keeps the two pairs separate', async () => {
  await store.commitMap(shape('abcd', [{ all: [pool('ab'), pool('cd')] }]), { tz: 'UTC' });
  const rows = [...'cdab'].map((ci) => roll(ci));
  await enable();
  const board = await svc.board();
  for (const card of [board.windows.find((w) => w.collisions.length).collisions[0],
    ...(await Promise.all(rows.map(async (i) => (await svc.issueView(subject(i))).collisions[0])))]) {
    const down = card.diagrams[0].elements.flatMap((g) => g.members.filter((m) => m.state === 'down').flatMap((m) => m.cis));
    assert.deepEqual(down.sort(), [...card.lastPath].sort());
    assert.match(card.rollingCuts, /every working path.*at the same time\.$/);
  }
  const pack = await document();
  assert.match(pack, /OPS-1 \+ OPS-2 or OPS-3 \+ OPS-4|OPS-3 \+ OPS-4 or OPS-1 \+ OPS-2/);
  assert.doesNotMatch(pack, /OPS-1 \+ OPS-2 \+ OPS-3/);
});

site('F7 999 of 1000 rolling sidebar has one grouped, bounded note and stays under 5 MB', async () => {
  const ids = Array.from({ length: 1000 }, (_, n) => 'srv-' + n);
  const topology = shape([], [{ k: 999, of: ids.map((id) => 'ci:' + id) }]);
  topology.cis = ids.map((id) => ({ id }));
  await store.commitMap(topology, { tz: 'UTC' });
  const i = item();
  await store.putChange({ id: i.id, key: i.key, origin: 'manual', cis: ids, rolling: true, start, end: start + 60 * minute });
  const view = await svc.issueView(subject(i));
  assert.equal(view.status, 'green');
  assert.equal(view.lastPaths.length, 1);
  assert.match(view.lastPaths[0].text, /and 994 more/);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) < 5000000);
  assert.ok((await handlers.actExplainChange({ issueKey: i.key })).length < 30000);
});

site('F8 exhausted rolling budget is visible on findings, in text, CAB and Jira history', async (t) => {
  const i = roll('a,b');
  await enable();
  let elapsed = 0;
  let ceiling = Infinity;
  t.mock.method(performance, 'now', () => Math.min(elapsed += 2000, ceiling));
  const b = await svc.board({ facts: false });
  const warning = /checked as all items down because the time limit was reached/;
  assert.match(b.warning, warning);
  assert.equal(b.windows.find((w) => w.alone.length).alone[0].rollingFallback, true);
  assert.match((await svc.issueView(subject(i))).warning, warning);
  assert.match(await check('a,b', true), warning);
  assert.match(await document(), warning);
  await svc.syncVerdicts();
  assert.match(i.props['last-path'].warning, warning);
  ceiling = 11000;
  elapsed = 0;
  const plan = await svc.proposeText(context);
  assert.match(plan, warning);
  assert.doesNotMatch(plan, /15-second/);
});

site('F17 F29 pantallas-3 rollback spill and a no-spare note never create a window or counts', async () => {
  const i = item('a', start + 240 * minute, 45);
  await enable();
  const b = await svc.board();
  assert.deepEqual(b.windows.map((w) => w.name), ['Night']);
  assert.doesNotMatch(JSON.stringify(b), /lastPathChanges|While this change runs alone/);
  const list = await handlers.actListCollisions({});
  assert.equal(JSON.parse(list.split('```')[1].slice(5)).lastPaths.length, 1);
  assert.match(list, /Safe · 1 change\. OPS-1\nNo spare while it runs \(information only\)\. Times include rollback\.[^\n]+\n- OPS-1 · [^\n]+07:15[^\n]+Shop needs b/);
  assert.doesNotMatch(list, /Outside maintenance|run[s]? a service/);
  item('b', start + 240 * minute, 45);
  await svc.syncNow();
  const view = await svc.issueView(subject(i));
  assert.equal(view.status, 'red');
  assert.match(view.lastPaths[0].text, /While this change runs alone/);
  assert.doesNotMatch(view.lastPaths[0].text, /carrying|shop\.0|Pair/);
});

site('F37 pantallas-7/13 new rolling work uses point four for notes, never point two', async () => {
  item('a', start + 240 * minute); await enable();
  const fixed = await check('a,b', false);
  assert.match(fixed, /Planned outage\. This work takes Shop down/);
  for (const flag of [true, 'true']) {
    const answer = await check('a,b', flag);
    assert.match(answer, /Rolling \(one item at a time\)/);
    const [, , risk, existing, alone] = answer.split(/^[1-4]\. /m);
    assert.doesNotMatch(risk + existing, /While this change runs alone/);
    assert.match(alone, /On its own: safe[\s\S]*While this change runs alone with a down/);
  }
  assert.match(await check('a,b', 'yes?'), /Set rolling/);
  const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
  assert.match(manifest, /No-spare notes are information only\. The change alone keeps the service up but creates a new\s+single point of failure\. Never treat this note as an amber verdict or propose moving work because of it\./);
  assert.match(manifest, /Explain either rule when asked\. Repeat warnings about stale pins\./);
  assert.match(manifest, /rolling:\s+title: Rolling work\s+type: boolean\s+required: false/);
});

site('F6 replay the reviewer’s eight Jira changes in displayed order and confirm every step', async () => {
  const at = (m) => now + m * minute;
  const topology = shape('0123456', ['03','625','025','102'].map(pool));
  topology.services.forEach((s, n) => { s.costPerHour = n + 1; });
  await store.commitMap(topology, { tz: 'UTC', bufferMin: 0 }, [
    { id: 'w', name: 'Night', type: 'maintenance', start: at(120), end: at(420) },
  ]);
  const jobs = [['5',240,270], ['302',300,390], ['0',150,180], ['23',180,270],
    ['61',300,390], ['4',180,270], ['651',120,150], ['5',180,270]];
  for (const [ids,a,b] of jobs) item([...ids].join(', '), at(a), b-a);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.after.collisions, 0);
  assert.ok(plan.moves.length > 0);
  const result = await svc.apply(context, plan.id);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.applied.map((m) => m.key), plan.moves.map((m) => m.key));
  assert.equal(result.after.collisions, 0);
  assert.equal((await svc.board()).totals.collisions, 0);
});

site('F2 Rovo requires explicit all and a prerequisite has its own true reason', async () => {
  const topology = shape('abc', [pool('ab'), pool('ac')]);
  await store.commitMap(topology, { tz: 'UTC', bufferMin: 0 }, [
    { id: 'w', name: 'Night', type: 'maintenance', start, end: start + 180 * minute },
  ]);
  const rows = ['a','b','c','b'].map((id, n) => item(id, start + [0,0,60,120][n] * minute));
  for (const n of [1,3]) rows[n].labels.push('last-path-pinned');
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].kind, 'free');
  assert.equal(plan.moves[0].reason, 'Frees the slot for OPS-1.');
  assert.equal(plan.moves[0].resolves, null);
  const prompt = await handlers.actProposeReslot({}, { principal: context });
  assert.match(prompt, /Makes room for another move.*Frees the slot for OPS-1/);
  const apply = (moveIds) => handlers.actApplyReslot({ planId: plan.id, moveIds, confirmedMoves: destinations(plan.moves) }, { principal: context });
  for (const selection of [[], '', ' ', undefined]) assert.match(await apply(selection), /Say which moves to apply, or all/);
  assert.equal(edits().length, 0);
  assert.match(await apply('all'), /Applied 2 moves/);
  assert.equal(edits().length, 2);
  assert.match(JSON.stringify(rows[2].comments), /Frees the slot for OPS-1/);
});

site('F26 a manual move rechecks a user label set during the app search and demo reads keep paused pins', async (t) => {
  const a = item();
  a.labels = [];
  await svc.saveChange(subject(a), payload);
  await enable({ ...config, pinJql: 'status = "Awaiting implementation"' });
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: (path, options) => {
    if (options.body?.includes('Awaiting implementation')) a.labels.push('last-path-pinned');
    return client.requestJira(path, options);
  } }));
  const before = stored(a).start;
  const result = await svc.saveChange(subject(a), { ...payload, time: '05:00' });
  assert.ok(a.labels.includes('last-path-pinned'));
  assert.equal(result.committed, false);
  assert.equal(stored(a).start, before);
  const row = { ...stored(a), pinned: true, searchPinned: true, labelPinned: false };
  const paused = { settings: { teamIds: [a.id], source: {} }, changes: [row] };
  const view = await svc.refreshPins(paused, { [a.id]: { labelsKnown: true, labels: [] } }, false);
  assert.deepEqual(view.changes[0], row);
});

site('F26 manual-only Apply uses the user label after the last app-side query', async (t) => {
  const a = item(), b = item('b');
  a.labels = [];
  b.labels = ['last-path-pinned'];
  await svc.saveChange(subject(a), { ...payload, cis: ['a'] });
  await svc.saveChange(subject(b), payload);
  await enable({ ...config, pinJql: 'status = "Awaiting implementation"' });
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].key, a.key);
  const before = stored(a).start;
  const client = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: (path, options) => {
    const q = options.body && JSON.parse(options.body).jql;
    if (q?.startsWith('id = ' + a.id + ' AND') && q.includes('Awaiting implementation')) a.labels.push('last-path-pinned');
    return client.requestJira(path, options);
  } }));
  await assert.rejects(svc.apply(context, plan.id), /pinned/i);
  assert.ok(a.labels.includes('last-path-pinned'));
  assert.equal(stored(a).start, before);
});

site('F35 pantallas-22 CAB alternatives conceal restricted members and qualify mixed last-path verdicts', async () => {
  await store.commitMap(shape('abcd', [{ all: [pool('ab'), pool('cd')] }]), { tz: 'UTC' });
  const [hidden] = [...'abcd'].map((id) => roll(id));
  hidden.security = true;
  hidden.securityUsers = ['admin'];
  hidden.summary = 'Private maintenance';
  item('a', start + 180 * minute);
  await enable();
  const pack = await document();
  assert.doesNotMatch(pack, /OPS-1\b|Private maintenance|These changes are safe as scheduled/);
  assert.match(pack, /a restricted change \+ OPS-2|OPS-2 \+ a restricted change/);
  assert.match(pack, /OPS-3 \+ OPS-4|OPS-4 \+ OPS-3/);
  assert.match(pack, /Only changes marked Safe are safe as scheduled/);
  assert.match(pack, /OPS-5[^"]* \(Safe\)/);
});
