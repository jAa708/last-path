'use strict';

// From the repository root: node bench/run_bench.js [--quick]
// No external dependencies, network access, or clock-dependent input schedules.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { analyze, proposeReslot, EXACT_LIMIT } = require('../src/engine');
const demo = require('../src/engine/demo');
const { generateCompany, mulberry32 } = require('../src/engine/generator');
const { canFail, minimalJoint, compileReference, bruteForce, hasJointOutage } = require('./bruteforce');

const ROOT = path.dirname(__dirname);
const SATURDAY = Date.parse('2027-01-02T00:00:00-05:00');
const MINUTE = 60000;
const DAY = 1440 * MINUTE;
const BUFFER = 30;
// Every field of analyze() that reports service minutes. `runUps` (added 21-Dec-2026, after the first full run) holds
// the no-redundancy minutes just before or after an outage caused by the same changes; they are scored as
// no-redundancy minutes like any other exposure.
const LABELS = {
  collisions: 'outage-joint', alone: 'outage-alone', exposures: 'no-redundancy-joint', runUps: 'no-redundancy-joint',
};
// A covered cause is additional attribution on an outage-alone minute,
// never a fifth primary state or a second charge for that minute.
const CAUSES = { ...LABELS, coveredCollisions: 'covered' };
const STATES = [...new Set(Object.values(LABELS)), 'fine'];
const THRESHOLDS = { mismatches: 0, invalidAlternatives: 0, analyzeP95Ms: 2000, warnings: 28, outages: 3 };
const counts = (quick) => quick
  ? { companies: 10, instances: 5, calls: 1 }
  : { companies: 1000, instances: 300, calls: 30 };

function metadata(quick) {
  // Some sandboxes allow Git in the parent shell but disallow child processes
  // in Node. In that case the caller can pass the output of git rev-parse HEAD.
  const gitHead = process.env.LAST_PATH_GIT_HEAD ||
    execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  assert.match(gitHead, /^[0-9a-f]{40,64}$/i);

  // Hash local sources too. A worktree's HEAD alone cannot identify uncommitted files.
  const files = ['bench/PREREGISTRATION.md', 'bench/run_bench.js', 'bench/bruteforce.js',
    'src/engine/generator.js', 'src/engine/index.js', 'src/engine/rates.js', 'src/engine/demo.js', 'src/engine/extras.js'];
  const sha256 = Object.fromEntries(files.map((name) => [
    name, createHash('sha256').update(fs.readFileSync(path.join(ROOT, name), 'utf8').replace(/\r\n/g, '\n')).digest('hex'),
  ]));
  return {
    mode: quick ? 'quick' : 'full',
    command: ['node', path.relative(process.cwd(), process.argv[1]), ...process.argv.slice(2)].join(' '),
    startedUtc: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch,
    gitHead, gitSource: process.env.LAST_PATH_GIT_HEAD ? 'LAST_PATH_GIT_HEAD' : 'git rev-parse HEAD',
    sha256, counts: counts(quick), bufferMin: BUFFER, saturdayMs: SATURDAY, thresholds: THRESHOLDS,
  };
}

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const n = sorted.length;
  function percentile(p) {
    if (!n) return null;
    const index = (n - 1) * p;
    const low = Math.floor(index);
    return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
  }
  return {
    n, mean: ratio(sorted.reduce((a, b) => a + b, 0), n),
    p10: percentile(0.10), p50: percentile(0.50), p90: percentile(0.90), p95: percentile(0.95),
  };
}

function ratio(a, b) { return b ? a / b : null; }
function sum(rows, key) { return rows.reduce((acc, x) => acc + x[key], 0); }

function inputs(seed, options) {
  const { topology, changes } = generateCompany(seed, options);
  return {
    topology, bufferMin: BUFFER,
    changes: changes.map(({ ref, summary, cis, day, startHour, durationMin }) => {
      const start = SATURDAY + day * DAY + Math.round(startHour * 60) * MINUTE;
      return { key: ref, summary, cis, start, end: start + durationMin * MINUTE };
    }),
  };
}

// A. Compare time itself, independently of the way the engine groups events.
// Split on both sets of boundaries so even a report extending past rollback
// or across a quiet gap is visible. Identical overlapping labels count once.
function compareMinutes(seed, reference, result, services, mismatches) {
  const matrix = Object.fromEntries(STATES.map((name) => [name, {}]));
  let total = 0;
  let different = 0;
  for (const { id } of services) {
    const slices = reference.filter((s) => s.serviceId === id);
    const reports = [];
    for (const [field, state] of Object.entries(LABELS)) {
      for (const event of result[field] || []) {
        for (const service of event.services) {
          if (service.id !== id) continue;
          for (const [start, end] of service.intervals) reports.push({ start, end, state });
        }
      }
    }
    const edges = [...new Set([...slices, ...reports].flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b);
    let cursor = 0;
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1];
      const end = edges[i];
      while (cursor < slices.length && slices[cursor].end <= start) cursor++;
      const active = slices[cursor]?.start <= start;
      const labels = new Set(reports.filter((r) => r.start <= start && r.end >= end).map((r) => r.state));
      if (!active && !labels.size) continue;
      const expected = active ? slices[cursor].state : 'fine';
      const observed = [...labels].sort().join('+') || 'fine';
      const minutes = (end - start) / MINUTE;
      total += minutes;
      matrix[expected][observed] = (matrix[expected][observed] || 0) + minutes;
      if (expected === observed) continue;
      different += minutes;
      const fromMin = (start - SATURDAY) / MINUTE;
      const toMin = (end - SATURDAY) / MINUTE;
      const prev = mismatches.at(-1);
      if (prev && prev.seed === seed && prev.service === id && prev.toMin === fromMin &&
          prev.expected === expected && prev.observed === observed) {
        prev.toMin = toMin;
      } else {
        mismatches.push({ seed, service: id, fromMin, toMin, expected, observed });
      }
    }
  }
  return { total, different, matrix };
}

// One real slice is enough to support a cause in a merged finding.
// Intersect all buffered jobs with a real reference slice and one of this
// service's intervals. Touching endpoints have no common time.
function causeError(state, finding, service, slices, jobs, bufferMin) {
  const start = Math.max(...jobs.map((job) => job.start));
  const end = Math.min(...jobs.map((job) => job.end + (job.bufferMin ?? bufferMin) * MINUTE));
  const witnesses = slices.filter((row) => row.serviceId === finding.id && (state === 'covered' ? row.covered : row.state === state) &&
    finding.intervals.some(([a, b]) => Math.max(a, row.start, start) < Math.min(b, row.end, end)));
  if (!witnesses.length) return 'no common service interval in the reference';

  // Evaluate just these jobs against the independent tree. Rebuild the
  // failure set on each removal since two jobs may touch the same CI.
  // Outages are monotone, so checking each one-job removal proves minimality.
  const reduced = jobs.map((removed) => jobs.filter((job) => job !== removed));
  if (state === 'no-redundancy-joint') {
    if (canFail(service, jobs)) return 'service down under an exposure alternative';
    const matches = witnesses.some((row) => row.singlePoints.some((ci) =>
      finding.singlePoints.includes(ci) && minimalJoint(service, jobs, ci)));
    return matches ? null : 'no matching joint single point with this minimal cause';
  }
  if (jobs.some((j) => j.rolling) && state !== 'outage-alone') {
    return minimalJoint(service, jobs) ? null : 'no single rolling assignment proves this minimal cause';
  }
  if (!canFail(service, jobs)) return 'alternative leaves the service up';
  if (reduced.some((set) => canFail(service, set))) return 'outage cause has a redundant member';
  return null;
}

