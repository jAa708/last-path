import assert from 'node:assert/strict';
import { site, api, config, ci, item, enable, svc, subject, stored, payload, jira, store, context, from, to } from './site.mjs';
const { ciMatcher } = await import('../../src/backend/fields.js');

const asset = { id: ci, name: 'Impacted Configuration Items', operations: [],
  schema: { type: 'array', items: 'cmdb-object-field', custom: 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype' } };
const source = { ...config, ciField: { id: ci, name: asset.name, kind: 'assets' } };
const expand = [ci + '.cmdb.label', ci + '.cmdb.objectKey'];
// Jira-shaped fixtures. The workspace-qualified id is not the Assets key.
const bare = { workspaceId: 'workspace', id: 'workspace:41', objectId: '41' };
const expanded = { ...bare, objectKey: 'OPS-41', label: 'East server' };
function observe(t, who, fn) {
  const client = api[who]();
  t.mock.method(api, who, () => ({ requestJira: (path, options) =>
    fn(path, options?.body && JSON.parse(options.body), () => client.requestJira(path, options)) }));
}

site('F4 · Assets matches label, object key or unique bare suffix and retains unresolved items', async () => {
  const parse = (ids, obj) => ciMatcher({ cis: ids.map((id) => ({ id })) }).parse([obj], source);
  const conflict = parse(['East server', 'OPS-41'], expanded);
  assert.deepEqual(conflict.cis, []);
  assert.match(conflict.unknown[0], /label and key disagree/i);
  assert.deepEqual(parse(['OPS-41'], expanded).cis, ['OPS-41']);
  assert.deepEqual(parse(['OPS-41'], { ...bare, objectKey: 'OPS-41' }).cis, ['OPS-41']);
  assert.deepEqual(parse(['east'], { ...bare, 'cmdb.label': 'east' }).cis, ['east']);
  assert.deepEqual(parse(['OPS-41'], { ...bare, [ci + '.cmdb.objectKey']: 'OPS-41' }).cis, ['OPS-41']);
  assert.deepEqual(parse(['CMDB-41'], bare).cis, ['CMDB-41']);
  assert.deepEqual(parse(['CMDB-41', 'OPS-41'], bare).unknown, ['(Assets object 41)']);
  for (const id of ['web-41', 'DB-node-41', '11-41', '-41', 'x41']) assert.deepEqual(parse([id], bare).cis, []);
  assert.deepEqual(parse(['OPS-41', 'web-41'], bare).cis, ['OPS-41']);
  assert.deepEqual(parse(['CMDB-41'], { ...bare, objectKey: 'XYZ-41' }).cis, []);
  assert.deepEqual(parse(['CMDB-41'], { ...bare, label: 'Printer' }).cis, []);
  assert.deepEqual(parse(['CMDB-41'], { ...bare, id: 'workspace:42' }).cis, []);
  assert.deepEqual(parse(['OPS-41'], { ...expanded, cmdb: { objectKey: 'OTHER-41' } }).cis, []);
  assert.deepEqual(parse(['CMDB-41', 'web-41'], expanded).cis, []);
  assert.deepEqual(parse([], expanded).unknown, ['East server']);
  assert.deepEqual(parse([], { ...bare, objectKey: 'OPS-41' }).unknown, ['OPS-41']);
});

site('jira-1 · unrelated expanded objects do not manufacture a web outage or a re-slot', async () => {
  jira.fields[2] = asset;
  await store.commitMap({ cis: [{ id: 'web-1' }, { id: 'web-2' }], groups: [],
    services: [{ id: 'shop', name: 'Shop', structure: { k: 1, of: ['ci:web-1', 'ci:web-2'] } }] }, { tz: 'UTC' });
  const a = item([{ objectId: 1, objectKey: 'ITSM-1', label: 'Printer' }]);
  item([{ objectId: 2, objectKey: 'ITSM-2', label: 'TV' }]);
  await enable(source);
  assert.deepEqual(stored(a).cis, ['Printer']);
  assert.equal((await svc.issueView(subject(a))).status, 'unchecked');
  assert.equal((await svc.propose(context)).moves.length, 0);
});

site('F27 · partial properties are enriched on both search and direct reads, with identity checks', async (t) => {
  jira.fields[2] = asset;
  const partial = [item([{ ...bare, label: 'No match' }]), item([{ ...bare, cmdb: {} }]),
    item([{ ...bare, cmdb: { objectKey: 'OPS-41' } }]), item([{ ...bare, cmdb: { label: 'West server' } }])];
  let direct = 0;
  for (const who of ['asApp', 'asUser']) observe(t, who, (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) {
      if (who === 'asUser') direct++;
      const issues = body.issueIdsOrKeys.map((id) => ({ id, fields: {
        [ci]: [{ objectId: 41, workspaceId: 'workspace', ...(id === partial[1].id ? { id: 41 } : {}),
          cmdb: id === partial[2].id ? { label: 'East server' } : { objectKey: 'a' } }],
      } }));
      return { ok: true, status: 200, text: async () => JSON.stringify({ issues }) };
    }
    return next();
  });
  await enable(source);
  for (const row of partial.slice(0, 3)) {
    assert.deepEqual(stored(row).cis, ['a']);
    assert.deepEqual((await svc.issueView(subject(row))).change.cis, ['a']);
  }
  assert.equal(direct, 3);
  assert.match(stored(partial[3]).cis[0], /label and key disagree/i);
  assert.equal((await svc.issueView(subject(partial[3]))).status, 'unchecked');
});

site('F44 · bulk 200 with missing issue, wrong workspace or duplicated reference never proves a bare suffix', async (t) => {
  jira.fields[2] = asset;
  await store.commitMap({ cis: [{ id: 'NET-41' }], groups: [], services: [{ id: 's', structure: 'ci:NET-41' }] }, { tz: 'UTC' }, []);
  const rows = [item([bare]), item([bare]), item([bare])];
  observe(t, 'asApp', (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) {
      const issues = [
        { id: rows[1].id, fields: { [ci]: [{ ...bare, workspaceId: 'other' }] } },
        { id: rows[2].id, fields: { [ci]: [bare, { ...bare, objectKey: 'OTHER-41' }] } },
      ];
      return { ok: true, status: 200, text: async () => JSON.stringify({ issues }) };
    }
    return next();
  });
  const report = await enable(source);
  assert.equal(report.unknownCount, 3);
  assert.equal((await svc.board()).totals.unchecked, 3);
});

