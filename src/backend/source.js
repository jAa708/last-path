// Reconcile the administrator's JQL with KVS by stable issue id. A search
// page is never negative evidence. Only a completed traversal can retire
// missing issues. Page tokens and the bounded membership set stay private.
import * as store from './store.js';
import * as jira from './jira.js';
import { literals } from './jql.js';
import { ciMatcher, discover, fieldIds, fieldNames, mapping, parseIssue, rowFrom, matchesRow } from './fields.js';

const STALE_MS = 120000;
const MAX = store.MAX_CHANGES;
const AUTO_BATCH = 100;
const blank = () => ({
  at: Date.now(), matched: 0, tracked: 0, added: 0, updated: 0, removed: 0,
  skipped: { noDates: 0, badDates: 0, declined: 0, overCap: 0 },
  evidence: {}, unknownCis: [], unknownCount: 0, errors: [], partial: false,
});
const jiraRow = (c) => c.origin === 'jira';
const eligible = (s) => s.source?.mode === 'jira' && !s.pendingDemo && !s.removal && !s.resetting;
function stale(s, scheduled = false) {
  // Do not expire or re-import last week's demo while maintenance is due.
  if (s.demoSource && s.saturday && s.saturday <= Date.now() + 12 * 3600000) return false;
  if (s.source?.lastSync?.errors?.length || s.source?.lastSync?.continuing) return eligible(s);
  const at = s.source?.lastSync?.at ?? (s.demoSource ? s.demoWrittenAt : null);
  // The hourly pass reads from Jira even if a board just synced. Respect
  // the demo's short indexing grace period after creating its work items.
  return eligible(s) && ((scheduled && !s.demoSource) || s.sourceCursor || at == null || Date.now() - at > STALE_MS);
}
const counted = (rows) => rows.filter(jiraRow).length;

// The private report associates each outcome with a stable id. Re-check
// Browse on every read, including a different administrator opening Setup.
// Never pass this index, app-wide counters or raw search errors to a client.
const problemText = {
  noDates: 'Missing planned start or end', badDates: 'Invalid dates or end before start',
  declined: 'Declined or cancelled', past: 'Ended more than 14 days ago',
};
const problems = Object.keys(problemText);
const searchError = 'Jira could not finish the search. Check the JQL, fields and project access.';
const storageError = 'Last Path could not save the sync. Try again.';
function counts(report, visible, rows, admin) {
  if (!report) return null;
  const out = blank();
  delete out.evidence;
  const tracked = new Set(rows.filter((c) => jiraRow(c) && visible[c.id]).map((c) => c.id));
  const { at, partial, lastSuccessAt, continuing } = report;
  Object.assign(out, { at, lastSuccessAt, partial, continuing, tracked: tracked.size,
    errors: (report.errors || []).map((error) => error === storageError ? storageError :
      admin ? searchError : 'Jira sync could not finish. Contact a Jira administrator.'),
    unknownCis: (report.unknownCis || []).filter((item) => visible[item.id]?.key === item.key)
      .map(({ key, values }) => ({ key, values })) });
  if (!report.evidence) {
    out.countsUnavailable = true;
    return out;
  }
  for (const [id, code] of Object.entries(report.evidence)) {
    if (!visible[id]) continue;
    if (code.includes('r')) out.removed++;
    if (code.includes('u')) out.updated++;
    if (!code.includes('m')) continue;
    out.matched++;
    const problem = problems.find((k, i) => code.includes(String(i)));
    if (problem) out.skipped[problem] = (out.skipped[problem] || 0) + 1;
    if (code.includes('a')) out.added++;
    if (code.includes('x')) out.unknownCount++;
    if (code.includes('o')) out.skipped.overCap++;
  }
  return out;
}

export async function safeReport(report, rows, admin = true, known = {}) {
  if (!report) return null;
  const ids = new Set([...Object.keys(report.evidence || {}), ...rows.filter(jiraRow).map((c) => c.id)]);
  try {
    const visible = await jira.visibleIssues([...ids].filter((id) => !known[id]), { idsOnly: true });
    const map = { ...known, ...visible };
    const result = counts(report, map, rows, admin);
    if (admin && report.jqlError && result.errors.length) {
      result.errors = [await redactReferences(report.jqlError, map, true)];
    }
    return result;
  } catch {
    return { ...counts(report, {}, [], admin), countsUnavailable: true, partial: true,
      errors: ['Jira could not check which work items you can see. Try again.'] };
  }
}

