// The Wikimedia study (bench/wikimedia): its report, its sample map and its data must keep saying the same thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import engine from '../../src/engine/index.js';
import extras from '../../src/engine/extras.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const results = JSON.parse(read('bench/wikimedia/results.json'));
const pools = JSON.parse(read('bench/wikimedia/data/pools.json'));
const jobs = read('bench/wikimedia/data/jobs.csv').trim().split('\n').slice(1).map((line) => {
  const [reading, start, end, server, kind] = line.split(',');
  return { reading, start, end, server, kind };
});
const number = (n) => n.toLocaleString('en-US');

test('the results were made from the stored plan and data', () => {
  for (const name of ['PLAN.md', 'data/jobs.csv', 'data/pools.json']) {
    assert.equal(createHash('sha256').update(read(`bench/wikimedia/${name}`)).digest('hex'), results.sha256[name], name);
  }
});

test('the report repeats the figures of results.json', () => {
  const report = read('bench/wikimedia/README.md').replace(/\s+/g, ' ');
  const { main, booked } = results.readings;
  const small = main.poolsUpTo100Servers;
  for (const [label, all, some] of [
    ['Maintenance jobs on servers in the map', main.jobs, small.jobs],
    ['Pairs of jobs that overlapped in time', main.overlappingPairs, small.overlappingPairs],
    ['Of those, on servers that cover for each other', main.samePoolPairs, small.samePoolPairs],
  ]) assert.ok(report.includes(`| ${label} | ${number(all)} | ${number(some)} |`), label);
  assert.ok(report.includes(`| **${main.pairsThatMatter}** | **${small.pairsThatMatter}** |`));
  assert.ok(report.includes(`**${main.belowFloor} times, two or more jobs together left a pool below its published minimum**, for ${main.belowFloorMinutes} minutes`));
  assert.ok(report.includes(`**${main.noSpare} times, they left a pool exactly at its minimum**, with no spare, for ${number(main.noSpareMinutes)} minutes`));
  assert.ok(report.includes(`About ${Math.round(main.samePoolPairs / 365)} pairs a day share a pool. ${main.pairsThatMatter} in the whole year deserve a look.`));
  // They come in bursts: a yearly average would mislead.
  const starts = [...main.findings.belowFloor, ...main.findings.noSpare].map((f) => f.start.slice(0, 10));
  const monday = (day) => { const d = new Date(`${day}T00:00Z`); return d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000; };
  assert.equal(new Set(starts.map(monday)).size, 10);
  assert.ok(report.includes('in 10 weeks of the year, most of them during one campaign in March'));
  assert.ok(starts.filter((day) => day.startsWith('2026-03')).length > starts.length / 2);
  assert.ok(report.includes(`On ${booked.jobs} booked windows there were ${number(booked.overlappingPairs)} overlapping pairs, ${booked.samePoolPairs} on servers`));
  assert.ok(report.includes(`${booked.pairsThatMatter} that used up the last spare or more. ${booked.belowFloor} times`));
  assert.ok(report.includes(`${results.map.versionsUsed} versions, ${results.map.pools} pools over the year and ${number(results.map.serversOnLastDay)} servers`));
  assert.ok(report.includes(`${results.map.poolsWithOneSpareOnLastDay} of the ${results.map.poolsOnLastDay} pools could lose one server`));
  const below = main.findings.belowFloor;
  assert.ok(report.includes('They fall on six days, in eleven pools'));
  assert.equal(new Set(below.map((f) => f.start.slice(0, 10))).size, 6);
  assert.equal(new Set(below.map((f) => f.pool)).size, 11);
  assert.ok(below.every((f) => f.belowBy > 0) && main.findings.noSpare.every((f) => f.belowBy === 0));
  assert.equal(Math.round(main.chance.belowFloor.mean), 1);
  assert.deepEqual([main.chance.belowFloor.p05, main.chance.belowFloor.p95], [0, 3]);
});

test('no operator or free text is stored', () => {
  assert.ok(jobs.every((j) => /^[a-z][a-z0-9-]*$/.test(j.server) && /^[a-z+-]+$/.test(j.kind)));
  assert.doesNotMatch(read('bench/wikimedia/data/jobs.csv') + JSON.stringify(results), /@|cumin/);
});

test('the sample map is the published one, and the evening of 12 March leaves its text cache one server short', () => {
  const imported = extras.importMap(read('samples/real-world/wikimedia-ulsfo.csv'));
  assert.equal(imported.ok, true, imported.report.errors.join('\n'));
  assert.deepEqual(imported.report.warnings, []);
  assert.deepEqual(imported.report.unconfirmedGroups, []);
  const day = '2026-03-12';
  const published = pools.filter((p) => p.pool.startsWith('ulsfo/') && p.from <= day && day < p.to)
    .map((p) => `${p.k}: ${p.servers.join(' ')}`).sort();
  assert.deepEqual(imported.topology.groups.map((g) => `${g.k}: ${g.of.map((m) => m.slice(3)).sort().join(' ')}`).sort(), published);

  const known = new Set(imported.topology.cis.map((c) => c.id));
  const evening = jobs.filter((j) => j.reading === 'main' && known.has(j.server) && j.start >= '2026-03-12T21:00Z' && j.start < '2026-03-13T00:00Z');
  const changes = evening.map((j, i) => ({ key: `job-${i + 1}`, summary: `${j.kind} ${j.server}`, start: Date.parse(j.start), end: Date.parse(j.end), cis: [j.server] }));
  const { collisions, alone } = engine.analyze({ topology: imported.topology, changes, bufferMin: 0 });
  assert.equal(alone.length, 0, 'no job does it alone');
  assert.ok(collisions.length > 0);
  assert.ok(collisions.every((e) => e.services.every((s) => s.id === 'wiki-pages')));
  const first = collisions.map((e) => e.start).sort((a, b) => a - b)[0];
  assert.equal(new Date(first).toISOString().slice(0, 16), '2026-03-12T22:23');
  assert.deepEqual(changes.filter((c) => c.start <= first && c.end > first).map((c) => c.cis[0]).sort(), ['cp4040', 'cp4041', 'cp4042']);
});
