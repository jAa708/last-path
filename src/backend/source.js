// Reconcile the administrator's JQL with KVS by stable issue id. A search
// page is never negative evidence. Only a completed traversal can retire
// missing issues. Page tokens and the bounded membership set stay private.
import { randomUUID } from 'node:crypto';
import * as store from './store.js';
import * as jira from './jira.js';
import { parseWork, replaceWork, sameWork } from './work.js';
import { literals } from './jql.js';
import { brokenDates, hasUndated, undatedItems, undatedPositions } from './undated.js';
import { OVERDUE_LOOKBACK_MS, overdueIndex, rebindOverdue } from './overdue.js';
import { affectedValues, ambiguousAssets, assetField, checkAssets, ciMatcher, discover, fieldIds, fieldNames, itemFieldBlank, mapping, parseIssue,
  rowFrom, matchesRow, prefixOf, prefixWarning, sameItems } from './fields.js';

const STALE_MS = 120000;
const MAX = store.MAX_CHANGES;
const AUTO_BATCH = 100;
// Preserve the previous 50 full pages of work for explicit saves and
// complete reads even when Jira chooses a smaller page size.
const SEARCH_LIMIT = 50 * 100;
const blank = () => ({
  at: Date.now(), matched: 0, tracked: 0, added: 0, updated: 0, removed: 0,
  skipped: { noDates: 0, badDates: 0, declined: 0, overCap: 0 },
  evidence: {}, undatedCis: [], unscopedUndated: 0, brokenDates: 0, unknownCis: [], unknownCount: 0, errors: [], partial: false,
});
const jiraRow = (c) => c.origin === 'jira';
// Only count work the viewer can browse, even on the administrator's page.
export const servicesOnlyCount = (rows, visible) => rows.filter((c) => c.servicesOnly && visible[c.id]).length;

export function servicesOnlyNote(row, source) {
  if (!row?.servicesOnly) return {};
  const field = source.ciField;
  const name = field?.name && field.name.length <= 80 ? field.name : 'the configured item field';
  const prefix = field?.kind === 'labels' ? ` using the prefix ${prefixOf(source)}` : '';
  return { servicesOnly: true,
    servicesOnlyWarning: 'Not checked · this change names services, not the items it takes down',
    servicesOnlyFix: `Add the items it takes down to ${name} in Jira${prefix} and re-check.` };
}

// Resolve the user's current field against the current map. Prefer ids,
// including a full service ARI or its service id. Duplicate names must
// never pick a service arbitrarily. These matches are for display only.
const scalar = (value) => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
const fold = (v) => scalar(v).toLowerCase().replace(/\s+/g, ' ');
const serviceId = (v) => /^ari:cloud:[^:]+::service\//i.test(v) ? v.split('/').at(-1) : v;
export function matchAffectedServices(values, services = []) {
  const ids = new Map();
  const names = new Map();
  const index = (table, raw, service) => {
    const key = fold(raw);
    if (key) table.set(key, table.has(key) && table.get(key) !== service ? null : service);
  };
  for (const service of services) {
    index(ids, service.id, service);
    index(ids, serviceId(service.id), service);
    index(names, service.name, service);
  }
  return values.map((entry) => {
    const raw = scalar(entry) || scalar(entry?.value);
    const id = scalar(entry?.id) || scalar(entry?.serviceId) || scalar(entry?.ari) || raw;
    const name = scalar(entry?.name) || scalar(entry?.serviceName) || scalar(entry?.displayName) || scalar(entry?.label);
    const byId = ids.has(fold(id)) ? ids.get(fold(id)) : ids.get(fold(serviceId(id)));
    const service = byId === undefined ? names.get(fold(name || raw)) : byId;
    return { ...(id ? { id } : {}), ...(name ? { name } : {}),
      ...(service ? { mapId: service.id, mapName: service.name || service.id } : {}) };
  });
}

// Long or repeated map names must leave room for the verdict and diagrams.
// Keep whole matches and disclose any services that only fit in Jira.
function sidebarServices(values, services) {
  if (!values.length) return {};
  const affectedServices = [];
  let room = 64 * 1024;
  for (const row of matchAffectedServices(values.slice(0, 100), services)) {
    room -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (room < 0) break;
    affectedServices.push(row);
  }
  return { affectedServices, affectedServicesOmitted: values.length - affectedServices.length };
}

// Upgrade existing Jira connections on their next read. Refresh the
// optional binding on a fresh hourly traversal as sites can add JSM later.
// A catalogue timeout must not block reads of dates, items or pins.
async function detectServices(source, deadline, refresh = false) {
  if (source.affectedServicesField !== undefined && !refresh) return;
  try {
    const fields = await jira.allFields(Math.min(Date.now() + 1000, (deadline ?? Infinity) - 500));
    source.affectedServicesField = discover(fields).affectedServicesField;
  } catch { /* Retain the last binding. The next sync can try discovery again. */ }
}

const eligible = (s) => s.source?.mode === 'jira' && !s.pendingDemo && !s.removal && !s.resetting;
// A map edit, a new draft or a report saved before we tracked its items
// needs a fresh search, even if a previous page still has a valid token.
const rescanCoverage = (s) => s.source?.lastSync?.overduePending ||
  (hasUndated(s) && (s.source.lastSync.undatedPending || !s.source.lastSync.undatedCis ||
    s.source.lastSync.unscopedUndated === undefined));
