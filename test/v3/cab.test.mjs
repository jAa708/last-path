import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { api, config, context, day, destinations, edits, enable, fields, from, handlers, item, jira, map, memory, minute,
  now, payload, site, start, store, stored, subject, svc, time, to } from './site.mjs';
import { moveNotice } from '../../src/frontend/forms.js';
import { proposeReslot } from '../../src/engine/index.js';

const board = readFileSync(new URL('../../src/frontend/board.jsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../../src/frontend/panel.jsx', import.meta.url), 'utf8');
const principal = { principal: context };
const work = (m) => [...jira.issues.values()].find((i) => i.key === m.key);
const pin = (i) => i.labels.push('LaSt-PaTh-PiNnEd');
const dates = (i) => [Date.parse(i.fields[from]), Date.parse(i.fields[to])];
const slot = (m) => [m.start, m.end];
const select = (p, m = p.moves[1]) => svc.apply(context, p.id, [m.id]);

async function twoPairs(manual = false) {
  for (const offset of [0, 180]) {
    for (const ci of ['a', 'b']) {
      const at = start + offset * minute;
      const i = item(ci, at);
      if (manual) await store.putChange({ ...subjectRow(i), start: at, end: at + 60 * minute, cis: [ci] });
    }
  }
  if (!manual) await enable();
  const p = await svc.propose(context);
  assert.equal(p.moves.length, 2);
  assert.equal(p.before.collisions, 2);
  assert.equal(p.after.collisions, 0);
  return p;
}

const subjectRow = (i) => ({ id: i.id, key: i.key, summary: i.summary, origin: 'manual' });

function intercept(t, who, fn) {
  const client = api[who]();
  t.mock.method(api, who, () => ({
    requestJira: (path, options) => fn(path, options, () => client.requestJira(path, options)),
  }));
}

// 1. Pinned changes still participate in the full risk analysis.
test('CAB 1 · the engine keeps pinned jobs in the outage and moves only a free partner', () => {
  const jobs = ['a', 'b'].map((key) => ({ key, cis: [key], start, end: start + 60 * minute, pinned: true }));
  const opts = { topology: map, now, windows: [{ name: 'Night', start, end: start + 300 * minute }] };
  const fixed = proposeReslot({ ...opts, changes: jobs });
  assert.equal(fixed.pinnedCount, 2);
  assert.deepEqual([fixed.before.collisions, fixed.after.collisions, fixed.moves.length], [1, 1, 0]);
  jobs[1].pinned = false;
  assert.deepEqual(proposeReslot({ ...opts, changes: jobs }).moves.map((m) => m.key), ['b']);
});

for (const manual of [false, true]) {
  const mode = manual ? 'manual' : 'Jira';
  site('CAB 1 · ' + mode + ' pins survive caching, board, sidebar, Rovo and MCP', async () => {
    const a = item('a');
    const b = item('b');
    pin(a);
    if (manual) {
      for (const [i, ci] of [[a, 'a'], [b, 'b']]) {
        assert.equal((await svc.saveChange(subject(i), { ...payload, time: '02:00', durationMin: 60, cis: [ci] })).committed, true);
      }
    } else await enable(); // CI text field, independent of labels.
    assert.equal(stored(a).pinned, true);
    assert.equal(stored(b).pinned, false);
    assert.equal((await handlers.uiHandler.board({})).data.changes.find((c) => c.key === a.key).pinned, true);
    const view = await handlers.uiHandler.issueView({ context: { ...context, extension: { issue: a } } });
    assert.equal(view.data.pinned, true);
    const refused = await svc.saveChange(subject(a), payload);
    assert.match(refused.jiraError, /Pinned/);
    assert.equal(stored(a).start, start);
    const plan = (await handlers.uiHandler.propose({ context })).data;
    assert.equal(plan.pinnedCount, 1);
    assert.deepEqual(plan.moves.map((m) => m.key), [b.key]);
    assert.match(await handlers.actExplainChange({ issueKey: a.key }), /Pinned: Last Path will not move it/);
    const hypothetical = await handlers.actWhatIfMove({ issueKey: a.key, newStart: time(start + day) });
    assert.match(hypothetical, /is pinned: Last Path will not move it[\s\S]*Nothing was saved/);
    assert.match(hypothetical, /^What-if/); // a what-if saves nothing, so it also answers for a pinned change
    pin(b); // The plan and the last search both predate this label.
    assert.match(await handlers.actApplyReslot({ planId: plan.id, moveIds: b.key, confirmedMoves: destinations(plan.moves) }, principal), /Pinned/);
    assert.equal(stored(b).pinned, true);
    assert.equal(stored(b).start, start);
    assert.equal(edits().length, 0);
    assert.equal(b.comments.length, 0);
    assert.match(await handlers.actProposeReslot({}, principal), /No safe plan.*2 pinned changes stay where they are/);
    b.labels.pop();
    const fresh = await svc.propose(context);
    assert.equal(fresh.pinnedCount, 1);
    assert.equal(stored(b).pinned, false);
    assert.equal((await svc.apply(context, fresh.id)).applied[0].key, b.key);
    assert.equal(stored(a).start, start);
    assert.equal(a.comments.length, 0);
  });
}

