import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import engine from '../../src/engine/index.js';
import extras from '../../src/engine/extras.js';
import { materialize, validateWindows } from '../../src/backend/windows.js';
import { site, svc, item, enable, map, now, start, minute, day, store, memory, features,
  handlers, subject, stored, payload, context, time } from './site.mjs';

const rule = { id: 'night', name: 'Overnight', weekday: 2, start: '23:00', end: '02:00' };
const freeze = { id: 'hold', name: 'Close', start, end: start + 60 * minute };
const window = { id: 'one', name: 'Night', weekday: 2, start: '00:00', end: '06:00' };
const request = { rules: [rule], freezes: [freeze] };
const job = (key, ci, a, b, bufferMin) => ({ key, cis: [ci], start: a * minute, end: b * minute, bufferMin });
const words = (n) => 'x'.repeat(n);
const pair = [job('A', 'a', 60, 120, 0), job('B', 'b', 125, 180, 120)];

// A package.json with "type": "module" under src/ changes how the Forge bundler imports CommonJS packages:
// development 2.25.0 failed with "out_namespaceObject is not a constructor" (the default export of @forge/resolver).
test('no package.json under src changes the module type the Forge bundler sees', () => {
  for (const dir of ['', 'engine/', 'backend/', 'frontend/']) {
    assert.equal(existsSync(new URL('../../src/' + dir + 'package.json', import.meta.url)), false, 'src/' + dir + 'package.json');
  }
  assert.equal(typeof engine.analyze, 'function');
  assert.equal(typeof handlers.uiHandler.board, 'function');
});

site('four weeks of overnight windows and dated freezes, sorted with stable occurrence ids', async () => {
  const r = await handlers.adminHandler.windowsSave({ payload: { ...request, revision: (await svc.windowsGet()).revision } });
  const { data } = await handlers.adminHandler.windowsGet({});
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.upcoming, data.upcoming);
  assert.deepEqual(data.rules, request.rules);
  assert.deepEqual(data.freezes, request.freezes);
  assert.deepEqual(data.upcoming.map((w) => w.type), ['freeze', ...Array(4).fill('maintenance')]);
  assert.equal(new Set(data.upcoming.map((w) => w.id)).size, 5);
  assert.equal(data.upcoming[1].end - data.upcoming[1].start, 180 * minute);
});

site('the next four weeks roll over without moving an absolute freeze or any real change', async (_, advance) => {
  const i = item();
  await enable();
  const fixed = { ...freeze, start: start + 14 * day, end: freeze.end + 14 * day };
  const { upcoming } = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [rule], freezes: [fixed] });
  advance(7 * day);
  await svc.board({ persist: true });
  const updated = await store.getWindows();
  assert.equal(updated[0].start, upcoming[0].start + 7 * day);
  assert.equal(updated.find((w) => w.type === 'freeze').start, fixed.start);
  assert.equal(stored(i).start, start);
});

site('first import gets editable weekend rules, later imports preserve explicit empty rules', async () => {
  memory.clear();
  await features.importApply(features.TINY_SAMPLE, [], false, 'America/Bogota');
  const { rules, upcoming } = await svc.windowsGet();
  assert.deepEqual(rules.map((r) => [r.weekday, r.start, r.end]), [[6, '00:00', '06:00'], [0, '00:00', '06:00']]);
  assert.equal(upcoming.length, 8);
  assert.equal(new Date(upcoming[0].start).getUTCHours(), 5);
  await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [], freezes: [] });
  await features.importApply(features.TINY_SAMPLE, [], false, 'UTC');
  const { revision, ...empty } = await svc.windowsGet();
  assert.ok(revision);
  assert.deepEqual(empty, { rules: [], freezes: [], upcoming: [] });
});

site('old automatic weekend migrates on board load and drops the demo anchor', async () => {
  memory.set('settings', { tz: 'UTC', autoWindows: true, saturday: start });
  await svc.board({ persist: true });
  const s = await store.getSettings();
  assert.equal(s.saturday, undefined);
  assert.equal(s.autoWindows, undefined);
  assert.equal(s.windowRules.length, 2);
  assert.equal((await store.getWindows()).length, 8);
});

