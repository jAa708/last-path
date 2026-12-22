// Words people and coding agents actually send: "tonight 22:00", "the storage
// arrays", an accepted reboot. Each one used to end in a refusal or a dead end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { site, start, minute, day, time, jira, store, map, svc, handlers, context, item, enable, confirmGroup } from '../v3/site.mjs';
import { parseTime } from '../../src/backend/time.js';
import { looseWords } from '../../src/backend/planningTools.js';

const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const run = async (action, args) => {
  const reply = await handlers[action](args, { principal: context });
  const [prose, body] = reply.split('```json\n');
  return { prose, data: JSON.parse(body.replace(/```\s*$/, '')) };
};
const at = (text, clock, settings = { tz: 'America/Bogota' }) => {
  test.mock.timers.enable({ apis: ['Date'], now: Date.parse(clock) });
  try { return parseTime(text, settings).ms; } finally { test.mock.timers.reset(); }
};
const night = { name: 'Night', type: 'maintenance', id: 'slot', start, end: start + 300 * minute };
const local = (ms) => Number.isFinite(ms) ? new Date(ms - 5 * 3600000).toISOString().slice(0, 16) : 'unread';

test('Dates · tonight, today, tomorrow and this evening are read on the site clock', () => {
  const monday = '2027-01-04T15:00:00Z'; // 10:00 in Bogota
  const cases = {
    'tonight 22:00': '2027-01-04T22:00', 'Tonight at 10pm': '2027-01-04T22:00', '22:00 tonight': '2027-01-04T22:00',
    'tonight 01:30': '2027-01-05T01:30', 'today 14:00': '2027-01-04T14:00', 'today at 2 pm': '2027-01-04T14:00',
    'tomorrow 02:00': '2027-01-05T02:00', 'tomorrow night 23:00': '2027-01-05T23:00', 'tomorrow night 01:00': '2027-01-06T01:00',
    'this evening 20:00': '2027-01-04T20:00', 'next Saturday 01:30': '2027-01-09T01:30', 'this Saturday 01:30': '2027-01-09T01:30',
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(local(at(text, monday)), want, text);
  // Asked after midnight, tonight is the night already running.
  assert.equal(local(at('tonight 01:30', '2027-01-05T05:20:00Z')), '2027-01-05T01:30');
  // The local day decides, not the UTC one: 21:00 on Monday in Bogota is already Tuesday in UTC.
  assert.equal(local(at('tomorrow 02:00', '2027-01-05T02:00:00Z')), '2027-01-05T02:00');
});

test('Dates · the real clock decides "tonight" even with the demo week loaded', () => {
  const demo = { tz: 'America/Bogota', saturday: Date.parse('2027-01-09T05:00:00Z') };
  assert.equal(local(at('tonight 22:00', '2027-01-04T15:00:00Z', demo)), '2027-01-04T22:00');
  assert.equal(local(at('Saturday 01:30', '2027-01-04T15:00:00Z', demo)), '2027-01-09T01:30');
});

test('Dates · next plus today’s weekday means seven local days later', () => {
  const monday = '2027-01-05T02:00:00Z'; // Monday 21:00 in Bogota, already Tuesday in UTC.
  assert.equal(local(at('next Monday 22:00', monday)), '2027-01-11T22:00');
  assert.equal(local(at('Monday 22:00', monday)), '2027-01-04T22:00');
  assert.equal(local(at('next Monday 20:00', monday)), '2027-01-11T20:00');
  assert.equal(local(at('Monday 20:00', monday)), '2027-01-11T20:00');
  assert.equal(local(at('next Tuesday 22:00', monday)), '2027-01-05T22:00');
  const demo = { tz: 'America/Bogota', saturday: Date.parse('2027-01-16T05:00:00Z') };
  assert.equal(local(at('next Monday 22:00', monday, demo)), '2027-01-11T22:00');
  assert.equal(local(at('Monday 22:00', monday, demo)), '2027-01-18T22:00');
  const dst = { tz: 'America/New_York' };
  assert.equal(at('next Sunday 22:00', '2027-03-07T17:00:00Z', dst), Date.parse('2027-03-15T02:00:00Z'));
});

test('Dates · now is the next whole minute, and two days in one phrase are never guessed', () => {
  assert.equal(at('now', '2027-01-04T15:00:20Z'), Date.parse('2027-01-04T15:01:00Z'));
  for (const text of ['tomorrow or Sunday 02:00', 'tonight', 'tomorrow Saturday 01:30', 'the day after tomorrow 02:00', 'sometime tonight 22:00', 'soon']) {
    assert.ok(Number.isNaN(at(text, '2027-01-04T15:00:00Z')), text);
  }
});

site('Dates · the time tools ask for a clock time when the day is clear', async () => {
  const work = { configurationItems: 'web-4', durationMinutes: 60 };
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const hint = /Give a clock time too, for example tomorrow 09:00\./;
  const cases = [
    ['actCheckWindow', { ...work, start: 'tomorrow morning' }, 'start'],
    ['actDeploymentGate', { ...work, start: 'tonight' }, 'start'],
    ['actSuggestSafeStart', { ...work, earliestStart: 'Saturday' }, 'earliestStart'],
    ['actSuggestSafeStart', { ...work, earliestStart: '2027-01-05' }, 'earliestStart'],
    ['actWhatIfMove', { issueKey: 'OPS-1', newStart: 'this Saturday morning' }, 'newStart'],
  ];
  for (const [action, args, field] of cases) {
    const reply = await run(action, args);
    assert.match(reply.prose, hint);
    assert.deepEqual(reply.data.error, { code: 'invalid-start', field, retryable: false });
  }
  for (const start of ['', 'Saturday 25:00', 'tomorrow or Saturday', '2027-02-30']) {
    const reply = await run('actCheckWindow', { ...work, start });
    assert.match(reply.prose, /I could not read that time/);
    assert.doesNotMatch(reply.prose, hint);
  }
});

test('Items · filler words go and plurals fold, but the last letter of an id stays', () => {
  assert.deepEqual(looseWords(['the', 'storage', 'arrays']), ['storage', 'array']);
  assert.deepEqual(looseWords(['storage', 'array', 'a']), ['storage', 'array', 'a']);
  assert.deepEqual(looseWords(['a', 'web', 'server']), ['web', 'server']);
  assert.deepEqual(looseWords(['switches', 'proxies', 'databases', 'dns']), ['switch', 'proxy', 'database', 'dns']);
});

site('Items · everyday phrases find the same items as the exact words', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const ids = async (query) => (await run('actFindItems', { query })).data.items.map((r) => r.id).sort();
  const arrays = await ids('storage array');
  assert.ok(arrays.includes('san-a') && arrays.includes('san-b'));
  for (const phrase of ['the storage array', 'storage arrays', 'the storage arrays', 'all storage arrays']) assert.deepEqual(await ids(phrase), arrays, phrase);
  assert.deepEqual(await ids('web servers'), await ids('web server'));
  // An agent that adds a service needs the group, not only its members.
  const pair = await run('actFindItems', { query: 'the payroll database pair' });
  assert.deepEqual(pair.data.items.map((r) => r.id).sort(), ['pay-db-1', 'pay-db-2']);
  assert.deepEqual(pair.data.groups, [{ id: 'g-pay-db', name: 'Payroll database (primary / replica)', minimum: 1, members: ['pay-db-1 + san-a', 'pay-db-2 + san-b'] }]);
  assert.match(pair.prose, /- g-pay-db · Payroll database \(primary \/ replica\) · 1 of 2 must stay up · pay-db-1 \+ san-a, pay-db-2 \+ san-b/);
  const none = await run('actFindItems', { query: 'the mainframe' });
  assert.equal(none.data.verdict, 'not-found');
});

site('Gate · an accepted planned outage asks for a person, never a pass, and any other risk still fails', async () => {
  const single = { ...map, groups: [{ ...map.groups[0], k: 2 }] };
  await store.commitMap(single, { tz: 'UTC' }, [night]);
  item('a', start + day); await enable();
  const args = { configurationItems: 'a', start: time(start), durationMinutes: 60 };
  const plain = await run('actDeploymentGate', args);
  assert.equal(plain.data.gate, 'fail');
  assert.match(plain.prose, /No other start is offered: this work takes .+ down at any time\..*check again with acceptPlannedOutage "yes"/);
  const accepted = await run('actDeploymentGate', { ...args, acceptPlannedOutage: 'yes' });
  assert.equal(accepted.data.gate, 'review');
  assert.deepEqual(accepted.data.reasons.map((r) => r.code), ['planned-outage']);
  assert.match(accepted.prose, /GATE · REVIEW\..*\n.*A person must confirm it/);
  const outside = await run('actDeploymentGate', { ...args, start: time(start + 280 * minute), acceptPlannedOutage: 'yes' });
  assert.equal(outside.data.gate, 'fail');
  assert.ok(outside.data.reasons.some((r) => r.code === 'outside-window'));
  const wrong = await run('actDeploymentGate', { ...args, acceptPlannedOutage: 'sure' });
  assert.equal(wrong.data.gate, 'review');
  assert.equal(wrong.data.error.field, 'acceptPlannedOutage');
});

site('Gate · a pass says which services lose their spare, and an unknown item is named', async () => {
  item('a', start + day); await enable();
  await confirmGroup('pair', 1, 2);
  const pass = await run('actDeploymentGate', { configurationItems: 'a', start: time(start), durationMinutes: 60 });
  assert.equal(pass.data.gate, 'pass');
  assert.match(pass.prose, /While it runs, .+ has no spare \(everything depends on b\)\. Have the way back ready\./);
  const missing = await run('actDeploymentGate', { configurationItems: 'a, web-9', start: time(start), durationMinutes: 60 });
  assert.equal(missing.data.gate, 'review');
  assert.equal(missing.data.error.code, 'unknown-item');
  assert.match(missing.prose, /Not on the map: web-9\./);
});

site('Gate · rolling work is checked one item at a time, as in the window check', async () => {
  const three = { ...map, cis: [...map.cis, { id: 'spare', name: 'Third server' }],
    groups: [{ ...map.groups[0], k: 2, of: [...map.groups[0].of, 'ci:spare'] }] };
  await store.commitMap(three, { tz: 'UTC' }, [night]);
  item('a', start + day); await enable();
  const args = { configurationItems: 'a,b,spare', start: time(start), durationMinutes: 60 };
  assert.equal((await run('actDeploymentGate', args)).data.gate, 'fail');
  await confirmGroup('pair', 2, 3);
  const rolling = await run('actDeploymentGate', { ...args, rolling: true });
  assert.equal(rolling.data.gate, 'pass');
  assert.equal(rolling.data.rolling, true);
  assert.equal((await run('actCheckWindow', { ...args, rolling: true })).data.verdict, 'safe');
});

site('Optional blank tool inputs act like omissions while required blanks still stop the check', async () => {
  const work = { configurationItems: 'a', durationMinutes: 60 };
  const timed = { ...work, start: time(start) };
  const defaults = [
    ['actSuggestSafeStart', work, ['issueKey', 'earliestStart', 'batchSize', 'rolling', 'acceptPlannedOutage']],
    ['actCheckWindow', timed, ['batchSize', 'rolling']],
    ['actDeploymentGate', timed, ['batchSize', 'rolling', 'acceptPlannedOutage']],
    ['actFindItems', {}, ['query']],
    ['actMapHealth', {}, ['service']],
    ['actLookBack', {}, ['days']],
  ];
  for (const [action, input, fields] of defaults) {
    const omitted = await run(action, input);
    for (const blank of ['', '   ', null]) {
      const supplied = Object.fromEntries(fields.map((field) => [field, blank]));
      assert.deepEqual(await run(action, { ...input, ...supplied }), omitted, `${action}: ${JSON.stringify(blank)}`);
    }
  }
  for (const blank of ['', '   ', null]) {
    for (const action of ['actCheckWindow', 'actDeploymentGate']) {
      const refusal = (await run(action, { ...timed, start: blank })).data;
      assert.deepEqual(refusal.error, { code: 'invalid-start', field: 'start', retryable: false });
      assert.equal((await run(action, { ...timed, durationMinutes: blank })).data.error.code, 'invalid-duration');
      assert.equal((await run(action, { ...timed, configurationItems: blank })).data.error.code, 'unknown-item');
    }
    const draft = { map: 'type,id,name,extra\nservice,pay,Pay,\ndepends,pay,ci:a' };
    assert.equal((await run('actDraftServiceMap', { map: blank })).data.error.code, 'invalid-map');
    assert.equal((await run('actDraftServiceMap', { ...draft, source: blank })).data.ok, true);
  }
  assert.equal((await run('actSuggestSafeStart', { ...work, issueKey: 'unknown' })).data.error.field, 'issueKey');
});

site('Yes and no are case-insensitive and accept booleans while planned outage still needs agreement', async () => {
  const single = { ...map, groups: [{ ...map.groups[0], k: 2 }] };
  await store.commitMap(single, { tz: 'UTC' }, [night]);
  item('a', start + day); await enable();
  const work = { configurationItems: 'a', durationMinutes: 60 };
  const timed = { ...work, start: time(start) };
  for (const acceptPlannedOutage of ['YeS', ' TRUE ', true]) {
    const gate = (await run('actDeploymentGate', { ...timed, acceptPlannedOutage })).data;
    assert.equal(gate.gate, 'review');
    assert.deepEqual(gate.reasons.map((r) => r.code), ['planned-outage']);
    const search = (await run('actSuggestSafeStart', { ...work, acceptPlannedOutage })).data;
    assert.deepEqual(search.acceptedPlannedOutages, ['Shop']);
    assert.ok(search.starts.length);
  }
  for (const acceptPlannedOutage of ['No', ' FALSE ', false]) {
    assert.equal((await run('actDeploymentGate', { ...timed, acceptPlannedOutage })).data.gate, 'fail');
    const search = (await run('actSuggestSafeStart', { ...work, acceptPlannedOutage })).data;
    assert.deepEqual(search.starts, []);
  }
  for (const rolling of ['YeS', ' TrUe ', true]) {
    const work = { ...timed, configurationItems: 'a,b', rolling };
    assert.equal((await run('actCheckWindow', work)).data.rolling, true);
  }
  for (const rolling of ['nO', ' FaLsE ', false]) {
    const work = { ...timed, configurationItems: 'a,b', rolling };
    assert.equal((await run('actCheckWindow', work)).data.rolling, false);
  }
});

site('Preview · a move says what it does to the whole schedule before anything is written', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const before = structuredClone([...jira.issues]);
  const list = await run('actListCollisions', {});
  assert.equal(list.data.totals.collisions, 3);
  const key = [...jira.issues.values()].find((i) => /pay-db-2/.test(JSON.stringify(i.fields))).key;
  const move = await run('actWhatIfMove', { issueKey: key, newStart: 'Saturday 03:00' });
  assert.equal(move.data.schedule.before.outages, 3);
  assert.equal(move.data.schedule.after.outages, 2);
  assert.match(move.prose, /Whole schedule with this move · joint outages 3 → 2, combinations with no spare left \d → \d\./);
  assert.deepEqual([...jira.issues], before);
});

test('Manifest · the gate offers the same inputs, and the plan accepts a named window', () => {
  const spec = (id) => manifest.split(`    - key: ${id}\n      name:`)[1].split('\n    - key: ')[0];
  assert.match(spec('deployment-gate'), /rolling:[\s\S]*acceptPlannedOutage:/);
  assert.match(spec('propose-reslot'), /scope:\s+title: Maintenance window\s+type: string\s+required: false/);
  for (const id of ['check-window', 'suggest-safe-start', 'deployment-gate']) assert.match(spec(id), /tonight 22:00 or tomorrow 02:00/);
});
