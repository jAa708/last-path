import assert from 'node:assert/strict';
import {
  site, handlers, svc, features, store, memory, jira, context, item, start, minute, now, day, time, map, enable, stored, subject, api,
} from './site.mjs';
import { mount } from '../review-ui.cjs';
import { importMap, mapHealth } from '../../src/engine/extras.js';

const { adminHandler } = handlers;
const { kvs } = await import('@forge/kvs');
const renamed = () => {
  const next = structuredClone(map);
  next.cis[0].name = 'West server';
  next.cis[1].name = 'East server';
  return JSON.stringify(next);
};
const pool = (cis) => ({ k: 1, of: [...cis].map((id) => 'ci:' + id) });
const series = async (groups) => store.commitMap({
  cis: [...groups.join('')].map((id) => ({ id })), groups: [],
  services: [{ id: 's', name: 'Checkout', structure: { all: groups.map(pool) } }],
}, { tz: 'UTC', bufferMin: 0 });
const rolling = (items) => {
  const row = item(items);
  row.labels.push('last-path-rolling');
  return row;
};
async function packText() {
  const { key } = await features.cabPack(context);
  const result = [...jira.issues.values()].find((i) => i.key === key);
  return JSON.stringify(result.description);
}

site('F3 / review-1 · a clock limit cannot become a Safe statement or a combinations warning in CAB and what-if', async (t) => {
  await series(['ab', 'cd']);
  rolling('a,b,c');
  const other = item('d');
  await enable();
  let clock = 0;
  t.mock.method(performance, 'now', () => (clock += 2000));
  const answer = await features.whatIfMoveText({ issueKey: other.key, newStart: time(start) });
  const pack = await packText();
  for (const message of [answer, pack]) {
    assert.match(message, /time limit was reached/);
    assert.match(message, /could not rule out a joint risk/);
    assert.doesNotMatch(message, /too many rolling combinations|unmapped items|safe as scheduled|on its own: safe|does not combine/i);
  }
});

site('F4 · failed searches qualify CAB and both what-if tools without exposing private search details', async (_t, advance) => {
  const i = item('a');
  await enable();
  advance(121000);
  // The tracked source search failed. The separate CAB lookup still works.
  jira.searchError = (jql) => !jql.includes('last-path-cab-pack') && 'internal reference OPS-987';
  const proposals = [
    await features.checkWindowText({ cis: 'a', start: time(start) }),
    await features.whatIfMoveText({ issueKey: i.key, newStart: time(start) }),
    await packText(),
  ];
  for (const reply of proposals) {
    assert.match(reply, /Jira search failed.*may be out of date/);
    assert.doesNotMatch(reply, /OPS-987|internal reference|safe as scheduled|does not combine/);
  }
  assert.match(proposals[2], /"panelType":"warning"/);
});

site('F6 · map replacement and Jira CI resolution switch together, even within the sync freshness interval', async () => {
  const east = item('East server');
  item('a');
  await enable();
  assert.deepEqual(stored(east).cis, ['a']);
  assert.equal((await svc.board()).totals.collisions, 0);
  const text = renamed();
  const { previewHash, orphans } = await features.importPreview(text);
  assert.equal(orphans, 0);
  const before = await store.readState();
  globalThis.__kvsTransactFails = true;
  try {
    await assert.rejects(features.importApply(text, [], false, 'UTC', previewHash), /TRANSACTION_FAILED/);
  } finally { globalThis.__kvsTransactFails = false; }
  assert.deepEqual(await store.readState(), before);
  await features.importApply(text, [], false, 'UTC', previewHash);
  assert.deepEqual(stored(east).cis, ['b']);
  assert.equal(east.props['last-path'].verdict, 'outage');
  assert.equal((await svc.board()).totals.collisions, 1);
});

site('F6 · preview and replacement require new orphan confirmation when a Jira name stops resolving', async () => {
  const east = item('East server');
  await enable();
  const changed = structuredClone(map);
  changed.cis[0].name = 'New server';
  const text = JSON.stringify(changed);
  const preview = await features.importPreview(text);
  assert.equal(preview.orphans, 1);
  await assert.rejects(features.importApply(text, [], false, 'UTC', preview.previewHash), /outside this map/);
  assert.deepEqual(stored(east).cis, ['a']);
  await features.importApply(text, [], true, 'UTC', preview.previewHash);
  assert.deepEqual(stored(east).cis, ['East', 'server']);
  assert.equal((await svc.board()).totals.unchecked, 1);
});

