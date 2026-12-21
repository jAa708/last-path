import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { site, store, svc, handlers, jira } from './site.mjs';
import { importMap } from '../../src/engine/extras.js';

site('setup exports the saved CSV map, including changed k, quoted names and nested groups', async () => {
  const text = readFileSync(new URL('../../samples/real-world/two-networks-storage.csv', import.meta.url), 'utf8');
  const { topology } = importMap(text);
  topology.cis[0].name = 'Rack "A", north\nsecond line';
  topology.cis[0].type = 'Rack; tier 1';
  topology.cis[0].dc = ' "East" ';
  await store.commitMap(topology, { tz: 'UTC' });
  await svc.setGroupK('g-stor', 1);
  const { data } = await handlers.adminHandler.setup({});
  assert.match(data.mapCsv, /type,id,name,extra/);
  const r = importMap(data.mapCsv);
  assert.equal(r.ok, true);
  assert.deepEqual(r.topology, await store.getTopology());
  const setup = readFileSync(new URL('../../src/frontend/setup.jsx', import.meta.url), 'utf8');
  assert.match(setup, /<TextArea id="lp-export"[^>]*isReadOnly[^>]*value=\{setup.mapCsv\}/);
  jira.users.admin.admin = false;
  await assert.rejects(svc.setup(), /administrators/);
});

site('an empty setup never substitutes the sample map for a real export', async () => {
  await store.commitMap(null, { tz: 'UTC' });
  assert.equal((await svc.setup()).mapCsv, '');
});

site('F32 · Setup backup restores an inline threshold on a map already at 500 groups', async () => {
  const groups = Array.from({ length: 500 }, (_, i) => ({ id: 'g' + i, k: 1, of: ['ci:a', 'ci:b'] }));
  const structure = { k: 1, of: ['ci:a', 'ci:b'] };
  const { topology } = importMap({ cis: [{ id: 'a' }, { id: 'b' }], groups, services: [{ id: 's', structure }] });
  assert.equal(topology.groups.length, 500);
  await store.commitMap(topology, { tz: 'UTC' });
  const { data: { mapCsv: text } } = await handlers.adminHandler.setup({});
  const { data } = await handlers.adminHandler.importPreview({ payload: { text } });
  assert.equal(data.ok, true, data.report.errors.join(' '));
  assert.equal(data.report.groups, 500);
  assert.deepEqual(data.topology, topology);
  const result = await handlers.adminHandler.importApply({ payload: { text, previewHash: data.previewHash } });
  assert.ok(result.ok, result.error);
  assert.deepEqual(await store.getTopology(), topology);
});
