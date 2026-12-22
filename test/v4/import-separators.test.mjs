import test from 'node:test';
import assert from 'node:assert/strict';
import '../backend/register.mjs';

const { ciMatcher, ciValue } = await import('../../src/backend/fields.js');
const source = { ciField: { id: 'customfield_1', name: 'Items', kind: 'text' } };
const cis = ['web-1', 'web-2', 'web-3'].map((id) => ({ id, name: id }));

test('text item lists accept conjunctions and retain unknown items on both sides', () => {
  const matcher = ciMatcher({ cis });
  for (const join of [' and ', ' AND ', ' & ', ' y ', '; ']) {
    const ids = cis.map((ci) => ci.id);
    assert.deepEqual(matcher.parse(ids.join(join), source), { cis: ids, unknown: [] });
    assert.deepEqual(matcher.parse(['bad', 'web-2', 'missing'].join(join), source),
      { cis: ['web-2'], unknown: ['bad', 'missing'] });
  }
  assert.equal(ciValue(source, { cis: ['web-2'] }, 'web-1 and web-2 and missing', {}, matcher), 'web-2, missing');
  assert.deepEqual(matcher.parse('web-1 band y-server', source).unknown, ['band', 'y-server']);
  assert.deepEqual(matcher.parse(['ci:and'], { ciField: { kind: 'labels' } }).unknown, ['and']);
});

test('map identifiers and whole names take precedence over joining words', () => {
  for (const id of ['and', 'y', '&']) {
    const matcher = ciMatcher({ cis: [...cis, { id }, { id: 'power', name: 'Rack and feed' }] });
    assert.deepEqual(matcher.parse('web-1 ' + id + ' web-2', source),
      { cis: ['web-1', id, 'web-2'], unknown: [] });
    assert.deepEqual(matcher.parse('web-1 Rack and feed', source), { cis: ['web-1', 'power'], unknown: [] });
  }
});

const { importMap, exportCsv } = await import('../../src/engine/extras.js');
const { mergeMap } = await import('../../src/engine/mergeMap.js');

for (const [name, read] of [['import', importMap], ['merge', (text) => mergeMap({}, text)]]) {
  test(name + ' reads one delimiter from the first record, respecting quotes and multiline cells', () => {
    for (const sep of [';', '\t', ',']) {
      const records = [
        ['"type"', 'id', 'name', 'extra'],
        ['service', 's', '"Store, ""online""\r\n# floor;2"', '"users=100;costPerHour=25.50;offHoursCostPerHour=0"'],
        ['ci', 'a', '"A,;\tB"', '"type=Rack;dc=Room 1"'],
        ['depends', 's', 'a'],
      ];
      const text = '\uFEFF\n# ignore ,,,;;;\t\n' + records.map((r) => r.join(sep)).join('\r\n');
      const result = read(text);
      assert.ok(result.ok, result.report.errors.join('\n'));
      const { services: [service], cis: [ci] } = result.topology;
      assert.equal(service.name, 'Store, "online"\r\n# floor;2');
      assert.equal(service.costPerHour, 25.5);
      assert.equal(service.offHoursCostPerHour, 0);
      assert.equal(ci.name, 'A,;\tB');
      assert.equal(ci.dc, 'Room 1');
      assert.deepEqual(importMap(exportCsv(result.topology)).topology, result.topology);
      assert.match(read(text + '\nci' + sep + 'bad id' + sep + 'X').report.errors.join(' '), /Line 8/i);
    }
  });

  test(name + ' preserves decimal commas only in semicolon cost fields and reads structured maps', () => {
    const head = 'type;id;name;extra\nci;a;A;\ndepends;s;a;\n';
    for (const extra of ['"users=1,250;costPerHour=1.234,56;offHoursCostPerHour=0,75"',
      'users=1,250;costPerHour=1.234,56;offHoursCostPerHour=0,75']) {
      const result = read(head + 'service;s;Store, Online;' + extra);
      assert.ok(result.ok, result.report.errors.join('\n'));
      const [s] = result.topology.services;
      assert.deepEqual([s.name, s.users, s.costPerHour, s.offHoursCostPerHour], ['Store, Online', 1250, 1234.56, 0.75]);
    }
    const column = read('type;id;name;costPerHour\nci;a;A;\nservice;s;Shop;12,50\ndepends;s;a;');
    assert.equal(column.topology.services[0].costPerHour, 12.5);
    const structured = read('type;id;name;extra-json\nci;a;A;{}\nservice;s;S;"{""structure"":""ci:a"",""costPerHour"":12.25}"');
    assert.equal(structured.topology.services[0].costPerHour, 12.25);
    assert.equal(read('type,id,name,extra\nci,a,A,\nservice,s,S,"costPerHour=1,250"\ndepends,s,a,').topology.services[0].costPerHour, 1250);
  });

  test(name + ' rejects mixed delimiters and reports expected and actual headers', () => {
    assert.equal(read('type;id;name;extra\nci,a,A,\nservice;s;Shop;\ndepends;s;a;').ok, false);
    const message = read('# comment\n"bad,header";unexpected;fields\nx;y;z').report.errors.join(' ');
    assert.match(message, /type,id,name,extra/);
    assert.match(message, /bad,header.*unexpected.*fields/);
    assert.match(message, /Line 2/i);
  });
}

test('inventory detection respects quoted punctuation and gives the equipment guidance', () => {
  for (const sep of [';', '\t', ',']) {
    const header = ['"name"', '"CI ID"', '"description, of; the\titem"', 'Location'].join(sep);
    const result = importMap(header + '\na' + sep + 'b');
    assert.match(result.report.errors[0], /list of equipment/);
  }
  assert.match(importMap('"name;type;location"').report.errors[0], /type,id,name,extra/);
});