site('F6 · a failed second staging batch cannot publish a map with mixed CI resolutions', async (t) => {
  const items = Array.from({ length: 31 }, (_, n) => item('East server', start + n * 120 * minute));
  await enable();
  const text = renamed();
  const preview = await features.importPreview(text);
  const before = await store.readState();
  const batchSet = kvs.batchSet.bind(kvs);
  let batches = 0;
  const writer = t.mock.method(kvs, 'batchSet', async (batch) => {
    if (batch[0]?.key.startsWith('stage:') && ++batches === 2) throw new Error('staging interrupted');
    return batchSet(batch);
  });
  await assert.rejects(features.importApply(text, [], false, 'UTC', preview.previewHash), /staging interrupted/);
  assert.deepEqual(await store.readState(), before);
  assert.equal([...memory.keys()].some((key) => key.startsWith('stage:')), false);
  writer.mock.restore();
  await features.importApply(text, [], false, 'UTC', preview.previewHash);
  assert.ok(items.every((i) => stored(i).cis[0] === 'b'));
  assert.equal(await store.getRevision(), before.revision + 1);
});

site('F6/F21 · reject a competing edit made during the direct Jira re-read', async (t) => {
  const i = item('East server');
  await enable();
  const text = renamed();
  const { previewHash } = await features.importPreview(text);
  const client = api.asApp();
  let updated = false;
  t.mock.method(api, 'asApp', () => ({
    async requestJira(path, opts) {
      if (!updated && path.includes('/issue/')) {
        updated = true;
        await store.putChange({ ...stored(i), bufferMin: 90 });
      }
      return client.requestJira(path, opts);
    },
  }));
  await assert.rejects(features.importApply(text, [], false, 'UTC', previewHash), /schedule changed.*Preview/);
  assert.equal(stored(i).bufferMin, 90);
  assert.deepEqual(stored(i).cis, ['a']);
  assert.deepEqual(await store.getTopology(), map);
});

site('F7 · Settings form and resolver distinguish cleared rollback from zero', async () => {
  const render = await mount('connect', 'BufferSetting', { value: 30 }, async (name, payload) => {
    const response = await adminHandler[name]({ payload });
    assert.equal(response.ok, true, response.error);
    return response.data;
  });
  render().id('lp-buffer').onChange({ target: { value: '' } });
  await render().button('Save').onClick();
  assert.equal((await store.getSettings()).bufferMin, 30);
  for (const minutes of ['', '   ', null, undefined]) assert.equal((await svc.setBuffer({ minutes })).ok, false);
  render().id('lp-buffer').onChange({ target: { value: '0' } });
  await render().button('Save').onClick();
  assert.equal((await store.getSettings()).bufferMin, 0);
});

site('F12 · the health resolver returns the eight visible rows for a valid map above 5 MB unbounded', async () => {
  const cis = Array.from({ length: 200 }, (_, n) => ({ id: 'ci' + n }));
  const large = importMap({
    cis, groups: [{ id: 'all', k: cis.length, of: cis.map((ci) => 'ci:' + ci.id) }],
    services: Array.from({ length: 80 }, (_, n) => ({ id: 's' + n, name: 'S'.repeat(400) + n, structure: 'grp:all' })),
  });
  assert.equal(large.ok, true, large.report.errors.join(' '));
  const full = mapHealth(large.topology);
  const size = (x) => Buffer.byteLength(JSON.stringify(x));
  assert.ok(size({ ok: true, data: full }) > 5_000_000);
  await store.commitMap(large.topology, { tz: 'UTC' });
  const response = await adminHandler.mapHealth({});
  assert.ok(size(response) < 5_000_000);
  assert.deepEqual(response.data.blastRadius, full.blastRadius.slice(0, 8));
  assert.deepEqual(response.data.singlePoints, full.singlePoints);
});

site('F12 · shared long IDs stay bounded in both setup replies and omitted details are disclosed', async () => {
  const id = 'x'.repeat(52000);
  const huge = importMap({
    cis: [{ id, name: 'Primary' }, { id: 'secondary' }],
    groups: [{ id: 'all', k: 2, of: ['ci:' + id, 'ci:secondary'] }],
    services: Array.from({ length: 100 }, (_, n) => ({ id: 's' + n, name: 'Service ' + n, structure: 'grp:all' })),
  });
  assert.equal(huge.ok, true, huge.report.errors.join(' '));
  await store.commitMap(huge.topology, { tz: 'UTC' });
  const health = await adminHandler.mapHealth({});
  const setup = await adminHandler.setup({});
  for (const result of [health, setup]) assert.ok(Buffer.byteLength(JSON.stringify(result)) < 5_000_000);
  assert.equal(health.data.shortened, true);
  assert.equal(setup.data.spofOmitted + setup.data.spof.length, 100);
  assert.ok(setup.data.spofOmitted > 0);
  const render = await mount('setup/serviceMap', 'MapHealth', { health: health.data });
  assert.match(render().text, /Some health findings are omitted/);
});

