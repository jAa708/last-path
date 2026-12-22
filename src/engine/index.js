'use strict';
// Last Path engine. Pure functions with no Forge imports, so it runs in the Forge backend and under `node --test`.
//
// Service structure grammar (a reliability block diagram):
//   'ci:<id>'                          a configuration item (leaf); it is down while a change works on it
//   'grp:<id>'                         a reference to a shared redundancy group in topology.groups
//   { all: [node, ...] }               series: every child must be up
//   { k, of: [node, ...] }             redundancy: at least k of the children must be up (k-of-n)
//
// A rolling span is exact or explicitly marked as conservative. A busy schedule can also have
// a partial list of causes. Participant verdicts then cover possible contributors as well.

const { DEFAULT_BUSINESS_HOURS, validBusinessHours, BusinessClock, costBasis } = require('./rates.js');
const CLOCK = Symbol('business clock');
const BOOKINGS = Symbol('unfixed booking durations');
const CHARGE = Symbol('bounded outage duration');
const PARTIAL = Symbol('booking requirements for an incomplete cause search');
const MAX_ORDER = 3;            // only for the cut-set listing helper (SPOF finder, tests); verdicts do not depend on it
const MAX_COVER = 6;            // largest set of changes searched as a joint cause before reporting the whole set
const MINUTE = 60 * 1000;

function isCi(node) { return typeof node === 'string' && node.startsWith('ci:'); }
function isGrp(node) { return typeof node === 'string' && node.startsWith('grp:'); }

// Replace 'grp:<id>' references with the group definition, guarding against cycles.
function resolveStructure(node, groupsById, seen = new Set(), checkBudget) {
  checkBudget?.();
  if (isCi(node)) return node;
  if (isGrp(node)) {
    const id = node.slice(4);
    const g = groupsById[id];
    if (!g) throw new Error(`Unknown group: ${id}`);
    if (seen.has(id)) throw new Error(`Group cycle at: ${id}`);
    const next = new Set(seen); next.add(id);
    return { id: g.id, name: g.name, k: g.k, of: g.of.map((ch) => resolveStructure(ch, groupsById, next, checkBudget)) };
  }
  if (node && Array.isArray(node.all)) return { all: node.all.map((ch) => resolveStructure(ch, groupsById, seen, checkBudget)) };
  if (node && Array.isArray(node.of)) {
    return { id: node.id, name: node.name, k: node.k, of: node.of.map((ch) => resolveStructure(ch, groupsById, seen, checkBudget)) };
  }
  throw new Error(`Unknown structure node: ${JSON.stringify(node)}`);
}

// Sorted, de-duplicated sets with every superset removed.
function minimizeSets(sets) {
  const uniq = new Map();
  for (const s of sets) {
    const norm = [...new Set(s)].sort();
    const key = norm.join('|');
    if (!uniq.has(key)) uniq.set(key, norm);
  }
  const arr = [...uniq.values()].sort((a, b) => a.length - b.length || a.join('|').localeCompare(b.join('|')));
  const out = [];
  for (const s of arr) {
    if (!out.some((m) => m.every((x) => s.includes(x)))) out.push(s);
  }
  return out;
}

function combinations(items, m) {
  const out = [];
  const pick = (start, acc) => {
    if (acc.length === m) { out.push(acc.slice()); return; }
    for (let i = start; i <= items.length - (m - acc.length); i += 1) { acc.push(items[i]); pick(i + 1, acc); acc.pop(); }
  };
  if (m >= 0 && m <= items.length) pick(0, []);
  return out;
}

// Minimal cut sets of a resolved structure, up to maxOrder CIs each (a listing helper; see MAX_ORDER).
function cutSets(node, maxOrder = MAX_ORDER) {
  if (isCi(node)) return [[node.slice(3)]];
  if (node && Array.isArray(node.all)) return minimizeSets(node.all.flatMap((ch) => cutSets(ch, maxOrder)));
  if (node && Array.isArray(node.of)) {
    const n = node.of.length;
    const k = node.k;
    if (k <= 0) return [];
    if (k > n) return [[]];
    const m = n - k + 1;
    const childCuts = node.of.map((ch) => cutSets(ch, maxOrder));
    const result = [];
    for (const combo of combinations([...Array(n).keys()], m)) {
      let partial = [[]];
      for (const idx of combo) {
        const next = [];
        for (const p of partial) {
          for (const c of childCuts[idx]) {
            const u = [...new Set([...p, ...c])];
            if (u.length <= maxOrder) next.push(u);
          }
        }
        partial = minimizeSets(next);
        if (!partial.length) break;
      }
      result.push(...partial);
    }
    return minimizeSets(result);
  }
  throw new Error(`Unknown structure node: ${JSON.stringify(node)}`);
}

// Direct evaluation: is the service up when the CIs in `down` are out?
function isUp(node, down) {
  if (isCi(node)) return !down.has(node.slice(3));
  if (node && Array.isArray(node.all)) return node.all.every((ch) => isUp(ch, down));
  if (node && Array.isArray(node.of)) return node.of.filter((ch) => isUp(ch, down)).length >= node.k;
  throw new Error(`Unknown structure node: ${JSON.stringify(node)}`);
}

function leafCis(node, acc = new Set()) {
  if (isCi(node)) acc.add(node.slice(3));
  else if (node && Array.isArray(node.all)) node.all.forEach((ch) => leafCis(ch, acc));
  else if (node && Array.isArray(node.of)) node.of.forEach((ch) => leafCis(ch, acc));
  return acc;
}

function groupsIndex(topology) {
  const byId = Object.create(null);
  for (const g of topology.groups || []) byId[g.id] = g;
  return byId;
}

// Propagate one additional fault through the tree in one traversal. An up
// child counts once per fault, even when several leaves in it share the CI.
// A parent with N operating children needs N-k+1 of them to fail together.
// null is already down. An empty array is up with no fatal single fault.
function fatalItems(node, down, checkBudget) {
  checkBudget?.();
  if (isCi(node)) {
    const id = node.slice(3);
    return down.has(id) ? null : [id];
  }
  const children = node.all || node.of;
  const required = node.all ? children.length : node.k;
  const counts = new Map();
  let up = 0;
  for (const child of children) {
    const fatal = fatalItems(child, down, checkBudget);
    if (fatal === null) continue;
    up++;
    for (const id of fatal) counts.set(id, (counts.get(id) || 0) + 1);
  }
  if (up < required) return null;
  const out = [];
  for (const [id, count] of counts) if (up - count < required) out.push(id);
  return out;
}

function singlePoints(structure, cis, down, checkBudget) {
  const fatal = fatalItems(structure, down, checkBudget);
  if (fatal === null) return [...cis].filter((id) => !down.has(id)).sort();
  const wanted = cis instanceof Set ? cis : new Set(cis);
  return fatal.filter((id) => wanted.has(id)).sort();
}

// A minimal set of the down CIs that still takes the service down: the "last path" that is cut.
function minimalCut(structure, downCis, checkBudget) {
  const cut = [...downCis].sort();
  if (isUp(structure, new Set(cut))) return [];
  for (let i = cut.length - 1; i >= 0; i -= 1) {
    checkBudget?.();
    const trial = cut.filter((_, j) => j !== i);
    if (!isUp(structure, new Set(trial))) cut.splice(i, 1);
  }
  return cut;
}

// Resolve every service once: structure, the CIs it depends on and its baseline single points of failure.
function compileServices(topology, checkBudget) {
  const byId = groupsIndex(topology);
  return (topology.services || []).map((s) => {
    const structure = resolveStructure(s.structure, byId, new Set(), checkBudget);
    const cis = leafCis(structure);
    return {
      id: s.id,
      name: s.name,
      users: s.users || 0,
      costPerHour: s.costPerHour || 0,
      ...(s.offHoursCostPerHour != null && { offHoursCostPerHour: s.offHoursCostPerHour }),
      structure,
      cis,
      baselineSpof: new Set(singlePoints(structure, cis, new Set(), checkBudget)),
    };
  });
}

// All minimal subsets of `items` (by key) for which pred(subset) holds, smallest first, up to maxSize.
function minimalSubsets(items, pred, maxSize = MAX_COVER) {
  const sorted = [...items].sort((a, b) => a.key.localeCompare(b.key));
  const found = [];
  for (let size = 1; size <= Math.min(maxSize, sorted.length); size += 1) {
    for (const combo of combinations(sorted, size)) {
      const keys = combo.map((c) => c.key);
      if (found.some((f) => f.every((k) => keys.includes(k)))) continue;
      if (pred(combo)) found.push(keys);
    }
  }
  return found;
}

// A working subtree remains up for every subset of today's failures. Only CIs below an unbroken
// chain of failed nodes can participate in a minimal cause. Keep *all* such branches, even if a
// single one would suffice. Selecting only one cut here would lose alternative causes.
function failedLeaves(structure, down, checkBudget) {
  const leaves = [];
  const failed = (node) => {
    checkBudget?.();
    if (isCi(node)) {
      const id = node.slice(3);
      if (!down.has(id)) return false;
      leaves.push(id);
      return true;
    }
    const offset = leaves.length;
    const children = node.all || node.of;
    let up = 0;
    for (const child of children) if (!failed(child)) up += 1;
    if (up < (node.all ? children.length : node.k)) return true;
    leaves.length = offset;
    return false;
  };
  failed(structure);
  return new Set(leaves);
}

// Generate a few proven minimal causes of a monotone failure by greedy reduction.
function sampleCauses(items, pred) {
  const sorted = [...items].sort((a, b) => a.key.localeCompare(b.key));
  const found = [];
  const orders = [sorted, [...sorted].reverse()];
  for (let r = 1; r < Math.min(sorted.length, 6); r += 1) orders.push([...sorted.slice(r), ...sorted.slice(0, r)]);
  for (const order of orders) {
    let current = [...order];
    for (const c of order) {
      const trial = current.filter((x) => x !== c);
      if (pred(trial)) current = trial;
    }
    const keys = current.map((c) => c.key).sort((a, b) => a.localeCompare(b));
    if (!found.some((f) => f.join(',') === keys.join(','))) found.push(keys);
  }
  return found;
}

// One wall-clock limit per analysis, plus a deterministic work
// limit per span. The outer Forge/plan deadline is separate and must still
// interrupt the entire operation. Only our own sentinels trigger a retry.
const ROLLING_LIMIT = Symbol('rolling combinations exceeded');
const ROLLING_TIMEOUT = Symbol('rolling time limit');
const rollingLimit = (error) => error === ROLLING_LIMIT || error === ROLLING_TIMEOUT;
function rollingBudget(ms = 2000) {
  const until = performance.now() + Math.max(0, ms);
  return { expired: () => performance.now() >= until };
}
function rollingCheck(budget, checkBudget) {
  let steps = 0;
  return () => {
    checkBudget?.();
    if (steps++ >= 250000) throw ROLLING_LIMIT;
    if (steps % 64 === 1 && budget.expired()) throw ROLLING_TIMEOUT;
  };
}

// Jira has already rounded a percentage against the full item list. Never
// recalculate the batch from the smaller set used by one service or branch.
// Pure engine callers may also pass just the resulting item count.
function batchMode(job) {
  if (job.rolling === false || !Number.isInteger(job.batchSize) || job.batchSize < 1) return job;
  const rolling = (job.rolling === true && job.batchSize === 1) || job.batchSize < new Set(job.cis).size;
  return job.rolling === rolling ? job : { ...job, rolling };
}
const capacity = (job) => Number.isInteger(job.batchSize) && job.batchSize > 0 ? job.batchSize : 1;
const choiceOf = (job, ids) => capacity(job) === 1 ? ids[0] : ids;

// Generate only the current subset, so an enormous binomial coefficient
// never becomes an array allocation before the rolling budget can trip.
// Start with the largest possible projection onto this service. For a
// minimal cause some slots may instead be spent on off-service items.
function* batches(ids, count, minimum = count) {
  for (let n = count; n >= minimum; n--) {
    const at = Array.from({ length: n }, (_, i) => i);
    for (;;) {
      yield at.map((index) => ids[index]);
      let i = n - 1;
      while (i >= 0 && at[i] === ids.length - n + i) i--;
      if (i < 0) break;
      at[i]++;
      while (++i < n) at[i] = at[i - 1] + 1;
    }
  }
}

// With disjoint leaves, a branch needs at least this many new distinct
// failures. Shared CIs can take out several branches in one step, so skip
// the bound entirely if we see any repeats.
function minimumFailures(root, down, checkBudget) {
  const seen = new Set();
  let shared = false;
  function need(node) {
    checkBudget?.();
    if (isCi(node)) {
      const id = node.slice(3);
      if (seen.has(id)) shared = true;
      seen.add(id);
      return down.has(id) ? 0 : 1;
    }
    const costs = (node.all || node.of).map(need).sort((a, b) => a - b);
    const count = node.all ? 1 : costs.length - node.k + 1;
    return costs.slice(0, count).reduce((a, b) => a + b, 0);
  }
  const count = need(root);
  return shared ? 0 : count;
}

// Worst case for ONE service, optionally after a specified additional fault.
// Down sets are monotone: choosing an already failed item (or idling) cannot
// reveal a failure missed by choosing a fresh one. Keep the assignment as a
// witness for cuts and diagrams. Never explain a union of incompatible choices.
function findWitness(svc, jobs, checkBudget, probe = null) {
  checkBudget?.();
  if (jobs.some((job) => job.rolling && job[SAFE_PHASE])) return phaseWitness(svc, jobs, probe, checkBudget, false);
  const down = cisOf(jobs.filter((job) => !job.rolling), svc.cis);
  if (probe != null) down.add(probe);
  const selected = new Map();
  const witness = { down, selected };
  if (!isUp(svc.structure, down)) return witness;
  const options = [];
  let slots = 0;
  for (const job of jobs) {
    if (!job.rolling) continue;
    const ids = [...new Set(job.cis.filter((ci) => svc.cis.has(ci) && !down.has(ci)))];
    const count = Math.min(capacity(job), ids.length);
    if (count) options.push({ job, ids, count });
    slots += count;
  }
  if (!options.length) return null;
  options.sort((a, b) => a.ids.length - b.ids.length);

  // A flat pool fails iff a matching assigns enough distinct additional
  // servers to jobs within their capacities. Augmenting paths avoid enumerating permutations
  // on large farms. Use the general search for shared leaves and nested maps.
  const root = svc.structure;
  if (root.of && root.of.every(isCi) && root.of.length === svc.cis.size) {
    const needed = root.of.length - root.k + 1 - down.size;
    if (slots < needed) return null;
    const owner = new Map();
    function claim(option, visited) {
      checkBudget?.();
      visited.add(option);
      for (const id of option.ids) {
        if (visited.has(owner.get(id))) continue;
        if (!owner.has(id) || claim(owner.get(id), visited)) {
          owner.set(id, option);
          return true;
        }
      }
      return false;
    }
    for (const option of options) {
      // Fill a wave's free slots in one pass. Only a blocked slot needs
      // an augmenting path. Re-scanning a large farm once per slot and
      // per additional fault could otherwise exhaust the span budget.
      let filled = 0;
      if (option.count > 1) {
        checkBudget?.();
        for (const id of option.ids) {
          if (owner.has(id)) continue;
          owner.set(id, option);
          if (++filled === option.count || owner.size === needed) break;
        }
      }
      while (owner.size < needed && filled < option.count && claim(option, new Set())) filled++;
      if (owner.size < needed) continue;
      for (const [id, { job }] of owner) {
        if (capacity(job) === 1) selected.set(job, id);
        else {
          if (!selected.has(job)) selected.set(job, []);
          selected.get(job).push(id);
        }
        down.add(id);
      }
      return witness;
    }
    return null;
  }

  // Series branches can fail independently. Only jobs touching the branch
  // matter, even if the same CI occurs elsewhere in the service.
  if (root.all || (root.of && root.k === root.of.length)) {
    for (const structure of root.all || root.of) {
      checkBudget?.();
      const cis = leafCis(structure);
      const match = findWitness({ structure, cis }, jobs, checkBudget, cis.has(probe) ? probe : null);
      if (match) {
        for (const id of match.down) down.add(id);
        return { down, selected: match.selected };
      }
    }
    return null;
  }
  if (slots > 1 && minimumFailures(root, down, checkBudget) > slots) return null;
  const memo = new Set();
  function search(i) {
    checkBudget?.();
    if (!isUp(root, down)) return witness;
    if (i === options.length) return null;
    const key = JSON.stringify([i, [...down].sort()]);
    if (memo.has(key)) return null;
    if (memo.size < 4096) memo.add(key);
    const possible = new Set(down);
    for (let j = i; j < options.length; j++) for (const ci of options[j].ids) possible.add(ci);
    if (isUp(root, possible)) return null;
    const { job, ids, count } = options[i];
    const fresh = ids.filter((id) => !down.has(id));
    if (!fresh.length) return search(i + 1);
    for (const phase of batches(fresh, Math.min(count, fresh.length))) {
      selected.set(job, choiceOf(job, phase));
      for (const id of phase) down.add(id);
      if (search(i + 1)) return witness;
      for (const id of phase) down.delete(id);
      selected.delete(job);
    }
    return null;
  }
  return search(0);
}

