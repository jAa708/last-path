import assert from 'node:assert/strict';
import { context, enable, features, handlers, item, jira, map, minute, site, start, store, subject, svc, time, confirmGroup } from '../v3/site.mjs';

const output = (reply) => JSON.parse(reply.split('\n\n```json\n')[1].slice(0, -4));
const ask = (items = 'a') => ({ configurationItems: items, start: time(start), durationMinutes: 60 });
const text = (node) => node.text ?? (node.content || []).map(text).join('\n');
async function cabText() {
  const result = await features.cabPack(context);
  return text([...jira.issues.values()].find((issue) => issue.key === result.key).description);
}

for (const value of ['', 'unmapped']) {
  site(`Missing neighbour items (${value || 'blank'}) are unchecked on all surfaces`, async () => {
    const a = item();
    const b = item(value, start - 65 * minute);
    await enable();
    const line = `${b.key} runs at the same time and does not say what it takes down. Add its items to finish this check.`;
    const gate = output(await handlers.actDeploymentGate(ask()));
    const v = await svc.issueView(subject(a));
    const board = await svc.board();
    const explain = output(await handlers.actExplainChange({ issueKey: a.key }));
    const lozenge = await features.issueStatus(a.id);
    await svc.syncVerdicts();
    const prop = await store.getVerdict(a.id);
    const cab = await cabText();
    assert.deepEqual([gate.gate, v.status, board.changes.find((c) => c.id === a.id).status, explain.verdict,
      lozenge.status.value.label, prop.verdict], ['review', 'unchecked', 'unchecked', 'unchecked', 'Not checked', 'unchecked']);
    assert.ok(gate.reasons.some((r) => r.detail === line));
    for (const value of [v.warning, JSON.stringify(explain.warnings), cab]) assert.ok(value.includes(line), value);
  });
}

site('Restricted neighbours are counted and finished or disjoint neighbours do not block a booking', async (_, advance) => {
  const a = item();
  const b = item('');
  const c = item('');
  await enable();
  b.security = c.security = { id: 'secret' };
  jira.users.reader = { perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'reader';
  const reply = await handlers.actExplainChange({ issueKey: a.key });
  assert.equal(output(reply).verdict, 'unchecked');
  assert.match(reply, /2 changes you cannot see/);
  for (const row of [b, c]) assert.ok(!reply.includes(row.key) && !reply.includes(row.summary));
  jira.user = 'admin';
  // A neighbour's rollback ends exactly at this booking's start.
  const early = item('', start - 90 * minute);
  b.fields.status = c.fields.status = { name: 'Completed', statusCategory: { key: 'done' } };
  await svc.syncNow();
  assert.ok(early);
  advance(1);
  assert.equal((await svc.issueView(subject(a))).status, 'green');
});

site('Assumed minimum is unchecked on all surfaces and CAB labels the assumption', async () => {
  const topology = structuredClone(map);
  topology.groups[0].kAssumed = true;
  await store.commitMap(topology, { tz: 'UTC' }, await store.getWindows());
  const row = item();
  await enable();
  const gate = output(await handlers.actDeploymentGate(ask()));
  const reason = gate.reasons.find((r) => r.code === 'minimum-not-stated');
  assert.ok(reason);
  const view = await svc.issueView(subject(row));
  const board = await svc.board();
  const explain = output(await handlers.actExplainChange({ issueKey: row.key }));
  await svc.syncVerdicts();
  const cab = await cabText();
  assert.deepEqual([view.status, board.changes[0].status, explain.verdict, (await store.getVerdict(row.id)).verdict],
    ['unchecked', 'unchecked', 'unchecked', 'unchecked']);
  for (const value of [view.warning, JSON.stringify(explain.warnings), cab]) assert.ok(value.includes(reason.detail), value);
  assert.match(cab, /map assumes 1 of 2/);
  assert.doesNotMatch(cab, /safe as scheduled|recorded 1 of 2/i);
});

site('A recorded minimum needs confirmation for the gate only, with an expiry', async (_, advance) => {
  const a = item();
  await enable();
  const input = { issueKey: a.key };
  const gate = async () => output(await handlers.actDeploymentGate(input));
  const first = await gate();
  assert.ok(first.reasons.some((r) => r.code === 'minimum-not-confirmed'));
  assert.equal(first.gate, 'review');
  assert.equal((await svc.issueView(subject(a))).status, 'green');
  const board = await svc.board();
  assert.equal(board.changes[0].status, 'green');
  assert.ok(board.facts.some((f) => f.groupId === 'pair'));
  await confirmGroup('pair', 1, 2);
  assert.equal((await gate()).gate, 'pass');
  advance(90 * 1440 * minute);
  const { confirmedFacts } = await import('../../src/backend/confirmedFacts.js');
  assert.deepEqual(await confirmedFacts(map, Date.now()), []);
});

site('Facts includes a scheduled group even when varying it does not change the outage count', async () => {
  const topology = structuredClone(map);
  topology.services[0].structure = { k: 1, of: ['grp:pair', 'ci:c'] };
  await store.commitMap(topology, { tz: 'UTC' }, await store.getWindows());
  const row = item('a');
  await enable();
  const gate = output(await handlers.actDeploymentGate({ issueKey: row.key }));
  assert.ok(gate.reasons.some((reason) => reason.code === 'minimum-not-confirmed'));
  const board = await svc.board();
  assert.ok(board.facts.some((fact) => fact.groupId === 'pair'));
  assert.ok(board.facts.length <= 8);
});

site('The gate groups two hidden members of a proven outage and keeps their items private', async () => {
  const topology = structuredClone(map);
  topology.cis.push({ id: 'hidden-east' }, { id: 'hidden-west' });
  topology.groups[0].of = ['ci:a', 'ci:hidden-east', 'ci:hidden-west'];
  await store.commitMap(topology, { tz: 'UTC' }, await store.getWindows());
  const east = item('hidden-east');
  const west = item('hidden-west');
  east.security = west.security = true;
  await enable();
  const reply = await handlers.actDeploymentGate(ask());
  assert.equal(output(reply).gate, 'fail');
  assert.match(reply, /this work \+ 2 changes you cannot see/i);
  for (const hidden of [east, west]) {
    assert.ok(!reply.includes(hidden.key));
    assert.ok(!reply.includes(hidden.summary));
  }
  assert.doesNotMatch(reply, /hidden-east|hidden-west/);
});

site('CAB names a search that stops early without presenting its fallback as a complete search', async (t) => {
  item('a');
  item('b');
  await enable();
  const clock = performance.now.bind(performance);
  let tick = 0;
  t.mock.method(performance, 'now', () => new Error().stack.includes('proposeReslot') ? (tick += 30_000) : clock());
  const pack = await cabText();
  assert.match(pack, /The search for proposed times stopped early\./);
  assert.doesNotMatch(pack, /It leaves the changes that must stay in place\./);
});
