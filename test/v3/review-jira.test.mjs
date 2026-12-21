import assert from 'node:assert/strict';
import { api, ci, config, context, day, edits, enable, features, fields, from, handlers, item, jira,
  memory, minute, payload, site, start, store, stored, subject, svc, time, to } from './site.mjs';

const source = await import('../../src/backend/source.js');
const { mapping, ciMatcher } = await import('../../src/backend/fields.js');
const remote = await import('../../src/backend/jira.js');
const pinJql = 'status = "Awaiting implementation" ORDER BY created ASC';
const pinned = (i) => { i.fields.status = { name: 'Awaiting implementation' }; };
const response = (status, body) => ({ ok: status === 200, status, text: async () => JSON.stringify(body) });
const rejected = () => response(400, { errorMessages: ['The private filter is no longer available.'] });
const isPin = (q) => !!q?.includes('Awaiting implementation');
function hook(t, who, fn) {
  const client = api[who]();
  t.mock.method(api, who, () => ({ requestJira: (path, opts) =>
    fn(path, opts.body && JSON.parse(opts.body), () => client.requestJira(path, opts)) }));
}

site('F10 · a stale Jira or manual source form cannot clear another administrator’s pin or exclusion', async () => {
  const first = await svc.sourceOptions();
  await enable({ ...config, sourceVersion: first.sourceVersion });
  const a = await svc.sourceOptions();
  const b = await svc.sourceOptions();
  assert.equal(a.sourceVersion, b.sourceVersion);
  assert.equal(typeof a.sourceVersion, 'string');
  const current = { ...config, sourceVersion: a.sourceVersion, pinJql, excludeRestricted: true };
  await enable(current);
  for (const attempt of [
    { ...config, sourceVersion: b.sourceVersion, jql: 'project = OPS' },
    { ...config, sourceVersion: first.sourceVersion, pinJql: '' },
    { mode: 'manual', sourceVersion: b.sourceVersion }, { ...config }, { mode: 'manual' },
  ]) {
    const r = await svc.sourceSave(attempt);
    assert.equal(r.ok, false);
    assert.match(r.error, /changed.*reload/i);
    assert.equal((await store.getSettings()).source.pinJql, pinJql);
    assert.equal((await store.getSettings()).source.excludeRestricted, true);
  }
  const token = (await svc.sourceOptions()).sourceVersion;
  await svc.syncNow();
  assert.equal((await svc.sourceOptions()).sourceVersion, token);
  assert.equal((await svc.sourceSave({ ...config, sourceVersion: token })).ok, true);
  assert.equal((await store.getSettings()).source.pinJql, undefined);
});

site('F10 · a source save completing second cannot retry over a newer mapping', async (t) => {
  const { sourceVersion } = await svc.sourceOptions();
  let nested;
  hook(t, 'asApp', async (path, body, next) => {
    if (body?.jql === 'project = OPS' && !nested) {
      nested = await svc.sourceSave({ ...config, pinJql, sourceVersion });
    }
    return next();
  });
  const stale = await svc.sourceSave({ ...config, jql: 'project = OPS', sourceVersion });
  assert.equal(nested.ok, true);
  assert.equal(stale.ok, false);
  assert.match(stale.error, /changed.*reload/i);
  assert.equal((await store.getSettings()).source.pinJql, pinJql);
});

site('F25 · issue security applies to both OR branches in preview, sync and lookup before the sort', async (t) => {
  const visible = item();
  const left = item('b');
  left.security = true;
  left.securityUsers = ['admin'];
  const right = item('c');
  right.security = true;
  right.securityUsers = ['admin'];
  right.labels = ['patch'];
  const queries = [];
  hook(t, 'asApp', async (path, body, next) => {
    if (body?.jql) queries.push(body.jql);
    return next();
  });
  const jql = 'labels = last-path OR labels = patch ORDER BY created DESC';
  const restricted = { ...config, jql, excludeRestricted: true };
  assert.deepEqual((await svc.sourcePreview(restricted)).sample.map((v) => v.key), [visible.key]);
  await enable(restricted);
  assert.deepEqual((await store.listChanges()).map((c) => c.id), [visible.id]);
  assert.equal((await svc.issueView(subject(right))).sourceHint, 'not-in-jql');
  assert.deepEqual(queries, [
    '(labels = last-path OR labels = patch) AND level IS EMPTY ORDER BY created DESC',
    '(labels = last-path OR labels = patch) AND level IS EMPTY ORDER BY created DESC',
    'id = ' + right.id + ' AND ((labels = last-path OR labels = patch) AND level IS EMPTY)',
  ]);
  assert.equal((await svc.sourceOptions()).current.jql, jql);
  assert.equal((await svc.sourceOptions()).current.excludeRestricted, true);
  assert.equal(remote.sourceJql({ ...restricted, jql: 'summary ~ "ORDER BY" oRder   By Created' }),
    '(summary ~ "ORDER BY") AND level IS EMPTY oRder   By Created');
  assert.equal(remote.sourceJql({ ...config, jql }), jql);
  assert.throws(() => mapping({ ...config, excludeRestricted: 'true' }));
});