function checkAlternatives({ seed, result, services, changes, bufferMin, reference, invalid }) {
  const index = new Map(changes.map((c) => [c.key, c]));
  const signature = (keys) => JSON.stringify([...keys].sort());
  const checksByType = {};
  let singles = 0;
  for (const [field, state] of Object.entries(CAUSES)) {
    checksByType[field] = 0;
    for (const event of result[field] || []) {
      const union = new Set();
      for (const finding of event.services) {
        const service = services.find((s) => s.id === finding.id);
        const context = { seed, event: event.id, service: finding.id };
        if (!service) {
          invalid.push({ ...context, reason: 'unknown service' });
          continue;
        }
        if (!Array.isArray(finding.alternatives) || !finding.alternatives.length) {
          invalid.push({ ...context, reason: 'no service alternatives' });
          continue;
        }
        for (const keys of finding.alternatives) {
          checksByType[field]++;
          if (!Array.isArray(keys) || (field === 'alone' ? keys.length !== 1 : keys.length < 2) ||
              new Set(keys).size !== keys.length || keys.some((key) => !index.has(key) || !event.changes.includes(key))) {
            invalid.push({ ...context, keys, reason: 'invalid change keys' });
            continue;
          }
          union.add(signature(keys));
          const jobs = keys.map((key) => index.get(key));
          if (field === 'collisions') {
            singles += jobs.length;
            const failedAlone = jobs.filter((job) => canFail(service, [job])).map((job) => job.key);
            if (failedAlone.length) {
              invalid.push({ ...context, keys, failedAlone, reason: 'member causes outage alone' });
              continue;
            }
          }
          const reason = causeError(state, finding, service, reference, jobs, bufferMin);
          if (reason) invalid.push({ ...context, keys, reason });
        }
      }
      if (field === 'coveredCollisions' && event.alternativesComplete !== false &&
          signature(event.changes) !== signature(new Set(event.alternatives.flat()))) {
        invalid.push({ seed, event: event.id, reason: 'covered participants differ from proven causes' });
      }
      // An event may span services with different sufficient subsets.
      // The shared list must contain exactly the union, each subset once.
      const listed = Array.isArray(event.alternatives) ? event.alternatives : [];
      const published = new Set(listed.filter(Array.isArray).map(signature));
      if (!published.size || published.size !== listed.length || published.size !== union.size ||
          [...union].some((keys) => !published.has(keys))) {
        invalid.push({ seed, event: event.id, reason: 'event alternatives differ from the service union' });
      }
    }
  }
  const covered = (result.coveredCollisions || []).flatMap((event) => event.services);
  for (const service of services) {
    const expected = reference.filter((r) => r.serviceId === service.id && r.covered);
    const reports = covered.filter((s) => s.id === service.id);
    const spans = reports.flatMap((s) => s.intervals);
    const edges = [...new Set([...expected.flatMap((r) => [r.start, r.end]), ...spans.flat()])].sort((a, b) => a - b);
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1], end = edges[i];
      const want = expected.some((r) => r.start <= start && r.end >= end);
      const got = spans.some(([a, b]) => a <= start && b >= end);
      if (want !== got) invalid.push({ seed, service: service.id, start, end, reason: 'covered interval mismatch' });
    }
    // The public summary must say exactly what its witnesses prove. A
    // dropped alternative can leave the participant set unchanged.
    for (const finding of reports) {
      const slices = finding.slices || [];
      const causes = new Set(slices.flatMap((part) => part.alternatives.map(signature)));
      const points = [...new Set([...finding.intervals.flat(), ...slices.flatMap((p) => [p.start, p.end])])].sort((a,b) => a-b);
      if (!slices.length || causes.size !== finding.alternatives.length ||
          finding.alternatives.some((keys) => !causes.has(signature(keys))) ||
          points.slice(1).some((end, i) => slices.some((p) => p.start <= points[i] && p.end >= end) !==
            finding.intervals.some(([a, b]) => a <= points[i] && b >= end))) {
        invalid.push({ seed, service: service.id, reason: 'covered service differs from its slices' });
      }
    }
    for (const finding of reports) for (const p of finding.slices || []) {
      const active = changes.filter((c) => c.start <= p.start && c.end + (c.bufferMin ?? bufferMin) * MINUTE >= p.end &&
        c.cis.some((ci) => service.cis.has(ci)));
      const published = new Set(p.alternatives.map(signature));
      if (active.length <= 7) {
        const actual = new Set();
        for (let mask = 1; mask < (1 << active.length); mask++) {
          const jobs = active.filter((_, i) => mask & (1 << i));
          if (minimalJoint(service, jobs)) actual.add(signature(jobs.map((c) => c.key)));
        }
        if (!p.complete || published.size !== actual.size || [...actual].some((a) => !published.has(a)) ||
            signature(p.members) !== signature(new Set(p.alternatives.flat()))) {
          invalid.push({ seed, service: service.id, start: p.start, reason: 'covered slice causes or participants differ' });
        }
      }
    }
  }
  return { checks: checksByType.collisions, singles, checksByType };
}

// B. Independently form the pairs for both calendars from the same jobs and
// service memberships. Only the right-hand endpoint changes between the two.
function calendarPairs(changes, services, rollbackMin) {
  const touched = changes.map((job) => services.filter((s) => job.cis.some((ci) => s.cis.has(ci))));
  const pairs = [];
  const buffer = rollbackMin * MINUTE;
  for (let i = 0; i < changes.length; i++) {
    const a = changes[i];
    for (let j = i + 1; j < changes.length; j++) {
      const b = changes[j];
      if (a.start >= b.end + buffer || b.start >= a.end + buffer) continue;
      if (touched[i].some((service) => touched[j].includes(service))) pairs.push([a.key, b.key].sort());
    }
  }
  return pairs;
}

// Count a pair once even when it affects several services or events.
function calendar(events, pairs) {
  const matches = (pair, event) => pair.every((k) => event.changes.includes(k));
  return {
    warnings: pairs.length, outages: events.length,
    belonging: pairs.filter((p) => events.some((e) => matches(p, e))).length,
    missed: events.filter((e) => !pairs.some((p) => matches(p, e))).length,
    threePlus: events.filter((e) => e.alternatives.length && e.alternatives.every((a) => a.length >= 3)).length,
  };
}

