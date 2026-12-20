'use strict';
// Last Path engine. Pure functions with no Forge imports, so it runs in the Forge backend and under `node --test`.
//
// Service structure grammar (a reliability block diagram):
//   'ci:<id>'                          a configuration item (leaf); it is down while a change works on it
//   'grp:<id>'                         a reference to a shared redundancy group in topology.groups
//   { all: [node, ...] }               series: every child must be up
//   { k, of: [node, ...] }             redundancy: at least k of the children must be up (k-of-n)
//
// A minimal cut set is a smallest set of CIs whose simultaneous outage takes the service down.
// A collision is a set of changes that together cover a cut set while no single one of them does.

const MAX_ORDER = 3;
const MINUTE = 60 * 1000;

function isCi(node) { return typeof node === 'string' && node.startsWith('ci:'); }
function isGrp(node) { return typeof node === 'string' && node.startsWith('grp:'); }

// Replace 'grp:<id>' references with the group definition, guarding against cycles.
function resolveStructure(node, groupsById, seen = new Set()) {
  if (isCi(node)) return node;
  if (isGrp(node)) {
    const id = node.slice(4);
    const g = groupsById[id];
    if (!g) throw new Error(`Unknown group: ${id}`);
    if (seen.has(id)) throw new Error(`Group cycle at: ${id}`);
    const next = new Set(seen); next.add(id);
    return { id: g.id, name: g.name, k: g.k, of: g.of.map((ch) => resolveStructure(ch, groupsById, next)) };
  }
  if (node && Array.isArray(node.all)) return { all: node.all.map((ch) => resolveStructure(ch, groupsById, seen)) };
  if (node && Array.isArray(node.of)) {
    return { id: node.id, name: node.name, k: node.k, of: node.of.map((ch) => resolveStructure(ch, groupsById, seen)) };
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

// Minimal cut sets of a resolved structure, up to maxOrder CIs each.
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

// Direct evaluation: is the service up when the CIs in `down` are out? Used to cross-check cut sets.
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
  const byId = {};
  for (const g of topology.groups || []) byId[g.id] = g;
  return byId;
}

// Resolve every service once: structure, cut sets and the CIs it depends on.
function compileServices(topology) {
  const byId = groupsIndex(topology);
  return (topology.services || []).map((s) => {
    const structure = resolveStructure(s.structure, byId);
    return {
      id: s.id,
      name: s.name,
      users: s.users || 0,
      costPerHour: s.costPerHour || 0,
      structure,
      cuts: cutSets(structure),
      cis: leafCis(structure),
    };
  });
}

// All minimal subsets of `candidates` (changes) whose CIs cover every CI in `target`.
function minimalCovers(target, candidates) {
  const relevant = candidates
    .map((c) => ({ key: c.key, hit: c.cis.filter((ci) => target.includes(ci)) }))
    .filter((c) => c.hit.length > 0)
    .sort((a, b) => a.key.localeCompare(b.key));
  const covers = [];
  for (let size = 1; size <= Math.min(target.length, relevant.length); size += 1) {
    for (const combo of combinations(relevant, size)) {
      const keys = combo.map((c) => c.key);
      if (covers.some((cv) => cv.every((k) => keys.includes(k)))) continue;
      const hit = new Set(combo.flatMap((c) => c.hit));
      if (target.every((ci) => hit.has(ci))) covers.push(keys);
    }
  }
  return covers;
}

function changeEnd(c, bufferMin) { return c.end + (bufferMin || 0) * MINUTE; }

// Main analysis. changes: [{ key, summary, start, end, cis: [ciId] }] with epoch-ms times.
// Returns collisions (red: jointly take a service down), alone (one change takes a service down: a planned outage),
// exposures (amber: jointly remove all redundancy, service still up), the calendar's naive overlap count, and
// a per-change verdict.
function analyze({ topology, changes, bufferMin = 30, services: compiled }) {
  const services = compiled || compileServices(topology);
  const list = (changes || []).filter((c) => c && Array.isArray(c.cis) && c.end > c.start);
  const points = [...new Set(list.flatMap((c) => [c.start, changeEnd(c, bufferMin)]))].sort((a, b) => a - b);
  const events = new Map();

  const record = (type, svc, cover, cut, t0, t1) => {
    const key = `${type}|${cover.join(',')}`;
    let ev = events.get(key);
    if (!ev) {
      ev = { type, changes: cover, start: t0, end: t1, services: {} };
      events.set(key, ev);
    }
    ev.start = Math.min(ev.start, t0);
    ev.end = Math.max(ev.end, t1);
    let s = ev.services[svc.id];
    if (!s) {
      s = { id: svc.id, name: svc.name, users: svc.users, costPerHour: svc.costPerHour, minutes: 0, cutSets: [], intervals: [] };
      ev.services[svc.id] = s;
    }
    const last = s.intervals[s.intervals.length - 1];
    if (!last || last[1] < t0) { s.intervals.push([t0, t1]); s.minutes += (t1 - t0) / MINUTE; } else if (last[1] < t1) { s.minutes += (t1 - last[1]) / MINUTE; last[1] = t1; }
    const ck = cut.join('|');
    if (!s.cutSets.some((x) => x.join('|') === ck)) s.cutSets.push(cut);
  };

  for (let i = 0; i < points.length - 1; i += 1) {
    const t0 = points[i];
    const t1 = points[i + 1];
    const active = list.filter((c) => c.start <= t0 && changeEnd(c, bufferMin) >= t1);
    if (!active.length) continue;
    const down = new Set(active.flatMap((c) => c.cis));
    for (const svc of services) {
      const up = isUp(svc.structure, down);
      for (const cut of svc.cuts) {
        if (!cut.length) continue;
        const missing = cut.filter((ci) => !down.has(ci));
        if (missing.length === 0) {
          for (const cover of minimalCovers(cut, active)) record(cover.length === 1 ? 'alone' : 'collision', svc, cover, cut, t0, t1);
        } else if (missing.length === 1 && cut.length >= 2 && up) {
          const downPart = cut.filter((ci) => down.has(ci));
          for (const cover of minimalCovers(downPart, active)) {
            if (cover.length >= 2) record('exposure', svc, cover, cut, t0, t1);
          }
        }
      }
    }
  }

  const finish = (ev) => {
    const services = Object.values(ev.services).sort((a, b) => b.costPerHour * b.minutes - a.costPerHour * a.minutes);
    const costAtRisk = services.reduce((acc, s) => acc + (s.costPerHour * s.minutes) / 60, 0);
    const usersAffected = services.reduce((acc, s) => acc + s.users, 0);
    return { ...ev, services, costAtRisk: Math.round(costAtRisk), usersAffected, id: `${ev.type}:${ev.changes.join('+')}` };
  };
  const all = [...events.values()].map(finish);
  const collisions = all.filter((e) => e.type === 'collision').sort((a, b) => b.costAtRisk - a.costAtRisk);
  const alone = all.filter((e) => e.type === 'alone').sort((a, b) => b.costAtRisk - a.costAtRisk);
  // An exposure whose changes are part of a collision on the same service adds nothing: drop it.
  const exposures = all
    .filter((e) => e.type === 'exposure')
    .filter((e) => !collisions.some((c) => e.changes.every((k) => c.changes.includes(k))
      && e.services.some((s) => c.services.some((cs) => cs.id === s.id))))
    .sort((a, b) => b.usersAffected - a.usersAffected);

  // What a plain change calendar flags: pairs of changes that overlap in time and touch a common service.
  const svcOf = (c) => services.filter((s) => c.cis.some((ci) => s.cis.has(ci))).map((s) => s.id);
  const naive = [];
  for (let a = 0; a < list.length; a += 1) {
    for (let b = a + 1; b < list.length; b += 1) {
      const x = list[a];
      const y = list[b];
      if (x.start < y.end && y.start < x.end) {
        const shared = svcOf(x).filter((s) => svcOf(y).includes(s));
        if (shared.length) naive.push({ changes: [x.key, y.key].sort(), services: shared });
      }
    }
  }

  const perChange = {};
  for (const c of list) perChange[c.key] = { key: c.key, status: 'green', collisions: [], alone: [], exposures: [], partners: [] };
  const mark = (arr, field, status) => {
    for (const ev of arr) {
      for (const k of ev.changes) {
        const pc = perChange[k];
        if (!pc) continue;
        pc[field].push(ev.id);
        for (const o of ev.changes) if (o !== k && !pc.partners.includes(o)) pc.partners.push(o);
        const rank = { green: 0, amber: 1, planned: 2, red: 3 };
        if (rank[status] > rank[pc.status]) pc.status = status;
      }
    }
  };
  mark(exposures, 'exposures', 'amber');
  mark(alone, 'alone', 'planned');
  mark(collisions, 'collisions', 'red');

  return { collisions, alone, exposures, naive, naiveCount: naive.length, perChange };
}

function overlaps(a0, a1, b0, b1) { return a0 < b1 && b0 < a1; }

// Greedy re-slot: move one change at a time (the move that removes the most outage cost with the least delay)
// into an allowed maintenance slot, until no collision remains or no move helps.
function proposeReslot({ topology, changes, windows, bufferMin = 30, now = 0, slotMin = 30, maxMoves = 6 }) {
  const services = compileServices(topology);
  const maint = (windows || []).filter((w) => w.type !== 'freeze' && w.end > now).sort((a, b) => a.start - b.start);
  const freezes = (windows || []).filter((w) => w.type === 'freeze');
  let working = changes.map((c) => ({ ...c, cis: [...c.cis] }));
  const score = (res) => [res.collisions.length, res.collisions.reduce((a, c) => a + c.costAtRisk, 0), res.exposures.length];
  const better = (a, b) => { for (let i = 0; i < a.length; i += 1) { if (a[i] !== b[i]) return a[i] < b[i]; } return false; };
  const before = analyze({ topology, changes: working, bufferMin, services });
  let current = before;
  const moves = [];
  while (current.collisions.length && moves.length < maxMoves) {
    const target = current.collisions[0];
    let best = null;
    for (const key of target.changes) {
      const ch = working.find((c) => c.key === key);
      if (!ch || ch.locked) continue;
      const dur = ch.end - ch.start;
      for (const w of maint) {
        for (let t = Math.max(w.start, now); t + dur + bufferMin * MINUTE <= w.end; t += slotMin * MINUTE) {
          if (t === ch.start) continue;
          if (freezes.some((f) => overlaps(t, t + dur, f.start, f.end))) continue;
          const trial = working.map((c) => (c.key === key ? { ...c, start: t, end: t + dur } : c));
          const res = analyze({ topology, changes: trial, bufferMin, services });
          const sc = score(res);
          const delay = Math.abs(t - ch.start);
          const cand = { key, to: t, sc, delay, res, window: w };
          if (!best || better(sc, best.sc) || (sc.join() === best.sc.join() && delay < best.delay)) best = cand;
        }
      }
    }
    if (!best || !better(best.sc, score(current))) break;
    const ch = working.find((c) => c.key === best.key);
    const svcNames = target.services.map((s) => s.name).join(', ');
    moves.push({
      key: best.key,
      summary: ch.summary,
      from: { start: ch.start, end: ch.end },
      to: { start: best.to, end: best.to + (ch.end - ch.start) },
      window: best.window.name,
      resolves: target.id,
      reason: `${target.changes.join(' + ')} together take down ${svcNames}; moving ${best.key} removes the overlap.`,
    });
    working = working.map((c) => (c.key === best.key ? { ...c, start: best.to, end: best.to + (c.end - c.start) } : c));
    current = best.res;
  }
  return {
    moves,
    before: { collisions: before.collisions.length, exposures: before.exposures.length, costAtRisk: before.collisions.reduce((a, c) => a + c.costAtRisk, 0) },
    after: { collisions: current.collisions.length, exposures: current.exposures.length, costAtRisk: current.collisions.reduce((a, c) => a + c.costAtRisk, 0) },
  };
}

// Redundancy groups suggested from naming: CIs that differ only by a trailing number or letter (db-node-1, db-node-2).
function suggestGroups(cis, existingGroups = []) {
  const taken = new Set(existingGroups.flatMap((g) => g.of.filter(isCi).map((x) => x.slice(3))));
  const buckets = {};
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

module.exports = {
  MAX_ORDER,
  resolveStructure,
  minimizeSets,
  combinations,
  cutSets,
  isUp,
  leafCis,
  compileServices,
  minimalCovers,
  analyze,
  proposeReslot,
  suggestGroups,
};