site('jira-6 · neither query can consist of an ORDER BY alone, even with no Jira results', async () => {
  for (const value of ['ORDER BY created', '   OrDer\tby status DESC ']) {
    for (const field of ['jql', 'pinJql']) {
      const input = { ...config, [field]: value };
      assert.throws(() => mapping(input), /ORDER BY/);
      assert.equal((await svc.sourcePreview(input)).ok, false);
      assert.equal((await svc.sourceSave(input)).ok, false);
    }
    await assert.rejects(remote.pinMatches(value, ['10001']), /keep-in-place/);
  }
  assert.equal(jira.log.filter((r) => r.path.endsWith('/search/jql')).length, 0);
});

site('F40 · source validation keeps the same field and size limits for preview and save', async () => {
  const labelSource = { ...config, ciField: { id: 'labels', kind: 'labels' },
    ciPrefix: 'x'.repeat(99) + ':', jql: config.jql.padEnd(16000), pinJql: pinJql.padEnd(16000) };
  assert.doesNotThrow(() => mapping(labelSource));
  for (const invalid of [
    { jql: labelSource.jql + ' ' }, { pinJql: labelSource.pinJql + ' ' },
    { ciPrefix: 'x' + labelSource.ciPrefix }, { endField: config.startField },
  ]) {
    const source = { ...labelSource, ...invalid };
    assert.equal((await svc.sourcePreview(source)).ok, false);
    assert.equal((await svc.sourceSave(source)).ok, false);
  }
  assert.equal(jira.log.filter((r) => r.path.endsWith('/search/jql')).length, 0);
});

site('F3 · reserved labels cannot become items under any system or custom label prefix', async () => {
  const matcher = ciMatcher({ cis: ['a', 'rolling', 'pinned'].map((id) => ({ id })) });
  for (const id of ['labels', ci]) {
    const ciField = { id, kind: 'labels' };
    for (const ciPrefix of ['last-', 'LAST-PATH-']) {
      assert.throws(() => mapping({ ...config, ciField, ciPrefix }), /reserved/);
    }
    const legacy = { ...config, ciField, ciPrefix: 'last-path-' };
    assert.deepEqual(matcher.parse(['LaSt-PatH-PiNNed', 'LAST-path-Rolling', 'last-path-a'], legacy),
      { cis: ['a'], unknown: [] });
  }
  await store.setSettings({ ...await store.getSettings(),
    source: { ...config, ciField: { ...fields[3], kind: 'labels' }, ciPrefix: 'last-path-' } });
  assert.match((await svc.sourceOptions()).prefixWarning, /reserved/);
  assert.match((await svc.board()).source.prefixWarning, /reserved/);
});