site('F14 · a first mirror after a joint outage keeps history in Jira and current Safe in the sidebar', async (_t, advance) => {
  const long = item('a', start, 120);
  item('b', start, 30);
  await enable();
  advance(start - now + 80 * minute);
  await svc.syncVerdicts();
  assert.equal(long.props['last-path'].verdict, 'outage');
  assert.equal((await svc.issueView(subject(long))).status, 'green');
  assert.equal((await features.issueStatus(long.id)).status.value.label, 'Safe');
  const receipt = await store.getVerdict(long.id);
  assert.equal(receipt.currentVerdict, 'safe');
  await store.putVerdict(long.id, { ...receipt, version: 2, verdict: 'outage', currentVerdict: undefined });
  assert.equal((await features.issueStatus(long.id)).status.value.label, 'Safe');
  advance(80 * minute);
  assert.equal((await features.issueStatus(long.id)).status.value.label, 'Done');
});

site('F15 · both what-if tools check far-future weekly openings, rollback and freezes at the candidate time', async () => {
  const i = item();
  await enable();
  const far = start + 35 * day;
  const rules = [{ id: 'r', name: 'Night', weekday: 2, start: '00:00', end: '06:00' }];
  const save = async (freezes) => {
    const result = await svc.windowsSave({ rules, freezes, revision: (await svc.windowsGet()).revision });
    assert.ok(result.ok, JSON.stringify(result.errors));
  };
  await save([]);
  const check = (at) => features.checkWindowText({ cis: 'a', start: time(at) });
  const move = (at) => features.whatIfMoveText({ issueKey: i.key, newStart: time(at) });
  for (const ask of [check, move]) {
    assert.match(await ask(start), /fits inside the Night/);
    assert.match(await ask(far), /fits inside the Night/);
    assert.match(await ask(far + 180 * minute), /not inside any/);
  }
  await save([{ id: 'f', name: 'Frozen', start: far + 70 * minute, end: far + 130 * minute }]);
  for (const ask of [check, move]) assert.match(await ask(far), /overlaps Frozen/);
});

site('F17 · rolling exposures in what-if and the CAB keep incompatible phases separate', async () => {
  await series(['abe', 'cdf']);
  const first = rolling('a,c');
  const second = rolling('b,d');
  await enable();
  const answer = await features.whatIfMoveText({ issueKey: first.key, newStart: time(start) });
  const rows = answer.split('\n').filter((s) => s.startsWith('No spare left'));
  assert.equal(rows.length, 2);
  assert.ok(rows.some((s) => /Rolling phase with (a and b|b and a) down.*everything depends on e\)/.test(s)));
  assert.ok(rows.some((s) => /Rolling phase with (c and d|d and c) down.*everything depends on f\)/.test(s)));
  const pack = await packText();
  assert.match(pack, /Critical items by phase/);
  assert.match(pack, /with a and b down, a failure of e/);
  assert.match(pack, /with c and d down, a failure of f/);
  for (const text of [answer, pack]) {
    assert.doesNotMatch(text, /e, f\b|f, e\b/);
    assert.ok(text.includes(second.key));
  }
  second.security = true;
  const restricted = await features.whatIfMoveText({ issueKey: first.key, newStart: time(start) });
  const restrictedPack = await packText();
  for (const text of [restricted, restrictedPack]) {
    assert.ok(!text.includes(second.key));
    assert.doesNotMatch(text, /with (?:a and b|c and d) down/i);
  }
});

site('F19 · committed connection reloads the source version when counts are unavailable', async () => {
  const issue = item();
  const versions = [];
  const render = await mount('connect', 'ChangeSource', { tz: 'UTC' }, async (name, payload) => {
    const result = await adminHandler[name]({ payload });
    assert.equal(result.ok, true, result.error);
    if (name === 'sourceSave') versions.push(payload.sourceVersion);
    return result.data;
  });
  render().id('lp-jql').onChange({ target: { value: 'labels = last-path' } });
  jira.bulkFails = true;
  await render().button('Connect and sync').onClick();
  const saved = await store.getSettings();
  assert.equal(saved.source.mode, 'jira');
  assert.ok(stored(issue));
  assert.match(render().text, /Connected\. Jira could not verify the sync counts/);
  assert.doesNotMatch(render().text, /Last sync failed|could not save/);
  jira.bulkFails = false;
  await render().button('Save and sync').onClick();
  assert.deepEqual(versions, ['initial', saved.sourceVersion]);
  assert.notEqual((await store.getSettings()).sourceVersion, saved.sourceVersion);
});

