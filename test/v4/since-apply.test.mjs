import assert from 'node:assert/strict';
import { context, destinations, enable, evaluationDemo, from, handlers, item, jira, minute, payload, site, subject, svc } from '../v3/site.mjs';

const peer = { accountId: 'peer' };
async function signedIn(actor, run) {
  // The offline Jira client and Forge resolver must have the same signed-in user.
  const previous = jira.user;
  jira.user = actor.accountId;
  try { return await run(); } finally { jira.user = previous; }
}
async function ui(name, input, actor = context) {
  const result = await signedIn(actor, () => handlers.uiHandler[name]({ context: actor, payload: input }));
  assert.ok(result.ok, result.error);
  return result.data;
}
const news = async (actor) => (await ui('board', {}, actor)).since;
const keys = (since, type) => since.items.filter((i) => i.type === type).flatMap((i) => i.keys).sort();
async function firstVisits() {
  jira.users.peer = { perms: { OPS: ['BROWSE_PROJECTS'], ITC: ['BROWSE_PROJECTS'] } };
  assert.equal(await news(context), null);
  assert.equal(await news(peer), null);
}

site('Board Apply keeps another pending outage and its time change in the news', async (_, advance) => {
  // Two distinct pairs on the same service. Only the first pair collides at the first visit.
  const [a, b, c, d] = [item(), item(), item(), item()];
  for (const [job, ci, time] of [[a, 'a', '04:00'], [b, 'b', '04:00'], [c, 'a', '01:30'], [d, 'b', '06:00']]) {
    await svc.saveChange(subject(job), { ...payload, time, cis: [ci] });
  }
  await firstVisits();
  advance(minute);
  jira.users.peer.perms.OPS.push('EDIT_ISSUES');
  await signedIn(peer, () => svc.saveChange({ ...subject(d), ...peer }, { ...payload, time: '01:30' }));
  const pending = await news(context);
  assert.deepEqual(keys(pending, 'new-outage'), [c.key, d.key]);
  assert.deepEqual(keys(pending, 'moved'), [d.key]);
  const plan = await ui('propose');
  const selected = plan.moves.find((move) => [a.key, b.key].includes(move.key));
  const result = await ui('apply', { planId: plan.id, moveIds: [selected.id], accountId: peer.accountId });
  assert.deepEqual(result.applied.map((move) => move.key), [selected.key]);
  assert.equal(result.after.collisions, 1);
  assert.deepEqual((await news(context)).items, pending.items);
  const other = await news(peer);
  assert.deepEqual(keys(other, 'cleared-outage'), [a.key, b.key]);
  assert.doesNotMatch(other.items.find((i) => i.type === 'cleared-outage').text, /Shop no longer goes down/);
  assert.deepEqual(keys(other, 'moved'), [selected.key, d.key].sort());
});

site('Rovo Apply is quiet for the actor and the other reader loses a newly restricted key', async () => {
  const pair = [item('a'), item('b')];
  await enable();
  await firstVisits();
  const plan = await svc.propose(context);
  const [move] = plan.moves;
  const reply = await handlers.actApplyReslot({
    planId: plan.id, moveIds: move.key, confirmedMoves: destinations([move]), accountId: peer.accountId,
  }, { principal: context });
  assert.match(reply, /Applied 1 move/);
  assert.equal(await news(context), null);
  const other = await news(peer);
  assert.deepEqual(keys(other, 'moved'), [move.key]);
  assert.deepEqual(keys(other, 'cleared-outage'), pair.map((job) => job.key));
  const moved = pair.find((job) => job.key === move.key);
  moved.security = true;
  moved.securityUsers = [context.accountId];
  const limited = JSON.stringify(await news(peer));
  assert.ok(!limited.includes(moved.key) && !limited.includes(moved.summary), limited);
});

site('Setting a Rovo window also silences its resulting no-spare finding for the actor', async (_, advance) => {
  const job = await evaluationDemo(advance);
  await firstVisits();
  const reply = await handlers.actSetChangeWindow({ key: job.key, start: '2026-12-27 02:00' }, { principal: context });
  assert.match(reply, /3 outages → 2/);
  assert.equal(await news(context), null);
  const other = await news(peer);
  assert.deepEqual(keys(other, 'moved'), [job.key]);
  assert.deepEqual(keys(other, 'cleared-outage'), [job.key, 'ITC-6', 'ITC-7']);
  // The newly exposed pair does not contain the moved job.
  assert.deepEqual(keys(other, 'new-no-spare'), ['ITC-6', 'ITC-7']);
});

site('Partial Jira Apply reports the changed end time but never the refused second move', async (_, advance) => {
  await evaluationDemo(advance);
  await firstVisits();
  const plan = await ui('propose');
  const [first, second] = plan.moves.filter((m) => m.kind === 'exact');
  assert.equal(first.from.start, first.to.start);
  assert.notEqual(first.from.end, first.to.end);
  [...jira.issues.values()].find((job) => job.key === second.key).blocked = [from];
  const result = await ui('apply', { planId: plan.id, moveIds: [first.id, second.id] });
  assert.deepEqual(result.applied.map((m) => m.key), [first.key]);
  assert.deepEqual(result.failed.map((m) => m.key), [second.key]);
  assert.equal(await news(context), null);
  const other = await news(peer);
  assert.deepEqual(keys(other, 'moved'), [first.key]);
  assert.deepEqual(keys(other, 'cleared-outage'), []);
});

site('A refused Jira Apply cannot acknowledge a new outage or its added change', async (_, advance) => {
  const a = item('a');
  await enable();
  assert.equal(await news(context), null);
  const b = item('b');
  await svc.syncNow();
  const pending = await news(context);
  assert.deepEqual(keys(pending, 'new-outage'), [a.key, b.key]);
  assert.deepEqual(keys(pending, 'added'), [b.key]);
  advance(minute);
  const plan = await ui('propose');
  const [move] = plan.moves;
  [a, b].find((job) => job.key === move.key).blocked = [from];
  const result = await ui('apply', { planId: plan.id, moveIds: [move.id] });
  assert.deepEqual(result.applied, []);
  assert.equal(result.jiraFailed, 1);
  assert.deepEqual(await news(context), pending);
});
