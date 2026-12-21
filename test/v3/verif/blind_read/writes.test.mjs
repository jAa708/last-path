import { acceptSave } from '../../../../src/frontend/forms.js';
import assert from 'node:assert/strict';
import engine from '../../../../src/engine/index.js';
import {
  ci, context, edits, enable, from, handlers, item, map, minute, now, site, start, store, stored,
  subject, svc, time, to,
} from '../../site.mjs';

const issueRequest = (issue, payload) => ({
  context: { ...context, extension: { issue: { id: issue.id, key: issue.key } } },
  payload,
});
const currentView = async (issue) => {
  const response = await handlers.uiHandler.issueView(issueRequest(issue));
  assert.equal(response.ok, true, response.error);
  assert.equal(response.data.tracked, true);
  return response.data;
};

site('F1 a refusal preserves the editor instead of replacing the view', async () => {
  const issue = item();
  await enable();
  const view = await currentView(issue);
  issue.blocked = [to];
  const response = await handlers.uiHandler.saveChange(issueRequest(issue, {
    ...view.defaults, tz: view.tz, changeVersion: view.changeVersion, time: '04:00', cis: view.change.cis, bufferMin: null,
  }));
  assert.equal(response.ok, true);
  assert.equal(response.data.committed, false);
  assert.match(response.data.jiraError, /Planned end.*edit screen/);
  let editing = true;
  let message;
  acceptSave(response.data, () => { editing = false; }, (error) => { message = error; });
  assert.ok(editing);
  assert.equal(message, response.data.jiraError);
  assert.equal(stored(issue).start, start);
});

site('F2 a changed Jira date on the unmoved issue invalidates a plan', async () => {
  const pair = [item('a'), item('b')];
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  assert.equal(plan.after.collisions, 0);
  const [move] = plan.moves;
  const other = pair.find((issue) => issue.key !== move.key);
  other.fields[from] = time(move.to.start);
  other.fields[to] = time(move.to.end);

  await assert.rejects(svc.apply(context, plan.id), {
    message: 'The schedule changed in Jira since this plan; plan again.',
  });
  assert.equal(stored(other).start, move.to.start);
  const realSchedule = pair.map((issue) => ({
    key: issue.key,
    cis: [issue.fields[ci]],
    start: Date.parse(issue.fields[from]),
    end: Date.parse(issue.fields[to]),
  }));
  const collisions = engine.analyze({ topology: map, changes: realSchedule, now }).totals.collisions;
  assert.deepEqual(
    { edits: edits().length, collisions },
    { edits: 0, collisions: 0 },
  );
});

site('F3 saving only rollback time preserves a newer Jira edit', async () => {
  const issue = item('a');
  await enable();
  const view = await currentView(issue);
  const newerStart = time(start + 120 * minute);
  const newerEnd = time(start + 180 * minute);
  issue.fields[from] = newerStart;
  issue.fields[to] = newerEnd;
  issue.fields[ci] = 'b';
  const result = await handlers.uiHandler.saveChange(issueRequest(issue, {
    ...view.defaults, tz: view.tz, changeVersion: view.changeVersion, cis: view.change.cis, bufferMin: 60, jiraVersion: view.jiraVersion,
  }));
  assert.equal(result.ok, true);
  assert.equal(result.data.committed, false);
  assert.equal(result.data.jiraError, 'This work item changed in Jira, so please check it again.');
  assert.equal(edits().length, 0);
  const refreshed = stored(issue);
  assert.deepEqual([refreshed.start, refreshed.end, refreshed.cis, refreshed.bufferMin],
    [Date.parse(newerStart), Date.parse(newerEnd), ['b'], undefined]);
  const fresh = await currentView(issue);
  const saved = await handlers.uiHandler.saveChange(issueRequest(issue, {
    ...fresh.defaults, tz: fresh.tz, changeVersion: fresh.changeVersion, cis: fresh.change.cis, bufferMin: 60, jiraVersion: fresh.jiraVersion,
  }));
  assert.equal(saved.data.committed, true);
  assert.equal(stored(issue).bufferMin, 60);
  assert.equal(edits().length, 0);
  assert.deepEqual(
    [Date.parse(issue.fields[from]), Date.parse(issue.fields[to]), issue.fields[ci]],
    [Date.parse(newerStart), Date.parse(newerEnd), 'b'],
  );
});

site('F8 saving rollback time preserves precise planned Jira instants', async () => {
  const issue = item('a', start + 41_500, 60);
  const exact = [issue.fields[from], issue.fields[to]].map(Date.parse);
  await enable();
  const view = await currentView(issue);
  const response = await handlers.uiHandler.saveChange(issueRequest(issue, {
    ...view.defaults, tz: view.tz, changeVersion: view.changeVersion, cis: view.change.cis, bufferMin: 60,
  }));
  assert.equal(response.data.committed, true);
  assert.deepEqual([issue.fields[from], issue.fields[to]].map(Date.parse), exact);
});

site('F11 Re-check reads Jira dates after a change in Jira', async (_t, advance) => {
  const issue = item();
  await enable();
  const loaded = await currentView(issue);
  assert.equal(loaded.defaults.time, '02:00');
  advance(3 * minute);
  issue.fields[from] = time(start + 120 * minute);
  issue.fields[to] = time(start + 180 * minute);
  assert.equal((await currentView(issue)).defaults.time, '04:00');
});

