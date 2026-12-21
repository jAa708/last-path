'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DAY = 86_400_000;

// A notice title may contain commas, double quotes and line breaks.
function csv(text) {
  const rows = [];
  let header, fields = [], value = '', quoted = false, closed = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i <= input.length; i++) {
    const c = input[i];
    if (quoted) {
      assert(c !== undefined, 'Unterminated quoted CSV field');
      if (c !== '"') value += c;
      else if (input[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
      continue;
    }
    if (c === ',' || c === '\r' || c === '\n' || c === undefined) {
      if (c === '\r' && input[i + 1] === '\n') i++;
      if (c !== ',' && !fields.length && !closed && !value) continue;
      fields.push(value);
      value = '';
      closed = false;
      if (c === ',') continue;
      if (!header) {
        header = fields;
        assert(header.every(Boolean) && new Set(header).size === header.length, 'Invalid CSV header');
      } else {
        assert.equal(fields.length, header.length, `Bad CSV width at record ${rows.length + 2}`);
        rows.push(Object.fromEntries(header.map((name, j) => [name, fields[j]])));
      }
      fields = [];
    } else {
      assert(!closed, 'Unexpected text after a closing CSV quote');
      if (c === '"') {
        assert(!value, 'Unexpected quote inside an unquoted CSV field');
        quoted = true;
      } else value += c;
    }
  }
  assert(header, 'Missing CSV header');
  return rows;
}

function utc(text) {
  // Reject silent date normalization and any loss below millisecond precision.
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3})0*)?(?:Z|\+00:00)$/.exec(text);
  assert(parts, `Expected an exact UTC timestamp in milliseconds: ${text}`);
  const iso = `${parts[1]}.${(parts[2] || '').padEnd(3, '0')}Z`;
  const ms = Date.parse(iso);
  assert(Number.isFinite(ms) && new Date(ms).toISOString() === iso, `Invalid timestamp: ${text}`);
  return ms;
}

// Only return individual pairs for which the engine receives both jobs.
// Aggregates and the denominator of the time rates use the entire page.
function calendar(windows) {
  assert(windows.length && new Set(windows.map(w => w.key)).size === windows.length,
    'Expected a populated calendar with distinct window keys');
  const pairs = [], overlapping = new Set();
  let start = Infinity, end = -Infinity, unlisted = 0, same = 0, unknown = 0;
  for (let i = 0; i < windows.length; i++) {
    const a = windows[i];
    assert(Number.isFinite(a.start) && Number.isFinite(a.end) && a.start < a.end, 'Invalid window');
    start = Math.min(start, a.start);
    end = Math.max(end, a.end);
    if (!a.ids.length) unlisted++;
    for (let j = 0; j < i; j++) {
      const b = windows[j];
      if (a.start >= b.end || b.start >= a.end) continue;
      overlapping.add(a.key);
      overlapping.add(b.key);
      if (!a.ids.length || !b.ids.length) { unknown++; continue; }
      const shared = a.ids.some(id => b.ids.includes(id));
      if (shared) same++;
      pairs.push({ a: b.key, b: a.key, same: shared });
    }
  }
  const stats = {
    start, end, days: (end - start) / DAY, windows: windows.length, unlisted,
    overlapWindows: overlapping.size, pairs: pairs.length + unknown, same, unknown, comparable: pairs.length,
  };
  return { pairs, stats };
}

function checkPage(row, windows, stats) {
  const check = (column, actual) => assert.equal(String(actual), row[column], `${row.host} ${column}`);
  check('overlapping_windows', stats.overlapWindows);
  check('overlapping_pairs', stats.pairs);
  check('shared_component_pairs', stats.same);
  check('different_components_only_pairs', stats.comparable - stats.same);
  check('no_components_pairs', stats.unknown);
  assert.equal(stats.start, utc(row.first_scheduled_start_utc), row.host);
  assert.equal(windows.at(-1).start, utc(row.last_scheduled_start_utc), row.host);
  assert.equal(stats.end, utc(row.last_scheduled_end_utc), row.host);
}

function readPages(directory) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const read = name => csv(utf8.decode(fs.readFileSync(path.join(directory, name))));
  const byHost = new Map();
  for (const row of read('pages.csv')) {
    assert(row.host && !byHost.has(row.host), 'Missing or duplicate host');
    byHost.set(row.host, { row, catalogue: new Set(), notices: new Map() });
  }
  for (const { host, component_id: id } of read('components.csv')) {
    assert(byHost.has(host) && id, `Invalid catalogue entry for ${host}`);
    byHost.get(host).catalogue.add(id);
  }
  for (const row of read('maintenances.csv')) {
    const { host, maintenance_id: key } = row;
    const notices = byHost.get(host)?.notices;
    assert(notices && key && !notices.has(key), `Missing or duplicate notice at ${host} ${key}`);
    const start = utc(row.scheduled_for), end = utc(row.scheduled_until);
    assert(start < end && end - start <= 7 * DAY, `Window outside retention rules at ${host} ${key}`);
    const listed = row.component_ids.trim() ? row.component_ids.trim().split(/\s+/) : [];
    assert.equal(String(listed.length), row.component_count, `Component count at ${host} ${key}`);
    notices.set(key, { key, start, end, ids: [...new Set(listed)].sort() });
  }

  const pages = [], pageIds = new Set();
  for (const host of [...byHost.keys()].sort()) {
    const { row, catalogue, notices } = byHost.get(host);
    assert.equal(row.kept_records || '0', String(notices.size), `${host} retained records`);
    assert.equal(row.included_in_pool, notices.size >= 5 ? 'True' : 'False', `${host} membership`);
    if (!notices.size) continue;
    const windows = [...notices.values()].sort((a, b) => a.start - b.start || a.end - b.end ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const union = new Set(catalogue);
    const jobs = [];
    for (const [index, w] of windows.entries()) {
      if (w.ids.length) {
        for (const id of w.ids) union.add(id);
        w.key = `w${jobs.length}`;
        jobs.push(w);
      } else w.key = `u${index}`;
    }
    const { pairs, stats } = calendar(windows);
    checkPage(row, windows, stats);
    if (notices.size < 5) continue;
    assert(row.page_id && !pageIds.has(row.page_id), `Duplicate or missing page ID at ${host}`);
    pageIds.add(row.page_id);
    stats.catalogue = catalogue.size;
    stats.historicalOnly = union.size - catalogue.size;
    stats.services = union.size;
    pages.push({ h: pages.length, host, ids: [...union].sort(), jobs, stats, pairs });
  }
  // Independent control totals published in docs/statuspage-study/REPORT.md.
  const sum = key => pages.reduce((total, page) => total + page.stats[key], 0);
  assert.deepEqual([pages.length, sum('windows'), sum('overlapWindows'), sum('pairs'),
    sum('same'), sum('comparable') - sum('same'), sum('unknown')],
  [74, 2651, 523, 551, 91, 439, 21], 'Cohort differs from the frozen Statuspage report');
  return pages;
}

module.exports = { readPages, csv, calendar };
