'use strict';
// Replays the jobs in data/jobs.csv on the day-by-day map in data/pools.json with the unmodified Last Path engine.
//   node bench/wikimedia/run.js            writes results.json
// The rules are in PLAN.md, which was committed before this program existed.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { analyze } = require('../../src/engine/index.js');
const { mulberry32 } = require('../../src/engine/generator.js');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const NEAR = 14 * DAY;
const DRAWS = 1000;
const file = (...parts) => path.join(__dirname, ...parts);
const at = (text) => Date.parse(text.length === 10 ? `${text}T00:00Z` : text);
const iso = (time) => new Date(time).toISOString().slice(0, 16) + 'Z';
const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const collected = JSON.parse(fs.readFileSync(file('data', 'collected.json'), 'utf8'));
const spells = JSON.parse(fs.readFileSync(file('data', 'pools.json'), 'utf8'))
  .map((s) => ({ ...s, from: at(s.from), to: at(s.to), set: new Set(s.servers) }));
const [FROM, TO] = collected.period.map(at);
const rows = fs.readFileSync(file('data', 'jobs.csv'), 'utf8').trim().split('\n').slice(1).map((line) => {
  const [reading, start, end, server, kind] = line.split(',');
  return { reading, start: at(start), end: at(end), server, kind };
});

// When each server entered and left each pool's list.
const stays = new Map();
for (const s of spells) for (const server of s.servers) {
  const key = `${s.pool}|${server}`;
  const list = stays.get(key) || stays.set(key, []).get(key);
  const last = list.at(-1);
  if (last && last.to === s.from) last.to = s.to; else list.push({ from: s.from, to: s.to });
}
const firstDay = Math.min(...spells.map((s) => s.from));
const lastDay = Math.max(...spells.map((s) => s.to));
function settled(pool, server, day) {
  const stay = stays.get(`${pool}|${server}`).find((x) => x.from <= day && day < x.to);
  return (stay.from === firstDay || day - stay.from >= NEAR) && (stay.to === lastDay || stay.to - day >= NEAR);
}

const byDay = new Map();
for (let day = firstDay; day < lastDay; day += DAY) byDay.set(day, spells.filter((s) => s.from <= day && day < s.to));

function topologyOf(pools) {
  const servers = [...new Set(pools.flatMap((p) => p.servers))];
  return {
    cis: servers.map((id) => ({ id, name: id })),
    groups: pools.map((p) => ({ id: `g:${p.pool}`, name: p.pool, k: p.k, of: p.servers.map((id) => `ci:${id}`) })),
    services: pools.map((p) => ({ id: p.pool, name: p.pool, structure: { all: [`grp:g:${p.pool}`] } })),
  };
}

// Joins the stretches of one pool that touch each other, midnight included.
function stretches(pieces) {
  const out = [];
  for (const p of pieces.sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : a.start - b.start || a.end - b.end))) {
    const last = out.at(-1);
    if (last && last.pool === p.pool && p.start <= last.end) {
      last.end = Math.max(last.end, p.end);
      p.jobs.forEach((j) => last.jobs.add(j));
      last.short = Math.max(last.short, p.k - p.up);
    } else out.push({ pool: p.pool, start: p.start, end: p.end, jobs: new Set(p.jobs), k: p.k, n: p.n, short: p.k - p.up });
  }
  return out;
}

