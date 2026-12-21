'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyze, proposeReslot } = require('../../src/engine');
const demo = require('../../src/engine/demo');

const root = path.join(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\s+/g, ' ');
const guide = read('README.md');

test('the judge tour uses the shipped schedule, off-hours rate and exact times', () => {
  const saturday = Date.parse('2027-01-02T00:00:00-05:00');
  const input = { topology: demo.topology(), changes: demo.changes(saturday).map((c) => ({ ...c, key: c.ref })),
    windows: demo.windows(saturday), bufferMin: 30, now: saturday - 86400000, timeZone: 'America/Bogota' };
  const result = analyze(input);
  const plan = proposeReslot(input);
  const tour = guide.split('## Try it')[1].split('## Use it')[0];
  const clock = (t) => new Date(t - saturday).toISOString().slice(11, 16);
  const reboots = input.changes.filter((c) => c.downtimeMin);
  const sso = result.collisions.find((event) => event.changes.includes('D03'));
  for (const phrase of [
    `${input.changes.length} tracked changes`, `${result.naiveCount} warnings`,
    `${result.totals.collisions} predicted outages`, '$' + result.totals.costAtRisk.toLocaleString('en-US'),
    `Apply ${plan.moves.length} moves`, 'Set an exact time',
    ...plan.moves.filter((m) => m.kind === 'exact').map(({ to }) => clock(to.start) + '–' + clock(to.end)),
    ...reboots.map((c) => `last-path-downtime-${c.downtimeMin}m`),
    ...reboots.map((c) => clock(c.start) + '–' + clock(c.end)),
    `${sso.services[0].minutes} minutes`, '$' + sso.costAtRisk.toLocaleString('en-US'),
  ]) assert.ok(tour.includes(phrase), phrase);
  for (const doc of [read('samples/README.md'), read('_PRODUCTO.md')]) {
    assert.ok(doc.includes(clock(reboots[0].end)));
    assert.ok(doc.replace(/[.,]/g, '').includes('$' + result.totals.costAtRisk));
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

test('the evidence summary labels measured windows and simulated outcomes separately', () => {
  const section = guide.split('## Evidence from real calendars')[1].split('## How it works')[0];
  const [observed, simulated] = section.split(/Derived from real calendars and simulated maps/i);
  assert.match(observed, /Observed in public calendars.*docs\/statuspage-study\/REPORT.md.*2,651.*523.*1,216.*551/);
  assert.doesNotMatch(observed, /skippable|saved/);
  assert.match(simulated, /13 calendars.*bench\/real-calendars\/.*18\.9.*0\.36.*95\.5%.*82 net minutes saved.*all 74.*zero/);
  assert.match(simulated, /cannot establish actual dependencies, outages or time saved/);
});
