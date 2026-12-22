import test from 'node:test';
import assert from 'node:assert/strict';
import E from '../../src/engine/index.js';
import demo from '../../src/engine/demo.js';
import { site, svc, item, start, minute, context, store } from '../v3/site.mjs';

const topology = { services: [
  { id: 'shop', name: 'Shared', structure: { k: 1, of: ['ci:a', 'ci:b'] } },
  { id: 'store', name: 'Shared', structure: { k: 1, of: ['ci:b', 'ci:c'] } },
] };
const services = E.compileServices(topology);
const work = { key: 'mine', cis: ['a'], start, end: start + minute };
const other = { key: 'prior', cis: ['b'], start: start - 60 * minute, end: start - 10 * minute, bufferMin: 10 };

test('the closest previous rollback on a directly shared service qualifies from 0 up to but excluding 30 minutes', () => {
  const info = (offset) => E.startContext({ ...work, start: start + offset }, [other], services, 60);
  assert.deepEqual(info(-1), {});
  assert.deepEqual(info(0), { startsAsEnds: { key: 'prior', endsAt: start } });
  assert.deepEqual(info(30 * minute - 1), info(0));
  assert.deepEqual(info(30 * minute), {});
  const ends = [
    { ...other, key: 'early', end: other.end - 5 * minute }, other,
    { ...other, key: 'unrelated', cis: ['c'], end: other.end + 1 },
    { ...other, key: work.key, end: other.end + 2 },
  ];
  const later = { ...work, start: start + minute };
  assert.deepEqual(E.startContext(later, ends, services, 30, () => undefined, (ms) => new Date(ms).toISOString()),
    { startsAsEnds: { endsAt: new Date(start).toISOString() } });
  assert.deepEqual(E.startContext(later, [ends[2]], services, 30), {});
});

test('the plan compares final destinations, including exact times and per-job rollback', () => {
  const sat = Date.UTC(2027, 0, 2, 5);
  const input = { topology: demo.topology(), changes: demo.changes(sat).map((c) => ({ ...c, key: c.ref })),
    windows: demo.windows(sat), now: sat - 1440 * minute, timeZone: 'America/Bogota' };
  const plan = E.proposeReslot(input);
  assert.deepEqual(plan.moves.map((m) => [m.key, (m.to.start - sat) / minute, (m.to.end - sat) / minute]), [
    ['D05', 150, 210], ['D03', 0, 40], ['D04', 70, 110],
    ['D01', 180, 300], ['D06', 60, 120], ['D08', 120, 180],
  ]);
  const get = (key) => plan.moves.find((m) => m.key === key).startsAsEnds;
  assert.deepEqual(get('D04'), { key: 'D03', endsAt: sat + 70 * minute });
  assert.deepEqual(get('D01'), { key: 'D02', endsAt: sat + 180 * minute });
  assert.equal(get('D03'), undefined);
});

site('propose includes the visible Jira key and omits it completely for hidden work', async () => {
  const a = item('a', start - 120 * minute);
  const b = item('b', start - 120 * minute);
  b.labels.push('last-path-pinned');
  for (const [row, ci] of [[a, 'a'], [b, 'b']]) {
    await store.putChange({ id: row.id, key: row.key, cis: [ci], start: start - 120 * minute, end: start - 30 * minute });
  }
  const [move] = (await svc.propose(context)).moves;
  assert.equal(move.key, a.key);
  assert.equal(move.to.start, start);
  assert.deepEqual(move.startsAsEnds, { key: b.key, endsAt: start });
  b.security = true;
  const plan = await svc.propose(context);
  assert.deepEqual(plan.moves[0].startsAsEnds, { endsAt: start });
  assert.ok(!JSON.stringify(plan).includes(b.key));
});
