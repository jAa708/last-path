'use strict';

const { changeEnd, combinations, isUp, leafCis, resolveStructure } = require('../../src/engine/index.js');

function indexTopology(topology) {
  const byId = Object.create(null);
  for (const group of topology.groups || []) byId[group.id] = group;
  const groups = new Map();

  function visit(node) {
    if (typeof node === 'string') return;
    if (node.of) {
      // A named group can recur under many services. Index each resolved
      // structure once for pair checks, including repeated inline groups.
      const key = JSON.stringify(node);
      if (groups.has(key)) return;
      groups.set(key, { node, cis: leafCis(node) });
    }
    (node.all || node.of).forEach(visit);
  }

  const services = (topology.services || []).map(({ structure }) => {
    const root = resolveStructure(structure, byId);
    visit(root);
    return leafCis(root);
  });
  return { services, groups: [...groups.values()] };
}

// Project a job onto this group. Taking the maximum feasible number of its
// items is sufficient because taking more items down cannot restore a branch.
function phases(job, cis) {
  const items = [...job.cis].filter((ci) => cis.has(ci));
  if (job.rolling === false) return [items];
  const capacity = Number.isInteger(job.batchSize) && job.batchSize > 0
    ? job.batchSize : job.rolling ? 1 : items.length;
  return capacity >= items.length ? [items] : combinations(items, capacity);
}

function groupFails({ node, cis }, left, right) {
  const leftPhases = phases(left, cis);
  const rightPhases = phases(right, cis);
  return leftPhases.some((a) => rightPhases.some((b) => !isUp(node, new Set([...a, ...b]))));
}

function share(left, right) {
  return [...left].some((entry) => right.has(entry));
}

function pairWarnings({ topology, changes, bufferMin = 30 }) {
  const { services, groups } = indexTopology(topology);
  const list = (changes || [])
    .filter((c) => c && Array.isArray(c.cis) && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .map((c) => {
      const cis = new Set(c.cis);
      return {
        ...c,
        cis,
        release: changeEnd(c, bufferMin),
        services: new Set(services.filter((items) => share(cis, items))),
        groups: new Set(groups.filter((group) => share(cis, group.cis))),
      };
    });
  const warnings = { R0: [], R1: [], R2: [], R3: [], R4: [] };

  for (const [i, left] of list.entries()) {
    for (let j = i + 1; j < list.length; j++) {
      const right = list[j];
      if (left.start >= right.release || right.start >= left.release) continue;
      const pair = [left.key, right.key].sort();
      warnings.R0.push(pair);
      if (share(left.services, right.services)) warnings.R1.push(pair);
      if (share(left.cis, right.cis)) warnings.R2.push(pair);
      const common = [...left.groups].filter((group) => right.groups.has(group));
      if (common.length) warnings.R3.push(pair);
      if (common.some((group) => groupFails(group, left, right))) warnings.R4.push(pair);
    }
  }
  return warnings;
}

module.exports = { pairWarnings };
