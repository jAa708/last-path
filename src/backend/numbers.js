// The minimums a verdict rests on. Pure functions: nothing here reads or writes storage.
import * as engine from '../engine/index.js';

// Groups that this work alone leaves with exactly as many members as the map asks for. The answer rests on that number.
// If the map never stated it, a person has to look first. If it is stated but its owner never confirmed it, say so.
// A real team had an incident over one it had not asked about: docs/gitlab-look-back/REPORT.md.
export function numbersToConfirm(topology, work, confirmed, warned = [], limit = 3) {
  return numberQuestions(topology, confirmed)(work, warned, limit);
}

// Compile lazily and reuse groups when the board checks a whole schedule.
export function numberQuestions(topology, confirmed) {
  const known = new Set(confirmed.map((f) => f.groupId));
  const groups = Object.fromEntries((topology.groups || []).map((g) => [g.id, g]));
  let indexed;
  return (work, warned = [], limit = 3) => {
    indexed ??= (topology.groups || []).flatMap((group) => {
      const assumed = group.kAssumed === true;
      if (!assumed && known.has(group.id)) return [];
      const node = engine.resolveStructure(`grp:${group.id}`, groups);
      return [{ group, assumed, node, cis: engine.leafCis(node) }];
    });
    const down = new Set(work.cis);
    const batch = work.rolling === false || !(work.rolling || work.batchSize)
      ? Infinity : Math.max(1, Number(work.batchSize) || 1);
    const found = [];
    for (const { group, assumed, node, cis } of indexed) {
      if (!work.cis.some((id) => cis.has(id))) continue;
      const size = node.of.length;
      const hit = node.of.filter((member) => !engine.isUp(member, down)).length;
      const left = size - Math.min(hit, batch);
      const name = group.name || group.id;
      if (!hit || left !== node.k || warned.some((text) => text?.includes(`${name} does not say how many`))) continue;
      found.push({ assumed, groupId: group.id, groupName: name, k: node.k, n: size,
        text: `${name} would be left with ${left} of ${size}${assumed ? `. The map does not say how many must stay up. Ask its owner if ${left} can carry the load.`
          : ', which the map says is enough. Nobody has confirmed that number with its owner.'}` });
      if (found.length === limit) break;
    }
    return found;
  };
}
