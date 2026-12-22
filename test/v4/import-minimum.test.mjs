import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { importMap } = createRequire(import.meta.url)('../../src/engine/extras.js');

const file = (extra) => `type,id,name,extra
ci,w1,Web 1,
ci,w2,Web 2,
ci,w3,Web 3,
group,g-web,Web servers,${extra}
member,g-web,w1
member,g-web,w2
member,g-web,w3
service,shop,Shop,
depends,shop,g-web
`;

test('a bare number on a group row is its minimum, the same as k=', () => {
  for (const extra of ['2', ' 2 ', 'k=2']) {
    const { ok, topology, report } = importMap(file(extra));
    assert.equal(ok, true, extra);
    assert.equal(topology.groups[0].k, 2, extra);
    assert.equal(topology.groups[0].kAssumed, undefined, extra);
    assert.deepEqual(report.unconfirmedGroups, [], extra);
    assert.deepEqual(report.warnings, [], extra);
  }
});

test('a blank minimum is still an assumption, and any other word is still named as ignored', () => {
  const blank = importMap(file(''));
  assert.equal(blank.topology.groups[0].k, 1);
  assert.equal(blank.topology.groups[0].kAssumed, true);
  const word = importMap(file('two'));
  assert.equal(word.topology.groups[0].kAssumed, true);
  assert.match(word.report.warnings.join('\n'), /'two' is not a group setting and was ignored/);
});

test('a bare number that no group can meet is refused, not rounded', () => {
  const { ok, report } = importMap(file('9'));
  assert.equal(ok, false);
  assert.match(report.errors.join('\n'), /9/);
});
