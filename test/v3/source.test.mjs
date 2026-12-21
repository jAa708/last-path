import assert from 'node:assert/strict';

import { site, item, enable, map, jira, memory, store, svc, handlers, fields, from, to, ci, config, time, minute,
  start, searches, subject, stored, payload, api, context } from './site.mjs';
const { discover, ciMatcher, changeJql, fallbackJql } = await import('../../src/backend/fields.js');

for (const method of ['sourceOptions', 'sourcePreview', 'sourceSave', 'syncNow', 'windowsSave', 'windowsGet', 'setBuffer']) {
  site(method + ' enforces administrator membership inside the resolver', async () => {
    jira.users.admin.admin = false;
    const r = await handlers.adminHandler[method]({ payload: config });
    assert.equal(r.ok, false);
    assert.match(r.error, /administrators/);
    assert.equal(jira.log.length, 1);
    assert.equal(jira.log[0].who, 'admin');
  });
}

site('discovery prefers complete planned dates and hardware and projects the current source', async () => {
  const { data } = await handlers.adminHandler.sourceOptions({});
  assert.equal(data.current.mode, 'manual');
  assert.equal(data.current.lastSync, null);
  assert.deepEqual(data.projects, [{ key: 'OPS', name: 'Operations' }]);
  assert.deepEqual(data.suggested, { startField: config.startField, endField: config.endField, ciField: config.ciField, ciPrefix: '', jql: changeJql });
  assert.deepEqual(data.ciFields.map((f) => f.kind), ['text', 'labels', 'components', 'options', 'options']);
});

site('legacy pair beats incomplete planned pair, fallback labels are namespaced', async () => {
  const old = [{ ...fields[0], id: 'customfield_501', name: 'Change start date' }, { ...fields[1], name: 'Change completion date' }];
  const { suggested: s } = discover([fields[0], ...old, fields[3]]);
  assert.deepEqual([s.startField.id, s.endField.id, s.ciField.id, s.ciPrefix, s.jql], ['customfield_501', to, 'labels', 'ci:', fallbackJql]);
  assert.equal(discover([...old, ...fields]).suggested.startField.id, from);
});