for (const [name, patch] of Object.entries({
  '15 weekly rules': { rules: Array(15).fill(rule) },
  '21 freezes': { freezes: Array(21).fill(freeze) },
  'non-array rules': { rules: 'bad' },
  'blank name': { rules: [{ ...rule, name: '  ' }] },
  '61 character freeze': { freezes: [{ ...freeze, name: words(61) }] },
  'duplicate ids': { rules: [rule, rule] },
  'non-integer weekday': { rules: [{ ...rule, weekday: 2.5 }] },
  'weekday 7': { rules: [{ ...rule, weekday: 7 }] },
  'hour 24': { rules: [{ ...rule, start: '24:00' }] },
  'minute 60': { rules: [{ ...rule, end: '01:60' }] },
  'undated freeze': { freezes: [{ ...freeze, start: time(start) }] },
  'zero length freeze': { freezes: [{ ...freeze, end: freeze.start }] },
  'freeze beyond 400 days': { freezes: [{ ...freeze, end: now + 400 * day + 1 }] },
})) {
  site('reject ' + name + ' before publishing a new revision', async () => {
    const rev = await store.getRevision();
    const res = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, ...request, ...patch });
    assert.equal(res.ok, false);
    assert.ok(res.errors.length);
    assert.equal(await store.getRevision(), rev);
  });
}

test('accepts 14 rules, 20 freezes, 60-character names and the 400-day boundary', () => {
  const rules = Array.from({ length: 14 }, (_, i) => ({ ...rule, id: 'r' + i, name: words(60) }));
  const freezes = Array.from({ length: 20 }, (_, i) => ({ ...freeze, id: 'f' + i, end: now + 400 * day }));
  assert.deepEqual(validateWindows({ rules, freezes }, now).errors, []);
});

for (const [label, date, hours] of [['spring gap', '2027-03-13', 5], ['autumn fold', '2027-11-06', 7]]) {
  test('America/New_York ' + label + ' keeps local endpoints', () => {
    const upcoming = materialize({ tz: 'America/New_York', windowRules: [{ ...window, weekday: 0 }] }, Date.parse(date + 'T12:00Z'));
    assert.equal(upcoming.length, 4);
    assert.equal(upcoming[0].end - upcoming[0].start, hours * 60 * minute);
    assert.equal(upcoming[1].end - upcoming[1].start, 6 * 60 * minute);
    assert.notEqual(upcoming[1].start - upcoming[0].start, 7 * day);
  });
}

test('the previous overnight occurrence is active, and equal endpoints never open a day', () => {
  const empty = { ...rule, weekday: 1, end: '23:00' };
  assert.match(validateWindows({ rules: [empty], freezes: [] }).errors[0], /different/);
  assert.deepEqual(materialize({ tz: 'UTC', windowRules: [empty] }, start), []);
  const w = materialize({ tz: 'UTC', windowRules: [{ ...rule, weekday: 1, end: '03:00' }] }, start);
  assert.ok(w[0].start < start && w[0].end > start);
  assert.equal(w[0].end - w[0].start, 240 * minute);
});

site('an overlapping freeze appears on the board and prevents re-slot including rollback', async () => {
  item();
  item('b');
  await enable();
  await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [window], freezes: [{ ...freeze, start: start - 2 * 60 * minute, end: start + 4 * 60 * minute }] });
  const b = await svc.board();
  assert.equal(b.windows[0].timeline.bands[0].type, 'freeze');
  const p = await svc.propose(context);
  assert.equal(p.moves.length, 1);
  assert.ok(p.moves[0].to.start >= start + 7 * day - 2 * 60 * minute);
});

site('window edits invalidate old plans even if they leave all change rows intact', async () => {
  item();
  item('b');
  await enable();
  const p = await svc.propose(context);
  await svc.windowsSave({ ...request, revision: (await svc.windowsGet()).revision });
  await assert.rejects(svc.apply(context, p.id), /out of date/);
});

site('a freeze beyond the display horizon still blocks the tail of the final window', async () => {
  const horizon = now + 28 * day;
  const last = { ...rule, weekday: 1, start: '11:30', end: '13:00' };
  const freezes = [0, 7, 14, 21, 28].map((offset) => ({
    id: 'f' + offset, name: 'Hold', start: now + offset * day + minute, end: now + offset * day + 61 * minute,
  }));
  const r = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, rules: [last], freezes });
  assert.ok(r.upcoming.some((w) => w.end > horizon));
  assert.ok(!r.upcoming.some((w) => w.id === 'f28'));
  item();
  item('b');
  await enable();
  assert.equal((await svc.propose(context)).moves.length, 0);
  assert.match(await features.checkWindowText({ cis: 'a', start: time(horizon) }), /Hold/);
});