site('F44 · offline catalogue supplies only the requested attributes, independently of bare issue fields', async (t) => {
  jira.fields[2] = asset;
  const row = item([bare]);
  row.assetCatalogue = { [bare.id]: { label: 'East server', objectKey: 'OPS-41' } };
  const read = async (path, body) => {
    const reply = await api.asApp().requestJira('/rest/api/3/' + path,
      body && { method: 'POST', body: JSON.stringify(body) });
    assert.equal(reply.status, 200);
    const data = JSON.parse(await reply.text());
    return (data.issues?.[0] ?? data).fields[ci][0];
  };
  const query = { jql: config.jql, fields: [ci], maxResults: 100 };
  assert.deepEqual(await read('search/jql', query), bare);
  assert.deepEqual(await read('search/jql', { ...query, expand: 'customfield_999.cmdb.label' }), bare);
  const bulk = { issueIdsOrKeys: [row.id], fields: [ci] };
  assert.deepEqual(await read('issue/bulkfetch', bulk), bare);
  assert.deepEqual((await read('issue/bulkfetch', { ...bulk, expand: [expand[1]] })).cmdb, { objectKey: 'OPS-41' });
  assert.deepEqual(await read('issue/' + row.id + '?fields=' + ci), bare);
  let fallback = 0;
  for (const who of ['asApp', 'asUser']) observe(t, who, (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) fallback++;
    return next();
  });
  await enable(source);
  assert.deepEqual(stored(row).cis, ['a']);
  row.assetCatalogue[bare.id].label = 'West server';
  assert.deepEqual((await svc.issueView(subject(row))).change.cis, ['b']);
  assert.deepEqual(row.fields[ci], [bare]);
  assert.equal(fallback, 0);
});

