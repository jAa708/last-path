import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, from, to, ci, svc, subject, start, minute, time } = S;

site('F2: changing only the rollback time in the sidebar keeps the Planned start someone set in Jira', async () => {
  const i = item();
  await enable();
  const view = await svc.issueView(subject(i));
  const moved = start + 1440 * minute;
  i.fields[from] = time(moved);
  i.fields[to] = time(moved + 60 * minute);
  const r = await svc.saveChange(subject(i), { ...view.defaults, cis: view.change.cis, bufferMin: 60 });
  assert.equal(r.committed, false);
  assert.match(r.jiraError, /changed in Jira/);
  assert.equal(S.edits().length, 0);
  assert.equal(S.stored(i).start, moved);
  assert.equal(Date.parse(i.fields[from]), moved,
    `Jira Planned start was reverted from ${time(moved)} to ${i.fields[from]} by a rollback-time edit`);
});

site('F2b: the same save also rewrites the CI text with internal ids', async () => {
  const i = item('East server'); // what people typed in Affected hardware; the map id is "a"
  await enable();
  const view = await svc.issueView(subject(i));
  await svc.saveChange(subject(i), { ...view.defaults, cis: view.change.cis, bufferMin: 60 });
  assert.equal(i.fields[ci], 'East server', `Affected hardware now reads "${i.fields[ci]}"`);
});
