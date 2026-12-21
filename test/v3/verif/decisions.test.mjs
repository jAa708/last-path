import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { kvs } from '../../backend/fakes/forge-kvs.mjs';
import { api, ci, config, context, day, edits, enable, features, fields, from, handlers, item, jira, map,
  memory, minute, payload, site, start, store, stored, subject, svc, time, to } from '../site.mjs';
import { moveNotice, previewLine, syncLine, syncTone } from '../../../src/frontend/forms.js';

const seed = () => svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
const native = () => { jira.createFields = fields.map((field) => ({ ...field, fieldId: field.id })); };
function observe(t, callback) {
  for (const type of ['asApp', 'asUser']) {
    const who = api[type]();
    t.mock.method(api, type, () => ({
      requestJira: (path, options) => callback(type, path, options, () => who.requestJira(path, options)),
    }));
  }
}

site('1 · a newer sync cannot turn the open editor into a lost update', async () => {
  const i = item('East server');
  await enable();
  const view = await svc.issueView(subject(i));
  i.fields[ci] = 'EAST SERVER';
  await svc.syncNow();
  const result = await svc.saveChange(subject(i), { ...payload, jiraVersion: view.jiraVersion });
  assert.equal(result.committed, false);
  assert.match(result.jiraError, /changed in Jira/);
  assert.equal(edits().length, 0);
  assert.equal(i.fields[ci], 'EAST SERVER');
});

site('1, 11 · duration only writes end and rollback only mirrors verdicts as the app', async (t) => {
  const i = item('East server, Outside', start + 41500);
  await enable();
  const view = await svc.issueView(subject(i));
  const writes = [];
  observe(t, (identity, path, options, next) => {
    if (options.method === 'PUT') writes.push({ identity, path, fields: JSON.parse(options.body).fields });
    return next();
  });
  const input = { ...view.defaults, cis: ['a'], bufferMin: 13, jiraVersion: view.jiraVersion };
  const local = await svc.saveChange(subject(i), input);
  assert.equal(local.bufferOverride, 13);
  assert.deepEqual(writes, [{ identity: 'asApp', path: '/rest/api/3/issue/' + i.id + '/properties/last-path', fields: undefined }]);
  const edited = await svc.saveChange(subject(i), { ...input, durationMin: 90 });
  assert.equal(edited.jiraUpdated, true);
  const changes = writes.filter((w) => w.fields);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].identity, 'asUser');
  assert.deepEqual(Object.keys(changes[0].fields), [to]);
  assert.equal(Date.parse(i.fields[to]), start + 41500 + 90 * minute);
  assert.equal(i.fields[ci], 'East server, Outside');
});

site('3 · editing a text field preserves unknown tokens and existing mixed-case names', async () => {
  const i = item('EAST  server; mystery-box-7  unlisted, West server');
  await enable();
  i.blocked = [from, to];
  const view = await svc.issueView(subject(i));
  const result = await svc.saveChange(subject(i), { ...view.defaults, cis: ['a', 'c'] });
  assert.equal(result.jiraUpdated, true, result.jiraError);
  assert.equal(i.fields[ci], 'EAST  server, mystery-box-7  unlisted, Backup');
  assert.deepEqual(result.change.unknownCis, ['mystery-box-7', 'unlisted']);
  assert.equal(result.status, 'unchecked');
});

for (const [n, attr] of [[4, 'name'], [5, 'value']]) {
  site('3 · unknown ' + fields[n].name + ' survive selecting another known item', async () => {
    const key = fields[n].id;
    const i = item();
    const [a, other, b] = ['East server', 'Outside', 'West server'].map((name, index) => ({ id: String(index + 7), [attr]: name }));
    i.fields[key] = [a, other];
    i.editFields = { [key]: { allowedValues: [a, other, b], schema: { type: 'array' } } };
    await enable({ ...config, ciField: fields[n] });
    const result = await svc.saveChange(subject(i), payload);
    assert.equal(result.jiraUpdated, true, result.jiraError);
    assert.deepEqual(i.fields[key], [other, b]);
    assert.deepEqual(result.change.unknownCis, ['Outside']);
  });
}

