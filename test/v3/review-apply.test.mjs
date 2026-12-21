import assert from 'node:assert/strict';
import { api, ci, context, edits, enable, from, handlers, item, jira, minute, now, payload, site,
  start, store, stored, subject, svc, to } from './site.mjs';

const reply = (status, body) => ({ status, ok: status === 200, text: async () => JSON.stringify(body) });
const work = (m) => [...jira.issues.values()].find((i) => i.key === m.key);
const put = (path, opts) => opts.method === 'PUT' && /\/issue\/\d+$/.test(path);
function intercept(t, callback) {
  const client = api.asUser();
  return t.mock.method(api, 'asUser', () => ({
    requestJira: (path, opts) => callback(path, opts, () => client.requestJira(path, opts)),
  }));
}

site('F1 · plans for different issues cannot write the same spare slot concurrently', async (t) => {
  const a = item('a');
  const b = item('b');
  await enable();
  let editable = a;
  const narrow = intercept(t, (path, opts, next) => path.endsWith('/permissions/check')
    ? reply(200, { projectPermissions: [{ permission: 'EDIT_ISSUES', issues: [Number(editable.id)] }] }) : next());
  const first = await svc.propose(context);
  editable = b;
  const second = await svc.propose(context);
  narrow.mock.restore();
  assert.notEqual(first.moves[0].key, second.moves[0].key);
  assert.deepEqual(first.moves[0].to, second.moves[0].to);
  // Pause the first PUT before Jira can see it, then invoke a second real Apply.
  let collision;
  intercept(t, async (path, opts, next) => {
    if (put(path, opts) && path.endsWith('/' + a.id)) {
      collision = await handlers.uiHandler.apply({ context, payload: { planId: second.id } });
    }
    return next();
  });
  const applied = await svc.apply(context, first.id);
  assert.equal(collision.ok, false);
  assert.match(collision.error, /in progress/);
  assert.equal(applied.jiraUpdated, 1);
  assert.equal(edits().length, 1);
  assert.equal((await svc.board()).totals.collisions, 0);
  await assert.rejects(svc.apply(context, second.id), /changed/);
  assert.equal(edits().length, 1);
});

site('F8 · a retained rolling job cannot exhaust the Apply preflight after its rollback', async (t) => {
  const past = item('a,b', now - 120 * minute, 60);
  past.labels.push('last-path-rolling');
  item('a'); item('b');
  await enable();
  assert.ok(stored(past).rolling);
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  // Force any rolling analysis to time out. Only the historical mirror
  // should still see the ended change, never the checks that authorize a PUT.
  let elapsed = 0;
  t.mock.method(performance, 'now', () => (elapsed += 1300));
  const result = await svc.apply(context, plan.id);
  assert.equal(result.jiraUpdated, 1);
  assert.equal(result.after.collisions, 0);
  assert.equal(edits().length, 1);
  assert.equal(stored(past).start, now - 120 * minute);
});

for (const outcome of ['confirmed', 'unreadable', 'different item']) {
  site('F9 · sidebar PUT followed by 503 and ' + outcome + ' read-back never replays the edit', async (t) => {
    const issue = item();
    await enable();
    let sent = false;
    intercept(t, async (path, opts, next) => {
      if (sent && outcome === 'unreadable') return reply(503, {});
      const res = await next();
      if (!put(path, opts)) return res;
      sent = true;
      if (outcome === 'different item') issue.fields[ci] = 'c';
      return reply(503, {});
    });
    const result = await svc.saveChange(subject(issue), { ...payload, bufferMin: 45 });
    assert.equal(edits().length, 1);
    assert.equal(Date.parse(issue.fields[from]), start + 120 * minute);
    if (outcome === 'confirmed') {
      assert.ok(result.committed && result.jiraUpdated);
      assert.equal(stored(issue).start, Date.parse(issue.fields[from]));
      assert.deepEqual(stored(issue).cis, ['b']);
      assert.equal(stored(issue).bufferMin, 45);
    } else {
      assert.equal(result.committed, false);
      assert.equal(result.jiraUpdated, undefined);
      assert.equal(result.unconfirmed, true);
      assert.match(result.jiraError, /may have|could not confirm/i);
      assert.ok((await store.getSettings()).source.lastSync.continuing);
      assert.notEqual(stored(issue).bufferMin, 45);
    }
  });
}

site('F16 · Apply parses offset-free dates in the same site zone as the search', async () => {
  await svc.setTimeZone({ tz: 'America/Bogota', previous: 'UTC' });
  for (const i of [item('a'), item('b')]) {
    i.fields[from] = '2027-01-04T21:00:00';
    i.fields[to] = '2027-01-04T22:00:00';
  }
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves[0].from.start, start);
  const result = await svc.apply(context, plan.id);
  assert.equal(result.jiraUpdated, 1);
  assert.equal(Date.parse(work(plan.moves[0]).fields[from]), plan.moves[0].to.start);
});

site('F24 · a clean Jira refusal keeps the original whole plan and its expiry for a retry', async () => {
  for (const offset of [0, 180]) for (const id of ['a', 'b']) item(id, start + offset * minute);
  await enable();
  const plan = await svc.propose(context);
  const original = await store.getPlan(plan.id);
  const row = work(plan.moves[0]);
  row.blocked = [to];
  const refused = await svc.apply(context, plan.id, [plan.moves[0].id]);
  assert.equal(refused.planRetained, true);
  assert.deepEqual(await store.getPlan(plan.id), original);
  assert.deepEqual(row.comments, []);
  delete row.blocked;
  assert.equal((await svc.apply(context, plan.id)).jiraUpdated, 2);
  assert.equal(await store.getPlan(plan.id), undefined);
});

site('F24 · a PUT without confirmation consumes the plan even when no movement is proven', async (t) => {
  item('a'); item('b');
  await enable();
  const plan = await svc.propose(context);
  intercept(t, (path, opts, next) => put(path, opts) ? reply(503, {}) : next());
  const result = await svc.apply(context, plan.id);
  assert.ok(result.failed[0].unconfirmed && !result.planRetained);
  assert.equal(await store.getPlan(plan.id), undefined);
});

for (const stage of ['denial', 'deferred', 'receipt unavailable']) {
  site('F30 · recheck Browse before naming a move after ' + stage, async (t, advance) => {
    for (const offset of [0, 180]) for (const id of ['a', 'b']) item(id, start + offset * minute);
    await enable();
    const p = await svc.propose(context);
    const hidden = work(p.moves[stage === 'deferred' ? 1 : 0]);
    intercept(t, async (path, opts, next) => {
      if (put(path, opts)) {
        hidden.security = true;
        if (stage === 'deferred') advance(14500);
        if (stage === 'receipt unavailable') jira.bulkFails = true;
      }
      return next();
    });
    const result = await svc.apply(context, p.id);
    assert.ok(result.failed.length);
    assert.ok(result.failed.some((f) => /restricted/i.test(f.key)));
    assert.ok(!JSON.stringify(result).includes(hidden.key));
  });
}