function rates(row) {
  return {
    warningsPerOutage: ratio(row.warnings, row.outages),
    warningShare: ratio(row.belonging, row.warnings),
    missedShare: ratio(row.missed, row.outages),
    threePlusShare: ratio(row.threePlus, row.outages),
  };
}

function calendarSummary(rows) {
  const pooled = {};
  for (const key of ['warnings', 'outages', 'belonging', 'missed', 'threePlus']) pooled[key] = sum(rows, key);
  const metrics = {};
  for (const key of ['warnings', 'outages', ...Object.keys(rates(pooled))]) metrics[key] = stats(rows.map((r) => r[key]));
  return { pooled: { ...pooled, ...rates(pooled) }, metrics };
}

// Independent check on the denominator. Merge buffered spans without regard to
// service or change identity. Every service must appear throughout that union.
function checkCoverage(input, slices) {
  const jobs = [...input.changes].sort((x, y) => x.start - y.start);
  let end = -Infinity, covered = 0;
  for (const job of jobs) {
    const release = job.end + input.bufferMin * MINUTE;
    covered += Math.max(0, release - Math.max(end, job.start));
    end = Math.max(end, release);
  }
  for (const { id } of input.topology.services) {
    const rows = slices.filter((s) => s.serviceId === id);
    assert.equal(sum(rows, 'end') - sum(rows, 'start'), covered);
  }
}

// Post-registration addendum. Preserve all A seeds, timestamps and first
// items. A separate PRNG stream cannot affect any registered draw.
function multiItemInput(seed) {
  const input = inputs(seed);
  const draw = mulberry32(30000 + seed);
  const items = input.topology.cis.map((ci) => ci.id);
  for (const job of input.changes) {
    const count = 1 + Math.floor(draw() * 3);
    const pool = items.filter((ci) => !job.cis.includes(ci));
    while (job.cis.length < count) job.cis.push(pool.splice(Math.floor(draw() * pool.length), 1)[0]);
    job.rolling = count > 1 && draw() < 1 / 3;
  }
  return input;
}

function companies(n, extended = false) {
  const rows = [];
  const mismatches = [];
  const invalid = [];
  for (let seed = 1; seed <= n; seed++) {
    const input = extended ? multiItemInput(seed) : inputs(seed);
    const services = compileReference(input.topology);
    const reference = bruteForce({ ...input, services });
    checkCoverage(input, reference);
    const result = analyze({ ...input, includeSlices: true });
    if (result.rollingFallback) invalid.push({ seed, reason: 'rolling fallback in exact comparison' });
    const minutes = compareMinutes(seed, reference, result, services, mismatches);
    const alternatives = checkAlternatives({ seed, result, services, ...input, reference, invalid });
    const plain = calendarPairs(input.changes, services, 0);
    assert.deepEqual(plain, result.naive.map((pair) => pair.changes), `Different planned overlap pairs, seed ${seed}`);
    const noise = calendar(result.collisions, plain);
    const buffered = calendar(result.collisions, calendarPairs(input.changes, services, input.bufferMin));
    rows.push({
      seed, cis: input.topology.cis.length, services: services.length, groups: input.topology.groups.length,
      spans: reference.length / services.length, spanServiceChecks: reference.length,
      rolling: input.changes.filter((job) => job.rolling).length,
      itemCounts: [1, 2, 3].map((n) => input.changes.filter((job) => job.cis.length === n).length),
      changes: input.changes.length, ...minutes, ...alternatives, ...noise, ...rates(noise),
      buffered: { ...buffered, ...rates(buffered) },
    });
    if (seed % 250 === 0) console.log(`${extended ? 'Addendum' : 'A/B'}: ${seed}/${n}`);
  }

  const total = sum(rows, 'total');
  const different = sum(rows, 'different');
  assert.equal(different, sum(mismatches, 'toMin') - sum(mismatches, 'fromMin'));
  const classes = {};
  for (const name of STATES) {
    let tp = 0, fp = 0, fn = 0;
    for (const row of rows) {
      for (const [expected, cells] of Object.entries(row.matrix)) {
        for (const [observed, minutes] of Object.entries(cells)) {
          const flagged = observed.split('+').includes(name);
          if (expected === name && flagged) tp += minutes;
          if (expected !== name && flagged) fp += minutes;
          if (expected === name && !flagged) fn += minutes;
        }
      }
    }
    classes[name] = { tp, fp, fn, agreement: ratio(total - fp - fn, total), recall: ratio(tp, tp + fn) };
  }
  const countsByCompany = rows.map((row) => row.checksByType);
  const checksByType = Object.fromEntries(Object.keys(CAUSES).map((field) => [field, sum(countsByCompany, field)]));
  const exactness = {
    spans: sum(rows, 'spans'), spanServiceChecks: sum(rows, 'spanServiceChecks'),
    changes: sum(rows, 'changes'), rolling: sum(rows, 'rolling'), exactLimit: EXACT_LIMIT,
    itemCounts: [0, 1, 2].map((i) => rows.reduce((n, row) => n + row.itemCounts[i], 0)),
    total, different, agreement: ratio(total - different, total), classes,
    checks: sum(rows, 'checks'), singles: sum(rows, 'singles'), invalid, mismatches,
    checksByType, serviceChecks: Object.values(checksByType).reduce((total, n) => total + n, 0),
    affectedSeeds: rows.filter((row) => row.different).length,
    pass: different === THRESHOLDS.mismatches && invalid.length === THRESHOLDS.invalidAlternatives,
  };
  return { rows, exactness, noise: calendarSummary(rows), bufferedNoise: calendarSummary(rows.map((r) => r.buffered)) };
}

// A second, explicitly post-registration sample. Each stratum has its
// own shape and all seeds are retained. The brute-force interpreter can
// still enumerate every phase of the largest job product (16 ** 3).
function hardInput(seed, shape) {
  const draw = mulberry32(60000 + seed);
  const ids = Array.from({ length: shape === 'pool' ? 16 : 8 }, (_, i) => 'n' + i);
  const pick = () => ids[Math.floor(draw() * ids.length)];
  const refs = ids.map((id) => 'ci:' + id);
  const groups = [
    { id: 'left', k: 3, of: refs.slice(0, 4) },
    { id: 'right', k: 3, of: refs.slice(4, 8) },
  ];
  const services = shape === 'pool'
    ? [{ id: 'farm', name: 'Farm', structure: { k: 14 + seed % 2, of: refs } }]
    : [
      { id: 'store', name: 'Store', structure: { all: ['ci:power', { k: 1, of: ['grp:left', 'grp:right'] }] } },
      { id: 'api', name: 'API', structure: { k: 2, of: ['grp:left', { all: ['ci:n0', 'grp:right'] }, 'ci:n7'] } },
    ];
  const topology = { services, groups: shape === 'pool' ? [] : groups, cis: [...ids, 'power'].map((id) => ({ id })) };
  const jobs = shape === 'pool' ? 3 : 5;
  const changes = Array.from({ length: jobs }, (_, i) => {
    const first = pick();
    let cis = shape === 'pool' ? [...ids] : [first, pick(), pick()];
    if (shape === 'repeat') cis = [first, first, pick()];
    if (shape === 'nested' && i === 0) cis = ['power', first, pick()];
    const start = SATURDAY + i * 5 * MINUTE;
    const duration = shape === 'pool' ? 30 + Math.floor(draw() * 31) : 45;
    return { key: 'R' + i, start, end: start + duration * MINUTE, bufferMin: (i % 3) * 15,
      rolling: shape === 'pool' || i !== 4, cis };
  });
  return { topology, changes, bufferMin: BUFFER };
}

