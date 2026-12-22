import assert from 'node:assert/strict';
import test from 'node:test';
import { mount } from '../review-ui.cjs';
import { context, day, evaluationDemo, features, jira, site, store, svc } from '../v3/site.mjs';
const { confirmedFacts, saveConfirmation } = await import('../../src/backend/confirmedFacts.js');

const facts = async () => {
  await svc.boardMaintenance();
  return svc.board({ accountId: context.accountId, persist: true });
};
const mark = (f, confirmed = true) => svc.confirmFact({ groupId: f.groupId, k: f.k, n: f.n, members: f.members, confirmed });

site('A confirmed number leaves the list and the CAB pack, and nothing else moves', async (t, advance) => {
  await evaluationDemo(advance, false);
  const before = await facts();
  const [first] = before.facts;
  assert.ok(first.k && first.n);
  await mark(first);
  const after = await facts();
  assert.equal(after.facts.filter((f) => f.groupId === first.groupId).length, 0);
  assert.deepEqual(after.confirmedFacts.map(({ groupId, k, n }) => [groupId, k, n]), [[first.groupId, first.k, first.n]]);
  assert.match(after.confirmedFacts[0].on, /^\d{1,2} \w{3,4} 20\d\d$/);
  assert.deepEqual(after.totals, before.totals);
  const pack = await features.cabPack(context);
  const written = JSON.stringify([...jira.issues.values()].find((i) => i.key === pack.key).description);
  assert.ok(!written.includes(first.groupName));
  // Only the group, its numbers, a fingerprint and the date are kept.
  assert.deepEqual(Object.keys((await store.getConfirmedFacts())[first.groupId]).sort(), ['at', 'k', 'members', 'n']);
  await mark(first, false);
  assert.equal(await store.getConfirmedFacts(), undefined);
  assert.deepEqual((await facts()).facts, before.facts);
});

site('It is asked again after 90 days, when the group changes, and after a demo reset', async (t, advance) => {
  await evaluationDemo(advance);
  const [first] = (await facts()).facts;
  await mark(first);
  const { topology } = await store.readState();
  const now = Date.now();
  assert.equal((await confirmedFacts(topology, now + 89 * day)).length, 1);
  assert.equal((await confirmedFacts(topology, now + 91 * day)).length, 0);
  const change = (edit) => ({ ...topology, groups: topology.groups.map((g) => (g.id === first.groupId ? { ...g, ...edit(g) } : g)) });
  assert.equal((await confirmedFacts(change((g) => ({ k: g.k + 1 })), now)).length, 0);
  assert.equal((await confirmedFacts(change((g) => ({ of: [...g.of.slice(1), 'ci:replacement'] })), now)).length, 0);
  assert.equal((await confirmedFacts(change((g) => ({ of: [...g.of].reverse(), name: 'Renamed' })), now)).length, 1);
  await svc.resetDemo();
  assert.equal(await store.getConfirmedFacts(), undefined);
});

site('Only an administrator can mark it, and only the number on the map now', async (t, advance) => {
  await evaluationDemo(advance);
  const [first] = (await facts()).facts;
  await assert.rejects(saveConfirmation({ groupId: first.groupId, k: first.k + 1, n: first.n, members: first.members, confirmed: true }), /The service map changed/);
  await assert.rejects(saveConfirmation({ groupId: 'constructor', k: 1, n: 2, confirmed: true }), /The service map changed/);
  jira.users.admin.admin = false;
  await assert.rejects(mark(first), /Only Jira administrators/);
  assert.equal(await store.getConfirmedFacts(), undefined);
});

test('The list offers the button to administrators only and names what was confirmed', async () => {
  const fact = { groupId: 'g', groupName: 'Payroll databases', k: 1, n: 2, members: 'reviewed-members', variantK: 2, effect: { extraOutages: 1, services: ['Payroll'] } };
  const calls = [];
  const props = { facts: [fact], confirmed: [], truncated: false, pending: false, failed: false, onRetry() {}, onChanged: async () => calls.push('load') };
  const admin = await mount('board', 'Facts', { ...props, canConfirm: true }, async (name, payload) => { calls.push([name, payload]); return {}; });
  const table = admin().child('DynamicTable');
  assert.equal(table.head.cells.at(-1).content, 'Owner confirmed?');
  await table.rows[0].cells.at(-1).content.props.onClick();
  assert.deepEqual(calls, [['confirmFact', { groupId: 'g', k: 1, n: 2, members: 'reviewed-members', confirmed: true }], 'load']);
  const reader = await mount('board', 'Facts', { ...props, facts: [], confirmed: [{ groupId: 'g', groupName: 'Payroll databases', k: 1, n: 2, on: '22 Dec 2026' }] }, async () => ({}));
  assert.match(reader().text, /Payroll databases: 1 of 2 is enough\. Marked on 22 Dec 2026\./);
  assert.match(reader().text, /No other redundancy number changes a verdict/);
  assert.doesNotMatch(reader().text, /Ask again|mark it here/);
});
