import assert from 'node:assert/strict';
import { site, item, enable, svc, subject, handlers, stored, payload, store } from './site.mjs';

site('Jira label controls rolling even if the manual flag is forged', async () => {
  const a = item('a,b');
  a.labels.push('Last-Path-RoLLing');
  await enable();
  assert.equal(stored(a).rolling, true);
  const view = await svc.issueView(subject(a));
  assert.equal(view.rolling, true);
  assert.equal(view.status, 'green');
  assert.equal((await svc.board()).changes[0].rolling, true);
  assert.match(await handlers.actExplainChange({ issueKey: a.key }), /Rolling \(one item at a time\)/);
  const move = await handlers.actWhatIfMove({ issueKey: a.key, newStart: '2027-01-05 04:00' });
  assert.match(move, /On its own: safe/);
  await svc.saveChange(subject(a), { ...payload, rolling: false, cis: ['a', 'b'] });
  assert.equal(stored(a).rolling, true);
  a.labels.pop();
  assert.equal((await svc.issueView(subject(a))).status, 'planned');
});

site('rolling cuts for different services are explained separately and each diagram uses a feasible choice', async () => {
  const topology = { cis: [...'abcd'].map((id) => ({ id })), groups: [],
    services: ['ab', 'cd'].map((ids) => ({ id: ids, name: ids, structure: { k: 1, of: [...ids].map((ci) => 'ci:' + ci) } })) };
  await store.commitMap(topology, { tz: 'UTC' });
  const a = item('a,c');
  const b = item('b,d');
  for (const c of [a, b]) c.labels.push('last-path-rolling');
  await enable();
  const view = await svc.issueView(subject(a));
  const [card] = view.collisions;
  assert.deepEqual(card.lastPath, []);
  assert.match(card.rollingCuts, /Rolling work.*ab loses every working path when a and b are down at the same time\. cd loses every working path when c and d are down at the same time\.$/);
  assert.equal(card.diagrams.length, 2);
  assert.ok(card.diagrams.every((d) => d.elements[0].members.every((m) => m.state === 'down')));
  const facts = await handlers.actListCollisions({});
  assert.match(facts, /Rolling \(one item at a time\)/);
  assert.match(facts, /Rolling work, worst case by service/);
  assert.doesNotMatch(facts, /a and b and c and d down/);
});

site('manual rolling is persisted and changes the verdict independently of the Jira labels', async () => {
  const a = item();
  await store.setSettings({ ...(await store.getSettings()), source: { mode: 'manual' } });
  const save = (rolling) => svc.saveChange(subject(a), { ...payload, rolling, cis: ['a', 'b'] });
  assert.equal((await save(true)).status, 'green');
  assert.equal(stored(a).rolling, true);
  assert.equal((await save(false)).status, 'planned');
});
