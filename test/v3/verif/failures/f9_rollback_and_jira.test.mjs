import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, svc, subject, payload, stored, context, to, start, minute, jira } = S;

site('F9: a 120-minute rollback time survives the change leaving and re-entering the JQL', async (_, advance) => {
  const i = item();
  await enable();
  const v = await svc.issueView(subject(i));
  await svc.saveChange(subject(i), { ...v.defaults, cis: v.change.cis, bufferMin: 120 });
  assert.equal(stored(i).bufferMin, 120);
  i.labels = [];                 // e.g. someone removes the label by mistake, or the JQL status filter excludes it
  advance(3 * minute);
  await svc.syncNow();
  i.labels = ['last-path'];      // put back
  advance(3 * minute);
  await svc.syncNow();
  assert.ok(stored(i), 'tracked again');
  assert.equal(stored(i).bufferMin, 120, `rollback time is now ${stored(i).bufferMin ?? 'the site default'}`);
});

site('F10: after apply reports a failed Jira write, the move is not silently undone two minutes later', async (_, advance) => {
  const pair = [item(), item('b')];
  await enable();
  const plan = await svc.propose(context);
  const i = pair.find((x) => x.key === plan.moves[0].key);
  i.blocked = [to];                                   // Planned end not on the edit screen
  const r = await svc.apply(context, plan.id);
  assert.equal(r.jiraFailed, 1);
  assert.deepEqual(r.applied, []);
  assert.match(r.failed[0].reason, /Planned end/);
  assert.equal(stored(i).start, start);
  assert.equal(i.comments.length, 0);
  advance(3 * minute);
  await svc.board({ persist: true });
  assert.equal(stored(i).start, start);
  assert.ok(start && jira);
});