function simultaneous(jobs) {
  return jobs.map((c) => c.rolling ? { ...c, rolling: false } : c);
}

// Standalone callers also receive a bounded witness. The analysis itself
// retries the whole span, never just the last probe that exhausted its budget.
function failureWitness(svc, jobs, checkBudget, probe = null, budget = rollingBudget()) {
  jobs = jobs.map((job) => job[SAFE_PHASE] ? job : batchMode(job));
  if (!jobs.some((c) => c.rolling)) return findWitness(svc, jobs, checkBudget, probe);
  try {
    return findWitness(svc, jobs, rollingCheck(budget, checkBudget), probe);
  } catch (error) {
    if (!rollingLimit(error)) throw error;
    const match = findWitness(svc, simultaneous(jobs), checkBudget, probe);
    return match && { ...match, rollingFallback: true, rollingTimedOut: error === ROLLING_TIMEOUT };
  }
}

// A rolling outage on a shared feed does not rule out a joint outage
// in the job's other phases. Remove individually fatal items. A larger
// batch can also fail on its own by combining otherwise harmless items,
// so its remaining phases must still be checked as whole sets.
const SAFE_PHASE = Symbol('require a phase that leaves the service up');
function jointPhases(svc, c) {
  if (!c.rolling) return c;
  const cis = c.cis.filter((ci) => !svc.baselineSpof.has(ci));
  if (capacity(c) === 1) return { ...c, cis };
  const eligible = new Set(cis);
  if (eligible.size < capacity(c)) return { ...c, cis: [] };
  const root = svc.structure;
  if (root.of?.length === svc.cis.size && root.of.every(isCi)) {
    // Even after filling every available slot elsewhere, this batch may
    // exceed the farm's spares. No phase of this job can then be joint.
    const elsewhere = [...eligible].filter((ci) => !svc.cis.has(ci)).length;
    if (capacity(c) - elsewhere > root.of.length - root.k) return { ...c, cis: [] };
  }
  return { ...c, cis, [SAFE_PHASE]: true };
}
function serviceCut(svc, jobs, checkBudget, options = {}) {
  jobs = jobs.map(batchMode);
  if (options.rollingFallback) jobs = simultaneous(jobs);
  else if (options.covered) jobs = jobs.map((c) => jointPhases(svc, c));
  const witness = failureWitness(svc, jobs, checkBudget, null, options.rollingBudget);
  return witness ? minimalCut(svc.structure, witness.down, checkBudget) : [];
}

// If A + B fail in one phase of A, A + B + C may still be minimal in
// another. For a superset, fix the phase of each rolling job and remove
// every job in turn without changing the choices of the remaining jobs.
function phaseWitness(svc, jobs, probe, checkBudget, minimal = true) {
  const fixed = jobs.filter((c) => !c.rolling);
  const down = cisOf(fixed, svc.cis);
  if (probe != null) down.add(probe);
  const selected = new Map();
  const root = svc.structure;
  const flat = root.of?.length === svc.cis.size && root.of.every(isCi);
  const options = jobs.filter((c) => c.rolling).map((job) => {
    const all = new Set(job.cis);
    const ids = [...all].filter((ci) => svc.cis.has(ci) && (capacity(job) > 1 || !down.has(ci)));
    const limit = job[SAFE_PHASE] && flat ? root.of.length - root.k : ids.length;
    const count = Math.min(capacity(job), ids.length, limit);
    // A phase must contribute at least one new failure to be necessary.
    // Unlike the one-at-a-time case the rest can overlap another job.
    const minimum = Math.max(1, capacity(job) - (all.size - ids.length));
    return { job, ids, count, minimum };
  }).sort((a, b) => a.ids.length - b.ids.length);
  if (minimal && flat && !fixed.length) {
    // For an indispensable set of m jobs, each must own a distinct
    // failure that no other job covers. Removing any one restores the
    // pool. Every remaining job must leave room for the m-2 other
    // private failures plus the probe, if any.
    const needed = root.of.length - root.k + 1 - down.size;
    const room = needed - jobs.length + 1;
    if (options.some((o) => o.minimum > room)) return null;
    if (options.reduce((n, o) => n + Math.min(room, o.count), 0) < needed) return null;
    // When several teams patch the same fleet, construct a proof
    // directly. Reserve one private item each, then fill the remaining
    // slots cyclically from the shared pool up to exactly the threshold.
    let common = options[0].ids.filter((ci) => ci !== probe);
    for (const option of options.slice(1)) {
      const available = new Set(option.ids);
      common = common.filter((ci) => available.has(ci));
    }
    if (common.length >= needed) {
      let next = jobs.length;
      for (const [i, option] of options.entries()) {
        const phase = [common[i]];
        while (phase.length < Math.min(room, option.count)) {
          phase.push(common[next++]);
          if (next === needed) next = jobs.length;
        }
        selected.set(option.job, choiceOf(option.job, phase));
        for (const ci of phase) down.add(ci);
      }
      return { down, selected };
    }
  }
  function search(i) {
    checkBudget();
    if (!isUp(svc.structure, down)) {
      if (!minimal) return { down, selected };
      if (i < options.length) return null;
      for (const job of jobs) {
        const minus = cisOf(fixed.filter((c) => c !== job), svc.cis);
        if (probe != null) minus.add(probe);
        for (const [other, phase] of selected) if (other !== job) {
          for (const ci of Array.isArray(phase) ? phase : [phase]) minus.add(ci);
        }
        if (!isUp(svc.structure, minus)) return null;
      }
      return { down, selected };
    }
    if (i === options.length) return null;
    const { job, ids, count, minimum } = options[i];
    let contributed = false;
    for (const phase of batches(ids, count, minimum)) {
      if (capacity(job) > 1) checkBudget();
      const fresh = phase.filter((ci) => !down.has(ci));
      if (!fresh.length || (job[SAFE_PHASE] && !isUp(svc.structure, new Set(phase)))) continue;
      contributed = true;
      selected.set(job, choiceOf(job, phase));
      for (const ci of fresh) down.add(ci);
      const result = search(i + 1);
      if (result) return result;
      for (const ci of fresh) down.delete(ci);
      selected.delete(job);
    }
    // A planned change with no individually safe contribution can be
    // absent from a covered cause. Other members may still form one.
    return !minimal && !contributed ? search(i + 1) : null;
  }
  return search(0);
}

function rollingCauses(svc, jobs, probe, checkBudget) {
  const sorted = [...jobs].sort((a, b) => a.key.localeCompare(b.key));
  const alternatives = [];
  const matches = [];
  const root = svc.structure;
  const flat = root.of && root.of.every(isCi) && root.of.length === svc.cis.size;
  for (let size = 2; size <= sorted.length; size++) {
    for (const subset of combinations(sorted, size)) {
      checkBudget();
      const keys = subset.map((c) => c.key);
      const nested = alternatives.some((alt) => alt.every((key) => keys.includes(key)));
      // On a flat pool with batch size one, each rolling member contributes
      // exactly one distinct item. Adding a job to a sufficient set makes
      // at least one member redundant in every assignment.
      if (nested && flat && !subset.some((job) => job.rolling && capacity(job) > 1)) continue;
      const witness = nested ? phaseWitness(svc, subset, probe, checkBudget)
        : findWitness(svc, subset, checkBudget, probe);
      if (witness) {
        alternatives.push(keys);
        matches.push(witness);
      }
    }
  }
  return { alternatives, matches };
}

// A job belongs to a minimal cause iff some working subset of the
// other jobs fails when this job joins it. Keep their phases fixed.
// A sampled cause already proves this (including every job whose
// removal restores the full service). For the rest, merge equal sets
// of failed leaves and prune any set already down without this job.
// A bounded proof may return unknown, never a speculative negative.
function checkParticipants(svc, buckets, pred, probe, checkBudget) {
  buckets.sort(([a], [b]) => a.key.localeCompare(b.key));
  const jobs = buckets.map(([job]) => job);
  const alternatives = sampleCauses(jobs, pred);
  const sampled = new Set(alternatives.flat());
  const matches = [];
  // Minimize at these exact phases. Re-running the existential test
  // could choose a different phase where this job is redundant.
  function remember(witness) {
    const failures = (chosen) => {
      const down = new Set(chosen.flatMap(([, phase]) => phase));
      if (probe != null) down.add(probe);
      return down;
    };
    let cause = witness;
    for (const item of witness) {
      checkBudget?.();
      const trial = cause.filter((pair) => pair !== item);
      if (!isUp(svc.structure, failures(trial))) cause = trial;
    }
    const keys = cause.map(([c]) => c.key).sort((a, b) => a.localeCompare(b));
    for (const key of keys) sampled.add(key);
    const chosen = cause.filter(([c]) => c.rolling).map(([c, ids]) => [c, ids[0]]);
    matches[alternatives.length] = { down: failures(cause), selected: new Map(chosen) };
    alternatives.push(keys);
  }
  const members = [];
  const possible = [];
  let remaining = 4096;
  // On a flat pool, any group of the same size as the sampled cause
  // is sufficient and minimal for distinct single failures. Cover every
  // representative with a linear number of keys, reusing the last group.
  const flatSingles = svc.structure.of?.length === svc.cis.size && svc.structure.of.every(isCi)
    && jobs.every((c) => !c.rolling && c.cis.length === 1);
  if (flatSingles) {
    const size = alternatives[0].length;
    for (let i = 0; i < jobs.length; i += size) {
      const start = Math.min(i, jobs.length - size);
      const keys = jobs.slice(start, start + size).map((c) => c.key);
      if (keys.some((key) => !sampled.has(key))) alternatives.push(keys);
      for (const key of keys) sampled.add(key);
    }
  }
  function contributes(job) {
    if (sampled.has(job.key)) return true;
    if (remaining <= 0) return null;
    const others = jobs.filter((other) => other !== job);
    if (!pred(others)) return true;
    // A larger batch may need off-service slots or a safe phase of
    // its own. Leave it uncertain unless the witness above settled it.
    if (jobs.some((c) => c.rolling && capacity(c) > 1)) return null;
    const phases = (c) => {
      const ids = [...new Set(c.cis.filter((id) => svc.cis.has(id)))];
      return c.rolling ? ids.map((id) => [id]) : [ids];
    };
    const choices = phases(job);
    const states = [{ down: new Set(probe == null ? [] : [probe]), used: [] }];
    const seen = new Set();
    for (const other of others) {
      const options = phases(other);
      const count = states.length;
      for (let i = 0; i < count; i++) for (const phase of options) {
        checkBudget?.();
        if (--remaining < 0) return null;
        const down = new Set([...states[i].down, ...phase]);
        if (down.size === states[i].down.size) continue;
        const id = JSON.stringify([...down].sort());
        if (seen.has(id)) continue;
        seen.add(id);
        if (!isUp(svc.structure, down)) continue;
        const used = [...states[i].used, [other, phase]];
        for (const added of choices) {
          checkBudget?.();
          if (--remaining < 0) return null;
          if (!isUp(svc.structure, new Set([...down, ...added]))) {
            remember([...used, [job, added]]);
            return true;
          }
        }
        states.push({ down, used });
      }
    }
    return false;
  }
  for (const bucket of buckets) {
    const proved = contributes(bucket[0]);
    if (proved === false) continue;
    const witness = proved && bucket.length > 1 && alternatives.find((keys) => keys.includes(bucket[0].key));
    for (const job of bucket) {
      if (witness && job !== bucket[0]) {
        const keys = witness.map((key) => key === bucket[0].key ? job.key : key);
        alternatives.push(keys.sort((a, b) => a.localeCompare(b)));
      }
      members.push(job.key);
      if (proved == null) possible.push(job.key);
    }
  }
  return { alternatives, matches, members: members.sort(), complete: false, ...(possible.length && { possible }) };
}

