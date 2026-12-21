// Director polish after the careo of fix round 3: demo writes wait out a rate limit once, user edits never
// replay a PUT, and minutes shown to people carry at most one decimal while pricing keeps exact intervals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { site, item, api, from, start, time, minute } from './site.mjs';
const remote = await import('../../src/backend/jira.js');
const engine = (await import('../../src/engine/index.js')).default;

const reply = (status, data) => ({ ok: status === 200 || status === 204, status, text: async () => JSON.stringify(data) });
function hook(t, who, check) {
  const client = api[who]();
  t.mock.method(api, who, () => ({
    requestJira: (path, opts) => check(path, opts, () => client.requestJira(path, opts)),
  }));
}

site('careo-3 · a demo PUT waits out one rate limit and lands; no internal option reaches Jira', async (t) => {
  const row = item();
  let calls = 0;
  let leaked = false;
  hook(t, 'asApp', (path, opts, next) => {
    if (opts?.method === 'PUT') {
      if ('replayOn429' in (opts || {})) leaked = true;
      if (++calls === 1) return reply(429, {});
    }
    return next();
  });
  await remote.updateFields(row.id, { [from]: time(start + 30 * minute) }, Date.now() + 5000, true);
  assert.equal(calls, 2);
  assert.equal(leaked, false);
  assert.equal(row.fields[from], time(start + 30 * minute));
});

site('careo-3 · a user PUT still refuses to replay after a rate limit', async (t) => {
  const row = item();
  let calls = 0;
  hook(t, 'asUser', (path, opts, next) => {
    if (opts?.method === 'PUT' && ++calls === 1) return reply(429, {});
    return next();
  });
  await assert.rejects(remote.updateFields(row.id, { [from]: time(start + 30 * minute) }, Date.now() + 5000, false),
    (e) => e.status === 429 && e.deferred);
  assert.equal(calls, 1);
  assert.equal(row.fields[from], time(start));
});

test('careo-3 · minutes on screen carry at most one decimal; a short real overlap never shows 0', () => {
  const topology = {
    cis: [['a', 'Server A', 'DC1'], ['b', 'Server B', 'DC2']],
    groups: [{ id: 'g', name: 'Pair', k: 1, of: ['ci:a', 'ci:b'] }],
    services: [{ id: 'shop', name: 'Shop', users: 10, costPerHour: 600, structure: { all: ['grp:g'] } }],
  };
  const t0 = Date.UTC(2027, 0, 16, 1, 0);
  for (const [ms, shown] of [[10 * 1000, 0.2], [2 * 1000, 0.1], [90 * 60 * 1000 + 20 * 1000, 90.3]]) {
    const changes = [
      { key: 'A-1', cis: ['a'], start: t0, end: t0 + ms },
      { key: 'B-1', cis: ['b'], start: t0, end: t0 + ms },
    ];
    const res = engine.analyze({ topology, changes, bufferMin: 0 });
    const shop = res.collisions[0].services.find((s) => s.id === 'shop');
    assert.equal(shop.minutes, shown, `${ms} ms`);
    assert.equal(String(shop.minutes).split('.')[1]?.length ?? 0, shown % 1 ? 1 : 0);
  }
});
