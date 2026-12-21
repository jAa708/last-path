'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { importMap, exportCsv } = require('../src/engine/extras.js');

const header = 'type,id,name,extra';
const csv = (...rows) => [header, ...rows].join('\n');
const topology = (structure = 'ci:a', groups = []) => ({
  cis: ['a', 'b', 'c'].map((id) => ({ id })),
  groups,
  services: [{ id: 's', structure }],
});

function reject(input, ...patterns) {
  const r = importMap(input);
  assert.equal(r.ok, false);
  assert.equal(r.topology, null);
  for (const pattern of patterns) assert.match(r.report.errors.join('\n'), pattern);
}

function accept(input) {
  const r = importMap(input);
  assert.equal(r.ok, true, r.report.errors.join('\n'));
  return r;
}

test('import rejects empty maps and requires both a service and a CI in each format', () => {
  for (const empty of ['{}', { topology: {} }, header]) reject(empty, /at least one service/i, /at least one configuration item/i);
  reject({ cis: [{ id: 'a' }] }, /at least one service/i);
  reject(csv('ci,a,A'), /at least one service/i);
  reject({ services: [{ id: 's', structure: 'ci:a' }] }, /at least one configuration item/i);
  reject(csv('service,s,S', 'depends,s,a'), /at least one configuration item/i);
});

test('equivalent member paths cannot vote twice, including nested and inline groups', () => {
  const pair = (a, b) => ({ k: 1, of: [a, b] });
  const ab = { all: ['ci:a', 'ci:b'] };
  for (const structure of [
    { k: 2, of: ['ci:a', 'ci:a', 'ci:b'] },
    pair('ci:a', { all: ['ci:a'] }),
    pair(ab, { all: ['ci:b', { all: ['ci:a', 'ci:b'] }] }),
    pair(ab, { k: 2, of: ['ci:b', 'ci:a'] }),
    pair(pair('ci:a', 'ci:b'), { name: 'Alias', ...pair('ci:b', 'ci:a') }),
    { k: 2, of: [{ k: 1, of: ['ci:a', 'ci:b', 'ci:c'] }, pair(pair('ci:b', 'ci:a'), 'ci:c'), 'ci:c'] },
    { all: [pair('ci:c', pair('ci:a', 'ci:a'))] },
  ]) reject(JSON.stringify(topology(structure)), /duplicate member/i);
  const groups = [{ id: 'g', ...pair('ci:a', 'ci:b') }, { id: 'h', ...pair('ci:b', 'ci:a') }];
  reject(topology(pair('grp:g', 'grp:h'), groups), /duplicate member/i);
  reject(topology('ci:c', [{ id: 'g', ...pair('ci:a', 'ci:a') }]), /Group 'g'.*duplicate member/i);

  // Different requirements over the same CIs are different paths.
  accept(topology(pair(ab, pair('ci:a', 'ci:b'))));
  accept(topology(pair({ all: [pair('ci:a', 'ci:b'), 'ci:c'] }, pair(pair('ci:a', 'ci:b'), 'ci:c'))));
});

test('CSV distinguishes equivalent paths from two distinct paths sharing a component', () => {
  const rows = ['service,s,S', 'ci,a,A', 'ci,b,B', 'ci,c,C', 'group,g,Pair', 'depends,s,g'];
  reject(csv(...rows, 'member,g,a', 'member,g,a'), /duplicate member/i);
  reject(csv(...rows, 'member,g,a+b', 'member,g,b+a'), /duplicate member/i);
  reject(csv(...rows, 'member,g,a+b', 'member,g,a', 'depends,g,b'), /duplicate member/i);
  const result = accept(csv(...rows, 'member,g,a+c', 'member,g,b+c'));
  assert.deepEqual(result.report.unconfirmedGroups, ['g']);
  assert.equal(result.topology.groups[0].k, 1);
  const json = topology('grp:g', [{ id: 'g', of: [{ all: ['ci:c', 'ci:a'] }, { all: ['ci:c', 'ci:b'] }] }]);
  assert.deepEqual(accept(json).report.unconfirmedGroups, ['g']);
});

test('quoted CSV fields keep line breaks, commas, escaped quotes and comment-like data on round-trip', () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    const rows = [header, 'service,s,"Store, ""online""', '# still the name",users=12', 'ci,a,"First', 'Second",', 'depends,s,a'];
    const r = accept(rows.join(eol));
    assert.equal(r.topology.services[0].name, `Store, "online"${eol}# still the name`);
    assert.equal(r.topology.services[0].users, 12);
    assert.equal(r.topology.cis[0].name, `First${eol}Second`);
    assert.deepEqual(accept(exportCsv(r.topology)).topology, r.topology);
    reject([...rows, 'ci,not valid,B'].join(eol), /Line 7: invalid id/);
  }
  reject(csv('service,s,S', 'ci,a,"Unclosed', 'depends,s,a'), /Line 3: unclosed double quote/i);
  reject(csv('service,s,"S"x', 'ci,a,A', 'depends,s,a'), /Line 2: .*quote/);
});