// Check planned outages separately, then look for joint causes even if a planned outage
// already covers the same minutes. For amber, probe is the extra CI whose loss would be fatal.
const EXACT_LIMIT = 7;
function causeSets(svc, items, checkBudget, probe = null) {
  const failures = (subset) => {
    const down = cisOf(subset, svc.cis);
    if (probe != null) down.add(probe);
    return down;
  };
  const pred = (subset) => {
    checkBudget?.();
    return !!findWitness(svc, subset, checkBudget, probe);
  };
  const singles = [];
  const joint = [];
  for (const c of items) {
    if (!pred([c])) joint.push(c);
    else {
      singles.push(c);
      if (c.rolling && probe == null) {
        const otherPhases = jointPhases(svc, c);
        if (otherPhases.cis.some((ci) => svc.cis.has(ci))) joint.push(otherPhases);
      }
    }
  }
  // Using up redundancy with one job is ordinary maintenance, not a joint exposure.
  if (joint.length < 2 || (singles.length && (probe != null || !pred(joint)))) return { singles };

  if (items.length <= EXACT_LIMIT) {
    const exact = joint.some((c) => c.rolling) ? rollingCauses(svc, joint, probe, checkBudget)
      : { alternatives: minimalSubsets(joint, pred, joint.length) };
    return { singles, ...exact, members: [...new Set(exact.alternatives.flat())].sort(), complete: true };
  }

  // Identical rolling jobs can choose distinct items. Collapsing them
  // to one representative would lose real causes.
  if (joint.some((c) => c.rolling)) {
    const relevant = failedLeaves(svc.structure, failures(joint), checkBudget);
    const possible = joint.filter((c) => c.cis.some((ci) => relevant.has(ci)));
    return { singles, ...checkParticipants(svc, possible.map((job) => [job]), pred, probe, checkBudget) };
  }

  // Equivalent jobs are interchangeable within this slice. Search one representative per
  // distinct set of failed leaves, and avoid the Cartesian product of duplicate job keys.
  const relevant = failedLeaves(svc.structure, failures(joint), checkBudget);
  const groups = new Map();
  for (const c of joint) {
    checkBudget?.();
    const hit = [...new Set(c.cis.filter((ci) => relevant.has(ci)))].sort();
    if (!hit.length) continue;
    const id = JSON.stringify(hit);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(c);
  }
  // whatIf appends its candidate to the schedule. Choose representatives by key so
  // that this change in input order cannot change which partners the sample proves.
  const buckets = [...groups.values()].map((jobs) => jobs.sort((a, b) => a.key.localeCompare(b.key)));
  const representatives = buckets.map(([first]) => first);
  if (representatives.length > EXACT_LIMIT) {
    return { singles, ...checkParticipants(svc, buckets, pred, probe, checkBudget) };
  }
  const alternatives = minimalSubsets(representatives, pred, representatives.length);
  for (const [first, ...duplicates] of buckets) {
    if (!duplicates.length) continue;
    const witness = alternatives.find((a) => a.includes(first.key));
    if (!witness) continue;
    for (const c of duplicates) {
      const copy = witness.map((k) => k === first.key ? c.key : k);
      alternatives.push(copy.sort((a, b) => a.localeCompare(b)));
    }
  }
  return { singles, alternatives, members: [...new Set(alternatives.flat())].sort(), complete: false };
}

// Kept for callers and tests: minimal subsets of `candidates` whose CIs cover every CI in `target`.
function minimalCovers(target, candidates) {
  const relevant = candidates.filter((c) => c.cis.some((ci) => target.includes(ci)));
  return minimalSubsets(relevant, (combo) => {
    const hit = new Set(combo.flatMap((c) => c.cis));
    return target.every((ci) => hit.has(ci));
  }, target.length);
}

function changeEnd(c, bufferMin = 30) { return c.end + (c.bufferMin ?? bufferMin ?? 0) * MINUTE; }
// An exact-time write shortens the work to this duration. Even if Jira
// retains the label on that row, the interruption is no longer flexible.
const unfixedBooking = (c) => Number.isSafeInteger(c.downtimeMin) &&
  c.downtimeMin > 0 && c.downtimeMin * MINUTE < c.end - c.start;
const cisOf = (combo, svcCis) => new Set(combo.flatMap((c) => c.cis.filter((ci) => svcCis.has(ci))));

// Per-event amounts are useful to explain each cause, but two planned jobs can take the same service down
// at the same time. Charge the union of its actual intervals, rounding only after adding all service costs.
function intervalUnion(intervals) {
  const union = [];
  for (const [start, end] of intervals.slice().sort((a, b) => a[0] - b[0])) {
    if (!(end > start)) continue;
    const last = union.at(-1);
    if (!last || start > last[1]) union.push([start, end]);
    else last[1] = Math.max(last[1], end);
  }
  return union;
}

function outageIntervals(outages, checkBudget) {
  const byService = new Map();
  for (const event of outages) {
    for (const svc of event.services) {
      checkBudget?.();
      if (!byService.has(svc.id)) byService.set(svc.id, { svc, intervals: [] });
      byService.get(svc.id).intervals.push(...svc.intervals);
    }
  }
  for (const row of byService.values()) row.intervals = intervalUnion(row.intervals);
  return byService;
}

const durationMs = (intervals) => intervals.reduce((sum, [start, end]) => sum + (end - start), 0);
// Keep the original flat-rate arithmetic for old maps. A variable-rate
// service retains its clock for clipping and its exact elapsed times
// for cards. Never price the rounded minutes prepared for display.
function splitTime(svc, intervals, checkBudget) {
  const businessMs = intervals.reduce((ms, [a, b]) => ms + svc[CLOCK].elapsed(a, b, checkBudget), 0);
  return { businessMs, offHoursMs: durationMs(intervals) - businessMs };
}

// A sampled witness can omit a wholly fixed alternative. On a limited
// search, first test the fixed work together. Then remove each candidate
// from a witness in turn. If the service stays up even with the other
// jobs fully down, that declaration is necessary in every scenario.
// Otherwise allow the sum of the individual interruption budgets.
function partialBookings(part, jobs, checkBudget) {
  const rows = part.members.map((key) => jobs.get(key));
  const declared = rows.filter(unfixedBooking);
  if (!declared.length) return [[]];
  const { structure, cis } = part.svc;
  const up = (subset) => isUp(structure, cisOf(subset, cis));
  if (!up(rows.filter((c) => !unfixedBooking(c)))) return [[]];
  const candidates = part.alternatives[0] || part.members;
  const required = candidates.filter((key) => {
    checkBudget?.();
    return unfixedBooking(jobs.get(key)) && up(rows.filter((c) => c.key !== key));
  });
  return required.length ? [required] : declared.map((c) => [c.key]);
}

// Any set of bookings intersecting every cause gives an upper bound:
// the service cannot be down longer than their combined interruptions.
// With a small set of alternatives try all such covers, so e.g. two
// providers on each side of a pair cannot be counted as three outages.
function coverBudget(causes, available, upper, checkBudget) {
  if (available.size > EXACT_LIMIT || causes.size < 2) return upper;
  function visit(remaining, used) {
    checkBudget?.();
    if (used >= upper) return;
    if (!remaining.length) { upper = used; return; }
    for (const key of remaining[0]) {
      visit(remaining.filter((keys) => !keys.includes(key)), used + available.get(key));
    }
  }
  visit([...causes.values()].sort((a, b) => a.length - b.length), 0);
  return upper;
}

// A booking tells us when a joint outage is possible, not when to put
// it on the clock. Leave intervals and slices intact for the verdict,
// diagrams and write guards. Only bound the service minutes and bill.
// Work with each cause separately: a fixed, sufficient alternative
// must still count even during another change's unfixed booking.
function bookingCharge(svc, checkBudget) {
  const limits = svc[BOOKINGS];
  const fixed = [];
  const flexible = [];
  const available = new Map();
  const alternatives = new Map();
  const shortest = new Map();
  const shorter = (a, b) => limits.get(a) <= limits.get(b) ? a : b;
  let shared;
  for (const part of svc.slices) {
    checkBudget?.();
    const causes = part.alternatives.length ? part.alternatives : [part.members];
    const bookings = part[PARTIAL] ?? causes.map((cause) => cause.filter((key) => limits.has(key)));
    if (bookings.some((keys) => !keys.length)) {
      delete part.unfixed;
      fixed.push([part.start, part.end]);
      continue;
    }
    part.unfixed = true;
    flexible.push([part.start, part.end]);
    const assigned = new Set();
    for (const keys of bookings) {
      assigned.add(keys.reduce(shorter));
      shared = shared ? shared.filter((k) => keys.includes(k)) : keys;
      if (available.size <= EXACT_LIMIT) alternatives.set(JSON.stringify(keys), keys);
    }
    // A longer job can be the only limiter during one hand-off and
    // overlap a much shorter declaration in the next. Restrict each
    // contribution to the slices where it is the shortest participant.
    for (const key of assigned) {
      const ms = (shortest.get(key) || 0) + (part.end - part.start);
      shortest.set(key, Math.min(ms, limits.get(key)));
    }
    for (const key of new Set(bookings.flat())) {
      const ms = (available.get(key) || 0) + (part.end - part.start);
      available.set(key, Math.min(ms, limits.get(key)));
    }
  }
  if (!flexible.length) return null;
  // A new sweep boundary, a second witness or a clipped fragment does
  // not grant a second interruption. Every cause needs its shortest job.
  // A job common to all alternatives also limits their combined duration.
  const short = [...shortest.values()].reduce((sum, ms) => sum + ms, 0);
  const common = shared.length ? limits.get(shared.reduce(shorter)) : Infinity;
  const limited = coverBudget(alternatives, available, Math.min(durationMs(flexible), short, common), checkBudget);
  const charge = { ms: durationMs(fixed) + limited };
  // A single declaration can constrain multiple cards and services.
  // Only share that budget when every cause actually needs this job.
  if (!fixed.length) charge.required = shared;
  if (svc[CLOCK]) {
    // There is no justified exact start yet. Bound the cost with the
    // more expensive minutes actually available in this view first.
    const { businessMs, offHoursMs } = splitTime(svc, flexible, checkBudget);
    const inside = svc.costPerHour >= svc.offHoursCostPerHour
      ? Math.min(businessMs, limited) : Math.max(0, limited - offHoursMs);
    charge.businessMs = splitTime(svc, fixed, checkBudget).businessMs + inside;
    charge.offHoursMs = charge.ms - charge.businessMs;
  }
  return charge;
}

// A multi-service outage has parallel impacts, not consecutive minutes.
// Expose the largest individual upper bound, without adding them together.
function unfixedSummary(rows) {
  let unfixedMinutes = 0;
  for (const row of rows) if (row.unfixed) unfixedMinutes = Math.max(unfixedMinutes, row.unfixedMinutes ?? row.minutes);
  return unfixedMinutes ? { unfixed: true, unfixedMinutes } : {};
}

function serviceCost(svc, intervals = svc.intervals, checkBudget) {
  if (!svc[CLOCK]) return svc.costPerHour * (svc[CHARGE]?.ms ?? durationMs(intervals)) / (60 * MINUTE);
  const { businessMs, offHoursMs } = intervals === svc.intervals ? svc : splitTime(svc, intervals, checkBudget);
  return (businessMs * svc.costPerHour + offHoursMs * svc.offHoursCostPerHour) / (60 * MINUTE);
}
// Multiplying a decimal hourly rate by elapsed milliseconds can leave an
// exact half dollar a few floating-point steps below the tie. Correct
// only that boundary, never other fractions or legacy flat-rate amounts.
function roundedCost(amount, variable) {
  if (variable) {
    const gap = 0.5 - (amount % 1);
    if (gap > 0 && gap <= Math.min(1e-6, 4 * Number.EPSILON * amount)) return Math.ceil(amount);
  }
  return Math.round(amount);
}
// One decimal for people; a real overlap under six seconds still shows 0.1. Always use
// the original intervals for pricing, including after window clipping.
const displayMinutes = (ms) => {
  const minutes = ms / MINUTE;
  return minutes > 0 && minutes < 0.1 ? 0.1 : Math.round(minutes * 10) / 10;
};

// When one rolling job can affect several services, their individual
// maxima need not be simultaneous. Keep the feasible sets of findings for
// this span, so clipping to a window and pricing the whole board use the
// same assignments. Symbols keep internal data out of JSON responses.
const IMPACT = Symbol('feasible rolling scenarios');
// For single-item waves on disjoint services, a phase allocates each
// wave to exactly one service. Compute its local effects once. Combining
// two outcomes is legal only when they consume disjoint sets of waves.
// Keep row indices (including individual probes) for clipping and rates.
function separateWaves(rows, options, hits, checkBudget) {
  if (options.length > EXACT_LIMIT || options.some((o) => o.count !== 1)) return null;
  // Small products are cheaper to visit directly.
  if (options.reduce((n, o) => n * o.ids.length, 1) < 256) return null;
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.svc)) groups.set(row.svc, []);
    groups.get(row.svc).push(row);
  }
  const owners = new Map();
  for (const { ids } of options) for (const id of ids) {
    if (owners.has(id)) continue;
    for (const svc of groups.keys()) {
      checkBudget();
      if (!svc.cis.has(id)) continue;
      if (owners.has(id)) return null;
      owners.set(id, svc);
    }
  }

  const full = (1 << options.length) - 1;
  function save(map, mask, hit) {
    const key = mask + ':' + hit.join(',');
    if (map.has(key)) return;
    if (map.size >= 4096) throw ROLLING_LIMIT;
    map.set(key, { mask, hit });
  }
  let states = new Map();
  save(states, 0, []);
  for (const [svc, parts] of groups) {
    const local = new Map();
    const phases = options.map((o) => o.ids.filter((id) => owners.get(id) === svc));
    const chosen = new Map();
    function visit(i, mask) {
      checkBudget();
      if (i === options.length) {
        save(local, mask, hits(parts, chosen));
        return;
      }
      visit(i + 1, mask);
      const { key } = options[i];
      for (const ci of phases[i]) {
        chosen.set(key, [ci]);
        visit(i + 1, mask | (1 << i));
      }
      chosen.delete(key);
    }
    visit(0, 0);
    const next = new Map();
    for (const prev of states.values()) for (const row of local.values()) {
      checkBudget();
      if (!(prev.mask & row.mask)) save(next, prev.mask | row.mask, [...prev.hit, ...row.hit]);
    }
    states = next;
  }
  return [...states.values()].filter((s) => s.mask === full && s.hit.length).map((s) => s.hit);
}

function rollingScenarios(parts, active, checkBudget) {
  if (new Set(parts.map((p) => p.svc.id)).size < 2) return;
  const rows = parts.map((part, index) => {
    const jobs = active.filter((c) => part.members.includes(c.key));
    return { ...part, index, down: cisOf(jobs.filter((c) => !c.rolling), part.svc.cis),
      rolling: jobs.filter((c) => c.rolling).map((c) => c.key) };
  });
  const options = [];
  let shared = false;
  for (const job of active) {
    if (!job.rolling) continue;
    const affected = rows.filter((row) => row.rolling.includes(job.key));
    const services = affected.map((row) => row.svc);
    const all = new Set(job.cis);
    const ids = [...all].filter((ci) => services.some((svc) => svc.cis.has(ci)));
    if (!ids.length) continue;
    const count = Math.min(capacity(job), ids.length);
    // A smaller projection can explain a joint cut otherwise masked by
    // the job's own planned outage. For other rows more failures only hurt.
    const minimum = count > 1 && affected.some((row) => row.type === 'covered')
      ? Math.max(1, capacity(job) - (all.size - ids.length)) : count;
    if ((ids.length > count || minimum < count) && new Set(services.map((s) => s.id)).size > 1) shared = true;
    options.push({ key: job.key, ids, count, minimum });
  }
  if (!shared) return;
  function hits(local, chosen) {
    const hit = [];
    for (const row of local) {
      checkBudget();
      const down = new Set(row.down);
      for (const key of row.rolling) {
        const phase = chosen.get(key);
        if (!phase || (row.type === 'covered' && !isUp(row.svc.structure, new Set(phase)))) continue;
        for (const ci of phase) down.add(ci);
      }
      for (const ci of row.singlePoints) down.add(ci);
      if (!isUp(row.svc.structure, down)) hit.push(row.index);
    }
    return hit;
  }
  const separate = separateWaves(rows, options, hits, checkBudget);
  const chosen = new Map();
  const feasible = separate || [];
  const seen = new Set();
  function visit(i) {
    checkBudget();
    if (i < options.length) {
      const { key, ids, count, minimum } = options[i];
      for (const phase of batches(ids, count, minimum)) {
        chosen.set(key, phase);
        if (visit(i + 1)) return true;
      }
      return false;
    }
    const hit = hits(rows, chosen);
    if (hit.length === rows.length) return true;
    const signature = hit.join(',');
    if (hit.length && !seen.has(signature)) {
      if (feasible.length >= 4096) throw ROLLING_LIMIT;
      feasible.push(hit);
      seen.add(signature);
    }
    return false;
  }
  if (separate ? separate.some((hit) => hit.length === rows.length) : visit(0)) return;
  for (const [index, part] of parts.entries()) part[IMPACT] = { index, feasible };
}

