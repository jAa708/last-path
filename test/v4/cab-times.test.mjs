import assert from 'node:assert/strict';
import { context, enable, evaluationDemo, features, item, jira, map, minute, site, start, store, svc } from '../v3/site.mjs';

const text = (node) => node.text ?? (node.content || []).map(text).join('');
async function decisions() {
  const result = await features.cabPack(context);
  const doc = [...jira.issues.values()].find((issue) => issue.key === result.key).description;
  return doc.content.find(({ type }) => type === 'taskList').content.map(text);
}

site('CAB times · all three demo outages get their move sequence and keep the board service lists', async (_, advance) => {
  await evaluationDemo(advance);
  delete jira.createFields;
  const board = await svc.board();
  assert.deepEqual([board.totals.changes, board.totals.naive, board.totals.collisions], [25, 38, 3]);
  const rows = await decisions();
  const expected = [
    [/ITC-5 Kernel patch on web-1, ITC-6 Kernel patch on web-2, ITC-7 Deploy store release 8.4 to web-3/, /Last Path proposes: ITC-5 to Sat 02:30\./],
    [/ITC-3 .*ITC-4 /, /Last Path proposes: ITC-3 to Sat 00:00 and ITC-4 to Sat 01:10\./],
    [/ITC-1 .*ITC-2 /, /Last Path proposes: ITC-1 to Sat 03:00\./],
  ];
  const findings = board.windows.flatMap((window) => window.collisions);
  for (const [index, [keys, moves]] of expected.entries()) {
    assert.match(rows[index], keys);
    assert.match(rows[index], moves);
    for (const { name } of findings[index].services) assert.ok(rows[index].includes(name), rows[index]);
  }
  const [noSpare] = board.windows.flatMap((window) => window.exposures);
  assert.deepEqual(noSpare.services.map(({ name }) => name), ['Payroll', 'Email']);
  assert.match(rows[3], /Payroll and Email have no spare left.*Customer login \(SSO\).*once the outage is cleared/);
  assert.equal(await store.latestPlanId(context.accountId), undefined);
  const plan = await svc.propose(context);
  assert.deepEqual([plan.moves.length, plan.before.collisions, plan.after.collisions], [6, 3, 0]);
});

site('CAB times · a pack with a proposal still directs readers to Find safe times for a blocked outage', async () => {
  const topology = {
    cis: [...map.cis, { id: 'd', name: 'Other backup' }],
    groups: [...map.groups, { id: 'backup', name: 'Backup pair', k: 1, of: ['ci:c', 'ci:d'] }],
    services: [...map.services, { id: 'backup-shop', name: 'Backup shop', structure: 'grp:backup' }],
  };
  const windows = await store.getWindows();
  await store.commitMap(topology, { tz: 'UTC' }, windows);
  item('a');
  item('b');
  for (const ci of ['c', 'd']) item(ci, start + 100 * minute).labels.push('last-path-pinned');
  await enable();
  const rows = await decisions();
  assert.match(rows.find((row) => /Shop goes down/.test(row)), /Last Path proposes:/);
  const pinned = rows.find((row) => /Backup shop goes down/.test(row));
  assert.match(pinned, /“Find safe times” on the Last Path board/);
  assert.doesNotMatch(pinned, /Last Path proposes:/);
});
