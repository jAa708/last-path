import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, site, svc, subject, payload, context } = S;

site('F4a: a manual sidebar save does not trigger the "Jira fields were not changed" notice', async () => {
  const i = item();
  const r = await svc.saveChange(subject(i), payload); // manual mode: nothing to write in Jira
  assert.equal(r.origin, 'manual');
  assert.notEqual(r.jiraUpdated, false, 'every manual save shows the Jira warning');
});

site('F4b: applying a manual re-slot does not tell the user to fix Jira by hand', async () => {
  for (const id of ['a', 'b']) await svc.saveChange(subject(item()), { ...payload, cis: [id] });
  const plan = await svc.propose(context);
  assert.equal(plan.writesJira, false);
  const r = await svc.apply(context, plan.id);
  assert.equal(r.jiraFailed, 0); // the server totals are right ...
  const jiraBad = r.applied.filter((a) => a.jiraUpdated === false);
  assert.equal(jiraBad.length, 0, `board says Jira's dates were not changed on ${jiraBad.map((a) => a.key).join(', ')}`);
});
