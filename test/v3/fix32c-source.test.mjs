import assert from 'node:assert/strict';
import { site, item, jira, api, svc, config, store, stored, enable, searches, edits,
  ci, from, to, payload, subject, start, time, minute, map, features } from './site.mjs';
const source = await import('../../src/backend/source.js');
const remote = await import('../../src/backend/jira.js');
const { ciMatcher, writeIssue } = await import('../../src/backend/fields.js');

const reply = (status, data) => ({ ok: status === 200, status, text: async () => JSON.stringify(data) });
function hook(t, who, check) {
  const client = api[who]();
  t.mock.method(api, who, () => ({
    requestJira: (path, opts) => check(path, opts?.body && JSON.parse(opts.body), () => client.requestJira(path, opts)),
  }));
}

site('F5 · earlier additions are reconsidered as soon as later pages free slots', async (_, advance) => {
  const old = Array.from({ length: 1000 }, () => item());
  await enable();
  for (const row of old.slice(0, 100)) row.labels = [];
  const incoming = Array.from({ length: 100 }, () => item('b'));
  advance(121000);
  let report = await source.refreshIfDue();
  assert.equal(report.continuing, true);
  assert.equal(report.removed, 0);
  // A final page can retire old rows, but cannot mark the scan complete
  // if candidates skipped early on can now fit. No two-minute wait.
  for (let n = 0; n < 4 && report.continuing; n++) report = await source.refreshIfDue();
  assert.deepEqual([report.tracked, report.partial, report.continuing], [1000, false, false]);
  assert.ok(incoming.every((row) => stored(row)?.cis[0] === 'b'));
  assert.ok(old.slice(0, 100).every((row) => !stored(row)));
  assert.equal((await store.listChanges()).length, 1000);
});

site('F6 · import re-resolves raw Jira names against the new map before the first publication', async () => {
  const row = item('East server');
  await enable();
  const swapped = { ...map, cis: [{ id: 'a', name: 'West server' }, { id: 'b', name: 'East server' }] };
  const text = JSON.stringify(swapped);
  const preview = await features.importPreview(text);
  assert.equal(preview.orphans, 0);
  assert.deepEqual(stored(row).cis, ['a']);
  await features.importApply(text, [], false, 'UTC', preview.previewHash);
  assert.deepEqual(stored(row).cis, ['b']);
  assert.deepEqual((await svc.issueView(subject(row))).change.cis, ['b']);
});

site('F6 · failed Jira re-read leaves the map and its current resolutions together', async (t) => {
  const row = item('East server');
  await enable();
  const text = JSON.stringify({ ...map, cis: [{ id: 'a', name: 'West server' }, { id: 'b', name: 'East server' }] });
  const preview = await features.importPreview(text);
  hook(t, 'asApp', (path, body, next) => path.includes('/issue/') ? reply(503, { errorMessages: ['private'] }) : next());
  await assert.rejects(features.importApply(text, [], false, 'UTC', preview.previewHash), /Jira.*map/);
  assert.deepEqual(stored(row).cis, ['a']);
  assert.deepEqual(await store.getTopology(), map);
});

site('F10 · a competing date edit during the final revision guard blocks the PUT', async () => {
  const row = item();
  await enable();
  const previous = stored(row);
  const moved = { ...previous, start: previous.start + 2 * minute, end: previous.end + 2 * minute };
  await assert.rejects(writeIssue(config, moved, map, {
    previous, settings: await store.getSettings(), datesOnly: true,
    guard() { row.fields[from] = time(start + minute); },
  }), /changed in Jira/);
  assert.equal(edits().length, 0);
  assert.equal(row.fields[from], time(start + minute));
});

site('F10 · a date edit while resolving the keep-in-place rule never gets overwritten', async (t) => {
  const row = item();
  await enable({ ...config, pinJql: 'status = "Awaiting implementation"' });
  let pinChecks = 0;
  hook(t, 'asApp', (path, body, next) => {
    if (body?.jql?.includes('Awaiting implementation') && ++pinChecks === 2) row.fields[to] = time(start + 75 * minute);
    return next();
  });
  const result = await svc.saveChange(subject(row), payload);
  assert.equal(pinChecks, 2);
  assert.equal(result.committed, false);
  assert.match(result.jiraError, /changed in Jira/);
  assert.equal(edits().length, 0);
  assert.equal(row.fields[to], time(start + 75 * minute));
});