site('F21 · a second admin cannot replace a revised map with a stale preview, including force', async () => {
  const text = renamed();
  const preview = await features.importPreview(text);
  const replacement = structuredClone(map);
  replacement.services[0].structure = 'ci:b';
  await features.importApply(JSON.stringify(replacement), [], false, 'UTC');
  const revision = await store.getRevision();
  const stale = await adminHandler.importApply({ payload: { text, previewHash: preview.previewHash, force: true } });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /Preview/);
  assert.equal(await store.getRevision(), revision);
  assert.equal((await store.getTopology()).services[0].structure, 'ci:b');
  const reviewed = await features.importPreview(text);
  assert.notEqual(preview.previewHash, reviewed.previewHash);
  assert.ok((await adminHandler.importApply({ payload: { text, previewHash: reviewed.previewHash } })).ok);
});

site('F22 · group votes must identify the current map, even if the same ID still exists', async () => {
  const { topologyVersion } = (await svc.setup()).settings;
  const set = (k, version) => adminHandler.setGroupK({ payload: { groupId: 'pair', k, topologyVersion: version } });
  assert.ok((await set(2, topologyVersion)).ok);
  for (const version of [undefined, null, topologyVersion]) {
    const stale = await set(1, version);
    assert.equal(stale.ok, false);
    assert.match(stale.error, /reload/i);
    assert.equal((await store.getTopology()).groups[0].k, 2);
  }
  assert.ok((await set(1, (await svc.setup()).settings.topologyVersion)).ok);
});

site('F23 · scoped CAB creates and links within the selected window, or stops if no project there allows creation', async () => {
  jira.projects.WEB = { key: 'WEB', id: '2', name: 'Web', projectTypeKey: 'software' };
  jira.users.admin.perms.WEB = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES'];
  const other = item('a', start - 4 * 60 * minute);
  await store.putChange({ id: other.id, key: other.key, cis: ['a'], start: start - 4 * 60 * minute, end: start - 3 * 60 * minute });
  const pair = ['a', 'b'].map((ci) => jira.createIssue('WEB', 'Web ' + ci));
  await store.putChanges(pair.map((i, n) => ({ id: i.id, key: i.key, cis: ['ab'[n]], start, end: start + 60 * minute })));
  const result = await features.cabPack(context, 'Night');
  assert.match(result.key, /^WEB-/);
  const pack = [...jira.issues.values()].find((i) => i.key === result.key);
  assert.deepEqual(pack.links.sort(), pair.map((i) => i.key).sort());
  assert.doesNotMatch(JSON.stringify(pack.description), /OPS-1/);
  jira.users.admin.perms.WEB = ['BROWSE_PROJECTS'];
  await assert.rejects(features.cabPack({ accountId: 'second' }, 'Night'), /permission to create/);
  assert.equal(jira.issues.size, 4);
});

site('F28 · direct and wrapped what-if results, including early exits, respect the UTF-8 envelope', async () => {
  const huge = '⚠'.repeat(16_000);
  for (const cis of [huge, 'a,' + huge]) {
    for (const answer of [
      await features.checkWindowText({ cis, start: time(start) }),
      await handlers.actCheckWindow({ configurationItems: cis, start: time(start) }),
    ]) {
      assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= 24_000);
      assert.match(answer, /Response shortened/);
    }
  }
});

site('F29 · CAB run-up separates alternatives and anonymizes restricted participants again', async () => {
  await series(['abc']);
  const [publicA, privateA, b] = [item('a'), item('a'), item('b')];
  item('c', start + 30 * minute);
  privateA.security = true;
  privateA.securityUsers = ['admin'];
  await enable();
  const text = await packText();
  const run = text.match(/No spare left next to these outages[^"]+/)?.[0];
  assert.ok(run, text);
  const causes = run.split(' or ');
  assert.equal(causes.length, 2);
  assert.ok(causes.some((s) => s.includes(publicA.key) && s.includes(b.key)));
  assert.ok(causes.some((s) => s.includes('a restricted change') && s.includes(b.key)));
  assert.ok(!text.includes(privateA.key));
});

site('review-4 · time zone setup tells the administrator what to do', async () => {
  await assert.rejects(svc.setTimeZone({ tz: 'Not/Real' }), /Choose a time zone from the list\./);
  memory.set('settings', { tz: 'UTC', resetting: {} });
  await assert.rejects(svc.setTimeZone({ tz: 'Europe/Paris', previous: 'UTC' }),
    /Wait until the demo load, reset or removal finishes, then change the time zone\./);
});
