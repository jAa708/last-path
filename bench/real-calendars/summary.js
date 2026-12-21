'use strict';

const assert = require('node:assert/strict');
const { REPS, settings, headline } = require('./model');

const total = (rows, field) => rows.reduce((sum, row) => sum + row[field], 0);

// Return null for an empty distribution, never insert a fictitious zero.
function distribution(values) {
  const sorted = values.filter(x => x !== null).sort((a, b) => a - b);
  const n = sorted.length;
  assert.ok(sorted.every(Number.isFinite));
  if (!n) return { n, mean: null, p10: null, p50: null, p90: null };
  function q(p) {
    const rank = (n - 1) * p;
    const lo = Math.floor(rank);
    return sorted[lo] + (rank - lo) * (sorted[Math.ceil(rank)] - sorted[lo]);
  }
  return { n, mean: sorted.reduce((s, x) => s + x, 0) / n, p10: q(0.1), p50: q(0.5), p90: q(0.9) };
}

function rates(page, counts) {
  const { days, pairs, overlapWindows, same, comparable, unknown } = page.stats;
  const { red, amber, planned, linked, noise, plannedOnly } = counts;
  assert.equal(noise + plannedOnly + linked, comparable);
  assert.ok(counts.disjointLinked <= Math.min(linked, comparable - same));
  assert.ok(linked - counts.disjointLinked <= same);
  assert.ok(0 <= counts.sharedSlots && counts.sharedSlots <= counts.slots);
  const multiplier = 30 / days;
  const after = unknown + red + amber + planned;
  const out = {
    warnings: pairs * multiplier, overlappingWindows: overlapWindows * multiplier,
    same: same * multiplier, unknown: unknown * multiplier, comparable: comparable * multiplier,
    red: red * multiplier, amber: amber * multiplier, planned: planned * multiplier,
    noise: noise * multiplier, noiseAll: pairs ? noise / pairs : null,
    noiseComparable: comparable ? noise / comparable : null,
    reviewed: after * multiplier, net: (pairs - after) * multiplier,
  };
  for (const minutes of [3, 5, 10]) {
    out['before' + minutes] = minutes * pairs * multiplier;
    out['after' + minutes] = minutes * after * multiplier;
    out['saved' + minutes] = minutes * (pairs - after) * multiplier;
    out['gross' + minutes] = minutes * noise * multiplier;
  }
  return out;
}

const busy = page => 30 * page.stats.comparable >= page.stats.days;
function summarize(pages, blocks, setting) {
  const rows = [], raw = [];
  for (const page of pages) {
    const batch = blocks[page.h].rows;
    assert.equal(batch.length, REPS);
    for (const counts of batch) {
      assert.ok(Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0));
      if (!setting.p) {
        assert.equal(counts.sharedSlots + counts.planned + counts.disjointLinked, 0);
      }
      // Every tight group has one spare. Any loss of that spare is
      // individually induced, so no jointly created critical CI is possible.
      if (setting.rule === 'tight') assert.equal(counts.amber + counts.runUps, 0);
      raw.push(counts);
      rows.push(rates(page, counts));
    }
  }
  const per30 = {};
  for (const key of Object.keys(rows[0])) per30[key] = distribution(rows.map(row => row[key]));
  const pooled = {};
  for (const key of Object.keys(raw[0])) pooled[key] = total(raw, key) / REPS;
  const stats = pages.map(page => page.stats);
  for (const key of ['pairs', 'same', 'comparable', 'unknown']) pooled[key] = total(stats, key);
  pooled.unlinked = pooled.comparable - pooled.linked;
  pooled.noiseAll = pooled.noise / pooled.pairs;
  pooled.noiseComparable = pooled.noise / pooled.comparable;
  pooled.realizedSharing = pooled.sharedSlots / pooled.slots;
  const netSign = { negative: 0, zero: 0, positive: 0 };
  for (const { net } of rows) netSign[net === 0 ? 'zero' : net > 0 ? 'positive' : 'negative']++;
  return { ...setting, pages: pages.length, draws: raw.length, per30, pooled, netSign };
}

function overview(pages, serviceLimit) {
  const stats = pages.map(page => page.stats);
  const sums = {};
  for (const key of ['windows', 'unlisted', 'overlapWindows', 'pairs', 'same', 'unknown',
    'comparable', 'services', 'catalogue', 'historicalOnly']) sums[key] = total(stats, key);
  const days = stats.map(s => s.days);
  return {
    ...sums, pages: pages.length, noJobs: pages.filter(p => !p.jobs.length).length,
    withWarnings: stats.filter(s => s.pairs > 0).length,
    withComparable: stats.filter(s => s.comparable > 0).length,
    start: new Date(Math.min(...stats.map(s => s.start))).toISOString(),
    end: new Date(Math.max(...stats.map(s => s.end))).toISOString(),
    minDays: Math.min(...days), maxDays: Math.max(...days), days: distribution(days),
    short: days.filter(x => x < 30).length, serviceLimit,
    overLimit: stats.filter(s => s.services > serviceLimit).length,
  };
}

function summarizeChecks(pages, checks) {
  const n = checks.length;
  const eligible = pages.filter(page => page.jobs.length).length;
  assert.equal(n, 2 * eligible * settings.length);
  assert.equal(new Set(checks.map(x => [x.j, x.h, x.r].join('/'))).size, n);
  const states = {};
  for (const name of ['fine', 'outage-joint', 'no-redundancy-joint', 'outage-alone']) {
    states[name] = total(checks, name);
  }
  return {
    n, eligible, agree: checks.filter(x => !x.mismatches).length,
    rows: Object.values(states).reduce((s, n) => s + n, 0),
    states, covered: total(checks, 'covered'), mismatches: total(checks, 'mismatches'),
    disagreements: checks.filter(x => x.mismatches),
  };
}

function reduceStudy(pages, output, serviceLimit) {
  const checks = output.flatMap(group => group.flatMap(batch => batch.checks));
  const data = {
    label: 'derived from real calendars and simulated maps', reps: REPS, headline: headline.j,
    cohort: overview(pages, serviceLimit),
    checks: summarizeChecks(pages, checks),
    settings: settings.map(s => summarize(pages, output[s.j], s)),
    busy: summarize(pages.filter(busy), output[headline.j], headline),
  };
  return { data, checks };
}

module.exports = { distribution, rates, busy, reduceStudy };
