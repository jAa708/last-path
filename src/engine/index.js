'use strict';
// Last Path engine. Pure functions with no Forge imports, so it runs in the Forge backend and under `node --test`.
//
// Service structure grammar (a reliability block diagram):
//   'ci:<id>'                          a configuration item (leaf); it is down while a change works on it
//   'grp:<id>'                         a reference to a shared redundancy group in topology.groups
//   { all: [node, ...] }               series: every child must be up
//   { k, of: [node, ...] }             redundancy: at least k of the children must be up (k-of-n)
//
// Verdicts are exact: in every time slice the engine evaluates the structure directly (no truncated cut-set list),
// then explains each outage with a minimal cut set and the minimal sets of changes that cause it.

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

// The sets of changes that cause a monotone condition `pred` (true for a set implies true for every superset).
// Small sets: every minimal subset, exactly. Large sets (busy windows): every single cause exactly, then minimal joint
// causes found by greedy reduction from several orders. The verdict itself (down or not, alone or joint) is always
// exact; only the list of alternative joint causes may be shorter on very busy windows.
const EXACT_LIMIT = 7;
function causeSets(items, predicate, checkBudget) {
  const pred = (subset) => {
    checkBudget?.();
    return predicate(subset);
  };
  if (items.length <= EXACT_LIMIT) {
    return { alternatives: minimalSubsets(items, pred, items.length), complete: true };
  }
  const sorted = [...items].sort((a, b) => a.key.localeCompare(b.key));
  const singles = sorted.filter((c) => pred([c])).map((c) => [c.key]);
  if (singles.length) return { alternatives: singles, complete: true };
  if (!pred(sorted)) return { alternatives: [], complete: true };
  const found = [];
  const orders = [sorted, [...sorted].reverse()];
  for (let r = 1; r < Math.min(sorted.length, 6); r += 1) orders.push([...sorted.slice(r), ...sorted.slice(0, r)]);
  for (const order of orders) {
    let current = [...order];
    for (const c of order) {
      const trial = current.filter((x) => x !== c);
      if (pred(trial)) current = trial;
    }
    // Use the same ordering as minimalSubsets when exact and reduced slices share an alternative.
    const keys = current.map((c) => c.key).sort((a, b) => a.localeCompare(b));
    if (!found.some((f) => f.join(',') === keys.join(','))) found.push(keys);
  }
  return { alternatives: found, complete: false };
}

// Kept for callers and tests: minimal subsets of `candidates` whose CIs cover every CI in `target`.
function minimalCovers(target, candidates) {
  const relevant = candidates.filter((c) => c.cis.some((ci) => target.includes(ci)));
  return minimalSubsets(relevant, (combo) => {
    const hit = new Set(combo.flatMap((c) => c.cis));
    return target.every((ci) => hit.has(ci));
  }, target.length);
}

function changeEnd(c, bufferMin) { return c.end + (bufferMin || 0) * MINUTE; }
const cisOf = (combo, svcCis) => new Set(combo.flatMap((c) => c.cis.filter((ci) => svcCis.has(ci))));

