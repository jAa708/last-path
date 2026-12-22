'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyze, proposeReslot } = require('../../src/engine');
const demo = require('../../src/engine/demo');

const root = path.join(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
// The guide is three pages. Links are read as if all of them were at the root.
const page = (name) => read(name).replace(/\]\((?!https?:|#|\.\.\/)/g, '](docs/').replace(/\]\(\.\.\//g, '](');
const guide = [read('README.md'), page('docs/setup.md'), page('docs/evidence.md')].join('\n');

test('the judge tour uses the shipped schedule, off-hours rate and exact times', async () => {
  const { parseWork } = await import('../../src/backend/work.js');
  const saturday = Date.parse('2027-01-02T00:00:00-05:00');
  const input = { topology: demo.topology(), changes: demo.changes(saturday).map((c) => ({ ...c, key: c.ref })),
    windows: demo.windows(saturday), bufferMin: 30, now: saturday - 86400000, timeZone: 'America/Bogota' };
  const result = analyze(input);
  const plan = proposeReslot(input);
  const lead = guide.split('## What you can do with it')[0];
  const counts = [result.totals.collisions, plan.after.collisions];
  // Accept the two explicit release markers or the exact figures once published.
  // A mixture of old text and new results must fail.
  const headline = lead.match(/predicted joint outages from \*\*(.*?)\*\*/)?.[1];
  if (headline !== '⟨demo⟩ → ⟨demo⟩') assert.equal(headline, counts.join(' → '));
  assert.deepEqual(counts, [3, 0]);
  assert.match(lead, /src\/engine\/demo.js.*test\/v4\/demo.test.mjs.*planned Reporting outage/);
  const moved = input.changes.map((c) => ({ ...c, ...plan.moves.find((m) => m.key === c.key)?.to }));
  const after = analyze({ ...input, changes: moved });
  assert.equal(after.totals.collisions, plan.after.collisions);
  assert.deepEqual(after.alone.flatMap((e) => e.services.map((s) => s.name)), ['Reporting']);
  const tour = guide.split('## Try it')[1].split('## Use it')[0];
  assert.match(tour, /Load demo.*Payroll.*Outage check.*Find safe times for 3 outages.*Set an exact time.*SSO.*rollback.*Apply.*Reset demo.*Remove demo/);
  assert.ok(result.collisions.some((c) => c.services.some((s) => s.name === 'Payroll')));
  const clock = (t) => new Date(t - saturday).toISOString().slice(11, 16);
  const reboots = input.changes.filter((c) => c.downtimeMin);
  const sso = result.collisions.find((event) => event.changes.includes('D03'));
  // The shorter tour links to the executable demo; the figures live in the sample guide and the benchmark.
  assert.equal(input.changes.length, 25);
  assert.equal(plan.moves.length, 6);
  const exact = plan.moves.filter((m) => m.kind === 'exact');
  assert.deepEqual(exact.map((m) => m.key).sort(), reboots.map((c) => c.key).sort());
  for (const c of reboots) {
    assert.equal(parseWork([`last-path-downtime-${c.downtimeMin}m`], c.cis.length, c.start, c.end).downtimeMin, c.downtimeMin);
  }
  const samples = read('samples/README.md');
  assert.ok(samples.includes(`${result.naiveCount} warnings`));
  for (const c of reboots) assert.ok(samples.includes(clock(c.start) + '–' + clock(c.end)));
  assert.ok(samples.includes(clock(reboots[0].end)));
  for (const phrase of [`up to ${sso.services[0].minutes} minutes`,
    ...[result.totals, sso].map((row) => 'up to $' + row.costAtRisk.toLocaleString('en-US'))]) {
    assert.ok(samples.includes(phrase), phrase);
  }
});

test('the public suite never references private project files', () => {
  // Construct the excluded names in pieces so this check also scans itself.
  const names = ['_PRO' + 'DUCTO', 'AGE' + 'NTS', 'CON' + 'TRATO'];
  const excluded = new RegExp('(?:' + names.join('|') + ')\\.md|_SEGUIR' + '_AQUI', 'i');
  const tests = path.join(root, 'test');
  for (const file of fs.readdirSync(tests, { recursive: true })) {
    const full = path.join(tests, file);
    if (fs.statSync(full).isFile()) assert.doesNotMatch(fs.readFileSync(full, 'utf8'), excluded, file);
  }
});

test('the CAB approval guide limits the agent to explanation and posts its reply in a separate action', () => {
  const doc = read('docs/automation-rovo-agent.md');
  const manifest = read('manifest.yml');
  assert.ok(guide.includes('(docs/automation-rovo-agent.md)'));
  assert.match(manifest, /name: CAB Prep \(Last Path\).*key: explain-change .*?function: act-explain actionVerb: GET/);
  assert.match(doc, /scope to that project.*only user actions can trigger this flow/i);
  assert.match(doc, /Work item transitioned.*CAB approval status.*Use agent.*CAB Prep \(Last Path\).*write actions off/i);
  assert.match(doc, /Call explain-change for \{\{issue.key\}\}.*at most three sentences.*Comment on work item.*\{\{agentResponse\}\}/);
  assert.match(doc, /CAB Prep \(Last Path\).*author.*Added as.*Rovo usage applies/);
});

test('the two evidence lines compare both cohorts at the same setting and distinguish simulation from observation', () => {
  const section = guide.split('## Evidence from real maintenance')[1].split('## Limits')[0];
  const [observed, simulated] = section.split('[simulation]');
  assert.match(observed, /Published maintenance windows.*docs\/statuspage-study\/REPORT.md.*supply the dates/);
  assert.doesNotMatch(observed, /skippable|saved/);
  assert.match(simulated, /bench\/real-calendars\/RESULTS.md.*five minutes per review.*medians.*30 days.*10–90 % of simulated maps/);
  assert.doesNotMatch(section, /\brange\b/i);
  assert.equal(simulated.match(/- \*\*/g).length, 2);
  assert.match(simulated, /Busiest 13 calendars.*0\.36.*joint outages \(0–1\.75\).*82.*net review minutes saved \(5–274\)/);
  assert.match(simulated, /All 74 calendars.*\*\*0\*\* joint outages \(0–0\.13\).*\*\*0\*\* net review minutes saved \(−0\.5–36\.7\).*rose in 29%/);
  assert.match(simulated, /cannot establish actual dependencies, outages or time saved/);
  const source = read('bench/real-calendars/RESULTS.md');
  assert.match(source, /Outage cases \| 0 \(0–0\.128\) \| 0\.355 \(0–1\.749\)/);
  assert.match(source, /Net minutes saved at 5 min \| 0 \(-0\.504–36\.665\) \| 82\.057 \(5\.19–273\.535\)/);
  assert.ok(source.includes('rose in 4,313 (29.142%)'));
  // Avoid double rounding near the cutoffs in the printed results.
  const data = JSON.parse(read('bench/real-calendars/results.json'));
  const all = data.settings[data.headline];
  assert.equal(data.busy.j, all.j);
  const quantiles = (values, places) => ['p10', 'p50', 'p90'].map((k) => Number(values[k].toFixed(places)));
  assert.deepEqual(quantiles(data.busy.per30.red, 2), [0, 0.36, 1.75]);
  assert.deepEqual(quantiles(data.busy.per30.saved5, 0), [5, 82, 274]);
  assert.deepEqual(quantiles(all.per30.red, 2), [0, 0, 0.13]);
  assert.deepEqual(quantiles(all.per30.saved5, 1), [-0.5, 0, 36.7]);
  assert.equal(Math.round(100 * all.netSign.negative / all.draws), 29);
});

test('the onboarding, changelog and privacy policy describe the same update', () => {
  assert.match(guide, /same type.*every item.*docs\/assets-starter-schema.md.*2,000 objects.*hourly refresh.*Affected services.*Not checked/);
  assert.match(guide, /docs\/mcp.md.*skills\/last-path-cab\/SKILL.md.*None of the eleven tools can edit Jira/);
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /Forge production versions.*count deployments[\s\S]*?major number.*scopes\./);
  assert.match(changelog, /^## Version 4\.1 /m);
  assert.doesNotMatch(changelog, /^## .*\d\d:\d\d/m);
  const privacy = read('PRIVACY.md');
  assert.match(privacy, /local override.*Affected services.*viewer’s Jira access/);
  assert.match(privacy, /external MCP access.*prose and JSON.*cannot apply a plan, change the map or edit Jira/);
});