// Issue keys in the predicate can refer to parents, undated work or
// excluded rows. Confirm them as the viewer even if the app has no row.
// For an error message we cannot rely on JQL syntax, so err on the side
// of hiding possible issue references, including quoted numeric ids.
async function redactReferences(text = '', map = {}, message = false) {
  const allowed = new Set(Object.values(map).flatMap((v) => [String(v.id), v.key?.toUpperCase()]));
  const operands = message ? [] : literals(text);
  const refs = [];
  let i = 0;
  for (const m of text.matchAll(/\b(?:[A-Z][A-Z0-9_]*-)?\d+\b/gi)) {
    while (i < operands.length && operands[i].end <= m.index) i++;
    const operand = operands[i];
    const field = operand?.start <= m.index ? operand.field : '';
    if (/^(labels|component|components|fixversion|affectedversion|version|versions)$/i.test(field)) continue;
    if (/^\d+$/.test(m[0])) {
      if (message) {
        // In Jira's own error text, short numbers are date parts or positions and cf[...] is a field id; a work item id
        // has five or more digits.
        const before = text.slice(0, m.index);
        if (m[0].length < 5 || /(?:cf\[|customfield_)$/i.test(before) || /(?:line|column|character|position|char)\s*$/i.test(before)) continue;
      } else if (!/^(issue|key|issuekey|issueid|id|parent|parentkey|epic link)$/i.test(field)) continue;
    }
    refs.push({ start: m.index, value: m[0].toUpperCase() });
  }
  const unknown = [...new Set(refs.map((r) => r.value).filter((v) => !allowed.has(v)))];
  if (unknown.length) {
    const visible = await jira.visibleIssues(unknown, { idsOnly: true, deadline: Date.now() + 3500 }).catch(() => ({}));
    for (const v of Object.values(visible)) {
      allowed.add(v.id);
      allowed.add(v.key?.toUpperCase());
    }
  }
  let out = '';
  let pos = 0;
  for (const { start, value } of refs) {
    if (allowed.has(value)) continue;
    out += text.slice(pos, start) + '[restricted]';
    pos = start + value.length;
  }
  return out + text.slice(pos);
}

export async function boardSource(s, vis, admin, rows = []) {
  return { mode: s.mode, jql: admin ? await redactReferences(s.jql, vis.map) : '', fields: fieldNames(s),
    lastSync: await safeReport(s.lastSync, rows, admin, vis.map) };
}

export async function options() {
  const [fields, types, projects, settings] = await Promise.all([
    jira.allFields(), jira.allIssueTypes(), jira.listProjects({ browse: true }), store.getSettings(),
  ]);
  const current = settings.source;
  if (current.mode === 'jira') {
    const rows = await store.listChanges();
    const visible = await jira.visibleIssues(rows.map((c) => c.id), { idsOnly: true }).catch(() => ({}));
    current.lastSync = await safeReport(current.lastSync, rows, true, visible);
    current.jql = await redactReferences(current.jql, visible);
  }
  return { ...discover(fields, types), current, projects: projects.map(({ key, name }) => ({ key, name })) };
}

function noteUnknown(report, id, parsed) {
  if (!parsed.unknown.length) return;
  report.unknownCount++;
  if (report.unknownCis.length >= 20) return;
  // Leave room for the continuation, rules and demo recovery records in
  // settings. Keep the row itself intact even if the sample has to stop.
  const entry = { id, key: parsed.key, values: parsed.unknown };
  if (Buffer.byteLength(JSON.stringify([...report.unknownCis, entry])) <= 48000) report.unknownCis.push(entry);
}

async function scan(state, source, { preview = false, automatic = false, cursor, deadline }) {
  const prior = new Map(state.changes.map((c) => [c.id, c]));
  const matcher = ciMatcher(state.topology);
  const report = cursor ? { ...structuredClone(source.lastSync), at: Date.now(), errors: [], partial: false } : blank();
  const sample = new Map();
  const demoIds = state.settings.demoSource ? new Set(state.settings.demoIds) : null;
  const evidence = report.evidence;
  const mark = (id, flags) => {
    if (evidence) evidence[id] = (evidence[id] || '') + flags;
  };
  const active = new Set(cursor?.active);
  const rows = new Map();
  const tokens = new Set();
  let token = cursor?.token;
  let pageCount = 0;
  let dirty = 0;
  let valid = cursor?.valid || 0;
  // Ignore duplicate hits, including when Jira changes the sort order during
  // a search. Only retain the first MAX candidates and existing schedule ids.
  const visited = new Set(active);
  while (!cursor?.draining) {
    let page;
    try { page = await jira.searchIssues(source.jql, fieldIds(source), token, deadline); }
    catch (e) {
      // Only a structured rejection of the search itself is suitable for
      // the administrator. Never echo transport bodies or bulk-fetch errors.
      if ([400, 422].includes(e.status) && (e.body?.errorMessages?.length || e.body?.errors)) e.jqlError = e.message;
      // A slow *next* page should not discard all progress and keep every
      // subsequent board load stuck at page one. Retry its token next time.
      if ((!automatic && !preview) || !pageCount || !(e.ambiguous || e.deferred)) throw e;
      break;
    }
    if (page.token && (tokens.has(page.token) || page.token === token || typeof page.token !== 'string' || page.token.length > 16000)) {
      throw new Error('Jira returned an invalid or repeated page token. Try syncing again.');
    }
    tokens.add(page.token);
    for (const issue of page.issues) {
      const id = String(issue.id);
      if ((demoIds && !demoIds.has(id)) || visited.has(id)) continue;
      visited.add(id);
      const parsed = parseIssue(issue, source, matcher, state.settings);
      report.matched++;
      if (preview) sample.set(id, parsed);
      mark(id, 'm');
      if (parsed.problem) {
        mark(id, String(problems.indexOf(parsed.problem)));
        report.skipped[parsed.problem] = (report.skipped[parsed.problem] || 0) + 1;
        continue;
      }
      if (parsed.unknown.length) mark(id, 'x');
      valid++;
      noteUnknown(report, id, parsed);
      if (prior.has(id) || rows.size < MAX) {
        const row = rowFrom(id, parsed, prior.get(id));
        if (Buffer.byteLength(JSON.stringify(row)) >= 240 * 1024) throw new Error('A change exceeds the Last Path storage limit. Reduce the CI field.');
        rows.set(id, row);
        if (prior.has(id)) active.add(id);
        if (JSON.stringify(prior.get(id)) !== JSON.stringify(row)) dirty++;
      } else mark(id, 'o');
    }
    token = page.token;
    pageCount++;
    if (!token || pageCount >= (automatic ? 12 : 50) || Date.now() + 400 >= deadline ||
        (automatic && dirty >= AUTO_BATCH)) break;
  }

  const absent = token ? [] : state.changes.filter((c) => jiraRow(c) && (!demoIds || demoIds.has(c.id)) && !active.has(c.id)).map((c) => c.id);
  const drop = automatic ? absent.slice(0, AUTO_BATCH) : absent;
  const draining = drop.length < absent.length;
  let room = MAX - prior.size + drop.length;
  const changes = [];
  for (const row of rows.values()) {
    const old = prior.get(row.id);
    if (!old && room <= 0) { mark(row.id, 'o'); continue; }
    if (!old) room--;
    active.add(row.id);
    if (JSON.stringify(old) === JSON.stringify(row)) continue;
    mark(row.id, old ? 'u' : 'a');
    if (old) report.updated++;
    else report.added++;
    changes.push(row);
  }
  for (const id of drop) mark(id, 'r');
  if (!preview) {
    const added = changes.filter((c) => !prior.has(c.id));
    for (let n = 0; n < added.length; n += 25) {
      await Promise.all(added.slice(n, n + 25).map(async (c) => {
        const minutes = await store.getBuffer(c.id);
        if (minutes != null) c.bufferMin = minutes;
      }));
    }
  }
  report.removed += drop.length;
  report.tracked = counted(state.changes) - drop.length + changes.filter((c) => prior.get(c.id)?.origin !== 'jira').length;
  report.skipped.overCap = Math.max(0, valid - active.size);
  report.continuing = !!token || draining;
  report.partial = report.continuing || report.skipped.overCap > 0;
  if (!preview && Buffer.byteLength(JSON.stringify(evidence || {})) > 95000) report.evidence = null;
  return { changes, drop, report, sample, cursor: token || draining ? { token, draining, active: [...active], valid } : null };
}

export async function preview(payload) {
  const result = { ok: false, count: 0, overCap: false, sample: [], skipped: blank().skipped };
  try {
    const source = mapping(payload);
    const [settings, topology, changes] = await Promise.all([store.getSettings(), store.getTopology(), store.listChanges()]);
    const state = { settings, topology, changes };
    const { report, sample, cursor } = await scan(state, source, { preview: true, deadline: Date.now() + 15000 });
    const visible = await jira.visibleIssues([...sample.keys()], { idsOnly: true });
    const allowed = [...sample].filter(([id]) => visible[id]);
    result.sample = allowed.slice(0, 10).map(([, { version, ...item }]) => ({
      ...item, ...(item.problem ? { problem: problemText[item.problem] } : {}),
    }));
    result.count = allowed.length;
    result.hiddenCount = sample.size - allowed.length;
    result.skipped = counts(report, visible, [], true).skipped;
    result.overCap = result.skipped.overCap > 0;
    result.partial = !!cursor;
    result.ok = true;
  } catch (e) { result.error = e.jqlError ? await redactReferences(e.jqlError, {}, true) : e.status ? searchError : e.message; }
  return result;
}

// Jira reads happen outside the writer. Re-evaluate once if another writer
// committed first. An interrupted replacement never publishes its mapping.
async function reconcile({ replacement, automatic = false, scheduled = false, full = false, deadline } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await store.readState();
    const { settings, changes } = state;
    if (automatic && (state.rolling || !stale(settings, scheduled))) return;
    if (replacement && settings.seeded) throw new Error('Remove the demo before changing the team search.');
    const source = replacement ?? settings.source;
    const next = { ...settings, source, syncGeneration: (settings.syncGeneration || 0) + 1 };
    delete next.sourceCursor;
    let diff;
    if (source.mode === 'manual') {
      if (!replacement) return blank();
      const converted = changes.filter(jiraRow).map(({ jiraVersion, ...row }) => ({ ...row, origin: 'manual' }));
      const evidence = Object.fromEntries(converted.map((c) => [c.id, 'u']));
      diff = { report: { ...blank(), evidence, updated: converted.length }, changes: converted, drop: [] };
    } else {
      try {
        const cursor = !replacement && !full && !source.lastSync?.errors?.length && settings.sourceCursor?.revision === state.revision ? settings.sourceCursor : null;
        diff = await scan(state, source, { automatic, cursor, deadline: deadline || Date.now() + (automatic ? 1600 : 15000) });
      } catch (e) {
        diff = { report: { ...blank(), errors: [searchError], partial: true,
          ...(e.jqlError ? { jqlError: e.jqlError } : {}), ...(e.deferred || e.ambiguous ? { timedOut: true } : {}) }, changes: [], drop: [] };
      }
    }
    const { drop, changes: writes, report, cursor } = diff;
    if (replacement && (cursor || report.errors.length)) {
      if (cursor) report.errors.push('The search did not finish. Narrow the JQL and save again.');
      return report;
    }
    report.at = Date.now();
    report.lastSuccessAt = report.partial ? source.lastSync?.lastSuccessAt ?? null : report.at;
    if (source.mode === 'jira') next.source = { ...source, lastSync: report };
    const committed = await store.withWriter(async () => {
      const live = await store.getSettings();
      // An unchanged search can advance the receipt or cursor without
      // changing any row. Do not retry an older scan over that newer result.
      if (live.syncGeneration !== settings.syncGeneration) return 'superseded';
      if (state.revision !== await store.getRevision()) return false;
      if (live.pendingDemo || live.removal || live.resetting) return false;
      if (replacement) {
        delete next.demoSource;
        delete next.demoWrittenAt;
      }
      // A completed page and its cursor must be published together.
      // Recording a no-op search must not invalidate a reviewed plan.
      const publish = replacement || writes.length || drop.length;
      if (cursor) next.sourceCursor = { ...cursor, revision: state.revision + (publish ? 1 : 0) };
      try {
        if (drop.length) await store.preserveBuffers(changes, drop);
        if (publish) await store.publish(writes, drop, next, { fromSync: !replacement });
        else await store.setSettings(next);
      } catch (error) {
        if (replacement || state.revision !== await store.getRevision()) throw error;
        // Keep the previous rows and restart the search next time. A failed commit must not
        // advertise the previous successful search as the latest attempt.
        Object.assign(report, blank(), { partial: true, errors: [storageError],
          lastSuccessAt: source.lastSync?.lastSuccessAt ?? null });
        delete next.sourceCursor;
        await store.setSettings(next);
      }
      return true;
    }, { wait: !automatic, maintenance: automatic });
    if (committed === 'superseded') {
      if (automatic) return;
      // Two explicit successful syncs can both finish. Re-read the
      // winning cursor so the second receipt counts only its own work.
      if (!full && !replacement && !report.errors.length) continue;
      // An apply or a save reads Jira again once; a second loss means someone else is really changing the schedule.
      if (attempt === 0) continue;
      throw new Error('Another sync finished first. Refresh and try again.');
    }
    if (committed) return report;
    if (automatic) return;
    if (replacement || full) break;
  }
  throw new Error('The schedule changed. Refresh and try again.');
}

