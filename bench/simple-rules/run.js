'use strict';

// Post-hoc comparison. From the repository root: node bench/simple-rules/run.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyze } = require('../../src/engine');
const { generateCompany } = require('../../src/engine/generator');
const demo = require('../../src/engine/demo');
const { bruteForce, compileReference, minimalJoint } = require('../bruteforce');
const published = require('../results.json');
const { pairWarnings } = require('./rules');
const { runCases } = require('./cases');
const { patternInputs } = require('./patterns');
const { report } = require('./report');

const MINUTE = 60_000;
const SATURDAY = Date.parse('2027-01-02T00:00:00-05:00');
const BUFFER = 30;
const COMPANY_COUNT = 1000;
const RULES = ['R0', 'R1', 'R2', 'R3', 'R4', 'lastPath'];
const BINS = ['two', 'threePlus'];
const signature = (keys) => JSON.stringify([...keys].sort());
const bin = (event) => event.alternatives.some((cause) => cause.length === 2) ? 'two' : 'threePlus';

function companyInput(seed) {
  const { topology, changes } = generateCompany(seed);
  return {
    topology, bufferMin: BUFFER,
    changes: changes.map(({ ref, summary, cis, day, startHour, durationMin }) => {
      const start = SATURDAY + (day * 1440 + Math.round(startHour * 60)) * MINUTE;
      return { key: ref, summary, cis, start, end: start + durationMin * MINUTE };
    }),
  };
}

function independentCauses(service, jobs) {
  const causes = [];
  const chosen = [];
  function visit(first) {
    if (minimalJoint(service, chosen)) {
      causes.push(chosen.map((job) => job.key).sort());
      return; // A proper superset cannot be minimal for these single-item jobs.
    }
    for (let i = first; i < jobs.length; i++) {
      chosen.push(jobs[i]);
      visit(i + 1);
      chosen.pop();
    }
  }
  visit(0);
  return causes;
}

// Apply the benchmark's event unit to independent joint service slices. Merge
// adjacent slices on each service, then group segments with the same participants.
function referenceOutages(input) {
  const services = compileReference(input.topology);
  const reference = bruteForce({ ...input, services });
  const events = new Map();
  for (const service of services) {
    const jobs = input.changes.filter((job) => job.cis.some((ci) => service.cis.has(ci)));
    let segment;
    function finishSegment() {
      if (!segment) return;
      const changes = [...new Set([...segment.causes.values()].flat())].sort();
      const key = signature(changes);
      if (!events.has(key)) events.set(key, { changes, causes: new Map(), intervals: new Map() });
      const event = events.get(key);
      if (!event.intervals.has(service.id)) event.intervals.set(service.id, []);
      event.intervals.get(service.id).push([segment.start, segment.end]);
      for (const [id, cause] of segment.causes) event.causes.set(id, cause);
    }
    for (const slice of reference) {
      if (slice.serviceId !== service.id || slice.state !== 'outage-joint') continue;
      if (!segment || segment.end !== slice.start) {
        finishSegment();
        segment = { start: slice.start, end: slice.end, causes: new Map() };
      }
      segment.end = slice.end;
      const active = jobs.filter((job) => job.start <= slice.start &&
        job.end + (job.bufferMin ?? input.bufferMin) * MINUTE >= slice.end);
      const causes = independentCauses(service, active);
      assert.ok(causes.length, `Unexplained reference outage on ${service.id}`);
      for (const cause of causes) segment.causes.set(signature(cause), cause);
    }
    finishSegment();
  }
  return [...events.values()].map(({ changes, causes, intervals }) => ({
    changes, alternatives: [...causes.values()],
    services: [...intervals].map(([id, intervals]) => ({ id, intervals })),
  }));
}

function score(warnings, outages, matches) {
  const matchedOutages = new Set();
  const byShortestCause = Object.fromEntries(BINS.map((name) => [name, { belonging: 0, missed: 0 }]));
  let belonging = 0;
  for (const warning of warnings) {
    const hits = outages.filter((event) => matches(warning, event));
    if (hits.length) belonging++;
    for (const event of hits) matchedOutages.add(event);
    for (const name of new Set(hits.map(bin))) byShortestCause[name].belonging++;
  }
  for (const event of outages) {
    if (!matchedOutages.has(event)) byShortestCause[bin(event)].missed++;
  }
  return { warnings: warnings.length, belonging, missed: outages.length - matchedOutages.size, byShortestCause };
}

function scorePairs(pairs, outages) {
  const inKeys = (pair, keys) => pair.every((key) => keys.includes(key));
  return {
    ...score(pairs, outages, (pair, event) => inKeys(pair, event.changes)),
    inAlternative: pairs.filter((pair) => outages.some((event) =>
      event.alternatives.some((cause) => inKeys(pair, cause)))).length,
  };
}

