'use strict';

// From the repository root: node bench/run_bench.js [--quick]
// No external dependencies, network access, or clock-dependent input schedules.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { analyze, proposeReslot } = require('../src/engine');
const demo = require('../src/engine/demo');
const { generateCompany, mulberry32 } = require('../src/engine/generator');
const { compileReference, bruteForce, hasJointOutage } = require('./bruteforce');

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
    'src/engine/generator.js', 'src/engine/index.js', 'src/engine/demo.js', 'src/engine/extras.js'];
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
  const end = Math.min(...jobs.map((job) => job.end + bufferMin * MINUTE));
  const witnesses = slices.filter((row) => row.serviceId === finding.id && row.state === state &&
    finding.intervals.some(([a, b]) => Math.max(a, row.start, start) < Math.min(b, row.end, end)));
  if (!witnesses.length) return 'no common service interval in the reference';

  // Evaluate just these jobs against the independent tree. Rebuild the
  // failure set on each removal since two jobs may touch the same CI.
  // Outages are monotone, so checking each one-job removal proves minimality.
  const failures = (subset) => new Set(subset.flatMap((job) => job.cis));
  const down = failures(jobs);
  const reduced = jobs.map((removed) => failures(jobs.filter((job) => job !== removed)));
  if (state === 'no-redundancy-joint') {
    if (!service.up(down)) return 'service down under an exposure alternative';
    const matches = witnesses.some((row) => row.singlePoints.some((ci) =>
      finding.singlePoints.includes(ci) && !service.up(down, ci) && reduced.every((set) => service.up(set, ci))));
    return matches ? null : 'no matching joint single point with this minimal cause';
  }
  if (service.up(down)) return 'alternative leaves the service up';
  if (reduced.some((set) => !service.up(set))) return 'outage cause has a redundant member';
  return null;
}

function checkAlternatives({ seed, result, services, changes, bufferMin, reference, invalid }) {
  const index = new Map(changes.map((c) => [c.key, c]));
  const signature = (keys) => JSON.stringify([...keys].sort());
  const checksByType = {};
  let singles = 0;
  for (const [field, state] of Object.entries(LABELS)) {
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
            const failedAlone = jobs.filter((job) => !service.up(new Set(job.cis))).map((job) => job.key);
            if (failedAlone.length) {
              invalid.push({ ...context, keys, failedAlone, reason: 'member causes outage alone' });
              continue;
            }
          }
          const reason = causeError(state, finding, service, reference, jobs, bufferMin);
          if (reason) invalid.push({ ...context, keys, reason });
        }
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