site('3 · only mapped prefixed labels change and a required marker cannot be removed', async () => {
  const i = item();
  i.labels.push('ci:a', 'CI:other', 'ci:', 'city-dc', 'xci:b', 'urgent');
  const source = { ...config, ciField: fields[3], ciPrefix: 'ci:' };
  await enable(source);
  assert.equal((await svc.saveChange(subject(i), payload)).committed, true);
  assert.deepEqual(i.labels, ['last-path', 'CI:other', 'ci:', 'city-dc', 'xci:b', 'urgent', 'ci:b']);
  await enable({ ...source, jql: 'labels = ci:b', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  const result = await svc.saveChange(subject(i), { ...payload, cis: ['a'] });
  assert.match(result.jiraError, /part of the Jira search/);
  assert.ok(i.labels.includes('ci:b'));
});

site('4 · adding a Jira change after proposing stops apply before the first write', async () => {
  item(); item('b');
  await enable();
  const plan = await svc.propose(context);
  const added = item('a', plan.moves[0].to.start);
  await assert.rejects(svc.apply(context, plan.id), { message: 'The schedule changed in Jira since this plan; plan again.' });
  assert.equal(edits().length, 0);
  assert.ok(stored(added));
});

site('4 · an unavailable search never permits apply from a partial schedule', async () => {
  item(); item('b');
  await enable();
  const plan = await svc.propose(context);
  jira.searchError = 'Search unavailable';
  await assert.rejects(svc.apply(context, plan.id), /confirm the whole schedule/);
  assert.equal(edits().length, 0);
});

site('6 · read resolvers never advance a native Jira demo, including for an administrator', async (_, advance) => {
  native();
  await seed();
  const [row] = await store.listChanges();
  advance(5 * day);
  await svc.setup();
  await svc.board({ persist: true });
  await svc.issueView(subject(row), { persist: true });
  await handlers.actProposeReslot({}, { principal: context });
  assert.equal(edits().length, 0);
  await svc.demoMaintenance();
  assert.equal(edits().length, 25);
  assert.ok(edits().every((r) => r.who === 'app'));
});

site('6 · a definitive refusal on Create retries only without optional fields', async (t) => {
  native();
  observe(t, (identity, path, options, next) => {
    if (path.endsWith('/issue/bulk') && JSON.parse(options.body).issueUpdates[0].fields[from]) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ errors: { [from]: 'Cannot be set' } }) };
    }
    return next();
  });
  await seed();
  assert.equal(jira.issues.size, 25);
  const s = (await svc.setup()).settings;
  assert.match(s.demoWarning, /Last Path times/);
  assert.equal(s.source.mode, 'manual');
  assert.equal((await svc.board()).changes.length, 25);
  assert.equal((await svc.removeDemo({ deleteIssues: false })).done, true);
});

site('6, 7 · a failed rollover stays local until next week and restores the entire team setup on removal', async (_, advance) => {
  await features.importApply(JSON.stringify(map), [], true, 'UTC');
  const previous = await store.getTopology();
  const freeze = { id: 'f-1', name: 'Freeze', start, end: start + 33 * minute + 13000 };
  const rule = { id: 'r-1', name: 'Night', weekday: 2, start: '02:00', end: '05:00' };
  await svc.windowsSave({ ...(await svc.windowsGet()), rules: [rule], freezes: [freeze] });
  await svc.setBuffer({ minutes: 53 });
  const team = item('a', start + 24 * day);
  await enable();
  native();
  await seed();
  const first = (await store.listChanges()).find((c) => c.demo);
  jira.issues.get(first.id).blocked = [to];
  advance(5 * day);
  await svc.demoMaintenance();
  const attempts = edits().length;
  assert.ok(attempts);
  assert.equal(stored(first).start, first.start + 7 * day);
  assert.ok((await store.listChanges()).every((c) => !c.demo || c.origin === 'manual'));
  await svc.demoMaintenance();
  assert.equal(edits().length, attempts);
  jira.issues.get(first.id).blocked = [];
  advance(7 * day);
  await svc.demoMaintenance();
  assert.equal((await svc.setup()).settings.demoSource, true);
  await svc.setBuffer({ minutes: 10 });
  await svc.resetDemo();
  assert.equal((await svc.removeDemo({ deleteIssues: true })).done, true);
  const restored = await store.readState();
  assert.deepEqual(restored.topology, previous);
  assert.equal(restored.settings.source.jql, config.jql);
  assert.equal(restored.settings.bufferMin, 53);
  assert.deepEqual(restored.settings.freezes, [freeze]);
  assert.deepEqual(restored.settings.windowRules, [rule]);
  assert.deepEqual(restored.changes.map((c) => c.id), [team.id]);
  assert.equal(stored(team).origin, 'jira');
  assert.equal(jira.issues.size, 1);
});

