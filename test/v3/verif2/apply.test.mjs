import assert from 'node:assert/strict';
import { api, ci, context, day, edits, enable, from, item, jira, map, minute, now, site,
  start, store, stored, subject, svc, time, to } from '../site.mjs';
import { moveNotice } from '../../../src/frontend/forms.js';

async function planFor(count) {
  await store.commitMap(map, { tz: 'UTC' }, [
    { id: 'night', name: 'Maintenance', type: 'maintenance', start: start - 120 * minute, end: start + (count * 180 + 40) * minute },
  ]);
  for (let n = 0; n < count; n++) {
    item('a', start + n * 180 * minute);
    item('b', start + n * 180 * minute);
  }
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, count);
  return plan;
}

const work = (move) => [...jira.issues.values()].find((i) => i.key === move.key);
const issueRequest = (path) => /\/issue\/\d+(?:\?|$)/.test(path);
function intercept(t, identity, callback) {
  const client = api[identity]();
  return t.mock.method(api, identity, () => ({
    requestJira: (path, opts) => callback(path, opts, () => client.requestJira(path, opts)),
  }));
}

function aligned(plan, moved) {
  for (const [n, move] of plan.moves.entries()) {
    const i = work(move);
    const expected = n < moved ? move.to : move.from;
    assert.deepEqual([Date.parse(i.fields[from]), Date.parse(i.fields[to])], [expected.start, expected.end]);
    assert.deepEqual([stored(i).start, stored(i).end], [expected.start, expected.end]);
    if (n >= moved) assert.equal(i.comments.length, 0);
  }
}

site('V4 · twelve slow moves stop on a whole move and can be planned again', async (t, advance) => {
  const plan = await planFor(12);
  const slow = intercept(t, 'asUser', async (path, opts, next) => {
    if (issueRequest(path)) advance(1000);
    return next();
  });
  const r = await svc.apply(context, plan.id);
  slow.mock.restore();
  assert.ok(Date.now() - now < 25000);
  // Two reads, one PUT and one confirmation now cost four seconds
  // per move. The final preflight read of move four reaches 14 s.
  assert.equal(r.jiraUpdated, 3);
  assert.equal(edits().length, 3);
  assert.equal(r.jiraFailed, 0);
  assert.deepEqual(r.applied.map((m) => m.key), plan.moves.slice(0, 3).map((m) => m.key));
  assert.deepEqual(r.failed.map((m) => m.key), plan.moves.slice(3).map((m) => m.key));
  assert.ok(r.failed.every((m) => /time limit/i.test(m.reason) && !m.unconfirmed));
  assert.match(moveNotice(r), /plan again/i);
  assert.equal(r.after.collisions, 9);
  assert.equal((await svc.board()).totals.collisions, r.after.collisions);
  aligned(plan, 3);
  await assert.rejects(svc.apply(context, plan.id), /expired/);
  const next = await svc.propose(context);
  assert.equal(next.moves.length, 9);
  const done = await svc.apply(context, next.id);
  assert.equal(done.jiraUpdated, 9);
  assert.equal(done.after.collisions, 0);
  assert.equal(new Set(edits().map((e) => e.path)).size, 12);
});

for (const step of ['search', 'permissions', 'first read']) {
  site('V4 · exhausted ' + step + ' sends no PUT and names only visible moves', async (t, advance) => {
    const plan = await planFor(2);
    const hidden = work(plan.moves[1]);
    if (step === 'search') {
      hidden.security = true;
      hidden.securityUsers = [];
    }
    let hit = false;
    intercept(t, step === 'search' ? 'asApp' : 'asUser', async (path, opts, next) => {
      const check = step === 'search' ? path.endsWith('/search/jql') :
        step === 'permissions' ? path.includes('/mypermissions') : issueRequest(path);
      if (check && !hit) { hit = true; advance(14500); }
      return next();
    });
    const result = await svc.apply(context, plan.id);
    assert.ok(hit);
    assert.equal(edits().length, 0);
    assert.deepEqual(result.applied, []);
    assert.equal(result.failed.length, 2);
    assert.equal(result.failed[0].key, plan.moves[0].key);
    if (step === 'search') assert.ok(!JSON.stringify(result).includes(hidden.key));
    assert.match(result.warning, /time limit.*plan again/i);
    assert.ok(!result.failed.some((m) => m.unconfirmed));
    aligned(plan, 0);
  });
}

for (const stage of ['PUT', 'confirmation']) {
  site('V4 · a late ' + stage + ' uses the recovery reserve once and stops', async (t, advance) => {
    const plan = await planFor(2);
    const calls = [];
    intercept(t, 'asUser', async (path, opts, next) => {
      const response = await next();
      if (issueRequest(path)) {
        calls.push(opts.method || 'GET');
        if (stage === 'PUT' && opts.method === 'PUT') advance(16500);
        if (stage === 'confirmation' && calls.at(-2) === 'PUT') advance(18500);
      }
      return response;
    });
    const r = await svc.apply(context, plan.id);
    assert.equal(edits().length, 1);
    assert.deepEqual(calls, stage === 'PUT' ? ['GET', 'GET', 'PUT', 'GET'] : ['GET', 'GET', 'PUT', 'GET', 'GET']);
    assert.equal(r.jiraUpdated, 1);
    assert.equal(r.after.collisions, 1);
    assert.deepEqual(r.failed.map((m) => m.key), [plan.moves[1].key]);
    assert.match(r.warning, /plan again/i);
    aligned(plan, 1);
  });
}