test('CSV ids and references must use the permitted alphabet, with the source line on error', () => {
  for (const id of ['a+b', 'a:b', 'x y', 'ā', 'a/b', 'a|b', '" a "', '"a,b"']) {
    reject(csv('service,s,S', `ci,${id},A`, 'depends,s,a'), /Line 3: invalid id/);
  }
  for (const row of ['member,g,a+bad:id', 'depends,s,a++b', 'depends,s,+a', 'member,g!,a', 'depends,s?,a']) {
    reject(csv('ci,a,A', 'service,s,S', row), /Line 4: invalid id/);
  }
  accept(csv('service,S.a-Z_1,Store', 'ci,0,A', 'group,constructor,Single,k=1', 'member,constructor,0', 'depends,S.a-Z_1,constructor'));
});

test('JSON reports id and reference lines, including escaped characters, inline groups and wrapped maps', () => {
  const input = ['{"topology": {', '"cis": [{"name":"a+b", "id":', '"a\\u002bb"}],', '"groups": [{"id": "a b", "of": ["ci:a+b"]}],',
    '"services": [{"id":" s","structure":', '{"id":"bad=inline","k":1,"of":', '["grp:a b"]}}]}}'].join('\r\n');
  reject(input, /Line 3: invalid id "a\+b"/, /Line 4: invalid id "a b"/, /Line 5: invalid id " s"/,
    /Line 6: invalid id "bad=inline"/, /Line 7: invalid id "a b"/);
  reject(topology('ci:bad#id'), /Service 's': invalid id/);
  reject({ ...topology(), cis: [{ id: ['a'] }] }, /invalid id/);
  const repeated = ['{"cis":[{"id":"a","name":"ci:a!"}],', '"services":[{"id":"s","structure":{"all":[',
    '"ci:a!",', '"ci:a!"', ']}}]}'].join('\n');
  reject(repeated, /Line 3: invalid id/, /Line 4: invalid id/);
});

test('the 200,000-byte limit applies to compact UTF-8 after normalization in either format', () => {
  const base = accept(topology()).topology;
  base.cis[0].name = 'é😺';
  const padding = 200000 - Buffer.byteLength(JSON.stringify(base), 'utf8');
  base.cis[0].name += 'x'.repeat(padding);
  assert.equal(Buffer.byteLength(JSON.stringify(accept(JSON.stringify(base, null, 2)).topology)), 200000);
  base.cis[0].name += 'x';
  assert.ok(JSON.stringify(base).length < 200000);
  reject(base, /200,001 UTF-8 bytes.*200,000 bytes/);

  const build = (name) => csv('service,s,S', `ci,a,${name}`, 'depends,s,a');
  const n = Buffer.byteLength(JSON.stringify(accept(build('é')).topology));
  const name = 'é' + 'x'.repeat(200000 - n);
  accept(build(name));
  reject(build(name + 'x'), /200,001 UTF-8 bytes/);
});

test('CSV dependency expansion is charged once per path, including its JSON separators', () => {
  const ids = Array.from({ length: 150 }, (_, i) => `a${i}`);
  const lines = ['service,s,S', 'group,g,G,k=1', 'depends,s,g', ...ids.map((id) => `ci,${id},${id}`),
    ...ids.map((id) => `member,g,${id}`)];
  const map = accept(csv(...lines)).topology;
  const deps = ids.map((id) => `ci:${id}`);
  map.groups[0].of = deps.map((node) => ({ all: [node, ...deps] }));
  const bytes = Buffer.byteLength(JSON.stringify(map), 'utf8');
  assert.ok(bytes > 200000);
  reject(csv(...lines, ...ids.map((id) => `depends,g,${id}`)), new RegExp(bytes.toLocaleString('en-US') + ' UTF-8 bytes'));
});

test('storage depth counts objects and arrays in the saved topology including its root', () => {
  const nest = (n) => (n ? { all: [nest(n - 1)] } : 'ci:a');
  // Root, groups, group and of contribute 4 levels, plus an object and an array per series.
  const atLimit = topology('grp:g', [{ id: 'g', k: 1, of: [nest(4)] }]);
  accept({ topology: atLimit });
  // Root, services and service contribute 3 levels before the series.
  reject(topology(nest(5)), /\d+ UTF-8 bytes and 13 levels.*12 levels/);
  let deep = 'ci:a';
  for (let i = 0; i < 1000; i += 1) deep = { all: [deep] };
  reject(JSON.stringify(topology(deep)), /2003 levels/);
});
