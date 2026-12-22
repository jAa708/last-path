import assert from 'node:assert/strict';
import { context, edits, enable, evaluationDemo, from, handlers, item, jira, memory, site, store, svc, to } from '../v3/site.mjs';
const { kvs } = await import('@forge/kvs');

const principal = { principal: context };
const apply = (planId, moveIds, confirmedMoves) => handlers.actApplyReslot({ planId, moveIds, confirmedMoves }, principal);

// Build the card from the prose the user actually sees, independently of
// the storage format, the engine and the code that matches a confirmation.
async function offer(advance) {
  const issue = await evaluationDemo(advance);
  const text = await handlers.actProposeReslot({}, principal);
  const [prose, json] = text.split('```json\n');
  const report = JSON.parse(json.split('```')[0]);
  const lines = [...prose.matchAll(/^- .*? (ITC-\d+) ".*?" from (.+?) to (.+?) \(/gm)];
  assert.equal(lines.length, 6);
  assert.equal(report.truncated, false);
  const card = lines.map(([, key, , target]) => `${key} → ${target}`);
  assert.ok(card.includes('ITC-5 → Sat, Dec 26, 02:30 – 03:30 UTC-05:00'));
  return { issue, card, report, planId: await store.latestPlanId(context.accountId) };
}

site('P9 · a Sunday confirmation cannot apply Saturday, consume the plan, or change Jira or KVS', async (t, advance) => {
  const { card, planId } = await offer(advance);
  const before = structuredClone([jira.issues, memory]);
  jira.log.length = 0;
  const writes = ['set', 'delete', 'batchSet', 'batchDelete', 'transact'].map((name) => t.mock.method(kvs, name));
  for (const [selection, input] of [
    ['ITC-5', 'ITC-5 → Sun, Dec 27, 02:00 – 03:00'],
    ['ITC-5', undefined], ['ITC-5', 'ITC-5 → Sat Dec 26 02:00'], ['ITC-5', 'ITC-5 → Sun Dec 27 02:30'],
    ['all', 'all'], ['ALL', card.slice(0, -1).join('; ')], ['all', card.join('; ').replace('02:30 – 03:30', '02:31 – 03:31')],
  ]) {
    const refusal = await apply(planId, selection, input);
    assert.match(refusal, /Nothing was applied.*[Ss]how.*confirm again/);
    assert.match(refusal, /ITC-5 → Sat, Dec 26, 02:30 – 03:30 UTC-05:00/);
    assert.doesNotMatch(refusal, /Sun, Dec 27, 02:00/);
    if (selection === 'ITC-5') assert.doesNotMatch(refusal, /ITC-3/);
    else for (const line of card) assert.ok(refusal.includes(line));
    assert.deepEqual([jira.issues, memory], before);
  }
  assert.ok(writes.every((fn) => fn.mock.callCount() === 0));
  assert.ok(jira.log.every((r) => r.who === 'admin' && r.path.endsWith('/issue/bulkfetch')));
  assert.ok(await store.getPlan(planId));
});

site('Rovo · after a mismatch the same owner can confirm just the actual destination', async () => {
  item('a');
  item('b');
  await enable();
  const plan = await svc.propose(context);
  const [move] = plan.moves;
  const reply = await apply(plan.id, move.key, 'all');
  assert.equal(edits().length, 0);
  const target = reply.split('\n').at(-1);
  assert.equal(target, `${move.key} → ${move.toLabel}`);
  assert.match(await apply(plan.id, move.key, target), /Applied 1 move/);
  assert.equal(edits().length, 1);
});

site('P6–P7 · confirming the six printed destinations applies the demo plan once, 3 outages → 0', async (_, advance) => {
  const { issue, card, report, planId } = await offer(advance);
  assert.equal((await svc.board()).totals.collisions, 3);
  jira.log.length = 0;
  const confirmed = card.join('; ');
  const answer = await apply(planId, 'all', confirmed);
  assert.match(answer, /Applied 6 moves.*3 outages → 0/);
  assert.equal(edits().length, 6);
  assert.equal(Date.parse(issue.fields[from]), Date.UTC(2026, 11, 26, 7, 30));
  for (const m of report.moves) {
    const actual = [...jira.issues.values()].find((row) => row.key === m.key);
    assert.equal(Date.parse(actual.fields[from]), Date.parse(m.to.start));
    assert.equal(Date.parse(actual.fields[to]), Date.parse(m.to.end));
  }
  assert.equal((await svc.board()).totals.collisions, 0);
  assert.match(await apply(planId, 'all', confirmed), /expired/);
  assert.equal(edits().length, 6);
});

site('Rovo · a mismatch cannot reveal a now hidden work item or its slot', async () => {
  const pair = [item('a'), item('b')];
  await enable();
  const plan = await svc.propose(context);
  const [move] = plan.moves;
  pair.find((row) => row.key === move.key).security = true;
  const reply = await apply(plan.id, 'all', '');
  assert.match(reply, /Nothing was applied/);
  assert.ok(!reply.includes(move.key) && !reply.includes(move.toLabel));
  assert.equal(edits().length, 0);
  assert.ok(await store.getPlan(plan.id));
});