function stale(s, scheduled = false) {
  // Do not expire or re-import last week's demo while maintenance is due.
  if (s.demoSource && s.saturday && s.saturday <= Date.now() + 12 * 3600000) return false;
  const sync = s.source?.lastSync;
  if (sync?.errors?.length || sync?.continuing || rescanCoverage(s)) return eligible(s);
  const at = s.source?.lastSync?.at ?? (s.demoSource ? s.demoWrittenAt : null);
  // The hourly pass reads from Jira even if a board just synced. Respect
  // the demo's short indexing grace period after creating its work items.
  return eligible(s) && ((scheduled && !s.demoSource) || s.sourceCursor || at == null || Date.now() - at > STALE_MS);
}
const counted = (rows) => rows.filter(jiraRow).length;
// Change the token only on an explicit mapping replacement. An hourly
// sync should not invalidate an editor. An opaque token also avoids
// sending a fingerprint of hidden JQL operands to another administrator.
const versionOf = (settings) => settings.sourceVersion ?? 'initial';
const staleForm = 'The change source changed. Reload Last Path setup before saving.';
function checkSourceVersion(settings, version) {
  // Older callers can still connect a site which has never been set up.
  if (version === undefined && settings.source.mode === 'manual' && !settings.sourceVersion) return;
  if (version !== versionOf(settings)) throw new Error(staleForm);
}

// The private report associates each outcome with a stable id. Re-check
// Browse on every read, including a different administrator opening Setup.
// Never pass this index, app-wide counters or raw search errors to a client.
const problemText = {
  noDates: 'Missing planned start or end', badDates: 'Invalid dates or end before start',
  declined: 'Declined or cancelled', past: 'Ended more than 14 days ago',
};
const problems = Object.keys(problemText);
const problemFor = (code = '') => problems.find((k, i) => code.includes(String(i)));
export function changesWithoutDates(report) {
  return Object.entries(report?.evidence || {}).filter(([, code]) => code.includes('m') && !code.includes('r') &&
    ['noDates', 'badDates'].includes(problemFor(code))).map(([id]) => id);
}
// 'd' records a direct read between searches. It is not a search result
// and must never increment the viewer's matched or skipped totals. 'h' marks
// missing dates that affect coverage, including a possible implementation.
export const isUndatedIssue = (report, id) => {
  const code = report?.evidence?.[id];
  return !!code && (/[dh]/.test(code) || problemFor(code) === 'badDates');
};
// Older open changes, like undated ones, have no schedule row. An event
// that closes one must refresh the aggregate before clearing a warning.
export const isCoverageIssue = (report, id) => isUndatedIssue(report, id) || !!report?.evidence?.[id]?.includes('l');
const searchError = 'Jira could not finish the search. Check the JQL, fields and project access.';
const storageError = 'Last Path could not save the sync. Try again.';
function counts(report, visible, rows, admin) {
  if (!report) return null;
  const out = blank();
  delete out.evidence;
  delete out.undatedCis;
  delete out.unscopedUndated;
  delete out.brokenDates;
  const tracked = new Set(rows.filter((c) => jiraRow(c) && visible[c.id]).map((c) => c.id));
  const { at, partial, lastSuccessAt, continuing } = report;
  if (report.pinWarning) out.pinWarning = jira.pinWarning;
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
    const problem = problemFor(code);
    if (problem) out.skipped[problem] = (out.skipped[problem] || 0) + 1;
    if (code.includes('a')) out.added++;
    if (code.includes('x')) out.unknownCount++;
    if (code.includes('o') && !continuing) out.skipped.overCap++;
  }
  return out;
}

function unavailable(report, admin) {
  // A failed permission lookup can hide the entire receipt, but cannot
  // undo a successful commit or turn it into a failed Jira search.
  return { ...counts(report, {}, [], admin), countsUnavailable: true, partial: true };
}

export async function safeReport(report, rows, admin = true, known = {}) {
  if (!report) return null;
  const ids = new Set([...Object.keys(report.evidence || {}), ...rows.filter(jiraRow).map((c) => c.id)]);
  try {
    const visible = await jira.visibleIssues([...ids].filter((id) => !known[id]), { idsOnly: true, deadline: Date.now() + 3500 });
    const map = { ...known, ...visible };
    const result = counts(report, map, rows, admin);
    if (admin && report.jqlError && result.errors.length) {
      result.errors = [await redactReferences(report.jqlError, map, true)];
    }
    return result;
  } catch { return unavailable(report, admin); }
}

// Issue keys in the predicate can refer to parents, undated work or
// excluded rows. Confirm them as the viewer even if the app has no row.
// For an error message we cannot rely on JQL syntax, so err on the side
// of hiding possible issue references, including quoted numeric ids.
export async function redactReferences(text = '', map = {}, message = false, deadline = Date.now() + 3500) {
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
    const visible = await jira.visibleIssues(unknown, { idsOnly: true, deadline }).catch(() => ({}));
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
    prefixWarning: prefixWarning(s), lastSync: await safeReport(s.lastSync, rows, admin, vis.map) };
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
    if (current.pinJql) current.pinJql = await redactReferences(current.pinJql, visible);
  }
  // Prefer the site's read-only Assets fields for the team's search. The
  // demo also uses discover(), but must populate a writable field at creation.
  const catalogue = discover(fields, types);
  const assets = catalogue.ciFields.filter((field) => field.kind === 'assets');
  if (assets.length) {
    catalogue.ciFields = [...assets, ...catalogue.ciFields.filter((field) => field.kind !== 'assets')];
    catalogue.suggested = { ...catalogue.suggested, ciField: assets[0], ciPrefix: '' };
  }
  return { ...catalogue, current, sourceVersion: versionOf(settings), prefixWarning: prefixWarning(current),
    projects: projects.map(({ key, name }) => ({ key, name })) };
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