// Costs are additive across time, not across mutually exclusive outages.
// For each active span choose the highest achievable rate, then the most
// affected users at that rate. Report users of that same scenario, counting
// each service at most once across the duration of the event.
function rollingImpact(services, checkBudget, budget = null) {
  if (budget == null && (services.length < 2 || !services.some((s) => (s.slices || s[IMPACT])?.some((p) => p[IMPACT])))) return null;
  const spans = new Map();
  const affected = new Map();
  const periods = [];
  let total = 0;
  let alternatives = false;
  for (const s of services) {
    // An incremental planner trial can include other, disconnected events.
    const slices = s.slices || s[IMPACT] || s.intervals.map(([start, end]) => ({ start, end }));
    for (const p of slices) {
      const key = p.start + ':' + p.end;
      if (!spans.has(key)) spans.set(key, { start: p.start, end: p.end, byId: new Map(), rows: new Map() });
      const span = spans.get(key);
      if (s[CLOCK]) span.clock = s[CLOCK];
      span.byId.set(s.id, s);
      if (p[IMPACT]) {
        span.feasible = p[IMPACT].feasible;
        span.rows.set(p[IMPACT].index, s);
      }
    }
  }
  for (const span of spans.values()) {
    // A rolling assignment that maximizes cost at 17:59 need not be
    // the worst at 18:00. Maximize independently for each rate period,
    // keeping the users of the assignment actually chosen in each one.
    const duration = span.end - span.start;
    const inside = span.clock ? span.clock.elapsed(span.start, span.end, checkBudget) : duration;
    const outside = duration - inside;
    let business;
    let offHours;
    let simultaneous = false;
    for (const indices of span.feasible || [null]) {
      const hit = indices ? new Map() : span.byId;
      if (indices) for (const i of indices) {
        const svc = span.rows.get(i);
        if (svc) hit.set(svc.id, svc);
      }
      let rate = 0;
      let offRate = 0;
      let users = 0;
      for (const s of hit.values()) {
        rate += s.costPerHour;
        if (outside) offRate += s.offHoursCostPerHour ?? s.costPerHour;
        users += s.users;
      }
      if (inside && (!business || rate > business.rate || (rate === business.rate && users > business.users))) {
        business = { rate, users, hit };
      }
      if (outside && (!offHours || offRate > offHours.rate || (offRate === offHours.rate && users > offHours.users))) {
        offHours = { rate: offRate, users, hit };
      }
      if (hit.size === span.byId.size) { simultaneous = true; break; }
    }
    if (!simultaneous) alternatives = true;
    for (const [best, ms] of [[business, inside], [offHours, outside]]) {
      if (!ms) continue;
      if (budget != null) {
        periods.push({ ...best, ms });
        continue;
      }
      total += best.rate * ms;
      for (const [id, svc] of best.hit) affected.set(id, svc.users);
    }
  }
  // When an interruption can take place in any of several periods,
  // price its most expensive available minutes, once across all cards.
  periods.sort((a, b) => b.rate - a.rate || b.users - a.users);
  for (const period of periods) {
    if (!budget) break;
    const ms = Math.min(period.ms, budget);
    total += period.rate * ms;
    budget -= ms;
    for (const [id, svc] of period.hit) affected.set(id, svc.users);
  }
  return { cost: total / (60 * MINUTE), users: [...affected.values()].reduce((a, b) => a + b, 0), alternatives };
}

