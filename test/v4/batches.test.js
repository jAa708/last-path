'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, clipEvent, proposeReslot, safeTransition, serviceCut, compileServices } = require('../../src/engine');
const { whatIf } = require('../../src/engine/extras');
const { mulberry32 } = require('../../src/engine/generator');

const M = 60000;
const pool = (k, ids) => ({ k, of: [...ids].map((x) => 'ci:' + x) });
const service = (id, structure, costPerHour = 600) => ({ id, name: id, structure, costPerHour });
const change = (key, ids, batchSize) => ({ key, start: 90 * M, end: 150 * M, cis: [...ids],
  ...(batchSize ? { rolling: true, batchSize } : {}) });
const input = (services, changes) => ({ topology: { services }, changes, bufferMin: 0, includeSlices: true });

function batchTest(name, run) {
  test(name, (t) => {
    // The engine still applies its step limits and treats a zero budget as exhausted.
    t.mock.method(Date, 'now', () => 0);
    t.mock.method(performance, 'now', () => 0);
    run();
  });
}

batchTest('batch 1 matches legacy rolling on the original 300 seeded schedules including cuts, phases and notes', () => {
  const random = mulberry32(117);
  const farm = pool(2, 'abc');
  const services = [service('s', farm), service('t', { k: 1, of: [farm, { all: ['ci:a', 'ci:d'] }] }),
    service('u', { all: [pool(1, 'abc'), 'ci:e'] })];
  for (let seed = 1; seed <= 300; seed++) {
    const jobs = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, i) => {
      const start = Math.floor(random() * 4) * 30 * M;
      return { key: 'J' + i, start, end: start + 60 * M, bufferMin: random() < 0.5 ? 15 : 0,
        rolling: i === 0 || random() < 0.6, cis: [...'abcde'].filter(() => random() < 0.4) };
    });
    const waves = jobs.map((job) => job.rolling ? { ...job, batchSize: 1 } : job);
    assert.deepEqual(analyze(input(services, waves)), analyze(input(services, jobs)), 'seed ' + seed);
  }
});

batchTest('batch capacity counts distinct items, and a full batch is simultaneous even with no rolling budget', () => {
  const services = [service('farm', pool(2, 'abcd'))];
  const a = change('A', 'abbc', 2);
  const alone = analyze(input(services, [a]));
  assert.equal(alone.alone.length, 0);
  const [note] = alone.perChange.A.lastPaths;
  assert.deepEqual(note.whileDown, ['a', 'b']);
  assert.deepEqual(note.items, ['c', 'd']);
  for (const batchSize of [3, 10]) {
    const full = analyze({ ...input(services, [{ ...a, batchSize }]), rollingBudgetMs: 0 });
    assert.deepEqual(full, analyze(input(services, [change('A', 'abc')])));
  }
  const together = input(services, [a, change('B', 'bc')]);
  assert.deepEqual(analyze(together).collisions[0].services[0].cutSets, [['a', 'b', 'c']]);
  assert.deepEqual(serviceCut(compileServices(together.topology)[0], together.changes), ['a', 'b', 'c']);
});

batchTest('a mixed batch can fail alone or in a joint phase, while a batch always over capacity has no partner', () => {
  const a = change('A', 'abx', 2);
  const b = change('B', 'c');
  const opts = input([service('s', pool(2, 'abc'))], [a, b]);
  const { alone, coveredCollisions, totals } = analyze(opts);
  assert.deepEqual(alone[0].services[0].cutSets, [['a', 'b']]);
  assert.deepEqual(coveredCollisions[0].alternatives, [['A', 'B']]);
  assert.deepEqual(coveredCollisions[0].services[0].cutSets, [['a', 'c']]);
  assert.deepEqual([totals.costAtRisk, totals.downtimeCost], [0, 600]);
  const allFatal = analyze(input([service('s', pool(3, 'abcx'))], [a, b]));
  assert.equal(allFatal.perChange.B.status, 'green');
  assert.deepEqual(allFatal.coveredCollisions, []);
});

