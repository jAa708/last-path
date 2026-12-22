import assert from 'node:assert/strict';
import { ci, enable, features, from, item, jira, map, now, day, payload, site, start, store,
  stored, subject, svc, time, to } from '../v3/site.mjs';

const source = await import('../../src/backend/source.js');
const remote = await import('../../src/backend/jira.js');
const { hasUndated, undatedItems } = await import('../../src/backend/undated.js');
const privateItems = async () => {
  const { settings, topology } = await store.readState();
  return undatedItems(settings, topology);
};

site('Sync O: missing and reversed dates retain only matched map items, never in a viewer receipt', async () => {
  const services = 'customfield_496';
  jira.fields.push({ id: services, name: 'Affected services', schema: { type: 'array' } });
  const missing = item('East server, a, secret-value');
  missing.fields[to] = null;
  missing.security = true;
  const reversed = item('West server', start, -1);
  reversed.security = true;
  const refused = item('c');
  refused.fields[from] = null;
  refused.fields.status = { name: 'Declined' };
  item('c', now - 20 * day);
  const serviceOnly = item(null);
  serviceOnly.fields[services] = ['c'];
  serviceOnly.fields[to] = null;
  const sync = await enable();
  assert.deepEqual(sync.skipped, { noDates: 1, badDates: 0, declined: 1, past: 1, overCap: 0 });
  assert.deepEqual(await privateItems(), ['a', 'b']);
  assert.equal(hasUndated(await store.getSettings()), true);
  assert.equal((await store.listChanges()).length, 0);
  const receipts = [sync, await svc.sourceOptions(), await svc.setup(), await svc.board(), await svc.syncNow()];
  jira.bulkFails = true;
  receipts.push(await svc.sourceOptions(), await svc.syncNow());
  const text = JSON.stringify(receipts);
  assert.doesNotMatch(text, /undatedCis|undatedPending|secret-value/);
  assert.ok(!text.includes(missing.key) && !text.includes(reversed.key));
});

site('Sync O: undated coverage affects the cache revision even with no scheduled rows', async () => {
  await enable();
  const before = await store.getRevision();
  const draft = item('a,b');
  draft.fields[to] = null;
  await svc.syncNow();
  const revision = await store.getRevision();
  assert.ok(revision > before);
  draft.fields[ci] = 'b, a, b';
  await svc.syncNow();
  assert.equal(await store.getRevision(), revision);
  draft.labels = [];
  await svc.syncNow();
  assert.deepEqual(await privateItems(), []);
  assert.equal(hasUndated(await store.getSettings()), false);
  assert.ok(await store.getRevision() > revision);
});

site('Sync O: a later page, failed search and repair keep the private item union consistent', async (_, advance) => {
  await enable();
  const older = item('b');
  older.fields[from] = null;
  for (let n = 0; n < 12; n++) item('a').fields[to] = null;
  jira.pageSize = 1;
  advance(121000);
  assert.equal((await source.refreshIfDue()).continuing, true);
  assert.deepEqual(await privateItems(), ['a']);
  assert.equal((await source.refreshIfDue()).partial, false);
  assert.deepEqual(await privateItems(), ['a', 'b']);
  jira.searchError = 'JQL unavailable';
  assert.equal((await svc.syncNow()).ok, false);
  assert.deepEqual(await privateItems(), ['a', 'b']);
  delete jira.searchError;
  older.fields[from] = time(start);
  // Only the final page proves 'b' no longer needs the warning.
  assert.equal((await source.refreshIfDue()).continuing, true);
  assert.deepEqual(await privateItems(), ['a', 'b']);
  assert.equal((await source.refreshIfDue()).partial, false);
  assert.deepEqual(await privateItems(), ['a']);
});

site('Sync O: aggregate stays bounded on a full map even when ids are long and repeated', async () => {
  const cis = Array.from({ length: 2000 }, (_, i) => ({ id: 'x'.repeat(71) + i }));
  await store.commitMap({ cis, groups: [], services: [{ id: 's', structure: 'ci:' + cis[0].id }] }, { tz: 'UTC' });
  const ids = cis.map((c) => c.id);
  for (let n = 0; n < 3; n++) item(ids.join(',')).fields[to] = null;
  assert.equal((await enable()).partial, false);
  assert.deepEqual(await privateItems(), ids);
  assert.ok(Buffer.byteLength(JSON.stringify(await store.getSettings())) < 12000);
});

