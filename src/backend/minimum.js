// Explain an assumption without changing the service map or its verdicts.
// Reuse the engine's choice of simultaneous items in a rolling batch.
import * as engine from '../engine/index.js';
import { numberQuestions } from './numbers.js';

const message = (group) => `${group.name || group.id} does not say how many members must stay up. This answer assumes 1 of ${group.of.length} is enough. Set the minimum in Last Path setup > Service map.`;

// A group requiring n-1 members would fail exactly when two are down.
function twoDown(group, work, others, witness) {
  const two = { k: group.of.length - 1, of: group.of };
  const cis = engine.leafCis(group);
  // We already know the work takes a member of this flat group down.
  // A booking for that same item must neither hide it nor count it twice.
  if (group.of.every((member) => typeof member === 'string')) return witness({ structure: two, cis });

  // A nested member may already be down because of an unrelated item.
  // Keep only branches this work can affect, even on a re-check.
  const fixed = new Set(others.filter((job) => !job.rolling).flatMap((job) => job.cis));
  for (const id of work.cis) fixed.delete(id);
  const touched = group.of.filter((member) => {
    const items = engine.leafCis(member);
    return work.cis.some((id) => items.has(id)) && engine.isUp(member, fixed);
  });
  if (!touched.length) return false;
  // Two members must fail in the same phase, including one we touch.
  return witness({ structure: { k: 1, of: [two, { all: touched }] }, cis });
}

export function minimumWarnings({ topology, settings, changes }, work, now, services, checkBudget) {
  const assumed = new Set((topology.groups || []).filter((g) => g.kAssumed && g.of.length >= 2).map((g) => g.id));
  if (!assumed.size) return [];
  const from = Math.max(now, work.start);
  const end = (c) => engine.changeEnd(c, settings.bufferMin);
  const until = end(work);
  const warnings = new Map();
  const budget = engine.rollingBudget(1200);
  const limited = Symbol('minimum check incomplete');
  function check() {
    checkBudget?.();
    if (budget.expired()) throw limited;
  }
  try {
    for (const service of services ?? engine.compileServices(topology, check)) {
      check();
      if (!work.cis.some((ci) => service.cis.has(ci))) continue;
      // Follow the actual group references. Another service can use the
      // very same items with a different, confirmed minimum.
      const groups = new Map();
      function visit(node) {
        if (typeof node === 'string') return;
        if (assumed.has(node.id) && !warnings.has(node.id)) {
          const items = engine.leafCis(node);
          if (work.cis.some((ci) => items.has(ci))) groups.set(node.id, node);
        }
        for (const child of node.of || node.all) visit(child);
      }
      visit(service.structure);
      if (!groups.size) continue;
      // Include other branches of this service. A separate outage may
      // end while the two members are still down. Ends are exclusive.
      const peers = changes.filter((c) => c.start < until && end(c) > from && c.cis.some((ci) => service.cis.has(ci)));
      const points = new Set([from, ...peers.flatMap((c) => [c.start, end(c)])]);
      for (const at of points) {
        if (at < from || at >= until || !groups.size) continue;
        check();
        const others = peers.filter((c) => c.start <= at && end(c) > at);
        const active = [...others, work];
        const witness = (target) => {
          const match = engine.failureWitness(target, active, check, null, budget);
          if (match?.rollingFallback) throw limited;
          return !!match;
        };
        if (witness(service)) continue;
        for (const [id, group] of groups) {
          if (!twoDown(group, work, others, witness)) continue;
          warnings.set(id, message(group));
          groups.delete(id);
        }
      }
    }
  } catch (error) {
    if (error !== limited) throw error;
    warnings.set(limited, 'The check for missing group minimums reached its time limit. Confirm the minimums in Last Path setup.');
  }
  return [...warnings.values()];
}

// The first check asks about the proposed work alone. The second also
// covers live overlaps and branches of nested groups.
export function assumedMinimums(state, now, services, checkBudget) {
  if (!state.topology.groups?.some((group) => group.kAssumed)) return () => [];
  const checks = numberQuestions(state.topology, []);
  return (work) => {
    const solo = checks(work, [], Infinity).filter((n) => n.assumed);
    const overlaps = minimumWarnings({ ...state, changes: state.changes.filter((row) => (row.id ?? row.key) !== (work.id ?? work.key)) },
      work, now, services, checkBudget).filter((text) => !solo.some((n) => text.startsWith(`${n.groupName} does not say how many`)));
    return [...solo.map(({ text }) => ({ text, atMinimum: true })),
      ...overlaps.map((text) => ({ text, atMinimum: false }))];
  };
}
