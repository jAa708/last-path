import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { day, enable, item, map, now, site, store } from '../v3/site.mjs';

// The fake storage has to be in place before a module that reads it.
const { lookBack } = await import('../../src/backend/lookBack.js');
const { titleItemReader } = await import('../../src/backend/titleItems.js');

const { importMap } = createRequire(import.meta.url)('../../src/engine/extras.js');

site('R10 · Titles exclude items in Spanish, Portuguese, French and German', async () => {
  const topology = { ...map, cis: [{ id: 'db-1' }, { id: 'db-2' }],
    groups: [{ ...map.groups[0], of: ['ci:db-1', 'ci:db-2'] }] };
  const readTitle = titleItemReader(topology);
  const title = 'Parchear db-1 sin tocar db-2';
  for (const phrase of ['without touching', 'sin tocar', 'sin afectar', 'excepto', 'salvo', 'menos', 'no tocar',
    'sem tocar', 'exceto', 'sans toucher', 'sauf', 'ohne', 'außer']) {
    assert.deepEqual(readTitle(`Patch db-1 ${phrase} db-2`).items, ['db-1'], phrase);
  }
  await store.commitMap(topology, { tz: 'UTC' });
  const work = item('', now - day);
  work.summary = title;
  work.fields.status = { statusCategory: { key: 'done' } };
  await enable();
  const history = await lookBack({ jql: 'labels = last-path' });
  assert.equal(history.readFromTitle, 1);
  assert.equal(history.planned, 0);
});

test('R13 · JSON points out unknown group and service keys without changing the imported map', () => {
  const expected = structuredClone(map);
  delete expected.groups[0].k;
  const typo = structuredClone(expected);
  typo.groups[0].kk = 2;
  typo.services[0].costPerhour = 700;
  const baseline = importMap(JSON.stringify(expected));
  const result = importMap(JSON.stringify(typo));
  assert.equal(result.ok, true);
  assert.deepEqual(result.topology, baseline.topology);
  assert.deepEqual(result.report.unconfirmedGroups, ['pair']);
  assert.equal(result.topology.groups[0].k, 1);
  const [groupWarning, serviceWarning, ...otherWarnings] = result.report.warnings;
  assert.match(groupWarning, /Group 'pair'.*"kk".*\bk\b/);
  assert.match(serviceWarning, /Service 'shop'.*"costPerhour".*\bcostPerHour\b/);
  assert.deepEqual(otherWarnings, baseline.report.warnings);
});