function rollingAddendum(quick = false) {
  const rows = [];
  const invalid = [];
  const mismatches = [];
  for (const shape of ['repeat', 'nested', 'pool']) {
    for (let seed = 1; seed <= (quick ? 2 : shape === 'pool' ? 20 : 100); seed++) {
      const input = hardInput(seed, shape);
      const services = compileReference(input.topology);
      const reference = bruteForce({ ...input, services });
      const t0 = performance.now();
      const result = analyze({ ...input, includeSlices: true, rollingBudgetMs: 1200 });
      const analyzeMs = performance.now() - t0;
      const label = `${shape}-${seed}`;
      const minutes = compareMinutes(label, reference, result, services, mismatches);
      const { checksByType } = checkAlternatives({ seed: label, result, services, ...input, reference, invalid });
      if (result.rollingFallback) invalid.push({ seed: label, reason: 'conservative fallback' });
      rows.push({ shape, seed, analyzeMs, changes: input.changes.length, rolling: input.changes.filter((c) => c.rolling).length,
        spanServiceChecks: reference.length, total: minutes.total, different: minutes.different,
        serviceChecks: Object.values(checksByType).reduce((a, b) => a + b, 0), covered: checksByType.coveredCollisions });
    }
  }
  return { rows, mismatches, invalid, pass: !mismatches.length && !invalid.length,
    ...Object.fromEntries(['changes', 'rolling', 'spanServiceChecks', 'total', 'different', 'serviceChecks', 'covered']
      .map((k) => [k, sum(rows, k)])),
    sizes: ['repeat', 'nested', 'pool'].map((shape) => {
      const cases = rows.filter((r) => r.shape === shape);
      return { shape, cases: cases.length, checks: sum(cases, 'spanServiceChecks'), analyzeMs: stats(cases.map((r) => r.analyzeMs)) };
    }) };
}

// Experiment C. Only the proposed plan comes from the engine. Evaluate both
// that plan and the exhaustive candidates with the independent interpreter.
const GRID = 30 * MINUTE;

function smallInstance(seed, saturdayMs, bufferMin) {
  const random = mulberry32(seed);
  const integer = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));
  const pick = (items) => items[integer(0, items.length - 1)];
  const draw = (pool) => pool.splice(integer(0, pool.length - 1), 1)[0];

  // One private pair and one private 2-of-4, assigned at random. Together
  // with the shared cluster there are enough CIs for eight distinct jobs.
  const cis = [];
  function group(id, k, n) {
    const of = Array.from({ length: n }, (_, i) => {
      const name = `${id}-${i + 1}`;
      cis.push({ id: name, name, type: 'Server', dc: i % 2 ? 'DC2' : 'DC1' });
      return 'ci:' + name;
    });
    return { id, name: id, k, of };
  }
  const sizes = pick([[2, 4], [4, 2]]);
  const groups = [group('auth', 2, 3), group('orders', sizes[0] / 2, sizes[0]), group('billing', sizes[1] / 2, sizes[1])];
  const services = groups.slice(1).map(({ id }) => ({
    id: 'svc-' + id, name: id,
    users: 100 * integer(3, 1200), costPerHour: 100 * integer(15, 650),
    structure: { all: ['grp:auth', 'grp:' + id] },
  }));
  const topology = { cis, groups, services };
  const windows = Array.from({ length: integer(1, 3) }, (_, i) => {
    const start = saturdayMs + i * DAY;
    return { id: 'w' + i, name: 'Night ' + (i + 1), type: 'maintenance', start, end: start + integer(4, 6) * GRID };
  });

  // Every slot is after the lead period. These instances have neither
  // locked jobs nor freezes. A slot must accommodate rollback as well.
  const target = pick(groups);
  const candidates = target.of.map((leaf) => leaf.slice(3));
  const planted = Array.from({ length: target.of.length - target.k + 1 }, () => draw(candidates));
  const rest = cis.map((ci) => ci.id).filter((id) => !planted.includes(id));
  const slots = [];
  const changes = Array.from({ length: integer(4, 8) }, (_, i) => {
    const ci = planted[i] ?? draw(rest);
    const duration = integer(1, 2) * GRID;
    const starts = [];
    for (const w of windows) {
      for (let t = w.start; t + duration + bufferMin * MINUTE <= w.end; t += GRID) starts.push(t);
    }
    slots.push(starts);
    const start = i < planted.length ? windows[0].start : pick(starts);
    assert.ok(starts.includes(start), `No legal initial placement, seed ${seed}`);
    return { key: 'C' + (i + 1), summary: 'Patch ' + ci, cis: [ci], start, end: start + duration };
  });
  return { topology, windows, changes, slots };
}

// Enumerate the registered set of final placements once. Keep its original
// simultaneous optimum for comparison and compute a second optimum that
// requires a safe order of writes. A legal first step need not improve
// anything. It may simply vacate the second job's destination.
function search(changes, slots, services, bufferMin) {
  const trial = changes.slice();
  const evaluate = (jobs) => bruteForce({ services, changes: jobs, bufferMin });
  const baseline = evaluate(changes);
  const prefixes = new Map();
  function prefix(i) {
    const id = i + ':' + trial[i].start;
    if (!prefixes.has(id)) {
      const jobs = changes.slice();
      jobs[i] = trial[i];
      prefixes.set(id, evaluate(jobs));
    }
    return prefixes.get(id);
  }
  let schedules = 0;
  let unsafePairs = 0;
  let best = null;
  let simultaneous = null;
  function visit(first, indices, delay) {
    const moves = indices.length;
    schedules++;
    if (!hasJointOutage(services, trial, bufferMin)) {
      const better = (prior) => !prior || moves < prior.moves || (moves === prior.moves && delay < prior.delay);
      if (better(simultaneous)) simultaneous = { moves, delay };
      const final = evaluate(trial);
      const orders = moves < 2 ? [indices] : [indices, [...indices].reverse()];
      const safe = orders.find((order) => {
        const intermediate = moves === 2 ? prefix(order[0]) : baseline;
        return !unsafeStep(baseline, intermediate) && !unsafeStep(intermediate, final);
      });
      if (!safe && moves === 2) unsafePairs++;
      if (safe && better(best)) {
        best = { moves, delay, order: safe.map((i) => ({ key: trial[i].key, start: trial[i].start })) };
      }
    }
    // Visit pairs even when the first move fails or already clears the
    // outage. Increasing key indices visit each simultaneous pair once.
    if (moves === 2) return;
    for (let i = first; i < changes.length; i++) {
      const job = changes[i];
      for (const start of slots[i]) {
        if (start === job.start) continue;
        const delta = start - job.start;
        trial[i] = { ...job, start, end: job.end + delta };
        visit(i + 1, [...indices, i], delay + Math.abs(delta) / MINUTE);
      }
      trial[i] = job;
    }
  }
  visit(0, [], 0);
  return { schedules, best, simultaneous, unsafePairs };
}