batchTest('overlapping batches can prove both a pair and an indispensable triple in another phase of a flat farm', () => {
  const jobs = [change('A', 'abc', 2), change('B', 'acd', 2), change('C', 'ade', 2)];
  const result = analyze(input([service('farm', pool(2, 'abcde'))], jobs));
  const [ev] = result.collisions;
  assert.deepEqual(ev.alternatives, [['A', 'B'], ['A', 'C'], ['B', 'C'], ['A', 'B', 'C']]);
  const [slice] = clipEvent(ev, [[100 * M, 110 * M]], null, 'C').services[0].slices;
  const choices = Object.values(slice.witnesses.at(-1));
  assert.equal(choices.length, 3);
  assert.equal(new Set(choices.flat()).size, 4);
  for (const picked of choices) {
    assert.equal(picked.length, 2);
    assert.equal(new Set(choices.filter((p) => p !== picked).flat()).size, 3);
  }
});

batchTest('a blocked slot can displace a previous assignment without taking a shared item down twice', () => {
  const jobs = [change('A', 'abc', 2), change('B', 'abd', 2)];
  const result = analyze(input([service('farm', pool(1, 'abcd'))], jobs));
  const { choices } = result.collisions[0].services[0].slices[0];
  assert.equal(choices.A.length, 2);
  assert.equal(choices.B.length, 2);
  assert.deepEqual([...choices.A, ...choices.B].sort(), [...'abcd']);
  assert.ok(choices.A.includes('c') && choices.B.includes('d'));
});

batchTest('what-if and re-slot retain the capacity, the rollback time and a feasible batch witness', () => {
  const a = { ...change('A', 'abc', 2), bufferMin: 15 };
  const b = { ...change('B', 'd'), start: 155 * M, end: 215 * M, pinned: true };
  const opts = input([service('farm', pool(2, 'abcd'))], [a, b]);
  const [hit] = whatIf({ ...opts, candidate: a }).collisions;
  assert.deepEqual([hit.with, hit.start, hit.end, hit.lastPath], [['B'], b.start, 165 * M, ['a', 'b', 'd']]);
  assert.deepEqual(whatIf({ ...opts, candidate: { ...a, batchSize: 1 } }).collisions, []);
  const plan = proposeReslot({ ...opts, windows: [{ name: 'first', start: 60 * M, end: 240 * M }] });
  assert.deepEqual(plan.moves.map((m) => m.key), ['A']);
  assert.equal(plan.after.collisions, 0);
  assert.ok(plan.moves[0].to.end + 15 * M <= b.start);
  const replacement = { ...a, rolling: undefined };
  assert.deepEqual(analyze({ ...opts, changes: [replacement, b] }), analyze(opts));
});

batchTest('two slots can cut two of three services at once, priced with the users in that same scenario', () => {
  const services = [...'abc'].map((ci, i) => ({ ...service(ci, pool(1, ci + 'd'), 600 * (i + 1)), users: 10 ** i }));
  const result = analyze(input(services, [change('A', 'abc', 2), change('B', 'd')]));
  const [outage] = result.collisions;
  assert.equal(outage.rollingAlternatives, true);
  assert.deepEqual([outage.costAtRisk, outage.usersAffected, result.totals.costAtRisk, result.totals.downtimeCost],
    [3000, 110, 3000, 3000]);
  assert.equal(clipEvent(outage, [[100 * M, 130 * M]]).costAtRisk, 1500);
});

batchTest('a 25% wave of 1,000 machines stays exact on a flat farm without enumerating its subsets', () => {
  const fleet = Array.from({ length: 1000 }, (_, i) => 'host' + i);
  const jobs = [change('A', fleet, 250), change('B', fleet, 250)];
  const result = analyze(input([service('farm', pool(750, fleet))], jobs));
  assert.equal(result.rollingFallback, false);
  assert.equal(result.perChange.A.lastPaths[0].whileDown.length, 250);
  assert.equal(result.collisions[0].services[0].cutSets[0].length, 251);
});