site('F19 · failed pin lookup on page two preserves the first update and resumes the main search', async (t, advance) => {
  const rows = [item(), item(), item()];
  rows.forEach(pinned);
  await enable({ ...config, pinJql });
  jira.pageSize = 1;
  for (const row of rows) row.fields[ci] = 'b';
  advance(121000);
  let pinPage = 0;
  hook(t, 'asApp', (path, body, next) => {
    if (isPin(body?.jql) && ++pinPage === 2) {
      advance(1700);
      throw Object.assign(new Error('timeout'), { ambiguous: true });
    }
    return next();
  });
  const interim = await source.refreshIfDue();
  assert.equal(interim.continuing, true);
  assert.equal(interim.errors.length, 0);
  assert.match(interim.pinWarning, /keep-in-place search/i);
  assert.deepEqual(stored(rows[2]).cis, ['b']);
  assert.equal(memory.get('settings').sourceCursor.token, '2');
  assert.deepEqual(stored(rows[1]).cis, ['b']);
  assert.equal(stored(rows[1]).searchPinned, true);
  const final = await source.refreshIfDue();
  assert.equal(final.continuing, false);
  assert.equal(final.updated, 3);
  assert.equal(memory.get('settings').sourceCursor, undefined);
  assert.ok(rows.every((row) => stored(row).searchPinned));
});

site('F9 · optional search fails after setup, hourly reads still sync changes and strict checks refuse movement', async (t) => {
  const a = item();
  const b = item('b');
  pinned(a);
  await enable({ ...config, pinJql });
  b.fields[ci] = 'c';
  hook(t, 'asApp', (path, body, next) => isPin(body?.jql) ? rejected() : next());
  const hourly = await svc.scheduledMaintenance();
  assert.match(hourly.pinWarning, /keep-in-place search/i);
  const report = (await store.getSettings()).source.lastSync;
  assert.equal(report.errors.length, 0);
  assert.match(report.pinWarning, /keep-in-place search/i);
  assert.equal(stored(a).searchPinned, true);
  assert.deepEqual(stored(b).cis, ['c']);
  const board = await svc.board();
  assert.match(board.source.lastSync.pinWarning, /keep-in-place search/i);
  assert.doesNotMatch(JSON.stringify(board), /private filter/);
  const panel = await svc.issueView(subject(a));
  assert.equal(panel.searchPinned, true);
  assert.match(panel.warning, /keep-in-place search/i);
  const untracked = jira.createIssue('OPS', 'untracked', []);
  assert.equal((await svc.issueView(subject(untracked))).tracked, false);
  const pack = await features.cabPack(context);
  const cab = [...jira.issues.values()].find((v) => v.key === pack.key);
  for (const result of [
    await handlers.actListCollisions({}),
    await handlers.actExplainChange({ issueKey: a.key }),
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: time(start + day) }),
    await handlers.actCheckWindow({ configurationItems: 'b', start: time(start) }),
    JSON.stringify(cab.description),
  ]) {
    assert.match(result, /keep-in-place search failed/i);
    assert.doesNotMatch(result, /Last Path could not do that|private filter/);
  }
  const skipped = await svc.saveChange(subject(b), { ...payload, cis: ['c'] });
  assert.equal(skipped.committed, false);
  assert.match(skipped.jiraError, /keep-in-place search.*administrator/i);
  await assert.rejects(svc.propose(context), /keep-in-place search.*administrator/i);
  await assert.rejects(source.refreshForPlan(Date.now() + 10000), /keep-in-place search/i);
  assert.equal(edits().length, 0);
});

site('F20 · both simulations use other Jira changes’ rolling labels even while the search is fresh', async () => {
  const both = item('a,b');
  const other = item('b', start + 180 * minute);
  await enable();
  const check = () => handlers.actCheckWindow({ configurationItems: 'c', start: time(start) });
  const move = () => handlers.actWhatIfMove({ issueKey: other.key, newStart: time(start) });
  assert.match(await check(), /Existing outage/);
  const before = await move();
  both.labels.push('last-path-rolling');
  assert.doesNotMatch(await check(), /Existing outage/);
  const after = await move();
  assert.notEqual(before, after);
  assert.match(after, /Outage/);
  assert.ok(after.includes(both.key));
  assert.equal(stored(both).rolling, false, 'MCP simulations should not persist a hypothetical schedule');
});

site('F39 · preview keeps the label and the search as separate signals, including a double pin', async () => {
  const changes = [item(), item(), item(), item()];
  pinned(changes[1]); pinned(changes[3]);
  changes[2].labels.push('last-path-pinned');
  changes[3].labels.push('last-path-pinned');
  const { sample } = await svc.sourcePreview({ ...config, pinJql });
  const result = changes.map((row) => sample.find((entry) => entry.key === row.key));
  assert.deepEqual(result.map(({ labelPinned, searchPinned, pinned }) => [labelPinned, searchPinned, pinned]),
    [[false, false, false], [false, true, true], [true, false, true], [true, true, true]]);
});