export async function runSync(payload) {
  let replacement;
  try {
    if (payload) {
      if (payload.mode === 'manual') replacement = store.manualSource();
      else if (payload.mode === 'jira') replacement = mapping(payload, discover(await jira.allFields()));
      else throw new Error('Choose manual or Jira as the change source.');
    }
    const report = await reconcile({ replacement });
    const sync = await safeReport(report, await store.listChanges());
    if (report.errors.length && !report.jqlError) sync.errors = report.errors;
    return { ok: !sync.errors.length, sync, ...(sync.errors.length ? { error: sync.errors[0] } : {}) };
  } catch (e) {
    const error = e.status ? searchError : e.message;
    return { ok: false, error, sync: counts({ ...blank(), errors: [error], partial: true }, {}, [], true) };
  }
}

export async function refreshIfDue({ scheduled = false } = {}) {
  if (stale(await store.getSettings(), scheduled)) return reconcile({ automatic: true, scheduled });
}

// The pre-Apply report predates a PUT whose outcome is still unknown.
// Make even an immediate board reload or re-plan start a fresh search.
export async function requestRecheck() {
  await store.withWriter(async () => {
    const s = await store.getSettings();
    if (!eligible(s)) return;
    delete s.sourceCursor;
    s.syncGeneration = (s.syncGeneration || 0) + 1;
    s.source.lastSync = { ...(s.source.lastSync || blank()), partial: true, continuing: true };
    await store.setSettings(s);
  }, { wait: false });
}