// Replay the actual write order. Each new outage minute must have had
// the same service and class before this step. A better final total
// cannot hide an unsafe prefix left by a refused second Jira write.
function unsafeStep(before, after) {
  for (const row of after) {
    if (!row.state.startsWith('outage-')) continue;
    let at = row.start;
    for (const prior of before) {
      if (row.serviceId !== prior.serviceId || row.state !== prior.state || prior.start > at) continue;
      at = Math.max(at, prior.end);
      if (at >= row.end) break;
    }
    if (at < row.end) return row;
  }
  return null;
}

function assertSafeStep(before, after, seed) {
  const unsafe = unsafeStep(before, after);
  assert.ok(!unsafe, `Unsafe intermediate downtime for ${unsafe?.serviceId}, seed ${seed}`);
}

function runReslotCase(seed, saturdayMs, bufferMin = 30) {
  const { topology, changes, windows, slots } = smallInstance(seed, saturdayMs, bufferMin);
  const services = compileReference(topology);
  const clear = (jobs) => !hasJointOutage(services, jobs, bufferMin);
  assert.ok(!clear(changes), `Missing planted outage, seed ${seed}`);
  const { schedules, best, simultaneous, unsafePairs } = search(changes, slots, services, bufferMin);
  const plan = proposeReslot({ topology, changes, windows, bufferMin, now: saturdayMs - DAY });

  // The engine coalesces repeated edits of one key. Score the final
  // displacement of each job, including moves to restore redundancy.
  const replay = changes.slice();
  const evaluate = () => bruteForce({ services, changes: replay, bufferMin });
  let verified = evaluate();
  const seen = new Set();
  for (const { key, from, to } of plan.moves) {
    const i = changes.findIndex((job) => job.key === key);
    const job = changes[i];
    assert.ok(job && !seen.has(key) && job.start === from.start && job.end === from.end,
      `Invalid source for ${key}, seed ${seed}`);
    assert.ok(slots[i].includes(to.start) && to.end - to.start === job.end - job.start,
      `Invalid destination for ${key}, seed ${seed}`);
    seen.add(key);
    replay[i] = { ...job, start: to.start, end: to.end };
    const next = evaluate();
    assertSafeStep(verified, next, seed);
    verified = next;
  }
  // Keep the historical JSON column names so older reports can still be
  // compared. These rows always measure the shipped proposeReslot.
  const greedyClears = clear(replay);
  const greedyMoves = replay.filter((job, i) => job.start !== changes[i].start).length;
  const greedyDelayMin = replay.reduce((sum, job, i) => sum + Math.abs(job.start - changes[i].start) / MINUTE, 0);
  assert.equal(greedyClears, plan.after.collisions === 0, `Replay differs, seed ${seed}`);
  if (greedyClears && greedyMoves <= 2) {
    // Sanity check on the oracle. Only equality on BOTH objectives
    // counts as matching the bounded optimum in the comparison below.
    assert.ok(best && (best.moves < greedyMoves || (best.moves === greedyMoves && best.delay <= greedyDelayMin)),
      `Bounded search missed a feasible plan, seed ${seed}`);
  }
  const matches = (optimum) => !!optimum && greedyClears && optimum.moves === greedyMoves && optimum.delay === greedyDelayMin;
  return {
    seed, changes: changes.length, windows: windows.length, schedules,
    simultaneous, unsafePairs, matchesSimultaneous: matches(simultaneous),
    feasible: best !== null, optimalMoves: best?.moves ?? null, optimalDelayMin: best?.delay ?? null,
    optimalOrder: best?.order ?? null, matchesOptimum: matches(best),
    greedyClears, greedyMoves, greedyDelayMin, verifiedSteps: seen.size,
    clearsBoth: greedyClears && !verified.some((s) => s.state === 'no-redundancy-joint'),
  };
}

function reslot(n) {
  const rows = [];
  for (let seed = 10001; seed < 10001 + n; seed++) {
    const row = runReslotCase(seed, SATURDAY, BUFFER);
    if (row.feasible && row.greedyClears) {
      row.extraMoves = row.greedyMoves - row.optimalMoves;
      row.extraDelayMin = row.greedyDelayMin - row.optimalDelayMin;
    }
    rows.push(row);
  }
  const feasible = rows.filter((r) => r.feasible);
  const both = feasible.filter((r) => r.greedyClears);
  const ties = both.filter((r) => r.matchesOptimum).length;
  const registered = rows.filter((r) => r.simultaneous);
  return {
    simultaneous: {
      feasible: registered.length, both: registered.filter((r) => r.greedyClears).length,
      ties: registered.filter((r) => r.matchesSimultaneous).length, unsafePairs: sum(rows, 'unsafePairs'),
      differentOptima: registered.filter((r) => r.optimalMoves !== r.simultaneous.moves || r.optimalDelayMin !== r.simultaneous.delay).length,
    },
    rows, verifiedSteps: sum(rows, 'verifiedSteps'), schedules: sum(rows, 'schedules'), feasible: feasible.length, both: both.length, ties,
    cleared: ratio(both.length, feasible.length), tied: ratio(ties, both.length),
    clearedTotal: rows.filter((r) => r.greedyClears).length,
    clearsBoth: rows.filter((r) => r.clearsBoth).length,
    extraMoves: both.filter((r) => r.extraMoves > 0).length,
    greedyOnly: rows.filter((r) => !r.feasible && r.greedyClears).length,
    moves: stats(both.map((r) => r.extraMoves)), delayMin: stats(both.map((r) => r.extraDelayMin)),
  };
}