// One day at a time, with that day's map. `only` can drop a job from one pool (servers being added or retired).
function replay(jobs, only = null, largest = Infinity) {
  const floor = [], spare = [], pairs = new Set(), samePool = new Set(), mapped = new Set(), alone = new Set();
  for (let day = FROM; day < TO + DAY; day += DAY) {
    const today = jobs.filter((j) => j.start < day + DAY && j.end > day);
    if (!today.length) continue;
    const map = (byDay.get(day) || []).filter((p) => p.servers.length <= largest);
    const pools = map.filter((p) => p.servers.length > 1 && today.some((j) => p.set.has(j.server)));
    const listed = new Set(map.flatMap((p) => p.servers));
    const groups = only ? pools.map((p) => ({ pools: [p], jobs: today.filter((j) => p.set.has(j.server) && only(p.pool, j.server, day)) }))
      : [{ pools, jobs: today }];
    const inMap = today.filter((j) => listed.has(j.server));
    inMap.forEach((j) => mapped.add(j.key));
    for (let i = 0; i < inMap.length; i++) for (let k = i + 1; k < inMap.length; k++) {
      const a = inMap[i], b = inMap[k];
      if (a.server === b.server || Math.max(a.start, b.start) >= Math.min(a.end, b.end)) continue;
      pairs.add(pairKey(a.key, b.key));
      if (Math.max(a.start, b.start, day) < Math.min(a.end, b.end, day + DAY)
        && pools.some((p) => p.set.has(a.server) && p.set.has(b.server))) samePool.add(pairKey(a.key, b.key));
    }
    for (const g of groups) {
      if (!g.jobs.length || !g.pools.length) continue;
      const result = analyze({
        topology: topologyOf(g.pools), bufferMin: 0, now: null, includeSlices: true, planning: true,
        changes: g.jobs.map((j) => ({ key: j.key, summary: j.key, start: Math.max(j.start, day), end: Math.min(j.end, day + DAY), cis: [j.server] })),
      });
      if (result.rollingFallback || result.rollingTimedOut || result.coveredCollisions.length) throw new Error(`Unexpected result on ${iso(day)}`);
      result.alone.forEach((e) => alone.add(e.changes[0]));
      const take = (events, into) => {
        for (const e of events) for (const s of e.services) {
          const p = g.pools.find((x) => x.pool === s.id);
          for (const piece of s.slices) {
            const up = p.servers.length - piece.members.length;
            into.push({ pool: s.id, start: piece.start, end: piece.end, jobs: piece.members, k: p.k, n: p.servers.length, up });
          }
        }
      };
      take(result.collisions, floor);
      take([...result.exposures, ...result.runUps], spare);
    }
  }
  const joined = { floor: stretches(floor), spare: stretches(spare) };
  const matter = new Set();
  for (const piece of [...floor, ...spare]) for (const a of piece.jobs) for (const b of piece.jobs) if (a < b) matter.add(pairKey(a, b));
  const minutes = (list) => list.reduce((sum, x) => sum + (x.end - x.start) / MINUTE, 0);
  return {
    counts: {
      jobs: mapped.size, overlappingPairs: pairs.size, samePoolPairs: samePool.size, pairsThatMatter: matter.size,
      belowFloor: joined.floor.length, belowFloorMinutes: minutes(joined.floor),
      noSpare: joined.spare.length, noSpareMinutes: minutes(joined.spare),
      poolsTouched: new Set([...joined.floor, ...joined.spare].map((x) => x.pool)).size, jobsBelowFloorAlone: alone.size,
    },
    findings: { belowFloor: joined.floor, noSpare: joined.spare },
  };
}

// Chance: the same jobs on random days of the same month, weekdays with weekdays. Counted directly, pool by pool.
function chance(jobs, draws, seed) {
  const random = mulberry32(seed);
  const weekend = (day) => [0, 6].includes(new Date(day).getUTCDay());
  const month = (day) => new Date(day).toISOString().slice(0, 7);
  const choices = new Map();
  for (let day = FROM; day < TO; day += DAY) {
    const key = `${month(day)}|${weekend(day)}`;
    (choices.get(key) || choices.set(key, []).get(key)).push(day);
  }
  const movable = jobs.map((j) => {
    const day = Math.floor(j.start / DAY) * DAY;
    return { ...j, offset: j.start - day, length: j.end - j.start, days: choices.get(`${month(day)}|${weekend(day)}`) };
  });
  const poolsOf = new Map();
  for (const [day, list] of byDay) {
    const map = new Map();
    for (const p of list) if (p.servers.length > 1) for (const s of p.servers) (map.get(s) || map.set(s, []).get(s)).push(p);
    poolsOf.set(day, map);
  }
  const totals = [];
  for (let d = 0; d < draws; d++) {
    const work = new Map();
    for (const j of movable) {
      const start = j.days[Math.floor(random() * j.days.length)] + j.offset;
      const end = start + j.length;
      for (let day = Math.floor(start / DAY) * DAY; day < end; day += DAY) {
        for (const p of poolsOf.get(day)?.get(j.server) || []) {
          const list = work.get(p.pool) || work.set(p.pool, []).get(p.pool);
          list.push({ server: j.server, start: Math.max(start, day), end: Math.min(end, day + DAY), spare: p.servers.length - p.k });
        }
      }
    }
    const count = { floor: 0, spare: 0 };
    for (const list of work.values()) {
      const cuts = [...new Set(list.flatMap((w) => [w.start, w.end]))].sort((a, b) => a - b);
      list.sort((a, b) => a.start - b.start);
      let open = [], next = 0, before = null;
      for (let i = 0; i + 1 < cuts.length; i++) {
        while (next < list.length && list[next].start <= cuts[i]) open.push(list[next++]);
        open = open.filter((w) => w.end > cuts[i]);
        const down = new Set(open.map((w) => w.server)).size;
        const state = down < 2 || open[0].spare < 1 ? null : down > open[0].spare ? 'floor' : down === open[0].spare ? 'spare' : null;
        if (state && state !== before) count[state]++;
        before = state;
      }
    }
    totals.push(count);
  }
  const describe = (key) => {
    const values = totals.map((t) => t[key]).sort((a, b) => a - b);
    return { mean: values.reduce((a, b) => a + b, 0) / draws, p05: values[Math.floor(draws * 0.05)], median: values[Math.floor(draws / 2)], p95: values[Math.floor(draws * 0.95)] };
  };
  return { draws, seed, belowFloor: describe('floor'), noSpare: describe('spare') };
}