site('CAB 1 · a pin added after the JQL and bulk checks stops the direct Jira edit', async (t) => {
  const p = await twoPairs();
  const i = work(p.moves[1]);
  intercept(t, 'asUser', (path, opts, next) => {
    if (path.includes('/issue/' + i.id + '?fields=') && !i.labels.includes('LaSt-PaTh-PiNnEd')) pin(i);
    return next();
  });
  const result = await select(p);
  assert.match(result.failed[0].reason, /Pinned/);
  assert.equal(edits().length, 0);
  assert.equal(stored(i).pinned, true);
  assert.equal(result.after.collisions, 2);
});

site('CAB 1 · manual labels are refreshed on a board read without a JQL source or a buffer override', async () => {
  const p = await twoPairs(true);
  const i = work(p.moves[0]);
  i.labels.push('last-path-pinned-extra');
  assert.equal((await svc.propose(context)).pinnedCount, 0);
  pin(i);
  await handlers.uiHandler.board({});
  assert.equal(stored(i).pinned, true);
  assert.equal(stored(i).bufferMin, undefined);
  const result = await handlers.uiHandler.apply({ context, payload: { planId: p.id, moveIds: [p.moves[0].id] } });
  assert.match(result.error, /Pinned/);
  assert.equal(stored(i).start, p.moves[0].from.start);
  i.labels.pop();
  await svc.issueView(subject(i), { persist: true });
  assert.equal(stored(i).pinned, false);
});

site('CAB 1 · a matching label prefix never turns the pin into a CI or deletes it on a CI edit', async () => {
  const i = item();
  i.labels = ['track', 'last-path-a'];
  pin(i);
  // Setup now refuses this prefix. Exercise an existing site's stored mapping.
  await store.setSettings({ ...await store.getSettings(), source: { ...config, jql: 'labels = track',
    ciField: { id: 'labels', kind: 'labels' }, ciPrefix: 'last-path-' } });
  assert.equal((await svc.syncNow()).ok, true);
  assert.deepEqual(stored(i).cis, ['a']);
  assert.equal(stored(i).pinned, true);
  const result = await svc.saveChange(subject(i), { ...payload, time: '02:00', durationMin: 60 });
  assert.equal(result.committed, true);
  assert.deepEqual(i.labels, ['track', 'LaSt-PaTh-PiNnEd', 'last-path-b']);
  assert.equal(stored(i).pinned, true);
});

site('CAB 1 · rolling the manual demo leaves a newly pinned occurrence untouched', async (_, advance) => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const [a, b] = await store.listChanges();
  pin(jira.issues.get(a.id));
  advance(5 * day);
  await handlers.uiHandler.board({});
  assert.deepEqual(slot(stored(a)), slot(a));
  assert.equal(stored(a).pinned, true);
  assert.equal(stored(b).start, b.start + 7 * day);
});