function timePair(seed, changeCount) {
  const input = inputs(seed, { scaled: true, changeCount });
  const start = SATURDAY + 6 * DAY;
  const windows = [{ id: 'recovery', name: 'Friday', type: 'maintenance', start, end: start + 240 * MINUTE }];
  const request = { ...input, windows, now: SATURDAY - DAY };
  assert.equal(input.changes.length, changeCount);
  const t0 = performance.now();
  const analysis = analyze(input);
  const t1 = performance.now();
  const plan = proposeReslot(request);
  const t2 = performance.now();
  assert.equal(analysis.collisions.length, plan.before.collisions);
  return {
    seed, changes: changeCount, cis: input.topology.cis.length, services: input.topology.services.length,
    analyzeMs: t1 - t0, proposeReslotMs: t2 - t1, outages: analysis.collisions.length, moves: plan.moves.length,
  };
}

function speed(n) {
  timePair(20000, 25); // One untimed warm-up, excluded from all summaries.
  const sizes = [25, 100, 250].map((changes) => {
    const rows = [];
    for (let i = 1; i <= n; i++) {
      const row = timePair(20000 + i, changes);
      rows.push(row);
      if (i === 1 || i % 5 === 0) console.log(`D: ${changes} changes, ${i}/${n} pairs`);
    }
    return {
      changes, rows, cis: stats(rows.map((r) => r.cis)),
      analyzeMs: stats(rows.map((r) => r.analyzeMs)), proposeReslotMs: stats(rows.map((r) => r.proposeReslotMs)),
    };
  });
  const largest = sizes.at(-1);
  return { sizes, pass: largest.analyzeMs.p95 < THRESHOLDS.analyzeP95Ms };
}

function measureDemo(changes) {
  const result = analyze({ topology: demo.topology(), changes, bufferMin: BUFFER, timeZone: 'America/Bogota' });
  const rows = [];
  for (const [field, state] of Object.entries(LABELS)) {
    for (const event of result[field] || []) {
      for (const s of event.services) {
        // Demo findings are all outside Monday–Friday business hours.
        assert.equal(s.businessMs, 0);
        const hourly = s.offHoursCostPerHour;
        const amount = (field === 'exposures' || field === 'runUps') ? 0 : hourly * s.minutes / 60;
        rows.push({ state, keys: event.changes, service: s.name, minutes: s.minutes, ...(s.unfixed && { unfixed: true }), hourly, amount });
      }
    }
  }
  assert.equal(Math.round(rows.filter((r) => r.state === LABELS.collisions).reduce((sum, r) => sum + r.amount, 0)), result.totals.costAtRisk);
  const warnings = result.naiveCount;
  const outages = result.collisions.length;
  return {
    warnings, outages, rows, jointCost: result.totals.costAtRisk,
    pass: warnings === THRESHOLDS.warnings && outages === THRESHOLDS.outages,
  };
}

function sanity() {
  const changes = demo.changes(SATURDAY).map((c) => ({ ...c, key: c.ref }));
  // E was registered for the demo as it was then: the two 40-minute SSO reboots
  // booked at 02:00 and 02:20. Its criterion is checked on that demo. The shipped
  // demo leaves room for rollback and declares 40 minutes per reboot.
  // Its results are descriptive only.
  const original = changes.map((c) => {
    if (c.key !== 'D03' && c.key !== 'D04') return c;
    const start = SATURDAY + (c.key === 'D03' ? 120 : 140) * MINUTE;
    const { downtimeMin, ...rest } = c;
    return { ...rest, start, end: start + 40 * MINUTE };
  });
  const registered = measureDemo(original);
  return { ...measureDemo(changes), pass: registered.pass, originalBookings: registered };
}

const number = (n, places = 0) => n == null ? '—' : n.toLocaleString('en-US', {
  minimumFractionDigits: places, maximumFractionDigits: places,
});
const percent = (r, places = 2) => r == null ? '—' : number(100 * r, places) + '%';
const pass = (ok) => ok ? 'Pass' : 'Fail';