site('8, 12 · the sample fills ten visible rows and counts hidden matches beyond the sample', async () => {
  for (let n = 0; n < 12; n++) item();
  for (let n = 0; n < 11; n++) {
    const i = item('Private token');
    i.security = true;
    i.securityUsers = [];
    if (n % 2) i.fields[from] = null;
  }
  const preview = await svc.sourcePreview(config);
  assert.deepEqual([preview.count, preview.hiddenCount, preview.sample.length], [12, 11, 10]);
  assert.match(previewLine(preview), /11 matches hidden/);
  const report = await enable();
  for (const r of [report, (await svc.setup()).settings.source.lastSync, (await svc.sourceOptions()).current.lastSync, (await svc.board()).source.lastSync]) {
    assert.deepEqual([r.matched, r.tracked, r.unknownCount, r.skipped.noDates], [12, 12, 0, 0]);
    assert.equal('evidence' in r, false);
    assert.ok(!JSON.stringify(r).includes('Private'));
  }
  assert.equal((await svc.setup()).changeCount, 12);
});

site('10 · Jira calls during administration, mirror writes, edits and plans never hold the schedule writer', async (_, advance) => {
  const locked = [];
  observe(_, (identity, path, options, next) => {
    if (memory.has('schedule-writer')) locked.push([identity, path]);
    return next();
  });
  const i = item();
  item('b');
  await enable();
  await svc.syncNow();
  await svc.issueView(subject(i));
  await svc.apply(context, (await svc.propose(context)).id);
  await svc.saveChange(subject(i), payload);
  await svc.boardMaintenance();
  await svc.untrackMissing();
  native();
  await seed();
  await svc.resetDemo();
  advance(5 * day);
  await svc.demoMaintenance();
  await svc.removeDemo({ deleteIssues: true });
  assert.deepEqual(locked, []);
});

site('F4 · a refused second staging batch preserves the whole source, rows and revision', async (t) => {
  const old = Array.from({ length: 40 }, () => item());
  await enable();
  const before = await store.readState();
  for (const i of old) { i.labels.push('new'); i.fields[ci] = 'b'; }
  const original = kvs.batchSet.bind(kvs);
  let batches = 0;
  t.mock.method(kvs, 'batchSet', (items) => {
    if (items[0].key.startsWith('stage:') && ++batches === 2) throw new Error('KVS refused a batch');
    return original(items);
  });
  const result = await svc.sourceSave({ ...config, jql: 'labels = new', sourceVersion: (await svc.sourceOptions()).sourceVersion });
  assert.equal(result.ok, false);
  assert.deepEqual(await store.readState(), before);
  assert.ok(![...memory.keys()].some((k) => k.startsWith('stage:')));
});