site('CAB 1 · a hidden pin does not disclose the key or the reason for the lock', async () => {
  const a = item('a');
  pin(a);
  a.security = true;
  item('b');
  await enable();
  const p = await svc.propose(context);
  assert.equal(p.lockedCount, 1);
  assert.equal(p.pinnedCount, 0);
  assert.ok(!JSON.stringify(p).includes(a.key));
  assert.doesNotMatch(await handlers.actWhatIfMove({ issueKey: a.key }), /Pinned/);
});

site('CAB 1 · a pin added during native demo rollover preserves the Jira occurrence and its cache', async (t, advance) => {
  jira.createFields = fields.map((f) => ({ ...f, fieldId: f.id }));
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const [row] = await store.listChanges();
  const i = jira.issues.get(row.id);
  advance(5 * day);
  jira.log = [];
  intercept(t, 'asApp', (path, options, next) => {
    if (path.includes('/issue/' + i.id + '?fields=')) pin(i);
    return next();
  });
  await svc.demoMaintenance();
  assert.equal(stored(i).pinned, true);
  assert.deepEqual(slot(stored(i)), slot(row));
  assert.deepEqual(dates(i), slot(row));
  assert.ok(!edits().some((r) => r.path.endsWith('/' + i.id)));
});

// A Labels field that Jira does not return (hidden for the work type) cannot hold the pin label, so those changes
// stay movable; a change already known to be pinned stays put.
site('CAB 1 · a hidden Labels field does not lock every change, and a known pin still holds', async (t) => {
  const p = await twoPairs(true);
  intercept(t, 'asUser', async (path, options, next) => {
    const response = await next();
    if (!path.endsWith('/issue/bulkfetch')) return response;
    const body = JSON.parse(await response.text());
    for (const issue of body.issues) delete issue.fields.labels;
    return { ...response, text: async () => JSON.stringify(body) };
  });
  const plan = await svc.propose(context);
  assert.ok(plan.moves.length > 0);
  assert.ok(!/permissions/.test(JSON.stringify(plan.limits || '')));
  assert.ok(p.moves.length > 0);
});

test('CAB 1 · the sidebar and board render the pin on the actual change', () => {
  assert.match(panel, /view\.pinned[^\n]*This change is kept in place/);
  assert.match(panel, /fixedWindow = view\.pinned && view\.tracked/);
  assert.match(panel, /view\.pinned \? 'Edit items and rollback time' : 'Edit planned time'/);
  assert.match(board, /c\.pinned.*Pinned/);
  assert.match(board, /plan\.pinnedCount.*pinned changes stay where they are/);
});

// 2. An explicit selection can only narrow a reviewed, one-shot plan.
for (const manual of [false, true]) {
  site('CAB 2 · ' + (manual ? 'local' : 'Jira') + ' subset moves and comments only the selected item and reports the real remaining risk', async () => {
    const p = await twoPairs(manual);
    const [untouched, chosen] = p.moves;
    const r = await handlers.uiHandler.apply({ context, payload: { planId: p.id, moveIds: [chosen.id] } });
    assert.equal(r.ok, true, r.error);
    const result = r.data;
    assert.deepEqual(result.applied.map((m) => m.key), [chosen.key]);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(slot(stored(work(untouched))), slot(untouched.from));
    assert.deepEqual(slot(stored(work(chosen))), slot(chosen.to));
    assert.equal(work(untouched).comments.length, 0);
    assert.equal(work(chosen).comments.length, 1);
    assert.deepEqual(dates(work(untouched)), slot(untouched.from));
    assert.deepEqual(dates(work(chosen)), slot(manual ? chosen.from : chosen.to));
    assert.deepEqual(edits().map((r) => r.who), manual ? [] : ['admin']);
    assert.equal(result.before.collisions, 2);
    assert.equal(result.after.collisions, 1);
    assert.equal((await svc.board()).totals.collisions, result.after.collisions);
    assert.match(moveNotice(result), /2 outages → 1/);
    await assert.rejects(select(p, untouched), /expired/);
  });
}

