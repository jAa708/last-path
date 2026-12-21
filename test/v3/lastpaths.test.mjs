import assert from 'node:assert/strict';
import { site, item, enable, svc, subject, handlers, features, jira, context } from './site.mjs';

site('one green change is omitted from board counts and explained in every read tool and the CAB', async () => {
  const a = item();
  await enable();
  const view = await svc.issueView(subject(a));
  assert.equal(view.status, 'green');
  assert.match(view.lastPaths[0].text, /On its last path: on its own.*03:30, rollback included.*Shop depends on b\. Its failure takes it down\./);
  const b = await svc.board();
  assert.ok(!('lastPathChanges' in b.totals));
  assert.ok(b.windows.every((w) => !('lastPathChanges' in w.totals)));
  assert.equal(b.totals.safe, 1);
  for (const text of [await handlers.actListCollisions({}), await handlers.actExplainChange({ issueKey: a.key }),
    await handlers.actCheckWindow({ configurationItems: 'a', start: '2027-01-05 04:00' }),
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: '2027-01-05 04:00' })]) {
    assert.match(text, /On its last path: on its own.*Shop depends on b/);
  }
  const cab = await features.cabPack(context);
  const doc = [...jira.issues.values()].find((i) => i.key === cab.key).description;
  assert.match(JSON.stringify(doc), /On its last path.*New single points of failure.*rollback included.*Shop.*safe as scheduled/);
});