site('V4 · no second PUT or false receipt if the recovery read also times out', async (t, advance) => {
  const plan = await planFor(2);
  const calls = [];
  intercept(t, 'asUser', async (path, opts, next) => {
    const response = await next();
    if (issueRequest(path)) {
      calls.push(opts.method || 'GET');
      if (opts.method === 'PUT') advance(16500);
      if (calls.at(-2) === 'PUT') advance(3600);
    }
    return response;
  });
  const r = await svc.apply(context, plan.id);
  assert.equal(edits().length, 1);
  assert.deepEqual(calls, ['GET', 'GET', 'PUT', 'GET']);
  assert.equal(r.applied.length, 0);
  assert.equal(r.failed[0].unconfirmed, true);
  assert.equal(r.failed[0].jiraUpdated, undefined);
  assert.equal(r.after, null);
  assert.match(moveNotice(r), /not confirmed.*Sync again/i);
  assert.equal((await store.getSettings()).source.lastSync.partial, true);
  const next = await svc.propose(context);
  assert.equal(next.moves.length, 1);
  assert.equal(next.moves[0].key, plan.moves[1].key);
  aligned(plan, 1);
});

site('R16 · a changed CI stops subsequent moves after confirming both dates', async (t) => {
  const plan = await planFor(2);
  intercept(t, 'asUser', async (path, opts, next) => {
    const response = await next();
    if (issueRequest(path) && opts.method === 'PUT') work(plan.moves[0]).fields[ci] = 'c';
    return response;
  });
  const r = await svc.apply(context, plan.id);
  assert.equal(edits().length, 1);
  aligned(plan, 1);
  assert.equal(r.applied[0].jiraUpdated, true);
  assert.equal(r.failed[0].key, plan.moves[1].key);
  assert.match(r.warning, /confirmed.*plan again/i);
  assert.equal(r.after.collisions, (await svc.board()).totals.collisions);
});

site('V4 · a late definitive field refusal stays distinct from unattempted moves', async (t, advance) => {
  const plan = await planFor(2);
  work(plan.moves[0]).blocked = [to];
  intercept(t, 'asUser', async (path, opts, next) => {
    if (issueRequest(path) && opts.method === 'PUT') advance(14500);
    return next();
  });
  const r = await svc.apply(context, plan.id);
  assert.equal(edits().length, 1);
  assert.equal(r.jiraFailed, 1);
  assert.match(r.failed[0].reason, /Planned end/);
  assert.equal(r.failed[1].deferred, true);
  assert.match(moveNotice(r), /Planned end.*Not applied.*time limit/i);
  aligned(plan, 0);
});

site('V4 · a confirmed PUT survives a concurrent setting edit without overwriting that edit', async (t) => {
  const plan = await planFor(2);
  intercept(t, 'asUser', async (path, opts, next) => {
    const response = await next();
    if (issueRequest(path) && opts.method === 'PUT') await svc.setBuffer({ minutes: 45 });
    return response;
  });
  const result = await svc.apply(context, plan.id);
  assert.equal(result.jiraUpdated, 1);
  assert.equal(result.failed.length, 1);
  assert.equal((await store.getSettings()).bufferMin, 45);
  assert.equal(result.after.collisions, (await svc.board()).totals.collisions);
  aligned(plan, 1);
});

site('N5 · harmless status edits in the window survive a sidebar refresh or a full sync', async () => {
  const plan = await planFor(2);
  const [one, two] = plan.moves.map(work);
  one.fields.status = { name: 'Implementing' };
  await svc.issueView(subject(one));
  two.fields.resolution = { name: 'In progress' };
  await svc.syncNow();
  assert.equal((await svc.apply(context, plan.id)).jiraUpdated, 2);
});

site('N5 · a Jira change outside both windows is refreshed without expiring the plan', async () => {
  const other = item('b', start + 3 * day);
  const plan = await planFor(1);
  other.fields[from] = time(start + 4 * day);
  other.fields[to] = time(start + 4 * day + 60 * minute);
  const r = await svc.apply(context, plan.id);
  assert.equal(r.jiraUpdated, 1);
  assert.equal(stored(other).start, start + 4 * day);
});

for (const change of ['cancel', 'enter', 'buffer overlap']) {
  site('N5 · invalidates before any edit when membership changes via ' + change, async () => {
    const other = item('c', start + 3 * day);
    const plan = await planFor(1);
    if (change === 'cancel') work(plan.moves[0]).fields.status = { name: 'Cancelled' };
    else {
      const at = change === 'enter' ? start : start - 195 * minute;
      other.fields[from] = time(at);
      other.fields[to] = time(at + 60 * minute);
    }
    await assert.rejects(svc.apply(context, plan.id), /schedule changed in Jira/);
    assert.equal(edits().length, 0);
  });
}
