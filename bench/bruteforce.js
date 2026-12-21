'use strict';

// Standalone reference. Interpret the raw topology and test actual CI failures.
// There is no cut-set enumeration, limit on cause size or event suppression.
const MINUTE = 60000;

function compileReference(topology) {
  const groups = new Map((topology.groups || []).map((group) => [group.id, group]));
  return topology.services.map((service) => {
    const cis = new Set();
    const path = new Set();

    // Compile a predicate for a node. The optional probe simulates one more
    // CI failure without copying or changing any of the current failure sets.
    function predicate(node) {
      if (typeof node === 'string') {
        if (node.startsWith('ci:')) {
          const id = node.slice(3);
          cis.add(id);
          return (down, probe) => id !== probe && !down.has(id);
        }
        if (node.startsWith('grp:')) {
          const id = node.slice(4);
          if (!groups.has(id)) throw new Error(`Unknown group ${id}`);
          if (path.has(id)) throw new Error(`Circular reference to ${id}`);
          path.add(id);
          const test = predicate(groups.get(id));
          path.delete(id);
          return test;
        }
      }

      // Series is the special case with no failures allowed. Count failed
      // branches, including every branch affected by a shared storage CI.
      const children = node.all || node.of;
      if (!Array.isArray(children)) throw new Error('Invalid service dependency');
      const tests = children.map(predicate);
      const spare = node.all ? 0 : children.length - node.k;
      return (down, probe) => {
        let remaining = spare;
        for (const test of tests) {
          if (!test(down, probe)) remaining -= 1;
          if (remaining < 0) return false;
        }
        return remaining >= 0;
      };
    }

    const up = predicate(service.structure);
    const empty = new Set();
    const baseline = new Set([...cis].filter((id) => !up(empty, id)));
    return { id: service.id, up, cis, baseline };
  });
}

// Each job owns a distinct set, even if two jobs remove exactly the same CIs.
// Apply all starts and releases at a timestamp before evaluating [start, end).
// A true return from visit stops the scan, useful for the scheduling search.
function walk(changes, bufferMin, minimumActive, visit) {
  const edges = [];
  for (const change of changes) {
    const job = { key: change.key, cis: new Set(change.cis), rolling: change.rolling };
    edges.push({ time: change.start, job, entering: true });
    edges.push({ time: change.end + (change.bufferMin ?? bufferMin) * MINUTE, job, entering: false });
  }
  edges.sort((a, b) => a.time - b.time);
  const active = new Set();
  for (let i = 0; i < edges.length - 1; i += 1) {
    const { time, job, entering } = edges[i];
    if (entering) active.add(job);
    else active.delete(job);
    const end = edges[i + 1].time;
    if (time === end || active.size < minimumActive) continue;
    if (visit(active, time, end)) return true;
  }
  return false;
}

// Exhaust the Cartesian product of rolling choices. With monotone
// dependencies, idling cannot be worse than picking an item.
function canFail(service, jobs, probe) {
  const base = new Set();
  const rolls = [];
  for (const job of jobs) {
    if (job.rolling && (job.cis.size || job.cis.length)) rolls.push(job.cis);
    else for (const ci of job.cis) base.add(ci);
  }
  function visit(i, down) {
    if (i === rolls.length) return !service.up(down, probe);
    for (const ci of rolls[i]) {
      if (visit(i + 1, new Set([...down, ci]))) return true;
    }
    return false;
  }
  return visit(0, base);
}

// For outage attribution test each job alone. For exposure attribution test
// each job with the *same* candidate CI also unavailable.
function anySingleFails(service, active, probe) {
  for (const job of active) {
    if (canFail(service, [job], probe)) return true;
  }
  return false;
}

// A joint cause must be minimal at one fixed choice of phases. Changing
// the phase while removing a job could discard a real cause. This also
// accepts a job that alone cuts a different path in some other phase.
function minimalJoint(service, jobs, probe) {
  if (jobs.length < 2) return false;
  const phases = [];
  function choose(i) {
    if (i === jobs.length) {
      const fails = (skip) => {
        const down = new Set();
        phases.forEach((cis, j) => { if (j !== skip) for (const id of cis) down.add(id); });
        return !service.up(down, probe);
      };
      return fails(-1) && phases.every((_, j) => !fails(j));
    }
    const job = jobs[i];
    for (const phase of job.rolling ? [...new Set(job.cis)].map((ci) => [ci]) : [job.cis]) {
      phases[i] = phase;
      if (choose(i + 1)) return true;
    }
    return false;
  }
  return choose(0);
}

// Planned downtime can mask an independent joint cut. Ignore fatal
// individual phases and check whether the remaining choices can still
// stop the service. The primary service-minute label stays unchanged.
function coveredJoint(service, active) {
  const candidates = [];
  for (const job of active) {
    if (job.rolling) {
      const cis = [...job.cis].filter((ci) => service.up(new Set([ci])));
      if (cis.length) candidates.push({ ...job, cis });
    } else if (service.up(job.cis)) candidates.push(job);
  }
  return candidates.length > 1 && canFail(service, candidates);
}

function classify(service, active) {
  if (canFail(service, active)) {
    if (anySingleFails(service, active)) return { state: 'outage-alone', covered: coveredJoint(service, active) };
    return { state: 'outage-joint' };
  }
  // Keep every joint single point for this exact slice. When an exposure
  // spans several slices, a candidate cause must expose the same live CI
  // while its own jobs overlap, even if other CIs are also indispensable.
  const singlePoints = [];
  if (active.size >= 2) {
    for (const id of service.cis) {
      if (service.baseline.has(id)) continue;
      if (canFail(service, active, id) && !anySingleFails(service, active, id)) {
        singlePoints.push(id);
      }
    }
  }
  return singlePoints.length ? { state: 'no-redundancy-joint', singlePoints } : { state: 'fine' };
}

function bruteForce({ topology, changes, bufferMin = 30, services = compileReference(topology) }) {
  const slices = [];
  walk(changes, bufferMin, 1, (active, start, end) => {
    for (const service of services) {
      slices.push({ serviceId: service.id, start, end, ...classify(service, active) });
    }
  });
  return slices;
}

// A joint outage requires at least two active jobs. Skip all exposure probes
// and stop on the first counterexample to an outage-free schedule.
function hasJointOutage(services, changes, bufferMin = 30) {
  return walk(changes, bufferMin, 2, (active) =>
    services.some((service) => canFail(service, active) && !anySingleFails(service, active)));
}

module.exports = { canFail, minimalJoint, compileReference, bruteForce, hasJointOutage };
