import assert from 'node:assert/strict';
import test from 'node:test';
import demo from '../../src/engine/demo.js';
import { analyze } from '../../src/engine/index.js';
import { history, SAMPLE_HISTORY } from '../../src/engine/demoHistory.js';

const day = 86_400_000;
const minute = 60_000;
const midnight = Date.parse('2026-12-21T00:00:00Z');
const now = midnight + day - minute;

test('the invented history is repeatable, separate from the demo schedule, and covers thirteen weeks', () => {
  const changes = history(now);
  const copy = history(midnight);
  assert.equal(SAMPLE_HISTORY, 'Sample history (invented)');
  assert.deepEqual(copy, changes);
  copy[0].cis.length = 0;
  assert.deepEqual(history(now), changes);

  const known = new Set(demo.topology().cis.map(({ id }) => id));
  const scheduleRefs = new Set(demo.changes(now).map(({ ref }) => ref));
  const weeks = Array(13).fill(0);
  assert.equal(new Set(changes.map(({ key }) => key)).size, changes.length);
  for (const { key, summary, cis, start, end } of changes) {
    assert.match(key, /^SAMPLE-\d{3}$/);
    assert.ok(!scheduleRefs.has(key));
    assert.ok(summary && cis.length && cis.every((ci) => known.has(ci)));
    assert.ok(now - 90 * day <= start && start < end && end < midnight);
    weeks[Math.floor((start - midnight + 89 * day) / (7 * day))]++;
  }
  assert.ok(weeks.every((count) => count >= 15 && count <= 20), weeks.join(', '));
  assert.ok(changes.some(({ rolling, batchSize }) => rolling && batchSize === 2));
  assert.ok(changes.some(({ downtimeMin }) => downtimeMin > 0));
});

test('the invented quarter has four joint outages and a mix of other outcomes', () => {
  const changes = history(now);
  const topology = demo.topology();
  const result = analyze({ topology, changes });
  assert.equal(result.collisions.length, 4);
  assert.ok(result.naive.length > result.collisions.length);
  assert.ok(result.exposures.length > 0);
  assert.ok(result.alone.length > 0);
  assert.equal(result.rollingFallback, false);
  assert.deepEqual(result.collisions.map(({ changes }) => changes.length).sort(), [2, 2, 2, 3]);
  const rollback = result.collisions.find(({ calendarFlags }) => !calendarFlags);
  assert.deepEqual(rollback.services.map(({ name, minutes }) => [name, minutes]), [['Warehouse scanning', 20]]);

  const recent = changes.filter(({ start }) => start >= now - 30 * day);
  const month = analyze({ topology, changes: recent });
  assert.ok(recent.length < changes.length);
  assert.equal(month.collisions.length, 2);
});