function companies(n) {
  const rows = [];
  const mismatches = [];
  const invalid = [];
  for (let seed = 1; seed <= n; seed++) {
    const input = inputs(seed);
    const services = compileReference(input.topology);
    const reference = bruteForce({ ...input, services });
    checkCoverage(input, reference);
    const result = analyze(input);
    const minutes = compareMinutes(seed, reference, result, services, mismatches);
    const alternatives = checkAlternatives({ seed, result, services, ...input, reference, invalid });
    const plain = calendarPairs(input.changes, services, 0);
    assert.deepEqual(plain, result.naive.map((pair) => pair.changes), `Different planned overlap pairs, seed ${seed}`);
    const noise = calendar(result.collisions, plain);
    const buffered = calendar(result.collisions, calendarPairs(input.changes, services, input.bufferMin));
    rows.push({
      seed, cis: input.topology.cis.length, services: services.length, groups: input.topology.groups.length,
      changes: input.changes.length, ...minutes, ...alternatives, ...noise, ...rates(noise),
      buffered: { ...buffered, ...rates(buffered) },
    });
    if (seed % 250 === 0) console.log(`A/B: ${seed}/${n}`);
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
  const checksByType = Object.fromEntries(Object.keys(LABELS).map((field) => [field, sum(countsByCompany, field)]));
  const exactness = {
    total, different, agreement: ratio(total - different, total), classes,
    checks: sum(rows, 'checks'), singles: sum(rows, 'singles'), invalid, mismatches,
    checksByType, serviceChecks: Object.values(checksByType).reduce((total, n) => total + n, 0),
    affectedSeeds: rows.filter((row) => row.different).length,
    pass: different === THRESHOLDS.mismatches && invalid.length === THRESHOLDS.invalidAlternatives,
  };
  return { rows, exactness, noise: calendarSummary(rows), bufferedNoise: calendarSummary(rows.map((r) => r.buffered)) };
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

function search(changes, slots, clear) {
  const trial = changes.slice();
  let schedules = 0;
  let best = null;
  function visit(first, moves, delay) {
    schedules++;
    if (clear(trial) && (!best || moves < best.moves || (moves === best.moves && delay < best.delay))) {
      best = { moves, delay };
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
        visit(i + 1, moves + 1, delay + Math.abs(delta) / MINUTE);
      }
      trial[i] = job;
    }
  }
  visit(0, 0, 0);
  return { schedules, best };
}

function runReslotCase(seed, saturdayMs, bufferMin = 30) {
  const { topology, changes, windows, slots } = smallInstance(seed, saturdayMs, bufferMin);
  const services = compileReference(topology);
  const clear = (jobs) => !hasJointOutage(services, jobs, bufferMin);
  assert.ok(!clear(changes), `Missing planted outage, seed ${seed}`);
  const { schedules, best } = search(changes, slots, clear);
  const plan = proposeReslot({ topology, changes, windows, bufferMin, now: saturdayMs - DAY });

  // The engine coalesces repeated edits of one key. Score the final
  // displacement of each job, including moves to restore redundancy.
  const replay = changes.slice();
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
  }
  const greedyClears = clear(replay);
  const greedyMoves = replay.filter((job, i) => job.start !== changes[i].start).length;
  const greedyDelayMin = replay.reduce((sum, job, i) => sum + Math.abs(job.start - changes[i].start) / MINUTE, 0);
  assert.equal(greedyClears, plan.after.collisions === 0, `Replay differs, seed ${seed}`);
  if (greedyClears && greedyMoves <= 2) {
    assert.ok(best && (best.moves < greedyMoves || (best.moves === greedyMoves && best.delay <= greedyDelayMin)),
      `Bounded search missed a feasible plan, seed ${seed}`);
  }
  return {
    seed, changes: changes.length, windows: windows.length, schedules,
    feasible: best !== null, optimalMoves: best?.moves ?? null, optimalDelayMin: best?.delay ?? null,
    greedyClears, greedyMoves, greedyDelayMin,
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
  const ties = both.filter((r) => r.extraMoves === 0 && r.extraDelayMin === 0).length;
  return {
    rows, schedules: sum(rows, 'schedules'), feasible: feasible.length, both: both.length, ties,
    cleared: ratio(both.length, feasible.length), tied: ratio(ties, both.length),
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

function sanity() {
  const changes = demo.changes(SATURDAY).map((c) => ({ ...c, key: c.ref }));
  const result = analyze({ topology: demo.topology(), changes, bufferMin: BUFFER });
  const rows = [];
  for (const [field, state] of Object.entries(LABELS)) {
    for (const event of result[field] || []) {
      for (const s of event.services) {
        const amount = (field === 'exposures' || field === 'runUps') ? 0 : s.costPerHour * s.minutes / 60;
        rows.push({ state, keys: event.changes, service: s.name, minutes: s.minutes, hourly: s.costPerHour, amount });
      }
    }
  }
  const warnings = result.naiveCount;
  const outages = result.collisions.length;
  return {
    warnings, outages, rows, jointCost: result.totals.costAtRisk,
    pass: warnings === THRESHOLDS.warnings && outages === THRESHOLDS.outages,
  };
}

const number = (n, places = 0) => n == null ? '—' : n.toLocaleString('en-US', {
  minimumFractionDigits: places, maximumFractionDigits: places,
});
const percent = (r, places = 2) => r == null ? '—' : number(100 * r, places) + '%';
const pass = (ok) => ok ? 'Pass' : 'Fail';

function report(data) {
  const { meta, exactness: a, noise: b, bufferedNoise, reslot: c, speed: d, demo: e } = data;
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
    'Measured from an internal commit; the public history is squashed, so match the measured files by the SHA-256',
    'hashes in `results.json` (computed with LF line endings, as the repository serves them).',
    `Measurement time was ${number(meta.elapsedMs / 1000, 2)} s. The rollback buffer was ${meta.bufferMin} min.`, '',
    '| Question | Result | Criterion | Verdict |',
    '|:--|:--|:--|:--|',
    `| A. Exactness across ${number(meta.counts.companies)} companies | ${number(a.different)} of ${number(a.total)} service-minutes disagree, ${number(a.invalid.length)} invalid explanations | ${limit.mismatches} disagreements and ${limit.invalidAlternatives} invalid explanations | ${pass(a.pass)} |`,
    `| B. Planned calendar warnings per joint outage | ${range(ratioStats)} median (p10–p90) | Descriptive | — |`,
    `| B. Calendar warnings per joint outage with ${meta.bufferMin} min rollback | ${range(bufferedNoise.metrics.warningsPerOutage)} median (p10–p90) | Descriptive | — |`,
    `| C. Greedy clearance where bounded search succeeds | ${percent(c.cleared)} (${number(c.both)}/${number(c.feasible)}) | Descriptive | — |`,
    `| D. analyze p95 with ${largest.changes} changes | ${number(largest.analyzeMs.p95 / 1000, 5)} s | < ${limit.analyzeP95Ms / 1000} s | ${pass(d.pass)} |`,
    `| E. Demo | ${e.warnings} warnings, ${e.outages} joint outages | ${limit.warnings} and ${limit.outages} respectively | ${pass(e.pass)} |`, '',
    '## A. Agreement by service-minute', '',
    `Overall agreement was **${percent(a.agreement, 4)}**. Differences occurred in ${number(a.affectedSeeds)} companies.`,
    'Each row compares membership in that state across all scored minutes. Recall uses only minutes in that reference state.', '',
    '| State | Reference min | Reported min | Missed min | Extra min | Agreement | Recall |',
    '|:--|--:|--:|--:|--:|--:|--:|',
  ];
  for (const [state, s] of Object.entries(a.classes)) {
    lines.push(`| ${state} | ${number(s.tp + s.fn)} | ${number(s.tp + s.fp)} | ${number(s.fn)} | ${number(s.fp)} | ${percent(s.agreement, 4)} | ${percent(s.recall)} |`);
  }
  lines.push('',
    `Checked **${number(a.serviceChecks)} alternatives by service** against actual time slices. Invalid explanations totaled ${number(a.invalid.length)}.`,
    `These comprise ${number(a.checks)} collision causes, ${number(a.checksByType.alone)} planned outage causes, ${number(a.checksByType.exposures)} exposure causes and ${number(a.checksByType.runUps)} run-up causes.`,
    `The collision checks also tested ${number(a.singles)} individual members alone. The benchmark verifies listed causes and their event unions. Other possible causes may be absent.`,
  );
  if (a.classes['no-redundancy-joint'].fn) {
    lines.push('',
      'Some no-redundancy minutes in the reference are missing from the engine output.',
      'See [the reproduction](repro_exposure.js) and the complete discrepancy log below.');
  }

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
    `The exhaustive search evaluated ${number(c.schedules)} schedules in ${number(c.rows.length)} instances.`,
    `It could clear ${number(c.feasible)} instances with at most two moves. The greedy plan cleared ${number(c.both)} of them (${percent(c.cleared)}).`,
    `It also cleared ${number(c.greedyOnly)} outside that set with a larger move budget.`, '',
    `On the ${number(c.both)} common successes, both move count and displacement matched the optimum in ${number(c.ties)} cases (${percent(c.tied)}).`,
    'Differences include optional redundancy work. Negative minutes mean less displacement, which can come at the price of more moves.', '',
    '| Greedy minus bounded optimum | Mean | p10 | Median | p90 |',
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
    `Saturday starts at ${new Date(meta.saturdayMs).toISOString()}. The engine reports ${e.warnings} calendar warnings and ${e.outages} joint outages.`,
    `Rounded joint outage cost totals ${number(e.jointCost)} illustrative currency units.`,
    'The amount is hourly rate times minutes divided by sixty for downtime. Exposure minutes carry no downtime cost. Only affected services appear.', '',
    '| State | Changes | Service | Minutes | Hourly rate | Amount |',
    '|:--|:--|:--|--:|--:|--:|');
  for (const r of e.rows) {
    lines.push(`| ${r.state} | ${r.keys.join(' + ')} | ${r.service} | ${r.minutes} | ${number(r.hourly)} | ${number(r.amount, 2)} |`);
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

module.exports = { checkAlternatives, calendarPairs, calendar, calendarSummary, rates };