// Revoke numeric guesses on *both* sides of an ambiguity in the same
// publication. Do not mark a row seen in JQL just because a peer on
// another page invalidated its guess.
function reconcileAssets(snapshot, writes, report, topology, sample) {
  const ambiguous = ambiguousAssets(snapshot);
  if (!ambiguous.size) return writes;
  const updated = new Map(writes.map((c) => [c.id, c]));
  for (const row of snapshot) {
    const next = checkAssets(row, ambiguous, topology);
    if (next === row) continue;
    updated.set(row.id, next);
    const flags = report?.evidence?.[row.id];
    if (flags?.includes('m') && !flags.includes('x')) {
      report.evidence[row.id] += 'x';
      noteUnknown(report, row.id, { key: row.key, unknown: next.cis.filter((v) => !row.cis.includes(v)) });
    }
  }
  if (sample) for (const [id, item] of sample) sample.set(id, checkAssets(item, ambiguous, topology));
  return [...updated.values()];
}

// Mapping a Jira name to a CI loses the original spelling. Re-read the
// mapped field directly before previewing or publishing a different map.
// No search membership, dates, overrides, pins or manual rows change here.
// The caller checks revision and syncGeneration under the writer before
// publishing these rows together with the topology in one transaction.
export async function prepareMapRefresh(topology, deadline = Date.now() + 10000) {
  const { changes, settings, revision, topology: currentTopology, windows, rolling } = await store.readState();
  const { syncGeneration, source } = settings;
  const rows = [];
  const team = new Set(settings.teamIds);
  // Rebinding replaces cis and assetRefs on the candidate rows. Preserve
  // the originals so the hourly map read can detect *new* orphan pairs.
  const jiraRows = changes.filter(jiraRow).map((row) => ({ ...row }));
  const matcher = ciMatcher(topology);
  const report = source.lastSync;
  if (settings.manualOverdue) settings.manualOverdue = rebindOverdue(settings.manualOverdue, currentTopology, topology);
  if (report) {
    // Drafts have no row to rebind. Keep the positions of surviving ids
    // aligned with the new map and re-read Jira for new or renamed items.
    if (JSON.stringify(topology.cis) !== JSON.stringify(currentTopology.cis)) {
      if (hasUndated(settings)) {
        report.undatedCis = undatedPositions(new Set(undatedItems(settings, currentTopology)), topology);
        report.undatedPending = true;
      }
      if (report.overdueThrough?.length || report.unmappedOverdue) {
        report.overdueThrough = rebindOverdue(report.overdueThrough || [], currentTopology, topology);
        report.overduePending = true;
      }
    }
    report.unknownCis = [];
    report.unknownCount = 0;
  }
  async function rebind(tracked, mapping, current) {
    await detectServices(mapping, deadline);
    const field = mapping.ciField.id;
    for (let offset = 0; offset < tracked.length; offset += 100) {
      const chunk = tracked.slice(offset, offset + 100);
      const byId = new Map(chunk.map((row) => [row.id, row]));
      const fields = [...new Set([field, 'labels', mapping.affectedServicesField?.id].filter(Boolean))];
      const issues = await jira.trackedIssues([...byId.keys()], fields, deadline, assetField(mapping));
      for (const issue of issues) {
        if (issue.fields[field] === undefined) throw new Error('Missing Jira field');
        const row = byId.get(String(issue.id));
        const assetRefs = [];
        const parsed = matcher.parse(issue.fields[field], mapping, undefined, assetRefs);
        const items = [...parsed.cis, ...parsed.unknown];
        const servicesOnly = !items.length && affectedValues(issue.fields, mapping).length > 0;
        const itemsBlank = itemFieldBlank(issue.fields[field], mapping);
        if (!items.length) items.push('(no configuration items)');
        if (!!row.itemsBlank !== itemsBlank || !!row.servicesOnly !== servicesOnly || !sameItems(row.cis, items) || JSON.stringify(row.assetRefs || []) !== JSON.stringify(assetRefs)) {
          // Recalculate percentage limits when aliases collapse into fewer items.
          if (row.cis.length !== items.length && row.end + (row.bufferMin ?? settings.bufferMin) * 60000 > Date.now()) {
            if (!Array.isArray(issue.fields.labels) && row.batchSize) throw new Error('Missing Jira labels');
            if (Array.isArray(issue.fields.labels)) replaceWork(row, parseWork(issue.fields.labels, items.length, row.start, row.end));
          }
          row.cis = items;
          if (servicesOnly) row.servicesOnly = true;
          else delete row.servicesOnly;
          if (itemsBlank) row.itemsBlank = true;
          else delete row.itemsBlank;
          if (assetRefs.length) row.assetRefs = assetRefs;
          else delete row.assetRefs;
          rows.push(row);
        }
        if (!current || !report) continue;
        if (report.evidence?.[row.id]) {
          report.evidence[row.id] = report.evidence[row.id].replace(/x/g, '') + (parsed.unknown.length ? 'x' : '');
        }
        noteUnknown(report, row.id, { key: issue.key, unknown: parsed.unknown });
      }
    }
  }
  try {
    // A live demo and the preserved installation can use different
    // mappings. Never interpret one side with the other's Jira field.
    const live = jiraRows.filter((row) => !team.has(row.id));
    const saved = jiraRows.filter((row) => team.has(row.id));
    if (live.length) await rebind(live, source, true);
    if (saved.length) await rebind(saved, (await store.teamSetup()).settings.source, false);
  } catch {
    throw new Error('Jira could not confirm the items for this map. Sync the changes and preview again.');
  }
  const writes = reconcileAssets(jiraRows, rows, report, topology);
  const byId = new Map(writes.map((c) => [c.id, c]));
  return { changes: changes.map((c) => byId.get(c.id) || c), rows: writes, settings, revision, syncGeneration,
    currentTopology, currentChanges: changes, windows, rolling };
}