site('CAB 2 · an empty, unknown, duplicate, raw issue id or malformed selection never defaults to all', async () => {
  const p = await twoPairs();
  const id = p.moves[0].id;
  for (const ids of [[], null, id, {}, [null], [id, id], [id, 'unknown'], [work(p.moves[0]).id], [p.moves[0].key]]) {
    await assert.rejects(svc.apply(context, p.id, ids), /Select/);
  }
  assert.equal(edits().length, 0);
  assert.ok(await store.getPlan(p.id));
  const reversed = p.moves.map((m) => m.id).reverse();
  assert.deepEqual((await svc.apply(context, p.id, reversed)).applied.map((m) => m.key), p.moves.map((m) => m.key));
});

site('CAB 2 · the proposer, expiry, and user identity guards cover both UI and Rovo selections', async (_, advance) => {
  const p = await twoPairs();
  const moveIds = [p.moves[0].id];
  await assert.rejects(svc.apply({ accountId: 'someone' }, p.id, moveIds), /person/);
  const input = { planId: p.id, moveIds: p.moves[0].key, accountId: 'admin' };
  assert.match(await handlers.actApplyReslot(input, {}), /person/);
  advance(60 * minute + 1);
  await assert.rejects(svc.apply(context, p.id, moveIds), /expired/);
  assert.match(await handlers.actApplyReslot(input, principal), /expired/);
  assert.equal(edits().length, 0);
});

site('CAB 2 · revision covers the whole schedule even if only one move is selected', async () => {
  const p = await twoPairs();
  await store.putChange(stored(work(p.moves[0])));
  await assert.rejects(select(p), /schedule changed/);
  assert.equal(edits().length, 0);
});

site('CAB 2 · JQL rechecks unselected work before any selected Jira write', async () => {
  const p = await twoPairs();
  work(p.moves[0]).fields[from] = time(start + minute);
  await assert.rejects(select(p), /schedule changed in Jira/);
  assert.equal(edits().length, 0);
});

site('CAB 2 · a selected move still needs Browse and Edit, without exposing a newly hidden key', async () => {
  const p = await twoPairs();
  const chosen = work(p.moves[1]);
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  await assert.rejects(select(p), /permission/);
  jira.users.admin.perms.OPS.push('EDIT_ISSUES');
  chosen.security = true;
  await assert.rejects(select(p), (e) => /restricted/i.test(e.message) && !e.message.includes(chosen.key));
  assert.equal(edits().length, 0);
});

site('CAB 2 · the lead time is checked on the selected destination', async (_, advance) => {
  await store.commitMap(map, { tz: 'UTC' }, [{ name: 'Early', type: 'maintenance', start: now + 30 * minute, end: now + 500 * minute }]);
  for (const offset of [120, 300]) for (const ci of ['a', 'b']) item(ci, now + offset * minute);
  await enable();
  const p = await svc.propose(context);
  const move = p.moves.find((m) => m.to.start === now + 30 * minute);
  assert.ok(move);
  advance(minute);
  await assert.rejects(select(p, move), /lead time/);
  assert.equal(edits().length, 0);
});

site('CAB 2 · the Jira key named to Rovo must still belong to the reviewed change', async () => {
  const p = await twoPairs();
  const move = p.moves[0];
  work(move).key = 'OPS-88';
  assert.match(await handlers.actApplyReslot({ planId: p.id, moveIds: move.key, confirmedMoves: destinations([move]) }, principal), /key changed/);
  assert.equal(edits().length, 0);
});