site('Sync O: replacing a map rebinds an undated Jira name before another gate reads it', async () => {
  item('East server').fields[to] = null;
  await enable();
  const swapped = { ...map, cis: [{ id: 'a', name: 'West server' }, { id: 'b', name: 'East server' }] };
  await features.importApply(JSON.stringify(swapped), [], false, 'UTC');
  await source.refreshIfDue();
  assert.deepEqual(await privateItems(), ['b']);
});

site('Sync O: a direct read that drops a tracked row keeps the gap until its dates return', async () => {
  const row = item();
  await enable();
  const end = row.fields[to];
  row.fields[to] = null;
  assert.equal((await svc.issueView(subject(row))).tracked, false);
  assert.equal(stored(row), undefined);
  assert.deepEqual(await privateItems(), ['a']);
  row.fields[to] = end;
  assert.equal((await svc.issueView(subject(row))).tracked, true);
  await source.refreshIfDue();
  assert.deepEqual(await privateItems(), []);
});

site('Sync O: newly discovered drafts protect their map items even before the next full search', async () => {
  await enable();
  const added = item('c');
  added.fields[to] = null;
  await svc.issueView(subject(added));
  assert.deepEqual(await privateItems(), ['c']);
  const revision = await store.getRevision();
  await svc.issueView(subject(added));
  assert.equal(await store.getRevision(), revision);
  await source.refreshIfDue();
  assert.deepEqual(await privateItems(), ['c']);
});

site('Sync O: correcting a draft in the editor refreshes coverage without clearing another draft', async () => {
  const draft = item();
  draft.fields[to] = null;
  item('b').fields[from] = null;
  await enable();
  const view = await svc.issueView(subject(draft));
  const saved = await svc.saveChange(subject(draft), {
    date: '2027-01-05', time: '02:00', durationMin: 60, cis: ['a'], jiraVersion: view.jiraVersion,
  });
  assert.equal(saved.committed, true);
  await source.refreshIfDue();
  assert.deepEqual(await privateItems(), ['b']);
});

site('Sync O: a category-only change updates the stored open flag on direct and scheduled reads', async () => {
  const row = item();
  row.fields.status = { name: 'Implementing', statusCategory: { key: 'indeterminate' } };
  await enable();
  assert.equal(stored(row).jiraOpen, true);
  const revision = await store.getRevision();
  row.fields.status.statusCategory = { key: 'done', name: 'Listo' };
  await svc.issueView(subject(row));
  assert.equal(stored(row).jiraOpen, false);
  assert.ok(await store.getRevision() > revision);
  row.fields.status.statusCategory = { key: 'new' };
  assert.equal((await svc.syncNow()).sync.updated, 1);
  assert.equal(stored(row).jiraOpen, true);
  assert.equal((await svc.syncNow()).sync.updated, 0);
});

site('Sync O: a manual booking keeps its last observed status when a later read omits it', async () => {
  const row = item();
  row.fields.status = { name: 'Implementing' };
  assert.equal((await svc.saveChange(subject(row), payload)).committed, true);
  assert.equal(stored(row).jiraOpen, true);
  delete row.fields.status;
  await svc.issueView(subject(row), { persist: true });
  assert.equal(stored(row).jiraOpen, true);
  row.fields.status = { name: 'Cerrado', statusCategory: { key: 'done' } };
  await svc.issueView(subject(row), { persist: true });
  assert.equal(stored(row).jiraOpen, false);
});

site('Sync O: manual status reads respect Done and never add status to id-only visibility probes', async () => {
  const row = item();
  for (const [status, expected] of [
    [{ name: 'Implementing', statusCategory: { id: 3 } }, false],
    [{ name: 'Cerrado', statusCategory: { name: 'Done' } }, false],
    [{ name: 'Done', statusCategory: { key: 'indeterminate' } }, true],
    [{ name: 'Done' }, false],
    [null, undefined],
  ]) {
    row.fields.status = status;
    assert.equal((await remote.getIssueBasics(row.id)).jiraOpen, expected);
    assert.equal((await remote.visibleIssues([row.id]))[row.id].jiraOpen, expected);
    assert.equal((await remote.visibleIssues([row.id], { idsOnly: true }))[row.id].jiraOpen, undefined);
  }
});