// A saved rollback can add up to 480 minutes. Filter out older rows
// before looking up overrides for those near the review boundary.
const olderOpen = (parsed, prior, now) => parsed?.problem === 'past' && (parsed.jiraOpen ?? prior?.jiraOpen) &&
  parsed.end >= now - OVERDUE_LOOKBACK_MS - 480 * 60000;

async function scan(state, source, { preview = false, replacing = false, automatic = false, cursor, deadline }) {
  // Validate the complete optional JQL (including its sort) even when
  // the main search is empty. Never return the pin search's own results.
  if (source.pinJql && (preview || replacing)) {
    try { await jira.searchIssues(source.pinJql, ['summary'], undefined, deadline); }
    catch (e) {
      if ([400, 422].includes(e.status) && (e.body?.errorMessages?.length || e.body?.errors)) {
        e.jqlError = 'Keep-in-place search · ' + e.message;
      }
      throw e;
    }
  }
  const prior = new Map(state.changes.map((c) => [c.id, c]));
  const matcher = ciMatcher(state.topology);
  const report = cursor ? { ...structuredClone(source.lastSync), at: Date.now(), errors: [], partial: false } : blank();
  const skippedItems = new Set((cursor?.undatedCis || []).map((i) => state.topology.cis[i].id));
  let unscopedUndated = cursor?.unscopedUndated || 0;
  const overdue = overdueIndex(state.topology, cursor?.overdueThrough);
  delete report.timedOut;
  const query = jira.sourceJql(source);
  // A pin lookup is optional on reads. Commit the successful main page
  // and its token even when the secondary lookup runs out of time.
  // Do not keep retrying a broken rule for every page of this invocation.
  let pinFailed = false;
  async function pinsFor(ids) {
    if (pinFailed) return;
    try { return await jira.pinMatches(source.pinJql, ids, deadline); }
    catch (error) {
      if (preview || replacing) throw error;
      report.pinWarning = jira.pinWarning;
      pinFailed = true;
    }
  }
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
  let received = 0;
  let dirty = 0;
  let valid = cursor?.valid || 0;
  // Ignore duplicate hits, including when Jira changes the sort order during
  // a search. Only retain the first MAX candidates and existing schedule ids.
  const visited = new Set(active);
  while (!cursor?.draining) {
    let page;
    try { page = await jira.searchIssues(query, fieldIds(source), token, deadline, { asset: assetField(source) }); }
    catch (e) {
      // Only a structured rejection of the search itself is suitable for
      // the administrator. Never echo transport bodies or bulk-fetch errors.
      if ([400, 422].includes(e.status) && (e.body?.errorMessages?.length || e.body?.errors)) e.jqlError = e.message;
      // A slow *next* page should not discard all progress and keep every
      // subsequent board load stuck at page one. Retry its token next time.
      if ((!automatic && !preview) || (!pageCount && !cursor) || !(e.ambiguous || e.deferred)) throw e;
      report.timedOut = true;
      break;
    }
    if (page.token && (tokens.has(page.token) || page.token === token || typeof page.token !== 'string' || page.token.length > 16000)) {
      throw new Error('Jira returned an invalid or repeated page token. Try syncing again.');
    }
    tokens.add(page.token);
    const pins = await pinsFor(page.issues.map((item) => String(item.id)));
    const older = [];
    for (const issue of page.issues) {
      const id = String(issue.id);
      if ((demoIds && !demoIds.has(id)) || visited.has(id)) continue;
      visited.add(id);
      const parsed = parseIssue(issue, source, matcher, state.settings, prior.get(id));
      parsed.searchPinned = pins?.has(id) ?? !!prior.get(id)?.searchPinned;
      report.matched++;
      if (preview) sample.set(id, parsed);
      mark(id, 'm');
      if (parsed.problem) {
        // Rows beyond the schedule retention period still matter when
        // open. Include the longest allowed rollback at the lower bound.
        const previous = prior.get(id);
        if (!preview && !demoIds && olderOpen(parsed, previous, report.at)) {
          if (parsed.unknown.length) report.unmappedOverdue = true;
          if (parsed.cis.length) older.push({ id, cis: parsed.cis, end: parsed.end, bufferMin: previous?.bufferMin });
          mark(id, 'l');
        }
        // Unknown Jira values, cancelled work and service-only references
        // are not evidence of a dependency on any particular map item.
        if (brokenDates(parsed)) {
          for (const ci of parsed.cis) skippedItems.add(ci);
          report.brokenDates = (report.brokenDates || 0) + 1;
          if (parsed.unscopedUndated && !evidence?.[id]?.includes('z')) {
            unscopedUndated++;
            mark(id, 'z');
          }
        }
        mark(id, String(problems.indexOf(parsed.problem)) + (parsed.problem === 'noDates' && brokenDates(parsed) ? 'h' : ''));
        report.skipped[parsed.problem] = (report.skipped[parsed.problem] || 0) + 1;
        continue;
      }
      if (parsed.unknown.length) mark(id, 'x');
      valid++;
      noteUnknown(report, id, parsed);
      if (prior.has(id) || rows.size < MAX) {
        const row = rowFrom(id, parsed, prior.get(id));
        if (Buffer.byteLength(JSON.stringify(row)) >= 240 * 1024) throw new Error('A change exceeds the Last Path storage limit. Shorten the configuration item field.');
        rows.set(id, row);
        if (prior.has(id)) active.add(id);
        if (JSON.stringify(prior.get(id)) !== JSON.stringify(row)) dirty++;
      } else mark(id, 'o');
    }
    for (let i = 0; i < older.length; i += 25) {
      const batch = older.slice(i, i + 25);
      const buffers = await store.getLookBackBuffers(batch.map((c) => c.id), {});
      batch.forEach((c, j) => overdue.add(c.cis, c.end, c.bufferMin ?? buffers[j] ?? state.settings.bufferMin));
    }
    token = page.token;
    pageCount++;
    received += page.issues.length;
    if (!token || pageCount >= (automatic ? 12 : preview ? 50 : SEARCH_LIMIT) || received >= SEARCH_LIMIT || Date.now() + 400 >= deadline ||
        (automatic && dirty >= AUTO_BATCH)) break;
  }

  const absent = token ? [] : state.changes.filter((c) => jiraRow(c) && (!demoIds || demoIds.has(c.id)) && !active.has(c.id)).map((c) => c.id);
  const drop = automatic ? absent.slice(0, AUTO_BATCH) : absent;
  const draining = drop.length < absent.length;
  let room = MAX - prior.size + drop.length;
  let changes = [];
  for (const row of rows.values()) {
    const old = prior.get(row.id);
    if (!old && room <= 0) { mark(row.id, 'o'); continue; }
    if (!old) room--;
    active.add(row.id);
    if (JSON.stringify(old) === JSON.stringify(row)) continue;
    changes.push(row);
  }
  for (const id of drop) mark(id, 'r');
  if (assetField(source)) {
    const snapshot = new Map(prior);
    for (const row of changes) snapshot.set(row.id, row);
    for (const id of drop) snapshot.delete(id);
    changes = reconcileAssets([...snapshot.values()].filter(jiraRow), changes, report, state.topology, sample)
      .filter((row) => JSON.stringify(prior.get(row.id)) !== JSON.stringify(row));
  }
  for (const row of changes) {
    const old = prior.has(row.id);
    mark(row.id, old ? 'u' : 'a');
    if (old) report.updated++;
    else report.added++;
  }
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
  // A manually scheduled change can match the site's keep-in-place rule
  // without belonging to the Jira source. Refresh those pins once at the
  // end of the traversal, without affecting the source membership counts.
  if (!preview && !token && !draining && !demoIds) {
    const manual = state.changes.filter((c) => !jiraRow(c) && !rows.has(c.id) && (source.pinJql || c.searchPinned));
    const pins = await pinsFor(manual.map((c) => c.id));
    if (pins) for (const row of manual) {
      const searchPinned = pins.has(row.id);
      if (searchPinned === !!row.searchPinned) continue;
      const labelPinned = row.labelPinned ?? (!row.searchPinned && !!row.pinned);
      changes.push({ ...row, labelPinned, searchPinned, pinned: labelPinned || searchPinned });
    }
  }
  report.undatedCis = undatedPositions(skippedItems, state.topology);
  report.unscopedUndated = unscopedUndated;
  report.overdueThrough = overdue.entries();
  report.skipped.overCap = Math.max(0, valid - active.size);
  // At capacity, an early page cannot evict unseen rows. The final
  // retirement batch may free room for just those earlier matches.
  // Restart at page one immediately on the next pass (no stale wait,
  // no terminal cursor, and no retained copies of oversized Jira rows).
  const refill = room > 0 && report.skipped.overCap > 0;
  report.continuing = !!token || draining || refill;
  report.partial = report.continuing || report.skipped.overCap > 0;
  if (!preview && Buffer.byteLength(JSON.stringify(evidence || {})) > 95000) report.evidence = null;
  return { changes, drop, report, sample, cursor: token || draining ? { token, draining, active: [...active], valid } : null };
}