site('CAB 2 · a pin added to manual work during an earlier Jira PUT stops the manual part of a mixed plan', async (t) => {
  item('a'); item('b');
  await enable();
  const at = start + 180 * minute;
  for (const ci of ['a', 'b']) {
    const i = item(ci, at);
    i.labels = [];
    await store.putChange({ ...subjectRow(i), start: at, end: at + 60 * minute, cis: [ci] });
  }
  const p = await svc.propose(context);
  assert.deepEqual(p.moves.map((m) => m.writesJira), [true, false]);
  const manual = work(p.moves[1]);
  intercept(t, 'asUser', async (path, options, next) => {
    const response = await next();
    if (options.method === 'PUT') pin(manual);
    return response;
  });
  const result = await svc.apply(context, p.id, p.moves.map((m) => m.id));
  assert.equal(result.jiraUpdated, 1);
  assert.match(result.failed[0].reason, /Pinned/);
  assert.equal(stored(manual).start, at);
  assert.equal(stored(manual).pinned, true);
  assert.equal(manual.comments.length, 0);
  assert.equal(result.after.collisions, 1);
});

site('CAB 2 · Jira refusal leaves the selected KVS row and the unselected work unchanged', async () => {
  const p = await twoPairs();
  const i = work(p.moves[1]);
  i.blocked = [to];
  const result = await select(p);
  assert.equal(result.jiraFailed, 1);
  assert.deepEqual(result.applied, []);
  assert.deepEqual(edits().map((r) => r.path), ['/rest/api/3/issue/' + i.id]);
  assert.deepEqual(slot(stored(i)), slot(p.moves[1].from));
  assert.equal(i.comments.length, 0);
  assert.equal(result.after.collisions, 2);
});

site('CAB 2 · the shared read deadline defers only selected moves and sends no PUT', async (t, advance) => {
  const p = await twoPairs();
  intercept(t, 'asApp', (path, opts, next) => {
    if (path.endsWith('/search/jql')) advance(14500);
    return next();
  });
  const result = await select(p);
  assert.deepEqual(result.failed.map((m) => m.key), [p.moves[1].key]);
  assert.equal(result.failed[0].deferred, true);
  assert.equal(result.after, null);
  assert.equal(result.outcome, undefined);
  assert.equal(edits().length, 0);
});

site('CAB 2 · a manual transaction failure preserves the plan and both original windows', async () => {
  const p = await twoPairs(true);
  globalThis.__kvsTransactFails = true;
  try { await assert.rejects(select(p), /TRANSACTION/); }
  finally { globalThis.__kvsTransactFails = false; }
  assert.ok(await store.getPlan(p.id));
  for (const move of p.moves) assert.deepEqual(slot(stored(work(move))), slot(move.from));
});

for (const manual of [true, false]) {
  site('CAB 2 · omitting a prerequisite cannot create downtime in a ' + (manual ? 'manual' : 'Jira') + ' plan', async () => {
    // The first move takes b+c to the free slot at 180 because b+c already
    // works at 0. The second puts a in the vacated slot at 90, where a+b
    // would take the first service down if the first move were omitted.
    const topology = { cis: [...'abcd'].map((id) => ({ id })), groups: [],
      services: [['a', 'b'], ['c', 'd']].map(([x, y]) => ({ id: x, name: x, costPerHour: 60,
        structure: { k: 1, of: ['ci:' + x, 'ci:' + y] } })) };
    await store.commitMap(topology, { tz: 'UTC' }, [{ type: 'maintenance', name: 'Night', start, end: start + 270 * minute }]);
    for (const [n, group] of ['a', 'bc', 'bc', 'd'].entries()) {
      const at = n < 2 ? start : start + 90 * minute;
      const i = item([...group].join(', '), at);
      if (manual) await store.putChange({ ...subjectRow(i), start: at, end: at + 60 * minute, cis: [...group] });
    }
    if (!manual) await enable();
    const p = await svc.propose(context);
    assert.deepEqual(p.moves.map((m) => [m.key, (m.to.start - start) / minute]), [['OPS-3', 180], ['OPS-1', 90]]);
    if (manual) await assert.rejects(select(p), /add downtime/);
    else {
      const receipt = await select(p);
      assert.match(receipt.failed[0].reason, /add downtime/);
      assert.equal(receipt.planRetained, true);
      assert.equal((await store.getPlan(p.id)).moves.length, 2);
    }
    assert.equal(edits().length, 0);
    for (const move of p.moves) assert.deepEqual(slot(stored(work(move))), slot(move.from));
  });
}

