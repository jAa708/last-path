'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../../src/engine');
const extras = require('../../src/engine/extras');
const demo = require('../../src/engine/demo');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const open = Date.parse('2026-12-21T13:00:00Z'); // Monday 08:00 in Bogotá.
const local = { timeZone: 'America/Bogota' };
const pair = (a, b) => ({ k: 1, of: ['ci:' + a, 'ci:' + b] });
const service = { id: 'store', name: 'Store', structure: pair('a', 'b'), users: 20, costPerHour: 600, offHoursCostPerHour: 120 };
const job = (key, ci, start, end) => ({ key, cis: [ci], start, end });
function schedule(start, end, options = {}) {
  return { ...local, topology: { services: [service] }, changes: [job('A', 'a', start, end), job('B', 'b', start, end)],
    bufferMin: 0, includeSlices: true, ...options };
}
function cost(start, end, options) {
  const r = engine.analyze(schedule(start, end, options));
  assert.equal(r.collisions.length, 1);
  assert.equal(r.totals.costAtRisk, r.totals.downtimeCost);
  assert.equal(r.totals.costAtRisk, r.collisions[0].costAtRisk);
  assert.equal(r.totals.costBasis, r.collisions[0].costBasis);
  return r.totals.costAtRisk;
}

test('Business hours default to weekdays from 08:00 to 18:00 in the site zone', () => {
  const defaults = engine.DEFAULT_BUSINESS_HOURS;
  assert.deepEqual(defaults, { days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' });
  assert.equal(engine.validBusinessHours(defaults), true);
  assert.equal(engine.validBusinessHours({ days: [6, 0], from: '23:30', to: '01:05' }), true);
  assert.equal(engine.validBusinessHours(null), false);
  assert.equal(engine.validBusinessHours({}), false);
  for (const bad of [{ days: [] }, { days: ['1'] }, { days: [-1] }, { days: [7] }, { days: [2, 2] },
    { days: [1.5] }, { from: '8:00' }, { from: '24:00' }, { to: '02:60' }, { to: '08:00' }]) {
    assert.equal(engine.validBusinessHours({ ...defaults, ...bad }), false);
  }
  assert.equal(cost(open - HOUR, open), 120);
  assert.equal(cost(open, open + HOUR), 600);
  assert.equal(cost(open + 10 * HOUR, open + 11 * HOUR), 120);
  assert.equal(cost(open - HOUR, open, { timeZone: 'UTC' }), 600);
});

test('Boundaries split the exact duration, including rollback and sub-minute clipping', () => {
  const input = schedule(open - 15 * MINUTE, open + 15 * MINUTE, { bufferMin: 30 });
  const [ev] = engine.analyze(input).collisions;
  assert.equal(ev.costAtRisk, (15 * 120 + 45 * 600) / 60);
  assert.equal(ev.costBasis, 'business hours $600/h, off-hours $120/h');
  const first = engine.clipEvent(ev, [[ev.start, open]]);
  const second = engine.clipEvent(ev, [[open, ev.end]]);
  assert.equal(first.costBasis, 'outside business hours, $120/h');
  assert.equal(second.costBasis, 'during business hours, $600/h');
  assert.equal(first.costAtRisk + second.costAtRisk, ev.costAtRisk);
  assert.equal(engine.costBasis([first, second]), ev.costBasis);
  const short = { topology: { services: [{ ...service, costPerHour: 36000, offHoursCostPerHour: 7200 }] } };
  const [fine] = engine.analyze({ ...input, ...short }).collisions;
  // 2.25 s at $2/s, then 1.25 s at $10/s. Display rounding cannot affect the price.
  assert.equal(engine.clipEvent(fine, [[open - 2250, open + 1250]]).costAtRisk, 17);
});

test('A declaration limits the price once across slices and clips to the available minutes at each rate', () => {
  const input = schedule(open - 90 * MINUTE, open + 5 * MINUTE, { bufferMin: 5 });
  input.changes[0].downtimeMin = 20;
  input.changes.push(job('X', 'other', open - 45 * MINUTE, open - 30 * MINUTE));
  const result = engine.analyze(input);
  const [event] = result.collisions;
  const [s] = event.services;
  assert.equal(event.end - event.start, 100 * MINUTE);
  assert.equal(s.minutes, 25);
  assert.equal(s.unfixed, true);
  assert.equal(event.unfixedMinutes, 25);
  assert.deepEqual([s.businessMs, s.offHoursMs], [10 * MINUTE, 15 * MINUTE]);
  assert.equal(result.totals.costAtRisk, (10 * 600 + 15 * 120) / 60);
  assert.equal(result.totals.downtimeCost, result.totals.costAtRisk);
  const view = engine.clipEvent(event, [[open - 20 * MINUTE, open - 15 * MINUTE], [open, open + 2.5 * MINUTE]]);
  assert.equal(view.unfixedMinutes, 7.5);
  assert.equal(view.costAtRisk, (5 * 120 + 2.5 * 600) / 60);
  assert.equal(engine.collisionCost([view]), view.costAtRisk);
  // If the night costs more, use that rate first. Never fabricate a
  // timestamp by assuming the reboot must start at the booking edge.
  input.topology = { services: [{ ...service, offHoursCostPerHour: 1200 }] };
  assert.equal(engine.analyze(input).totals.costAtRisk, 25 * 1200 / 60);
});

test('A fixed alternative keeps its own minutes and a focused sidebar reprices its own cause', () => {
  const input = schedule(open, open + 2 * HOUR);
  input.changes[0].downtimeMin = 15;
  input.changes.push(job('C', 'a', open + HOUR, open + 90 * MINUTE));
  const [event] = engine.analyze(input).collisions;
  assert.equal(event.services[0].minutes, 30 + 15);
  assert.equal(event.costAtRisk, 450);
  const periods = [[event.start, event.end]];
  const focused = engine.clipEvent(event, periods, null, 'A');
  assert.equal(focused.unfixedMinutes, 15);
  assert.equal(focused.costAtRisk, 150);
  const fixed = engine.clipEvent(event, periods, null, 'C');
  assert.equal(fixed.unfixed, undefined);
  assert.equal(fixed.services[0].unfixed, undefined);
  assert.equal(fixed.costAtRisk, 300);
  const timeline = extras.timeline({ window: event, changes: input.changes, events: [event], bufferMin: 0 });
  assert.deepEqual(timeline.bands.map((b) => [b.type, b.widthPct]), [['booked', 50], ['collision', 25], ['booked', 25]]);
});

test('A limited list of causes cannot hide a sufficient fixed alternative when pricing the outage', () => {
  const input = schedule(open, open + 2 * HOUR);
  input.changes = ['A1', 'B1', 'A2', 'A3', 'A4', 'A5', 'A6', 'B2'].map((key) => ({
    ...job(key, key[0].toLowerCase(), open, open + 2 * HOUR),
    ...(key.endsWith('1') && { downtimeMin: 5 }),
  }));
  const [event] = engine.analyze(input).collisions;
  assert.equal(event.alternativesComplete, false);
  assert.equal(event.unfixed, undefined);
  assert.equal(event.costAtRisk, 2 * 600); // A2 + B2 can cover both hours.
  const focused = engine.clipEvent(event, [[open, open + 2 * HOUR]], null, 'A1');
  assert.equal(focused.unfixedMinutes, 5);
  assert.equal(focused.costAtRisk, 50);
  // With only one possible provider of b, even an incomplete search
  // can prove that the booking for B1 limits every cause.
  input.changes.at(-1).cis = ['a'];
  assert.equal(engine.analyze(input).totals.costAtRisk, 50);
});

test('Two outage cards sharing one declaration charge the service only once', () => {
  const input = schedule(open, open + 3 * HOUR);
  input.changes[0].downtimeMin = 20;
  input.changes[1].end = open + HOUR;
  input.changes.push(job('C', 'b', open + 2 * HOUR, open + 3 * HOUR));
  for (const includeSlices of [false, true]) {
    const result = engine.analyze({ ...input, includeSlices });
    assert.deepEqual(result.collisions.map((event) => event.costAtRisk), [200, 200]);
    assert.equal(result.totals.costAtRisk, 200);
    assert.equal(result.totals.downtimeCost, 200);
    assert.equal(engine.collisionCost(result.collisions), 200);
  }
  input.changes[1].downtimeMin = 10;
  input.changes[2].downtimeMin = 20;
  const different = engine.analyze(input);
  assert.deepEqual(different.collisions.map((event) => event.costAtRisk), [200, 100]);
  assert.equal(different.totals.costAtRisk, 200);
  assert.equal(different.totals.downtimeCost, 200);
  input.changes.push(...['a', 'b'].map((ci) => ({
    ...job('later-' + ci, ci, open + 4 * HOUR, open + 5 * HOUR), downtimeMin: 15,
  })));
  assert.equal(engine.analyze(input).totals.costAtRisk, 200 + 150);
});

test('A hand-off cannot transfer unused declared minutes between unrelated partners', () => {
  const input = schedule(open, open + 2 * HOUR);
  Object.assign(input.changes[0], { start: open - HOUR, end: open + 10 * MINUTE, downtimeMin: 60 });
  input.changes.push({ ...job('C', 'a', open + 10 * MINUTE, open + 2 * HOUR), downtimeMin: 5 });
  const result = engine.analyze(input);
  assert.equal(result.collisions.length, 1);
  assert.equal(result.collisions[0].unfixedMinutes, 10 + 5);
  assert.equal(result.totals.costAtRisk, (10 + 5) * 600 / 60);
  // Even when b has its own declaration, the 60-minute partner on a
  // can contribute only in the first ten minutes of this overlap.
  input.changes[1].downtimeMin = 75;
  assert.equal(engine.analyze(input).totals.costAtRisk, (10 + 5) * 600 / 60);
});

test('An outage with four alternative pairs is limited by the shorter side of the service', () => {
  const input = schedule(open, open + 2 * HOUR);
  input.changes = [['A1', 10], ['A2', 40], ['B1', 30], ['B2', 50]].map(([key, downtimeMin]) => ({
    ...job(key, key[0].toLowerCase(), open, open + 2 * HOUR), downtimeMin,
  }));
  const result = engine.analyze(input);
  assert.equal(result.collisions[0].alternatives.length, 4);
  assert.equal(result.collisions[0].unfixedMinutes, Math.min(10 + 40, 30 + 50));
  assert.equal(result.totals.costAtRisk, 50 * 600 / 60);
});

test('A declared rolling reboot uses one budget for mutually exclusive services, also in what-if', () => {
  const input = schedule(open - HOUR, open + HOUR);
  const other = { ...service, id: 'payment', name: 'Payment', structure: pair('c', 'b'), users: 30, costPerHour: 400, offHoursCostPerHour: 360 };
  input.topology.services.push(other);
  const candidate = Object.assign(input.changes[0], { rolling: true, cis: ['a', 'c'], downtimeMin: 20 });
  const result = engine.analyze(input);
  const [event] = result.collisions;
  assert.equal(event.rollingAlternatives, true);
  assert.equal(event.usersAffected, 20);
  assert.equal(event.costAtRisk, 20 * 600 / 60);
  assert.equal(result.totals.costAtRisk, event.costAtRisk);
  assert.equal(result.totals.downtimeCost, event.costAtRisk);
  const before = engine.clipEvent(event, [[open - HOUR, open]]);
  assert.equal(before.costAtRisk, 20 * 360 / 60);
  assert.equal(before.usersAffected, 30);
  const what = extras.whatIf({ ...input, candidate });
  assert.equal(what.unfixedMinutes, 20);
  assert.equal(what.collisions[0].unfixedMinutes, 20);
  assert.equal(what.costAtRisk, event.costAtRisk);
});

test('What-if prices only the live part of the candidate cause, even beside a fixed alternative', () => {
  const input = schedule(open, open + HOUR);
  input.changes[0].downtimeMin = 20;
  const candidate = input.changes.pop();
  const live = extras.whatIf({ ...input, candidate, now: open + 55 * MINUTE });
  assert.equal(live.collisions[0].unfixedMinutes, 5);
  assert.equal(live.unfixedMinutes, 5);
  assert.equal(live.costAtRisk, 50);
  input.topology.services = [{ ...service, structure: { all: [pair('a', 'b'), pair('c', 'd')] } }];
  input.changes.push(job('C', 'c', open, open + HOUR), job('D', 'd', open, open + HOUR));
  const covered = extras.whatIf({ ...input, candidate, includeExisting: true });
  assert.equal(covered.collisions[0].already, true);
  assert.equal(covered.collisions[0].unfixedMinutes, 20);
  assert.equal(covered.costAtRisk, undefined);
  assert.equal(covered.existingOutages[0].costAtRisk, 600);
});

test('A whole weekend and a local midnight use the correct weekday, including overnight shifts', () => {
  const friday = Date.parse('2026-12-18T22:30:00Z'); // Fri 17:30 to Mon 08:30.
  assert.equal(cost(friday, open + 30 * MINUTE), 600 + 62 * 120);
  const evening = Date.parse('2026-12-19T02:00:00Z'); // Fri 21:00 to Sat 04:00.
  const overnight = { businessHours: { days: [5], from: '22:00', to: '02:00' } };
  assert.equal(cost(evening, evening + 7 * HOUR, overnight), 4 * 600 + 3 * 120);
  assert.equal(cost(evening + 4 * HOUR, evening + 6 * HOUR, overnight), 600 + 120);
});

test('Spring forward skips nonexistent work minutes and fall back counts both occurrences', () => {
  const timeZone = 'America/New_York';
  const spring = Date.parse('2026-03-08T06:00:00Z'); // Sunday 01:00 to 04:00 (2 real hours).
  const fall = Date.parse('2026-11-01T04:00:00Z'); // Sunday 00:00 to 03:00 (4 real hours).
  const hours = (from, to) => ({ timeZone, businessHours: { days: [0], from, to } });
  assert.equal(cost(spring, spring + 2 * HOUR, hours('02:10', '02:40')), 2 * 120);
  assert.equal(cost(spring, spring + 2 * HOUR, hours('01:30', '03:30')), 600 + 120);
  assert.equal(cost(fall, fall + 4 * HOUR, hours('01:15', '01:45')), 600 + 3 * 120);
  assert.equal(cost(fall, fall + 4 * HOUR, hours('00:00', '03:00')), 4 * 600);
});

test('A half-hour DST fold agrees with an independent minute-by-minute local clock', () => {
  const timeZone = 'Australia/Lord_Howe';
  const start = Date.parse('2026-04-04T12:00:00Z');
  const end = start + 6 * HOUR;
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  let business = 0;
  for (let at = start; at < end; at += MINUTE) {
    const time = fmt.format(at);
    if (time >= '01:40' && time < '02:20') business++;
  }
  assert.equal(business, 60);
  assert.equal(cost(start, end, { timeZone, businessHours: { days: [0], from: '01:40', to: '02:20' } }),
    (business * 600 + (360 - business) * 120) / 60);
});

test('Overlapping planned outages are priced once per service and covered joint causes add nothing', () => {
  const input = schedule(open - HOUR, open + HOUR, { topology: { services: [{ ...service, structure: { all: [service.structure, 'ci:z'] } }] } });
  input.changes.push(job('P', 'z', open - HOUR, open + 15 * MINUTE), job('Q', 'z', open - 10 * MINUTE, open + HOUR));
  const r = engine.analyze(input);
  assert.equal(r.totals.costAtRisk, 0);
  assert.equal(r.totals.downtimeCost, 120 + 600);
  assert.equal(r.coveredCollisions[0].costAtRisk, 0);
  assert.deepEqual(r.alone.map((e) => e.costAtRisk), [620, 270]);
});

test('Clipping a mixed map keeps the basis of the remaining services only', () => {
  const input = schedule(open - HOUR, open + HOUR);
  const flat = { id: 'flat', name: 'Flat', costPerHour: 300, structure: pair('a', 'c') };
  input.topology.services.push(flat);
  // Same participants and window, two services, two kinds of hourly rate.
  input.changes[1].cis.push('c');
  const result = engine.analyze(input);
  assert.deepEqual(result, engine.analyze(input));
  assert.equal(result.totals.costAtRisk, 120 + 600 + 2 * 300);
  assert.equal(result.totals.costBasis, 'flat and time-of-day rates by service');
  const event = result.collisions[0];
  const onlyFlat = event.services.filter((s) => s.id === flat.id);
  const clipped = engine.clipEvent({ ...event, services: onlyFlat }, [[open, open + HOUR]]);
  assert.equal(clipped.costAtRisk, 300);
  assert.equal(clipped.costBasis, undefined);
});

test('Variable-rate totals round once across short cards and legacy maps retain per-card rounding', () => {
  const input = schedule(open - 2 * HOUR, open - 90 * MINUTE);
  const custom = { ...service, costPerHour: 2, offHoursCostPerHour: 1 };
  input.topology.services = [custom];
  input.changes.push(job('C', 'a', open - HOUR, open - 30 * MINUTE), job('D', 'b', open - HOUR, open - 30 * MINUTE));
  const priced = engine.analyze(input);
  assert.deepEqual(priced.collisions.map((ev) => ev.costAtRisk), [1, 1]);
  assert.equal(priced.totals.costAtRisk, 1);
  delete custom.offHoursCostPerHour;
  custom.costPerHour = 1;
  const old = engine.analyze(input);
  assert.equal(old.totals.costAtRisk, 2);
  assert.equal(old.totals.downtimeCost, 1);
});

test('A decimal split exactly on the half dollar rounds up on cards, totals and rolling alternatives', () => {
  const start = open - 50 * MINUTE;
  const end = open + 10 * MINUTE;
  const custom = { ...service, costPerHour: 1000, offHoursCostPerHour: 515.80 };
  const input = schedule(start, end, { topology: { services: [custom] } });
  // (50 × 515.80 + 10 × 1,000) / 60 = 596.50. Float multiplication
  // in milliseconds can land one representable value below the tie.
  assert.equal(cost(start, end, input), 597);
  const [event] = engine.analyze(input).collisions;
  assert.equal(engine.clipEvent(event, [[start, end - 1]]).costAtRisk, 596);
  input.topology.services.push({ ...service, id: 'other', structure: pair('c', 'b') });
  Object.assign(input.changes[0], { rolling: true, cis: ['a', 'c'] });
  assert.equal(cost(start, end, input), 597);
  assert.equal(extras.whatIf({ ...input, candidate: input.changes[0] }).costAtRisk, 597);
});

test('A single rolling choice can hit a different costliest service on either side of opening', () => {
  const input = schedule(open - HOUR, open + HOUR);
  const second = { ...service, id: 'payment', name: 'Payment', structure: pair('c', 'b'), users: 30, costPerHour: 400, offHoursCostPerHour: 360 };
  input.topology.services.push(second);
  Object.assign(input.changes[0], { rolling: true, cis: ['a', 'c'] });
  const r = engine.analyze(input);
  const [ev] = r.collisions;
  assert.equal(ev.rollingAlternatives, true);
  assert.equal(ev.costAtRisk, 360 + 600);
  assert.equal(r.totals.downtimeCost, 960);
  assert.equal(ev.costBasis, 'business and off-hours rates by service');
  assert.equal(ev.usersAffected, 50); // Different services in the two disjoint periods.
  assert.equal(engine.clipEvent(ev, [[open - HOUR, open]]).usersAffected, 30);
  assert.equal(engine.clipEvent(ev, [[open, open + HOUR]]).usersAffected, 20);
  const what = extras.whatIf({ ...input, candidate: input.changes[0] });
  assert.equal(what.costAtRisk, 960);
  assert.equal(what.costBasis, ev.costBasis);
});

test('A two-item batch uses the costliest feasible pair in each rate period, even across separate cards', () => {
  const services = [
    { ...service, offHoursCostPerHour: 100 },
    { ...service, id: 'payment', name: 'Payment', structure: pair('c', 'y'), users: 30, costPerHour: 400, offHoursCostPerHour: 200 },
    { ...service, id: 'login', name: 'Login', structure: pair('d', 'z'), users: 40, costPerHour: 200, offHoursCostPerHour: 500 },
  ];
  const start = open - HOUR;
  const end = open + HOUR;
  const wave = { key: 'wave', cis: ['a', 'c', 'd'], rolling: true, batchSize: 2, start, end };
  const changes = [wave, ...['b', 'y', 'z'].map((ci) => job(ci, ci, start, end))];
  const input = schedule(start, end, { topology: { services }, changes });
  const r = engine.analyze(input);
  assert.equal(r.collisions.length, 3);
  const before = r.collisions.map((event) => engine.clipEvent(event, [[start, open]]));
  const after = r.collisions.map((event) => engine.clipEvent(event, [[open, end]]));
  assert.equal(engine.collisionCost(before), 200 + 500); // c + d, never all three
  assert.equal(engine.collisionCost(after), 600 + 400); // a + c
  assert.equal(r.totals.costAtRisk, 1700);
  assert.equal(r.totals.downtimeCost, 1700);
  assert.equal(extras.whatIf({ ...input, candidate: wave }).costAtRisk, 1700);
});

test('whatIf separates new, existing and already planned service minutes and clips at now', () => {
  const input = schedule(open - HOUR, open + HOUR);
  // C contributes to the same outage as B during the first half-hour
  // after opening. A second alternative to A must not double the price.
  const candidate = { ...input.changes.pop(), key: 'C' };
  input.changes.push(job('A2', 'a', open - HOUR, open + HOUR), job('B', 'b', open, open + 30 * MINUTE));
  const options = { ...input, candidate, now: open - 30 * MINUTE, includeExisting: true };
  const result = extras.whatIf(options);
  assert.equal(result.costAtRisk, 120 / 2 + 600 / 2);
  assert.equal(result.costBasis, 'business hours $600/h, off-hours $120/h');
  assert.equal(result.existingOutages[0].costAtRisk, 300);
  assert.equal(result.existingOutages[0].costBasis, 'during business hours, $600/h');
  assert.equal(extras.whatIf({ ...options, candidate: { ...candidate, start: open, end: open + 30 * MINUTE } }).costAtRisk, undefined);
  const topology = { services: [{ ...service, structure: { all: ['ci:z', service.structure] } }] };
  const covered = extras.whatIf({ ...options, topology, candidate: { ...candidate, rolling: true, cis: ['b', 'z'] } });
  assert.equal(covered.costAtRisk, undefined);
});

test('Re-slot propagates site settings to the initial and remaining collisions', () => {
  const input = schedule(open - HOUR, open);
  input.changes.push(...['a', 'b'].map((ci) => ({ ...job('fixed-' + ci, ci, open + HOUR, open + 2 * HOUR), pinned: true })));
  const windows = [{ start: open + 3 * HOUR, end: open + 5 * HOUR, type: 'maintenance', name: 'Later' }];
  const businessHours = { days: [1], from: '09:00', to: '10:00' };
  const plan = engine.proposeReslot({ ...input, windows, businessHours });
  assert.equal(plan.before.costAtRisk, 120 + 600);
  assert.equal(plan.before.costBasis, 'business hours $600/h, off-hours $120/h');
  assert.equal(plan.after.costAtRisk, 600);
  assert.equal(plan.after.costBasis, 'during business hours, $600/h');
});

test('Facts price both versions of a custom shift in the site time zone', () => {
  const input = schedule(open, open + HOUR, {
    topology: { groups: [{ id: 'g', name: 'Pair', ...service.structure }], services: [{ ...service, structure: 'grp:g' }] },
    businessHours: { days: [1], from: '08:30', to: '09:30' },
  });
  input.changes.pop(); // Service needs both items only in the stricter variant.
  const [fact] = extras.sensitivity(input).facts;
  assert.equal(fact.delta.costAtRisk, (600 + 120) / 2);
  assert.equal(fact.effect.costBasis, 'business hours $600/h, off-hours $120/h');
});

test('Facts keep the rate basis when stricter redundancy lets two rolling outages happen together', () => {
  const input = schedule(open - HOUR, open);
  Object.assign(input.changes[0], { rolling: true, cis: ['a', 'c'] });
  input.topology = {
    groups: [{ id: 'farm', k: 1, of: ['ci:a', 'ci:b', 'ci:d'] }],
    services: [
      { ...service, costPerHour: 1000, offHoursCostPerHour: 500 },
      { id: 'flat', structure: { all: [pair('c', 'b'), 'grp:farm'] }, costPerHour: 600 },
      { id: 'other', structure: 'grp:farm', costPerHour: 0 },
    ],
  };
  // The same two priced services remain affected for one hour. The
  // baseline can lose either ($600 worst case), the variant both ($1,100).
  const [fact] = extras.sensitivity(input).facts;
  assert.equal(fact.delta.costAtRisk, 1100 - 600);
  assert.equal(fact.effect.costBasis, 'flat and time-of-day rates by service');
  assert.match(fact.sentence, /500 more downtime cost \(flat and time-of-day rates by service\)/);
});

test('CSV and JSON preserve a zero rate, a fractional rate and an omitted rate through export', () => {
  const map = 'type,id,name,extra\nci,a,A,\nservice,s,Store,users=1;costPerHour=500';
  const read = (extra) => extras.importMap(map + extra + '\ndepends,s,a,');
  for (const [text, rate] of [['', undefined], [';offHoursCostPerHour=', undefined],
    [';offHoursCostPerHour=0', 0], [';OFFHOURSCOSTPERHOUR=$12.25', 12.25], [';offHoursCostPerHour=500', 500]]) {
    const { topology, report } = read(text);
    assert.deepEqual(report.warnings, []);
    assert.equal(topology.services[0].offHoursCostPerHour, rate);
    assert.deepEqual(extras.importMap(JSON.stringify(topology)).topology, topology);
    const csv = extras.exportCsv(topology);
    assert.equal(csv.includes('offHoursCostPerHour='), rate != null);
    assert.deepEqual(extras.importMap(csv).topology, topology);
    const r = engine.analyze(schedule(open - HOUR, open, { topology }));
    assert.equal(r.totals.downtimeCost, Math.round(rate ?? 500));
    assert.equal(!!r.alone[0].costBasis, rate != null && rate !== 500);
    // Inline structure requires the extended CSV path.
    topology.services[0].structure = 'ci:a';
    assert.deepEqual(extras.importMap(extras.exportCsv(topology)).topology, topology);
  }
  for (const value of ['-5', 'nan', 'Infinity', '$']) {
    const { topology, report } = read(';offHoursCostPerHour=' + value);
    assert.equal(topology.services[0].offHoursCostPerHour, undefined);
    assert.match(report.warnings[0], /offHoursCostPerHour .* is invalid.*regular costPerHour/);
  }
});

test('Riverside limits the SSO joint outage to 40 minutes plus rollback at both off-hours and flat rates', () => {
  const sat = Date.parse('2026-12-26T05:00:00Z');
  const input = { ...local, topology: demo.topology(), changes: demo.changes(sat).map((c) => ({ ...c, key: c.ref })) };
  assert.ok(input.topology.services.every((s) => s.offHoursCostPerHour >= 0 && s.offHoursCostPerHour < s.costPerHour));
  const current = engine.analyze(input);
  assert.equal(current.naiveCount, 38);
  assert.deepEqual(current.collisions.map((e) => e.costAtRisk), [45000 * 80 / 60, (30000 + 600) * 70 / 60, 4000 * 90 / 60]);
  assert.equal(current.totals.costAtRisk, 101700);
  assert.equal(current.totals.downtimeCost, 101700 + 600 * 150 / 60);
  const { facts } = extras.sensitivity(input);
  assert.equal(facts[0].delta.costAtRisk, (45000 + 36000) * 3);
  assert.match(facts[0].sentence, /\$243,000 more downtime cost \(outside business hours, rates by service\)/);
  // The core outage can miss both reboots. At 04:45 it shares 45 minutes
  // with the Online store outage, already priced at the off-hours rate.
  assert.equal(facts.find((f) => f.groupId === 'g-core').effect.extraCost, (137200 * 75 - 45000 * 45) / 60);
  const web = facts.find((f) => f.groupId === 'g-web' && f.direction === 'looser');
  assert.equal(web.effect.extraCost, -60000);
  assert.equal(web.effect.costBasis, 'outside business hours, $45,000/h');
  for (const s of input.topology.services) delete s.offHoursCostPerHour;
  const original = engine.analyze(input);
  assert.deepEqual(original.totals, { collisions: 3, exposures: 1, alone: 1, costAtRisk: 166167, downtimeCost: 169917,
    unfixed: true, unfixedMinutes: 70 });
  assert.deepEqual(current.perChange, original.perChange);
});
