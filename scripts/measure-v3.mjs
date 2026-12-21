// Offline board and planner benchmark. No Forge credentials or network.
// Run from repo with node scripts/measure-v3.mjs [sizes...].
import '../test/backend/register.mjs';
import { generateCompany } from '../src/engine/generator.js';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';

const store = await import('../src/backend/store.js');
const { uiHandler } = await import('../src/index.js');
const { materialize } = await import('../src/backend/windows.js');
const jira = globalThis.__jira;
const memory = globalThis.__kvs;
const minute = 60000;
const day = 1440 * minute;
const now = Date.UTC(2027, 0, 1, 12);
const sat = Date.UTC(2027, 0, 2);
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const clock = (minutes) => new Date(minutes * minute).toISOString().slice(11, 16);
const percentile = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1];

async function measure(size) {
  const { topology, changes, windows } = generateCompany(20001, { scaled: true, changeCount: 250 });
  // Build the same persisted rows and per-issue evidence as a real first scan.
  // Bare counters are deliberately ignored by the visibility filter.
  jira.user = 'reviewer';
  jira.users = { reviewer: { perms: { OPS: ['BROWSE_PROJECTS', 'EDIT_ISSUES'] } } };
  jira.issues.clear();
  jira.nextId = 10000;
  jira.counters = {};
  memory.clear();
  const settings = { ...await store.getSettings(), windowRules: windows.map((w) => ({
    id: w.id, name: w.name, weekday: (6 + w.day) % 7,
    start: clock(w.startHour * 60), end: clock(w.startHour * 60 + w.durationMin),
  })), freezes: [] };
  const rows = Array.from({ length: size }, (_, i) => {
    const job = changes[i % changes.length];
    const start = sat + (job.day + 7 * Math.floor(i / changes.length)) * day + job.startHour * 60 * minute;
    const issue = jira.createIssue('OPS', job.summary);
    const { id, key, summary } = issue;
    const end = start + job.durationMin * minute;
    issue.fields = { customfield_1: new Date(start).toISOString(), customfield_2: new Date(end).toISOString(),
      customfield_3: job.cis.join(', ') };
    return { id, key, summary, cis: job.cis, start, end, origin: 'jira' };
  });
  settings.source = { mode: 'jira', jql: 'project = OPS',
    startField: { id: 'customfield_1', name: 'Planned start' },
    endField: { id: 'customfield_2', name: 'Planned end' },
    ciField: { id: 'customfield_3', name: 'Affected hardware', kind: 'text' }, ciPrefix: '',
    lastSync: { at: now, matched: size, tracked: size, added: size, updated: 0, removed: 0,
      evidence: Object.fromEntries(rows.map(({ id }) => [id, 'ma'])),
      skipped: { noDates: 0, badDates: 0, declined: 0, overCap: 0 }, partial: false, unknownCount: 0, unknownCis: [], errors: [] } };
  const { ciMatcher, parseIssue, rowFrom } = await import('../src/backend/fields.js');
  const matcher = ciMatcher(topology);
  const persisted = rows.map(({ id }) => {
    const issue = jira.issues.get(id);
    const parsed = parseIssue({ ...issue, fields: { ...issue.fields, labels: issue.labels, summary: issue.summary } },
      settings.source, matcher, settings);
    assert.ok(!parsed.problem);
    return rowFrom(id, parsed);
  });
  await store.commitMap(topology, settings, materialize(settings));
  await store.putChanges(persisted);
  const request = { context: { accountId: jira.user } };
  const times = { board: [], stale: [], propose: [] };
  const info = { size, cis: topology.cis.length, services: topology.services.length };
  async function run(name, n) {
    for (let i = 0; i < n; i++) {
      if (name === 'stale') memory.get('settings').source.lastSync.at = 0;
      const t = performance.now();
      const result = await uiHandler[name === 'stale' ? 'board' : name](request);
      const length = bytes(result);
      times[name].push(Math.round((performance.now() - t) * 10) / 10);
      assert.equal(result.ok, true, result.error);
      if (name !== 'propose') {
        const sync = result.data.source.lastSync;
        assert.equal(sync.matched, size);
        assert.equal(sync.tracked, size);
        assert.equal(sync.partial, false);
        assert.ok(sync.at >= now);
        assert.equal(result.data.changes.length, size);
        assert.ok(length < 5000000);
        info.replyBytes = length;
      } else {
        info.moves = result.data.moves.length;
        info.truncated = result.data.truncated;
        info.searchLimited = result.data.searchLimited;
      }
    }
  }
  await run('board', 20);
  await run('stale', 20);
  await run('propose', 3);
  const [key, largestBytes] = [...memory].map(([k, v]) => [k, bytes(v)]).sort((a, b) => b[1] - a[1])[0];
  console.log(JSON.stringify({ ...info, key, largestBytes, boardP95: percentile(times.board, .95),
    staleP95: percentile(times.stale, .95), reslotMedian: percentile(times.propose, .5), times }));
}

const realNow = Date.now;
try {
  // Anchor the calendar without freezing either of the time budgets.
  for (const size of process.argv.length > 2 ? process.argv.slice(2).map(Number) : [250, 500, 750, 1000]) {
    const start = realNow();
    Date.now = () => now + (realNow() - start);
    await measure(size);
  }
} finally { Date.now = realNow; }
