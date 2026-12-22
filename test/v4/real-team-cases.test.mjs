// Two moments from GitLab's public change record, asked to Last Path as the team would have asked. The machines, the
// hours and the lengths are theirs. How many must stay up is not in the record, so each number is tried.
import assert from 'node:assert/strict';
import { ci, enable, handlers, minute, site, start, store, svc, item, time, confirmGroup } from '../v3/site.mjs';

const { confirmedFacts, numbersToConfirm } = await import('../../src/backend/confirmedFacts.js');
const nodes = ['101', '102', '103', '104'].map((n) => `patroni-registry-v18-${n}`);
const topology = (k, members = nodes) => ({
  cis: members.map((id) => ({ id, name: id })),
  groups: [{ id: 'cluster', name: 'Registry database cluster', k, of: members.map((id) => `ci:${id}`) }],
  services: [{ id: 'registry', name: 'Container registry', structure: { all: ['grp:cluster'] } }],
});
const night = [{ id: 'w', name: 'Maintenance', start, end: start + 600 * minute }];
const read = (reply) => { const [prose, body] = reply.split('\n\n```json\n'); return { prose, data: JSON.parse(body.slice(0, -4)) }; };
// One member at a time, three members, 60 minutes, at the hour the other change already had.
const request = { configurationItems: [nodes[0], nodes[2], nodes[3]].join(','), start: time(start), durationMinutes: 60, batchSize: '1' };

site('The second change on the same four machines is stopped when it is requested, not when somebody notices', async () => {
  await store.commitMap(topology(1), { tz: 'UTC' }, night);
  const booked = item(nodes.join(','), start, 120);
  booked.fields.labels = ['last-path', 'last-path-rolling'];
  await enable();
  const { data, prose } = read(await handlers.actDeploymentGate(request));
  assert.notEqual(data.gate, 'pass');
  assert.ok(data.reasons.some((r) => r.code === 'same-item' && r.detail.includes(booked.key)));
  assert.ok(prose.includes(`${booked.key} already works on ${nodes[0]}, ${nodes[2]} and ${nodes[3]} at that time.`));
  // The team moved it to one hour after the first change ended. Last Path leaves the rollback time, 30 minutes.
  assert.equal(data.nextStart.start, time(start + 150 * minute));
});

site('A group left at its minimum says that nobody confirmed the number, until somebody does', async () => {
  const pair = ['patroni-sec-v18-103', 'patroni-sec-v18-104'];
  await store.commitMap(topology(1, pair), { tz: 'UTC' }, night);
  item(pair[1], start + 240 * minute);
  await enable();
  const ask = { configurationItems: pair[0], start: time(start), durationMinutes: 60 };
  const line = 'Registry database cluster would be left with 1 of 2, which the map says is enough. Nobody has confirmed that number with its owner.';
  const first = read(await handlers.actDeploymentGate(ask));
  assert.deepEqual([first.data.gate, first.data.toConfirm], ['review', [line]]);
  assert.ok(first.prose.includes(line));
  assert.ok(read(await handlers.actCheckWindow(ask)).prose.includes(line));
  const job = item(pair[0]);
  await svc.syncNow();
  assert.ok(read(await handlers.actExplainChange({ issueKey: job.key })).prose.includes(line));
  await confirmGroup('cluster', 1, 2);
  assert.deepEqual(read(await handlers.actExplainChange({ issueKey: job.key })).data.toConfirm ?? [], []);
  assert.equal((await confirmedFacts((await store.readState()).topology, Date.now())).length, 1);
});

site('A number the map never stated asks for a person, as it should have before the restart', async () => {
  const pair = ['patroni-sec-v18-103', 'patroni-sec-v18-104'];
  const unstated = topology(1, pair);
  unstated.groups[0].kAssumed = true; // What the importer writes when a group has no k.
  await store.commitMap(unstated, { tz: 'UTC' }, night);
  item(pair[1], start + 240 * minute);
  await enable();
  const { data, prose } = read(await handlers.actDeploymentGate({ configurationItems: pair[0], start: time(start), durationMinutes: 60 }));
  const line = 'Registry database cluster would be left with 1 of 2. The map does not say how many must stay up. Ask its owner if 1 can carry the load.';
  assert.deepEqual([data.gate, data.reasons], ['review', [{ code: 'minimum-not-stated', detail: line }]]);
  assert.equal(prose.split(line).length - 1, 1);
  // The owner answers once, on the board. The map then states the number and the same request passes.
  await confirmGroup('cluster', 1, 2);
  assert.equal((await store.readState()).topology.groups[0].kAssumed, undefined);
  assert.equal(read(await handlers.actDeploymentGate({ configurationItems: pair[0], start: time(start), durationMinutes: 60 })).data.gate, 'pass');
});

site('If both replicas are needed, each restart is downtime to approve', async () => {
  const pair = ['patroni-sec-v18-103', 'patroni-sec-v18-104'];
  await store.commitMap(topology(2, pair), { tz: 'UTC' }, night);
  await enable();
  const { data } = read(await handlers.actDeploymentGate({ configurationItems: pair.join(','), start: time(start), durationMinutes: 60, batchSize: '1' }));
  assert.equal(data.gate, 'fail');
  assert.ok(data.reasons.some((r) => r.code === 'planned-outage'));
});

site('The question follows the batch size and stays quiet when there is room to spare', async () => {
  const ask = (k, work) => numbersToConfirm(topology(k), work, []).length;
  assert.equal(ask(3, { cis: nodes, rolling: true }), 1);
  assert.equal(ask(2, { cis: nodes, rolling: true }), 0);
  assert.equal(ask(2, { cis: nodes, batchSize: 2 }), 1);
  assert.equal(ask(1, { cis: nodes.slice(0, 3) }), 1);
  assert.equal(ask(1, { cis: ['other'] }), 0);
  assert.equal(numbersToConfirm(topology(3), { cis: nodes, rolling: true }, [{ groupId: 'cluster' }]).length, 0);
  assert.ok(ci);
});