site('F10 · a rate-limited PUT does not retry with dates from before the wait', async (t) => {
  const row = item();
  await enable();
  let sent = 0;
  hook(t, 'asUser', (path, body, next) => {
    if (body?.fields?.[from] && ++sent === 1) {
      row.fields[from] = time(start + minute);
      return reply(429, {});
    }
    return next();
  });
  const result = await svc.saveChange(subject(row), payload);
  assert.equal(sent, 1);
  assert.equal(result.committed, false);
  assert.equal(row.fields[from], time(start + minute));
});

site('F10 · boundary of the local Jira transport: a GET does not reserve the following PUT', async (t) => {
  // Exercise the transport alone. There is no server-side precondition
  // in this fixture. A second actor can commit after the last read but
  // before the edit is processed, and a read-back cannot reveal that.
  const row = item();
  const initial = await remote.issueFields(row.id, [from]);
  assert.equal(initial.fields[from], time(start));
  let intervening;
  hook(t, 'asUser', (path, body, next) => {
    if (body?.fields?.[from]) {
      row.fields[from] = time(start + minute);
      intervening = row.fields[from];
    }
    return next();
  });
  await remote.updateFields(row.id, { [from]: time(start + 2 * minute) });
  assert.equal(intervening, time(start + minute));
  assert.equal((await remote.issueFields(row.id, [from])).fields[from], time(start + 2 * minute));
});

site('F11 · a bare asset number shared across workspaces cannot prove a unique map key', async () => {
  const field = { ciField: { kind: 'assets', id: ci } };
  const match = ciMatcher({ cis: [{ id: 'NET-41' }] });
  const bare = (workspace) => ({ id: workspace + ':41', objectId: '41', workspaceId: workspace });
  const one = bare('one');
  const two = bare('two');
  for (const values of [[one, two], [two, one]]) {
    const result = match.parse(values, field);
    assert.deepEqual(result.cis, []);
    assert.ok(result.unknown.length > 0);
  }
  assert.deepEqual(match.parse([one, one], field), { cis: ['NET-41'], unknown: [] });
  const mixed = match.parse([{ ...one, objectKey: 'NET-41' }, two], field);
  assert.deepEqual(mixed.cis, ['NET-41']);
  assert.ok(mixed.unknown.length > 0);
});

