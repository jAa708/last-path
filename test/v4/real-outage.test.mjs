import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { site, svc } from '../v3/site.mjs';

const { realOutage, CHANGES, TOPOLOGY } = await import('../../src/backend/realOutage.js');
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const clock = (t) => new Date(t).toISOString().slice(0, 16);

test('the real outage lasts the minutes the report gives, computed by the engine', () => {
  const { scenarios, services, windows, zone } = realOutage();
  assert.equal(zone, 'UTC');
  assert.deepEqual(services.map((s) => [s.name, s.gates.map((g) => [g.k, g.lanes.length])]), [['Number profile lookup', [[1, 2]]]]);
  const down = scenarios.now.findings.filter((f) => f.kind === 'down');
  assert.deepEqual(down.map((f) => [clock(f.start), clock(f.end)]), [['2026-11-19T13:27', '2026-11-19T14:39']]);
  assert.equal((down[0].end - down[0].start) / 60_000, 72);
  assert.deepEqual(down[0].changes, [['Maintenance 1', 'Maintenance 2']]);
  assert.ok(down[0].start >= windows[0].start && down[0].end <= windows[0].end, 'the picture covers the outage');
  // The drawing closes a lane while a change holds it. Both lanes are closed for exactly the minutes the engine calls down.
  for (const drawn of Object.values(scenarios)) {
    for (let t = windows[0].start; t < windows[0].end; t += 60_000) {
      const closed = new Set(drawn.changes.filter((c) => c.start <= t && t < c.until).flatMap((c) => c.items));
      const isDown = drawn.findings.some((f) => f.kind === 'down' && f.start <= t && t < f.end);
      assert.equal(closed.size === 2, isDown, `${clock(t)}: ${closed.size} lanes closed`);
    }
  }
});

test('the offered time moves only the second maintenance, keeps its length and clears the outage', () => {
  const { scenarios, replay } = realOutage();
  assert.deepEqual(scenarios.plan.totals, { outages: 0, noSpare: 0 });
  const [first, second] = ['Maintenance 1', 'Maintenance 2'].map((k) => scenarios.plan.changes.find((c) => c.key === k));
  assert.equal(first.moved, undefined);
  assert.equal(second.moved, true);
  assert.equal(second.end - second.start, CHANGES[1].end - CHANGES[1].start);
  assert.ok(second.start >= first.end);
  assert.match(replay.offer, new RegExp(`^Maintenance 2 would start at ${clock(second.start).slice(11)}`));
});

test('the page says what the report gives, what is assumed, and where to read it', () => {
  const { replay } = realOutage();
  assert.match(replay.facts, /From the report: .*72 minutes\. Assumed: when each maintenance was booked/);
  assert.match(replay.facts, /only warn about work that is in Jira/);
  const sample = read('samples/real-world/two-database-nodes.csv');
  assert.ok(sample.includes(replay.source.url), 'the same source as the sample map');
  assert.ok(sample.includes('13:27 to 14:39 UTC'));
  assert.deepEqual(TOPOLOGY.cis.map((c) => c.id), ['db-node-1', 'db-node-2']);
});

site('the real outage never touches the site: the board stays empty after it is drawn', async () => {
  realOutage();
  const board = await svc.board();
  assert.equal(board.empty, true);
});

test('the reader can always go back, and a change in the replay is not a link to Jira', () => {
  const main = read('path-view/main.js');
  assert.match(main, /Back to your changes/);
  assert.match(main, /!state\.view\.replay && lane\.by\.length === 1/);
  assert.match(read('src/index.js'), /ui\.define\('realOutage'/);
  assert.match(read('src/frontend/board.jsx'), /if \(data\.empty\) \{ tellPathView\('replay', \{\}\); return; \}/);
});