function scoreLastPath(collisions, outages) {
  return score(collisions, outages, (warning, event) => {
    if (signature(warning.changes) !== signature(event.changes)) return false;
    return event.services.some((service) => {
      const alert = warning.services.find(({ id }) => id === service.id);
      return alert?.intervals.some(([a, b]) => service.intervals.some(([start, end]) => a < end && start < b));
    });
  });
}

function withRates(metrics, schedules) {
  return {
    ...metrics, warningsPerSchedule: metrics.warnings / schedules,
    warningShare: metrics.warnings ? metrics.belonging / metrics.warnings : null,
  };
}

function summarize(input, independent = false) {
  const analysis = analyze(input);
  const truthEvents = independent ? referenceOutages(input) : analysis.collisions;
  const warnings = pairWarnings(input);
  const planned = analysis.naive.map((warning) => warning.changes);
  const plannedR1 = pairWarnings({
    ...input, bufferMin: 0, changes: input.changes.map((change) => ({ ...change, bufferMin: 0 })),
  }).R1;
  assert.deepEqual(plannedR1.map(signature).sort(), planned.map(signature).sort(), 'R1 must agree with analyze.naive');
  return {
    truth: {
      outages: truthEvents.length, two: truthEvents.filter((event) => bin(event) === 'two').length,
      threePlus: truthEvents.filter((event) => bin(event) === 'threePlus').length,
    },
    rules: {
      ...Object.fromEntries(Object.entries(warnings).map(([rule, pairs]) => [rule, withRates(scorePairs(pairs, truthEvents), 1)])),
      lastPath: withRates(scoreLastPath(analysis.collisions, truthEvents), 1),
    },
    plannedR1: withRates(scorePairs(planned, truthEvents), 1),
  };
}

function pool(rows) {
  const sum = (select) => rows.reduce((total, row) => total + select(row), 0);
  const poolMetrics = (select) => withRates({
    ...Object.fromEntries(['warnings', 'belonging', 'missed', 'inAlternative']
      .filter((field) => field in select(rows[0]))
      .map((field) => [field, sum((row) => select(row)[field])])),
    byShortestCause: Object.fromEntries(BINS.map((name) => [name, {
      belonging: sum((row) => select(row).byShortestCause[name].belonging),
      missed: sum((row) => select(row).byShortestCause[name].missed),
    }])),
  }, rows.length);
  return {
    count: rows.length,
    truth: Object.fromEntries(['outages', ...BINS].map((field) => [field, sum((row) => row.truth[field])])),
    rules: Object.fromEntries(RULES.map((rule) => [rule, poolMetrics((row) => row.rules[rule])])),
    plannedR1: poolMetrics((row) => row.plannedR1),
  };
}

function runBenchmark(companyCount = COMPANY_COUNT) {
  assert.ok(Number.isInteger(companyCount) && companyCount >= 1 && companyCount <= COMPANY_COUNT);
  assert.equal(published.meta.saturdayMs, SATURDAY);
  assert.equal(published.meta.bufferMin, BUFFER);
  assert.equal(published.rows.length, COMPANY_COUNT);
  const companyRows = Array.from({ length: companyCount }, (_, index) => {
    const seed = index + 1;
    const row = summarize(companyInput(seed), true);
    const baseline = published.rows[index];
    assert.equal(baseline.seed, seed);
    assert.equal(row.plannedR1.warnings, baseline.warnings, `Planned R1, seed ${seed}`);
    assert.equal(row.rules.R1.warnings, baseline.buffered.warnings, `Buffered R1, seed ${seed}`);
    return { seed, ...row };
  });
  const companies = { ...pool(companyRows), rows: companyRows };
  const shippedDemo = summarize({
    topology: demo.topology(), changes: demo.changes(SATURDAY).map((change) => ({ ...change, key: change.ref })),
    bufferMin: BUFFER, timeZone: 'America/Bogota',
  });
  const patterns = patternInputs(BUFFER).map(({ file, ...input }) => ({ file, ...summarize(input) }));
  return {
    meta: {
      postHoc: true, saturdayMs: SATURDAY, bufferMin: BUFFER,
      truth: { companies: 'bruteForce and exhaustive minimal joint causes', demo: 'analyze', patterns: 'analyze', cases: 'bruteForce' },
    },
    companies, demo: shippedDemo, patterns: { pooled: pool(patterns), rows: patterns }, cases: runCases(),
  };
}

function main() {
  if (process.argv.length !== 2) throw new Error('Usage: node bench/simple-rules/run.js');
  const data = runBenchmark();
  const markdown = report(data);
  assert.ok(markdown.trimEnd().split('\n').length <= 90, 'RESULTS.md exceeds 90 lines');
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(data, null, 2) + '\n');
  fs.writeFileSync(path.join(__dirname, 'RESULTS.md'), markdown);
  process.stdout.write('Wrote bench/simple-rules/RESULTS.md and results.json.\n');
}

if (require.main === module) main();

module.exports = { runBenchmark };
