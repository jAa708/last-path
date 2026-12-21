'use strict';

const assert = require('node:assert/strict');
const { engine } = require('./paths');
const { mulberry32 } = require(engine('generator.js'));
const { analyze } = require(engine('index.js'));

const REPS = 200;
const sizes = { small: [2, 3], broad: [2, 3, 4, 5], large: [4, 5] };
const shares = { none: 0, some: 0.25, high: 0.75 };
const settings = [];
for (const size of Object.keys(sizes)) {
  for (const sharing of Object.keys(shares)) {
    for (const rule of ['tight', 'mixed', 'loose']) {
      settings.push({ j: settings.length, size, sharing, rule, p: shares[sharing], sizes: sizes[size] });
    }
  }
}
const headline = settings.find(x => x.size === 'broad' && x.sharing === 'some' && x.rule === 'mixed');

function sample(h, j) {
  const next = mulberry32(91000000 + 100 * j + h);
  const a = Math.floor(next() * REPS);
  const b = Math.floor(next() * (REPS - 1));
  return [a, b < a ? b : b + 1];
}

function shuffle(list, next) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
}

// Generate the actual native topology (including the CI catalogue). The service
// index is local to this calendar. Its position in page.ids identifies the label.
function build(page, r, setting) {
  const seed = 20261221 + 8 * (REPS * page.h + r);
  const [depth, permute, share, size, threshold, slot, member] =
    Array.from({ length: 7 }, (_, stream) => mulberry32(seed + stream));
  const topology = { services: [], groups: [], cis: [] };
  const assignments = new Map();
  const positions = [[], [], []];
  const { groups, cis, services } = topology;
  let slots = 0, sharedSlots = 0;
  for (const id of page.ids) {
    const service = 's' + services.length;
    const all = [];
    services.push({ id: service, name: service, structure: { all } });
    const dependency = { all, groups: [] };
    assignments.set(id, dependency);
    const count = 1 + Math.floor(depth() * 3);
    slots += count;
    for (let pos = 0; pos < count; pos++) positions[pos].push(dependency);
  }

  for (const list of positions) {
    if (!list.length) continue;
    shuffle(list, permute);
    const blocks = Math.ceil(list.length / 8);
    const width = Math.floor(list.length / blocks);
    let offset = 0;
    for (let b = 0; b < blocks; b++) {
      const count = width + Number(b < list.length % blocks);
      const common = share() < setting.p && count > 1;
      if (common) sharedSlots += count;
      let group;
      for (let i = 0; i < count; i++) {
        // Always consume both draws, even when reusing a physical group.
        const n = setting.sizes[Math.floor(size() * setting.sizes.length)];
        const mixed = 1 + Math.floor(threshold() * (n - 1));
        if (!common || !i) {
          const k = setting.rule === 'mixed' ? mixed : setting.rule === 'tight' ? n - 1 : 1;
          const id = 'g' + groups.length;
          const of = [];
          for (let c = 0; c < n; c++) {
            const ci = 'm' + cis.length;
            cis.push({ id: ci, name: ci });
            of.push('ci:' + ci);
          }
          group = { id, name: id, k, of };
          groups.push(group);
        }
        const owner = list[offset++];
        owner.groups.push(group);
        owner.all.push('grp:' + group.id);
      }
    }
    assert.equal(offset, list.length);
  }

  // Draw per listed component, without resampling coincident member choices.
  const changes = page.jobs.map(({ key, start, end, ids }) => {
    const down = new Set();
    for (const id of ids) {
      const options = assignments.get(id).groups;
      const of = options[Math.floor(slot() * options.length)].of;
      down.add(of[Math.floor(member() * of.length)].slice(3));
    }
    assert.ok(down.size > 0 && down.size <= ids.length);
    return { key, start, end, cis: [...down] };
  });
  const input = { topology, changes, bufferMin: 0, now: null, includeSlices: true, planning: true };
  return { input, slots, sharedSlots };
}

// Unlike analyze().naive, these pairs require only a published time overlap.
// Use membership in an event, not multiplication or subtraction of case counts.
function measure(pairs, result) {
  assert.ok(!result.rollingFallback && !result.rollingTimedOut);
  const { collisions, exposures, alone, runUps, coveredCollisions } = result;
  const joint = [...collisions, ...exposures, ...runUps, ...coveredCollisions];
  const planned = new Set(alone.map(event => event.changes[0]));
  assert.equal(planned.size, alone.length);
  const partial = joint.filter(event => event.alternativesComplete === false).length;
  let linked = 0, disjointLinked = 0, plannedOnly = 0, noise = 0;
  for (const { a, b, same } of pairs) {
    if (joint.some(event => event.changes.includes(a) && event.changes.includes(b))) {
      linked++;
      if (!same) disjointLinked++;
    } else if (planned.has(a) || planned.has(b)) {
      plannedOnly++;
    } else {
      noise++;
    }
  }
  assert.equal(linked + plannedOnly + noise, pairs.length);
  return {
    red: collisions.length, amber: exposures.length, planned: alone.length,
    runUps: runUps.length, covered: coveredCollisions.length, partial,
    linked, disjointLinked, plannedOnly, noise,
  };
}

function simulate(page, r, setting, oracle) {
  const { input, slots, sharedSlots } = build(page, r, setting);
  const result = analyze(input);
  const counts = { ...measure(page.pairs, result), slots, sharedSlots };
  const check = oracle ? oracle(input, result) : null;
  return { counts, check };
}

module.exports = { REPS, settings, headline, sample, build, measure, simulate };