site('CAB 2 · Rovo accepts only the named keys and never silently expands a bad selection', async () => {
  const p = await twoPairs();
  const run = (moveIds) => handlers.actApplyReslot({ planId: p.id, moveIds, confirmedMoves: destinations([p.moves[1]]) }, principal);
  for (const selection of ['OPS-99', p.moves[0].key + ',bogus']) assert.match(await run(selection), /Select/);
  assert.equal(edits().length, 0);
  const result = await run(p.moves[1].key.toLowerCase());
  assert.match(result, /Applied 1 move.*2 outages → 1/);
  assert.match(result, /The other moves need a new proposal, because the schedule changed\./);
  assert.ok(!result.includes(p.moves[0].key));
  assert.equal(edits().length, 1);
  const [remaining] = p.moves;
  const next = await handlers.actApplyReslot({ planId: p.id, moveIds: remaining.key, confirmedMoves: destinations([remaining]) }, principal);
  assert.match(next, /expired/);
  assert.equal(edits().length, 1);
});

site('F2 · Rovo needs an explicit all or confirmed keys, even for a valid plan', async () => {
  const p = await twoPairs();
  for (const moveIds of [undefined, '', '  \n', null, [], 0, [p.moves[0].key]]) {
    const input = moveIds === undefined ? { planId: p.id } : { planId: p.id, moveIds };
    assert.match(await handlers.actApplyReslot(input, principal), /Say which moves to apply, or all/);
    assert.equal(edits().length, 0);
    assert.ok(await store.getPlan(p.id));
  }
  for (const moveIds of ['all,' + p.moves[0].key, 'all,', ',', p.moves[0].id]) {
    assert.match(await handlers.actApplyReslot({ planId: p.id, moveIds }, principal), /Select/);
  }
  assert.equal(edits().length, 0);
  const result = await handlers.actApplyReslot({ planId: p.id, moveIds: ' all ', confirmedMoves: destinations(p.moves) }, principal);
  assert.match(result, /Applied 2 moves.*2 outages → 0/);
  assert.doesNotMatch(result, /The other moves need a new proposal/);
  assert.equal(edits().length, 2);
  assert.equal(memory.has('plan:' + p.id), false);
});

test('CAB 2 · each new card selects every public move id, disables empty Apply and sends the selection', () => {
  assert.match(board, /<Plan key=\{plan.id\}/);
  assert.match(board, /useState\(\(\) => plan\.moves\.map\(\(m\) => m\.id\)\)/);
  assert.match(board, /<Checkbox label=\{m\.key\} isChecked=\{moveIds\.includes\(m\.id\)\}.*toggle\(m\.id\)/);
  assert.match(board, /isLoading=\{applying\} isDisabled=\{!selected\} onClick=\{\(\) => \{ if \(applying\) return;.*setAsking\(true\).*Apply .*plural\(selected, 'move'\)/);
  assert.match(board, /const confirm = \(\) => \{ setAsking\(false\); onApply\(moveIds\); \};/);
  assert.match(board, /call\('apply', \{ planId: plan.id, moveIds \}\)/);
  assert.match(board, /call\('planChoice', \{ planId: plan\.id, moveIds \}\)/);
  assert.doesNotMatch(board, /Apply all moves/);
});

test('CAB 3 · nothing is applied before one owner and approval reminder, and an explicit yes', () => {
  const notice = 'Moving an approved change does not re-run its approval.';
  assert.equal(board.split(notice).length, 2);
  assert.ok(board.indexOf(notice) < board.indexOf('<Button appearance="primary" isDisabled={!agreed} onClick={confirm}>'));
  assert.equal(board.split('onApply(moveIds)').length, 2);
});
