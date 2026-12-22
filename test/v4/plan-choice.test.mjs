// Untick a move and the plan says what stays broken, before anything is written.
import assert from 'node:assert/strict';
import { mount } from '../review-ui.cjs';
import { context, jira, site, svc } from '../v3/site.mjs';

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

site('the totals of a plan follow the ticked moves', async (_, advance) => {
  advance(Date.UTC(2026, 11, 21, 20) - Date.now());
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  await svc.board();
  const plan = await svc.propose(context);
  const only = (skip) => plan.moves.filter((m) => !skip.test(m.title || m.summary)).map((m) => m.id);
  const payroll = plan.moves.find((m) => /pay-db/.test(m.summary));
  const writes = jira.calls?.length;

  // The full plan and the full selection are the same measure.
  const all = await svc.planChoice(context, plan.id, plan.moves.map((m) => m.id));
  assert.deepEqual([all.after.collisions, all.after.exposures, all.after.costAtRisk, all.down],
    [plan.after.collisions, plan.after.exposures, plan.after.costAtRisk, []]);

  const without = await svc.planChoice(context, plan.id, plan.moves.filter((m) => m !== payroll).map((m) => m.id));
  assert.deepEqual([without.after.collisions, without.down], [1, ['Payroll']]);
  assert.equal(without.after.costAtRisk, 6000);

  const optional = plan.moves.filter((m) => m.kind === 'redundancy').map((m) => m.id);
  assert.equal(optional.length, 2);
  const four = await svc.planChoice(context, plan.id, plan.moves.map((m) => m.id).filter((id) => !optional.includes(id)));
  assert.deepEqual([four.after.collisions, four.down], [0, []]);
  assert.ok(four.after.exposures > 0);

  await assert.rejects(svc.planChoice({ accountId: 'someone-else' }, plan.id, only(/none/)), /Only the person who proposed/);
  await assert.rejects(svc.planChoice(context, plan.id, ['made-up']), /Select one or more/);
  assert.equal(jira.calls?.length, writes);

  // The plan already knows what leaving out one move does.
  for (const move of plan.moves) {
    const asked = await svc.planChoice(context, plan.id, plan.moves.filter((m) => m !== move).map((m) => m.id));
    assert.deepEqual(plan.without[move.id], asked);
  }

  // The card.
  const told = [];
  const card = await mount('board', 'Plan', { plan, onChoice: (r, ids) => told.push([r?.after.collisions, ids.length]) }, async (name, payload) => {
    assert.equal(name, 'planChoice');
    return svc.planChoice(context, payload.planId, payload.moveIds);
  });
  const outages = () => card().find((props, n) => n.type === 'Delta' && props.label === 'Outages').to;
  assert.equal(outages(), 0);
  const box = () => card().child('DynamicTable').rows.find((r) => r.key === payroll.id).cells[0].content.props;
  box().onChange();
  assert.equal(outages(), 1);
  assert.match(card().text, /With only the ticked moves, Payroll would still go down\./);
  assert.deepEqual(told.at(-1), [1, 5]);
  box().onChange();
  await wait(30);
  assert.equal(outages(), 0);
  assert.doesNotMatch(card().text, /would still go down/);
  assert.deepEqual(told.at(-1), [undefined, 6]);
  // Two moves less is a question for the engine.
  box().onChange();
  const second = card().child('DynamicTable').rows.find((r) => r.key === optional[0]).cells[0].content.props;
  second.onChange();
  assert.equal(outages(), '…');
  assert.match(card().text, /Checking the ticked moves/);
  await wait(900);
  assert.equal(outages(), 1);
  assert.deepEqual(told.at(-1), [1, 4]);
});