export async function refreshForPlan(deadline) {
  if ((await store.getSettings()).source.mode !== 'jira') return;
  const report = await reconcile({ full: true, deadline });
  if (report.timedOut || Date.now() + 400 >= deadline) return { timedOut: true };
  if (report.partial || report.errors.length) throw new Error('Jira could not confirm the whole schedule. Check the search and plan again.');
}

// Restrict the lookup to the issue opened by the viewer. Strip only an
// unquoted trailing ORDER BY before enclosing the entire predicate in AND.
export async function lookup(id, state, deadline) {
  const s = state.settings.source;
  if (!eligible(state.settings) || !/^\d+$/.test(id)) return;
  if (state.settings.demoSource && !state.settings.demoIds.includes(id)) return;
  const order = /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|\border\s+by\b/gi;
  let predicate = s.jql;
  for (const match of s.jql.matchAll(order)) {
    if (/^order/i.test(match[0])) { predicate = s.jql.slice(0, match.index).trim(); break; }
  }
  const page = await jira.searchIssues(`id = ${id} AND (${predicate})`, fieldIds(s), undefined, deadline)
    .catch(() => { throw new Error('Jira could not check the change search. Try again or contact an administrator.'); });
  const hit = page.issues.find((i) => String(i.id) === id);
  if (!hit && page.token) throw new Error('Jira could not check this work item. Try again.');
  if (!hit) return { hint: 'not-in-jql' };
  // JQL decides membership. A direct user read avoids stale indexed dates.
  return readCurrent(id, state, deadline);
}

