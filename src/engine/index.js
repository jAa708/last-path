'use strict';
// Last Path engine. Pure functions with no Forge imports, so it runs in the Forge backend and under `node --test`.
//
// Service structure grammar (a reliability block diagram):
//   'ci:<id>'                          a configuration item (leaf); it is down while a change works on it
//   'grp:<id>'                         a reference to a shared redundancy group in topology.groups
//   { all: [node, ...] }               series: every child must be up
//   { k, of: [node, ...] }             redundancy: at least k of the children must be up (k-of-n)
//
// Service verdicts are exact in every slice. The list of causes can be partial on a busy schedule.
// In that case, participant verdicts also cover possible contributors whose role we could not prove.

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

// CIs whose single failure takes the service down, given what is already down.
function singlePoints(structure, cis, down, checkBudget) {
  const out = [];
  for (const c of cis) {
    checkBudget?.();
    if (down.has(c)) continue;
    const d = new Set(down); d.add(c);
    if (!isUp(structure, d)) out.push(c);
  }
  return out.sort();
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
    return !isUp(svc.structure, failures(subset));
  };
  const singles = [];
  const joint = [];
  for (const c of items) (pred([c]) ? singles : joint).push(c);
  // Using up redundancy with one job is ordinary maintenance, not a joint exposure.
  if (joint.length < 2 || (singles.length && (probe != null || !pred(joint)))) return { singles };

  if (items.length <= EXACT_LIMIT) {
    const alternatives = minimalSubsets(joint, pred, joint.length);
    return { singles, alternatives, members: [...new Set(alternatives.flat())].sort(), complete: true };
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
    // The sample cannot prove a negative. Every job on a failed branch inherits the
    // risk. Keep the sample separate so a possible participant never becomes a false cause.
    const members = buckets.flatMap((jobs) => jobs.map((c) => c.key)).sort();
    return { singles, alternatives: sampleCauses(representatives, pred), members, complete: false };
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
      if (!byService.has(svc.id)) byService.set(svc.id, { rate: svc.costPerHour, intervals: [] });
      byService.get(svc.id).intervals.push(...svc.intervals);
    }
  }
  for (const row of byService.values()) row.intervals = intervalUnion(row.intervals);
  return byService;
}

const durationMs = (intervals) => intervals.reduce((sum, [start, end]) => sum + (end - start), 0);

