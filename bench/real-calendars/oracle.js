'use strict';

// Independent brute force for this study's series of flat k-of-n groups.
// No engine code, resolved trees, event participants or causes enter the reference.
const FINE = { state: 'fine', covered: false, points: [] };
const JOINT = { state: 'outage-joint', covered: false, points: [] };

function predicates(topology) {
  const raw = new Map(topology.groups.map(group => [group.id, group]));
  const known = new Set();
  const services = topology.services.map(({ id, structure }) => {
    const groups = (structure.all || [structure]).map(ref => {
      const group = typeof ref === 'string' && ref.startsWith('grp:') ? raw.get(ref.slice(4)) : ref;
      if (!group?.of || !Number.isInteger(group.k) || group.k < 1 || group.k >= group.of.length) {
        throw new Error(`Invalid study group for ${id}`);
      }
      const members = group.of.map(leaf => {
        if (!leaf.startsWith('ci:')) throw new Error(`Expected a flat group for ${id}`);
        known.add(leaf.slice(3));
        return leaf.slice(3);
      });
      return { members, k: group.k };
    });

    // Recount live members with an optional further failure. Every group
    // has k < n and unique members, so no single failure is fatal at baseline.
    function up(down, probe) {
      for (const { members, k } of groups) {
        let live = 0;
        for (const ci of members) if (ci !== probe && !down.has(ci)) live++;
        if (live < k) return false;
      }
      return true;
    }
    return { id, up, members: groups.flatMap(group => group.members) };
  });
  return { services, known };
}

function union(jobs) {
  const down = new Set();
  for (const job of jobs) for (const ci of job) down.add(ci);
  return down;
}

function classify({ up, members }, jobs, down) {
  if (!up(down)) {
    const safeAlone = jobs.filter(job => up(job));
    if (safeAlone.length === jobs.length) return JOINT;
    // Remove every job sufficient by itself, then look for a second cause.
    const covered = safeAlone.length > 1 && !up(union(safeAlone));
    return { state: 'outage-alone', covered, points: [] };
  }
  if (jobs.length < 2 || !members.some(ci => down.has(ci))) return FINE;
  const points = [];
  for (const ci of members) {
    if (down.has(ci) || up(down, ci)) continue;
    // The same probe must be harmless alongside every individual job.
    if (jobs.every(job => up(job, ci))) points.push(ci);
  }
  return points.length ? { state: 'no-redundancy-joint', covered: false, points } : FINE;
}

const fields = {
  collisions: 'outage-joint',
  alone: 'outage-alone',
  exposures: 'no-redundancy-joint',
  runUps: 'no-redundancy-joint',
  coveredCollisions: 'covered'
};

function samePoints(set, list) {
  return set.size === list.length && list.every(ci => set.has(ci));
}

// An event's envelope can span gaps. Expand each service's own intervals
// at the input boundaries, and check that the original slices cover them.
function observations(result, times) {
  const index = new Map(times.map((time, i) => [time, i]));
  const rows = new Map();
  function row(serviceId, start, end) {
    const key = start + '/' + end;
    if (!rows.has(key)) rows.set(key, new Map());
    const byService = rows.get(key);
    if (!byService.has(serviceId)) {
      byService.set(serviceId, { serviceId, start, end, labels: new Set(), covered: false, points: new Set() });
    }
    return byService.get(serviceId);
  }

  for (const [field, state] of Object.entries(fields)) {
    for (const event of result[field]) for (const svc of event.services) {
      const intervals = new Set();
      const slices = new Set();
      const allPoints = new Set();
      for (const [a, b] of svc.intervals) {
        if (!index.has(a) || !index.has(b) || a >= b) {
          row(svc.id, a, b).error = 'interval outside the change boundaries';
          continue;
        }
        for (let i = index.get(a); i < index.get(b); i++) {
          const r = row(svc.id, times[i], times[i + 1]);
          intervals.add(r);
          if (state === 'covered') r.covered = true;
          else r.labels.add(state);
        }
      }
      for (const part of svc.slices || []) {
        const r = row(svc.id, part.start, part.end);
        slices.add(r);
        if (!intervals.has(r)) r.error = 'slice outside service intervals';
        for (const ci of part.singlePoints) {
          r.points.add(ci);
          allPoints.add(ci);
        }
      }
      for (const r of intervals) {
        if (!slices.has(r)) r.error = 'interval without a slice';
        if (!samePoints(allPoints, svc.singlePoints)) r.error = 'inconsistent service single points';
      }
    }
  }
  return rows;
}

function compare({ topology, changes, bufferMin }, result) {
  if (bufferMin !== 0) throw new Error('Oracle expects unbuffered windows');
  const { services, known } = predicates(topology);
  const jobs = changes.map(({ start, end, cis, rolling, bufferMin }) => {
    if (rolling || bufferMin || !(start < end)) throw new Error('Invalid study window');
    for (const ci of cis) if (!known.has(ci)) throw new Error(`Unknown member ${ci}`);
    return { start, end, down: new Set(cis) };
  });
  const times = [...new Set(jobs.flatMap(job => [job.start, job.end]))].sort((a, b) => a - b);
  const rows = observations(result, times);
  const states = { fine: 0, 'outage-joint': 0, 'outage-alone': 0, 'no-redundancy-joint': 0 };
  const stats = { states, covered: 0, mismatches: 0, examples: [] };

  function mismatch(serviceId, start, end, expected, r) {
    stats.mismatches++;
    if (stats.examples.length < 5) {
      const actual = r ? { states: [...r.labels], covered: r.covered, points: [...r.points], error: r.error } : FINE;
      stats.examples.push({ serviceId, start, end, expected, actual });
    }
  }

  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1], end = times[i];
    const active = jobs.filter(job => job.start <= start && start < job.end).map(job => job.down);
    if (!active.length) continue;
    const down = union(active);
    const reports = rows.get(start + '/' + end);
    for (const service of services) {
      const expected = classify(service, active, down);
      states[expected.state]++;
      if (expected.covered) stats.covered++;
      const r = reports?.get(service.id);
      if (r) reports.delete(service.id);
      const agrees = r ? !r.error && r.labels.size === 1 && r.labels.has(expected.state)
        && r.covered === expected.covered && samePoints(r.points, expected.points) : expected === FINE;
      if (!agrees) mismatch(service.id, start, end, expected, r);
    }
  }
  // Leftovers include reports during idle gaps or on nonexistent services.
  for (const reports of rows.values()) for (const r of reports.values()) {
    mismatch(r.serviceId, r.start, r.end, 'no active reference row', r);
  }
  return stats;
}

module.exports = { compare };