site('F9 · discovery reads pins only for an unsynced change and tolerates a missing rule', async (t) => {
  await enable({ ...config, pinJql });
  const row = item();
  pinned(row);
  let attempts = 0;
  hook(t, 'asApp', (path, body, next) => {
    if (isPin(body?.jql) && ++attempts > 1) return rejected();
    return next();
  });
  assert.equal((await svc.issueView(subject(row))).searchPinned, true);
  assert.equal((await svc.issueView(subject(row))).searchPinned, true);
  assert.equal(attempts, 1);
  const discovered = await svc.issueView(subject(item()));
  assert.equal(discovered.tracked, true);
  assert.match([discovered.warning, discovered.sourceWarning].join(' '), /keep-in-place search failed/i);
  assert.equal(attempts, 2);
});

site('F26 · a user direct read without pin labels never authorizes a Jira PUT', async (t) => {
  item(); item('b');
  await enable();
  const plan = await svc.propose(context);
  hook(t, 'asUser', async (path, body, next) => {
    const result = await next();
    if (!path.match(/\/issue\/\d+\?fields=/)) return result;
    const issue = JSON.parse(await result.text());
    delete issue.fields.labels;
    return response(200, issue);
  });
  const applied = await svc.apply(context, plan.id);
  assert.match(applied.failed[0].reason, /confirm the pin label/);
  assert.equal(edits().length, 0);
});

site('F26 · a user without saved filter access can still plan, edit and check a window', async (t) => {
  const a = item();
  item('b');
  await enable({ ...config, pinJql });
  let attempted = 0;
  hook(t, 'asUser', (path, body, next) => {
    if (isPin(body?.jql)) { attempted++; return rejected(); }
    return next();
  });
  const edit = await svc.saveChange(subject(a), { ...payload, time: '02:00', durationMin: 60, cis: ['a'], bufferMin: 45 });
  assert.equal(edit.committed, true);
  const text = await handlers.actWhatIfMove({ issueKey: a.key, newStart: '2027-01-05 05:00' });
  assert.match(text, /^What-if/);
  const plan = await svc.propose(context);
  assert.equal((await svc.apply(context, plan.id)).applied.length, 1);
  assert.equal(attempted, 0);
});

site('review-5 · repeated board reads reuse stored pins, including manual rows outside the import search', async (t) => {
  const a = item();
  a.labels = [];
  await svc.saveChange(subject(a), payload);
  pinned(a);
  item('b');
  await enable({ ...config, pinJql });
  assert.equal(stored(a).searchPinned, true);
  let requests = 0;
  hook(t, 'asApp', (path, body, next) => { if (isPin(body?.jql)) requests++; return next(); });
  await svc.board();
  await svc.board();
  assert.equal(requests, 0);
  const { sourceVersion } = await svc.sourceOptions();
  await enable({ ...config, sourceVersion });
  assert.equal(stored(a).pinned, false);
});

site('F21 · a lost PUT receipt is recovered from dates even if the pin search is offline afterwards', async (t) => {
  item();
  item('b');
  await enable({ ...config, pinJql });
  const plan = await svc.propose(context);
  let sent = false;
  for (const who of ['asApp', 'asUser']) hook(t, who, async (path, body, next) => {
    if (sent && isPin(body?.jql)) return rejected();
    const result = await next();
    if (!sent && body?.fields?.[from] && path.match(/\/issue\/\d+$/)) {
      sent = true;
      throw Object.assign(new Error('lost receipt'), { ambiguous: true });
    }
    return result;
  });
  const result = await svc.apply(context, plan.id);
  assert.equal(sent, true);
  assert.equal(edits().length, 1);
  assert.equal(result.jiraUpdated, 1);
  assert.equal(result.after.collisions, 0);
  const moved = [...jira.issues.values()].find((row) => row.key === plan.moves[0].key);
  assert.equal(stored(moved).start, plan.moves[0].to.start);
});

