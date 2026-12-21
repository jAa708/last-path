'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { calendars, here } = require('../bench/real-calendars/paths');
const { readPages, csv } = require('../bench/real-calendars/data');
const { headline, simulate, sample } = require('../bench/real-calendars/model');
const { compare } = require('../bench/real-calendars/oracle');
const { busy } = require('../bench/real-calendars/summary');
const { report } = require('../bench/real-calendars/report');
const results = require('../bench/real-calendars/results.json');

const text = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const study = name => path.join(__dirname, '..', 'docs', 'statuspage-study', name);
const pages = readPages(calendars());

test('simulation checks cover touching endpoints, missing lists, shared groups and oracle errors',
  require('../bench/real-calendars/test'));

test('the two studies use the same published windows, component lists and cohort', () => {
  for (const name of ['maintenances.csv', 'components.csv', 'pages.csv']) {
    assert.equal(text(path.join(calendars(), name)), text(study(name)), name);
  }
  // readPages also checks every host and the pooled overlap counts.
  const included = new Set(pages.map(page => page.host));
  const durations = csv(text(study('maintenances.csv')))
    .filter(row => included.has(row.host))
    .map(row => (Date.parse(row.scheduled_until) - Date.parse(row.scheduled_for)) / 60000)
    .sort((a, b) => a - b);
  assert.equal(included.size, 74);
  assert.equal(durations.length, 2651);
  assert.equal(durations[(durations.length - 1) / 2], 120);
  assert.equal(durations.filter(minutes => minutes > 120).length, 1216);
  const observed = text(study('REPORT.md'));
  assert.match(observed, /523\/2,651 \(19\.7%\)/);
  assert.match(observed, /1,216\/2,651 \(45\.9%\)/);
});

test('the published simulation keeps the full cohort separate from the busier subset', () => {
  assert.equal(results.label, 'derived from real calendars and simulated maps');
  assert.equal(results.headline, headline.j);
  assert.equal(results.settings.reduce((n, s) => n + s.draws, 0), 399600);
  const all = results.settings[headline.j];
  assert.equal(all.pages, pages.length);
  assert.equal(all.per30.saved5.p50, 0);
  assert.equal(results.busy.pages, 13);
  assert.equal(results.busy.pages, pages.filter(busy).length);
  const q = results.busy.per30;
  assert.equal(q.warnings.p50.toFixed(1), '18.9');
  assert.equal(q.red.p50.toFixed(2), '0.36');
  assert.equal((100 * q.noiseAll.p50).toFixed(1), '95.5');
  assert.equal(Math.round(q.saved5.p50), 82);
  assert.equal(report(results), text(here('RESULTS.md')));
  for (const [name, expected] of Object.entries(results.auditSha256)) {
    const bytes = name.endsWith('.gz') ? fs.readFileSync(here(name)) : text(here(name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, name);
  }
});

test('the engine and independent checker reproduce a recorded busy-calendar audit sample', () => {
  const rows = csv(text(here('checks.csv')));
  assert.equal(rows.length, 3942);
  assert.equal(results.checks.agree, rows.length);
  assert.ok(rows.every(row => row.mismatches === '0'));
  const page = pages.find(busy);
  const [r] = sample(page.h, headline.j);
  const row = rows.find(x => +x.h === page.h && +x.r === r && +x.j === headline.j);
  const { check } = simulate(page, r, headline, compare);
  assert.deepEqual(check.examples, []);
  for (const [name, value] of Object.entries(check.states)) assert.equal(+row[name], value);
  assert.equal(+row.covered, check.covered);
  assert.equal(check.mismatches, 0);
});
