import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { site, svc, store, jira, fields, ci, from, day } = S;
const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const screen = (list) => { jira.createFields = list.map((f) => ({ ...f, fieldId: f.id })); };
const blockAll = (ids) => { for (const i of jira.issues.values()) i.blocked = ids; };

site('F7a: a demo reset refused by the edit screen leaves a way out (board or Remove demo still work)', async () => {
  screen(fields);           // Planned start/end and Affected hardware are on the CREATE screen
  await seed();
  assert.equal((await store.getSettings()).demoSource, true);
  blockAll([ci]);           // ... but Affected hardware is not on the EDIT screen
  for (let n = 0; n < 2; n++) {
    const result = await svc.resetDemo();
    assert.equal(result.settings.resetting, false);
    assert.match(result.settings.demoWarning, /Last Path times/);
  }
  const board = await svc.board({ persist: false }).then(() => 'ok', (e) => e.message);
  const remove = await svc.removeDemo({ deleteIssues: false }).then(() => 'ok', (e) => e.message);
  assert.ok(board === 'ok' && remove === 'ok', `board: "${board}" · remove demo: "${remove}"`);
});

site('F7b: after the demo week ends, an admin who cannot edit the demo items can still open the board', async (_, advance) => {
  screen(fields);
  await seed();
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'ADD_COMMENTS']; // Jira admin, no edit (no agent seat)
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  const r = await svc.board({ persist: true }).then(() => 'ok', (e) => e.message);
  assert.equal(r, 'ok', `board fails for this admin on every load: "${r}"`);
});

site('F7c: after the demo week ends, Planned start missing from the edit screen does not break the board', async (_, advance) => {
  screen(fields);
  await seed();
  blockAll([from]);
  advance(5 * day);
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  const r = await svc.board({ persist: true }).then(() => 'ok', (e) => e.message);
  assert.equal(r, 'ok', `board fails for every administrator: "${r}"`);
});
