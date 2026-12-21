import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, svc, store, stored, now, day, minute, context } = S;

site('F11: an unclosed change that ended 20 days ago is not deleted and re-added every hour', async (_, advance) => {
  const old = item('c', now - 20 * day);   // still "Implementing" in Jira, never closed
  item();
  item('b');
  await enable();
  assert.equal(stored(old), undefined);
  await svc.board({ persist: true });      // hourly housekeeping drops it
  const revBefore = await store.getRevision();
  const plan = await svc.propose(context); // someone plans a re-slot right now
  advance(3 * minute);
  const b = await svc.board({ persist: true }); // next board load: sync re-adds it
  const last = b.source.lastSync;
  assert.equal(last.added, 0, `the sync re-added ${last.added} old change(s); revision ${revBefore} -> ${await store.getRevision()}`);
  assert.equal(await store.getRevision(), revBefore);
  await assert.doesNotReject(svc.apply(context, plan.id), 'the open plan was killed by the churn');
});

site('F11b: the same churn invalidates a re-slot plan proposed before the next board load', async (_, advance) => {
  item('c', now - 20 * day);
  item();
  item('b');
  await enable();
  await svc.board({ persist: true });
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  advance(3 * minute);
  await svc.board({ persist: true });
  const r = await svc.apply(context, plan.id).then(() => 'applied', (e) => e.message);
  assert.equal(r, 'applied', `apply answers: "${r}"`);
});