// A move already checked membership. When the PUT receipt is lost,
// confirm the actual fields directly, independent of search indexing.
export async function readCurrent(id, state, deadline) {
  const s = state.settings.source;
  const current = await jira.issueFields(id, fieldIds(s), deadline);
  const parsed = parseIssue(current, s, ciMatcher(state.topology), state.settings);
  const hint = parsed.problem === 'noDates' ? 'missing-dates' : parsed.problem;
  return { parsed, hint };
}

export async function refreshOne(id, state, hit, { reload = true } = {}) {
  if (!hit) return state;
  const prior = state.changes.find((c) => c.id === id);
  const parsed = hit.parsed;
  let row;
  if (parsed && !parsed.problem) {
    if (prior?.origin === 'jira' && matchesRow(parsed, prior) && prior.key === parsed.key && prior.summary === parsed.summary) return state;
    if (!prior && state.changes.length >= MAX) { hit.hint = 'overCap'; return state; }
    row = rowFrom(id, parsed, prior);
    if (!prior) {
      const buffer = await store.getBuffer(id);
      if (buffer != null) row.bufferMin = buffer;
    }
  } else if (!parsed || prior?.origin !== 'jira') return state;
  await store.withWriter(async () => {
    await store.checkRevision(state.revision);
    if (row) await store.putChange(row, { fromSync: true });
    else {
      await store.preserveBuffers([prior], [id]);
      await store.queueCleanup([id]);
      await store.deleteChanges([id], { fromSync: true });
    }
  });
  if (reload) return store.readState();
}
