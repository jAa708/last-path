// Data for the interactive path view on the board: how each service is built, which changes close which items and
// when, and what the engine found. The drawing decides nothing: every outage, planned outage and lost spare
// comes from the same engine as the board, and the client only clips it to one maintenance window.
import engine from '../engine/index.js';
import * as store from './store.js';
import { batchName, groupHiddenChanges } from './work.js';
import * as svc from './service.js';
import { schedulingWindows } from './windows.js';

const MAX_SERVICES = 40;
const MAX_WINDOWS = 12;
const MAX_CHANGES = 600;
const MIN = 60_000;
const KINDS = [['collisions', 'down'], ['coveredCollisions', 'planned'], ['alone', 'planned'], ['exposures', 'spare'], ['runUps', 'spare']];
const WEIGHT = { down: 0, maybe: 1, spare: 2, planned: 3 };
const HIDDEN = 'a change you cannot see';

const isCi = (node) => typeof node === 'string' && node.startsWith('ci:');
const compact = (node) => (isCi(node) ? node.slice(3)
  : Array.isArray(node.all) ? { all: node.all.map(compact) } : { k: node.k, of: node.of.map(compact) });

// Series parts become one gate after another. A bare item is a gate with a single lane: it never had a spare.
export function describeService(service, topology) {
  const groups = Object.fromEntries((topology.groups || []).map((g) => [g.id, g]));
  const names = Object.fromEntries((topology.cis || []).map((c) => [c.id, c.name || c.id]));
  const label = (node) => [...engine.leafCis(node)].map((id) => names[id] || id).join(' + ');
  const parts = [];
  const flatten = (node) => { if (Array.isArray(node?.all)) node.all.forEach(flatten); else parts.push(node); };
  flatten(engine.resolveStructure(service.structure, groups));
  return {
    id: service.id, name: service.name, users: service.users || 0,
    gates: parts.map((node, i) => (isCi(node)
      ? { id: node, name: names[node.slice(3)] || node.slice(3), k: 1, single: true, lanes: [{ name: label(node), node: compact(node) }] }
      : { id: node.id || `part-${i}`, name: node.name || `${node.k} of ${node.of.length}`, k: node.k,
        lanes: node.of.map((m) => ({ name: label(m), node: compact(m) })) })),
  };
}

// One reading of a schedule: the rows that close items, and what the engine says each service goes through.
export function scenario({ topology, settings }, rows, vis, now, movedIds = new Set()) {
  const result = engine.analyze({ ...svc.pricing(settings), rollingBudgetMs: 1200, topology, bufferMin: settings.bufferMin, now,
    changes: rows.map((c) => ({ ...c, key: c.id })), includeSlices: true });
  const byId = Object.fromEntries(rows.map((c) => [c.id, c]));
  const nameOf = (id) => (byId[id] && svc.display(byId[id], vis).key) || HIDDEN;
  const findings = [];
  for (const [bucket, kind] of KINDS) {
    for (const ev of result[bucket] || []) {
      if (ev.past) continue;
      for (const s of ev.services) {
        const sets = (s.alternatives?.length ? s.alternatives : [ev.changes]).slice(0, 4).map((list) => groupHiddenChanges(list.map(nameOf), HIDDEN));
        for (const [start, end] of s.intervals || []) {
          if (end <= now) continue;
          findings.push({ service: s.id, kind: kind === 'down' && (s.unfixed || ev.unfixed) ? 'maybe' : kind, start, end, changes: sets });
        }
      }
    }
  }
  const upcoming = rows.filter((c) => !svc.completedAt(c, now)).sort((a, b) => a.start - b.start);
  const changes = upcoming.slice(0, MAX_CHANGES).map((c) => {
    const d = svc.display(c, vis);
    const unfixed = engine.unfixedBooking(c);
    return {
      key: d.key, summary: d.summary, items: d.visible ? c.cis : [], start: c.start, end: c.end, until: engine.changeEnd(c, settings.bufferMin),
      ...(d.visible && (unfixed ? { soft: 'unfixed', minutes: c.downtimeMin }
        : c.rolling && c.cis.length > 1 ? { soft: 'rolling', note: batchName(c) } : {})),
      ...(d.visible && movedIds.has(c.id) ? { moved: true } : {}),
    };
  });
  return { changes, moreChanges: upcoming.length - changes.length, findings,
    totals: { outages: result.totals.collisions, noSpare: result.totals.exposures } };
}

export async function pathView({ accountId }, { planId, moveIds } = {}) {
  const state = svc.effective(await svc.keepDemoFresh(await svc.loadAll(), { persist: false }));
  const { topology, settings } = state;
  const now = Date.now();
  const tz = svc.safeZone(settings.tz);
  const vis = await svc.visibility(state.changes);
  const current = scenario(state, state.changes, vis, now);
  const scenarios = { now: current };
  if (typeof planId === 'string' && /^plan-[0-9a-f]{32}$/.test(planId)) {
    // A plan belongs to the person who asked for it, exactly like Apply. A plan for another schedule is not drawn.
    const plan = await store.getPlan(planId);
    if (plan && accountId && plan.by === accountId && plan.revision === state.revision) {
      // The drawing follows the moves still ticked on the board.
      const chosen = Array.isArray(moveIds) ? plan.moves.filter((m) => moveIds.includes(m.moveId)) : plan.moves;
      const to = new Map(chosen.map((m) => [m.id, m.to]));
      const rows = state.changes.map((c) => (to.has(c.id) ? { ...c, start: to.get(c.id).start, end: to.get(c.id).end } : c));
      scenarios.plan = scenario(state, rows, vis, now, new Set(to.keys()));
    }
  }
  const drawn = Object.values(scenarios).flatMap((s) => s.changes);
  const windows = schedulingWindows(state)
    .filter((w) => w.type !== 'freeze' && w.end > now && drawn.some((c) => c.start < w.end && c.until > w.start))
    .sort((a, b) => a.start - b.start).slice(0, MAX_WINDOWS)
    .map((w) => ({ id: w.id, name: w.name, start: w.start, end: w.end, label: svc.range(w.start, w.end, tz) }));
  const worst = new Map();
  for (const f of current.findings) worst.set(f.service, Math.min(worst.get(f.service) ?? 9, WEIGHT[f.kind]));
  const ordered = (topology.services || []).map((s, i) => [s, worst.get(s.id) ?? 9, i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  return { zone: tz, now, revision: state.revision, bufferMin: settings.bufferMin, windows,
    services: ordered.slice(0, MAX_SERVICES).map(([s]) => describeService(s, topology)),
    moreServices: Math.max(0, ordered.length - MAX_SERVICES), scenarios };
}
