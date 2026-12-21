import assert from 'node:assert/strict';
import { site as S, newRule, newFreeze } from './h.mjs';

const { site, svc, now } = S;
site('F6a: a weekly window added on a later visit to setup can be saved', async () => {
  let g = await svc.windowsGet();
  let r = await svc.windowsSave({ revision: g.revision, rules: [...g.rules, newRule([...g.rules, ...g.freezes])], freezes: g.freezes });
  assert.equal(r.ok, true, r.errors.join(' '));
  g = await svc.windowsGet();
  r = await svc.windowsSave({ revision: g.revision, rules: [...g.rules, newRule([...g.rules, ...g.freezes])], freezes: g.freezes });
  assert.equal(r.ok, true, `server answers: ${r.errors.join(' ')}`);
});

site('F6b: a freeze added on a later visit can be saved', async () => {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const freeze = () => ({ ...newFreeze([...g.rules, ...g.freezes]), startDate: day(now + 2 * 864e5), endDate: day(now + 3 * 864e5) });
  let g = await svc.windowsGet();
  let r = await svc.windowsSave({ revision: g.revision, rules: g.rules, freezes: [freeze()] });
  assert.equal(r.ok, true, r.errors.join(' '));
  g = await svc.windowsGet();
  const kept = g.freezes.map((f) => ({ id: f.id, name: f.name, startDate: day(f.start), startTime: '08:00', endDate: day(f.end), endTime: '20:00' }));
  r = await svc.windowsSave({ revision: g.revision, rules: g.rules, freezes: [...kept, freeze()] });
  assert.equal(r.ok, true, `server answers: ${r.errors.join(' ')}`);
});