site('discovery recognizes the Assets custom type and excludes date-only, service entities and textarea fields', async () => {
  const types = ['date', 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype', 'service-entity', 'textarea'];
  const d = discover(types.map((custom, i) => ({ id: 'customfield_' + i, name: 'Affected hardware', schema: { type: 'string', custom } })));
  assert.deepEqual(d.ciFields, [{ id: 'customfield_1', name: 'Affected hardware', kind: 'assets' }]);
  assert.deepEqual([d.datetimeFields, d.suggested.ciField], [[], null]);
});

for (const [name, values] of Object.entries({
  'empty JQL': { jql: '  ' }, 'missing start': { startField: null }, 'same date': { endField: config.startField },
  'unknown field': { ciField: { id: 'customfield_1234', kind: 'text' } }, 'wrong field type': { startField: config.ciField },
  'unsupported mode': { mode: 'other' }, 'invalid prefix': { ciPrefix: 'x y' },
})) {
  site('sourceSave rejects ' + name + ' before schedule changes', async () => {
    const r = await svc.sourceSave({ ...config, ...values });
    assert.equal(r.ok, false);
    assert.ok(r.error);
    assert.equal((await store.getSettings()).source.mode, 'manual');
    assert.equal(searches().length, 0);
  });
}

site('preview uses app search in pages, caps the sample, never writes and never reads edit metadata', async () => {
  jira.pageSize = 4;
  for (let n = 0; n < 13; n++) item();
  const before = structuredClone(memory);
  const { data } = await handlers.adminHandler.sourcePreview({ payload: config });
  assert.deepEqual([data.ok, data.count, data.overCap, data.sample.length], [true, 13, false, 10]);
  assert.deepEqual(data.sample[0].cis, ['a']);
  assert.deepEqual(memory, before);
  assert.equal(searches().length, 4);
  assert.ok(searches().every((x) => x.who === 'app'));
  assert.ok(!jira.log.some((x) => x.path.includes('editmeta') || x.method === 'PUT'));
});

site('empty JQL result is successful and distinct from a Jira error', async () => {
  const r = await svc.sourcePreview(config);
  assert.deepEqual([r.ok, r.count, r.sample, r.overCap], [true, 0, [], false]);
  const bad = await svc.sourcePreview({ ...config, jql: 'not valid JQL' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /JQL/);
  assert.equal((await enable()).matched, 0);
  assert.equal((await svc.board()).source.mode, 'jira');
});

site('bad dates, absent dates and refused dates have distinct counts and sample problems', async () => {
  item().fields[from] = null;
  delete item().fields[to];
  item('a', start, -5);
  item('b', start, 0);
  item().fields[from] = '2027-02-30T01:00:00+0000';
  item().fields.resolution = { name: 'Withdrawn' };
  const result = await svc.sourcePreview(config);
  assert.deepEqual(result.skipped, { noDates: 2, badDates: 3, declined: 1, overCap: 0 });
  assert.equal(result.sample.filter((i) => i.problem).length, 6);
  assert.deepEqual((await enable()).skipped, result.skipped);
  assert.equal((await store.listChanges()).length, 0);
});

site('Jira offsets and milliseconds round trip independently of the server time zone', async () => {
  const i = item();
  i.fields[from] = '2027-01-04T21:00:00.125-0500';
  await enable();
  assert.equal(stored(i).start, start + 125);
});

site('text fields handle names with spaces, case, all separators, duplicate ids and unknown values', async () => {
  const i = item('EAST server; b\nA, backup\twest SERVER alien');
  const p = await svc.sourcePreview(config);
  assert.deepEqual(p.sample[0].cis, ['a', 'b', 'c']);
  assert.deepEqual(p.sample[0].unknown, ['alien']);
  const r = await enable();
  assert.deepEqual(r.unknownCis, [{ key: i.key, values: ['alien'] }]);
  assert.deepEqual(stored(i).cis, ['a', 'b', 'c', 'alien']);
  assert.deepEqual((await svc.issueView(subject(i))).change.unknownCis, ['alien']);
});

site('ambiguous names remain unknown and a matching id outranks a name', () => {
  const match = ciMatcher({ cis: [...map.cis, { id: 'd', name: 'Backup' }, { id: 'f', name: 'A' }] });
  assert.equal(match.resolve('BACKUP'), null);
  assert.equal(match.resolve('A'), 'a');
});

for (const [kind, id, prefix, raw, expected] of [
  ['labels', 'labels', 'ci:', ['last-path', 'ci:A', 'CI:b', 'C'], ['a', 'b']],
  ['labels', 'labels', '', ['last-path', 'A', 'B'], null],
  ['components', 'components', '', [{ name: 'East Server' }, { name: 'B' }], ['a', 'b']],
  ['options', 'customfield_104', '', [{ value: 'West SERVER' }, { value: 'Backup' }], ['b', 'c']],
  ['options', 'customfield_105', '', { value: 'West server' }, ['b']],
]) {
  site('sync parses ' + id + ' with prefix "' + prefix + '"', async () => {
    const i = item();
    if (id === 'labels') i.labels = raw;
    else i.fields[id] = raw;
    const source = { ...config, ciField: { id, kind }, ciPrefix: prefix };
    if (kind === 'labels' && !prefix) {
      assert.match((await svc.sourceSave(source)).error, /prefix/);
      assert.equal(stored(i), undefined);
      return;
    }
    await enable(source);
    assert.deepEqual(stored(i).cis, expected);
  });
}

site('blank CI field can never turn into an all-clear verdict', async () => {
  const i = item(null);
  await enable();
  assert.equal((await svc.issueView(subject(i))).status, 'unchecked');
});

site('only 20 items are listed but every unmatched issue counts', async () => {
  for (let n = 0; n < 23; n++) item('unknown1 unknown2');
  const r = await enable();
  assert.equal(r.unknownCount, 23);
  assert.equal(r.unknownCis.length, 20);
});

site('issue security redacts samples, sync receipts, setup, board, and maintenance', async (_, advance) => {
  const secret = item('private-value');
  secret.security = true;
  secret.securityUsers = [];
  const results = [await svc.sourcePreview(config), await enable(), await svc.sourceOptions(), await svc.board(), await handlers.adminHandler.setup({})];
  advance(121000);
  results.push(await svc.boardMaintenance());
  for (const r of results) {
    assert.ok(!JSON.stringify(r).includes(secret.key));
    assert.ok(!JSON.stringify(r).includes('private-value'));
  }
  assert.equal(results[3].hiddenCount, 1);
});

site('sync handles more than the cap, bounds every KVS value, and preserves a manual slot', async () => {
  const m = item();
  m.labels = [];
  await svc.saveChange(subject(m), payload);
  for (let n = 0; n < 1200; n++) item('a', start + n * minute);
  const preview = await svc.sourcePreview(config);
  assert.deepEqual([preview.count, preview.overCap, preview.skipped.overCap], [1200, true, 201]);
  const r = await enable();
  assert.deepEqual([r.matched, r.tracked, r.skipped.overCap, r.partial], [1200, 999, 201, true]);
  assert.equal((await store.listChanges()).length, store.MAX_CHANGES);
  assert.equal(stored(m).origin, 'manual');
  for (const v of memory.values()) assert.ok(Buffer.byteLength(JSON.stringify(v)) < 240 * 1024);
  const b = await handlers.uiHandler.board({ context });
  assert.equal(b.data.changes.length, store.MAX_CHANGES);
  assert.ok(Buffer.byteLength(JSON.stringify(b)) < 5000000);
});

site('unchanged sync preserves revision, external move updates one row and invalidates the plan', async () => {
  const i = item();
  item('b');
  await enable();
  const plan = await svc.propose(context);
  const rev = await store.getRevision();
  assert.equal((await svc.syncNow()).sync.updated, 0);
  assert.equal(await store.getRevision(), rev);
  i.fields[from] = time(start + 5 * minute);
  i.key = 'OPS-999';
  const r = await svc.syncNow();
  assert.equal(r.sync.updated, 1);
  assert.deepEqual([stored(i).start, stored(i).key], [start + 5 * minute, 'OPS-999']);
  await assert.rejects(svc.apply(context, plan.id), /schedule changed in Jira since this plan; plan again/);
});

for (const [index, value] of ['Declined', 'CANCELLED', 'Rejected', 'Withdrawn', 'Abandoned', 'Canceled'].entries()) {
  site('status or resolution ' + value + ' retires a tracked Jira change and queues cleanup', async () => {
    const i = item();
    await enable();
    i.fields[index % 2 ? 'status' : 'resolution'] = { name: value };
    const { sync } = await svc.syncNow();
    assert.deepEqual([sync.skipped.declined, sync.removed, stored(i)], [1, 1, undefined]);
    assert.ok(memory.has('cleanup:' + i.id));
  });
}

site('dropping the last JQL hit leaves unrelated manual work untouched', async () => {
  const i = item();
  const m = item();
  m.labels = [];
  await enable();
  await svc.saveChange(subject(m), payload);
  i.labels = [];
  assert.equal((await svc.syncNow()).sync.removed, 1);
  assert.equal(stored(i), undefined);
  assert.equal(stored(m).origin, 'manual');
});

site('manual mode keeps the former Jira row and disables automatic searches', async (_, advance) => {
  const i = item();
  await enable();
  const r = await svc.sourceSave({ mode: 'manual', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(r.ok, true);
  assert.equal(stored(i).origin, 'manual');
  advance(121000);
  const b = await svc.board();
  assert.equal(b.source.mode, 'manual');
  assert.equal(searches().length, 1);
});

site('a rejected replacement query does not replace the active source or remove any row', async () => {
  const i = item();
  await enable();
  const failed = await svc.sourceSave({ ...config, jql: 'bad query', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(failed.ok, false);
  assert.equal((await store.getSettings()).source.jql, config.jql);
  assert.ok(stored(i));
});

site('a failed second page is not interpreted as a deletion', async (t) => {
  const i = item();
  item('b');
  await enable();
  jira.pageSize = 1;
  const original = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (path.endsWith('/search/jql') && JSON.parse(options.body).nextPageToken) throw new Error('network down');
    return original.requestJira(path, options);
  } }));
  const r = await svc.syncNow();
  assert.equal(r.ok, false);
  assert.equal(r.sync.partial, true);
  assert.ok(stored(i));
});

site('concurrent syncs serialize and do not duplicate rows or count two updates', async () => {
  const i = item();
  await enable();
  i.fields[ci] = 'b';
  const a = await Promise.all([svc.syncNow(), svc.syncNow()]);
  assert.ok(a.every((r) => r.ok));
  assert.equal(a[0].sync.updated + a[1].sync.updated, 1);
  assert.equal((await store.listChanges()).length, 1);
});

site('board and maintenance continue short pages without deleting unseen rows', async (_, advance) => {
  const i = item();
  for (let n = 0; n < 14; n++) item();
  await enable();
  jira.pageSize = 1;
  i.fields[ci] = 'b';
  advance(121000);
  const initial = await svc.board();
  assert.equal(initial.source.lastSync.partial, true);
  assert.ok(stored(i));
  const r = await svc.boardMaintenance();
  assert.equal(r.sourceSync.partial, false);
  assert.equal(r.sourceSync.matched, 15);
  assert.deepEqual(stored(i).cis, ['b']);
});

for (const [label, read] of [
  ['board', () => handlers.uiHandler.board({ context })],
  ['maintenance', () => svc.boardMaintenance()],
  ['list', () => handlers.actListCollisions({})],
  ['explain', (i) => handlers.actExplainChange({ issueKey: i.key })],
  ['what-if', (i) => handlers.actWhatIfMove({ issueKey: i.key, newStart: time(start) })],
  ['check', () => handlers.actCheckWindow({ configurationItems: 'b', start: time(start) })],
  ['proposal', () => svc.propose(context)],
]) {
  site(label + ' syncs only once the last successful refresh is older than two minutes', async (_, advance) => {
    const i = item();
    await enable();
    advance(120000);
    await read(i);
    assert.equal(searches().length, 1);
    i.fields[ci] = 'b';
    advance(1);
    await read(i);
    assert.equal(searches().length, 2);
    assert.deepEqual(stored(i).cis, ['b']);
  });
}

site('panel reports missing dates separately from non-members and identifies source fields', async () => {
  const missing = item();
  delete missing.fields[to];
  const external = item();
  external.labels = [];
  const i = item();
  await enable();
  assert.equal((await svc.issueView(subject(missing))).sourceHint, 'missing-dates');
  assert.equal((await svc.issueView(subject(external))).sourceHint, 'not-in-jql');
  const v = await svc.issueView(subject(i));
  assert.deepEqual(v.fromFields, { start: 'Planned start', end: 'Planned end', ci: 'Affected hardware' });
  assert.equal(v.origin, 'jira');
  const b = await svc.board();
  assert.deepEqual(b.source.fields, v.fromFields);
  assert.deepEqual(b.limits, { maxChanges: 1000 });
  assert.equal(b.changes[0].origin, 'jira');
});

site('a literal Jira key in the query is hidden from board viewers without browse access', async () => {
  const hidden = item();
  hidden.security = true;
  await enable({ ...config, jql: 'key = ' + hidden.key });
  const board = await svc.board();
  assert.ok(!JSON.stringify(board).includes(hidden.key));
  assert.equal(board.source.jql, 'key = [restricted]');
});

site('an admin with Browse but no Create can still choose a source project', async () => {
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  assert.equal((await svc.sourceOptions()).projects[0].key, 'OPS');
  assert.deepEqual(await svc.projects(), []);
});

site('late page retains the previous page and continuation resumes from its token', async (t, advance) => {
  const first = item();
  const last = item();
  await enable();
  first.fields[ci] = last.fields[ci] = 'b';
  jira.pageSize = 1;
  advance(121000);
  let slow = true;
  const original = api.asApp();
  t.mock.method(api, 'asApp', () => ({ requestJira: async (path, options) => {
    if (slow && path.endsWith('/search/jql') && JSON.parse(options.body).nextPageToken) {
      slow = false;
      throw Object.assign(new Error('slow page'), { ambiguous: true });
    }
    return original.requestJira(path, options);
  } }));
  assert.equal((await svc.board()).source.lastSync.partial, true);
  assert.deepEqual([stored(first).cis, stored(last).cis], [['a'], ['b']]);
  assert.equal(memory.get('settings').sourceCursor.token, '1');
  const second = await svc.board();
  assert.deepEqual([second.source.lastSync.partial, second.source.lastSync.updated], [false, 2]);
  assert.equal(memory.get('settings').sourceCursor, undefined);
});

site('a schedule revision between pages restarts a full search instead of retiring unseen changes', async (_, advance) => {
  const edits = Array.from({ length: 14 }, () => item());
  await enable();
  advance(121000);
  jira.pageSize = 1;
  await svc.board();
  await svc.setBuffer({ minutes: 7 });
  jira.pageSize = 100;
  edits.at(-1).fields[ci] = 'c';
  const next = await svc.board();
  assert.equal(next.changes.length, 14);
  assert.deepEqual(stored(edits.at(-1)).cis, ['c']);
});

site('large automatic additions and removals continue in bounded batches', async (_, advance) => {
  await enable();
  const rows = Array.from({ length: 205 }, (_, i) => item('a', start + i * minute));
  advance(121000);
  for (const n of [100, 200, 205]) {
    const b = await svc.board({ facts: false });
    assert.deepEqual([b.source.lastSync.added, b.source.lastSync.tracked, b.source.lastSync.partial], [n, n, n !== 205]);
  }
  for (const row of rows) row.labels = [];
  advance(121000);
  const before = searches().length;
  for (const n of [100, 200, 205]) {
    const b = await svc.board({ facts: false });
    assert.deepEqual([b.source.lastSync.removed, b.source.lastSync.tracked, b.source.lastSync.partial], [n, 205 - n, n !== 205]);
  }
  assert.equal(searches().length, before + 1);
});