const out = { period: collected.period, generatedBy: 'bench/wikimedia/run.js', readings: {} };
for (const reading of ['main', 'booked']) {
  const jobs = rows.filter((r) => r.reading === reading).map((r, i) => ({ ...r, key: `${reading[0]}${String(i + 1).padStart(5, '0')}` }));
  const names = new Map(jobs.map((j) => [j.key, j]));
  const show = (list) => list.map((x) => ({
    pool: x.pool, start: iso(x.start), end: iso(x.end), servers: x.n, minimum: x.k, belowBy: x.short,
    jobs: [...x.jobs].sort().map((key) => { const j = names.get(key); return `${j.server} ${j.kind} ${iso(j.start)}/${iso(j.end)}`; }),
  }));
  const all = replay(jobs);
  const calm = replay(jobs, settled);
  // Added after seeing the results: the two Kubernetes pools have hundreds of servers and hold most of the pairs.
  const small = replay(jobs, null, 100).counts;
  out.readings[reading] = {
    ...all.counts,
    withoutServersBeingAddedOrRetired: { belowFloor: calm.counts.belowFloor, belowFloorMinutes: calm.counts.belowFloorMinutes, noSpare: calm.counts.noSpare,
      noSpareMinutes: calm.counts.noSpareMinutes, pairsThatMatter: calm.counts.pairsThatMatter },
    poolsUpTo100Servers: { jobs: small.jobs, overlappingPairs: small.overlappingPairs, samePoolPairs: small.samePoolPairs, pairsThatMatter: small.pairsThatMatter },
    findings: { belowFloor: show(all.findings.belowFloor), noSpare: show(all.findings.noSpare) },
    findingsSettled: { belowFloor: show(calm.findings.belowFloor), noSpare: show(calm.findings.noSpare) },
  };
  if (reading === 'main') out.readings.main.chance = chance(jobs, DRAWS, 20261222);
}
const last = spells.filter((s) => s.from <= TO - DAY && TO - DAY < s.to);
out.map = {
  versionsUsed: collected.mapVersionsUsed, pools: new Set(spells.map((s) => s.pool)).size, poolsOnLastDay: last.length,
  serversOnLastDay: new Set(last.flatMap((s) => s.servers)).size,
  poolsWithTwoServersOnLastDay: last.filter((s) => s.servers.length === 2).length, poolsWithOneSpareOnLastDay: last.filter((s) => s.servers.length - s.k === 1).length,
};
out.sha256 = Object.fromEntries(['PLAN.md', 'data/jobs.csv', 'data/pools.json', '../../src/engine/index.js'].map((name) =>
  [name.replace('../../', ''), createHash('sha256').update(fs.readFileSync(file(name), 'utf8').replace(/\r\n/g, '\n')).digest('hex')]));
fs.writeFileSync(file('results.json'), JSON.stringify(out, null, 1) + '\n');
for (const [name, r] of Object.entries(out.readings)) {
  const { findings, findingsSettled, ...rest } = r;
  console.log(name, JSON.stringify(rest, null, 1));
}
console.log(JSON.stringify(out.map));