test('8, 13 · Setup, empty board, field names and partial receipts use shared screen logic', () => {
  const screen = (name) => readFileSync(new URL(`../../../src/frontend/${name}.jsx`, import.meta.url), 'utf8');
  const setup = screen('setup');
  for (const component of ['ChangeSource', 'WindowsEditor', 'BufferSetting']) {
    assert.match(setup, new RegExp(`<${component} key=.*lifecycleGeneration`));
  }
  assert.match(screen('setup/steps'), /Steps 2 and 3 switch to your team's setup when you remove the demo/);
  assert.match(screen('connect'), /Impacted Configuration Items.*Affected hardware or labels/);
  assert.match(screen('connect'), /ciPrefix: base.ciPrefix \|\| 'ci:'/);
  assert.match(screen('board'), /if \(data.empty\)[\s\S]*?<SourceLine[\s\S]*?<EmptyState/);
  assert.match(screen('board'), /m\.sourceSync.*lastSync: m\.sourceSync/);
  const partial = { partial: true, matched: 5, tracked: 4, skipped: { overCap: 1 } };
  assert.equal(syncTone(partial), 'warning');
  assert.doesNotMatch(syncLine(partial), /synced|next refresh/i);
  const notice = moveNotice({ applied: [{ key: 'A', jiraUpdated: true, commented: true, toLabel: 'Friday' }],
    failed: [{ key: 'B', reason: 'Refused.' }], zone: 'UTC' }, { start: 'Change start date', end: 'Change completion date' });
  assert.match(notice, /Change start date and Change completion date/);
  assert.match(notice, /B was not applied. Refused/);
});

site('4 · removing a moved work item from Jira requires a new plan', async () => {
  const items = [item(), item('b')];
  await enable();
  const plan = await svc.propose(context);
  const gone = items.find((i) => i.key === plan.moves[0].key);
  jira.issues.delete(gone.id);
  await assert.rejects(svc.apply(context, plan.id), { message: 'The schedule changed in Jira since this plan; plan again.' });
  assert.equal(edits().length, 0);
  assert.equal(stored(gone), undefined);
});

for (const lost of ['Jira receipt', 'local transaction']) {
  site('4 · a lost ' + lost + ' after Jira moves is reconciled without repeating the write', async (t) => {
    const items = [item(), item('b')];
    await enable();
    const plan = await svc.propose(context);
    const moved = items.find((i) => i.key === plan.moves[0].key);
    if (lost === 'Jira receipt') {
      observe(t, async (identity, path, options, next) => {
        const response = await next();
        if (options.method === 'PUT' && path.endsWith('/issue/' + moved.id)) throw new Error('No receipt');
        return response;
      });
    } else {
      let failed = false;
      const original = kvs.transact.bind(kvs);
      t.mock.method(kvs, 'transact', () => {
        const tx = original();
        if (!failed && edits().length) {
          failed = true;
          tx.execute = async () => { throw new Error('No storage'); };
        }
        return tx;
      });
    }
    const result = await svc.apply(context, plan.id);
    assert.equal(edits().length, 1);
    assert.equal(result.jiraUpdated, 1);
    assert.equal(result.failed.length, 0);
    assert.equal(result.after.collisions, 0);
    assert.equal(stored(moved).start, plan.moves[0].to.start);
    assert.equal(stored(moved).start, Date.parse(moved.fields[from]));
  });
}

site('8 · a storage fault during sync keeps the earlier rows and shows a failed sync in Setup', async (t) => {
  const i = item();
  const first = await enable();
  i.fields[ci] = 'b';
  const original = kvs.transact.bind(kvs);
  const fault = t.mock.method(kvs, 'transact', () => {
    const tx = original();
    tx.execute = async () => { throw new Error('Storage refused a transaction'); };
    return tx;
  });
  const r = await svc.syncNow();
  assert.equal(r.ok, false);
  const sync = (await svc.setup()).settings.source.lastSync;
  assert.equal(sync.lastSuccessAt, first.at);
  assert.equal(syncTone(sync), 'error');
  assert.match(syncLine(sync), /could not save/);
  assert.deepEqual(stored(i).cis, ['a']);
  fault.mock.restore();
  assert.equal((await svc.syncNow()).ok, true);
  assert.deepEqual(stored(i).cis, ['b']);
});

site('F18 · an override saved before the upgrade survives losing a date even before the first edit', async () => {
  const i = item();
  await enable();
  await store.putChange({ ...stored(i), bufferMin: 0 });
  assert.equal(await store.getBuffer(i.id), undefined);
  i.fields[to] = null;
  assert.equal((await svc.issueView(subject(i))).bufferOverride, 0);
  assert.equal(stored(i), undefined);
  i.fields[to] = time(start + 60 * minute);
  await svc.syncNow();
  assert.equal(stored(i).bufferMin, 0);
});

site('7 · a retained team change cannot be removed from the sidebar during the demo', async () => {
  const i = item();
  await enable();
  await seed();
  assert.equal((await svc.issueView(subject(i))).canEdit, false);
  await assert.rejects(svc.removeChange(subject(i)), /Remove the demo/);
  await svc.removeDemo({ deleteIssues: false });
  assert.equal(stored(i).origin, 'jira');
});

site('12 · a hidden team row is excluded from the native demo reset receipt and Setup', async () => {
  const i = item('Private item');
  i.security = true;
  i.securityUsers = [];
  await enable();
  native();
  await seed();
  const reset = await svc.resetDemo();
  const view = await svc.setup();
  for (const result of [reset, view]) {
    assert.equal(result.changeCount, 25);
    assert.ok(!JSON.stringify(result).includes('Private item'));
    assert.ok(!JSON.stringify(result).includes(i.key));
  }
});
