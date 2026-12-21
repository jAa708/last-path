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
    const job = new Set(change.cis);
    edges.push({ time: change.start, job, entering: true });
    edges.push({ time: change.end + bufferMin * MINUTE, job, entering: false });
  }
  edges.sort((a, b) => a.time - b.time);
  const active = new Set();
  for (let i = 0; i < edges.length - 1; i += 1) {
    const { time, job, entering } = edges[i];
    if (entering) active.add(job);
    else active.delete(job);
    const end = edges[i + 1].time;
    if (time === end || active.size < minimumActive) continue;
    const down = new Set();
    for (const jobCis of active) {
      for (const id of jobCis) down.add(id);
    }
    if (visit(active, down, time, end)) return true;
  }
  return false;
}

// For outage attribution test each job alone. For exposure attribution test
// each job with the *same* candidate CI also unavailable.
function anySingleFails(service, active, probe) {
  for (const job of active) {
    if (!service.up(job, probe)) return true;
  }
  return false;
}

function classify(service, active, down) {
  if (!service.up(down)) {
    return { state: anySingleFails(service, active) ? 'outage-alone' : 'outage-joint' };
  }
  // Keep every joint single point for this exact slice. When an exposure
  // spans several slices, a candidate cause must expose the same live CI
  // while its own jobs overlap, even if other CIs are also indispensable.
  const singlePoints = [];
  if (active.size >= 2) {
    for (const id of service.cis) {
      if (down.has(id) || service.baseline.has(id)) continue;
      if (!service.up(down, id) && !anySingleFails(service, active, id)) {
        singlePoints.push(id);
      }
    }
  }
  return singlePoints.length ? { state: 'no-redundancy-joint', singlePoints } : { state: 'fine' };
}

function bruteForce({ topology, changes, bufferMin = 30, services = compileReference(topology) }) {
  const slices = [];
  walk(changes, bufferMin, 1, (active, down, start, end) => {
    for (const service of services) {
      slices.push({ serviceId: service.id, start, end, ...classify(service, active, down) });
    }
  });
  return slices;
}

// A joint outage requires at least two active jobs. Skip all exposure probes
// and stop on the first counterexample to an outage-free schedule.
function hasJointOutage(services, changes, bufferMin = 30) {
  return walk(changes, bufferMin, 2, (active, down) =>
    services.some((service) => !service.up(down) && !anySingleFails(service, active)));
}

module.exports = { compileReference, bruteForce, hasJointOutage };