site('F31 · rolling edits after rollback preserve history, but a later occurrence adopts the label', async (_, advance) => {
  const i = item('a,b');
  await enable();
  await svc.boardMaintenance();
  assert.equal(i.props['last-path'].verdict, 'planned-outage');
  advance(day);
  i.labels.push('last-path-rolling');
  await svc.syncNow();
  await svc.issueView(subject(i));
  await svc.board({ persist: true });
  await svc.boardMaintenance();
  assert.equal(stored(i).rolling, false);
  assert.equal(i.props['last-path'].verdict, 'planned-outage');
  i.fields[from] = time(start + 2 * day);
  i.fields[to] = time(start + 2 * day + 60 * minute);
  await svc.syncNow();
  assert.equal(stored(i).rolling, true);
});

site('F31 · direct save honors the original rollback boundary and re-reads rolling on new dates', async (_, advance) => {
  const i = item('a,b');
  await enable();
  await svc.setBuffer({ minutes: 0 });
  advance(start + 61 * minute - Date.now());
  i.labels.push('last-path-rolling');
  const view = await svc.issueView(subject(i));
  assert.equal(view.rolling, false);
  const saved = await svc.saveChange(subject(i), { ...view.defaults, time: '05:00', cis: ['a', 'b'], jiraVersion: view.jiraVersion });
  assert.equal(saved.committed, true, saved.jiraError);
  assert.equal(saved.rolling, true);
  assert.equal(stored(i).rolling, true);
});

for (const change of ['entered', 'rolling', 'items', 'buffer']) {
  site('F2 · direct destination check catches a neighbour when the JQL index lags on ' + change, async (t) => {
    item();
    item('b');
    const neighbour = item('c', start + 3 * day);
    await enable();
    const plan = await svc.propose(context);
    const destination = plan.moves[0].to;
    if (change === 'rolling' || change === 'items') {
      neighbour.fields[from] = time(destination.start);
      neighbour.fields[to] = time(destination.end);
      await svc.syncNow();
    }
    const next = change === 'rolling' || change === 'items' ? await svc.propose(context) : plan;
    const stale = structuredClone(neighbour);
    if (change === 'rolling') neighbour.labels.push('last-path-rolling');
    else if (change === 'items') neighbour.fields[ci] = 'a,b';
    else {
      const offset = change === 'buffer' ? -70 * minute : 0;
      neighbour.fields[from] = time(destination.start + offset);
      neighbour.fields[to] = time(destination.end + offset);
    }
    hook(t, 'asApp', async (path, body, request) => {
      if (!body?.jql) return request();
      jira.issues.set(neighbour.id, stale);
      try { return await request(); } finally { jira.issues.set(neighbour.id, neighbour); }
    });
    await assert.rejects(svc.apply(context, next.id), /schedule changed in Jira/);
    assert.equal(edits().length, 0);
    assert.ok(await store.getPlan(next.id));
  });
}

site('F2 · 1,000 direct reads take ten batches, include hidden work and reject an incomplete response', async (t) => {
  const rows = Array.from({ length: 1000 }, (_, n) => item('a', start + 120 * n * minute));
  const hidden = rows.at(-1);
  hidden.security = true;
  hidden.securityUsers = [];
  await enable();
  const state = await store.readState();
  const toSlot = { start: start + day, end: start + day + 60 * minute };
  const moves = [{ id: rows[0].id, to: toSlot }];
  const run = () => source.confirmDestinations(state, moves, Date.now() + 12000);
  let reads = 0;
  let incomplete = false;
  hook(t, 'asApp', (path, body, next) => {
    assert.ok(path.endsWith('/issue/bulkfetch'));
    assert.equal(body.issueIdsOrKeys.length, 100);
    assert.ok(body.fields.includes(from) && body.fields.includes(to));
    reads++;
    return incomplete ? response(200, { issues: [] }) : next();
  });
  assert.equal(await run(), undefined);
  assert.equal(reads, 10);
  hidden.fields[from] = time(toSlot.start);
  hidden.fields[to] = time(toSlot.end);
  await assert.rejects(run(), (e) => /schedule changed in Jira/.test(e.message) && !e.message.includes(hidden.key));
  incomplete = true;
  await assert.rejects(run(), /could not confirm all tracked/);
  assert.deepEqual(await source.confirmDestinations(state, moves, Date.now() + 100), { timedOut: true });
  assert.equal(edits().length, 0);
});
