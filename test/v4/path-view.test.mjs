import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { context, evaluationDemo, jira, site, svc } from '../v3/site.mjs';

const { pathView } = await import('../../src/backend/pathView.js');

const at = (iso) => Date.parse(iso);
const kinds = (view, id, scenario = 'now') => view.scenarios[scenario].findings.filter((f) => f.service === id)
  .map((f) => [f.kind, new Date(f.start).toISOString().slice(11, 16), new Date(f.end).toISOString().slice(11, 16), f.changes]);

site('path view draws the demo with the engine findings of the board', async (_, advance) => {
  await evaluationDemo(advance);
  const board = await svc.board();
  const view = await pathView(context);
  assert.deepEqual([view.scenarios.now.totals.outages, view.scenarios.now.totals.noSpare], [board.totals.collisions, board.totals.exposures]);
  assert.deepEqual([view.zone, view.windows.length, view.windows[0].name, view.services.length], ['America/Bogota', 4, 'Saturday window', 8]);

  const store = view.services.find((s) => s.name === 'Online store');
  assert.deepEqual(store.gates.map((g) => [g.k, g.lanes.length]), [[1, 2], [1, 2], [1, 2], [1, 2], [1, 2], [2, 4], [1, 2], [1, 2]]);
  assert.deepEqual(store.gates[7].lanes[0], { name: 'store-db-1 + san-a', node: { all: ['store-db-1', 'san-a'] } });
  const reporting = view.services.find((s) => s.name === 'Reporting');
  assert.deepEqual(reporting.gates.filter((g) => g.single).map((g) => g.lanes[0].node), ['dwh-1', 'san-b']);

  // UTC. Bogota is five hours behind.
  assert.deepEqual(kinds(view, 'store'), [['down', '09:10', '10:30', [['ITC-5', 'ITC-6', 'ITC-7']]], ['spare', '09:00', '09:10', [['ITC-5', 'ITC-6']]]]);
  assert.deepEqual(kinds(view, 'login'), [['maybe', '05:00', '11:00', [['ITC-3', 'ITC-4']]]]);
  assert.deepEqual(kinds(view, 'reporting').map((f) => f[0]), ['planned']);
  // Services with an outage lead, the untouched order of the map breaks ties.
  assert.deepEqual(view.services.slice(0, 2).map((s) => s.id), ['payroll', 'store']);

  const reboot = view.scenarios.now.changes.find((c) => c.key === 'ITC-3');
  assert.deepEqual([reboot.soft, reboot.minutes, reboot.items], ['unfixed', 40, ['sso-1']]);
  const patch = view.scenarios.now.changes.find((c) => c.key === 'ITC-5');
  assert.deepEqual([patch.end, patch.until], [at('2026-12-26T10:00:00Z'), at('2026-12-26T10:30:00Z')]);
  if (process.env.PATH_VIEW_OUT) writeFileSync(process.env.PATH_VIEW_OUT, JSON.stringify(view));
});

site('path view draws only the plan of the person who asked for it', async (_, advance) => {
  await evaluationDemo(advance);
  const plan = await svc.propose(context);
  const view = await pathView(context, { planId: plan.id });
  assert.equal(view.scenarios.plan.totals.outages, 0);
  assert.deepEqual(view.scenarios.plan.findings.map((f) => f.kind), ['planned']);
  assert.deepEqual(view.scenarios.plan.changes.filter((c) => c.moved).map((c) => c.key).sort(), plan.moves.map((m) => m.key).sort());
  assert.equal(view.scenarios.plan.changes.find((c) => c.key === 'ITC-3').soft, undefined);
  if (process.env.PATH_VIEW_OUT) writeFileSync(process.env.PATH_VIEW_OUT + '.plan.json', JSON.stringify(view));

  for (const [who, id] of [[{ accountId: 'someone-else' }, plan.id], [{}, plan.id], [context, 'plan-0'], [context, { $ne: null }]]) {
    assert.equal((await pathView(who, { planId: id })).scenarios.plan, undefined);
  }
});

site('path view never names a change the reader cannot see', async (_, advance) => {
  await evaluationDemo(advance);
  jira.users.guest = { admin: false, perms: {} };
  jira.user = 'guest';
  const view = await pathView({ accountId: 'guest' });
  jira.user = 'admin';
  const text = JSON.stringify(view);
  assert.doesNotMatch(text, /ITC-\d|Kernel patch/);
  assert.match(text, /changes? you cannot see/);
  assert.ok(view.scenarios.now.changes.every((row) => !row.key && row.items.length === 0));
  assert.equal(view.scenarios.now.totals.outages, 3);
});