export async function preview(payload) {
  const result = { ok: false, count: 0, overCap: false, sample: [], skipped: blank().skipped };
  try {
    const source = mapping(payload, discover(await jira.allFields()));
    const [settings, topology, changes] = await Promise.all([store.getSettings(), store.getTopology(), store.listChanges()]);
    const state = { settings, topology, changes };
    const { report, sample, cursor } = await scan(state, source, { preview: true, deadline: Date.now() + 15000 });
    const visible = await jira.visibleIssues([...sample.keys()], { idsOnly: true, deadline: Date.now() + 3500 });
    const allowed = [...sample].filter(([id]) => visible[id]);
    result.sample = allowed.slice(0, 10).map(([, { version, assetRefs, jiraOpen, possiblyActive, unscopedUndated, ...item }]) => ({
      ...item, ...servicesOnlyNote(item, source), labelPinned: item.pinned, pinned: item.pinned || item.searchPinned,
      ...(item.problem ? { problem: problemText[item.problem] } : {}),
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
async function reconcile({ replacement, sourceVersion, automatic = false, scheduled = false, full = false, deadline } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await store.readState();
    const { settings, changes } = state;
    if (automatic && (state.rolling || !stale(settings, scheduled))) return;
    if (replacement && settings.seeded) throw new Error('Remove the demo before changing the team search.');
    if (replacement) checkSourceVersion(settings, sourceVersion);
    const source = replacement ?? settings.source;
    const next = { ...settings, source, syncGeneration: (settings.syncGeneration || 0) + 1 };
    delete next.sourceCursor;
    let diff;
    if (source.mode === 'manual') {
      if (!replacement) return blank();
      const converted = changes.filter((c) => jiraRow(c) || c.searchPinned != null).map(({ jiraVersion, assetRefs, servicesOnly, itemsBlank, searchPinned, labelPinned, ...row }) =>
        ({ ...row, pinned: searchPinned ? !!labelPinned : row.pinned, origin: 'manual' }));
      const evidence = Object.fromEntries(converted.map((c) => [c.id, 'u']));
      diff = { report: { ...blank(), evidence, updated: converted.length }, changes: converted, drop: [] };
    } else {
      try {
        const cursor = !replacement && !full && !source.lastSync?.errors?.length && !rescanCoverage(settings) &&
          settings.sourceCursor?.revision === state.revision ? settings.sourceCursor : null;
        const until = deadline || Date.now() + (automatic ? 1600 : 15000);
        if (!replacement && !settings.demoSource && !cursor) await detectServices(source, until, scheduled);
        diff = await scan(state, source, { automatic, cursor, replacing: !!replacement, deadline: until });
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
    // A failed read is not evidence that a draft was fixed or removed.
    // Keep coverage without copying old counts into this failed receipt.
    const priorCoverage = source.lastSync?.undatedCis || [];
    const priorUnscoped = source.lastSync?.unscopedUndated || 0;
    const priorOverdue = source.lastSync?.overdueThrough || [];
    const onFailure = hasUndated(settings) ? { undatedCis: priorCoverage, unscopedUndated: priorUnscoped, undatedPending: true } : {};
    if (priorOverdue.length) onFailure.overdueThrough = priorOverdue;
    if (report.errors.length) Object.assign(report, onFailure);
    if (cursor) {
      // During a traversal keep both old and newly discovered gaps live.
      // Only the current search's item set continues to the next page.
      cursor.undatedCis = report.undatedCis;
      cursor.unscopedUndated = report.unscopedUndated;
      // The two reads can cover the same draft. Never add their counts.
      report.unscopedUndated = Math.max(priorUnscoped, report.unscopedUndated);
      cursor.overdueThrough = report.overdueThrough;
      const overdue = overdueIndex(state.topology, priorOverdue);
      overdue.merge(report.overdueThrough);
      report.overdueThrough = overdue.entries();
      report.undatedCis = [...new Set([...priorCoverage, ...report.undatedCis])].sort((a, b) => a - b);
    }
    if (source.mode === 'jira') next.source = { ...source, lastSync: report };
    const committed = await store.withWriter(async () => {
      const live = await store.getSettings();
      if (replacement) checkSourceVersion(live, sourceVersion);
      // An unchanged search can advance the receipt or cursor without
      // changing any row. Do not retry an older scan over that newer result.
      if (live.syncGeneration !== settings.syncGeneration) return 'superseded';
      if (state.revision !== await store.getRevision()) return false;
      if (live.pendingDemo || live.removal || live.resetting) return false;
      if (replacement) {
        next.sourceVersion = randomUUID();
        delete next.demoSource;
        delete next.demoWrittenAt;
      }
      // A completed page and its cursor must be published together.
      // Recording a no-op search must not invalidate a reviewed plan.
      const publish = replacement || writes.length || drop.length ||
        priorUnscoped !== report.unscopedUndated ||
        JSON.stringify(priorOverdue) !== JSON.stringify(report.overdueThrough || []) ||
        JSON.stringify(priorCoverage) !== JSON.stringify(report.undatedCis);
      if (cursor) next.sourceCursor = { ...cursor, revision: state.revision + (publish ? 1 : 0) };
      // On a wide map, the cursor and the public-count evidence can
      // compete for storage. Keep coverage and omit the optional counts.
      if (report.evidence && Buffer.byteLength(JSON.stringify(next)) >= 240 * 1024) report.evidence = null;
      try {
        if (drop.length) await store.preserveBuffers(changes, drop);
        if (publish) await store.publish(writes, drop, next, { fromSync: !replacement });
        else await store.setSettings(next);
      } catch (error) {
        if (replacement || state.revision !== await store.getRevision()) throw error;
        // Keep the previous rows and restart the search next time. A failed commit must not
        // advertise the previous successful search as the latest attempt.
        Object.assign(report, blank(), onFailure, { partial: true, errors: [storageError],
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
    const report = await reconcile({ replacement, sourceVersion: payload?.sourceVersion });
    let sync;
    try { sync = await safeReport(report, await store.listChanges()); }
    catch { sync = unavailable(report, true); }
    if (report.errors.length && !report.jqlError) sync.errors = report.errors;
    return { ok: !sync.errors.length, sync, ...(sync.errors.length ? { error: sync.errors[0] } : {}) };
  } catch (e) {
    const error = e.status ? searchError : e.message;
    return { ok: false, error, sync: counts({ ...blank(), errors: [error], partial: true }, {}, [], true) };
  }
}

export async function refreshIfDue({ scheduled = false, deadline } = {}) {
  if (!stale(await store.getSettings(), scheduled)) return;
  if (!scheduled) return reconcile({ automatic: true, deadline });
  // No interactive viewer will immediately load the next page. Advance
  // the cursor in bounded commits while the hourly invocation has time,
  // leaving its remaining budget for publishing verdicts. Never begin
  // another scan after completion or after another writer wins a race.
  const until = deadline ?? Date.now() + 13000;
  const passes = 2 * Math.ceil(MAX / AUTO_BATCH) + 2;
  let report;
  for (let n = 0; n < passes && Date.now() + 800 < until; n++) {
    report = await reconcile({ automatic: true, scheduled, deadline: until });
    if (!report?.continuing || report.errors.length || report.timedOut) break;
  }
  return report;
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
  if (report.pinWarning) throw new Error(jira.pinFailure);
  if (report.partial || report.errors.length) throw new Error('Jira could not confirm the whole schedule. Check the search and plan again.');
}

// An issue indexed outside a destination may already have moved into
// it. Read every tracked Jira row directly and check both sets of dates,
// including rollback on both sides. The app can consider hidden neighbours
// without ever returning their identity or fields to the proposer.
export async function confirmDestinations(state, moves, deadline) {
  const { source, bufferMin, seeded } = state.settings;
  if (source.mode !== 'jira' || !moves.length) return;
  const byId = new Map(state.changes.map((c) => [c.id, c]));
  const tracked = state.changes.filter((c) => jiraRow(c) && (!seeded || c.demo));
  const selected = new Set(moves.map((m) => m.id));
  const end = (slot, row) => slot.end + (row?.bufferMin ?? bufferMin) * 60000;
  const destinations = moves.map(({ id, to }) => [to.start, end(to, byId.get(id))]);
  const touches = (slot, row) => destinations.some(([a, b]) => slot.start < b && end(slot, row) > a);
  const matcher = ciMatcher(state.topology);
  const changed = 'The schedule changed in Jira since this plan; plan again.';
  const ambiguous = ambiguousAssets(tracked);
  // Keep the preflight within Apply's shared deadline. Limit concurrency
  // and avoid loading every issue payload into memory at once.
  for (let offset = 0; offset < tracked.length; offset += 300) {
    if (Date.now() + 250 >= deadline) return { timedOut: true };
    const batches = [];
    for (let i = offset; i < Math.min(offset + 300, tracked.length); i += 100) {
      const ids = tracked.slice(i, i + 100).map((c) => c.id);
      batches.push(jira.trackedIssues(ids, fieldIds(source), deadline, assetField(source)));
    }
    const results = await Promise.allSettled(batches);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure) {
      const e = failure.reason;
      if (e.deferred || e.ambiguous || Date.now() + 250 >= deadline) return { timedOut: true };
      throw new Error('Jira could not confirm all tracked changes. Plan again.');
    }
    for (const issue of results.flatMap((r) => r.value)) {
      const row = byId.get(String(issue.id));
      const parsed = checkAssets(parseIssue(issue, source, matcher, state.settings), ambiguous, state.topology);
      if (JSON.stringify(parsed.assetRefs) !== JSON.stringify(row.assetRefs)) throw new Error(changed);
      if (parsed.start == null || parsed.end == null || parsed.end <= parsed.start) throw new Error(changed);
      if (!selected.has(row.id) && !touches(row, row) && !touches(parsed, row)) continue;
      if (parsed.problem || parsed.start !== row.start || parsed.end !== row.end ||
          !sameWork(parsed, row) || !sameItems(rowFrom(row.id, parsed).cis, row.cis)) throw new Error(changed);
    }
  }
}

// Restrict the lookup to the issue opened by the viewer. Strip only an
// unquoted trailing ORDER BY before enclosing the entire predicate in AND.
export async function lookup(id, state, deadline) {
  const s = state.settings.source;
  if (!eligible(state.settings) || !/^\d+$/.test(id)) return;
  if (state.settings.demoSource && !state.settings.demoIds.includes(id)) return;
  const predicate = jira.predicateOf(jira.sourceJql(s));
  const page = await jira.searchIssues(`id = ${id} AND (${predicate})`, fieldIds(s), undefined, deadline, { asset: assetField(s) })
    .catch(() => { throw new Error('Jira could not check the change search. Try again or contact an administrator.'); });
  const hit = page.issues.find((i) => String(i.id) === id);
  if (!hit && page.token) throw new Error('Jira could not check this work item. Try again.');
  if (!hit) return { hint: 'not-in-jql' };
  // JQL decides membership. A direct user read avoids stale indexed dates.
  const result = await readCurrent(id, state, deadline);
  // New rows have no saved pin to show. This optional lookup belongs to
  // discovery, never to recovery of a write whose receipt was lost.
  if (s.pinJql && !state.changes.some((c) => c.id === id)) {
    const until = Math.min(deadline ?? Infinity, Date.now() + 2500);
    try { result.parsed.searchPinned = (await jira.pinMatches(s.pinJql, [id], until)).has(id); }
    catch { result.pinWarning = jira.pinWarning; }
  }
  return result;
}

// A move already checked membership. When the PUT receipt is lost,
// confirm the actual fields directly, independent of search indexing.
export async function readCurrent(id, state, deadline, { asAppIdentity = false } = {}) {
  const s = state.settings.source;
  if (!state.settings.demoSource) await detectServices(s, deadline);
  const current = await jira.issueFields(id, fieldIds(s), deadline, asAppIdentity, assetField(s));
  const prior = state.changes.find((c) => c.id === id);
  let parsed = parseIssue(current, s, ciMatcher(state.topology), state.settings, prior);
  if (parsed.assetRefs) {
    const peers = state.changes.filter((c) => c.id !== id && jiraRow(c));
    parsed = checkAssets(parsed, ambiguousAssets([...peers, parsed]), state.topology);
  }
  parsed.searchPinned = !!s.pinJql && !!prior?.searchPinned;
  const hint = parsed.problem === 'noDates' ? 'missing-dates' : parsed.problem;
  const display = asAppIdentity ? {} : sidebarServices(affectedValues(current.fields, s), state.topology.services);
  return { parsed, hint, ...display, ...(!asAppIdentity && { jiraSummary: current.fields.summary }) };
}

export async function refreshOne(id, state, hit, { reload = true } = {}) {
  if (!hit) return state;
  const prior = state.changes.find((c) => c.id === id);
  const parsed = hit.parsed;
  const sync = state.settings.source.lastSync;
  const older = !state.settings.demoSource && olderOpen(parsed, prior, Date.now());
  // The editor may already have saved a corrected draft as a normal row.
  // Only a full search can rule out other drafts on the very same items.
  const checkDrafts = hasUndated(state.settings) && !sync.undatedPending &&
    (!prior || isUndatedIssue(sync, id));
  let row;
  if (parsed && !parsed.problem) {
    if (!checkDrafts && prior?.origin === 'jira' && matchesRow(parsed, prior) && !!parsed.servicesOnly === !!prior.servicesOnly &&
        !!parsed.itemsBlank === !!prior.itemsBlank &&
        (parsed.jiraOpen === undefined || parsed.jiraOpen === prior.jiraOpen) &&
        !!parsed.searchPinned === !!prior.searchPinned && prior.key === parsed.key && prior.summary === parsed.summary) return state;
    if (!prior && state.changes.length >= MAX) { hit.hint = 'overCap'; return state; }
    row = rowFrom(id, parsed, prior);
    if (!prior) {
      const buffer = await store.getBuffer(id);
      if (buffer != null) row.bufferMin = buffer;
    }
  } else if (!parsed || prior?.origin !== 'jira') {
    if (prior || (!older && !brokenDates(parsed))) return state;
    // A newly discovered draft can already be covered by the last sync.
    if (!older && hasUndated(state.settings)) {
      const known = new Set(undatedItems(state.settings, state.topology));
      if (parsed.cis.every((ci) => known.has(ci)) && (!parsed.unscopedUndated ||
          (sync.unscopedUndated && (sync.undatedPending || sync.evidence?.[id]?.includes('z'))))) return state;
    }
  }
  await store.withWriter(async () => {
    await store.checkRevision(state.revision);
    if (older) {
      // The sidebar can see an old date before the next search. Publish
      // the warning in the same transaction that retires the booking.
      const live = await store.getSettings();
      const report = live.source.lastSync ??= blank();
      const index = overdueIndex(state.topology, report.overdueThrough);
      index.add(parsed.cis, parsed.end, prior?.bufferMin ?? await store.getBuffer(id) ?? live.bufferMin);
      const entries = index.entries();
      if (!prior && JSON.stringify(entries) === JSON.stringify(report.overdueThrough || [])) return;
      report.overdueThrough = entries;
      report.overduePending = true;
      if (report.evidence && !report.evidence[id]?.includes('l')) {
        const evidence = { ...report.evidence, [id]: (report.evidence[id] || '') + 'l' };
        if (Buffer.byteLength(JSON.stringify(evidence)) <= 95000) report.evidence = evidence;
      }
      if (prior) await store.preserveBuffers([prior], [id]);
      await store.publish([], prior ? [id] : [], live, { fromSync: true });
    } else if (brokenDates(parsed)) {
      // A sidebar or workflow read can discover lost dates before the
      // next scheduled scan. Publish coverage and retirement atomically.
      const live = await store.getSettings();
      const ids = new Set([...undatedItems(live, state.topology), ...parsed.cis]);
      const report = live.source.lastSync ??= blank();
      report.undatedCis = undatedPositions(ids, state.topology);
      if (parsed.unscopedUndated) report.unscopedUndated = Math.max(1, report.unscopedUndated || 0);
      report.undatedPending = true;
      if (report.evidence && !isUndatedIssue(report, id)) {
        const evidence = { ...report.evidence, [id]: (report.evidence[id] || '') + 'd' };
        if (Buffer.byteLength(JSON.stringify(evidence)) <= 95000) report.evidence = evidence;
      }
      if (prior) await store.preserveBuffers([prior], [id]);
      await store.publish([], prior ? [id] : [], live, { fromSync: true });
    } else if (row?.assetRefs || (row && checkDrafts)) {
      const peers = state.changes.filter((c) => c.id !== id && jiraRow(c));
      const live = await store.getSettings();
      if (checkDrafts && hasUndated(live)) live.source.lastSync.undatedPending = true;
      const writes = row.assetRefs ? reconcileAssets([...peers, row], [row], live.source.lastSync, state.topology) : [row];
      await store.publish(writes, [], live, { fromSync: true });
    } else if (row) await store.putChange(row, { fromSync: true });
    else {
      await store.preserveBuffers([prior], [id]);
      await store.queueCleanup([id]);
      await store.deleteChanges([id], { fromSync: true });
    }
  });
  if (reload) return store.readState();
}