batchTest('two 25% waves that remove the last spare on a large farm stay amber within the step limit', () => {
  const fleet = Array.from({ length: 500 }, (_, i) => 'host' + i);
  const jobs = [change('A', fleet, 125), change('B', fleet, 125)];
  const result = analyze(input([service('farm', pool(250, fleet))], jobs));
  assert.equal(result.rollingFallback, false);
  assert.equal(result.perChange.A.status, 'amber');
  assert.deepEqual(result.exposures[0].services[0].singlePoints, fleet);
});

batchTest('three 25% waves on the same fleet can have distinct minimal causes at different thresholds', () => {
  const fleet = Array.from({ length: 100 }, (_, i) => 'host' + i);
  const jobs = ['A', 'B', 'C'].map((key) => change(key, fleet, 25));
  for (const k of [75, 60]) {
    const result = analyze(input([service('farm', pool(k, fleet))], jobs));
    assert.equal(result.rollingFallback, false);
    const [slice] = result.collisions[0].services[0].slices;
    const pairs = [['A', 'B'], ['A', 'C'], ['B', 'C']];
    assert.deepEqual(slice.alternatives, k === 75 ? pairs : [...pairs, ['A', 'B', 'C']]);
    if (k === 60) {
      const phases = Object.values(slice.witnesses.at(-1));
      assert.ok(phases.every((phase) => new Set(phase).size === 25));
      assert.equal(new Set(phases.flat()).size, 41);
      assert.ok(phases.every((phase) => new Set(phases.filter((p) => p !== phase).flat()).size < 41));
    }
  }
});

batchTest('time exhaustion retries whole batches as simultaneous, marks uncertainty and blocks re-slot', () => {
  const jobs = [change('A', 'abc', 2), change('B', 'd')];
  const opts = { ...input([service('farm', pool(2, 'abcd'))], jobs), rollingBudgetMs: 0 };
  const result = analyze(opts);
  assert.equal(result.alone[0].rollingFallback, true);
  assert.equal(result.alone[0].rollingTimedOut, true);
  assert.deepEqual(result.alone[0].services[0].cutSets, [['a', 'b', 'c']]);
  assert.equal(result.perChange.B.status, 'unchecked');
  assert.equal(safeTransition(result, result), false);
  assert.deepEqual(proposeReslot({ ...opts, windows: [{ start: 60 * M, end: 240 * M }] }).moves, []);
});

batchTest('the work cap stops inter-service combinations lazily even when the wall clock stands still', () => {
  const ids = Array.from({ length: 32 }, (_, i) => 'x' + i);
  const opts = input([service('left', pool(1, ids.slice(0, 16))), service('right', pool(1, ids.slice(16)))],
    [change('A', ids, 16)]);
  const result = analyze(opts);
  assert.equal(result.rollingFallback, true);
  assert.equal(result.rollingTimedOut, false);
  assert.equal(result.totals.downtimeCost, 1200);
});