site('F13 the editor distinguishes inheritance from an override equal to the default', async () => {
  const inherited = item();
  const fixed = item('b', start + 120 * minute);
  await enable();
  const view = await currentView(fixed);
  const saved = await svc.saveChange(subject(fixed), { ...view.defaults, tz: view.tz, changeVersion: view.changeVersion, cis: view.change.cis, bufferMin: 60 });
  assert.equal(saved.committed, true);
  assert.equal((await svc.setBuffer({ minutes: 60 })).ok, true);
  const [a, b] = await Promise.all([currentView(inherited), currentView(fixed)]);
  assert.equal(stored(inherited).bufferMin, undefined);
  assert.equal(stored(fixed).bufferMin, 60);
  assert.deepEqual([a.bufferMin, a.defaultBufferMin], [60, 60]);
  assert.deepEqual([b.bufferMin, b.defaultBufferMin], [60, 60]);

  assert.deepEqual([a.bufferOverride, b.bufferOverride], [null, 60]);
  await svc.saveChange(subject(fixed), { ...b.defaults, cis: b.change.cis, bufferMin: b.bufferOverride });
  await svc.setBuffer({ minutes: 30 });
  assert.equal((await currentView(fixed)).bufferMin, 60);
});

site('F16 manual saves and moves omit Jira write flags', async () => {
  const a = item('a');
  const b = item('b');
  const manual = { date: '2027-01-05', time: '02:00', durationMin: 60 };
  const saved = await svc.saveChange(subject(a), { ...manual, cis: ['a'] });
  assert.equal(saved.committed, true);
  assert.equal(saved.origin, 'manual');
  assert.equal('jiraUpdated' in saved, false);
  await svc.saveChange(subject(b), { ...manual, cis: ['b'] });

  const plan = await svc.propose(context);
  assert.equal(plan.writesJira, false);
  assert.equal(plan.moves.length, 1);
  const applied = await svc.apply(context, plan.id);
  assert.deepEqual([applied.jiraUpdated, applied.jiraFailed, applied.applied[0].jiraUpdated], [0, 0, undefined]);
  assert.equal(edits().length, 0);
});

for (const fallback of [false, true]) site('F19 a partial Jira apply must not introduce downtime into new minutes · ' +
  (fallback ? 'greedy fallback' : 'two moves'), async () => {
  const topology = {
    cis: ['a', 'b', 'c', 'd'].map((id) => ({ id })),
    groups: [
      { id: 'g1', k: 1, of: ['ci:a', 'ci:b'] },
      { id: 'g2', k: 1, of: ['ci:b', 'ci:c'] },
      { id: 'g3', k: 1, of: ['ci:a', 'ci:d'] },
    ],
    services: [1, 2, 3].map((i) => ({ id: 's' + i, structure: 'grp:g' + i, costPerHour: i * 600 })),
  };
  // The original instance now clears in two independent moves. Preserve
  // the former three-step rejection test as well: a disjoint fourth risk
  // forces the fallback without changing any of the original dependencies.
  if (fallback) {
    topology.cis.push({ id: 'e' }, { id: 'f' });
    topology.services.push({ id: 'extra', costPerHour: 1, structure: { k: 1, of: ['ci:e', 'ci:f'] } });
  }
  const base = start - 120 * minute;
  await store.commitMap(topology, { tz: 'UTC' }, [
    { id: 'w', name: 'Night', type: 'maintenance', start: base, end: base + 480 * minute },
  ]);
  const work = [
    item('a', base + 225 * minute, 45), item('d', base + 225 * minute, 75),
    item('a', base + 75 * minute, 90), item('b', base + 150 * minute, 75),
    item('d', base + 105 * minute, 90),
    ...(fallback ? [item('e', base + 240 * minute, 30), item('f', base + 240 * minute, 30)] : []),
  ];
  const realOutages = () => engine.analyze({ topology, now, changes: work.map((issue) => ({
    key: issue.key, start: Date.parse(issue.fields[from]), end: Date.parse(issue.fields[to]), cis: [issue.fields[ci]],
  })) }).collisions.flatMap((event) => event.services.flatMap((service) =>
    service.intervals.map(([a, b]) => [service.id, (a - base) / minute, (b - base) / minute])));

  const initial = realOutages();
  await enable();
  const plan = await svc.propose(context);
  const selected = fallback ? plan.moves.slice(0, 3) : plan.moves;
  assert.deepEqual(selected.map((move) => move.key), fallback ? [work[4].key, work[0].key, work[3].key] : [work[2].key, work[0].key]);
  assert.equal(plan.after.collisions, 0);
  work[0].blocked = [to];
  const result = await svc.apply(context, plan.id, selected.map((m) => m.id));
  assert.deepEqual(result.applied.map((m) => m.key), [work[fallback ? 4 : 2].key]);
  assert.equal(result.failed.length, fallback ? 2 : 1);
  assert.match(result.failed[0].reason, /Planned end/);
  if (fallback) assert.match(result.failed[1].reason, /downtime/);
  for (const i of work) assert.equal(stored(i).start, Date.parse(i.fields[from]));
  assert.equal(result.after.collisions, (await svc.board()).totals.collisions);
  const extra = realOutages().filter(([service, a, b]) =>
    !initial.some(([id, fromMinute, toMinute]) => id === service && fromMinute <= a && b <= toMinute));
  assert.deepEqual(extra, []);
});
