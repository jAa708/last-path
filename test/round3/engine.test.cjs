const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze, proposeReslot } = require('../../src/engine/index.js');
const { importMap, exportCsv, whatIf, explainService } = require('../../src/engine/extras.js');

const MIN = 60_000;
const at = Date.UTC(2027, 0, 9);
const job = (key, start, end, ...cis) => ({ key, start: at + start * MIN, end: at + end * MIN, cis });
const map = (structure) => ({
  cis: ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id })),
  groups: [],
  services: [{ id: 'shop', name: 'Shop', costPerHour: 600, structure }],
});

test('merged live events do not mark a finished participant red', () => {
  const topology = map({ k: 1, of: ['ci:a', 'ci:b'] });
  const changes = [job('FIRST', 0, 30, 'a'), job('HANDOFF', 30, 90, 'a'), job('REPLICA', 0, 90, 'b')];
  const result = analyze({ topology, changes, now: at + 60 * MIN, bufferMin: 0 });
  assert.equal(result.totals.collisions, 1);
  assert.equal(result.perChange.HANDOFF.status, 'red');
  assert.equal(result.perChange.FIRST.status, 'green');
});

test('what-if preserves alternative partners as alternative causes', () => {
  const topology = map({ k: 1, of: ['ci:a', 'ci:b'] });
  const changes = [job('B1', 0, 60, 'b'), job('B2', 0, 60, 'b')];
  const result = whatIf({ topology, changes, candidate: job('NEW', 0, 60, 'a'), bufferMin: 0 });
  const [collision] = result.collisions;
  assert.ok(collision, 'the candidate takes the shop down with existing work');
  assert.deepEqual(collision.alternatives || [collision.with], [['B1'], ['B2']]);
});

test('what-if includes the candidate-induced no-spare period before its outage', () => {
  const topology = map({ k: 1, of: ['ci:a', 'ci:b', 'ci:c'] });
  const changes = [job('B', 0, 60, 'b'), job('C', 30, 60, 'c')];
  const result = whatIf({ topology, changes, candidate: job('NEW', 0, 60, 'a'), bufferMin: 0 });
  assert.equal(result.collisions.length, 1);
  assert.deepEqual(result.exposures.map((e) => [e.start, e.end]), [[at, at + 30 * MIN]]);
});

test('re-slot cannot move a collision onto another service under the same event ID', () => {
  const paths = { k: 1, of: ['ci:a', 'ci:b'] };
  const topology = map(paths);
  topology.services = [
    { id: 'high', name: 'High', costPerHour: 600, structure: { all: [paths, 'ci:c'] } },
    { id: 'low', name: 'Low', costPerHour: 60, structure: { all: [paths, 'ci:d'] } },
  ];
  const changes = [job('A', 90, 120, 'a'), { ...job('B', 0, 180, 'b'), locked: true }, job('C', 0, 30, 'c'), job('D', 90, 120, 'd')];
  const now = at - 60 * MIN;
  const before = analyze({ topology, changes, now, bufferMin: 0 });
  assert.deepEqual(before.collisions.map((event) => [event.id, event.services[0].id, event.costAtRisk]), [['collision:A+B', 'high', 300]]);
  const plan = proposeReslot({ topology, changes, now, bufferMin: 0,
    windows: [{ id: 'early', name: 'Early', start: at, end: at + 30 * MIN }] });
  const after = analyze({ topology, now, bufferMin: 0, changes: changes.map((change) => {
    const move = plan.moves.find((item) => item.key === change.key);
    return move ? { ...change, ...move.to } : change;
  }) });
  assert.deepEqual(after.collisions.map((event) => [event.id, event.services[0].id, event.costAtRisk]), [['collision:A+B', 'high', 300]]);
});

test('CSV export preserves whether a redundancy threshold was assumed', () => {
  const input = [
    'type,id,name,extra', 'service,shop,Shop,', 'ci,a,A,', 'ci,b,B,',
    'group,pair,Pair,', 'member,pair,a,', 'member,pair,b,', 'depends,shop,pair,',
  ].join('\n');
  const imported = importMap(input);
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.report.unconfirmedGroups, ['pair']);
  const roundTrip = importMap(exportCsv(imported.topology));
  assert.deepEqual(roundTrip.report.unconfirmedGroups, ['pair']);
});

test('healthy nested paths are not described as untouched in the diagram', () => {
  const topology = map({ k: 1, of: [{ k: 1, of: ['ci:a', 'ci:b'] }, 'ci:c'] });
  const diagram = explainService(topology, 'shop', { a: ['OPS-1'] });
  const [group] = diagram.elements;
  assert.equal(group.state, 'ok');
  assert.deepEqual(group.members[0].by, ['OPS-1']);
  assert.equal(group.members[0].state, 'up', 'the nested path still works');
  assert.equal(group.members[0].touched, true);
  assert.equal(group.members[1].touched, false);
  const drawn = group.state !== 'ok' || group.members.some((member) => member.state === 'down' || member.touched);
  assert.equal(drawn, true, 'the UI can distinguish a working but touched path from an untouched one');
});