// Independent oracle for small maps. Each of six items is one bit. Visit
// every ordered selection without replacement, including permutations of
// the same subset. No engine helpers, time edges or matching algorithms.
const alphabet = [...'abcdef'];
const bit = (ci) => 1 << alphabet.indexOf(ci);
const mask = (ids) => ids.reduce((acc, ci) => acc | bit(ci), 0);
function orders(job) {
  if (!job.rolling) return [mask(job.cis)];
  const phases = [];
  function pick(chosen, remaining) {
    if (!remaining) { phases.push(chosen); return; }
    for (const ci of job.cis) if (!(chosen & bit(ci))) pick(chosen | bit(ci), remaining - 1);
  }
  pick(0, Math.min(job.cis.length, job.batchSize));
  return phases;
}
function failureTable(node) {
  function up(n, down) {
    if (typeof n === 'string') return !(bit(n.slice(3)) & down);
    if (n.all) return n.all.every((child) => up(child, down));
    return n.of.filter((child) => up(child, down)).length >= n.k;
  }
  return Array.from({ length: 64 }, (_, down) => !up(node, down));
}
function enumerate(jobs) {
  let rows = [[0]];
  for (const job of jobs) {
    const phases = orders(job);
    rows = rows.flatMap((row) => phases.map((phase) => row.concat(row.map((down) => down | phase))));
  }
  return rows;
}
function classify(jobs, rows, fails) {
  function minimalCauses(probe) {
    const causes = new Set();
    for (const row of rows) {
      if (!fails[row.at(-1) | probe]) continue;
      for (let set = 1; set < row.length; set++) {
        if (!fails[row[set] | probe]) continue;
        const members = jobs.filter((_, i) => set & (1 << i));
        if (jobs.some((_, i) => (set & (1 << i)) && fails[row[set ^ (1 << i)] | probe])) continue;
        causes.add(members.map((job) => job.key).join('+'));
      }
    }
    return [...causes].sort();
  }
  const cuts = minimalCauses(0);
  const solo = cuts.filter((cause) => !cause.includes('+'));
  const joint = cuts.filter((cause) => cause.includes('+'));
  const exposed = [];
  if (!cuts.length) for (const ci of alphabet) {
    if (fails[bit(ci)]) continue;
    const causes = minimalCauses(bit(ci));
    if (causes.every((cause) => cause.includes('+'))) for (const cause of causes) exposed.push(ci + '/' + cause);
  }
  return { solo, joint: solo.length ? [] : joint, covered: solo.length ? joint : [], exposed };
}
function observed(result, id, time) {
  const causes = (...events) => [...new Set(events.flatMap((e) => e.services.filter((s) => s.id === id)
    .flatMap((s) => s.slices.filter((p) => p.start <= time && time < p.end)
      .flatMap((p) => p.alternatives.map((keys) => (p.singlePoints.length ? p.singlePoints[0] + '/' : '') + keys.join('+'))))))].sort();
  return { solo: causes(...result.alone), joint: causes(...result.collisions), covered: causes(...result.coveredCollisions),
    exposed: causes(...result.exposures, ...result.runUps) };
}

batchTest('300 small random schedules agree with every ordering of every b-subset minute by minute', () => {
  const random = mulberry32(20261221);
  const n = (limit) => Math.floor(random() * limit);
  for (let seed = 0; seed < 300; seed++) {
    const services = [service('flat', pool(1 + n(4), 'abcd'), 60),
      service('nested', { k: 1 + n(2), of: [pool(1 + n(2), 'abc'), { all: ['ci:a', 'ci:d'] }, 'ci:e'] }, 120),
      service('series', { all: [pool(1, 'ade'), pool(1, 'bce'), 'ci:f'] }, 240)];
    const failures = services.map((s) => failureTable(s.structure));
    const changes = Array.from({ length: 2 + n(3) }, (_, i) => {
      const ids = new Set();
      const size = i ? 1 + n(4) : 3 + n(2);
      while (ids.size < size) ids.add(alphabet[n(alphabet.length)]);
      const start = n(3) * M;
      return { ...change('J' + i, ids, i ? n(4) : 2), start, end: start + (1 + n(3)) * M, bufferMin: n(2) };
    });
    const result = analyze(input(services, changes));
    assert.equal(result.rollingFallback, false, 'seed ' + seed);
    let risk = 0;
    let downtime = 0;
    for (let minute = 0; minute <= 6; minute++) {
      const time = minute * M;
      const active = changes.filter((job) => job.start <= time && time < job.end + job.bufferMin * M);
      const rows = enumerate(active);
      const expected = failures.map((fails) => classify(active, rows, fails));
      for (const [i, svc] of services.entries()) {
        assert.deepEqual(observed(result, svc.id, time), expected[i], JSON.stringify({ seed, minute, svc, active }));
      }
      const quote = (row, onlyJoint) => services.reduce((total, svc, i) =>
        total + (failures[i][row.at(-1)] && (!onlyJoint || !expected[i].solo.length) ? svc.costPerHour / 60 : 0), 0);
      risk += Math.max(...rows.map((row) => quote(row, true)));
      downtime += Math.max(...rows.map((row) => quote(row, false)));
    }
    assert.deepEqual([result.totals.costAtRisk, result.totals.downtimeCost], [risk, downtime], 'seed ' + seed);
  }
});