for (const n of [-1, 481, 1.5, '0', null, false]) {
  site('reject invalid site buffer ' + JSON.stringify(n), async () => {
    const r = await svc.setBuffer({ minutes: n });
    assert.equal(r.ok, false);
    assert.match(r.error, /480/);
    assert.equal((await store.getSettings()).bufferMin, 30);
  });
}

site('manual override survives default edits and missing payload, null goes back to inheritance', async () => {
  const i = item();
  const v = await svc.saveChange(subject(i), { ...payload, bufferMin: 0 });
  assert.deepEqual([v.bufferMin, v.defaultBufferMin, v.origin], [0, 30, 'manual']);
  await svc.setBuffer({ minutes: 480 });
  const edit = await svc.saveChange(subject(i), payload);
  assert.deepEqual([edit.bufferMin, edit.defaultBufferMin], [0, 480]);
  await svc.saveChange(subject(i), { ...payload, bufferMin: null });
  const b = await svc.board();
  assert.equal(b.bufferMin, 480);
  assert.equal(b.changes[0].bufferMin, 480);
  await svc.setBuffer({ minutes: 0 });
  assert.equal((await svc.issueView(subject(i))).bufferMin, 0);
});

site('invalid change buffer prevents even the local save', async () => {
  const i = item();
  await assert.rejects(svc.saveChange(subject(i), { ...payload, bufferMin: 481 }), /480/);
  assert.equal(stored(i), undefined);
});

site('buffer change invalidates plans, alters collisions, facts and Jira property verdict', async () => {
  const i = item();
  item('b', start + 70 * minute);
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.before.collisions, 1);
  await svc.boardMaintenance();
  assert.equal(i.props['last-path'].verdict, 'outage');
  const sig = memory.get('facts-cache').sig;
  await svc.setBuffer({ minutes: 0 });
  await assert.rejects(svc.apply(context, plan.id), /out of date/);
  await svc.boardMaintenance();
  assert.equal(i.props['last-path'].verdict, 'safe');
  assert.notEqual(memory.get('facts-cache').sig, sig);
  assert.equal((await svc.board()).totals.collisions, 0);
});

site('the live lozenge respects a zero default and a longer override after end', async (_, advance) => {
  const i = item();
  const j = item();
  await svc.setBuffer({ minutes: 0 });
  await svc.saveChange(subject(i), payload);
  await svc.saveChange(subject(j), { ...payload, bufferMin: 90 });
  advance(start + 180 * minute - now);
  assert.equal((await features.issueStatus(i.id)).status.value.label, 'Done');
  assert.equal((await features.issueStatus(j.id)).status.value.label, 'Safe');
});

site('Rovo text and what-if cite the actual buffer in use', async () => {
  const i = item();
  await svc.setBuffer({ minutes: 11 });
  await svc.saveChange(subject(i), { ...payload, bufferMin: 42 });
  assert.match(await svc.changeText(i.key), /42 minutes for rollback/);
  assert.match(await features.whatIfMoveText({ issueKey: i.key, newStart: time(start) }), /42 minutes for rollback/);
  assert.match(await features.checkWindowText({ cis: 'a', start: time(start) }), /11 minutes for rollback/);
});

test('the engine respects a zero override even when the default is longer', () => {
  assert.equal(engine.analyze({ topology: map, changes: pair, bufferMin: 480 }).totals.collisions, 0);
  const changes = [{ ...pair[0], bufferMin: 6 }, pair[1]];
  const r = engine.analyze({ topology: map, changes, bufferMin: 0 });
  assert.equal(r.collisions[0].services[0].minutes, 1);
  assert.equal(r.naiveCount, 0);
});

test('re-slot uses the moved change buffer at both the window end and a freeze boundary', () => {
  const input = { topology: map, bufferMin: 0, changes: [job('A', 'a', 60, 120, 20), { ...job('B', 'b', 60, 120, 0), locked: true }] };
  const slot = { start: 180 * minute, end: 260 * minute };
  assert.equal(engine.proposeReslot({ ...input, windows: [slot] }).moves.length, 1);
  assert.equal(engine.proposeReslot({ ...input, windows: [{ ...slot, end: 259 * minute }] }).moves.length, 0);
  assert.equal(engine.proposeReslot({ ...input, windows: [slot, { type: 'freeze', start: 259 * minute, end: 270 * minute }] }).moves.length, 0);
});

