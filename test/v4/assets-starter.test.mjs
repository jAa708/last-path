import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import demo from '../../src/engine/demo.js';
import engine from '../../src/engine/index.js';
import { context, handlers, site } from '../v3/site.mjs';
import { attr, fakeAssets, recorded, selection } from './assets-fixture.mjs';

const read = (name) => JSON.parse(readFileSync(new URL('../../docs/assets-starter-' + name + '.json', import.meta.url)));
const { $schema, schema: { objectSchema }, mapping: { objectTypeMappings } } = read('schema');
const chunk = read('data');
const catalog = new Map([['51', recorded.attrsCi], ['52', recorded.attrsGroup], ['53', recorded.attrsService]]);

test('Assets starter · every type and mapping matches the recorded attributes and targets', () => {
  assert.equal($schema, 'https://api.atlassian.com/jsm/assets/imports/external/schema/versions/2023_10_19');
  assert.equal(chunk.completed, true);
  assert.equal(objectSchema.objectTypes.length, 3);
  assert.equal(objectTypeMappings.length, 3);
  assert.deepEqual(Object.keys(chunk.data).sort(), objectTypeMappings.map((m) => m.selector).sort());
  const ids = new Set();
  for (const { name, id } of recorded.types) {
    const type = objectSchema.objectTypes.find((t) => t.name === name);
    const mapping = objectTypeMappings.find((m) => m.objectTypeName === name);
    assert.equal(type.externalId, mapping.objectTypeExternalId);
    const fields = catalog.get(id).filter((a) => !a.system);
    assert.equal(type.attributes.length, fields.length);
    assert.equal(mapping.attributesMapping.length, fields.length);
    for (const entity of [type, ...type.attributes]) {
      assert.ok(entity.externalId && !ids.has(entity.externalId));
      ids.add(entity.externalId);
    }
    for (const field of fields) {
      const declared = type.attributes.find((a) => a.name === field.name);
      const target = mapping.attributesMapping.find((a) => a.attributeName === field.name);
      assert.equal(declared.externalId, target.attributeExternalId);
      assert.equal(!!declared.label, field.name === 'Name');
      assert.equal(!!target.externalIdPart, field.name === 'Name');
      assert.equal(target.attributeLocators.length, 1);
      const [key] = target.attributeLocators;
      const values = chunk.data[mapping.selector].map((row) => row[key]).filter((value) => value != null);
      assert.ok(values.length, field.name);
      if (field.type === 1) {
        assert.equal(declared.type, 'referenced_object');
        assert.equal(declared.maximumCardinality, -1);
        const dest = objectSchema.objectTypes.find((t) => t.externalId === declared.referenceObjectTypeExternalId);
        assert.equal(dest.name, field.referenceObjectType.name);
        assert.equal(target.objectMappingIQL, 'Name IN (${' + key + '${0}})');
        for (const list of values) assert.ok(Array.isArray(list) && list.length && new Set(list).size === list.length);
      } else {
        assert.equal(declared.type, field.defaultType.name.toLowerCase());
        for (const v of values) assert.ok(declared.type === 'integer' ? Number.isInteger(v) && v >= 0 : typeof v === 'string');
      }
    }
  }
});

// Model the object references produced by matching the starter's lists to unique
// labels of the declared target type. The Assets import service itself is external.
function starterRows() {
  const refs = new Map();
  const rows = [];
  for (const { id, name } of recorded.types) {
    const mapping = objectTypeMappings.find((m) => m.objectTypeName === name);
    for (const item of chunk.data[mapping.selector]) {
      const label = item.name;
      const ref = { label, id: String(rows.length + 1), objectKey: 'LP-' + (rows.length + 1),
        objectType: recorded.types.find((t) => t.id === id) };
      assert.ok(label && !refs.has(label), label);
      refs.set(label, ref);
      rows.push({ item, mapping, ref });
    }
  }
  return rows.map(({ item, mapping, ref }) => {
    const attributes = [];
    for (const { attributeName, attributeLocators: [key] } of mapping.attributesMapping) {
      if (!(key in item)) continue;
      const field = catalog.get(ref.objectType.id).find((a) => a.name === attributeName);
      if (field.type === 1) {
        const targets = item[key].map((label) => {
          const target = refs.get(label);
          assert.equal(target?.objectType.id, field.referenceObjectTypeId, label);
          return target;
        });
        attributes.push(attr(field.id, ...targets));
      } else attributes.push(attr(field.id, item[key]));
    }
    return { ...ref, attributes };
  });
}

// Only IDs assigned by Assets and the order of dependency sets may differ.
function byName({ cis, groups, services }) {
  const names = new Map(groups.map((g) => ['grp:' + g.id, 'grp:' + g.name]));
  const path = (v) => v.all ? v.all.map(path).sort() : names.get(v) || v;
  const sorted = (list) => list.sort((a, b) => a.name.localeCompare(b.name));
  return {
    cis: sorted(cis.map(({ assetKey, ...c }) => c)),
    groups: sorted(groups.map(({ name, k, of }) => ({ name, k, members: of.map(path).sort() }))),
    services: sorted(services.map(({ id, structure, ...s }) => ({ ...s, dependencies: path(structure) }))),
  };
}

site('Assets starter · the preview reconstructs the entire demo map, costs and risk totals', async (t) => {
  const state = fakeAssets(t);
  state.rows = starterRows();
  const config = { ...selection, itemType: '255', location: '256' };
  const result = await handlers.adminHandler.assetsPreview({ context, payload: { config } });
  assert.ok(result.ok, result.error);
  const { ok, report, topology } = result.data;
  assert.ok(ok, report.errors.join(' '));
  assert.deepEqual([report.cis, report.groups, report.services], [45, 19, 8]);
  assert.deepEqual(byName(topology), byName(demo.topology()));
  // The only direct pair is deliberately *not* redundant. The guide tells
  // admins to leave this suggestion unconfirmed when testing the starter.
  assert.deepEqual(result.data.suggestions.map((g) => [[...g.items].sort(), g.k]), [[['dwh-1', 'san-b'], null]]);
  const start = Date.parse('2027-01-02T00:00:00-05:00');
  const input = { changes: demo.changes(start).map((c) => ({ ...c, key: c.ref })),
    windows: demo.windows(start), bufferMin: 30, now: start - 86400000, timeZone: 'America/Bogota' };
  assert.deepEqual(engine.analyze({ ...input, topology }).totals, engine.analyze({ ...input, topology: demo.topology() }).totals);
});