site('F11 · a later Assets page revokes both bare guesses, including in the sidebar and preflight', async () => {
  jira.fields[2].schema = { custom: 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype' };
  const assets = { ...config, ciField: { id: ci, name: 'Equipment', kind: 'assets' } };
  await store.commitMap({ cis: [{ id: 'NET-41' }], groups: [],
    services: [{ id: 's', name: 'Network', structure: 'ci:NET-41' }] }, { tz: 'UTC' }, []);
  const refs = (workspaceId) => [{ workspaceId, id: workspaceId + ':41', objectId: '41' }];
  const first = item(refs('private-space-one'));
  const second = item(refs('private-space-two'));
  jira.pageSize = 1;
  const preview = await svc.sourcePreview(assets);
  assert.ok(preview.sample.every((row) => row.cis.length === 0 && row.unknown.length === 1));
  const report = await enable(assets);
  assert.equal(report.unknownCount, 2);
  const revision = await store.getRevision();
  assert.equal((await svc.syncNow()).sync.updated, 0);
  assert.equal(await store.getRevision(), revision);
  const board = await svc.board();
  assert.equal(board.totals.unchecked, 2);
  for (const row of [first, second]) {
    assert.deepEqual(stored(row).cis, ['(Assets object 41)']);
    const view = await svc.issueView(subject(row));
    assert.equal(view.status, 'unchecked');
    assert.doesNotMatch(JSON.stringify([preview, report, view, board]), /private-space|assetRefs/);
  }
  const state = await store.readState();
  const moves = [{ id: first.id, to: { start, end: start + 60 * minute } }];
  await source.confirmDestinations(state, moves, Date.now() + 10000);
  second.fields[ci] = refs('private-space-one');
  await assert.rejects(source.confirmDestinations(state, moves, Date.now() + 10000), /schedule changed/);
  await svc.syncNow();
  assert.deepEqual(stored(first).cis, ['NET-41']);
  assert.deepEqual(stored(second).cis, ['NET-41']);
  const third = item(refs('private-space-three'));
  assert.equal((await svc.issueView(subject(third))).status, 'unchecked');
  assert.equal((await svc.board()).totals.unchecked, 3);
  const moved = JSON.stringify({ ...state.topology, cis: [{ id: 'new' }, ...state.topology.cis] });
  const reviewed = await features.importPreview(moved);
  assert.equal(reviewed.orphans, 3);
  await features.importApply(moved, [], true, 'UTC', reviewed.previewHash);
  assert.equal((await svc.issueView(subject(second))).status, 'unchecked');
  assert.equal((await svc.board()).totals.unchecked, 3);
});

site('F11 · private Assets evidence stays compact even with long map keys', async () => {
  const names = Array.from({ length: 1500 }, (_, index) => ({ id: 'N'.repeat(90) + '-' + index }));
  const topology = { cis: names, groups: [], services: [{ id: 's', name: 'Fleet', structure: 'ci:' + names[0].id }] };
  await store.commitMap(topology, { tz: 'UTC' });
  jira.fields[2].schema = { custom: 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype' };
  const row = item(names.map((_, n) => ({ objectId: String(n), id: 'space:' + n })));
  const report = await enable({ ...config, ciField: { id: ci, name: 'Fleet', kind: 'assets' } });
  assert.deepEqual([report.tracked, report.unknownCount], [1, 0]);
  assert.deepEqual(stored(row).cis, names.map((x) => x.id));
  assert.ok(Buffer.byteLength(JSON.stringify(stored(row))) < 240 * 1024);
});

site('F13 · malformed or contradictory pagination never authorizes retirement', async (t) => {
  const row = item();
  await enable();
  let invalid;
  hook(t, 'asApp', (path, body, next) => path.endsWith('/search/jql') ? reply(200, { issues: [], ...invalid }) : next());
  for (invalid of [
    { isLast: 'false', nextPageToken: 'later' }, { isLast: 1, nextPageToken: 'later' },
    { isLast: true, nextPageToken: 'later' }, { isLast: false, nextPageToken: ' ' },
  ]) {
    const result = await svc.syncNow();
    assert.equal(result.ok, false);
    assert.equal(result.sync.removed, 0);
    assert.ok(stored(row));
  }
});

site('F19 · a committed source survives a visibility outage without disclosing its receipt', async () => {
  const row = item('private-item');
  const old = (await svc.sourceOptions()).sourceVersion;
  jira.bulkFails = true;
  const result = await svc.sourceSave({ ...config, sourceVersion: old });
  assert.equal(result.ok, true);
  assert.deepEqual([result.sync.partial, result.sync.countsUnavailable, result.sync.errors], [true, true, []]);
  assert.ok(!JSON.stringify(result).includes(row.key));
  assert.ok(!JSON.stringify(result).includes('private-item'));
  const { current, sourceVersion } = await svc.sourceOptions();
  assert.notEqual(sourceVersion, old);
  assert.equal(current.mode, 'jira');
  assert.equal(current.lastSync.countsUnavailable, true);
  assert.deepEqual(current.lastSync.errors, []);
  assert.equal(stored(row).origin, 'jira');
});

site('F25 · connecting 51 single-item pages completes without a source cursor', async () => {
  jira.pageSize = 1;
  for (let n = 0; n < 51; n++) item();
  const sync = await enable();
  assert.equal(searches().length, 51);
  assert.deepEqual([sync.matched, sync.tracked, sync.partial], [51, 51, false]);
  assert.equal((await store.getSettings()).sourceCursor, undefined);
});

site('F26 · preview and save reject a disappeared date or retyped item field before searching', async () => {
  item();
  const [startField] = jira.fields.splice(0, 1);
  for (const request of [svc.sourcePreview, svc.sourceSave]) assert.equal((await request(config)).ok, false);
  jira.fields.unshift(startField);
  jira.fields[2].schema = jira.fields[5].schema;
  for (const request of [svc.sourcePreview, svc.sourceSave]) assert.equal((await request(config)).ok, false);
  assert.equal(searches().length, 0);
});

site('F27 · one hourly trigger drains 300 edits through bounded publications', async () => {
  const rows = Array.from({ length: 300 }, () => item());
  await enable();
  for (const row of rows) row.fields[ci] = 'b';
  const was = searches().length;
  await svc.scheduledMaintenance();
  assert.equal(searches().length - was, 3);
  assert.ok(rows.every((row) => stored(row).cis[0] === 'b'));
  const settings = await store.getSettings();
  assert.equal(settings.sourceCursor, undefined);
  assert.deepEqual([settings.source.lastSync.continuing, settings.source.lastSync.updated], [false, 300]);
});

site('F27 · a slow next batch keeps the last durable cursor and resumes without dropping rows', async (t, advance) => {
  const rows = Array.from({ length: 200 }, () => item());
  await enable();
  for (const row of rows) row.fields[ci] = 'b';
  let slow = true;
  hook(t, 'asApp', (path, body, next) => {
    if (slow && body?.nextPageToken === '100') {
      advance(13000);
      slow = false;
    }
    return next();
  });
  const first = await source.refreshIfDue({ scheduled: true });
  assert.ok(first.continuing && first.partial);
  assert.equal((await store.getSettings()).sourceCursor.token, '100');
  assert.equal((await store.listChanges()).length, 200);
  const resumed = await source.refreshIfDue();
  assert.deepEqual([resumed.continuing, resumed.updated], [false, 200]);
  assert.ok(rows.every((row) => stored(row).cis[0] === 'b'));
});

site('F31 · pinned manual and imported work cannot be moved using stale index results', async (t) => {
  const manual = item();
  manual.labels = [];
  await svc.saveChange(subject(manual), payload);
  const linked = item();
  await enable({ ...config, pinJql: 'status = "Awaiting implementation" OR labels = requires-review' });
  manual.fields.status = { name: 'Awaiting implementation' };
  linked.labels.push('requires-review'); // Neither the CI nor a Last Path reserved label.
  let checks = 0;
  hook(t, 'asApp', (path, body, next) => {
    if (body?.jql?.includes('Awaiting implementation')) {
      checks++;
      if (!body.reconcileIssues) return reply(200, { issues: [], isLast: true });
      assert.deepEqual(body.reconcileIssues, [Number((/id = (\d+)/.exec(body.jql))[1])]);
    }
    return next();
  });
  for (const row of [manual, linked]) {
    const result = await svc.saveChange(subject(row), { ...payload, time: '05:00' });
    assert.equal(result.committed, false);
    assert.match(result.jiraError, /keep-in-place/);
  }
  assert.equal(checks, 2);
  assert.equal(edits().length, 0);
});

site('F31 · every pin page reconciles only its own ids, in groups of at most 50', async (t) => {
  const ids = Array.from({ length: 108 }, () => item().id);
  jira.pageSize = 25;
  const chunks = [];
  hook(t, 'asApp', (path, body, next) => {
    if (body?.jql) chunks.push(body.reconcileIssues);
    return next();
  });
  assert.deepEqual(await remote.pinMatches('labels = last-path', ids), new Set(ids));
  assert.deepEqual(chunks, [ids.slice(0, 50), ids.slice(0, 50), ids.slice(50, 100), ids.slice(50, 100),
    ids.slice(100)].map((chunk) => chunk.map(Number)));
});

for (const mode of ['manual', 'jira']) {
  site('F31 · a rule field updated while checking a ' + mode + ' move invalidates that check', async (t) => {
    const row = item();
    row.fields.updated = time(start);
    if (mode === 'manual') {
      row.labels = [];
      await svc.saveChange(subject(row), payload);
    }
    await enable({ ...config, pinJql: 'issuetype = Frozen' });
    let checks = 0;
    hook(t, 'asApp', async (path, body, next) => {
      const result = await next();
      if (body?.jql?.includes('Frozen') && ++checks === (mode === 'manual' ? 1 : 2)) {
        row.fields.issuetype = { name: 'Frozen' };
        row.fields.updated = time(start + minute);
      }
      return result;
    });
    const result = await svc.saveChange(subject(row), { ...payload, time: '05:00' });
    assert.equal(result.committed, false);
    assert.match(result.jiraError, /changed in Jira/);
    assert.equal(edits().length, 0);
    assert.equal(stored(row).start, mode === 'manual' ? start + 120 * minute : start);
  });
}
