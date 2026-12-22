import assert from 'node:assert/strict';
import { confirmGroup, context, enable, handlers, item, map, site, store, svc } from '../v3/site.mjs';

// The fake storage has to be in place before a module that reads it.
const { confirmedFacts } = await import('../../src/backend/confirmedFacts.js');

site('R03 · Confirmation rejects changed members and commits the minimum with the receipt', async () => {
  item('a');
  await enable();
  const confirmCard = ({ groupId, k, n, members }) => handlers.uiHandler.confirmFact({
    context, payload: { groupId, k, n, members, confirmed: true },
  });
  const card = async () => (await svc.board(context)).facts.find((fact) => fact.groupId === 'pair');
  const reviewed = await card();
  assert.ok(reviewed.members);
  const next = structuredClone(map);
  next.groups[0].of = ['ci:a', 'ci:c'];
  next.groups[0].kAssumed = true;
  const { settings } = await store.readState();
  await store.commitMap(next, { ...settings, mapSource: 'import', topologyVersion: 2 });
  const stale = await confirmCard(reviewed);
  assert.equal(stale.ok, false);
  assert.match(stale.error, /The service map changed/);
  assert.deepEqual(await store.getTopology(), next);
  assert.equal(await store.getConfirmedFacts(), undefined);

  const current = await card();
  assert.notEqual(current.members, reviewed.members);
  globalThis.__kvsTransactFails = true;
  try {
    assert.equal((await confirmCard(current)).ok, false);
  } finally {
    delete globalThis.__kvsTransactFails;
  }
  assert.deepEqual(await store.getTopology(), next);
  assert.equal(await store.getConfirmedFacts(), undefined);
  assert.equal((await store.getSettings()).topologyVersion, 2);
  const result = await confirmCard(current);
  assert.ok(result.ok, result.error);
  assert.equal((await store.getTopology()).groups[0].kAssumed, undefined);
  assert.equal((await store.getConfirmedFacts()).pair.members, current.members);
  assert.equal((await store.getSettings()).topologyVersion, 3);
});

site('R07 · Team confirmations survive demo reset and removal while demo confirmations clear', async () => {
  const records = async () => confirmedFacts(await store.getTopology(), Date.now());
  await confirmGroup('pair', 1, 2);
  const team = await records();
  assert.equal(team.length, 1);
  for (const reset of [true, false]) {
    await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
    assert.deepEqual(await records(), []);
    const demoGroup = (await store.getTopology()).groups[0];
    await confirmGroup(demoGroup.id, demoGroup.k, demoGroup.of.length);
    assert.deepEqual((await records()).map((fact) => fact.groupId), [demoGroup.id]);
    if (reset) {
      await svc.resetDemo();
      assert.deepEqual(await records(), []);
    }
    assert.equal((await svc.removeDemo({ deleteIssues: false })).done, true);
    assert.deepEqual(await store.getTopology(), map);
    assert.deepEqual(await records(), team);
  }
});