test('timeline and what-if keep the candidate and other change buffers independent', () => {
  const w = { start: 0, end: 300 * minute };
  assert.deepEqual(extras.timeline({ changes: pair, window: w }).rows.map((r) => r.bufferPct), [0, 40]);
  const q = { topology: map, candidate: pair[0], changes: [pair[1]], bufferMin: 240 };
  assert.deepEqual(extras.whatIf(q).collisions, []);
  assert.ok(extras.whatIf({ ...q, now: 121 * minute }).error);
});

test('facts retain the sentence and include service, cost, verdict and solo effects', () => {
  const changes = [job('A', 'a', 0, 60, 45)];
  const [f] = extras.sensitivity({ topology: map, changes, now: 61 * minute, bufferMin: 0 }).facts;
  assert.match(f.sentence, /Shop/);
  assert.deepEqual(f.effect, { extraOutages: 1, services: ['Shop'], extraCost: 1050, changedVerdicts: 1,
    aloneServices: ['Shop'], spareShift: [], plannedDowntimeServices: [] });
  assert.equal(extras.sensitivity({ topology: map, changes, now: 105 * minute }).facts.length, 0);
});

test('a covered combination changes two verdicts and costs nothing extra', () => {
  const topology = { ...map, groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:c'] }],
    services: [{ ...map.services[0], structure: { all: ['grp:pair', 'ci:x'] } }] };
  const changes = ['a', 'b', 'x'].map((x) => job(x, x, 0, 60));
  const [f] = extras.sensitivity({ topology, changes }).facts;
  assert.deepEqual(f.effect.plannedDowntimeServices, ['Shop']);
  assert.deepEqual([f.effect.extraCost, f.effect.changedVerdicts, f.effect.extraOutages], [0, 2, 0]);
});

test('service losing its no-spare period is identified without naming any change', () => {
  const topology = { ...map, groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:c'] }] };
  const changes = ['a', 'b'].map((x) => job('private-' + x, x, 0, 60, 0));
  const [f] = extras.sensitivity({ topology, changes }).facts;
  assert.deepEqual(f.effect.spareShift, ['Shop']);
  assert.doesNotMatch(JSON.stringify(f.effect), /private/);
});

test('re-slot joining separated periods agrees with full analysis and avoids creating new downtime', () => {
  const changes = [job('A', 'a', 60, 120), job('B', 'b', 60, 120), job('C', 'b', 200, 270), job('D', 'a', 330, 400)];
  const windows = [{ name: 'Next', start: 180 * minute, end: 520 * minute }];
  const p = engine.proposeReslot({ topology: map, changes, windows, bufferMin: 0 });
  assert.ok(p.moves.length);
  const moved = changes.map((c) => ({ ...c, ...p.moves.find((m) => m.key === c.key)?.to }));
  const { totals } = engine.analyze({ topology: map, changes: moved, bufferMin: 0 });
  assert.deepEqual(p.after, { collisions: totals.collisions, exposures: totals.exposures, costAtRisk: totals.costAtRisk,
    noSpareServices: 1 }); // Either job alone uses Shop's spare.
  assert.equal(totals.collisions, 0);
});

test('independent period optimization agrees with forcing a full sweep for every candidate', () => {
  const windows = [0, 1, 2].map((i) => ({ name: 'Period ' + i, start: (60 + i * 330) * minute, end: (330 + i * 330) * minute }));
  // A job on unused c joins every component without altering any service,
  // adding no interior time boundary or candidate and forcing the full scan.
  const bridge = job('ALL', 'c', 1, 1200, 0);
  for (let n = 0; n < 10; n++) {
    const changes = Array.from({ length: 9 }, (_, i) => {
      const t = 60 + 330 * Math.floor(i / 3) + (i * 13 + n * 17) % 80;
      return job('J' + i, i % 2 ? 'a' : 'b', t, t + 45, (i + n) % 3 * 20);
    });
    const options = { topology: map, windows, maxMoves: 4 };
    assert.deepEqual(engine.proposeReslot({ ...options, changes }),
      engine.proposeReslot({ ...options, changes: [...changes, bridge] }));
  }
});