site('Assets discovery, expanded search and sidebar date save ignore forged CI edits', async (t) => {
  jira.fields[2] = asset;
  const change = item([expanded]);
  assert.deepEqual((await svc.sourceOptions()).ciFields.find((f) => f.id === ci), source.ciField);
  const reads = [];
  const writes = [];
  observe(t, 'asApp', (path, body, next) => {
    if (path.endsWith('/search/jql')) reads.push(body.expand);
    return next();
  });
  observe(t, 'asUser', (path, body, next) => {
    if (path.endsWith('/issue/' + change.id)) writes.push(body.fields);
    return next();
  });
  await enable(source);
  const view = await svc.issueView(subject(change));
  assert.equal(view.assets, true);
  assert.equal(view.status, 'green');
  assert.deepEqual(view.change.cis, ['a']);
  const saved = await svc.saveChange(subject(change), payload);
  assert.equal(saved.committed, true);
  assert.ok(reads.length > 0 && reads.every((s) => s === expand.join(',')));
  assert.deepEqual(writes.map((w) => Object.keys(w)), [[from, to]]);
  assert.deepEqual(change.fields[ci], [expanded]);
  assert.deepEqual(stored(change).cis, ['a']);
});

site('unexpanded references request bulk expansion and still resolve by suffix if it is absent', async (t) => {
  jira.fields[2] = asset;
  const change = item([bare]);
  await store.commitMap({ cis: [{ id: 'NET-41' }], groups: [], services: [{ id: 's', structure: 'ci:NET-41' }] }, { tz: 'UTC' }, []);
  let bulk = false;
  observe(t, 'asApp', (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) {
      bulk = true;
      assert.deepEqual(body.expand, expand);
      return { ok: true, status: 200, text: async () => JSON.stringify({ issues: [{ id: change.id, fields: { [ci]: [bare] } }] }) };
    }
    return next();
  });
  await enable(source);
  assert.equal(bulk, true);
  assert.deepEqual(stored(change).cis, ['NET-41']);
  assert.equal((await svc.issueView(subject(change))).status, 'planned');
});

site('bulk expansion enriches only the matching reference, and missing objects stay unchecked', async (t) => {
  jira.fields[2] = asset;
  const a = item([bare]);
  const other = item([{ ...bare, workspaceId: 'other' }]);
  observe(t, 'asApp', (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) {
      const issues = [a, other].map(({ id }) => ({ id, fields: { [ci]: [expanded] } }));
      return { ok: true, status: 200, text: async () => JSON.stringify({ issues }) };
    }
    return next();
  });
  await enable(source);
  assert.deepEqual(stored(a).cis, ['a']);
  assert.deepEqual(stored(other).cis, ['(Assets object 41)']);
  assert.equal((await svc.board()).totals.unchecked, 2);
});

site('a rejected Assets expansion cannot expose bulk error details or replace the current source', async (t) => {
  jira.fields[2] = asset;
  item([bare]);
  observe(t, 'asApp', (path, body, next) => {
    if (path.endsWith('/bulkfetch') && body.fields.includes(ci)) {
      return { ok: false, status: 400, text: async () => '{"errorMessages":["private summary"]}' };
    }
    return next();
  });
  const result = await svc.sourceSave(source);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /private summary/);
  assert.equal((await store.getSettings()).source.mode, 'manual');
});

site('re-slot with Assets writes only the two date fields', async (t) => {
  jira.fields[2] = asset;
  const a = item([expanded]);
  const b = item([{ ...expanded, label: 'West server', objectId: '42', objectKey: 'OPS-42', id: 'workspace:42' }]);
  await enable(source);
  const plan = await svc.propose(context);
  const edits = [];
  observe(t, 'asUser', (path, body, next) => {
    if ([a, b].some((i) => path.endsWith('/issue/' + i.id))) edits.push(Object.keys(body.fields));
    return next();
  });
  assert.equal((await svc.apply(context, plan.id)).applied.length, 1);
  assert.deepEqual(edits, [[from, to]]);
});