function report(data) {
  const { meta, exactness: a, noise: b, bufferedNoise, reslot: c, speed: d, demo: e } = data;
  const x = data.addendum.exactness;
  const limit = meta.thresholds;
  const sizes = d.sizes;
  const largest = sizes.at(-1);
  const pooled = b.pooled;
  const ratioStats = b.metrics.warningsPerOutage;
  const range = (s) => `${number(s.p50, 2)} (${number(s.p10, 2)}–${number(s.p90, 2)})`;
  const lines = [
    `# Last Path benchmark · ${meta.mode} run`, '',
    ...(meta.mode === 'quick' ? ['**Provisional smoke check.** Run the full protocol before interpreting any threshold.', ''] : []),
    `Ran \`${meta.command}\` on ${meta.startedUtc} with Node ${meta.node} (${meta.platform} ${meta.arch}).`,
    `Source commit \`${meta.gitHead}\`. Match the measured files by the SHA-256`,
    'hashes in `results.json` (computed with LF line endings, as the repository serves them).',
    `Measurement time was ${number(meta.elapsedMs / 1000, 2)} s. The rollback buffer was ${meta.bufferMin} min.`, '',
    '| Question | Result | Criterion | Verdict |',
    '|:--|:--|:--|:--|',
    `| A. Exactness across ${number(meta.counts.companies)} companies | ${number(a.different)} of ${number(a.total)} service-minutes disagree, ${number(a.invalid.length)} invalid explanations | ${limit.mismatches} disagreements and ${limit.invalidAlternatives} invalid explanations | ${pass(a.pass)} |`,
    `| B. Planned calendar warnings per joint outage | ${range(ratioStats)} median (p10–p90) | Descriptive | — |`,
    `| B. Calendar warnings per joint outage with ${meta.bufferMin} min rollback | ${range(bufferedNoise.metrics.warningsPerOutage)} median (p10–p90) | Descriptive | — |`,
    `| C. Planner clearance where bounded search succeeds | ${percent(c.cleared)} (${number(c.both)}/${number(c.feasible)}) | Descriptive | — |`,
    `| D. analyze p95 with ${largest.changes} changes | ${number(largest.analyzeMs.p95 / 1000, 5)} s | < ${limit.analyzeP95Ms / 1000} s | ${pass(d.pass)} |`,
    `| E. Demo as registered (SSO reboots at 02:00 and 02:20) | ${e.originalBookings.warnings} warnings, ${e.originalBookings.outages} joint outages | ${limit.warnings} and ${limit.outages} respectively | ${pass(e.pass)} |`,
    `| Shipped demo (both SSO reboots booked 00:00–05:30, 40 minutes declared each) | ${e.warnings} warnings, ${e.outages} joint outages | Descriptive | — |`, '',
    '## A. Agreement by service-minute', '',
    `Overall agreement was **${percent(a.agreement, 4)}**. Differences occurred in ${number(a.affectedSeeds)} companies.`,
    `The ${number(a.changes)} single-item jobs create ${number(a.spans)} active spans. Summing spans × services within each company gives **${number(a.spanServiceChecks)} distinct checks**. Weighting each check by elapsed minutes gives ${number(a.total)} service-minutes.`,
    `The engine enumerates minimal causes exactly through \`EXACT_LIMIT = ${a.exactLimit}\` active changes touching a service. Above that cap, cause lists may be partial and participants conservative. The verdict comparison is by service and time. It does not test completeness of the lists or single-change informational findings.`,
    'Both implementations use the same model and synthetic inputs. Agreement measures consistency within that model.',
    'Each row compares membership in that state across all scored minutes. Recall uses only minutes in that reference state.', '',
    '| State | Reference min | Reported min | Missed min | Extra min | Agreement | Recall |',
    '|:--|--:|--:|--:|--:|--:|--:|',
  ];
  for (const [state, s] of Object.entries(a.classes)) {
    lines.push(`| ${state} | ${number(s.tp + s.fn)} | ${number(s.tp + s.fp)} | ${number(s.fn)} | ${number(s.fp)} | ${percent(s.agreement, 4)} | ${percent(s.recall)} |`);
  }
  lines.push('',
    `Checked **${number(a.serviceChecks)} alternatives by service** against actual time slices. Invalid explanations totaled ${number(a.invalid.length)}.`,
    `These comprise ${number(a.checks)} collision causes, ${number(a.checksByType.alone)} planned outage causes, ${number(a.checksByType.exposures)} exposure causes, ${number(a.checksByType.runUps)} run-up causes and ${number(a.checksByType.coveredCollisions)} covered causes.`,
    `The collision checks also tested ${number(a.singles)} individual members alone. The benchmark verifies listed causes and their event unions. For covered downtime it also verifies slice unions and enumerates every subset through seven active changes touching the service. Other lists may be incomplete.`,
  );
  if (a.classes['no-redundancy-joint'].fn) {
    lines.push('',
      'Some no-redundancy minutes in the reference are missing from the engine output.',
      'See [the reproduction](repro_exposure.js) and the complete discrepancy log below.');
  }

  lines.push('', '## Post-registration addendum · multi-item and rolling changes', '',
    'This extra run keeps the same maps, first items and times as A. Mulberry32 with seed 30000 + company seed draws a uniform size from 1 to 3, then extra distinct items uniformly without replacement. Each multi-item job rolls with probability 1/3. At most one of its items is down at once through rollback. The separate interpreter enumerates choices for each service and fault probe.',
    `Of ${number(x.changes)} jobs, ${number(x.itemCounts[0])} have one item, ${number(x.itemCounts[1])} two and ${number(x.itemCounts[2])} three. ${number(x.rolling)} are rolling.`,
    `The same comparison covers ${number(x.spans)} active spans and **${number(x.spanServiceChecks)} distinct span × service checks**. Agreement was **${number(x.total - x.different)}/${number(x.total)} service-minutes** (${number(x.different)} disagreements). Of ${number(x.serviceChecks)} listed service causes, ${number(x.invalid.length)} were invalid. ${pass(x.pass)} under the A thresholds.`,
    'All addendum rows, class counts, mismatches and invalid causes are separate under \`addendum\` in results.json.');
  const h = data.hardRolling;
  lines.push('', '## Second post-registration addendum · overlapping rolling phases', '',
    'A separate stream uses Mulberry32 with 60000 + seed. Cases start at seed 1 per row. The first two rows use five overlapping jobs, four rolling, with shared nested groups. The repeat row duplicates an item within each job. The nested row includes an individually fatal phase. The pool row uses three rolling jobs on the same 16 servers for 30 to 60 minutes per job. Buffers cycle through 0, 15 and 30 minutes.',
    `The ${h.rows.length} schedules contain ${h.changes} changes, ${h.rolling} rolling. The independent interpreter checked ${number(h.spanServiceChecks)} span × service pairs and ${number(h.total)} service-minutes. Disagreements totaled ${h.different} minutes. Of ${number(h.serviceChecks)} causes (${h.covered} covered), ${h.invalid.length} checks failed. ${pass(h.pass)}. Raw cases are under ` + '`hardRolling` in results.json.',
    'A covered cause is checked during planned downtime without adding minutes. Each rolling alternative must be minimal with the same phase assignments. Conservative fallback fails this exact comparison.', '',
    '| Shape | Cases | Span × service checks | analyze p50 (ms) | analyze p95 (ms) |',
    '|:--|--:|--:|--:|--:|');
  for (const r of h.sizes) lines.push(`| ${r.shape} | ${r.cases} | ${number(r.checks)} | ${number(r.analyzeMs.p50, 3)} | ${number(r.analyzeMs.p95, 3)} |`);
  lines.push('', '## B. What the calendar flags', '',
    '**These shares describe the generated schedules.** The generator sets the mix by planting two- and three-change outages,',
    'including pairs with zero planned overlap ([generator.js, lines 142–153](../src/engine/generator.js#L142-L153)),',
    'and adding background work ([lines 164–179](../src/engine/generator.js#L164-L179)). Real schedules may differ.', '',
    'Both calendars flag each overlapping pair on a shared service once. A warning belongs to a joint outage',
    'when both jobs appear in the finding. A warning alone does not establish that the pair can take a service down.',
    `The supplementary calendar adds the engine’s ${meta.bufferMin}-minute rollback buffer to every planned end.`, '',
    `Across ${number(pooled.outages)} joint outages, ${number(pooled.threePlus)} had at least three changes in their shortest listed cause.`,
    `With planned times, ${number(pooled.belonging)} of ${number(pooled.warnings)} warnings belonged to outages and ${number(pooled.missed)} outages had no warning.`,
    `With rollback, ${number(bufferedNoise.pooled.belonging)} of ${number(bufferedNoise.pooled.warnings)} warnings belonged to outages and ${number(bufferedNoise.pooled.missed)} outages had no warning.`, '',
    'Percentiles give companies equal weight. The last column divides pooled counts, using means for warnings and joint outages.', '',
    '| Per company | Calendar | n | p10 | Median | p90 | Pooled |',
    '|:--|:--|--:|--:|--:|--:|--:|');
  for (const [key, label, asShare] of [
    ['warnings', 'Warnings'], ['outages', 'Joint outages'], ['warningsPerOutage', 'Warnings per outage'],
    ['warningShare', 'Warnings belonging to outages', true],
    ['missedShare', 'Outages with no warning', true],
    ['threePlusShare', 'Outages with a shortest cause of at least three changes', true],
  ]) {
    const format = asShare ? percent : (v) => number(v, 2);
    for (const [calendarName, summary] of [['Planned', b], [`+${meta.bufferMin} min rollback`, bufferedNoise]]) {
      const s = summary.metrics[key];
      const overall = ['warnings', 'outages'].includes(key) ? s.mean : summary.pooled[key];
      lines.push(`| ${label} | ${calendarName} | ${number(s.n)} | ${format(s.p10)} | ${format(s.p50)} | ${format(s.p90)} | ${format(overall)} |`);
    }
  }

  lines.push('', '## C. Moving work within allowed windows', '',
    'The shipped planner first looks for one move, then two that clear both joint outages and no-redundancy findings. It tries a deterministic number of candidates before the greedy fallback and checks intermediate safety. Historical JSON fields beginning with “greedy” measure the shipped planner.',
    `The registered simultaneous reference found ${c.simultaneous.feasible} feasible cases. The planner cleared ${c.simultaneous.both} and tied both objectives in ${c.simultaneous.ties}. The following post-registration comparison requires a safe write order for the reference too. It rejects ${c.simultaneous.unsafePairs} otherwise clear pairs that would add downtime in either order. This changes feasibility or the optimum in ${c.simultaneous.differentOptima} instances.`,
    `The independent interpreter replayed all ${number(c.verifiedSteps)} proposed steps in order, checking each prefix for new service downtime and both final risk classes. This measures schedule safety. It cannot establish live Jira permissions, write success or network timing.`,
    `The exhaustive search evaluated ${number(c.schedules)} schedules in ${number(c.rows.length)} instances.`,
    `It could clear ${number(c.feasible)} instances with at most two moves. The shipped plan cleared ${number(c.both)} of them (${percent(c.cleared)}).`,
    `It also cleared ${number(c.greedyOnly)} outside that set with a larger move budget. Overall, it cleared outages in **${number(c.clearedTotal)}/${number(c.rows.length)}** cases and both types of risk in ${number(c.clearsBoth)}.`, '',
    `The planner used more moves than the outage-only optimum in ${number(c.extraMoves)} of ${number(c.both)} common successes.`,
    `On the ${number(c.both)} common successes, both move count and displacement matched the optimum in ${number(c.ties)} cases (${percent(c.tied)}).`,
    'This measures ties against an outage-only search of up to two moves. It does not establish general planner optimality. Differences include optional redundancy work. Negative minutes mean less displacement, which can come at the price of more moves.', '',
    '| Planner minus bounded optimum | Mean | p10 | Median | p90 |',
    '|:--|--:|--:|--:|--:|');
  for (const [name, s] of [['Changed jobs', c.moves], ['Total absolute displacement (min)', c.delayMin]]) {
    lines.push(`| ${name} | ${number(s.mean, 2)} | ${number(s.p10, 2)} | ${number(s.p50, 2)} | ${number(s.p90, 2)} |`);
  }
  lines.push('', '## D. Local wall time', '',
    `Calls per function and size total ${meta.counts.calls}. Scheduling uses a dedicated Friday make-up window.`,
    'Times include compilation. Machine load and the available slots affect these numbers.', '',
    '| Changes | Median CIs | analyze p50 (ms) | analyze p95 (ms) | proposeReslot p50 (ms) | proposeReslot p95 (ms) |',
    '|--:|--:|--:|--:|--:|--:|');
  for (const s of sizes) {
    lines.push(`| ${s.changes} | ${number(s.cis.p50, 1)} | ${number(s.analyzeMs.p50, 3)} | ${number(s.analyzeMs.p95, 3)} | ${number(s.proposeReslotMs.p50, 3)} | ${number(s.proposeReslotMs.p95, 3)} |`);
  }

  lines.push('', '## E. Demo service impact', '',
    'E was registered for the demo as it was then: two 40-minute SSO reboots booked at 02:00 and 02:20.',
    `Its criterion is checked on that demo: ${e.originalBookings.warnings} warnings, ${e.originalBookings.outages} joint outages and ${number(e.originalBookings.jointCost)} at risk.`,
    'In the shipped demo, both reboots book 00:00–05:30 on Saturday. Including rollback, overlap is possible through 06:00. Each declares 40 minutes of downtime plus 30 minutes of rollback. The joint outage can last up to 70 minutes while the times are unfixed.',
    'The shipped demo is described below. It is not a registered result.', '',
    `Saturday starts at ${new Date(meta.saturdayMs).toISOString()}. For the shipped demo the engine reports ${e.warnings} calendar warnings and ${e.outages} joint outages.`,
    `Rounded joint outage cost is up to ${number(e.jointCost)} illustrative currency units.`,
    'All demo outages fall outside business hours in America/Bogota. The amount is the illustrative off-hours rate times downtime minutes divided by sixty. Exposure minutes carry no downtime cost. Only affected services appear.', '',
    '| State | Changes | Service | Minutes | Off-hours rate / h | Amount |',
    '|:--|:--|:--|--:|--:|--:|');
  for (const r of e.rows) {
    const limit = r.unfixed ? 'up to ' : '';
    lines.push(`| ${r.state} | ${r.keys.join(' + ')} | ${r.service} | ${limit}${r.minutes} | ${number(r.hourly)} | ${limit}${number(r.amount, 2)} |`);
  }
  lines.push('', 'See [the protocol](PREREGISTRATION.md), [methods and limitations](README.md) and [all observations](results.json).', '');
  if (a.invalid.length) {
    lines.push('## Invalid alternatives', '', '```json', JSON.stringify(a.invalid, null, 2), '```', '');
  }
  if (a.mismatches.length) {
    lines.push('## Service-minute discrepancy log', '',
      `Each of the ${number(a.mismatches.length)} rows covers a contiguous interval [start, end) in minutes since local Saturday midnight.`, '',
      '<details>', '<summary>Show every discrepancy by seed</summary>', '',
      '| Seed | Service | Start | End | Reference | Engine |',
      '|--:|:--|--:|--:|:--|:--|');
    for (const m of a.mismatches) {
      lines.push(`| ${m.seed} | ${m.service} | ${m.fromMin} | ${m.toMin} | ${m.expected} | ${m.observed} |`);
    }
    lines.push('', '</details>', '');
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--quick')) {
    throw new Error('Usage: node bench/run_bench.js [--quick]');
  }
  const start = performance.now();
  const meta = metadata(args.includes('--quick'));
  const data = { meta, ...companies(meta.counts.companies) };
  data.addendum = companies(meta.counts.companies, true);
  data.hardRolling = rollingAddendum(args.includes('--quick'));
  data.reslot = reslot(meta.counts.instances);
  console.log(`C: ${data.reslot.rows.length} instances`);
  data.speed = speed(meta.counts.calls);
  data.demo = sanity();
  meta.elapsedMs = performance.now() - start;
  const markdown = report(data);
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(data, null, 2) + '\n');
  fs.writeFileSync(path.join(__dirname, 'RESULTS.md'), markdown);
  console.log(markdown.split('## A.')[0].trim());
  console.log(`Wrote both reports in ${number((performance.now() - start) / 1000, 2)} s.`);
}

if (require.main === module) main();

module.exports = { sanity, rollingAddendum, hardInput, assertSafeStep, search, runReslotCase, companies, multiItemInput, checkAlternatives, calendarPairs, calendar, calendarSummary, rates };