// Per-event amounts are useful to explain each cause, but two planned jobs can take the same service down
// at the same time. Charge the union of its actual intervals, rounding only after adding all service costs.
function downtimeCost(outages, checkBudget) {
  const byService = new Map();
  for (const event of outages) {
    for (const svc of event.services) {
      checkBudget?.();
      if (!byService.has(svc.id)) byService.set(svc.id, { rate: svc.costPerHour, intervals: [] });
      byService.get(svc.id).intervals.push(...svc.intervals);
    }
  }
  let cost = 0;
  for (const { rate, intervals } of byService.values()) {
    let coveredUntil = -Infinity;
    let duration = 0;
    for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
      checkBudget?.();
      duration += Math.max(0, end - Math.max(start, coveredUntil));
      coveredUntil = Math.max(coveredUntil, end);
    }
    cost += rate * duration / (60 * MINUTE);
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

// Main analysis. changes: [{ key, summary, start, end, cis: [ciId] }] with epoch-ms times.
// Per service and time slice (changes plus rollback buffer):
//   - service down and some single change causes it      -> 'alone'     (a planned outage)
//   - service down and only a combination of changes does -> 'collision' (red: the case Last Path exists for)
//   - service up but a combination of changes leaves a new single point of failure -> 'exposure' (amber)
// Callers running many analyses may supply a budget check that throws to abandon an unfinished result.
// Without that callback this remains an exact, clock-independent analysis. Only whatIf needs the original
// time slices with their causes and exposed CIs, so ordinary calls do not retain them.
function analyze({ topology, changes, bufferMin = 30, services: compiled, now = null, checkBudget, includeSlices = false }) {
  const services = compiled || compileServices(topology, checkBudget);
  const list = (changes || []).filter((c) => c && Array.isArray(c.cis) && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
  const points = [...new Set(list.flatMap((c) => [c.start, changeEnd(c, bufferMin)]))].sort((a, b) => a - b);
  const events = new Map();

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
    if (includeSlices) {
      if (!s.slices) s.slices = [];
      for (const part of slices) {
        s.slices.push({ start: part.t0, end: part.t1, alternatives: part.alternatives, singlePoints: part.singlePoints });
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
        const { alternatives, complete } = causeSets(touching, (combo) => !isUp(svc.structure, cisOf(combo, svc.cis)), checkBudget);
        const singles = alternatives.filter((cv) => cv.length === 1);
        if (singles.length) {
          for (const [k] of singles) {
            const ch = touching.find((c) => c.key === k);
            const cut = minimalCut(svc.structure, cisOf([ch], svc.cis), checkBudget);
            slices.push({ type: 'alone', svc, t0, t1, members: [k], alternatives: [[k]], complete, cut, singlePoints: [] });
          }
        } else {
          const members = [...new Set(alternatives.flat())].sort();
          const memberSet = touching.filter((c) => members.includes(c.key));
          const cut = minimalCut(svc.structure, cisOf(memberSet, svc.cis), checkBudget);
          slices.push({ type: 'collision', svc, t0, t1, members, alternatives, complete, cut, singlePoints: [] });
        }
      } else {
        // Amber: a CI that was not a single point of failure becomes one, and only a combination of changes causes it.
        const nowSpof = singlePoints(svc.structure, svc.cis, downAll, checkBudget).filter((c) => !svc.baselineSpof.has(c));
        for (const spof of nowSpof) {
          const { alternatives, complete } = causeSets(touching, (combo) => {
            const d = cisOf(combo, svc.cis); d.add(spof);
            return !isUp(svc.structure, d);
          }, checkBudget);
          if (alternatives.length && alternatives.every((cv) => cv.length >= 2)) {
            const members = [...new Set(alternatives.flat())].sort();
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
    const related = prev && (s.type === 'collision' || s.members.some((m) => prev.members.includes(m)));
    if (sameStream && related && (s.type !== 'alone' || prev.members[0] === s.members[0])) {
      prev.t1 = Math.max(prev.t1, s.t1);
      prev.members = [...new Set([...prev.members, ...s.members])].sort();
      addAlternatives(prev.alternatives, s.alternatives);
      if (!s.complete) prev.complete = false;
      if (includeSlices) prev.slices.push(s);
      if (s.cut.length && !prev.cuts.some((x) => x.join('|') === s.cut.join('|'))) prev.cuts.push(s.cut);
      for (const p of s.singlePoints) if (!prev.singlePoints.includes(p)) prev.singlePoints.push(p);
    } else {
      const segment = { ...s, members: [...s.members], alternatives: [...s.alternatives], cuts: s.cut.length ? [s.cut] : [], singlePoints: [...s.singlePoints] };
      if (includeSlices) segment.slices = [s];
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
    const costAtRisk = services.reduce((acc, s) => acc + (s.costPerHour * s.minutes) / 60, 0);
    const usersAffected = services.reduce((acc, s) => acc + s.users, 0);
    const past = now != null && ev.end <= now;
    return { ...ev, services, ...eventCauses(services), costAtRisk: Math.round(costAtRisk), usersAffected, past, id: `${ev.type}:${ev.changes.join('+')}` };
  };
  const all = [...events.values()].map(finish);
  const collisions = all.filter((e) => e.type === 'collision').sort((a, b) => b.costAtRisk - a.costAtRisk);
  const alone = all.filter((e) => e.type === 'alone').sort((a, b) => b.costAtRisk - a.costAtRisk);
  // An exposure whose changes all belong to a collision on the same service is the run-up (or the tail) of that
  // outage: the same changes, minutes before or after it. Those minutes are kept, exactly, in `runUps` (each one
  // names the collisions it belongs to), so a screen can show them inside the outage card instead of as a second
  // warning. Moving one change of the collision turns a run-up back into an ordinary exposure.
  const runUps = [];
  const exposures = [];
  const sumUsers = (list) => list.reduce((a, s) => a + s.users, 0);
  for (const e of all.filter((x) => x.type === 'exposure')) {
    const keep = [];
    const folded = [];
    const owners = new Set();
    for (const s of e.services) {
      checkBudget?.();
      const matches = collisions.filter((c) => e.changes.every((k) => c.changes.includes(k)) && c.services.some((cs) => cs.id === s.id));
      if (matches.length) {
        folded.push(s);
        for (const c of matches) owners.add(c.id);
      } else keep.push(s);
    }
    if (keep.length) exposures.push(keep.length === e.services.length ? e : { ...e, services: keep, ...eventCauses(keep), usersAffected: sumUsers(keep) });
    if (folded.length) {
      runUps.push({
        ...e, type: 'runup', id: `runup:${e.changes.join('+')}`, services: folded, ...eventCauses(folded),
        usersAffected: sumUsers(folded), of: [...owners].sort(),
      });
    }
  }
  exposures.sort((a, b) => b.usersAffected - a.usersAffected);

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
        if (shared.length) naive.push({ changes: [x.key, y.key].sort(), services: shared });
      }
    }
  }

  // Does a plain calendar warn about this finding at all? Only if two of its changes overlap in planned time. A
  // collision that exists only through the rollback buffer is invisible to it.
  const naiveKeys = new Set(naive.map((n) => n.changes.join('|')));
  const calendarSees = (ev) => ev.changes.some((a, i) => ev.changes.slice(i + 1).some((b) => naiveKeys.has([a, b].sort().join('|'))));
  for (const ev of [...collisions, ...exposures]) ev.calendarFlags = calendarSees(ev);

  const perChange = {};
  for (const c of list) perChange[c.key] = { key: c.key, status: 'green', collisions: [], alone: [], exposures: [], partners: [] };
  const rank = { green: 0, amber: 1, planned: 2, red: 3 };
  const mark = (arr, field, status) => {
    for (const ev of arr) {
      checkBudget?.();
      if (ev.past) continue;
      for (const k of ev.changes) {
        const pc = perChange[k];
        if (!pc) continue;
        pc[field].push(ev.id);
        for (const o of ev.changes) if (o !== k && !pc.partners.includes(o)) pc.partners.push(o);
        if (rank[status] > rank[pc.status]) pc.status = status;
      }
    }
  };
  mark(exposures, 'exposures', 'amber');
  mark(alone, 'alone', 'planned');
  mark(collisions, 'collisions', 'red');

  const liveCollisions = collisions.filter((e) => !e.past);
  const liveAlone = alone.filter((e) => !e.past);
  return {
    collisions, alone, exposures, runUps, naive, naiveCount: naive.length, perChange,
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

// Greedy re-slot: move one change at a time into an allowed maintenance slot, never into a freeze, never a change
// that has started (or starts within the lead time), and never creating a new outage for the moved change. Each step
// takes the move that removes the most outage cost with the least delay; collisions with no improving move are
// skipped, not treated as the end of the search.
function proposeReslot({ topology, changes, windows, bufferMin = 30, now = 0, slotMin = 30, maxMoves = 12, leadMin = 30, maxTrials = 48, budgetMs = 15000 }) {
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
  const buffer = bufferMin * MINUTE;
  let working = changes;
  let services;
  let before;
  let current;
  const moves = [];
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

  // Merge the two directions of each window's grid in increasing distance from the original start.
  // Keeping only the next slot in each direction avoids constructing and sorting years of slots up front.
  function* candidates(target) {
    const cursors = [];
    for (const key of target.changes) {
      checkBudget();
      const ch = working.find((c) => c.key === key);
      if (!ch || ch.locked || ch.start <= earliest) continue;
      const dur = ch.end - ch.start;
      for (const window of maint) {
        checkBudget();
        const first = window.start + Math.max(0, Math.ceil((earliest - window.start) / slot)) * slot;
        const last = first + Math.floor((window.end - dur - buffer - first) / slot) * slot;
        if (last < first) continue;
        const offset = (ch.start - first) / slot;
        const left = Math.min(last, first + (Math.ceil(offset) - 1) * slot);
        const right = Math.max(first, first + (Math.floor(offset) + 1) * slot);
        const job = { key, dur, window, origin: ch.start };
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
      const { key, t, dur, window, step, limit } = cursor;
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
    let best = null;
    let trials = 0;
    for (const cand of candidates(target)) {
      if (trials >= maxTrials) {
        searchLimited = true;
        limited.add(target.id);
        break;
      }
      const trial = working.map((c) => (c.key === cand.key ? { ...c, start: cand.t, end: cand.t + cand.dur } : c));
      const res = evaluate(trial);
      checkBudget();
      trials += 1;
      const resLive = live(res);
      const resExp = liveExposures(res);
      const newOutage = resLive.some((c) => !curLive.some((o) => o.id === c.id));
      if (phase === 'outage') {
        if (resLive.some((c) => c.changes.includes(cand.key) && !curLive.some((o) => o.id === c.id))) continue;
      } else if (resLive.length > curLive.length || newOutage || resExp.length >= curExp.length) continue;
      const sc = score(res);
      if (!better(sc, currentScore)) continue;
      // For equal outage count and cost, prefer a destination that gets the moved job out of the outage.
      // Otherwise shortening a collision can hide an exposure as a run-up and block the next move.
      const stillInOutage = phase === 'outage' && resLive.some((ev) => ev.changes.includes(cand.key));
      const rank = [sc[0], sc[1], Number(stillInOutage), sc[2], cand.delay];
      const c = { key: cand.key, to: cand.t, rank, res, window: cand.window };
      const targetGone = !(phase === 'outage' ? resLive : resExp).some((x) => x.id === target.id);
      if (targetGone && !newOutage && !resExp.some((e) => !curExp.some((o) => o.id === e.id))) return c;
      if (!best || better(rank, best.rank)) best = c;
    }
    return best;
  };

  const commit = (best, target, kind) => {
    const ch = working.find((c) => c.key === best.key);
    const svcNames = target.services.map((s) => s.name).join(', ');
    const prev = moves.find((m) => m.key === best.key);
    const to = { start: best.to, end: best.to + (ch.end - ch.start) };
    const reason = kind === 'outage'
      ? `${target.changes.join(' + ')} together take down ${svcNames}; moving ${best.key} removes the overlap.`
      : `${target.changes.join(' + ')} together leave ${svcNames} without redundancy; moving ${best.key} restores it.`;
    if (prev) { prev.to = to; prev.window = best.window.name; prev.reason = `${prev.reason} ${reason}`; } else {
      moves.push({ key: best.key, summary: ch.summary, kind, from: { start: ch.start, end: ch.end }, to, window: best.window.name, resolves: target.id, reason, cis: [...ch.cis] });
    }
    working = working.map((c) => (c.key === best.key ? { ...c, start: to.start, end: to.end } : c));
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
  analyze,
  proposeReslot,
  suggestGroups,
  singlePointsOfFailure,
};