function downtimeCost(outages, checkBudget) {
  let cost = 0;
  for (const { rate, intervals } of outageIntervals(outages, checkBudget).values()) {
    checkBudget?.();
    cost += rate * durationMs(intervals) / (60 * MINUTE);
  }
  return Math.round(cost);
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

// Recompute the envelope and price from just the services present in this view.
// Preserve the finding id so callers can deduplicate it across maintenance windows.
function eventSummary(ev, services, now) {
  const start = Math.min(...services.map((s) => s.intervals[0][0]));
  const end = Math.max(...services.map((s) => s.intervals.at(-1)[1]));
  const costAtRisk = ev.type === 'covered' || ev.coveredByPlanned ? 0
    : services.reduce((acc, s) => acc + (s.costPerHour * s.minutes) / 60, 0);
  const usersAffected = services.reduce((acc, s) => acc + s.users, 0);
  const past = now == null ? !!ev.past : end <= now;
  return { ...ev, start, end, services, ...eventCauses(services), costAtRisk: Math.round(costAtRisk), usersAffected, past };
}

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
        if ((now != null && end <= now) || !part.members.includes(participantId)) continue;
        const alternatives = part.alternatives.filter((a) => a.includes(participantId));
        const members = alternatives.length ? [...new Set(alternatives.flat())] : part.members;
        slices.push({ ...part, start, end, members, alternatives });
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
      ...s, slices, intervals: spans, minutes: Math.round(durationMs(spans) / MINUTE),
      alternatives, alternativesComplete: slices.every((part) => part.complete), cutSets,
      singlePoints: [...new Set(slices.flatMap((part) => part.singlePoints))],
    });
  }
  if (!services.length) return null;
  const result = eventSummary(ev, services, now);
  result.changes = [...new Set(services.flatMap((s) => s.slices.flatMap((part) => part.members)))].sort();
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
        ? service.slices.filter((p) => !live || p.end > now).flatMap((p) => p.members)
        : c.changes);
      const all = members(false);
      candidates.push({ id: c.id, intervals: service.intervals, all, live: now == null || c.start >= now ? all : members(true) });
    }
    for (const part of s.slices) {
      checkBudget?.();
      const matches = candidates.filter((c) => {
        const members = now != null && part.end <= now ? c.all : c.live;
        return part.members.every((key) => members.has(key));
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

// Main analysis. changes: [{ key, summary, start, end, cis: [ciId] }] with epoch-ms times.
// Per service and time slice (changes plus rollback buffer):
//   - service down and some single change causes it      -> 'alone'     (a planned outage)
//   - service down and only a combination of changes does -> 'collision' (red: the case Last Path exists for)
//   - service up but a combination of changes leaves a new single point of failure -> 'exposure' (amber)
// Callers running many analyses may supply a budget check that throws to abandon an unfinished result.
// Without that callback this remains an exact, clock-independent analysis. The board and whatIf request
// the original slices for clipping. Other callers receive only the merged events and per-change verdicts.
function analyze({ topology, changes, bufferMin = 30, services: compiled, now = null, checkBudget, includeSlices = false, planning = false }) {
  const services = compiled || compileServices(topology, checkBudget);
  const list = (changes || []).filter((c) => c && Array.isArray(c.cis) && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
  const points = [...new Set(list.flatMap((c) => [c.start, changeEnd(c, bufferMin)]))].sort((a, b) => a - b);
  const events = new Map();
  const keepSlices = includeSlices || (now != null && points[0] < now);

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
        id: svc.id, name: svc.name, users: svc.users, costPerHour: svc.costPerHour, minutes: 0,
        cutSets: [], singlePoints: [], intervals: [], alternatives: [], alternativesComplete: true,
      };
      ev.services[svc.id] = s;
    }
    addAlternatives(s.alternatives, alternatives);
    if (!complete) s.alternativesComplete = false;
    if (slices) {
      if (!s.slices) s.slices = [];
      for (const part of slices) {
        s.slices.push({ start: part.t0, end: part.t1, members: part.members, alternatives: part.alternatives, singlePoints: part.singlePoints,
          cut: part.cut, complete: part.complete });
      }
    }
    const last = s.intervals[s.intervals.length - 1];
    if (!last || last[1] < t0) {
      s.intervals.push([t0, t1]);
      s.minutes += (t1 - t0) / MINUTE;
    } else if (last[1] < t1) {
      s.minutes += (t1 - last[1]) / MINUTE;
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
    for (const svc of services) {
      checkBudget?.();
      const touching = active.filter((c) => c.cis.some((ci) => svc.cis.has(ci)));
      if (!touching.length) continue;
      const downAll = cisOf(touching, svc.cis);
      if (!isUp(svc.structure, downAll)) {
        const { singles, members, alternatives, complete } = causeSets(svc, touching, checkBudget);
        for (const ch of singles) {
          const cut = minimalCut(svc.structure, cisOf([ch], svc.cis), checkBudget);
          slices.push({ type: 'alone', svc, t0, t1, members: [ch.key], alternatives: [[ch.key]], complete: true, cut, singlePoints: [] });
        }
        if (members) {
          // The service-minute belongs to the planned outage when one exists. A sufficient
          // joint cause during that minute still matters to the individual jobs involved.
          const type = singles.length ? 'covered' : 'collision';
          const memberSet = touching.filter((c) => members.includes(c.key));
          const cut = minimalCut(svc.structure, cisOf(memberSet, svc.cis), checkBudget);
          slices.push({ type, svc, t0, t1, members, alternatives, complete, cut, singlePoints: [] });
        }
      } else {
        // Amber: a CI that was not a single point of failure becomes one, and only a combination of changes causes it.
        const nowSpof = singlePoints(svc.structure, svc.cis, downAll, checkBudget).filter((c) => !svc.baselineSpof.has(c));
        for (const spof of nowSpof) {
          const { members, alternatives, complete } = causeSets(svc, touching, checkBudget, spof);
          if (members) {
            slices.push({ type: 'exposure', svc, t0, t1, members, alternatives, complete, cut: [], singlePoints: [spof] });
          }
        }
      }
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
      if (keepSlices || s.type === 'exposure') segment.slices = [s];
      segments.push(segment);
    }
  }

  // 3. Group segments into events (same type and same set of changes), each service priced on its own minutes.
  for (const seg of segments) {
    checkBudget?.();
    record(seg);
  }

  const finish = (ev) => {
    const services = Object.values(ev.services)
      .map((s) => ({ ...s, minutes: Math.round(s.minutes) }))
      .sort((a, b) => b.costPerHour * b.minutes - a.costPerHour * a.minutes);
    return { ...eventSummary(ev, services, now), id: `${ev.type}:${ev.changes.join('+')}` };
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

  // Trials use the exact risks but never display calendar pairs, individual
  // verdicts or a downtime bill. Avoid building those large, unused views.
  if (planning) return { collisions, coveredCollisions, alone, exposures, runUps };

  // What a plain change calendar flags: pairs of changes whose planned windows overlap (no rollback buffer: a calendar
  // only knows planned times) and that touch a common service.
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

  // Does a plain calendar warn about this finding at all? Only if two of its changes overlap in planned time. A
  // collision that exists only through the rollback buffer is invisible to it.
  const naiveKeys = new Set(naive.map((n) => n.changes.join('|')));
  const calendarSees = (ev) => ev.changes.some((a, i) => ev.changes.slice(i + 1).some((b) => naiveKeys.has([a, b].sort().join('|'))));
  for (const ev of [...collisions, ...coveredCollisions, ...exposures]) ev.calendarFlags = calendarSees(ev);

  const perChange = {};
  // Small programmatic callers may omit the CI catalogue and declare CIs directly in the structure.
  const known = new Set(topology?.cis ? topology.cis.map((ci) => ci.id) : services.flatMap((s) => [...s.cis]));
  for (const c of list) {
    const unknownCis = c.cis.filter((ci) => !known.has(ci));
    const entry = { key: c.key, status: 'green', collisions: [], alone: [], exposures: [], partners: [] };
    if (unknownCis.length) Object.assign(entry, { status: 'unchecked', unknownCis });
    perChange[c.key] = entry;
  }
  const rank = { green: 0, unchecked: 0, amber: 1, planned: 2, red: 3 };
  const mark = (arr, field, status) => {
    for (const ev of arr) {
      checkBudget?.();
      if (ev.past) continue;
      // Mark every live participant, including those missed by a bounded cause search.
      // Only name partners that co-occur in a proven, still-live cause.
      let members = ev.changes;
      let active = ev.alternatives;
      if (now != null && ev.start < now) {
        members = new Set();
        active = [];
        for (const s of ev.services) for (const part of s.slices) {
          if (part.end <= now) continue;
          for (const k of part.members) members.add(k);
          addAlternatives(active, part.alternatives);
        }
      }
      for (const k of members) {
        const pc = perChange[k];
        pc[field].push(ev.id);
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
  if (!includeSlices) {
    for (const ev of [...collisions, ...coveredCollisions, ...alone, ...exposures, ...runUps]) {
      for (const s of ev.services) delete s.slices;
    }
  }

  const liveCollisions = collisions.filter((e) => !e.past);
  const liveAlone = alone.filter((e) => !e.past);
  return {
    collisions, coveredCollisions, alone, exposures, runUps, naive, naiveCount: naive.length, perChange,
    totals: {
      collisions: liveCollisions.length,
      exposures: exposures.filter((e) => !e.past).length,
      alone: liveAlone.length,
      costAtRisk: liveCollisions.reduce((a, c) => a + c.costAtRisk, 0),
      downtimeCost: downtimeCost([...liveCollisions, ...liveAlone], checkBudget),
    },
  };
}

function overlaps(a0, a1, b0, b1) { return a0 < b1 && b0 < a1; }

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

// Greedy re-slot: move one change at a time into an allowed maintenance slot, never into a freeze, never a change
// that has started (or starts within the lead time), and never creating new downtime for any service. Each step
// takes the move that removes the most outage cost with the least delay; collisions with no improving move are
// skipped, not treated as the end of the search.
function proposeReslot({ topology, changes, windows, bufferMin = 30, now = 0, slotMin = 30, maxMoves = 12, leadMin = 30, maxTrials = 48, budgetMs = 15000, displayKey = (key) => key }) {
  const deadline = Date.now() + budgetMs;
  const timeout = Symbol('re-slot deadline');
  const checkBudget = () => {
    if (Date.now() >= deadline) throw timeout;
  };
  // Read the clock in batches in the hot analysis loops, including compilation and the initial schedule.
  // Only complete analyses can become the baseline or a proposed move.
  let ticks = 0;
  const checkAnalysis = () => { if (++ticks % 64 === 0) checkBudget(); };
  const slot = slotMin * MINUTE;
  if (!(slot > 0)) throw new RangeError('slotMin must be positive');
  const earliest = now + leadMin * MINUTE;
  let working = changes;
  let services;
  let before;
  let current;
  const moves = [];
  const targetsByJob = new Map();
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
  const evaluate = (jobs) => analyze({ topology, changes: jobs, bufferMin, services, now, checkBudget: checkAnalysis });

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
    const result = analyze({ topology, changes: jobs, bufferMin, services, now, checkBudget: checkAnalysis, planning: true });
    for (const kind of ['collisions', 'alone', 'exposures', 'coveredCollisions', 'runUps']) {
      for (const e of current[kind]) if (!keys.has(e.changes[0])) result[kind].push(e);
    }
    const outages = live(result);
    result.totals = { collisions: outages.length, costAtRisk: outages.reduce((sum, e) => sum + e.costAtRisk, 0),
      exposures: liveExposures(result).length };
    return result;
  }

  // Merge the two directions of each window's grid in increasing distance from the original start.
  // Keeping only the next slot in each direction avoids constructing and sorting years of slots up front.
  function* candidates(target) {
    const cursors = [];
    for (const key of target.changes) {
      checkBudget();
      const ch = working.find((c) => c.key === key);
      if (!ch || ch.locked || ch.pinned || ch.start <= earliest) continue;
      const dur = ch.end - ch.start;
      const buffer = changeEnd(ch, bufferMin) - ch.end;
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
      const { key, t, dur, buffer, window, step, limit } = cursor;
      const candidate = { key, t, dur, window, delay: delay(cursor) };
      cursor.t += step;
      if (step < 0 ? cursor.t < limit : cursor.t > limit) cursors.splice(next, 1);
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
    for (const cand of candidates(target)) {
      if (trials >= maxTrials) {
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
      const rank = [sc[0], sc[1], Number(stillInOutage), sc[2], cand.delay];
      const c = { key: cand.key, to: cand.t, rank, res, window: cand.window };
      const targetGone = !stillAffected(target, phase === 'outage' ? resLive : resExp);
      if (targetGone && !resExp.some((e) => !curExp.some((o) => o.id === e.id))) return c;
      if (!best || better(rank, best.rank)) best = c;
    }
    return best;
  };

  const commit = (best, target, kind) => {
    const ch = working.find((c) => c.key === best.key);
    const prev = moves.find((m) => m.key === best.key);
    const to = { start: best.to, end: best.to + (ch.end - ch.start) };
    // Restore canonical whole-schedule ordering before choosing another
    // target. A timeout here leaves the previous completed plan untouched.
    const next = working.map((c) => (c.key === best.key ? { ...c, ...to } : c));
    best.res = evaluate(next);
    checkBudget();
    // A job can be moved twice during the search. The caller sees one move from the
    // original start to the final destination, so recheck its earlier targets too.
    const targets = targetsByJob.get(ch.key) || [];
    targets.push(target);
    targetsByJob.set(ch.key, targets);
    let partial = false;
    const reason = targets.map((risk) => {
      const outage = risk.type === 'collision';
      const names = risk.services.map((s) => s.name).join(', ');
      const jobs = risk.changes.map(displayKey);
      const effect = outage ? `take down ${names}` : `leave ${names} without redundancy`;
      const context = risk.alternativesComplete && risk.alternatives.length === 1
        ? `${jobs.join(' + ')} together ${effect}`
        : `${outage ? 'Outage' : 'No redundancy left'} on ${names} during work by ${jobs.join(', ')}`;
      const remains = stillAffected(risk, outage
        ? [...live(best.res), ...best.res.coveredCollisions.filter((e) => !e.past)]
        : [...liveExposures(best.res), ...best.res.runUps.filter((e) => !e.past)]);
      if (remains) partial = true;
      const change = remains ? 'improves the schedule, but some of this risk remains'
        : outage ? 'removes the overlap' : 'restores redundancy';
      return `${context}. Moving ${displayKey(best.key)} ${change}.`;
    }).join(' ');
    if (prev) Object.assign(prev, { to, window: best.window.name, partial, reason });
    else {
      moves.push({ key: best.key, summary: ch.summary, kind, partial, from: { start: ch.start, end: ch.end }, to, window: best.window.name, resolves: target.id, reason, cis: [...ch.cis] });
    }
    working = next;
    current = best.res;
  };

  try {
    services = compileServices(topology, checkAnalysis);
    before = evaluate(working);
    current = before;
    checkBudget();
    for (const w of windows || []) {
      checkBudget();
      if (w.type === 'freeze') freezes.push(w);
      else if (w.end > now) maint.push(w);
    }
    // Prioritize outages over optional redundancy moves, including when a later move opens a new slot.
    const pending = (event) => !exhausted.has(event.id) && !limited.has(event.id);
    while (moves.length < maxMoves) {
      checkBudget();
      const target = live(current).find(pending) || liveExposures(current).find(pending);
      if (!target) break;
      const phase = target.type === 'collision' ? 'outage' : 'redundancy';
      const best = bestMove(target, phase);
      checkBudget();
      if (!best) {
        if (!limited.has(target.id)) exhausted.add(target.id);
        continue;
      }
      commit(best, target, phase);
      // Only an exhaustive search on the current schedule warrants reporting a target as unsolved.
      exhausted.clear();
      limited.clear();
    }
  } catch (error) {
    if (error !== timeout) throw error;
    truncated = true;
  }

  // If even the baseline ran out of time there are no reliable counts or target ids yet. Unknown
  // values must not be read as a clean schedule. Otherwise retain the last fully evaluated plan.
  const summary = (res) => {
    if (!res) return { collisions: null, exposures: null, costAtRisk: null };
    const { collisions, exposures, costAtRisk } = res.totals;
    return { collisions, exposures, costAtRisk };
  };
  const beforeIds = new Set(before?.exposures.map((e) => e.id));
  const collisions = current ? live(current) : [];
  const exposures = current ? liveExposures(current) : [];
  const ids = (events) => events.map((e) => e.id);
  return {
    moves,
    pinnedCount: changes.filter((c) => c.pinned && changeEnd(c, bufferMin) > now).length,
    before: summary(before),
    after: summary(current),
    newExposures: exposures.filter((e) => !beforeIds.has(e.id)).map((e) => ({ id: e.id, changes: e.changes, services: e.services.map((s) => s.name) })),
    unsolved: ids(collisions).filter((id) => exhausted.has(id)),
    unsolvedExposures: ids(exposures).filter((id) => exhausted.has(id)),
    untried: ids([...collisions, ...exposures]).filter((id) => !exhausted.has(id)),
    searchLimited,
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
  resolveStructure,
  minimizeSets,
  combinations,
  cutSets,
  isUp,
  leafCis,
  singlePoints,
  minimalCut,
  compileServices,
  minimalSubsets,
  minimalCovers,
  changeEnd,
  analyze,
  clipEvent,
  splitExposure,
  proposeReslot,
  safeTransition,
  suggestGroups,
  singlePointsOfFailure,
};
