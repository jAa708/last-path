// GitLab restarted its read replicas one at a time on 3 December 2026. With "1 of 2 is enough" every step looks fine.
// With "both are needed" every step is downtime to approve. The import asks for that number.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import engine from '../../src/engine/index.js';
import extras from '../../src/engine/extras.js';

const text = readFileSync(new URL('../../samples/real-world/gitlab-read-pool.csv', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const at = (time) => Date.parse(`2026-12-03T${time}:00Z`);
// Minutes at 100 % from the table in the correction, before the switchover changed the pool.
const changes = [
  { key: 'restart-103', cis: ['patroni-sec-v18-103'], start: at('08:18'), end: at('08:26') },
  { key: 'restart-104', cis: ['patroni-sec-v18-104'], start: at('08:48'), end: at('08:54') },
];
const run = (csv) => {
  const map = extras.importMap(csv);
  assert.equal(map.ok, true, map.report.errors.join('\n'));
  return { map, result: engine.analyze({ topology: map.topology, changes, bufferMin: 0, now: at('08:00') }) };
};

test('the import does not guess in silence: it asks how many read replicas are enough', () => {
  assert.deepEqual(run(text).map.report.unconfirmedGroups, ['g-read-pool']);
});

test('if one replica is enough, each restart leaves the service on its last path and nothing is down', () => {
  const { result } = run(text.replace('patroni-sec-v18,\n', 'patroni-sec-v18,k=1\n'));
  assert.deepEqual([result.totals.collisions, result.totals.alone], [0, 0]);
});

test('if both are needed, as it turned out, each restart is downtime that somebody has to approve', () => {
  const { result } = run(text.replace('patroni-sec-v18,\n', 'patroni-sec-v18,k=2\n'));
  assert.deepEqual(result.alone.map((e) => e.changes).flat().sort(), ['restart-103', 'restart-104']);
  assert.deepEqual(result.alone.flatMap((e) => e.services.map((s) => s.minutes)).sort((a, b) => a - b), [6, 8]);
});