// A rolling batch can involve several services or cards at once. Keep
// both upper bounds: compatible phases across the whole schedule, and
// compatible phases within each shared interruption budget. Independent
// budgets cannot justify a higher charge than the original joint sweep.
function jointImpact(services, checkBudget) {
  const all = rollingImpact(services, checkBudget);
  if (services.length < 2 || !services.some((s) => s.unfixed)) return all;
  const groups = new Map();
  const frequency = new Map();
  // Choose a declaration shared across the service's cards *before*
  // choosing the shortest job on a single card. A 20-minute booking
  // paired with separate 10- and 20-minute jobs still has only 20 min.
  // Other cards on another day must not make that shared job disappear.
  for (const s of services) if (s[CHARGE]?.required?.length) {
    if (!frequency.has(s.id)) frequency.set(s.id, new Map());
    const counts = frequency.get(s.id);
    for (const key of s[CHARGE].required) counts.set(key, (counts.get(key) || 0) + 1);
  }
  let cost = 0;
  for (const s of services) {
    const required = s[CHARGE]?.required;
    const counts = frequency.get(s.id);
    const key = required?.length ? required.reduce((a, b) => {
      if (counts.get(a) !== counts.get(b)) return counts.get(a) > counts.get(b) ? a : b;
      return s[BOOKINGS].get(a) <= s[BOOKINGS].get(b) ? a : b;
    }) : null;
    if (s.unfixed && key == null) {
      // Mixed fixed and flexible causes already have a per-service cap.
      cost += serviceCost(s);
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  for (const [key, group] of groups) {
    const budget = key == null ? null : group[0][BOOKINGS].get(key);
    const impact = group.length > 1 && rollingImpact(group, checkBudget, budget);
    const separate = group.reduce((sum, s) => sum + serviceCost(s), 0);
    cost += impact ? Math.min(impact.cost, separate) : separate;
    if (all && group.length === services.length && impact) return { ...impact, cost };
  }
  return { ...all, cost: Math.min(cost, all?.cost ?? Infinity) };
}

// For a clipped schedule, pass the raw events before decorating their
// display fields. A rolling job can constrain two *different* events too.
function collisionCost(events, checkBudget) {
  const services = events.flatMap((e) => e.coveredByPlanned ? [] : e.services);
  const impact = jointImpact(services, checkBudget);
  const variable = services.some((s) => s[CLOCK]);
  if (impact) return roundedCost(impact.cost, variable);
  // Preserve historical totals on flat-rate maps, including rounding
  // per card. For split rates round once after adding the raw amounts.
  if (variable) {
    const cost = events.reduce((total, e) => e.coveredByPlanned ? total
      : e.services.reduce((sum, s) => sum + serviceCost(s), total), 0);
    return roundedCost(cost, variable);
  }
  return events.reduce((sum, e) => sum + e.costAtRisk, 0);
}

function downtimeCost(outages, checkBudget) {
  const services = outages.flatMap((e) => e.services);
  const impact = rollingImpact(services, checkBudget);
  const variable = services.some((s) => s[CLOCK]);
  const bounded = services.some((s) => s.unfixed);
  if (impact && !bounded) return roundedCost(impact.cost, variable);
  // An uncovered joint outage cannot overlap planned downtime on the
  // same service. Price those cards with their own limits, then add the
  // union of the planned outages (including any covered joint causes).
  let cost = 0;
  let planned = outages;
  if (bounded) {
    const joint = outages.filter((e) => e.type === 'collision' && !e.coveredByPlanned).flatMap((e) => e.services);
    planned = outages.filter((e) => e.type === 'alone');
    cost = jointImpact(joint, checkBudget)?.cost ?? joint.reduce((sum, s) => sum + serviceCost(s), 0);
  }
  const plannedImpact = impact && rollingImpact(planned.flatMap((e) => e.services), checkBudget);
  if (plannedImpact) cost += plannedImpact.cost;
  else for (const { svc, intervals } of outageIntervals(planned, checkBudget).values()) {
    checkBudget?.();
    cost += serviceCost(svc, intervals, checkBudget);
  }
  return roundedCost(Math.min(cost, impact?.cost ?? Infinity), variable);
}

// Keep real causes from individual slices. Re-enumerating the union of members could invent a combination
// of jobs which never ran together. A service can also have different causes from its neighbours in an event.
function addAlternatives(list, alternatives) {
  const seen = new Set(list.map((keys) => keys.join(',')));
  for (const keys of alternatives) {
    const signature = keys.join(',');
    if (!seen.has(signature)) {
      list.push(keys);
      seen.add(signature);
    }
  }
}

function eventCauses(services) {
  const alternatives = [];
  for (const s of services) addAlternatives(alternatives, s.alternatives);
  return { alternatives, alternativesComplete: services.every((s) => s.alternativesComplete) };
}

// singlePoints is the union for a service over time, useful to compare
// coverage. For display, only combine points proved by the same cause and
// the same batch assignment. Rebuild this list whenever
// the window or the selected participant changes.
function exposurePhases(slices) {
  const groups = new Map();
  for (const part of slices) {
    for (const [i, members] of part.alternatives.entries()) {
      const choices = part.witnesses?.[i] || {};
      const signature = JSON.stringify([members, choices]);
      if (!groups.has(signature)) groups.set(signature, { members, choices, singlePoints: new Set() });
      const points = groups.get(signature).singlePoints;
      for (const ci of part.singlePoints) points.add(ci);
    }
  }
  return [...groups.values()].map((row) => ({ ...row, singlePoints: [...row.singlePoints].sort() }));
}

// Recompute the envelope and price from just the services present in this view.
// Preserve the finding id so callers can deduplicate it across maintenance windows.
function eventSummary(ev, services, now, checkBudget, planning = false) {
  const start = Math.min(...services.map((s) => s.intervals[0][0]));
  const end = Math.max(...services.map((s) => s.intervals.at(-1)[1]));
  const variable = services.some((s) => s[CLOCK]);
  for (const s of services) {
    if (s[BOOKINGS]) {
      // clipEvent can remove a booking or leave only a shorter overlap.
      const charge = bookingCharge(s, checkBudget);
      if (charge) {
        s[CHARGE] = charge;
        s.unfixed = true;
      } else {
        delete s[CHARGE];
        delete s.unfixed;
      }
    }
    s.minutes = displayMinutes(s[CHARGE]?.ms ?? durationMs(s.intervals));
    if (s[CLOCK]) {
      const { businessMs, offHoursMs } = s[CHARGE] ?? splitTime(s, s.intervals, checkBudget);
      Object.assign(s, { businessMs, offHoursMs });
    }
  }
  services.sort((a, b) => serviceCost(b) - serviceCost(a));
  const impact = jointImpact(services, checkBudget);
  const costAtRisk = ev.type === 'covered' || ev.coveredByPlanned ? 0
    : impact?.cost ?? services.reduce((acc, s) => acc + serviceCost(s), 0);
  const usersAffected = impact?.users ?? services.reduce((acc, s) => acc + s.users, 0);
  const past = now == null ? !!ev.past : end <= now;
  const result = { ...ev, start, end, services, ...eventCauses(services), costAtRisk: roundedCost(costAtRisk, variable), usersAffected, past };
  if (ev.unfixed) {
    delete result.unfixed;
    delete result.unfixedMinutes;
  }
  Object.assign(result, unfixedSummary(services));
  if (variable && !planning) result.costBasis = costBasis([result]);
  else if (ev.costBasis) delete result.costBasis;
  result.rollingAlternatives = !!impact?.alternatives;
  result.rollingFallback = services.some((s) => s.slices?.some((p) => p.rollingFallback));
  result.rollingTimedOut = services.some((s) => s.slices?.some((p) => p.rollingTimedOut));
  for (const s of services) {
    if (s.singlePoints.length && s.slices?.some((p) => p.witnesses && !p.rollingFallback)) {
      s.phasePoints = exposurePhases(s.slices);
    } else if (s.phasePoints) delete s.phasePoints;
  }
  return result;
}

const participants = (part) => part.possible ? [...part.members, ...part.possible] : part.members;

// Requires analyze({ includeSlices: true }). A hand-off can change the set of jobs,
// the cut and even the affected services inside one otherwise continuous finding.
function clipEvent(ev, intervals, now = null, participantId = null) {
  const windows = intervalUnion(intervals);
  const services = [];
  for (const s of ev.services) {
    if (!s.slices) throw new Error('Clipping a finding requires includeSlices: true.');
    const slices = [];
    for (const [from, to] of windows) {
      for (const part of s.slices) {
        const start = Math.max(from, part.start);
        const end = Math.min(to, part.end);
        if (start >= end) continue;
        if (participantId == null) {
          slices.push({ ...part, start, end });
          continue;
        }
        // The sidebar needs live witnesses for just this participant. On a limited search
        // there may be no proven witness for the selected job. Keep the risk in that case.
        if ((now != null && end <= now) || !participants(part).includes(participantId)) continue;
        const alternatives = part.alternatives.filter((a) => a.includes(participantId));
        const members = alternatives.length ? [...new Set(alternatives.flat())] : part.members;
        const focused = { ...part, start, end, members, alternatives };
        if (alternatives.length) delete focused.possible;
        if (part[PARTIAL] && s[BOOKINGS]?.has(participantId)) {
          // A fixed alternative without this participant is irrelevant
          // to its sidebar, even when the witness search was limited.
          focused[PARTIAL] = part[PARTIAL].map((keys) => [...keys, participantId]);
        }
        if (part.cuts) {
          focused.cuts = part.cuts.filter((_, i) => part.alternatives[i].includes(participantId));
          focused.witnesses = part.witnesses.filter((_, i) => part.alternatives[i].includes(participantId));
          focused.cut = focused.cuts[0] || [];
          focused.choices = focused.witnesses[0] || {};
        }
        slices.push(focused);
      }
    }
    if (!slices.length) continue;
    const spans = intervalUnion(slices.map((part) => [part.start, part.end]));
    const alternatives = [];
    const cutSets = [];
    for (const part of slices) {
      addAlternatives(alternatives, part.alternatives);
      if (part.cut.length) addAlternatives(cutSets, [part.cut]);
    }
    services.push({
      ...s, slices, intervals: spans,
      alternatives, alternativesComplete: slices.every((part) => part.complete), cutSets,
      singlePoints: [...new Set(slices.flatMap((part) => part.singlePoints))],
    });
  }
  if (!services.length) return null;
  const result = eventSummary(ev, services, now);
  result.changes = [...new Set(services.flatMap((s) => s.slices.flatMap(participants)))].sort();
  return result;
}

// An exposure can span a hand-off or several services. Classify each service slice
// by its own participants. The engine keeps one copy of each run-up minute. A
// window needs a separate projection for each outage card that owns those minutes.
function splitExposure(ev, collisions, now, byOwner = false, checkBudget) {
  const owners = new Set();
  const groups = new Map();
  for (const s of ev.services) {
    checkBudget?.();
    const candidates = [];
    for (const c of collisions) {
      const service = c.services.find((cs) => cs.id === s.id);
      if (!service) continue;
      // When the whole schedule is in the future, analyze can omit collision
      // slices. All services in that uncut event have the same participant set.
      const members = (live) => new Set(service.slices
        ? service.slices.filter((p) => !live || p.end > now).flatMap(participants)
        : c.changes);
      const all = members(false);
      candidates.push({ id: c.id, intervals: service.intervals, all, live: now == null || c.start >= now ? all : members(true) });
    }
    for (const part of s.slices) {
      checkBudget?.();
      const matches = candidates.filter((c) => {
        const members = now != null && part.end <= now ? c.all : c.live;
        return participants(part).every((key) => members.has(key));
      });
      for (const c of matches) owners.add(c.id);
      let target = matches.length ? 'runup' : null;
      if (byOwner && matches.length) {
        // The same pair can surround two outages on one service. Display
        // each interval once, with the closest outage (the next one on ties).
        const [start, end] = s.intervals.find(([a, b]) => a <= part.start && part.end <= b);
        let nearest = Infinity;
        for (const c of matches) for (const [a, b] of c.intervals) {
          const gap = a >= end ? a - end : start - b;
          if (gap < nearest || (gap === nearest && a >= end)) {
            target = c.id;
            nearest = gap;
          }
        }
      }
      if (!groups.has(target)) groups.set(target, new Map());
      const services = groups.get(target);
      if (!services.has(s)) services.set(s, { ...s, slices: [] });
      services.get(s).slices.push(part);
    }
  }
  let exposure = null;
  const runUps = [];
  for (const [target, services] of groups) {
    // Rebuild minutes, cuts and witnesses when only some slices belong to this card.
    const piece = groups.size === 1 ? ev
      : clipEvent({ ...ev, services: [...services.values()] }, [[ev.start, ev.end]], now);
    if (target === null) exposure = { ...piece, type: 'exposure', id: ev.id.replace(/^runup:/, 'exposure:') };
    else runUps.push({ ...piece, type: 'runup', id: ev.id.replace(/^exposure:/, 'runup:'),
      of: byOwner ? [target] : [...owners].sort() });
  }
  return { exposure, runUps };
}

// A no-spare note answers a single-change question. It never marks
// participants. Group on the full set before abbreviating either list.
function lastPathsFor(change, services, bufferMin, checkBudget, noSpare) {
  const grouped = new Map();
  const down = new Set(change.cis);
  for (const svc of services) {
    checkBudget?.();
    const touched = [...down].filter((ci) => svc.cis.has(ci));
    if (!touched.length || touched.some((ci) => svc.baselineSpof.has(ci))) continue;
    const newPoints = (failed) => (fatalItems(svc.structure, failed, checkBudget) || [])
      .filter((ci) => !svc.baselineSpof.has(ci)).sort();
    let items = [];
    let whileDown;
    if (change.rolling) {
      // A planned outage takes precedence. Otherwise choose the phase
      // with the most new single points, breaking ties by CI id. On a
      // flat pool this requires exactly as many failures as spares, and
      // every choice exposes the same number of items.
      const root = svc.structure;
      const count = Math.min(capacity(change), touched.length);
      const flat = root.of?.length === svc.cis.size && root.of.every(isCi);
      if (flat ? root.k !== root.of.length - count : count > 1 && findWitness(svc, [change], checkBudget)) continue;
      for (const phase of batches(touched.sort(), count)) {
        const points = newPoints(new Set(phase));
        if (points.length > items.length) {
          items = points;
          whileDown = choiceOf(change, phase);
        }
        if (flat || items.length === svc.cis.size - svc.baselineSpof.size - count) break;
      }
    } else items = newPoints(down);
    if (!items.length) continue;
    // Count distinct services before names are shortened for display.
    // Several jobs can use the same spare, and service names can repeat.
    noSpare.add(svc.id);
    const signature = JSON.stringify([whileDown, items]);
    if (!grouped.has(signature)) {
      grouped.set(signature, { items: items.slice(0, 5), moreItems: Math.max(0, items.length - 5),
        services: [], moreServices: 0, from: change.start, to: changeEnd(change, bufferMin),
        ...(whileDown ? { whileDown } : {}) });
    }
    const note = grouped.get(signature);
    if (note.services.length < 5) note.services.push(svc.name || svc.id);
    else note.moreServices++;
  }
  return [...grouped.values()];
}

// Save a matching assignment for each rolling alternative while still
// inside the bounded span. Both a service diagram and the selected
// participant's sidebar can then reuse the exact cut that was proved.
function explainSlice(svc, jobs, part, checkBudget, rolling, proved) {
  const probe = part.singlePoints[0];
  function explain(keys, index) {
    const selected = jobs.filter((job) => keys.includes(job.key));
    const phases = part.type === 'covered' ? selected.map((c) => jointPhases(svc, c)) : selected;
    const witness = proved?.[index] || findWitness(svc, phases, checkBudget, probe);
    return {
      cut: probe == null ? minimalCut(svc.structure, witness.down, checkBudget) : [],
      choices: Object.fromEntries([...witness.selected].map(([c, ci]) => [c.key, ci])),
    };
  }
  if (!rolling) return { cut: probe == null ? explain(part.members).cut : [] };
  const matches = part.alternatives.map(explain);
  return { cut: matches[0].cut, choices: matches[0].choices,
    cuts: matches.map((m) => m.cut), witnesses: matches.map((m) => m.choices) };
}

function classifySpan(services, active, t0, t1, checkBudget, fallback, markLimited) {
  const parts = [];
  for (const svc of services) {
    checkBudget?.();
    const relevant = active.filter((c) => c.cis.some((ci) => svc.cis.has(ci)));
    if (!relevant.length) continue;
    const rolling = relevant.some((c) => c.rolling);
    const touching = fallback && rolling ? simultaneous(relevant) : relevant;
    if (fallback && rolling) markLimited(relevant);
    const push = (type, cause, singlePoints = []) => {
      const { members, alternatives, complete } = cause;
      const part = { type, svc, t0, t1, members, alternatives, complete, singlePoints };
      if (cause.possible) part.possible = cause.possible;
      if (rolling && fallback) {
        part.rollingFallback = true;
        part.rollingTimedOut = fallback === ROLLING_TIMEOUT;
      }
      Object.assign(part, explainSlice(svc, touching, part, checkBudget, rolling, cause.matches));
      parts.push(part);
    };
    const downAll = cisOf(touching, svc.cis);
    if (rolling && !fallback ? findWitness(svc, touching, checkBudget) : !isUp(svc.structure, downAll)) {
      const causes = causeSets(svc, touching, checkBudget);
      for (const ch of causes.singles) {
        push('alone', { members: [ch.key], alternatives: [[ch.key]], complete: true });
      }
      // Keep the joint witness even when a different phase of a rolling
      // job covers this service-minute as a planned outage.
      if (causes.members) push(causes.singles.length ? 'covered' : 'collision', causes);
    } else if (touching.length >= 2) {
      const nowSpof = rolling && !fallback
        ? [...svc.cis].filter((c) => !svc.baselineSpof.has(c) && findWitness(svc, touching, checkBudget, c))
        : singlePoints(svc.structure, svc.cis, downAll, checkBudget).filter((c) => !svc.baselineSpof.has(c));
      for (const spof of nowSpof) {
        const causes = causeSets(svc, touching, checkBudget, spof);
        if (causes.members) push('exposure', causes, [spof]);
      }
    }
  }
  if (!fallback && active.some((c) => c.rolling)) rollingScenarios(parts, active, checkBudget);
  return parts;
}

// Main analysis. changes: [{ key, summary, start, end, cis: [ciId] }] with epoch-ms times.
// Per service and time slice (changes plus rollback time):
//   - service down and some single change causes it      -> 'alone'     (a planned outage)
//   - service down and only a combination of changes does -> 'collision' (red: the case Last Path exists for)
//   - service up but a combination of changes leaves a new single point of failure -> 'exposure' (amber)
// Callers running many analyses may supply a budget check that throws to abandon an unfinished result.
// The board and whatIf request the original slices for clipping. Other callers
// receive only the merged events and per-change verdicts.
function analyze({ topology, changes, windows = [], bufferMin = 30, services: compiled, now = null, checkBudget, includeSlices = false,
  businessHours, timeZone,
  planning = false, rollingBudgetMs, rollingBudget: budget = rollingBudget(rollingBudgetMs) }) {
  const services = compiled || compileServices(topology, checkBudget);
  let clock;
  const list = (changes || []).filter((c) => c && Array.isArray(c.cis) && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .map(batchMode);
  const points = [...new Set(list.flatMap((c) => [c.start, changeEnd(c, bufferMin)]))].sort((a, b) => a - b);
  const events = new Map();
  const bookings = new Map(list.filter(unfixedBooking).map((c) =>
    [c.key, c.downtimeMin * MINUTE + changeEnd(c, bufferMin) - c.end]));
  const jobs = bookings.size ? new Map(list.map((c) => [c.key, c])) : null;
  const keepSlices = includeSlices || bookings.size > 0 || (now != null && points[0] < now) || list.some((c) => c.rolling);
  let rollingFallback = false;
  let rollingTimedOut = false;
  const limited = new Map();

  const record = ({ type, svc, members, t0, t1, alternatives, complete, cuts, singlePoints, slices }) => {
    const key = `${type}|${members.join(',')}`;
    let ev = events.get(key);
    if (!ev) {
      ev = { type, changes: members, start: t0, end: t1, services: Object.create(null) };
      events.set(key, ev);
    }
    ev.start = Math.min(ev.start, t0);
    ev.end = Math.max(ev.end, t1);
    let s = ev.services[svc.id];
    if (!s) {
      s = {
        id: svc.id, name: svc.name, users: svc.users, costPerHour: svc.costPerHour,
        cutSets: [], singlePoints: [], intervals: [], alternatives: [], alternativesComplete: true,
      };
      if (svc.offHoursCostPerHour != null && svc.offHoursCostPerHour !== svc.costPerHour) {
        s.offHoursCostPerHour = svc.offHoursCostPerHour;
        clock ||= new BusinessClock(businessHours, timeZone);
        s[CLOCK] = clock;
      }
      if ((type === 'collision' || type === 'covered') && members.some((key) => bookings.has(key))) s[BOOKINGS] = bookings;
      ev.services[svc.id] = s;
    }
    addAlternatives(s.alternatives, alternatives);
    if (!complete) s.alternativesComplete = false;
    if (slices) {
      if (!s.slices) s.slices = [];
      for (const part of slices) {
        const { svc, type, t0, t1, ...detail } = part;
        if (s[BOOKINGS] && !part.complete) detail[PARTIAL] = partialBookings(part, jobs, checkBudget);
        // Keep possible participants on the event and in focused warnings,
        // but never as confirmed members of a slice (including Jira history).
        if (detail.possible) detail.members = detail.members.filter((key) => !detail.possible.includes(key));
        s.slices.push({ start: t0, end: t1, ...detail });
      }
    }
    const last = s.intervals[s.intervals.length - 1];
    if (!last || last[1] < t0) {
      s.intervals.push([t0, t1]);
    } else if (last[1] < t1) {
      last[1] = t1;
    }
    for (const c of cuts) if (!s.cutSets.some((x) => x.join('|') === c.join('|'))) s.cutSets.push(c);
    for (const p of singlePoints) if (!s.singlePoints.includes(p)) s.singlePoints.push(p);
  };

  // 1. Classify every (service, time slice).
  const slices = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    checkBudget?.();
    const t0 = points[i];
    const t1 = points[i + 1];
    const active = list.filter((c) => c.start <= t0 && changeEnd(c, bufferMin) >= t1);
    if (!active.length) continue;
    const rolling = active.some((c) => c.rolling);
    try {
      const check = rolling ? rollingCheck(budget, checkBudget) : checkBudget;
      if (rolling) check();
      for (const part of classifySpan(services, active, t0, t1, check)) slices.push(part);
    } catch (error) {
      if (!rollingLimit(error)) throw error;
      rollingFallback = true;
      rollingTimedOut ||= error === ROLLING_TIMEOUT;
      // All items down is an upper bound on service failure, but can make
      // a rolling job look sufficient by itself and hide a real partner.
      // Keep the uncertainty for every participant on this service only.
      // A completed span matters for publication, not the live badge.
      const markLimited = (jobs) => {
        const history = now != null && t1 <= now;
        for (const job of jobs) {
          if (!limited.has(job.key)) limited.set(job.key, {});
          const flags = limited.get(job.key);
          flags[history ? 'rollingHistoryFallback' : 'rollingFallback'] = true;
          if (error === ROLLING_TIMEOUT) flags[history ? 'rollingHistoryTimedOut' : 'rollingTimedOut'] = true;
          // A long job can also appear in a fully evaluated window.
          // Merge adjacent spans and repeated visits from other services.
          if (!history) {
            const spans = flags.rollingIntervals ||= [];
            const start = Math.max(t0, now ?? t0);
            if (!spans.length || spans.at(-1)[1] < start) spans.push([start, t1]);
            else spans.at(-1)[1] = t1;
          }
        }
      };
      // No speculative verdicts or partial diagrams escape the attempt.
      for (const part of classifySpan(services, active, t0, t1, checkBudget, error, markLimited)) slices.push(part);
    }
  }

  // 2. Merge contiguous slices of the same service into one segment: an outage that starts with two changes and
  //    continues when a third joins is one outage, not two. Members become the union.
  const keyOf = (s) => `${s.type}|${s.svc.id}`;
  slices.sort((a, b) => {
    checkBudget?.();
    return keyOf(a).localeCompare(keyOf(b)) || a.t0 - b.t0;
  });
  const segments = [];
  const needMembers = keepSlices || slices.some((part) => part.possible);
  for (const s of slices) {
    checkBudget?.();
    const prev = segments[segments.length - 1];
    const sameStream = prev && keyOf(prev) === keyOf(s) && prev.t1 >= s.t0;
    const related = prev && (s.type === 'collision' || s.type === 'covered' || s.members.some((m) => prev.members.includes(m)));
    if (sameStream && related && (s.type !== 'alone' || prev.members[0] === s.members[0])) {
      prev.t1 = Math.max(prev.t1, s.t1);
      prev.members = [...new Set([...prev.members, ...s.members])].sort();
      addAlternatives(prev.alternatives, s.alternatives);
      if (!s.complete) prev.complete = false;
      if (prev.slices) prev.slices.push(s);
      if (s.cut.length && !prev.cuts.some((x) => x.join('|') === s.cut.join('|'))) prev.cuts.push(s.cut);
      for (const p of s.singlePoints) if (!prev.singlePoints.includes(p)) prev.singlePoints.push(p);
    } else {
      const segment = { ...s, members: [...s.members], alternatives: [...s.alternatives], cuts: s.cut.length ? [s.cut] : [], singlePoints: [...s.singlePoints] };
      if (needMembers || s.type === 'exposure') segment.slices = [s];
      segments.push(segment);
    }
  }

  // 3. Group segments into events (same type and same set of changes), each service priced on its own minutes.
  for (const seg of segments) {
    checkBudget?.();
    record(seg);
  }

  const finish = (ev) => {
    const services = Object.values(ev.services);
    return { ...eventSummary(ev, services, now, checkBudget, planning), id: `${ev.type}:${ev.changes.join('+')}` };
  };
  const all = [...events.values()].map(finish);
  const collisions = all.filter((e) => e.type === 'collision').sort((a, b) => b.costAtRisk - a.costAtRisk);
  // Keep coincident causes out of service-minute counts, pricing and the re-slot objective.
  const coveredCollisions = all.filter((e) => e.type === 'covered').map((e) => ({ ...e, type: 'collision', coveredByPlanned: true }));
  const alone = all.filter((e) => e.type === 'alone').sort((a, b) => b.costAtRisk - a.costAtRisk);
  // An exposure whose changes all belong to a collision on the same service is the run-up (or the tail) of that
  // outage: the same changes, minutes before or after it. Those minutes are kept, exactly, in `runUps` (each one
  // names the collisions it belongs to), so a screen can show them inside the outage card instead of as a second
  // warning. Moving one change of the collision turns a run-up back into an ordinary exposure.
  const runUps = [];
  const exposures = [];
  for (const e of all.filter((x) => x.type === 'exposure')) {
    const parts = splitExposure(e, collisions, now, false, checkBudget);
    if (parts.exposure) exposures.push(parts.exposure);
    runUps.push(...parts.runUps);
  }
  exposures.sort((a, b) => b.usersAffected - a.usersAffected);

  // Trials use the exact risks but never display overlap pairs, individual
  // verdicts or a downtime bill. Avoid building those large, unused views.
  if (planning) return { collisions, coveredCollisions, alone, exposures, runUps, rollingFallback, rollingTimedOut };

  // Overlap checks compare planned times only, for changes sharing a service.
  const svcOf = new Map(list.map((c) => [c.key, services.filter((s) => c.cis.some((ci) => s.cis.has(ci))).map((s) => s.id)]));
  const naive = [];
  for (let a = 0; a < list.length; a += 1) {
    checkBudget?.();
    for (let b = a + 1; b < list.length; b += 1) {
      const x = list[a];
      const y = list[b];
      if (x.start < y.end && y.start < x.end) {
        const shared = svcOf.get(x.key).filter((s) => svcOf.get(y.key).includes(s));
        if (shared.length) naive.push({ changes: [x.key, y.key].sort(), services: shared,
          start: Math.max(x.start, y.start), end: Math.min(x.end, y.end) });
      }
    }
  }

  // A collision that exists only during rollback is missed by overlap checks.
  const naiveKeys = new Set(naive.map((n) => n.changes.join('|')));
  const calendarSees = (ev) => ev.changes.some((a, i) => ev.changes.slice(i + 1).some((b) => naiveKeys.has([a, b].sort().join('|'))));
  for (const ev of [...collisions, ...coveredCollisions, ...exposures]) ev.calendarFlags = calendarSees(ev);

  const perChange = {};
  const freezes = windows.filter((w) => w.type === 'freeze');
  const noSpare = new Set();
  const linked = new Set(services.flatMap((s) => [...s.cis]));
  // Small programmatic callers may omit the CI catalogue and declare CIs directly in the structure.
  const known = topology?.cis ? new Set(topology.cis.map((ci) => ci.id)) : linked;
  for (const c of list) {
    const unknownCis = c.cis.filter((ci) => !known.has(ci));
    const unlinkedCis = c.cis.filter((ci) => known.has(ci) && !linked.has(ci));
    const entry = { key: c.key, status: 'green', collisions: [], alone: [], exposures: [], partners: [], lastPaths: [],
      ...limited.get(c.key) };
    const end = changeEnd(c, bufferMin);
    // Jira can receive the first historical verdict after a booking ends.
    const freeze = freezes.find((w) => overlaps(c.start, end, w.start, w.end));
    if (freeze) Object.assign(entry, { status: 'freeze', freeze });
    if (now == null || end > now) {
      try {
        entry.lastPaths = lastPathsFor(c, services, bufferMin, c.rolling ? rollingCheck(budget, checkBudget) : checkBudget, noSpare);
      } catch (error) {
        if (!rollingLimit(error)) throw error;
        // These notes are informational. If only this last step runs out
        // of time, the previously proved participant verdict still holds.
        rollingFallback = true;
        rollingTimedOut ||= error === ROLLING_TIMEOUT;
        entry.lastPaths = lastPathsFor({ ...c, rolling: false }, services, bufferMin, checkBudget, noSpare)
          .map((p) => ({ ...p, rollingFallback: true, rollingTimedOut: error === ROLLING_TIMEOUT }));
      }
    }
    if (unknownCis.length) entry.unknownCis = unknownCis;
    if (unlinkedCis.length) entry.unlinkedCis = unlinkedCis;
    if (entry.rollingFallback || unknownCis.length || unlinkedCis.length) entry.status = 'unchecked';
    perChange[c.key] = entry;
  }
  const rank = { green: 0, freeze: 0, unchecked: 0, amber: 1, planned: 2, red: 3 };
  const mark = (arr, field, status) => {
    for (const ev of arr) {
      checkBudget?.();
      if (ev.past) continue;
      // Mark every live participant, including those missed by a bounded cause search.
      // Only name partners that co-occur in a proven, still-live cause.
      let members = ev.changes;
      let active = ev.alternatives;
      if ((now != null && ev.start < now) || (!ev.alternativesComplete && needMembers)) {
        members = new Set();
        active = [];
        for (const s of ev.services) for (const part of s.slices) {
          if (now != null && part.end <= now) continue;
          for (const k of part.members) members.add(k);
          for (const k of part.possible || []) {
            const pc = perChange[k];
            pc.mayContribute = true;
            if (!pc[field].includes(ev.id)) pc[field].push(ev.id);
            if (pc.status === 'green') pc.status = 'unchecked';
          }
          addAlternatives(active, part.alternatives);
        }
      }
      for (const k of members) {
        const pc = perChange[k];
        if (!pc[field].includes(ev.id)) pc[field].push(ev.id);
        if (rank[status] > rank[pc.status]) pc.status = status;
      }
      for (const cause of active) {
        for (const k of cause) {
          const pc = perChange[k];
          for (const o of cause) if (o !== k && !pc.partners.includes(o)) pc.partners.push(o);
        }
      }
    }
  };
  mark(exposures, 'exposures', 'amber');
  mark(alone, 'alone', 'planned');
  mark(collisions, 'collisions', 'red');
  mark(coveredCollisions, 'collisions', 'red');
  const liveCollisions = collisions.filter((e) => !e.past);
  const liveAlone = alone.filter((e) => !e.past);
  const costAtRisk = collisionCost(liveCollisions, checkBudget);
  const basis = costBasis(liveCollisions);
  const cost = downtimeCost([...liveCollisions, ...liveAlone, ...coveredCollisions.filter((e) => !e.past)], checkBudget);
  if (!includeSlices) {
    for (const ev of [...collisions, ...coveredCollisions, ...alone, ...exposures, ...runUps]) {
      for (const s of ev.services) {
        // The planner combines unchanged and newly evaluated components.
        // Keep only the time and scenario index needed to re-price them.
        if (s.unfixed || s.slices?.some((p) => p[IMPACT])) {
          s[IMPACT] = s.slices.map((p) => ({ start: p.start, end: p.end, [IMPACT]: p[IMPACT] }));
        }
        delete s.slices;
      }
    }
  }

  return {
    collisions, coveredCollisions, alone, exposures, runUps, naive, naiveCount: naive.length, perChange, rollingFallback, rollingTimedOut,
    noSpareServices: rollingFallback ? null : noSpare.size,
    totals: {
      collisions: liveCollisions.length,
      exposures: exposures.filter((e) => !e.past).length,
      alone: liveAlone.length,
      costAtRisk, downtimeCost: cost,
      ...unfixedSummary(liveCollisions),
      ...(basis && { costBasis: basis }),
    },
  };
}

function overlaps(a0, a1, b0, b1) { return a0 < b1 && b0 < a1; }

// Separate teams can interfere during their booking or rollback even when
// their rolling phases would leave every service up.
function* sameItemBookings(candidate, changes, bufferMin, checkBudget) {
  const items = new Set(candidate.cis);
  const end = changeEnd(candidate, bufferMin);
  const own = candidate.id ?? candidate.key;
  for (const row of changes) {
    checkBudget?.();
    if ((row.id ?? row.key) === own || !overlaps(candidate.start, end, row.start, changeEnd(row, bufferMin))) continue;
    const shared = row.cis.filter((ci) => items.has(ci));
    if (shared.length) yield { row, shared };
  }
}

// Slot metadata only. Use the closest rollback on a directly shared
// service. The caller supplies its visibility projection and time format.
function startContext(work, changes, services, bufferMin, keyFor = (key) => key, stamp = (ms) => ms) {
  const touched = services.filter((s) => work.cis.some((id) => s.cis.has(id)));
  let previous;
  let end = work.start - 30 * MINUTE;
  for (const other of changes) {
    if (other.key === work.key) continue;
    const until = changeEnd(other, bufferMin);
    if (until <= end || until > work.start) continue;
    if (!touched.some((s) => other.cis.some((id) => s.cis.has(id)))) continue;
    previous = other;
    end = until;
  }
  if (!previous) return {};
  const key = keyFor(previous.key);
  return { startsAsEnds: { ...(key && { key }), endsAt: stamp(end) } };
}

// A constant event id does not imply the same service or even the same time.
// A proposed move may shorten or remove downtime, never introduce it elsewhere.
function addsDowntime(before, after, checkBudget) {
  for (const event of after) {
    for (const svc of event.services) {
      checkBudget?.();
      const covered = before.get(svc.id)?.intervals || [];
      if (svc.intervals.some(([start, end]) => !covered.some(([a, b]) => a <= start && end <= b))) return true;
    }
  }
  return false;
}

// Re-use the planner's service-by-service test after a Jira refusal.
// A better total alone can hide new minutes of downtime on another service.
function safeTransition(before, after) {
  // An upper bound is useful to warn readers, but cannot prove the safety
  // of a write. A conservative baseline might conceal real new downtime.
  if (before.rollingFallback || after.rollingFallback) return false;
  const live = (r) => r.collisions.filter((e) => !e.past);
  return !addsDowntime(outageIntervals(live(before)), live(after)) &&
    !addsDowntime(outageIntervals(before.alone), after.alone);
}

function stillAffected(target, remaining) {
  return target.services.some((s) => remaining.some((e) => e.services.some((after) => {
    if (s.id !== after.id) return false;
    if (s.intervals.some(([a, b]) => after.intervals.some(([c, d]) => overlaps(a, b, c, d)))) return true;
    // The same sufficient set can simply move to another hour. A limited search may
    // omit that set from its sample, so also check membership for incomplete results.
    if (!s.alternativesComplete || !after.alternativesComplete) {
      if (target.changes.every((k) => e.changes.includes(k))) return true;
    }
    const causes = new Set(after.alternatives.map((keys) => JSON.stringify(keys)));
    return s.alternatives.some((keys) => causes.has(JSON.stringify(keys)));
  })));
}

// Look for a complete one- or two-move solution first. If none fits the
// short search budget, the greedy fallback tries single moves and pairs
// of exact times. Every move must fit maintenance, avoid freezes and add
// no downtime for any service. Work that has started or is within the
// lead time stays put. Skip a collision if no move improves it and keep
// looking for improvements elsewhere.
function proposeReslot({ topology, changes, windows, bufferMin = 30, now = 0, slotMin = 30, maxMoves = 12, leadMin = 30,
  businessHours, timeZone, preferExact = true,
  maxTrials, budgetMs = 15000, displayKey = (key) => key, visibleKey = displayKey, rollingBudgetMs }) {
  const deadline = Date.now() + budgetMs;
  const monotonicDeadline = performance.now() + budgetMs;
  const timeout = Symbol('re-slot deadline');
  const fallback = Symbol('end short-plan search');
  // A trial can itself be expensive. Interrupt it inside analyze, not just
  // between candidates. Keep the outer deadline for the entire search.
  let reserve = 0;
  const checkBudget = () => {
    const left = Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
    if (left <= 0) throw timeout;
    if (left <= reserve) throw fallback;
  };
  // Read the clock in batches in the hot analysis loops, including compilation and the initial schedule.
  // Only complete analyses can become the baseline or a proposed move.
  let ticks = 0;
  const checkAnalysis = () => { if (++ticks % 128 === 0) checkBudget(); };
  const slot = slotMin * MINUTE;
  if (!(slot > 0)) throw new RangeError('slotMin must be positive');
  const earliest = now + leadMin * MINUTE;
  // Retained history has no possible overlap with any destination. Keep
  // work still inside rollback even if the implementation has finished.
  const recent = leadMin >= 30 ? [] : changes.filter((c) => {
    const end = changeEnd(c, bufferMin);
    return end <= now && end > earliest - 30 * MINUTE;
  });
  changes = changes.filter((c) => changeEnd(c, bufferMin) > now);
  const original = new Map(changes.map((c) => [c.key, c]));
  let working = changes;
  let services;
  let before;
  let current;
  let steps = [];
  let pendingMove;
  let outageBackup;
  const broadWaves = changes.some((c) => batchMode(c).rolling && c.cis.length >= 8);
  let rollingFallback = false;
  let rollingTimedOut = false;
  const exhausted = new Set();
  const limited = new Set();
  let searchLimited = false;
  let truncated = false;
  const maint = [];
  const freezes = [];
  const live = (res) => res.collisions.filter((c) => !c.past);
  const liveExposures = (res) => res.exposures.filter((e) => !e.past);
  const score = ({ totals }) => [totals.collisions, totals.costAtRisk, totals.exposures];
  const better = (a, b) => { for (let i = 0; i < a.length; i += 1) { if (a[i] !== b[i]) return a[i] < b[i]; } return false; };
  const evaluate = (jobs, planning = false) => {
    // Each call gets the same rolling budget and step cap. checkAnalysis
    // still observes the single plan deadline, including inside a trial.
    const result = analyze({ topology, changes: jobs, bufferMin, services, now, businessHours, timeZone,
      checkBudget: checkAnalysis, rollingBudgetMs, planning });
    if (result.rollingFallback) {
      rollingFallback = true;
      rollingTimedOut ||= result.rollingTimedOut;
      if (before) throw timeout;
    }
    return result;
  };
  const amber = (r) => [...liveExposures(r), ...r.runUps.filter((e) => !e.past)];
  // A minute already down is not a newly endangered minute if the
  // service comes back up with no spare during a partial apply.
  const exposureBaseline = (r, check) => outageIntervals([...amber(r), ...live(r), ...r.alone], check);
  const addsExposure = (a, b) => addsDowntime(exposureBaseline(a, checkAnalysis), amber(b), checkAnalysis);

  // A positive gap in the buffered schedule separates independent sets of
  // findings. No change, merged event, or exposure owner can span it. Keep
  // touching intervals together (handoffs), and include every component
  // reached by either end of the move, even when a move bridges a gap.
  function components() {
    const out = [];
    for (const job of [...working].sort((a, b) => a.start - b.start)) {
      checkAnalysis();
      const end = changeEnd(job, bufferMin);
      if (!out.length || out.at(-1).end < job.start) out.push({ start: job.start, end, keys: [] });
      const group = out.at(-1);
      group.end = Math.max(group.end, end);
      group.keys.push(job.key);
    }
    return out;
  }
  function trialResult(cand, groups) {
    const moved = { ...working.find((c) => c.key === cand.key), start: cand.t, end: cand.t + cand.dur };
    const end = changeEnd(moved, bufferMin);
    const keys = new Set();
    for (const group of groups) {
      checkAnalysis();
      if (group.keys.includes(cand.key) || (group.start <= end && group.end >= moved.start)) {
        for (const key of group.keys) keys.add(key);
      }
    }
    const jobs = working.filter((c) => keys.has(c.key)).map((c) => c.key === cand.key ? moved : c);
    const result = evaluate(jobs, true);
    for (const kind of ['collisions', 'alone', 'exposures', 'coveredCollisions', 'runUps']) {
      for (const e of current[kind]) if (!keys.has(e.changes[0])) result[kind].push(e);
    }
    return scored(result);
  }

  function scored(result) {
    const outages = live(result);
    result.totals = { collisions: outages.length, costAtRisk: collisionCost(outages, checkAnalysis),
      exposures: liveExposures(result).length };
    return result;
  }

  // This preference is site-wide. Both searches keep the other kind of
  // move available if the preferred one cannot clear the risk safely.
  const flexible = new Set(changes.filter(unfixedBooking).map((c) => c.key));

  // Exact times need not line up with the ordinary relocation grid. Try
  // the edges of each gap: a 20-minute reboot can fit between 02:07 and
  // 02:27 even if neither endpoint is on the half hour. Include the other
  // proposed slot in a pair so two jobs can run back to back. Only the
  // work has to fit the booking. Rollback still has to fit maintenance
  // and remain clear of freezes and other work that would cause a risk.
  function exactStarts(ch, dur, buffer, partner) {
    const starts = new Set();
    const span = dur + buffer;
    const add = (time) => {
      if (time >= ch.start && time + dur <= ch.end) starts.add(time);
    };
    add(ch.start);
    add(ch.end - dur);
    for (const w of maint) {
      checkAnalysis();
      add(w.start);
      add(w.end - span);
    }
    for (const f of freezes) {
      checkAnalysis();
      add(f.end);
      add(f.start - span);
    }
    for (const other of working) {
      checkAnalysis();
      if (other.key === ch.key) continue;
      const start = other.key === partner?.key ? partner.t : other.start;
      const end = other.key === partner?.key ? partner.t + partner.dur : other.end;
      add(end + (other.bufferMin ?? bufferMin) * MINUTE);
      add(start - span);
    }
    return [...starts].sort((a, b) => b - a);
  }

  // Merge the cursors by increasing distance from the original start.
  // A normal move uses the next grid slot in either direction. An exact
  // time uses a short list of boundaries independent of the booking length.
  function* candidates(keys, exact = false, partner = null) {
    if (!maint.length || (exact && !flexible.size)) return;
    const cursors = [];
    for (const key of keys) {
      checkBudget();
      if (exact && !flexible.has(key)) continue;
      const ch = working.find((c) => c.key === key);
      if (!ch || ch.locked || ch.pinned || ch.start <= earliest) continue;
      // Consolidation writes once per key. Never shrink a job in a window
      // just proposed for it, or relocate a newly shortened job elsewhere.
      const previous = steps.find((s) => s.key === key);
      if (previous && (previous.exact || exact)) continue;
      const buffer = changeEnd(ch, bufferMin) - ch.end;
      if (exact) {
        const dur = ch.downtimeMin * MINUTE;
        const times = exactStarts(ch, dur, buffer, partner);
        if (times.length) cursors.push({ key, dur, buffer, origin: ch.start, t: times.pop(), times });
        continue;
      }
      const dur = ch.end - ch.start;
      for (const window of maint) {
        checkBudget();
        const first = window.start + Math.max(0, Math.ceil((earliest - window.start) / slot)) * slot;
        const last = first + Math.floor((window.end - dur - buffer - first) / slot) * slot;
        if (last < first) continue;
        const offset = (ch.start - first) / slot;
        const left = Math.min(last, first + (Math.ceil(offset) - 1) * slot);
        const right = Math.max(first, first + (Math.floor(offset) + 1) * slot);
        const job = { key, dur, buffer, window, origin: ch.start };
        if (left >= first) cursors.push({ ...job, t: left, step: -slot, limit: first });
        if (right <= last) cursors.push({ ...job, t: right, step: slot, limit: last });
      }
    }
    const delay = (c) => Math.abs(c.t - c.origin);
    const compare = (a, b) => delay(a) - delay(b) || a.key.localeCompare(b.key) || a.t - b.t;
    let previous;
    while (cursors.length) {
      checkBudget();
      let next = 0;
      for (let i = 1; i < cursors.length; i += 1) {
        if (i % 64 === 0) checkBudget();
        if (compare(cursors[i], cursors[next]) < 0) next = i;
      }
      const cursor = cursors[next];
      const { key, t, dur, buffer, times, step, limit } = cursor;
      const window = exact ? maint.find((w) => {
        checkAnalysis();
        return w.start <= t && t + dur + buffer <= w.end;
      }) : cursor.window;
      const candidate = { key, t, dur, window, exact, delay: delay(cursor) };
      if (exact) {
        if (times.length) cursor.t = times.pop();
        else cursors.splice(next, 1);
      } else {
        cursor.t += step;
        if (step < 0 ? cursor.t < limit : cursor.t > limit) cursors.splice(next, 1);
      }
      if (!window) continue;
      // Overlapping maintenance windows can offer the very same move. It consumes only one trial.
      if (previous && previous.key === key && previous.t === t) continue;
      previous = candidate;
      if (freezes.some((f) => {
        checkBudget();
        return overlaps(t, t + dur + buffer, f.start, f.end);
      })) continue;
      yield candidate;
    }
  }

  function* destinations(keys) {
    yield* candidates(keys, preferExact);
    yield* candidates(keys, !preferExact);
  }
  const stepFor = (c) => ({ key: c.key, to: { start: c.t, end: c.t + c.dur }, window: c.window.name, exact: c.exact });
  const doubleBooks = (step, jobs) =>
    !sameItemBookings({ ...original.get(step.key), ...step.to }, jobs, bufferMin, checkAnalysis).next().done;

  // A proven joint outage persists if all members of one sufficient
  // cause stay put. Adding work cannot repair it, and covering it with a
  // new planned outage is forbidden. Prune only on such proofs, never on
  // an exposure or a cause that might already have ended. A second job
  // can be perfectly safe today and still need to vacate a destination.
  // If other findings cannot be cleared (for example, two pinned jobs),
  // the greedy pass may still use its remaining trials on two exact
  // times for one target. For broad waves, also check two free slots:
  // removing one wave can leave the same outage until a second moves.
  // Always validate both writes on the full site.
  function shortPlan(target = null, remainingTrials, wavePair = false) {
    const targets = target ? [target] : [...live(current), ...liveExposures(current)];
    if (!targets.length || maxMoves < 1 || maxTrials === 0 || !maint.length) return null;
    const required = targets.filter((e) => e.type === 'collision' && e.start >= now).flatMap((e) => e.alternatives);
    const keys = working.filter((c) => !c.locked && !c.pinned && c.start > earliest &&
      (!target || ((wavePair || flexible.has(c.key)) && target.changes.includes(c.key)))).map((c) => c.key);
    if (target && keys.length < 2) return null;
    const first = required.length ? keys.filter((k) => required[0].includes(k)) : keys;
    const covers = (key, causes) => causes.every((cause) => cause.includes(key));
    const single = target ? [] : first.filter((k) => covers(k, required));
    const clean = (r) => {
      if (!target) return !live(r).length && !liveExposures(r).length;
      const risks = target.type === 'collision' ? live : liveExposures;
      return risks(r).length < risks(current).length && !stillAffected(target, risks(r)) &&
        live(r).length <= live(current).length && !addsExposure(current, r);
    };
    const relocated = (choices) => working.map((c) => {
      const choice = choices.find((opt) => opt.key === c.key);
      return choice ? { ...c, start: choice.t, end: choice.t + choice.dur } : c;
    });
    const trial = (choices) => evaluate(relocated(choices), true);
    let best = null;
    let relocation = null;
    let booked;
    let trials = 0;
    // On rolling work each trial may enumerate many compatible phases.
    // Even an explicit trial limit cannot buy the first pass all the time.
    const cap = Math.min(remainingTrials ?? maxTrials ?? Infinity, broadWaves ? 40 : 512,
      Math.max(8, Math.floor(32768 / Math.max(8, working.length))));
    let outageOnly;
    const keepOutageFix = (choices, result, prefix, occupied) => {
      const delay = choices.reduce((sum, c) => sum + c.delay, 0);
      const rank = [Number(occupied), liveExposures(result).length, choices.length, delay];
      if (!outageOnly || better(rank, outageOnly.rank)) outageOnly = { choices, result, prefix, rank };
    };
    const checkTrial = () => {
      checkBudget();
      if (trials >= cap) throw fallback;
      trials++;
    };
    reserve = Math.max(0, Math.min(deadline - Date.now(), monotonicDeadline - performance.now()) * 0.8);
    try {
      // Save a clean single relocation as a fallback while trying two
      // exact slots. Never spend a second write on a partial solution.
      for (const one of destinations(single)) {
        checkTrial();
        const r = trial([one]);
        if (!live(r).length && safeTransition(current, r)) {
          const occupied = doubleBooks(stepFor(one), working);
          if (!clean(r)) {
            if (live(current).length) keepOutageFix([one], r, undefined, occupied);
            continue;
          }
          const solution = { choices: [one], result: r, delay: one.delay };
          if (occupied) { booked ??= solution; continue; }
          if (preferExact && !one.exact && maxMoves >= 2 && flexible.size >= 2) relocation = solution;
          else best = solution;
          break;
        }
      }
      if (!best && maxMoves >= 2) {
        const partners = new Map();
        const seen = new Set();
        for (const a of first) {
          checkBudget();
          seen.add(a);
          const remaining = required.filter((cause) => !cause.includes(a));
          const second = keys.filter((b) => !seen.has(b) && covers(b, remaining));
          if (second.length) partners.set(a, second);
        }
        const bookedInOrder = ([a, b]) => {
          const first = stepFor(a);
          return doubleBooks(first, working) || doubleBooks(stepFor(b), relocate(working, first));
        };
        function pairs(links, exactFirst, exactSecond, onlyFree = false) {
          for (const a of candidates(links.keys(), exactFirst)) {
            if (best && a.delay >= best.delay) break;
            for (const b of candidates(links.get(a.key), exactSecond, a)) {
              const delay = a.delay + b.delay;
              if (best && delay >= best.delay) break;
              const orders = [[a, b], [b, a]].filter((order) => !onlyFree || !bookedInOrder(order));
              if (!orders.length) continue;
              checkTrial();
              const result = trial([a, b]);
              const complete = clean(result);
              if (!complete && (target || !live(current).length || live(result).length || (outageOnly && !outageOnly.rank[0]))) continue;
              if (!safeTransition(current, result)) continue;
              // A partial apply may stop after either write. Prefer a safe
              // order that also adds no new no-redundancy minutes.
              let pair;
              for (const choices of orders) {
                const prefix = trial([choices[0]]);
                if (safeTransition(current, prefix) && safeTransition(prefix, result)) {
                  const extra = addsExposure(current, prefix);
                  const occupied = !onlyFree && bookedInOrder(choices);
                  const rank = [Number(occupied), Number(extra)];
                  if (!pair || better(rank, pair.rank)) pair = { choices, delay, prefix, result, rank };
                  if (!occupied && !extra) break;
                }
              }
              if (!pair) continue;
              if (!complete) keepOutageFix(pair.choices, result, pair.prefix, pair.rank[0]);
              else if (!pair.rank[0]) best = pair;
              else if (!booked || (booked.choices.length === 2 && pair.delay < booked.delay)) booked = pair;
            }
          }
        }
        if (!preferExact && !target) pairs(partners, false, false);
        if (!best && flexible.size) {
          // The first slot's edges become possible exact times for the
          // second. Try both orders for two declarations (doing the
          // shorter job first can save a wait), grid first for a mix.
          const exactSecond = new Map();
          const link = (a, b) => {
            if (!flexible.has(b)) return;
            if (!exactSecond.has(a)) exactSecond.set(a, []);
            exactSecond.get(a).push(b);
          };
          for (const [a, others] of partners) for (const b of others) {
            checkAnalysis();
            link(a, b);
            link(b, a);
          }
          pairs(exactSecond, true, true);
          if (!best && !target && !relocation) pairs(exactSecond, false, true);
        }
        if (preferExact && !best && !target && !relocation) pairs(partners, false, false);
        if (wavePair && !best) pairs(partners, false, false, true);
      }
    } catch (error) {
      if (error !== fallback && error !== timeout) throw error;
      if (error === timeout && !best && !relocation && !booked && !outageOnly) throw error;
      if (target) {
        searchLimited = true;
        limited.add(target.id);
      }
    } finally {
      reserve = 0;
    }
    // Keep an outage-only solution in case the greedy pass stalls.
    if (outageOnly) outageBackup = { ...outageOnly, final: scored(outageOnly.result) };
    best ||= relocation || booked;
    if (!best) return null;
    return { choices: best.choices, prefix: best.prefix, final: scored(best.result), occupied: best === booked };
  }

  const relocate = (jobs, step) => jobs.map((c) => c.key === step.key ? { ...c, ...step.to } : c);
  // Keep only findings for the intermediate copies. Overlap pairs and
  // sidebar rows can dwarf the actual plan on a thousand-job schedule.
  const snapshot = ({ collisions, exposures, alone, coveredCollisions, runUps }) =>
    ({ collisions, exposures, alone, coveredCollisions, runUps });
  function appendSolution({ choices, prefix, final }) {
    const rows = choices.map((c, i) => ({ ...stepFor(c), after: snapshot(i === 0 && prefix ? prefix : final) }));
    steps.push(...rows);
    working = rows.reduce(relocate, working);
    current = final;
  }

  // One Jira write per key. If a search revisits a job, try inserting
  // its final destination at each position in the remaining sequence.
  // Reuse a prefix only when identical. Never commit an untested order.
  function consolidate(step, final) {
    const rest = steps.filter((s) => s.key !== step.key);
    const returnsHome = changes.find((c) => c.key === step.key).start === step.to.start;
    let best;
    for (let at = rest.length; at >= 0; at--) {
      const order = rest.slice();
      if (!returnsHome) order.splice(at, 0, step);
      let jobs = changes;
      let previous = before;
      let unchanged = true;
      const sequence = [];
      let extra = 0;
      let occupied = 0;
      for (const [i, row] of order.entries()) {
        checkBudget();
        if (doubleBooks(row, jobs)) occupied++;
        jobs = relocate(jobs, row);
        unchanged = unchanged && row === steps[i];
        const result = i === order.length - 1 ? final : unchanged ? row.after : evaluate(jobs, true);
        if (!safeTransition(previous, result)) break;
        if (addsExposure(previous, result)) extra++;
        sequence.push({ ...row, after: snapshot(result) });
        previous = result;
      }
      const rank = [occupied, extra];
      if (sequence.length === order.length && (!best || better(rank, best.rank))) best = { sequence, rank };
      if (returnsHome || (best && best.rank.every((n) => n === 0))) break;
    }
    return best?.sequence;
  }

  // In longer greedy plans the job that frees a destination may be
  // several writes away. Search only the already chosen destinations
  // and accept a replacement order only after validating every prefix.
  function preferSafeOrder() {
    if (steps.length < 2 || !steps.slice(0, -1).some((s) => addsExposure(before, s.after))) return;
    const tried = new Set();
    let trials = Math.min(96, Math.max(2, Math.floor(4096 / changes.length)));
    const search = (jobs, prior, pending) => {
      if (!pending.length) return [];
      const signature = JSON.stringify(pending.map((s) => s.key));
      if (tried.has(signature)) return null;
      tried.add(signature);
      for (const step of pending) {
        if (trials-- <= 0) break;
        checkBudget();
        if (doubleBooks(step, jobs)) continue;
        const next = relocate(jobs, step);
        const final = pending.length === 1;
        const after = final ? current : evaluate(next, true);
        if (!safeTransition(prior, after) || (!final && addsExposure(before, after))) continue;
        const rest = search(next, after, pending.filter((s) => s !== step));
        if (rest) return [{ ...step, after: snapshot(after) }, ...rest];
      }
      return null;
    };
    return search(changes, before, steps);
  }

  // A local check at the destination can miss an improvement elsewhere in the schedule. Count a trial
  // only after evaluating the complete schedule. A clean improvement still wins immediately.
  const bestMove = (target, phase) => {
    const curLive = live(current);
    const curExp = liveExposures(current);
    const currentScore = score(current);
    const joint = outageIntervals(curLive, checkAnalysis);
    const planned = outageIntervals(current.alone, checkAnalysis);
    const groups = components();
    let best = null;
    let trials = 0;
    const trialLimit = maxTrials ?? 48;
    const wavePair = broadWaves && target.type === 'collision' && target.rollingAlternatives;
    const exactPair = () => {
      if (steps.length + 2 > maxMoves || (!wavePair && (flexible.size < 2 || limited.has(target.id)))) return null;
      // This fallback uses the separate bounded wave search. An explicit
      // trial cap from a caller still limits the combined search.
      const left = wavePair && maxTrials === undefined ? undefined : trialLimit - trials;
      if (left === 0) return null;
      return shortPlan(target, left, wavePair);
    };
    for (const cand of destinations(target.changes)) {
      if (trials >= trialLimit) {
        searchLimited = true;
        limited.add(target.id);
        break;
      }
      const res = trialResult(cand, groups);
      checkBudget();
      trials += 1;
      const resLive = live(res);
      const resExp = liveExposures(res);
      if (phase === 'redundancy' && resExp.length >= curExp.length) continue;
      const sc = score(res);
      if (!better(sc, currentScore)) continue;
      if (addsDowntime(joint, resLive, checkAnalysis) || addsDowntime(planned, res.alone, checkAnalysis)) continue;
      // For equal outage count and cost, prefer a destination that gets the moved job out of the outage.
      // Otherwise shortening a collision can hide an exposure as a run-up and block the next move.
      const stillInOutage = phase === 'outage' && resLive.some((ev) => ev.changes.includes(cand.key));
      const extra = addsExposure(current, res);
      const targetGone = !stillAffected(target, phase === 'outage' ? resLive : resExp);
      // Do not consume the booking's remaining slack just to shorten
      // the same risk. A pair may do so only with a proven clean finish.
      if (cand.exact && !targetGone) continue;
      const step = { ...stepFor(cand), target: target.id };
      const occupied = doubleBooks(step, working);
      const rank = [Number(occupied), sc[0], sc[1], Number(stillInOutage), sc[2], Number(extra), Number(cand.exact !== preferExact), cand.delay];
      let sequence;
      if (steps.some((s) => s.key === cand.key)) {
        sequence = consolidate(step, res);
        if (!sequence) continue;
      }
      const c = { step, rank, sequence, result: res };
      if (!best || better(rank, best.rank)) pendingMove = best = c;
      if (!occupied && targetGone && !extra && !resExp.some((e) => !curExp.some((o) => o.id === e.id))) {
        // Use the same trials and prefix checks as the pair fallback. Don't
        // spend the extra write if it leaves less than one per remaining risk.
        if (preferExact && !cand.exact && trials < trialLimit && target.changes.filter((k) => flexible.has(k)).length >= 2) {
          const pair = exactPair();
          if (pair && !pair.occupied && !better(sc, score(pair.final))) {
            const { collisions, exposures } = pair.final.totals;
            if (steps.length + 2 + collisions + exposures <= maxMoves) return { pair };
          }
        }
        return c;
      }
    }
    if (!best || best.rank[0]) {
      const pair = exactPair();
      if (pair && (!best || !pair.occupied)) return { pair };
    }
    return best;
  };

  function commitMove({ step, sequence, result }) {
    steps = sequence || [...steps, { ...step, after: snapshot(result) }];
    working = relocate(working, step);
    current = result;
  }

  // Describe the move relative to the actual prefix, not the pair's final
  // result. A prerequisite that does not remove a risk must not claim one.
  function describe(step, index) {
    const ch = changes.find((c) => c.key === step.key);
    const prior = index ? steps[index - 1].after : before;
    const targets = [...live(prior), ...liveExposures(prior)].filter((e) => e.changes.includes(ch.key));
    const risk = targets.find((e) => e.id === step.target) || targets[0];
    const move = { key: ch.key, summary: ch.summary, from: { start: ch.start, end: ch.end },
      to: step.to, window: step.window, cis: [...ch.cis],
      ...startContext({ ...ch, ...step.to }, finalSchedule, services, bufferMin, visibleKey) };
    const kind = (effect) => step.exact ? { kind: 'exact', effect } : { kind: effect };
    const outage = risk?.type === 'collision';
    const remaining = outage ? [...live(step.after), ...step.after.coveredCollisions.filter((e) => !e.past)] : amber(step.after);
    const partial = !!risk && stillAffected(risk, remaining);
    const later = steps.slice(index + 1);
    const partner = later.find((m) => overlaps(ch.start, changeEnd(ch, bufferMin), m.to.start,
      changeEnd({ ...m.to, bufferMin: changes.find((c) => c.key === m.key).bufferMin }, bufferMin)));
    if (!risk || (partial && partner && remaining.some((e) => e.id === risk.id && e.start === risk.start && e.end === risk.end))) {
      const needed = partner || later[0];
      return { ...move, ...kind('free'), partial: false, ...(needed && { freesFor: needed.key }),
        reason: needed ? `Frees the slot for ${displayKey(needed.key)}.` : 'Completes the proposed sequence.' };
    }
    const names = risk.services.map((s) => s.name).join(', ');
    const jobs = risk.changes.map(displayKey);
    let earlier;
    let inSequence = '';
    if (index && risk.alternativesComplete && !risk.rollingAlternatives) {
      const causes = new Map(risk.services.map((s) => [s.id, new Set(s.alternatives.map((keys) => JSON.stringify(keys)))]));
      // An event's id can change when a larger finding splits. Compare
      // actual service causes, including run-ups and coincident outages.
      const present = (state) => (outage ? [...live(state), ...state.coveredCollisions.filter((e) => !e.past)] : amber(state))
        .some((e) => e.services.some((s) => {
          const sets = causes.get(s.id);
          return sets && (!s.alternativesComplete || s.alternatives.some((keys) => sets.has(JSON.stringify(keys))));
        }));
      if (!present(before)) {
        let introduced = index;
        while (introduced > 1 && present(steps[introduced - 2].after)) introduced--;
        earlier = steps[introduced - 1];
        if (introduced > 1) inSequence = ' in this sequence';
      }
    }
    const lead = earlier ? `Once ${displayKey(earlier.key)} ${earlier.exact ? 'has an exact time' : 'moves'}${inSequence}, ` : '';
    const effect = outage ? `take down ${names}` : `leave ${names} ${earlier ? 'with no spare' : 'with no spare'}`;
    const finding = earlier ? `the plan shows ${outage ? 'an outage' : 'no spare left'}`
      : outage ? 'Outage' : 'No spare left';
    const context = risk.alternativesComplete && risk.alternatives.length === 1 && !risk.rollingAlternatives
      ? `${lead}${jobs.join(' + ')} ${earlier ? '' : 'together '}${effect}`
      : `${lead}${finding} on ${names} during work by ${jobs.join(', ')}`;
    // Preserve partial for callers applying one move at a time. Claim a
    // full fix only if all the named services lose every joint finding,
    // including run-ups and combinations covered by planned downtime.
    const clearsInPlan = partial && !risk.services.some((s) => remainingServices.has(s.id));
    const change = clearsInPlan ? 'is one step in the fix. The full plan clears this risk'
      : partial ? 'changes the overlap, but some of this risk remains'
      : outage ? 'removes the overlap' : 'gives back the spare';
    const action = step.exact ? 'Setting an exact time for' : 'Moving';
    return { ...move, ...kind(outage ? 'outage' : 'redundancy'), partial, resolves: risk.id,
      ...(clearsInPlan && { clearsInPlan }),
      reason: `${context}. ${action} ${displayKey(ch.key)} ${change}.` };
  }

  try {
    services = compileServices(topology, checkAnalysis);
    before = evaluate(working);
    current = before;
    if (before.rollingFallback) throw timeout;
    checkBudget();
    for (const w of windows || []) {
      checkBudget();
      if (w.type === 'freeze') freezes.push(w);
      else if (w.end > now) maint.push(w);
    }
    const solution = shortPlan();
    if (solution) appendSolution(solution);
    // Prioritize outages over optional redundancy moves, including when a later move opens a new slot.
    const pending = (event) => !exhausted.has(event.id) && !limited.has(event.id);
    while (steps.length < maxMoves) {
      checkBudget();
      const target = live(current).find(pending) || liveExposures(current).find(pending);
      if (!target) break;
      const phase = target.type === 'collision' ? 'outage' : 'redundancy';
      const best = bestMove(target, phase);
      if (!best) {
        if (!limited.has(target.id)) exhausted.add(target.id);
        continue;
      }
      if (best.pair) appendSolution(best.pair);
      else commitMove(best);
      pendingMove = null;
      // Only an exhaustive search on the current schedule warrants reporting a target as unsolved.
      exhausted.clear();
      limited.clear();
    }
    if (!solution) steps = preferSafeOrder() || steps;
  } catch (error) {
    if (error !== timeout) throw error;
    truncated = true;
    // A later candidate (or a preferred exact pair) may have been
    // interrupted. Only retain a completed, prefix-checked improvement.
    if (pendingMove) {
      commitMove(pendingMove);
      exhausted.clear();
    }
  }

  if (outageBackup && live(current).length) {
    steps = [];
    working = changes;
    appendSolution(outageBackup);
    exhausted.clear();
  }

  // If even the baseline ran out of time there are no reliable counts or target ids yet. Unknown
  // values must not be read as a clean schedule. Otherwise retain the last fully evaluated plan.
  const summary = (res) => {
    if (!res) return { collisions: null, exposures: null, costAtRisk: null, noSpareServices: null };
    const { collisions, exposures, costAtRisk } = res.totals;
    const basis = costBasis(live(res));
    // Single-job spare use depends only on the affected items and mode.
    // Every retained job remains live after relocation or narrowing.
    return { collisions, exposures, costAtRisk, noSpareServices: before.noSpareServices,
      ...unfixedSummary(live(res)), ...(basis && { costBasis: basis }) };
  };
  const collisions = current ? live(current) : [];
  const exposures = current ? liveExposures(current) : [];
  // A finding id describes participants, not an interval. Keep warnings
  // for new cases, and also for previously safe minutes on any service
  // affected by an existing pair, including the run-up to an outage.
  const newExposures = [];
  const remainingServices = new Set();
  if (steps.length) {
    for (const e of [...collisions, ...current.coveredCollisions, ...amber(current)]) {
      if (!e.past) for (const s of e.services) remainingServices.add(s.id);
    }
    const beforeIds = new Set(liveExposures(before).map((e) => e.id));
    const prior = exposureBaseline(before);
    for (const e of amber(current)) {
      const newCase = e.type === 'exposure' && !beforeIds.has(e.id);
      const affected = e.services.filter((s) => newCase || addsDowntime(prior, [{ services: [s] }]));
      if (affected.length) newExposures.push({ id: e.id, changes: e.changes, services: affected.map((s) => s.name) });
    }
  }
  const ids = (events) => events.map((e) => e.id);
  const finalSchedule = recent.length ? working.concat(recent) : working;
  return {
    moves: steps.map(describe),
    pinnedCount: changes.filter((c) => c.pinned && changeEnd(c, bufferMin) > now).length,
    before: summary(before),
    after: summary(current),
    newExposures,
    unsolved: ids(collisions).filter((id) => exhausted.has(id)),
    unsolvedExposures: ids(exposures).filter((id) => exhausted.has(id)),
    untried: ids([...collisions, ...exposures]).filter((id) => !exhausted.has(id)),
    searchLimited,
    rollingFallback,
    rollingTimedOut,
    truncated,
  };
}

// Redundancy groups suggested from naming: CIs that differ only by a trailing number or letter (db-node-1, db-node-2).
function suggestGroups(cis, existingGroups = []) {
  const taken = new Set(existingGroups.flatMap((g) => g.of.filter(isCi).map((x) => x.slice(3))));
  const buckets = Object.create(null);
  for (const ci of cis) {
    if (taken.has(ci.id)) continue;
    const m = ci.id.match(/^(.*?)[-_]?([0-9]+|[a-z])$/i);
    if (!m) continue;
    const stem = m[1];
    (buckets[stem] = buckets[stem] || []).push(ci.id);
  }
  return Object.entries(buckets)
    .filter(([, ids]) => ids.length >= 2)
    .map(([stem, ids]) => ({ id: `g-${stem}`, name: `${stem} (suggested)`, k: 1, of: ids.sort().map((id) => `ci:${id}`), suggested: true }));
}

// Single points of failure per service (CIs whose outage alone takes the service down), with nothing else down.
function singlePointsOfFailure(topology) {
  return compileServices(topology).map((s) => ({ id: s.id, name: s.name, singlePoints: [...s.baselineSpof] }));
}

module.exports = {
  MAX_ORDER,
  EXACT_LIMIT,
  resolveStructure,
  minimizeSets,
  combinations,
  cutSets,
  isUp,
  leafCis,
  singlePoints,
  minimalCut,
  serviceCut,
  failureWitness,
  collisionCost,
  unfixedSummary,
  costBasis,
  DEFAULT_BUSINESS_HOURS,
  validBusinessHours,
  rollingBudget,
  compileServices,
  minimalSubsets,
  minimalCovers,
  changeEnd,
  sameItemBookings,
  unfixedBooking,
  analyze,
  clipEvent,
  splitExposure,
  proposeReslot,
  startContext,
  safeTransition,
  stillAffected,
  suggestGroups,
  singlePointsOfFailure,
};
