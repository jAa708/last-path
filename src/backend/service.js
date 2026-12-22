// Domain operations shared by the UI resolvers and the Rovo agent actions.
// Rules that hold everywhere:
//   - setup operations require a Jira administrator (checked as the calling user, not by page visibility);
//   - adding, editing or moving a change requires Edit permission on that work item (checked as the calling user);
//   - work item keys and summaries are shown only for items the viewer can browse; if Jira cannot confirm what the
//     viewer can see, nothing is named (fail closed);
//   - a re-slot plan can be applied once, only by the person who proposed it, within an hour, and only if the schedule
//     has not changed since;
//   - Rovo and MCP reads may refresh the local Jira cache, never edit work items.
import * as engine from '../engine/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { fmt, fmtTime, localParts, offsetLabel, pad, parseTime, plural, range, rangesText, safeZone, zoneLabel } from './time.js';
import { cleanupProperties, housekeeping, keepDemoFresh, markCleanup, removalStatus, resetDrops } from './demoState.js';
import { resolveScope } from './scope.js';
import { changeReport, iso, listReport, planReport, mapWarning } from './toolReport.js';
import { moveComments } from './moveNotes.js';
import { confirmationLine, matchesConfirmedMoves, shortMoveTitle } from './confirmedMoves.js';
import { confirmedFacts, dayOf, membersOf, numberQuestions, numbersToConfirm, saveConfirmation } from './confirmedFacts.js';
export { seed, resetDemo, removeDemo, untrackMissing } from './demoState.js';
export { zonedToUtc, localToUtc, fmt, fmtTime, nextSaturday } from './time.js';
import * as extras from '../engine/extras.js';
import * as store from './store.js';
import * as news from './since.js';
import { boardTrend } from './trend.js';
import * as source from './source.js';
import { hasUndated, unscopedDateWarning } from './undated.js';
import { assumedMinimums } from './minimum.js';
import { OVERDUE_LOOKBACK_MS, OVERDUE_AHEAD_MS, overdueEntries } from './overdue.js';
import { coverageWarnings, dateGap, itemsOnSameServices, missingNeighbours, neighbourWarning, omittedDates, overdue,
  sameItemWork, workLabelGap, workLabelWarnings } from './planningTools.js';
import { titleItemReader } from './titleItems.js';
import { refreshAssets } from './assetsSync.js';
import { matchRows } from './assetsMap.js';
import { changedMessage, fieldNames, prefixWarning, isPinned, matchesRow, pinnedMessage, searchPinnedMessage, sameItems, suggestedPins, writeIssue } from './fields.js';
import { basis, batchName, bookingCaveat, bookingNote, caseDowntimeText, displayWork, editorLabelRules, editorWorkDefaults, groupHiddenChanges, impactMinutes, planRisk,
  noSpareNote, overlapHelp, readWork, replaceWork, riskAmount, riskEstimate, sameWork, serviceImpacts, sharedBookingDuration, unlinkedNote, workFields } from './work.js';
import * as jira from './jira.js';
import { MAX_CHANGES } from './store.js';
import { bookingWindow, materialize, projectWindows, schedulingWindows, usingDefaults, validateWindows } from './windows.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BUFFER_MIN = 30;
const PLAN_TTL_MS = HOUR;
const SYNC_MAX_WRITES = 40;
const ROLLING_MS = 1200;
// A demo-sized scan takes under a second of work. Leave room for a slow worker before calling the list incomplete.
const FACTS_MS = 6000;
const rollingTime = (deadline) => Number.isFinite(deadline) ? Math.max(0, Math.min(ROLLING_MS, deadline - Date.now() - 250)) : ROLLING_MS;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const pricing = (settings) => ({ timeZone: safeZone(settings.tz), businessHours: settings.businessHours });
const jiraSig = (changes) => digest(changes.filter((c) => c.origin === 'jira').map((c) =>
  [c.id, c.start, c.end, [...c.cis].sort(), workFields(c)]).sort(([a], [b]) => String(a).localeCompare(String(b))));
const scheduleSig = (changes) => digest(changes.map((c) => [c.id, c.start, c.end, [...c.cis].sort(), c.bufferMin, c.origin, workFields(c)])
  .sort(([a], [b]) => String(a).localeCompare(String(b))));
const loadAll = () => store.readState();
const asEngineChanges = (changes) => changes.map((c) => ({ ...c, key: c.id }));
const order = (a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key));
// Resolve overrides only in read models. Persisting the default on a move
// would silently turn an inherited buffer into a permanent override.
function effective(state) {
  return { ...state, changes: state.changes.map((c) => ({
    ...c, origin: state.settings.seeded && !c.demo ? 'manual' : c.origin || 'manual', bufferMin: c.bufferMin ?? state.settings.bufferMin ?? BUFFER_MIN,
  })) };
}
export const completedAt = (change, now, fallback) => engine.changeEnd(change, fallback) <= now;

function mergeIntervals(list) {
  const sorted = [...list].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}

// Watch the complete source and destination windows, plus buffered
// time outside them. A row entering or leaving either interval counts.
// Status matters through search membership and cancellation, while the
// sidebar still compares the full Jira version before an edit.
function planIntervals(moves, windows, byId) {
  const work = moves.flatMap((m) => [m.from, m.to].map((slot) =>
    [slot.start, engine.changeEnd(slot, byId[m.key].bufferMin)]));
  const touched = windows.filter((w) => w.type === 'maintenance' &&
    work.some(([a, b]) => w.start < b && w.end > a));
  return mergeIntervals([...work, ...touched.map((w) => [w.start, w.end])]);
}
function reviewedRows(changes, intervals) {
  return changes.filter((c) => c.origin !== 'jira' || intervals.some(([a, b]) => c.start < b && engine.changeEnd(c) > a));
}

// ---------------------------------------------------------------- authorization
async function requireAdmin() {
  let ok = false;
  try { ok = await jira.isJiraAdmin(); } catch (e) { throw new Error(`Could not check your permissions: ${e.message}`); }
  if (!ok) throw new Error('Only Jira administrators can change the Last Path setup.');
}
export async function requireBrowse(issueId) {
  if (!issueId) throw new Error('Open this from a work item.');
  let p;
  try { p = await jira.myPermissions(['BROWSE_PROJECTS'], { issueId }); } catch (e) { throw new Error(`Could not check your permissions: ${e.message}`); }
  if (!p.BROWSE_PROJECTS) throw new Error('You cannot see this work item.');
}
async function requireEdit(issueId, deadline, projectAdminsOnly = false) {
  let p;
  // Jira resolves this issue's current project for the caller. An admin
  // on one project cannot authorize a move on another project's issue.
  const permissions = ['EDIT_ISSUES', 'BROWSE_PROJECTS'];
  if (projectAdminsOnly) permissions.push('ADMINISTER_PROJECTS');
  try { p = await jira.myPermissions(permissions, { issueId, deadline }); }
  catch (e) { throw Object.assign(new Error(`Could not check your permissions: ${e.message}`), { cause: e }); }
  if (!p.EDIT_ISSUES || !p.BROWSE_PROJECTS) throw new Error('You need permission to edit this work item to change its schedule.');
  if (projectAdminsOnly && !p.ADMINISTER_PROJECTS) throw new Error('Only project administrators can apply plans. You need Administer Projects for this work item.');
}

// ---------------------------------------------------------------- who sees what
// Keys and summaries only for items the viewer can browse. If the check fails, nothing is named.
async function visibility(changes, { asUserIdentity = true, deadline } = {}) {
  try {
    return { map: await jira.visibleIssues(changes.map((c) => c.id), { asUserIdentity, deadline }), checked: true, failed: false };
  } catch (e) {
    console.warn('visibility check failed', e.message);
    return { map: {}, checked: false, failed: true };
  }
}
function display(c, vis) {
  const v = vis.map[c.id];
  if (v) return { key: v.key, summary: v.summary || v.key, visible: true };
  return { key: null, summary: vis.failed ? 'A work item Jira could not verify' : 'A work item you cannot see', visible: false };
}

// Both sources use the system label. Reuse the board's bulk read so a new
// pin also takes effect between JQL syncs and on manually tracked issues.
// Only persist raw rows here: effective() fills in inherited buffer values.
export function scheduleWarning(settings, rollingFallback = false, rollingTimedOut = false, search = searchWarning(settings)) {
  // The private sync report can contain JQL, issue keys and counts the
  // caller cannot see. Only carry the state of the search into a verdict.
  return [search, prefixWarning(settings.source), settings.source?.lastSync?.pinWarning,
    rollingFallback && rollingMessage({ rollingTimedOut })].filter(Boolean).join(' ');
}
// The board and list disclose only the existence of excluded work. A
// targeted check uses coverageWarnings instead of that schedule-wide note.
const boardSearchWarning = (settings) => [searchWarning(settings), hasUndated(settings) && omittedDates].filter(Boolean).join(' ');
function searchWarning(settings, dated = false) {
  if (settings.source?.mode !== 'jira') return '';
  const sync = settings.source.lastSync;
  if (sync?.errors?.length) return dated ? 'The Jira search failed.' : 'The Jira search failed. The schedule may be out of date.';
  if (sync?.continuing || settings.sourceCursor) return 'The Jira search is still in progress. The schedule may be incomplete.';
  return sync?.partial ? 'The Jira search did not cover all changes. The schedule may be incomplete.' : '';
}

// The attempt timestamp also advances on a failed page. Use the last
// completed search, never a visibility lookup or the demo's creation time.
export function scheduleRead(settings) {
  if (settings.seeded || settings.demoSource || settings.source?.mode !== 'jira') return {};
  const sync = settings.source.lastSync;
  const search = searchWarning(settings, true);
  const legacy = sync && !Object.hasOwn(sync, 'lastSuccessAt') && !search && !sync.undatedPending && !sync.overduePending;
  const at = legacy ? sync.at : sync?.lastSuccessAt;
  if (!Number.isFinite(at)) return { search: search || 'Jira has not completed a schedule read. Check the search in Last Path setup.' };
  const fields = { scheduleReadAt: iso(at) };
  const age = Date.now() - at;
  const minutes = Math.floor(age / MIN);
  if (age > 2 * HOUR) {
    // The age is itself the warning. Print it once through the usual
    // incomplete-check path, including when the latest attempt failed.
    const line = 'Jira was last read in full more than 2 hours ago. Refresh the schedule before relying on it.';
    return { fields, search: [search, line].filter(Boolean).join(' ') };
  }
  const when = minutes < 1 ? 'less than a minute ago' : `${plural(minutes, 'minute')} ago`;
  return { fields, line: `Jira was last read in full ${when}.` };
}
export const rollingWarning = 'Rolling work checked as all items down: too many rolling combinations.';
export const rollingMessage = (result) => result.rollingTimedOut
  ? 'Rolling work checked as all items down because the time limit was reached.' : rollingWarning;

// Ordinary reads use the last app-side sync for the optional search.
// The mandatory label read also supplies a fresh rolling flag. A planner
// confirms search pins again, without exposing the administrator's JQL.
export async function refreshPins(state, visible, persist, { confirm = false, rememberStatus = false, deadline = Infinity } = {}) {
  const query = state.settings.source.pinJql;
  const matches = confirm ? await jira.pinMatches(query, Object.keys(visible), Math.min(deadline, Date.now() + 5000)) : null;
  const changed = [];
  const changes = state.changes.map((c) => {
    const item = visible[c.id];
    if (!item || state.settings.teamIds?.includes(c.id)) return c;
    const searchPinned = !!query && (matches?.has(c.id) ?? !!c.searchPinned);
    const labelPinned = item.labelsKnown ? isPinned(item.labels) : (c.labelPinned ?? !!c.pinned);
    const pinned = searchPinned || labelPinned;
    const jiraOpen = item.jiraOpen ?? c.jiraOpen;
    const work = item.labelsKnown && !completedAt(c, Date.now(), state.settings.bufferMin)
      ? readWork(c, item.labels) : c;
    if (jiraOpen === c.jiraOpen && pinned === !!c.pinned && sameWork(work, c) && searchPinned === !!c.searchPinned &&
        (!searchPinned || labelPinned === c.labelPinned)) return c;
    const row = replaceWork({ ...c, pinned, searchPinned, labelPinned }, work);
    if (jiraOpen !== undefined) row.jiraOpen = jiraOpen;
    if (persist) changed.push(row);
    else if (rememberStatus && jiraOpen !== c.jiraOpen) {
      // Tool reads can observe a status transition before its Jira event.
      // Keep just this observation, never the preview or a viewer's pins.
      changed.push({ ...c, jiraOpen });
    }
    return row;
  });
  let revision = state.revision;
  if (changed.length && !state.rolling && !state.settings.pendingDemo && !state.settings.removal && !state.settings.resetting) {
    const saved = await store.withWriter(async () => {
      if (state.revision !== await store.getRevision()) return null;
      await store.putChanges(changed, true);
      return store.getRevision();
    });
    if (saved !== null) revision = saved;
  }
  return { ...state, changes, revision };
}

// Labels and open status can change between searches. Read them once as
// the app for the full schedule, independently of the caller's Browse.
async function scheduleWorkDetails(state, deadline) {
  const cutoff = Date.now() - OVERDUE_LOOKBACK_MS;
  const team = new Set(state.settings.teamIds);
  const ids = state.changes.filter((c) => !team.has(c.id) && !completedAt(c, cutoff, state.settings.bufferMin)).map((c) => c.id);
  return jira.visibleIssues(ids, { asUserIdentity: false, workOnly: true, deadline }).catch(() => ({}));
}

function unreadWorkRows(state, observed) {
  const team = new Set(state.settings.teamIds);
  const now = Date.now();
  return new Set(state.changes.filter((c) => !team.has(c.id) && !completedAt(c, now, state.settings.bufferMin) &&
    !observed[c.id]?.labelsKnown).map((c) => c.id));
}

export async function readScheduleWork(state, { persist = false, confirm = false, rememberStatus = false, deadline = Date.now() + 4000 } = {}) {
  const observed = await scheduleWorkDetails(state, deadline);
  const fresh = await refreshPins(state, observed, persist, { confirm, rememberStatus, deadline });
  return { ...fresh, unreadWork: unreadWorkRows(state, observed) };
}

function eventIntervals(ev) {
  return mergeIntervals(ev.services.flatMap((s) => (s.intervals && s.intervals.length ? s.intervals : [[ev.start, ev.end]])));
}

// The engine identifies a finding by its kind and the original set of participant ids. Only random,
// installation-local aliases enter the public digest. Use the original identity even on a clipped card.
// Text actions never expose these references and must never migrate an old installation during a read.
async function references(state, textOnly = false) {
  const ids = state.changes.map((c) => c.id);
  const aliases = textOnly ? Object.fromEntries(ids.map((id) => [id, randomUUID()]))
    : await store.ensureAliases(ids, state.revision);
  return (internal) => {
    const [kind, members] = internal.split(':');
    const tokens = members.split('+').map((id) => aliases[id]);
    if (tokens.some((token) => !token)) throw new Error('The schedule changed. Refresh and try again.');
    return digest([kind, tokens.sort()]).slice(0, 32);
  };
}

// Witnesses contain internal issue ids. Send only the proven groups of
// configuration items, never a union of mutually exclusive phases.
function phaseSummary(service) {
  const rows = new Set();
  for (const phase of service.phasePoints || []) {
    const down = [...new Set(Object.values(phase.choices).flat())].sort();
    if (!down.length || !phase.singlePoints.length) continue;
    rows.add(`with ${down.length > 5 ? phaseItems(down) : down.join(' and ')} down, a failure of ${phase.singlePoints.join(' or ')} takes the service down`);
  }
  return rows.size ? `Rolling phases for ${service.name} · ${[...rows].join('. Alternatively, ')}.` : '';
}

function decorateEvent(ev, byKey, vis, tz, reference, perChange) {
  const shown = ev.changes.map((k) => {
    const c = byKey[k];
    const d = c ? display(c, vis) : { key: null, summary: 'Unknown', visible: false };
    return { id: d.visible ? c.id : null, key: d.key, summary: d.summary, visible: d.visible, ...(d.visible ? displayWork(c) : { rolling: false }), cis: d.visible && c ? c.cis : [] };
  });
  const keyName = (k) => { const c = byKey[k]; const d = c ? display(c, vis) : null; return d?.key || anonymous(vis); };
  const intervals = eventIntervals(ev);
  const restricted = shown.some((change) => !change.visible);
  return {
    id: reference(ev.id),
    type: ev.type,
    ...engine.unfixedSummary(ev.services),
    ...(ev.costBasis ? { costBasis: ev.costBasis } : {}),
    ...(ev.type !== 'alone' ? { downtimeText: caseDowntimeText(shown.filter((c) => c.downtimeMin)
      .map((c) => ({ row: byKey[c.id], key: c.key }))) } : {}),
    rollingFallback: !!ev.rollingFallback, rollingTimedOut: !!ev.rollingTimedOut, rollingAlternatives: !!ev.rollingAlternatives,
    ...(restricted && ev.type === 'exposure' ? { phaseText: 'Item details are restricted by Jira.' } :
      !restricted && ev.services.some((s) => s.phasePoints?.length) ? {
      phaseText: ev.services.map((s) => phaseSummary(s) || `${s.name} depends on ${s.singlePoints.join(' and ')}.`).join(' '),
    } : {}),
    ...(ev.type === 'collision' ? {
      allMembersChecked: ev.changes.every((k) => perChange[k] && !missingDependency(perChange[k])),
      coveredByPlanned: !!ev.coveredByPlanned,
      // clipEvent preserves the engine's full-event calendar comparison. Only
      // calendarFlags below is replaced with the warnings inside this window.
      plannedOverlap: !!ev.calendarFlags,
    } : {}),
    past: ev.past,
    changes: shown,
    alternatives: (ev.alternatives || []).map((alt) => groupHiddenChanges(alt.map(keyName))),
    alternativesComplete: ev.alternativesComplete !== false,
    start: ev.start,
    end: ev.end,
    intervals,
    when: (ev.unfixed ? 'Possible overlap · ' : '') + eventTime(ev, intervals, byKey, tz),
    services: ev.services.map((s) => ({
      id: s.id, name: s.name, minutes: s.minutes, users: s.users, intervals: s.intervals, cutSets: restricted ? [] : s.cutSets, singlePoints: restricted ? [] : s.singlePoints,
      ...(s.unfixed && { unfixed: true }),
      ...(restricted && ev.type === 'exposure' ? { phaseText: 'Item details are restricted by Jira.' }
        : s.phasePoints?.length && !restricted ? { phaseText: phaseSummary(s) } : {}),
      alternatives: (s.alternatives || []).map((alt) => groupHiddenChanges(alt.map(keyName))),
      alternativesComplete: s.alternativesComplete !== false,
    })),
    costAtRisk: ev.coveredByPlanned ? 0 : ev.costAtRisk,
    usersAffected: ev.usersAffected,
    calendarFlags: ev.calendarFlags !== false,
    // Different services can fail under different choices of the same
    // rolling job. Do not present their union as one simultaneous cut.
    ...(restricted ? { lastPath: [], ...(ev.type === 'collision' && { rollingCuts: 'Item details are restricted by Jira.' }) } : ev.type === 'collision' && ev.changes.some((k) => byKey[k]?.rolling) ? {
      rollingCuts: 'Rolling work, worst case by service. ' + ev.services.map((s) => {
        const items = s.cutSets[0];
        return items?.length
          ? `${s.name} loses every working path when ${items.join(' and ')} ${items.length === 1 ? 'is down' : 'are down at the same time'}.`
          : `The exact cause for ${s.name} could not be confirmed.`;
      }).join(' '),
      lastPath: ev.services.length === 1 ? ev.services[0].cutSets[0] || [] : [],
    } : { lastPath: [...new Set(ev.services.flatMap((s) => s.cutSets[0] || []))] }),
    singlePoints: restricted ? [] : [...new Set(ev.services.flatMap((s) => s.singlePoints || []))],
  };
}

const anonymous = (vis) => vis.failed ? 'a work item Jira could not verify' : 'a work item you cannot see';
function groupedRows(rows, vis) {
  const visible = rows.filter((row) => row.visible);
  const hidden = rows.length - visible.length;
  if (hidden < 2) return rows;
  const summary = vis.failed ? `${hidden} changes Jira could not verify` : `${hidden} changes you cannot see`;
  return [...visible, { id: null, key: null, summary, visible: false, rolling: false, cis: [] }];
}

function eventTime(ev, intervals, byId, tz) {
  const minutes = new Set();
  for (const id of ev.changes) {
    const c = byId[id];
    if (c && intervals.some(([, end]) => c.end < end && end <= engine.changeEnd(c))) minutes.add(c.bufferMin ?? BUFFER_MIN);
  }
  return rangesText(intervals, tz) + (minutes.size ? ` (incl. ${[...minutes].join('/')}-min rollback)` : '');
}
async function editable(vis) {
  try { return await jira.editableIssueIds(Object.keys(vis.map)); }
  catch (e) { throw new Error(`Could not check edit permissions. ${e.message}`); }
}

// Diagram data for every service in an event, as things stand at the first minute that service is affected: every
// change active then (including its rollback time) counts, not only the event's own changes.
function diagramsFor(topology, ev, changes, vis, tz) {
  try {
    return ev.services.map((s) => {
      const proof = s.slices?.find((part) => part.cut?.length);
      const t0 = proof?.start ?? s.intervals?.[0]?.[0] ?? ev.start;
      const downByCi = Object.create(null);
      const active = changes.filter((c) => c.start <= t0 && t0 < engine.changeEnd(c));
      // Reuse the assignment that proved the displayed cut, including
      // participant-specific cuts. A second search can find a different one.
      const slice = proof || s.slices?.find((part) => part.start <= t0 && part.end > t0);
      const choices = slice?.choices;
      for (const c of active) {
        const d = display(c, vis);
        if (!d.visible) return null;
        const down = c.rolling && !slice?.rollingFallback ? [choices?.[c.id]].flat().filter(Boolean) : c.cis;
        for (const ci of down) (downByCi[ci] = downByCi[ci] || []).push(d.visible ? d.key : anonymous(vis));
      }
      const diagram = extras.explainService(topology, s.id, downByCi);
      return diagram ? { ...diagram, at: fmtTime(t0, tz) } : null;
    }).filter(Boolean);
  } catch (e) { console.warn('diagram failed', e.message); return []; }
}

// ---------------------------------------------------------------- board
const TYPES = ['collisions', 'exposures', 'alone'];
const intersects = (spans, start, end) => spans.some(([a, b]) => a < end && start < b);
function outside(windows) {
  const spans = [];
  let start = -Infinity;
  for (const [a, b] of mergeIntervals(windows.map((w) => [w.start, w.end]))) {
    if (start < a) spans.push([start, a]);
    start = b;
  }
  spans.push([start, Infinity]);
  return spans;
}

function tickMarks(w, tz) {
  const ticks = [];
  let t = Math.ceil(w.start / (15 * MIN)) * 15 * MIN;
  while (t < w.end && localParts(t, tz).mi !== 0) t += 15 * MIN;
  const first = t;
  for (; t < w.end && ticks.length < 49; t += HOUR) {
    ticks.push({ leftPct: Math.round(((t - w.start) / (w.end - w.start)) * 1000) / 10, label: fmtTime(t, tz) });
  }
  // Only lengthen the two ambiguous labels in a fall-back window.
  const labels = ticks.map((x, i) => {
    const { y, mo, d } = localParts(first + i * HOUR, tz);
    return [y, mo, d, x.label].join('/');
  });
  ticks.forEach((tick, i) => {
    if (labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])) {
      tick.label += ' ' + zoneLabel(tz, first + i * HOUR);
    }
  });
  return ticks;
}

// Separate budgets preserve the totals and every change row even when one service diagram is enormous.
// The Forge response limit is 5 MB. Keep ample room for JSON structure and the resolver envelope.
function responseBudget() {
  const left = { notes: 150_000, diagrams: 1_100_000, cards: 1_100_000, rows: 750_000, timelines: 320_000 };
  return (part, value) => {
    if (left[part] <= 0) return false;
    if (value === undefined) return true;
    const cost = bytes(value);
    if (cost > left[part]) {
      if (part === 'diagrams') left[part] = 0;
      return false;
    }
    left[part] -= cost;
    return true;
  };
}
function attachDiagrams(card, ev, state, vis, tz, fits) {
  card.diagrams = [];
  for (const service of ev.services) {
    if (!fits('diagrams')) break;
    const [diagram] = diagramsFor(state.topology, { ...ev, services: [service] }, state.changes, vis, tz);
    if (!diagram || !fits('diagrams', diagram)) break;
    card.diagrams.push(diagram);
  }
  card.diagramsOmitted = ev.services.length - card.diagrams.length;
}
function addCard(bucket, kind, card, fits) {
  if (!fits('cards', card)) {
    bucket.omitted[kind] += 1;
    return false;
  }
  bucket[kind].push(card);
  return true;
}
const omissions = () => ({ collisions: 0, exposures: 0, alone: 0 });
const WINDOW_TYPES = [...TYPES, 'coveredCollisions'];

export function namedList(items, more = 0) {
  const names = items.map((s) => s.length > 120 ? s.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '') + '…' : s);
  if (more) names.push(`${more} more`);
  return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names.at(-1);
}

export function phaseItems(items) {
  const list = [items].flat();
  return namedList(list.slice(0, 5), Math.max(0, list.length - 5));
}

export const lastPathHeading = 'No spare while it runs (information only)';

// The sidebar lists several needs under one lead. Chat and the CAB pack use the whole sentence.
export function lastPathParts(p, tz) {
  const multiple = p.services.length + (p.moreServices ?? 0) > 1;
  const count = p.items.length + (p.moreItems ?? 0);
  const services = namedList(p.services, p.moreServices);
  const items = namedList(p.items, p.moreItems);
  const phase = p.whileDown ? ` with ${phaseItems(p.whileDown)} down` : '';
  const failure = count === 1 ? 'that item fails' : count === 2 ? 'either item fails' : 'any one of those items fails';
  return { lead: `While this change runs alone${phase} (${range(p.from, p.to, tz)}, rollback included)`,
    need: `${services} ${multiple ? 'need' : 'needs'} ${items} to stay up`,
    result: `If ${failure}, ${multiple ? 'those services go' : 'the service goes'} down.` };
}

export function lastPathText(p, tz) {
  const { lead, need, result } = lastPathParts(p, tz);
  return `${lead}, ${need}. ${result}`;
}

function windowFindings(spans, res, now, exposureIds) {
  const scoped = (list) => list.filter((e) => !e.past && intersects(spans, e.start, e.end))
    .map((e) => engine.clipEvent(e, spans, now)).filter((e) => e && !e.past);
  const events = Object.fromEntries(WINDOW_TYPES.map((kind) => [kind, scoped(res[kind])]));
  const runUps = [];
  // A window can omit the owner or clip away a participant after a hand-off.
  // Promote only those pieces and count each such finding once across the site,
  // independently of how many windows show it or how many cards fit in the reply.
  for (const r of scoped(res.runUps || [])) {
    const owners = events.collisions.filter((e) => r.of.includes(e.id));
    const parts = engine.splitExposure(r, owners, now, true);
    runUps.push(...parts.runUps.filter((part) => !part.past));
    if (parts.exposure && !parts.exposure.past) {
      const promoted = parts.exposure;
      exposureIds.add(promoted.id);
      // Another service (or an earlier slice) may already have a standalone
      // warning for this same finding. Restore its union, never a second card.
      const index = events.exposures.findIndex((e) => e.id === promoted.id);
      if (index < 0) events.exposures.push(promoted);
      else {
        const existing = events.exposures[index];
        const services = new Map(existing.services.map((s) => [s.id, s]));
        for (const s of promoted.services) {
          const sibling = services.get(s.id);
          services.set(s.id, sibling ? { ...s, slices: [...sibling.slices, ...s.slices].sort((a, b) => a.start - b.start) } : s);
        }
        events.exposures[index] = engine.clipEvent({ ...existing, services: [...services.values()] }, spans, now);
      }
    }
  }
  return { events, runUps };
}

// "3 → 3, the findings change" does not tell an administrator what changes.
// Name the services a map starts or stops predicting down, and when. The
// changes behind them stay out: the reader may not be able to see them.
const SHIFT_LIMIT = 8;
function servicesDown(res, live, now, idOf) {
  const down = new Map();
  for (const type of ['collisions', 'alone']) for (const event of live(res[type])) for (const s of event.services) {
    const slices = s.slices.filter((p) => p.end > now);
    if (!slices.length) continue;
    const row = { service: s.name || s.id, alone: type === 'alone', possible: !!s.unfixed,
      start: Math.min(...slices.map((p) => p.start)), end: Math.max(...slices.map((p) => p.end)) };
    const known = down.get(idOf(s.id));
    if (!known || row.start < known.start) down.set(idOf(s.id), row);
  }
  return down;
}
function outageSummary(before, after, tz) {
  const line = `The map predicts ${plural(before.totals.collisions, 'joint outage')} now and ${after.totals.collisions} with the draft.`;
  const previous = new Map(before.collisions.map((event) => [event.id, event]));
  const added = after.collisions.flatMap((event) => {
    const old = previous.get(event.id);
    if (!old || old.end <= event.start || event.end <= old.start) return [];
    const already = new Set(old.services.map((service) => service.id));
    const extra = event.services.filter((service) => !already.has(service.id));
    if (!extra.length) return [];
    return [{ start: event.start, end: event.end, from: old.services.map((s) => s.name), to: extra.map((s) => s.name),
      possible: event.unfixed }];
  });
  const reaches = added.slice(0, SHIFT_LIMIT).map(({ start, end, from, to, possible }) =>
    `The existing outage on ${namedList(from)} ${possible ? 'could' : 'would'} also reach ${namedList(to)} ${range(start, end, tz)}.`);
  if (added.length > reaches.length) reaches.push(`${plural(added.length - reaches.length, 'other outage')} could reach more services.`);
  return { text: [line, ...reaches].join(' '), reached: new Set(added.flatMap((row) => row.to)) };
}

// A service that the new map leaves out did not get safer. Never list it with
// the ones that keep running.
function serviceShift(before, after, kept, tz) {
  const only = (a, b) => [...a].filter(([id]) => !b.has(id)).map(([, row]) => row).sort((x, y) => x.start - y.start || x.service.localeCompare(y.service));
  const down = only(after, before);
  const gone = [...before].filter(([id]) => !kept.has(id)).map(([, row]) => row);
  const up = only(before, after).filter((row) => !gone.includes(row));
  return {
    newlyDown: down.slice(0, SHIFT_LIMIT).map(({ service, alone, possible, start, end }) => ({ service, alone, possible, start: iso(start), end: iso(end),
      text: `${alone ? 'One change alone' : 'The schedule'} ${possible ? 'could' : 'would'} take ${service} down · ${range(start, end, tz)}` })),
    noLongerDown: up.slice(0, SHIFT_LIMIT).map((row) => row.service),
    noLongerChecked: gone.slice(0, SHIFT_LIMIT).map((row) => row.service),
    moreServices: [down, up, gone].reduce((n, rows) => n + Math.max(0, rows.length - SHIFT_LIMIT), 0) || undefined,
  };
}

// A preview compares two readings of one schedule. Use the same window
// boundaries and promoted amber combinations as the board. Keep participant
// IDs inside the resolver, even when the count stays the same but the jobs
// or affected services change. Skip calendar pairs and pricing summaries.
export async function compareMapVerdicts(prepared, candidate, deadline) {
  if (deadline != null && Date.now() >= deadline) return { timedOut: true };
  const { settings, currentTopology, currentChanges } = prepared;
  // Project a due local demo week once, without writing dates or labels.
  // Apply those same dates to the candidate's freshly rebound CI lists.
  const view = await keepDemoFresh(prepared, { persist: false });
  const dates = new Map(view.changes.map((c) => [c.id, c]));
  const current = currentChanges.map((c) => {
    const { start, end } = dates.get(c.id);
    return { ...c, start, end };
  });
  if (!view.changes.length) return { empty: true, warning: searchWarning(settings) };
  // Read each scheduled issue once for both maps. A percentage batch can
  // have a different size after rebinding items, so parse labels twice.
  const observed = await scheduleWorkDetails(view, Math.min(deadline ?? Infinity, Date.now() + 4000));
  const saved = await refreshPins({ ...view, changes: current }, observed, false);
  const preview = await refreshPins(view, observed, false);
  const warning = [searchWarning(settings), unreadWorkRows(view, observed).size &&
    'Jira could not refresh labels. Comparison uses stored values.'].filter(Boolean).join(' ');
  const now = Date.now();
  if (!view.changes.some((c) => !completedAt(c, now, settings.bufferMin))) return { empty: true, warning };
  const until = Math.min(deadline ?? Infinity, now + 4000);
  const timeout = new Error('Map comparison time limit');
  const checkBudget = () => { if (Date.now() >= until) throw timeout; };
  const windows = view.windows.filter((w) => w.type !== 'freeze');
  const spans = [...windows.map((w) => [[w.start, w.end]]), outside(windows)];
  function assess(topology, rows, matched) {
    checkBudget();
    const res = engine.analyze({ ...pricing(settings), topology, changes: asEngineChanges(rows), now,
      bufferMin: settings.bufferMin, planning: true, includeSlices: true, rollingBudgetMs: ROLLING_MS, checkBudget });
    const live = (events) => events.filter((e) => !e.past);
    const exposures = new Set(live(res.exposures).map((e) => e.id));
    if (res.runUps.length) for (const scope of spans) {
      checkBudget();
      windowFindings(scope, res, now, exposures);
    }
    const mapped = new Set(engine.compileServices(topology, checkBudget).flatMap((s) => [...s.cis]));
    const unchecked = rows.filter((c) => !completedAt(c, now, settings.bufferMin) && c.cis.some((id) => !mapped.has(id)));
    const totals = { collisions: live(res.collisions).length, exposures: exposures.size, alone: live(res.alone).length,
      covered: live(res.coveredCollisions).length, unchecked: unchecked.length };
    // A hand-off can leave the merged ID and interval identical while
    // changing which work is still red. Compare live participants and
    // alternatives per slice. Never merge services just because names repeat.
    const findings = [...WINDOW_TYPES, 'runUps'].flatMap((type) => live(res[type]).flatMap((e) =>
      e.services.flatMap((s) => {
        checkBudget();
        const id = matched?.get(s.id)?.id ?? s.id;
        const slices = s.slices.filter((p) => p.end > now).map((p) =>
          [p.start, p.end, p.members, p.alternatives.map((keys) => keys.join('+')).sort()]);
        return slices.length ? [digest([type, id, slices])] : [];
      }))).sort();
    return { totals, signature: digest([findings, [...exposures].sort(), unchecked.map((c) => c.id).sort()]),
      down: servicesDown(res, live, now, (id) => matched?.get(id)?.id ?? id),
      collisions: live(res.collisions).map((event) => ({ id: event.id, start: event.start, end: event.end,
        unfixed: event.unfixed, services: event.services.map(({ id, name }) => ({ id: matched?.get(id)?.id ?? id, name })) })),
      limited: res.rollingFallback };
  }
  try {
    const before = assess(currentTopology, saved.changes);
    const { pairs } = matchRows('services', currentTopology.services, candidate.services);
    const after = assess(candidate, preview.changes, pairs);
    const kept = new Set(candidate.services.map((s) => pairs.get(s.id)?.id ?? s.id));
    const tz = safeZone(settings.tz);
    const summary = outageSummary(before, after, tz);
    const shift = serviceShift(before.down, after.down, kept, tz);
    return { before: before.totals, after: after.totals, same: before.signature === after.signature,
      outageSummary: summary.text,
      ...shift,
      newlyDown: shift.newlyDown.map((row) => summary.reached.has(row.service) && !row.alone
        ? { ...row, partOfExistingOutage: true, text: `An existing outage ${row.possible ? 'could' : 'would'} also reach ${row.service} · ${range(Date.parse(row.start), Date.parse(row.end), tz)}` }
        : row),
      limited: before.limited || after.limited, warning };
  } catch (error) {
    if (error !== timeout) throw error;
    return { timedOut: true };
  }
}

const missingDependency = (pc) => !!(pc.unknownCis?.length || pc.unlinkedCis?.length);
const coverageGap = (pc) => pc.gaps?.length || pc.missingNeighbours?.length || pc.minimums?.length;
const checkWarnings = (pc, keyFor) => [neighbourWarning(pc.missingNeighbours || [], keyFor), ...(pc.minimums || [])].filter(Boolean);

// A clipped window can have a different risk from the full booking.
// Count missing dependencies, incomplete schedules and rolling limits
// separately so none is reported as the cause of a different gap.
function statusCounts(rows, perChange, statusOf) {
  const count = (value) => rows.filter((c) => statusOf(c.id) === value).length;
  let notFullyChecked = 0, rollingUnchecked = 0, scheduleUnchecked = 0;
  for (const { id } of rows) {
    const pc = perChange[id];
    if (missingDependency(pc)) notFullyChecked++;
    else if (statusOf(id) === 'unchecked') {
      if (coverageGap(pc)) scheduleUnchecked++;
      else if (!pc.mayContribute || pc.rollingFallback) rollingUnchecked++;
    }
  }
  return { safe: count('green'), unchecked: count('unchecked'), freeze: count('freeze'), notFullyChecked,
    ...(rollingUnchecked && { rollingUnchecked }), ...(scheduleUnchecked && { scheduleUnchecked }) };
}

function windowView(w, spans, { state, byId, upcoming, res, naive, now, tz, vis, nameOf, details, textOnly, fits, reference, exposureIds, notes }) {
  const timed = w.id !== 'other';
  const { events, runUps } = windowFindings(spans, res, now, exposureIds);
  const occupied = upcoming.filter((c) => intersects(spans, c.start, engine.changeEnd(c)));
  const warnings = naive.filter((n) => intersects(spans, n.start, n.end));
  if (!timed && !occupied.some((c) => intersects(spans, c.start, c.end)) && !TYPES.some((k) => events[k].length)) return null;
  const status = Object.fromEntries(occupied.map(({ id }) => {
    const pc = res.perChange[id];
    const limited = pc.rollingIntervals?.some(([a, b]) => intersects(spans, a, b));
    return [id, missingDependency(pc) || limited || coverageGap(pc) ? 'unchecked' : pc.freeze ? 'freeze' : 'green'];
  }));
  for (const [kind, verdict] of [['exposures', 'amber'], ['alone', 'planned'], ['collisions', 'red'], ['coveredCollisions', 'red']]) {
    for (const ev of events[kind]) for (const s of ev.services) for (const part of s.slices) {
      if (part.end <= now) continue;
      for (const id of part.members) if (status[id]) status[id] = verdict;
      for (const id of part.possible || []) if (status[id] === 'green') status[id] = 'unchecked';
    }
  }
  const totals = {
    changes: occupied.length, naive: warnings.length, ...statusCounts(occupied, res.perChange, (id) => status[id]),
    collisions: events.collisions.length, exposures: events.exposures.length, alone: events.alone.length,
    coveredCollisions: events.coveredCollisions.length,
    costAtRisk: engine.collisionCost(events.collisions), costBasis: engine.costBasis(events.collisions),
    ...engine.unfixedSummary(events.collisions),
  };
  const b = {
    id: w.id, name: w.name, start: w.start ?? null, end: w.end ?? null, zone: timed ? zoneLabel(tz, w.start) : tz,
    label: timed ? `${w.name} · ${range(w.start, w.end, tz)}` : w.name,
    changes: totals.changes, naive: totals.naive, totals, collisions: [], exposures: [], alone: [], coveredCollisions: [],
    omitted: { ...omissions(), coveredCollisions: 0 },
    timelineOmitted: false,
  };
  // Notes describe each change in isolation, including its entire
  // rollback. A rollback alone never creates an outside-window section.
  if (textOnly) {
    b.visibleIds = occupied.filter((c) => display(c, vis).visible).map((c) => c.id);
    b.visibleStatus = Object.fromEntries(b.visibleIds.map((id) => [id, status[id]]));
  }
  if (textOnly) b.lastPaths = occupied.flatMap((c) => {
    const d = display(c, vis);
    if (!d.visible || !intersects(spans, c.start, c.end)) return [];
    if (!notes.has(c)) notes.set(c, res.perChange[c.id].lastPaths.map((p) => ({
      id: d.visible ? c.id : null, key: d.key, safe: res.perChange[c.id].status === 'green', ...p,
    })));
    return notes.get(c);
  });
  const aloneIds = new Set(events.alone.flatMap((e) => e.changes));
  for (const kind of WINDOW_TYPES) {
    for (const ev of events[kind]) {
      const card = decorateEvent(ev, byId, vis, tz, reference, res.perChange);
      if (!textOnly) card.changes = groupedRows(card.changes, vis);
      card.calendarFlags = warnings.some((n) => n.changes.every((id) => ev.changes.includes(id)));
      if (ev.type === 'collision') {
        card.someMemberAlone = ev.changes.some((id) => aloneIds.has(id));
        card.runUps = runUps.filter((r) => r.of.includes(ev.id)).map((r) => {
          const services = r.services.map((s) => ({ name: s.name, minutes: s.minutes,
            alternatives: s.alternatives.map((a) => a.map(nameOf)), alternativesComplete: s.alternativesComplete !== false }));
          const text = services.map((s) => {
            const sets = s.alternatives.map((a) => groupHiddenChanges(a).join(' + ')).join(' or ');
            const cause = sets || 'Cause unconfirmed';
            return `${cause}${s.alternativesComplete ? '' : ' (limited search)'} · ${s.name} with no spare for ${s.minutes} min`;
          }).join('. ');
          return { changes: r.changes.map(nameOf), services, text };
        });
      }
      if (addCard(b, kind, card, fits) && details) attachDiagrams(card, ev, state, vis, tz, fits);
    }
  }
  if (timed && details) {
    const timeline = extras.timeline({
      window: w, changes: state.changes.map((c) => ({
        key: display(c, vis).key || (vis.failed ? 'unnamed' : 'hidden'), start: c.start, end: c.end,
        bufferMin: c.bufferMin, downtimeMin: display(c, vis).visible ? c.downtimeMin : undefined,
        status: completedAt(c, now) ? 'done' : status[c.id],
      })),
      events: [...TYPES.flatMap((k) => events[k]), ...runUps.map((r) => ({ ...r, type: 'exposure' }))],
      bufferMin: state.settings.bufferMin, freezes: schedulingWindows(state).filter((x) => x.type === 'freeze'),
    });
    timeline.ticks = tickMarks(w, tz);
    if (fits('timelines', timeline)) b.timeline = timeline;
    else b.timelineOmitted = true;
  }
  return b;
}

function factsSignature(state, now, confirmed) {
  // A start can end an exposure even if no job expires then. Include both sweep boundaries.
  const livePhase = state.changes.map((c) => now < c.start ? 0 : now < engine.changeEnd(c) ? 1 : 2);
  // Earlier scans did not record the group members the person reviewed.
  return digest(['facts-v4.3-members', state.revision, state.settings.topologyVersion || 0, scheduleSig(state.changes), livePhase, Math.floor(now / HOUR),
    ...(confirmed.length ? [confirmed.map((f) => f.groupId).sort()] : [])]);
}
async function factsFor(state, now, { cacheOnly = false, persist = false } = {}) {
  const confirmed = await confirmedFacts(state.topology, now, state.settings);
  const known = new Set(confirmed.map((f) => f.groupId));
  const own = confirmed.length ? { confirmedFacts: confirmed.map(({ at, ...f }) => ({ ...f, on: dayOf(at, safeZone(state.settings.tz)) })) } : {};
  const sig = factsSignature(state, now, confirmed);
  const cached = await store.getFactsCache().catch(() => null);
  if (cached?.sig === sig) return { facts: cached.facts, factsTruncated: cached.truncated, factsPending: false, factsFailed: false, ...own };
  if (cacheOnly) return { facts: [], factsTruncated: false, factsPending: true, factsFailed: false, ...own };
  try {
    const out = extras.sensitivity({ ...pricing(state.settings), budgetMs: FACTS_MS, rollingBudgetMs: ROLLING_MS, topology: state.topology, changes: asEngineChanges(state.changes), bufferMin: state.settings.bufferMin, now });
    const byGroup = new Map();
    const changes = state.changes.filter((c) => !completedAt(c, now, state.settings.bufferMin) &&
      c.start < now + 7 * DAY).sort(order);
    const asks = numberQuestions(state.topology, confirmed);
    const outageMatters = (fact) => !!(fact.delta.outages || fact.delta.costAtRisk ||
      fact.effect.aloneServices.length || fact.effect.plannedDowntimeServices.length);
    const eligible = out.facts.filter((f) => !known.has(f.groupId))
      .sort((a, b) => Number(outageMatters(b)) - Number(outageMatters(a)));
    for (const fact of eligible.filter(outageMatters)) if (!byGroup.has(fact.groupId)) byGroup.set(fact.groupId, fact);
    for (const job of changes) for (const ask of asks(job, [], Infinity)) {
      if (byGroup.has(ask.groupId)) continue;
      const existing = eligible.find((fact) => fact.groupId === ask.groupId);
      byGroup.set(ask.groupId, existing ?? { groupId: ask.groupId, groupName: ask.groupName, k: ask.k, n: ask.n,
        assumed: ask.assumed, sentence: ask.text });
    }
    for (const fact of eligible) {
      if (byGroup.size >= 5) break;
      if (!byGroup.has(fact.groupId)) byGroup.set(fact.groupId, fact);
    }
    const groups = new Map((state.topology.groups || []).map((group) => [group.id, group]));
    const value = { sig, facts: [...byGroup.values()].slice(0, 8).map((fact) => {
      const group = groups.get(fact.groupId);
      return { ...fact, members: membersOf(group), ...(group.kAssumed && { assumed: true }) };
    }), truncated: !!out.truncated };
    while (bytes(value) > 220 * 1024) { value.facts.pop(); value.truncated = true; }
    if (persist) await store.setFactsCache(value).catch(() => null);
    return { facts: value.facts, factsTruncated: value.truncated, factsPending: false, factsFailed: false, ...own };
  } catch (e) {
    console.warn('sensitivity failed', e.message);
    return { facts: [], factsTruncated: false, factsPending: false, factsFailed: true, ...own };
  }
}
export async function confirmFact(payload) {
  await requireAdmin();
  const { mapChanged, ...receipt } = await saveConfirmation(payload);
  if (mapChanged) await syncQuietly();
  return receipt;
}

// Outside the board we can reuse the result of Apply or the hourly
// analysis. Only run-ups need a window pass: a boundary can turn part
// of one into a standalone warning. Count each identity once per site.
function observed(state, result, now) {
  const exposureIds = new Set(result.exposures.filter((e) => !e.past).map((e) => e.id));
  if (result.runUps.length) {
    const windows = state.windows.filter((w) => w.type !== 'freeze');
    for (const w of windows) windowFindings([[w.start, w.end]], result, now, exposureIds);
    windowFindings(outside(windows), result, now, exposureIds);
  }
  return { result, exposureIds };
}

function boardAnalysis(state, now, { services, checkBudget, includeSlices = true, rollingBudgetMs = ROLLING_MS } = {}) {
  const { settings, topology, changes } = state;
  services ??= engine.compileServices(topology, checkBudget);
  const res = engine.analyze({ ...pricing(settings), rollingBudgetMs, topology, services, changes: asEngineChanges(changes),
    windows: schedulingWindows(state), bufferMin: settings.bufferMin, now, includeSlices, checkBudget });
  const gapsFor = coverageWarnings(state, now, services);
  const missingLabels = workLabelWarnings(state, services);
  const missingFor = missingNeighbours(changes, new Set(topology.cis.map(({ id }) => id)), now, settings.bufferMin);
  const assumedFor = assumedMinimums(state, now, services, checkBudget);
  for (const c of changes) {
    if (completedAt(c, now, settings.bufferMin)) continue;
    const pc = res.perChange[c.id];
    const gaps = gapsFor(c.cis, c.start);
    if (missingLabels(c)) gaps.push(workLabelGap);
    if (gaps.length) pc.gaps = gaps;
    if (pc.status !== 'green' && pc.status !== 'freeze') continue;
    if (c.cis.length) {
      checkBudget?.();
      pc.missingNeighbours = missingFor(c);
      pc.minimums = assumedFor(c).map((minimum) => minimum.text);
    }
    if (coverageGap(pc)) pc.status = 'unchecked';
  }
  return res;
}
export const markSeen = ({ accountId }, revision) => news.markSeen(accountId, revision, (state, now) => {
  const view = effective(state);
  return { effective: view, ...observed(view, boardAnalysis(view, now), now) };
});

async function hourlyObservation(state, result, now) {
  try {
    const reading = observed(state, result || boardAnalysis(state, now), now);
    await news.recordObservation(state, reading, now);
  } catch { console.warn('Could not record the daily risk totals.'); }
}

// Both invocations use the same automatic source scan, writer, rotating
// property cursor and deadline. A scheduled trigger has no user identity.
export const boardMaintenance = () => maintenance(false);
export const scheduledMaintenance = (until = Date.now() + 50_000) => maintenance(true, until);

async function maintenance(scheduled, until) {
  if (scheduled) {
    const settings = await store.getSettings();
    if (settings.pendingDemo || settings.removal || settings.resetting) return;
    // With Forge's default 55 s trigger, the shared budget is 50 s. Allow
    // 28 s for the Assets import and retain 18 s for Jira and 4 s for retries.
    if (settings.mapSource === 'assets') await refreshAssets(settings, until - 22_000);
    else if (!settings.seeded && settings.source.mode !== 'jira') {
      // Manual schedules still have measurable risk. Do not call Jira
      // or publish any work item properties for this local-only case.
      const state = effective(await loadAll());
      if (!state.rolling && (state.topology.services.length || state.changes.length)) {
        await hourlyObservation(state, null, Date.now());
      }
      return;
    }
  }
  const deadline = Math.min(Date.now() + 18_000, scheduled ? until - 4000 : Infinity);
  const sourceSync = await source.refreshIfDue({ scheduled, ...(scheduled ? { deadline: deadline - 5000 } : {}) });
  const state = effective(await loadAll());
  const facts = scheduled ? null : await factsFor(state, Date.now(), { persist: true });
  const priorityIds = state.changes.filter((c) => c.demo).map((c) => c.id);
  // The facts already belong to this revision. A failure loading receipts,
  // writing a batch or draining cleanup must not discard them. Until we can
  // enumerate the queues, every tracked row still needs a check.
  const sync = { written: 0, syncPending: true, syncRemaining: state.changes.length, syncFailed: false };
  try {
    const complete = !searchWarning(state.settings) && !sourceSync?.timedOut && !sourceSync?.errors?.length &&
      !sourceSync?.partial && !sourceSync?.continuing;
    const observe = scheduled && complete ? (res, now) => hourlyObservation(state, res, now) : null;
    await publishVerdicts({ deadline, priorityIds, resume: true, sync, expectedRevision: state.revision, observe });
  } catch (e) {
    console.warn('Jira sync failed', e.message);
    sync.syncFailed = true;
    sync.syncPending = true;
  }
  // No board to render. In particular, do not request user permissions or
  // build a user-specific JQL report in the trigger.
  if (scheduled) {
    if (sourceSync?.pinWarning) {
      sync.pinWarning = sourceSync.pinWarning;
      console.warn(sourceSync.pinWarning);
    }
    if (sourceSync?.errors?.length || sync.syncFailed) console.warn('Scheduled Jira sync incomplete. Maintenance will retry.');
    return sync;
  }
  const extra = sourceSync ? { sourceSync: await source.safeReport(sourceSync, state.changes,
    await jira.isJiraAdmin(deadline).catch(() => false)) } : {};
  return { revision: state.revision, searchWarning: boardSearchWarning(state.settings), ...facts, ...sync, ...extra };
}

export async function board({ accountId, persist = false, facts: wantFacts = true, details = true, deferRolloverSync = false, textOnly = false } = {}) {
  await source.refreshIfDue();
  const admin = details ? jira.isJiraAdmin().catch(() => false) : false;
  const deferred = store.workflowPending().catch(() => false);
  let state = await keepDemoFresh(await loadAll(), { persist, deferSync: deferRolloverSync });
  const seen = news.readSeen(state, accountId);
  // Start user visibility in parallel with the independent app-side existence check.
  const viewer = visibility(state.changes).then(async (vis) => ({
    vis, editableIds: details ? await editable(vis).catch(() => null) : new Set(),
  }));
  if (persist) state = await housekeeping(state);
  const [{ vis, editableIds }, fresh] = await Promise.all([viewer, readScheduleWork(state, { persist })]);
  state = effective(fresh);
  const { windows, changes, settings, revision } = state;
  const tz = safeZone(settings.tz);
  const pending = await deferred && 'An automatic change check is pending. Jira verdicts or comments may be out of date until the next hourly sync.';
  const boardWarning = (limited, timedOut) => [scheduleWarning(settings, limited, timedOut, boardSearchWarning(settings)),
    unscopedDateWarning(settings), state.unreadWork.size && workLabelGap, pending].filter(Boolean).join(' ');
  const common = { warning: boardWarning(), searchWarning: boardSearchWarning(settings), demoWaiting: !!state.demoWaiting, seeded: !!settings.seeded && !settings.removal, isAdmin: await admin, tz, zone: tz, revision, maintenancePending: persist, bufferMin: settings.bufferMin, limits: { maxChanges: MAX_CHANGES } };
  if (settings.mapSource === 'assets' && settings.assets?.error) common.mapWarning = settings.assets.error;
  if (settings.mapSource === 'assets' && settings.assets?.lastChange) { const { at, added, removed, changed } = settings.assets.lastChange; if (Date.now() - at >= 0 && Date.now() - at < DAY && (added.length || removed.length || changed)) common.mapChange = { at, added, removed, changed }; }
  common.trend = boardTrend(state.trend);
  const now = Date.now();
  if (!changes.length) {
    return { ...common, empty: true, since: await news.boardNews(seen, accountId, state, vis, now),
      source: await source.boardSource(settings.source, { map: {} }, common.isAdmin) };
  }
  const missing = store.getMissing().catch(() => null);
  const factResult = wantFacts ? factsFor(state, now, { cacheOnly: persist }) : { facts: [], factsTruncated: false, factsPending: false, factsFailed: false };
  const res = boardAnalysis(state, now);
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const nameOf = (k) => byId[k] && display(byId[k], vis).key || anonymous(vis);
  const pastCount = TYPES.flatMap((type) => res[type]).filter((e) => e.past).length;
  const upcoming = changes.filter((c) => !completedAt(c, now)).sort(order);
  const upcomingIds = new Set(upcoming.map((c) => c.id));
  const naive = res.naive.filter((n) => n.changes.every((id) => upcomingIds.has(id)));
  const fits = details ? responseBudget() : () => true;
  const exposureIds = new Set(res.exposures.filter((e) => !e.past).map((e) => e.id));
  const view = { state, byId, upcoming, res, naive, now, tz, vis, nameOf, details, textOnly, fits, exposureIds, notes: new Map(), reference: await references(state, textOnly) };
  const maintenance = windows.filter((w) => w.type !== 'freeze');
  const buckets = maintenance.map((w) => windowView(w, [[w.start, w.end]], view));
  const other = windowView({ id: 'other', name: 'Outside maintenance windows' }, outside(maintenance), view);
  if (other) buckets.push(other);
  const list = [];
  // Completed rows are context for board readers. Keep them out of the CAB,
  // upcoming totals, hidden counts and project selection for text actions.
  for (const c of textOnly ? upcoming : [...changes].sort(order)) {
    const d = display(c, vis);
    if (!d.visible) continue;
    const pc = res.perChange[c.id];
    const caution = checkWarnings(pc, (id) => vis.failed ? undefined : vis.map[id]?.key);
    const row = {
      id: c.id, key: d.key, summary: d.summary, origin: c.origin, ...displayWork(c), searchPinned: !!c.searchPinned, pinned: !!c.pinned, bufferMin: c.bufferMin, cis: c.cis, unknownCis: pc.unknownCis || [],
      start: c.start, end: c.end, when: range(c.start, c.end, tz), status: completedAt(c, now) ? 'done' : pc.status,
      ...(pc.freeze && { freeze: pc.freeze.name }), ...(pc.unlinkedCis && { unlinkedCis: pc.unlinkedCis }),
      ...(caution.length && { checkWarnings: caution }),
      // The existing board row renders labelWarning alongside the items.
      ...(!textOnly && caution.length && { labelWarning: [displayWork(c).labelWarning, ...caution].filter(Boolean).join(' ') }),
      ...(pc.gaps?.includes(overdue) && { overdueWarning: overdue }), ...(pc.gaps?.includes(dateGap) && { dateWarning: dateGap }),
      projectKey: vis.map[c.id].projectKey, canEdit: !!editableIds?.has(c.id) && !settings.teamIds?.includes(c.id), partners: groupHiddenChanges(pc.partners.map(nameOf), anonymous(vis)),
      ...source.servicesOnlyNote(c, settings.source),
      ...(textOnly ? { restricted: vis.map[c.id].restricted, missingNeighbours: pc.missingNeighbours, minimums: pc.minimums } : {}),
    };
    if (!fits('rows', row)) {
      for (const key of ['cis', 'unknownCis', 'partners', 'unlinkedCis']) {
        if (!row[key]) continue;
        const preview = bytes(row[key].slice(0, 1)) <= 200 ? row[key].slice(0, 1) : [];
        row[`${key}Omitted`] = row[key].length - preview.length;
        row[key] = preview;
      }
      if (row.summary.length > 120) { row.summary = row.summary.slice(0, 119) + '…'; row.summaryTruncated = true; }
    }
    list.push(row);
  }
  const unnamed = upcoming.filter((c) => !vis.map[c.id]).length;
  return {
    ...common, warning: boardWarning(res.rollingFallback, res.rollingTimedOut), empty: false, windows: buckets, source: await source.boardSource(settings.source, vis, common.isAdmin, changes),
    since: await news.boardNews(seen, accountId, state, vis, now, res, exposureIds),
    freezes: windows.filter((w) => w.type === 'freeze').map((w) => ({ name: w.name, when: range(w.start, w.end, tz) })),
    changes: list, hiddenCount: vis.failed ? 0 : unnamed, unverifiedCount: vis.failed ? unnamed : 0,
    missingCount: ((await missing) || []).filter((id) => byId[id]).length,
    visibilityFailed: vis.failed, editCheckFailed: !editableIds, pastCount, ...await factResult,
    totals: { ...res.totals, exposures: exposureIds.size, naive: naive.length, changes: upcoming.length,
      ...statusCounts(upcoming, res.perChange, (id) => res.perChange[id].status),
      coveredCollisions: res.coveredCollisions.filter((e) => !e.past).length },
  };
}

// ---------------------------------------------------------------- one change (issue sidebar, Rovo "explain")
// Check the revision again after Jira answers. The client must also discard responses from superseded requests.
const sourceProblems = {
  badDates: 'Check the planned dates in Jira. The end must follow the start.',
  declined: 'This change was cancelled or turned down.',
  past: 'This change ended more than 14 days ago.',
};
const zoneChanged = 'The site time zone changed. Reopen the editor to check the local times before saving.';
const draftChanged = 'This change was edited. Reopen the editor to check the latest schedule before saving.';
// Bind the draft to the issue and the editable values. Sync metadata and
// unrelated changes should never invalidate someone else's editor.
const changeVersion = (id, row, settings) => digest([id, safeZone(settings.tz), row?.origin || 'manual',
  row?.start, row?.end, row?.cis, workFields(row), row?.bufferMin, settings.bufferMin]);

export async function issueView({ issueId, issueKey }, { persist = false, textOnly = false, deadline, removed = false } = {}) {
  const id = String(issueId);
  const [basics, perms] = await Promise.all([
    jira.getIssueBasics(id, { asUserIdentity: true, deadline }),
    jira.myPermissions(['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADMINISTER_PROJECTS'], { issueId: id, deadline }).catch(() => null),
  ]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let state = await keepDemoFresh(await loadAll(), { persist });
    // The direct user read above is mandatory. A search outage may only
    // degrade a read, never a write or an access check. A removal receipt
    // must not immediately undo the removal by importing the issue again.
    let hit;
    let sourceWarning;
    if (!textOnly && !removed) {
      try { hit = await source.lookup(id, state, deadline); }
      catch { sourceWarning = 'Last Path could not check Jira just now. This view may be out of date.'; }
    }
    if (hit?.pinWarning) sourceWarning = hit.pinWarning;
    if (hit) state = await source.refreshOne(id, state, hit);
    const [viewer, fresh] = await Promise.all([visibility(state.changes, { deadline }),
      readScheduleWork(state, { persist: persist && !textOnly, deadline })]);
    state = fresh;
    const stored = state.changes.find((c) => c.id === id);
    if (hit?.hint === 'not-in-jql' && stored?.origin === 'jira') {
      sourceWarning = 'The search did not confirm this change. Its saved time stays on the board until the next full sync.';
    }
    if (removed && state.settings.source.mode === 'jira') {
      sourceWarning = 'Removed from the schedule. If this item matches the Jira search, the next check can add it again.';
    }
    if (state.revision !== await store.getRevision()) continue;
    const reference = await references(state, textOnly);
    const canEdit = !!(perms?.BROWSE_PROJECTS && perms.EDIT_ISSUES && !state.settings.teamIds?.includes(id));
    const canMove = canEdit && !!stored && (stored.origin !== 'jira' || state.settings.source.mode === 'jira') &&
      (!state.settings.seeded || !!stored.demo) && (!state.settings.projectAdminsOnly || !!perms.ADMINISTER_PROJECTS);
    const parsed = hit?.parsed;
    const named = !textOnly && !state.settings.seeded && !state.settings.demoSource && !stored?.demo &&
      parsed?.itemsBlank && hit.jiraSummary && titleItemReader(state.topology)(hit.jiraSummary);
    const titleHint = named && (named.items.length || named.unclear) && named;
    const labelRules = parsed?.labelRules ?? (basics.labelsKnown ? basics.labels : null);
    const work = parsed || stored;
    const itemCount = parsed ? parsed.cis.length + parsed.unknown.length : stored?.cis.length;
    const labelDefaults = !textOnly && canEdit && labelRules && work && (parsed || stored.origin === 'jira') &&
      editorWorkDefaults(labelRules, itemCount, work, parsed?.pinned ?? isPinned(basics.labels));
    const view = await issueSnapshot(effective(state), id, basics.key || issueKey, {
      ...source.servicesOnlyNote(stored || hit?.parsed, state.settings.source),
      ...(titleHint && { titleHint }),
      ...(hit?.affectedServices ? { affectedServices: hit.affectedServices, affectedServicesOmitted: hit.affectedServicesOmitted } : {}),
      searchPinned: hit?.parsed?.searchPinned ?? !!stored?.searchPinned,
      pinned: (hit?.parsed?.searchPinned ?? stored?.searchPinned) ||
        (hit?.parsed?.pinned ?? (basics.labelsKnown ? isPinned(basics.labels) : !!stored?.pinned)),
      bufferOverride: stored?.bufferMin ?? (hit?.parsed ? await store.getBuffer(id) : null) ?? null,
      sourceWarning: sourceWarning || (stored && sourceProblems[hit?.hint]),
      teamPaused: !!state.settings.teamIds?.includes(id),
      ...(hit ? { jiraVersion: hit.parsed?.version || null, sourceHint: hit.hint,
        ...(hit.parsed ? { initialCis: hit.parsed.cis, ...displayWork(hit.parsed), initialStart: hit.parsed.start, initialEnd: hit.parsed.end,
          fromFields: fieldNames(state.settings.source) } : {}) } : {}),
      ...(labelDefaults && { workLabels: labelDefaults }), canEdit, canMove, isCabPack: basics.labels.includes('last-path-cab-pack'),
    }, reference, viewer);
    if (textOnly && mapWarning(state.settings)) {
      view.incompleteCheck = true;
      view.warning = [view.warning, mapWarning(state.settings)].filter(Boolean).join(' ');
    }
    if (state.revision === await store.getRevision()) {
      const version = changeVersion(id, stored, state.settings);
      if (view.defaults) {
        view.defaults.tz = view.tz;
        if (view.origin === 'manual') view.defaults.changeVersion = version;
      }
      return { ...view, revision: state.revision, changeVersion: version };
    }
  }
  throw new Error('The schedule changed while checking this work item. Re-check it.');
}
// An incomplete set of *visible* partners could sound sufficient when a hidden third change is
// required. Only send complete, fully visible sets here. The redacted alternatives retain the rest.
function visiblePartners(alternatives, id, vis) {
  return alternatives.filter((alt) => alt.includes(id))
    .map((alt) => alt.filter((k) => k !== id).map((k) => vis.map[k]?.key))
    .filter((set) => set.length && set.every(Boolean));
}

async function issueSnapshot(state, issueId, issueKey, flags, reference, vis) {
  const { topology, settings, changes } = state;
  const tz = safeZone(settings.tz);
  const cis = (topology.cis || []).map((c) => ({ id: c.id, label: `${c.id} · ${c.type || 'item'}` }));
  const ch = changes.find((c) => c.id === String(issueId));
  const demoMap = settings.seeded && (!settings.mapSource || settings.mapSource === 'demo') && (topology.cis || []).some((c) => c.id === 'san-b');
  const sat = settings.saturday && settings.saturday > Date.now() ? localParts(settings.saturday, tz) : null;
  const defaults = !flags.isCabPack && demoMap && sat
    ? { date: `${sat.y}-${pad(sat.mo)}-${pad(sat.d)}`, time: '01:30', durationMin: 60, hint: 'Try san-b on the demo Saturday at 01:30 for 60 minutes: with the SAN-A firmware change it takes Online store, Payments API, Warehouse scanning and Payroll down, and Reporting on its own.' }
    : null;
  const zone = zoneLabel(tz, ch?.start ?? settings.saturday ?? Date.now());
  const common = { ...flags, warning: scheduleWarning(settings), key: issueKey,
    assets: settings.source?.ciField?.kind === 'assets' && (ch?.origin === 'jira' || !!flags.fromFields), cis, tz, zone, origin: ch?.origin || 'manual',
    bufferMin: ch?.bufferMin ?? settings.bufferMin, defaultBufferMin: settings.bufferMin };
  if (flags.sourceHint === 'missing-dates' && flags.initialStart == null && flags.initialEnd != null) {
    common.fixedEnd = `${fmt(flags.initialEnd, tz)} ${zoneLabel(tz, flags.initialEnd)}`;
  }
  if (!ch) {
    const missing = flags.sourceHint === 'missing-dates';
    const initial = missing && flags.initialStart != null ? localParts(flags.initialStart, tz) : null;
    return { ...common, tracked: false, ...(missing ? { origin: 'jira' } : {}),
      defaults: initial ? { date: `${initial.y}-${pad(initial.mo)}-${pad(initial.d)}`, time: `${pad(initial.h)}:${pad(initial.mi)}`,
        offset: offsetLabel(flags.initialStart, tz), durationMin: 60 } : defaults };
  }
  if (ch.origin === 'jira') common.fromFields = fieldNames(settings.source);
  const now = Date.now();
  const compiled = engine.compileServices(topology);
  const structures = new Map(compiled.map((s) => [s.id, s]));
  const res = boardAnalysis(state, now, { services: compiled });
  const pc = res.perChange[ch.id];
  const completed = completedAt(ch, now);
  const solo = engine.analyze({ ...pricing(settings), rollingBudgetMs: ROLLING_MS, topology, services: compiled, changes: asEngineChanges([ch]), bufferMin: settings.bufferMin, now });
  const soloServices = [...new Set(solo.alone.filter((e) => !e.past).flatMap((e) => e.services.map((s) => s.name)))];
  const byKey = Object.fromEntries(changes.map((c) => [c.id, c]));
  if (!vis.map[ch.id]) vis.map[ch.id] = { id: ch.id, key: issueKey, summary: ch.summary };
  const fits = responseBudget();
  const result = { collisions: [], exposures: [], alone: [], omitted: omissions() };
  for (const field of TYPES) {
    const source = field === 'collisions' ? [...res.collisions, ...res.coveredCollisions] : res[field];
    for (const ev of source.filter((e) => pc[field].includes(e.id))) {
      const mine = engine.clipEvent(ev, [[ev.start, ev.end]], now, ch.id);
      if (!mine) continue;
      // An unrelated pair can cut this service in the very same slice. Explain the first
      // proven cause for this participant, leaving the cut empty if the search found none.
      if (field === 'collisions') for (const s of mine.services) {
        const service = structures.get(s.id);
        const witness = s.alternatives[0];
        // Rolling cuts and their choices are already aligned by clipEvent.
        if (!s.slices[0]?.cuts && !s.slices[0]?.rollingFallback && !witness?.some((id) => byKey[id]?.rolling)) {
          s.cutSets = witness ? [engine.serviceCut(service, witness.map((k) => byKey[k]))] : [];
        }
      }
      const card = decorateEvent(mine, byKey, vis, tz, reference, res.perChange);
      card.changes = groupedRows(card.changes, vis);
      if (field !== 'alone') {
        card.partnerSets = visiblePartners(mine.alternatives, ch.id, vis);
        card.services.forEach((s, index) => {
          s.partnerSets = visiblePartners(mine.services[index].alternatives, ch.id, vis);
        });
      }
      if (addCard(result, field, card, fits)) attachDiagrams(card, mine, state, vis, tz, fits);
    }
  }
  const servicesTouched = compiled.filter((s) => ch.cis.some((ci) => s.cis.has(ci))).map((s) => s.name);
  const lp = localParts(ch.start, tz);
  const unknownCis = pc.unknownCis || [];
  const { windowWarning, ...placement } = completed ? {} : bookingWindow(state, ch);
  const checkWarning = [scheduleWarning(settings, res.rollingFallback || solo.rollingFallback, res.rollingTimedOut || solo.rollingTimedOut),
    ...(pc.gaps || []), ...checkWarnings(pc, (id) => vis.failed ? undefined : vis.map[id]?.key), pc.unlinkedCis?.length && 'Not checked. ' + unlinkedNote(pc.unlinkedCis)]
    .filter(Boolean).join(' ');
  const warning = [checkWarning, windowWarning].filter(Boolean).join(' ');
  const lastPaths = [];
  if (!completed) for (const p of pc.lastPaths) {
    const { lead, need } = lastPathParts(p, tz);
    const note = { ...p, text: lastPathText(p, tz), lead, need };
    if (!fits('notes', note)) break;
    lastPaths.push(note);
  }
  const sameItem = completed ? [] : sameItemWork({ ...ch, key: ch.id }, changes, vis, settings.bufferMin).warnings;
  const toConfirm = completed ? [] : numbersToConfirm(topology, ch, await confirmedFacts(topology, now, settings), [], Infinity).filter((n) => !n.assumed).map((n) => n.text);
  return {
    ...common, ...result, ...placement, warning, sameItem, toConfirm, incompleteCheck: !!checkWarning,
    tracked: true, ...displayWork(ch), ...(ch.manualRolling !== undefined ? { manualRolling: ch.manualRolling } : {}), rollingUnchecked: !!pc.rollingFallback,
    lastPaths, lastPathsOmitted: completed ? 0 : pc.lastPaths.length - lastPaths.length,
    defaults: { date: `${lp.y}-${pad(lp.mo)}-${pad(lp.d)}`, time: `${pad(lp.h)}:${pad(lp.mi)}`, offset: offsetLabel(ch.start, tz),
      durationMin: Math.round((ch.end - ch.start) / MIN), hint: null },
    change: { start: ch.start, end: ch.end, cis: ch.cis, unknownCis, unlinkedCis: pc.unlinkedCis, when: range(ch.start, ch.end, tz), past: ch.end <= now, started: ch.start <= now },
    status: completed ? 'done' : pc.status,
    aloneVerdict: { completed, safe: !completed && !missingDependency(pc) && !pc.freeze && !coverageGap(pc) && !soloServices.length,
      services: soloServices, unchecked: missingDependency(pc) },
    servicesTouched, visibilityFailed: vis.failed,
  };
}

// Only enter here once the schedule transaction has committed. Retain the previous top-level
// issue view shape on success. A failed read calls for Re-check, never a second edit.
async function committedView(context, deadline, priorityIds = [], mirror = true, removed = false) {
  // Leave time for the final read and for Forge to return the receipt even if Jira is slow.
  const syncBy = Math.min(deadline - 4500, Date.now() + 12_000);
  if (mirror && Date.now() < syncBy) await syncQuietly(undefined, { deadline: syncBy, priorityIds });
  try { return { ...await issueView(context, { deadline, removed }), committed: true, viewError: null }; }
  catch (e) { return { committed: true, viewError: e.message || 'Could not refresh this work item. Re-check it.' }; }
}

// The editor only shows minutes. Keep the original instant and elapsed
// duration whenever their controls are unchanged, including a DST fold.
export function editedTimes({ date, time, offset, durationMin, replaceEnd }, settings, previous) {
  const tz = safeZone(settings.tz);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) throw new Error('Pick a date and a start time.');
  const parsed = parseTime(`${date} ${time}`, settings);
  let start = parsed.ms;
  if (parsed.offsets?.length > 1) {
    if (!parsed.offsets.includes(offset)) throw new Error(`${date} ${time} happens twice in ${tz}. Include a UTC offset (${parsed.offsets.join(' or ')}).`);
    start = parseTime(`${date} ${time}${offset}`, settings).ms;
  }
  if (!Number.isFinite(start)) throw new Error(`${date} ${time} does not exist in ${tz}. Pick another date or time.`);
  const dur = Number(durationMin);
  const sameStart = previous?.start != null && Math.floor(previous.start / MIN) === Math.floor(start / MIN);
  if (sameStart) start = previous.start;
  const elapsed = previous?.end != null && previous?.start != null ? previous.end - previous.start : null;
  const sameDuration = elapsed > 0 && Math.round(elapsed / MIN) === dur;
  if (!sameStart && (start < Date.now() - DAY || start > Date.now() + 400 * DAY)) throw new Error('Pick a start between yesterday and about a year from now.');
  if (previous?.start == null && previous?.end != null && replaceEnd !== true) {
    const end = previous.end;
    if (end - start < 5 * MIN || end - start > 7 * DAY) {
      throw new Error('Pick a start between 5 minutes and 7 days before the planned end in Jira.');
    }
    return { start, end };
  }
  if (!sameDuration && (!Number.isFinite(dur) || dur < 5 || dur > 7 * 24 * 60)) throw new Error('A change lasts between 5 minutes and 7 days.');
  return { start, end: start + (sameDuration ? elapsed : dur * MIN) };
}

export function editorItems(cis, { topology, settings }, before, existing) {
  const known = new Set(topology.cis.map((c) => c.id));
  const requested = before && settings.source.ciField.kind === 'assets' ? before.cis : [...new Set(cis || [])];
  const clean = requested.filter((ci) => known.has(ci));
  if (requested.some((ci) => !known.has(ci) && !before?.unknown.includes(ci) && !existing?.cis.includes(ci))) {
    throw new Error('Some items are missing from this map. Check the configuration items and try again.');
  }
  if (!clean.length && !(before && !before.cis.length)) throw new Error('Pick at least one configuration item the change takes down.');
  return { requested, clean };
}

export function editorBuffer(bufferMin, previous) {
  if (bufferMin === undefined) return previous ?? undefined;
  if (bufferMin === null) return undefined;
  if (validBuffer(bufferMin)) return bufferMin;
  throw new Error(bufferError);
}

export async function saveChange({ issueId, issueKey }, payload, { editor = false } = {}) {
  const deadline = Date.now() + 20_000;
  if (!issueId) throw new Error('Open this from a work item.');
  const id = String(issueId);
  await requireEdit(id);
  let basics = await jira.getIssueBasics(id, { asUserIdentity: true, deadline });
  const receipt = await store.withClaim('edit:' + id, async () => {
    const state = await loadAll();
    const { settings, topology, changes, revision } = state;
    const existing = changes.find((c) => c.id === id);
    if ((editor || payload.tz !== undefined) && payload.tz !== safeZone(settings.tz)) throw new Error(zoneChanged);
    if ((editor || payload.changeVersion !== undefined) && payload.changeVersion !== changeVersion(id, existing, settings)) {
      throw new Error(draftChanged);
    }
    if (settings.teamIds?.includes(id)) throw new Error('Remove the demo before editing team changes.');
    const hit = await source.lookup(id, state, deadline);
    const before = hit?.parsed;
    const jiraOrigin = existing?.origin === 'jira';
    const refused = (message) => ({ committed: false, jiraUpdated: false, jiraError: message });
    if (!jiraOrigin && sourceProblems[before?.problem]) return refused(sourceProblems[before.problem]);
    if ((payload.jiraVersion !== undefined && payload.jiraVersion !== (before?.version || null)) ||
        (jiraOrigin && (!before || !matchesRow(before, existing))) || (!jiraOrigin && before && before.problem !== 'noDates')) {
      await source.refreshOne(id, state, hit);
      return refused(changedMessage);
    }
    if (!existing && changes.length >= MAX_CHANGES) throw new Error(`Last Path tracks up to ${MAX_CHANGES} changes per site in this version.`);
    const { cis, bufferMin } = payload;
    const { clean } = editorItems(cis, state, before, existing);
    const times = editedTimes(payload, settings, before || existing);
    const draftLabels = before && payload.workLabels !== undefined ? {
      rules: editorLabelRules(payload.workLabels, times, before), pinned: payload.workLabels.pinned,
    } : null;
    const previous = before || existing;
    const moving = previous && (times.start !== previous.start || times.end !== previous.end);
    let searchPinned = !!settings.source.pinJql && !!(before?.searchPinned ?? existing?.searchPinned);
    let pinNotice;
    if (!previous && settings.source.pinJql) {
      const until = Math.min(deadline - 6000, Date.now() + 2500);
      try { searchPinned = (await jira.pinMatches(settings.source.pinJql, [id], until)).has(id); }
      catch { pinNotice = jira.pinWarning; }
    }
    if (moving) {
      try { searchPinned = (await jira.pinMatches(settings.source.pinJql, [id], deadline)).has(id); }
      catch { return refused(jira.pinFailure); }
      // Jira-backed writes do a final user read in writeIssue. A manual
      // move needs the same check after waiting on the app-side search.
      if (!before) {
        const live = await jira.getIssueBasics(id, { asUserIdentity: true, deadline });
        if (settings.source.pinJql && live.updated !== basics.updated) return refused(changedMessage);
        basics = live;
      }
      if (!basics.labelsKnown) return refused('Jira could not confirm the pin label. Check the work item again.');
    }
    if (!moving && settings.source.pinJql && draftLabels?.pinned !== undefined && draftLabels.pinned !== before.pinned) {
      try { searchPinned = (await jira.pinMatches(settings.source.pinJql, [id], deadline)).has(id); }
      catch { return refused(jira.pinFailure); }
    }
    const wasLabelPinned = isPinned(basics.labels) || !!before?.pinned;
    if (moving && (wasLabelPinned || searchPinned)) return refused(searchPinned ? searchPinnedMessage : pinnedMessage);
    if (draftLabels && searchPinned) delete draftLabels.pinned;
    const labelPinned = draftLabels?.pinned ?? wasLabelPinned;
    let c = { ...existing, id, key: basics.key, summary: basics.summary, ...times, cis: clean,
      rolling: before ? before.rolling : (payload.rolling ?? existing?.rolling) === true,
      pinned: labelPinned || searchPinned, ...(settings.source.pinJql ? { searchPinned, labelPinned } : {}),
      demo: !!existing?.demo, origin: before ? 'jira' : 'manual' };
    if (basics.jiraOpen !== undefined) c.jiraOpen = basics.jiraOpen;
    if (!before && basics.labelsKnown) {
      c.manualRolling = (payload.rolling ?? existing?.manualRolling ?? existing?.rolling) === true;
      replaceWork(c, readWork(c, basics.labels));
    }
    const inherited = existing ? existing.bufferMin : bufferMin === undefined ? await store.getBuffer(id) : undefined;
    const buffer = editorBuffer(bufferMin, inherited);
    if (buffer === undefined) delete c.bufferMin;
    else c.bufferMin = buffer;
    delete c.sig; delete c.verdict;
    let written = false;
    if (before) {
      try {
        const result = await writeIssue(settings.source, c, topology, {
          settings, deadline: deadline - 6000, previous: jiraOrigin ? existing : null, missing: before,
          editorLabels: draftLabels, guard: () => store.checkRevision(revision),
        });
        c = result.row;
        written = result.written;
      } catch (e) {
        if (!e.writePending) {
          if (e.conflict) await source.refreshOne(id, state, { parsed: e.conflict });
          return refused(e.message);
        }
        // A timeout or 5xx can follow a committed PUT. Read the issue once
        // as the caller and verify all requested fields, including the CIs.
        // Keep local overrides in the original revision-guarded transaction.
        const hit = await source.readCurrent(id, state, deadline - 1500).catch(() => null);
        const confirmed = hit && e.confirm(hit.parsed);
        if (!confirmed) {
          if (hit) await source.refreshOne(id, state, hit, { reload: false }).catch(() => null);
          await source.requestRecheck().catch(() => console.warn('Could not schedule a Jira recheck.'));
          return { committed: false, unconfirmed: true,
            jiraError: 'Jira may have saved the edit. Check the work item and refresh Last Path before trying again.' };
        }
        c = confirmed;
        written = true;
      }
    }
    try {
      await store.withWriter(async () => {
        await store.checkRevision(revision);
        await store.putChange(c, { saveBuffer: bufferMin !== undefined });
      });
    } catch (e) {
      if (!written) throw e;
      return { committed: false, jiraUpdated: true, jiraDatesUpdated: !!moving, viewError: 'Jira was updated. Sync again to refresh Last Path.' };
    }
    const unchanged = existing && times.start === existing.start && times.end === existing.end && !!existing.pinned === !!c.pinned &&
      sameWork(existing, c) && sameItems(clean, before?.cis || existing.cis) &&
      (existing.bufferMin ?? settings.bufferMin) === (c.bufferMin ?? settings.bufferMin);
    return { mirror: !unchanged, ...(pinNotice ? { warning: pinNotice } : {}),
      ...(written ? { jiraUpdated: true, jiraDatesUpdated: !!moving } : {}) };
  });
  if (receipt.committed === false) return receipt;
  const { mirror, ...result } = receipt;
  return { ...await committedView({ issueId, issueKey }, deadline, [id], mirror), ...result };
}

export async function removeChange({ issueId, issueKey }) {
  const deadline = Date.now() + 20_000;
  if (!issueId) throw new Error('Open this from a work item.');
  await requireEdit(issueId);
  const id = String(issueId);
  await store.withWriter(async () => {
    if ((await store.getSettings()).teamIds?.includes(id)) throw new Error('Remove the demo before editing team changes.');
    await markCleanup([id]);
    await store.deleteChange(id);
  });
  return committedView({ issueId, issueKey }, deadline, [], true, true);
}

// Labels omitted from a bulk response are not proof that a change
// is unpinned. A direct user read can resolve an omitted field. Stop
// retrying when the shared planning budget expires.
async function confirmLabels(visible, deadline) {
  const missing = Object.values(visible).filter((v) => !v.labelsKnown);
  for (let i = 0; i < missing.length && Date.now() + 250 < deadline; i += 5) {
    await Promise.all(missing.slice(i, i + 5).map(async (v) => {
      const fresh = await jira.getIssueBasics(v.id, { asUserIdentity: true, deadline }).catch(() => null);
      if (fresh?.labelsKnown && fresh.id === v.id && fresh.key === v.key) {
        v.labels = fresh.labels;
        v.labelsKnown = true;
      }
    }));
  }
}

// ---------------------------------------------------------------- re-slot
// Analyse every change. Lock both hidden and browse-only work items in the search.
export async function propose({ accountId }, { textOnly = false, scope } = {}) {
  const deadline = Date.now() + 21_000;
  await source.refreshIfDue();
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist: true, allowDemoWrite: false, deferSync: true });
  if (textOnly && (!state.topology.services.length || !state.topology.cis.length)) return null;
  const vis = await visibility(state.changes);
  if (vis.failed) throw new Error('Jira could not confirm which work items you can see. Try planning again.');
  state = effective(await readScheduleWork(state, { persist: true, confirm: true, deadline: Math.min(deadline, Date.now() + 5000) }));
  const { topology, changes, settings } = state;
  const windows = schedulingWindows(state);
  const tz = safeZone(settings.tz);
  const now = Date.now();
  const openings = windows.filter((w) => w.type !== 'freeze');
  const other = { id: 'other', name: 'Outside maintenance windows' };
  const chosen = resolveScope([...openings, other], scope);
  const spans = chosen && (chosen === other ? outside(openings) : [[chosen.start, chosen.end]]);
  const scoped = (c) => !spans || intersects(spans, c.start, engine.changeEnd(c));
  const scopedAnalysis = chosen && boardAnalysis(state, now);
  const selected = chosen && windowFindings(spans, scopedAnalysis, now, new Set()).events;
  const scopeHasRisk = !chosen || !!(selected.collisions.length || selected.exposures.length);
  const editableIds = await editable(vis);
  const team = new Set(settings.teamIds);
  // Never reveal the pin status of a hidden work item in the plan count.
  const input = asEngineChanges(changes).map((c) => {
    if (!vis.map[c.id]) return { ...c, locked: true, pinned: false };
    if (state.unreadWork.has(c.id)) return { ...c, locked: true };
    return scopeHasRisk && scoped(c) && editableIds.has(c.id) && !team.has(c.id) ? c : { ...c, locked: true };
  });
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const keyName = (id) => { const c = byId[id]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const reference = await references(state);
  const budgetMs = Math.min(15_000, Math.max(0, deadline - Date.now()));
  // Keep every job in the safety analysis, including jobs outside the
  // selected window. Only bookings in the selected window may move.
  const plan = engine.proposeReslot({ ...pricing(settings), budgetMs, rollingBudgetMs: ROLLING_MS, topology, changes: input, windows,
    preferExact: settings.preferExact !== false, bufferMin: settings.bufferMin, now, displayKey: keyName,
    visibleKey: (id) => vis.map[id]?.key });
  if (!plan.before || plan.before.collisions === null) throw new Error('This schedule is too large to plan within the time limit. Try again, or plan one window at a time by moving some changes first.');
  const id = `plan-${randomUUID().replaceAll('-', '')}`;
  const mapped = new Set(topology.cis.map((c) => c.id));
  const affected = plan.moves.length ? engine.compileServices(topology) : [];
  const linked = new Set(affected.flatMap((s) => [...s.cis]));
  const gapsFor = coverageWarnings(state, now, affected);
  const missingLabels = workLabelWarnings(state, affected);
  const scheduled = new Map(changes.map((c) => [c.id, c]));
  const bookings = new Map();
  const moves = plan.moves.map((m) => {
    const candidate = { ...byId[m.key], ...m.to };
    const bookedWith = [...engine.sameItemBookings(candidate, scheduled.values(), settings.bufferMin)].map(({ row }) => row.id);
    bookings.set(m.key, bookedWith);
    const { warnings: sameItem } = sameItemWork(candidate, scheduled.values(), vis, settings.bufferMin);
    scheduled.set(m.key, candidate);
    const d = display(byId[m.key], vis);
    const unknown = byId[m.key].cis.filter((ci) => !mapped.has(ci));
    const unused = m.cis.filter((ci) => mapped.has(ci) && !linked.has(ci));
    const coverage = [
      unknown.length && `Only mapped items were checked. The map does not include ${namedList(unknown.slice(0, 5), Math.max(0, unknown.length - 5))}.`,
      unused.length && unlinkedNote(unused),
      ...gapsFor(m.cis, m.to.start),
      missingLabels({ ...m.to, key: m.key, cis: m.cis, bufferMin: byId[m.key].bufferMin }) && workLabelGap,
    ].filter(Boolean).join(' ');
    const reason = m.reason.length <= 1800 ? m.reason : 'Review the full risk on the board for this move.';
    return { id: reference(`move:${m.key}`), writesJira: byId[m.key].origin === 'jira', kind: m.kind || 'outage', ...(m.effect ? { effect: m.effect } : {}), partial: !!m.partial, key: d.key, summary: d.summary, title: shortMoveTitle(d.summary),
      ...(m.clearsInPlan && { clearsInPlan: true }),
      ...(m.startsAsEnds && { startsAsEnds: m.startsAsEnds }),
      ...(sameItem.length && { sameItem }),
      ...(coverage && { coverage }),
      from: m.from, to: m.to, ...displayWork(byId[m.key]), cis: m.cis, window: m.window, reason, resolves: m.resolves ? reference(m.resolves) : null,
      ...(textOnly ? { services: affected.filter((s) => m.cis.some((ci) => s.cis.has(ci))).map((s) => s.name) } : {}),
      fromLabel: range(m.from.start, m.from.end, tz), toLabel: range(m.to.start, m.to.end, tz) };
  });
  // The digest includes unmoved jobs in the affected windows.
  const topologyVersion = settings.topologyVersion || 0;
  if (moves.length) {
    const intervals = planIntervals(plan.moves, windows, byId);
    const reviewed = reviewedRows(changes, intervals);
    await store.savePlan({
      id, createdAt: now, by: accountId || null, zone: tz, topologyVersion, revision: state.revision, intervals,
      scheduleSig: scheduleSig(reviewed), jiraSig: jiraSig(reviewed),
      moves: moves.map(({ id: moveId, key, title, kind, from, to, window, fromLabel, toLabel, sameItem }, i) => ({
        id: plan.moves[i].key, moveId, key, title, kind, from, to, window, fromLabel, toLabel,
        ...(sameItem && { sameItem, bookedWith: bookings.get(plan.moves[i].key) }),
        ...(plan.moves[i].freesFor && { freesFor: plan.moves[i].freesFor }),
      })),
    });
  }
  const newExposures = [];
  let room = 220_000;
  for (const e of plan.newExposures) {
    const item = { changes: e.changes.map(keyName), services: e.services };
    room -= bytes(item);
    if (room < 0) break;
    newExposures.push(item);
  }
  // Leaving out one move is the usual question. Answer it with the plan, so that the board replies at once.
  const without = {};
  if (!textOnly && moves.length > 1) {
    const until = Math.min(deadline - 4000, Date.now() + 3000);
    for (const [i, move] of moves.entries()) {
      const rest = Date.now() < until && choiceResult(state, plan.moves.filter((_, j) => j !== i).map((m) => ({ id: m.key, to: m.to })), until);
      if (!rest) break;
      without[move.id] = rest;
    }
  }
  const active = changes.filter((c) => scoped(c) && !completedAt(c, now));
  const mappedCheck = scopedAnalysis || (textOnly && !plan.before.collisions && !plan.before.exposures
    ? boardAnalysis(state, now, { includeSlices: false }) : null);
  const needsFix = chosen ? scopeHasRisk : plan.before.collisions || plan.before.exposures;
  const incomplete = !!(mappedCheck && active.some((c) => mappedCheck.perChange[c.id]?.status === 'unchecked'));
  return {
    id, createdAt: now, topologyVersion, moves, before: plan.before, after: plan.after, zone: tz,
    ...(Object.keys(without).length && { without }),
    ...(chosen && { scope: chosen.name }),
    clean: !needsFix && !plan.truncated && !plan.rollingFallback, incomplete,
    warning: [scheduleWarning(settings, plan.rollingFallback, plan.rollingTimedOut), hasUndated(settings) && omittedDates,
      active.some((c) => state.unreadWork.has(c.id)) && workLabelGap,
      textOnly && !active.length && (chosen ? 'No changes are tracked in this window.' : 'No changes are tracked yet.'),
      settings.projectAdminsOnly && 'Only project administrators can apply plans. Check every selected project before confirming.',
      textOnly && mapWarning(settings),
      changes.some((c) => !completedAt(c, now) && c.cis.some((id) => !mapped.has(id))) &&
        'The estimates cover only configuration items on the service map.'].filter(Boolean).join(' '),
    pinnedCount: plan.pinnedCount,
    lockedCount: input.filter((c) => scoped(c) && c.locked && !c.pinned && engine.changeEnd(c) > now &&
      (scopeHasRisk || state.unreadWork.has(c.id) || !editableIds.has(c.id) || team.has(c.id))).length,
    newExposures, newExposuresOmitted: plan.newExposures.length - newExposures.length,
    unsolved: plan.unsolved.length, unsolvedExposures: (plan.unsolvedExposures || []).length,
    truncated: !!plan.truncated, rollingFallback: !!plan.rollingFallback, searchLimited: !!plan.searchLimited && (plan.untried || []).length > 0, untried: (plan.untried || []).length,
    writesJira: plan.moves.some((m) => byId[m.key] && byId[m.key].origin === 'jira'),
  };
}

function checkPlan(plan, accountId) {
  if (!plan?.createdAt || Date.now() - plan.createdAt > PLAN_TTL_MS) throw new Error('That plan has expired or does not exist. Plan again.');
  if (!accountId || plan.by !== accountId) throw new Error('Only the person who proposed this plan can apply it.');
}
function guardLeadTime(moves) {
  const now = Date.now();
  for (const m of moves) {
    if (m.from.start <= now) throw new Error('A selected change has already started. Plan again.');
    if (m.from.start <= now + 30 * MIN || m.to.start < now + 30 * MIN) {
      throw new Error('A selected change is inside the 30-minute lead time. The plan is out of date. Plan again.');
    }
  }
}

const jiraChanged = 'The schedule changed in Jira since this plan; plan again.';
const timeLimit = 'The time limit was reached. Plan again for the remaining moves.';
const recheckPlan = 'The schedule needs a fresh check. Plan again.';
const deferredMove = (key) => ({ key, deferred: true, reason: 'Time limit reached before the move.' });

// Before the permission pass completes, even a key on this user's own
// plan may have become restricted. Never copy unverified names out of KVS.
async function noTimeToApply(plan, deadline) {
  const visible = await jira.visibleIssues(plan.moves.map((m) => m.id), { idsOnly: true, deadline }).catch(() => ({}));
  const failed = plan.moves.map((m) => deferredMove(visible[m.id]?.key || 'A restricted work item'));
  return { applied: [], failed, warning: timeLimit, after: null, jiraUpdated: 0, jiraFailed: 0 };
}

function analyzeBy(state, rows, until) {
  const expired = Symbol('apply deadline');
  let ticks = 0;
  try {
    if (Date.now() >= until) return null;
    const now = Date.now();
    const upcoming = rows.filter((row) => !completedAt(row, now, state.settings.bufferMin));
    return engine.analyze({ ...pricing(state.settings), rollingBudgetMs: rollingTime(until), topology: state.topology, changes: asEngineChanges(upcoming),
      bufferMin: state.settings.bufferMin, now, includeSlices: true,
      checkBudget() { if (++ticks % 64 === 0 && Date.now() >= until) throw expired; } });
  } catch (e) {
    if (e === expired) return null;
    throw e;
  }
}

// Resolve a lost response from the fields themselves. Preserve the
// confirmation even when storing the refreshed row fails. Never replay a PUT.
async function recoverMove(latest, revision, revisionChanged, row, written, writePending, deadline) {
  let verified = written;
  try {
    const hit = await source.readCurrent(row.id, latest, deadline);
    const fresh = hit.parsed;
    if (writePending && fresh.start === row.start && fresh.end === row.end) verified = true;
    const state = revisionChanged ? await loadAll() : { ...latest, revision };
    if (revisionChanged) {
      // A simultaneous source replacement must never import this item
      // into a new search, even if it has the same project and status.
      const mapping = ({ lastSync, ...rest }) => rest;
      if (digest(mapping(state.settings.source)) !== digest(mapping(latest.settings.source)) ||
          state.settings.topologyVersion !== latest.settings.topologyVersion ||
          !state.changes.some((c) => c.id === row.id && c.origin === 'jira')) return { verified, uncertain: true };
    }
    await source.refreshOne(row.id, state, hit, { reload: false });
    return { verified, uncertain: false };
  } catch { return { verified, uncertain: true }; }
}

// Narrow the moves, keeping the full reviewed intervals, signatures and
// revision. Always execute in plan order. Rovo can name the displayed keys.
function selectMoves(plan, ids, allowKeys) {
  if (ids === undefined) return plan;
  const invalid = () => new Error('Select one or more distinct moves from this plan.');
  if (!Array.isArray(ids) || !ids.length || ids.length > plan.moves.length) throw invalid();
  const selected = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id) throw invalid();
    const move = plan.moves.find((m) => allowKeys ? m.key === jira.issueKeyFrom(id) : m.moveId === id);
    if (!move || selected.has(move)) throw invalid();
    selected.add(move);
  }
  return { ...plan, moves: plan.moves.filter((m) => selected.has(m)) };
}

// What a smaller selection would leave, measured like the plan itself. Reads only: Apply checks everything again.
export async function planChoice({ accountId }, planId, moveIds) {
  const saved = planId ? await store.getPlan(String(planId)) : null;
  checkPlan(saved, accountId);
  const plan = selectMoves(saved, moveIds, false);
  const state = effective(await loadAll());
  if (state.revision !== saved.revision) return { stale: true };
  return choiceResult(state, plan.moves, Date.now() + 8_000) || { stale: true };
}

function choiceResult(state, moves, until) {
  const slots = new Map(moves.map((m) => [m.id, m.to]));
  const rows = state.changes.map((c) => slots.has(c.id) ? { ...c, ...slots.get(c.id) } : c);
  const result = analyzeBy(state, rows, until);
  if (!result || result.rollingFallback) return null;
  const down = result.collisions.filter((e) => !e.past).flatMap((e) => e.services.map((s) => s.name));
  return { after: { ...result.totals, noSpareServices: result.noSpareServices }, down: [...new Set(down)].sort() };
}

function applyClock() {
  // All stages share one clock. Within Forge's 25 s leave 5 s for KVS
  // and the response. Stop opening moves at 14 s, allow PUT until 16 s,
  // confirmation until 18 s and one recovery read until 20 s.
  const started = Date.now();
  const deadline = started + 20_000;
  const readBy = started + 14_000;
  const writeBy = started + 16_000;
  const confirmBy = started + 18_000;
  const outOfTime = () => Date.now() + 250 >= readBy;
  return { started, deadline, readBy, writeBy, confirmBy, outOfTime };
}

export async function apply({ accountId }, planId, moveIds, { allowKeys = false, confirmedMoves } = {}) {
  const clock = applyClock();
  const saved = planId ? await store.getPlan(String(planId)) : null;
  checkPlan(saved, accountId);
  const plan = selectMoves(saved, moveIds, allowKeys);
  // Only the Rovo action accepts keys. Its card must agree with every
  // selected destination before even acquiring a lock or refreshing KVS.
  if (allowKeys && !matchesConfirmedMoves(confirmedMoves, plan.moves, plan.zone)) {
    const visible = await jira.visibleIssues(plan.moves.map((m) => m.id), { idsOnly: true, deadline: clock.readBy }).catch(() => ({}));
    if (plan.moves.some((m) => visible[m.id]?.key !== m.key)) {
      return { mismatch: 'Nothing was applied. Jira could not confirm the selected work items. Request a new plan.' };
    }
    const targets = plan.moves.map((m) => `${m.key} → ${m.toLabel}`).join('; ');
    return { mismatch: `Nothing was applied. The confirmed times do not match the plan. Show the user these moves and confirm again.\n${targets}` };
  }
  const result = await withFreshSchedule(clock, plan, (latest) => applySelected(accountId, saved, plan, latest,
    { ...clock, ownersAgreed: !allowKeys && Array.isArray(moveIds) }));
  if (allowKeys && result.applied.length && result.applied.length < saved.moves.length) return { ...result, needsProposal: true };
  return result;
}

function withFreshSchedule(clock, plan, run) {
  // Two different plans can reserve the same destination for different
  // issues. Serialize Apply from the fresh search through confirmation and
  // local commit. The general writer stays available during Jira round trips.
  return store.withClaim('apply-schedule', async () => {
    const refresh = await source.refreshForPlan(clock.started + 11_000);
    if (refresh?.timedOut || clock.outOfTime()) {
      if (plan) return noTimeToApply(plan, clock.writeBy);
      throw new Error(timeLimit);
    }
    return run(await loadAll());
  });
}

// A single requested window has no stored proposal or plan id. Resolve the
// key as the caller and check the exact interval against the fresh schedule
// under the same lock as Apply. Never turn a local row into a Jira edit:
// the sidebar may ask to move one ({ local: true }), and its time changes only in Last Path.
export async function applyRequestedWindow({ accountId }, key, checkWindow, { local = false } = {}) {
  if (!accountId) throw new Error('Jira could not confirm your account.');
  const clock = applyClock();
  const issue = await jira.getIssueBasics(key, { asUserIdentity: true, deadline: clock.readBy }).catch(() => null);
  const notFound = 'That change is not in the Last Path change schedule, or you cannot see it.';
  if (!issue || issue.key !== key) throw new Error(notFound);
  const { id } = issue;
  const requireSource = (row, settings) => {
    if (!row) throw new Error(notFound);
    const movable = row.origin === 'jira' ? settings.source.mode === 'jira' : local;
    if (!movable || settings.teamIds?.includes(id) ||
        (settings.seeded && !row.demo)) throw new Error('Only changes scheduled through Jira can be moved this way.');
  };
  const settings = await store.getSettings();
  requireSource(await store.getChange(id), settings);
  await requireEdit(id, clock.readBy, settings.projectAdminsOnly === true);
  if (!issue.labelsKnown) throw new Error('Jira could not confirm the pin label. Check the work item again.');
  if (isPinned(issue.labels)) throw new Error(pinnedMessage + '.');
  return withFreshSchedule(clock, null, async (latest) => {
    const active = await keepDemoFresh(latest, { persist: false });
    const state = effective(await readScheduleWork(active, { deadline: clock.readBy }));
    const row = state.changes.find((c) => c.id === id);
    requireSource(row, state.settings);
    if (state.demoWaiting || state.rolling) throw new Error('Refresh the demo on the Last Path board before moving changes.');
    if (state.unreadWork.has(id)) throw new Error(workLabelGap);
    if (row.searchPinned || row.pinned) throw new Error((row.searchPinned ? searchPinnedMessage : pinnedMessage) + '.');
    if (!sameWork(readWork(row, issue.labels), row)) throw new Error(changedMessage);
    const { to, window, bookedWith } = await checkWindow(state, row, issue.labels, clock.readBy);
    const from = { start: row.start, end: row.end };
    const move = { id, key, from, to, window, bookedWith, kind: 'requested', toLabel: range(to.start, to.end, safeZone(state.settings.tz)) };
    guardLeadTime([move]);
    const intervals = planIntervals([{ ...move, key: id }], schedulingWindows(state, to.start), { [id]: row });
    return applySelected(accountId, null, { moves: [move], intervals }, latest, clock);
  });
}

async function applySelected(accountId, saved, plan, latest, { deadline, readBy, writeBy, confirmBy, outOfTime, ownersAgreed }) {
  const current = effective(latest);
  if (!plan.intervals) throw new Error('This plan is out of date. Plan again.');
  const reviewed = reviewedRows(current.changes, plan.intervals);
  if (saved && plan.jiraSig !== jiraSig(reviewed)) throw new Error(jiraChanged);
  // Check every selected issue before consuming the plan or moving any
  // work. Do not trust a proposal-time permission or a UI/action input.
  const projectAdminsOnly = latest.settings.projectAdminsOnly === true;
  const permissions = await Promise.allSettled(plan.moves.map((m) => requireEdit(m.id, readBy, projectAdminsOnly)));
  const denied = permissions.findIndex((p) => p.status === 'rejected');
  if (outOfTime() || permissions.some((p) => p.reason?.cause?.deferred || p.reason?.cause?.ambiguous)) {
    return noTimeToApply(plan, writeBy);
  }
  if (denied >= 0) {
    const { id } = plan.moves[denied];
    const visible = await jira.visibleIssues([id], { deadline: writeBy }).catch(() => ({}));
    if (!visible[id]?.key) throw new Error('A restricted work item — Jira could not confirm access to this work item.');
    throw new Error(`${visible[id].key} — ${permissions[denied].reason.message}`);
  }
  const byId = new Map(latest.changes.map((c) => [c.id, c]));
  const external = plan.moves.some((m) => byId.get(m.id)?.origin === 'jira');
  // The search index may still show the old slot of an unmoved neighbour.
  // Verify even rows indexed outside the reviewed windows before consuming the plan.
  const direct = await source.confirmDestinations(latest, plan.moves, readBy);
  // A manual neighbour has no Jira dates to reconcile, but its patch
  // labels can still change after planning. Include hidden neighbours
  // in this internal check, returning no names or label details.
  const selected = new Set(plan.moves.map((m) => m.id));
  const neighbours = current.changes.filter((c) => c.origin !== 'jira' && !selected.has(c.id) &&
    !latest.settings.teamIds?.includes(c.id) && !completedAt(c, Date.now()) &&
    intersects(plan.intervals, c.start, engine.changeEnd(c)));
  if (neighbours.length && !direct?.timedOut && !outOfTime()) {
    const observed = await jira.visibleIssues(neighbours.map((c) => c.id), { asUserIdentity: false, deadline: readBy })
      .catch(() => null);
    if (outOfTime()) return noTimeToApply(plan, writeBy);
    if (!observed) throw new Error(recheckPlan);
    for (const row of neighbours) {
      const item = observed[row.id];
      if (!item?.labelsKnown) {
        // A new label can increase even a one-at-a-time manual limit.
        if (row.rolling && row.cis.length > 1) throw new Error(recheckPlan);
      } else if (!sameWork(readWork(row, item.labels), row)) throw new Error(jiraChanged);
    }
  }
  if (direct?.timedOut || outOfTime()) return noTimeToApply(plan, writeBy);
  const baseline = analyzeBy(latest, current.changes, readBy);
  if (baseline?.rollingFallback) throw new Error(rollingMessage(baseline) + ' Plan again before moving changes.');
  if (!baseline || outOfTime()) return noTimeToApply(plan, writeBy);
  const newBooking = (m, rows, simultaneous = []) => {
    if (!saved && !m.bookedWith) return false;
    const candidate = rows.find((row) => row.id === m.id);
    if (!candidate) return false;
    for (const { row } of engine.sameItemBookings(candidate, rows, latest.settings.bufferMin)) {
      if (m.bookedWith?.includes(row.id)) continue;
      if (!simultaneous.some((other) => other.id === row.id && other.bookedWith?.includes(m.id))) return true;
    }
    return false;
  };
  const bookingChanged = 'A change already works on the same item at this time. Review the new booking before moving.';
  // Manual moves commit atomically. A destination may depend on a slot
  // freed by an unchecked move, so recheck the actual set before committing.
  let localResult;
  if (!external) {
    const slots = new Map(plan.moves.map((m) => [m.id, m.to]));
    const proposed = current.changes.map((c) => slots.has(c.id) ? { ...c, ...slots.get(c.id) } : c);
    if (plan.moves.some((m) => newBooking(m, proposed, plan.moves))) throw new Error(bookingChanged);
    localResult = analyzeBy(latest, proposed, readBy);
    if (localResult?.rollingFallback) throw new Error(rollingMessage(localResult) + ' Plan again before moving changes.');
    if (!localResult || outOfTime()) return noTimeToApply(plan, writeBy);
  }
  // A manual change has no JQL row and no Jira PUT preflight. Check all
  // selected labels as the caller, outside the installation-wide writer.
  const pinJql = latest.settings.source.pinJql;
  const selectedIds = plan.moves.map((m) => m.id);
  // A local-only transaction has no per-issue Jira write guard. Ensure
  // the issues stay unchanged across the reconciled keep-in-place query.
  const beforePins = pinJql && !external ? await jira.visibleIssues(selectedIds, { deadline: readBy }) : null;
  const searchPins = await jira.pinMatches(pinJql, selectedIds, readBy);
  let visible;
  try {
    visible = await jira.visibleIssues(plan.moves.map((m) => m.id), { deadline: readBy });
  } catch (e) {
    if (e.deferred || e.ambiguous || outOfTime()) return noTimeToApply(plan, writeBy);
    throw new Error('Jira could not confirm the pin labels. Plan again.');
  }
  if (outOfTime()) return noTimeToApply(plan, writeBy);
  await confirmLabels(visible, readBy);
  for (const m of plan.moves) {
    if (!visible[m.id]) throw new Error('Jira could not confirm the pin labels. Plan again.');
    if (visible[m.id].key !== m.key) throw new Error('A work item key changed in Jira. Plan again.');
    if (searchPins.has(m.id) || byId.get(m.id)?.searchPinned) throw new Error(searchPinnedMessage + '. Plan again.');
    if (beforePins && (!beforePins[m.id] || beforePins[m.id].updated !== visible[m.id].updated)) throw new Error(changedMessage);
    if (!visible[m.id].labelsKnown) throw new Error('Jira could not confirm the pin labels. Plan again.');
    const row = byId.get(m.id);
    if (!row) throw new Error('The plan is out of date. Plan again.');
    if (!sameWork(readWork(row, visible[m.id].labels), row)) throw new Error(jiraChanged);
    if (m.kind === 'exact' && (!row.downtimeMin || m.to.start < row.start || m.to.end > row.end ||
        m.to.end - m.to.start !== row.downtimeMin * MIN || m.to.end - m.to.start >= row.end - row.start)) throw new Error(jiraChanged);
    if (isPinned(visible[m.id].labels) || row.pinned) {
      await refreshPins(latest, visible, true);
      throw new Error(pinnedMessage + '. Plan again.');
    }
  }
  const commit = async () => {
    const guard = () => {
      if (saved) checkPlan(plan, accountId);
      guardLeadTime(plan.moves);
      if (outOfTime()) throw Object.assign(new Error(timeLimit), { deferred: true });
    };
    const updates = plan.moves.map((m) => {
      const row = { ...byId.get(m.id), start: m.to.start, end: m.to.end };
      // The label stays in Jira. A revised duration can change how it is read.
      return m.kind === 'exact' || m.kind === 'requested' ? replaceWork(row, readWork(row, visible[m.id].labels)) : row;
    });
    await store.withWriter(async () => {
      if (saved) checkPlan(await store.getPlan(plan.id), accountId);
      guard();
      await store.checkRevision(latest.revision);
      // A requested window was checked against this very revision inside
      // apply-schedule. Only a saved plan has an earlier snapshot to verify
      // and a single-use token to consume. A Jira row is written below, move by
      // move; a local one has no other writer, so its new time is stored here.
      if (!saved) {
        if (!external) await store.applyMoves(updates, null, guard);
        return;
      }
      if (latest.localRevision > plan.revision || (latest.settings.topologyVersion || 0) !== plan.topologyVersion ||
          scheduleSig(reviewed) !== plan.scheduleSig) {
        throw new Error('The plan is out of date because the service map or schedule changed. Plan again.');
      }
      if (!external && !engine.safeTransition(baseline, localResult)) {
        throw new Error('The selected moves would add downtime without the other moves. Choose a different selection.');
      }
      // Consume the plan before the first external effect. A purely local
      // plan still commits atomically, including its final time guard.
      if (external) await store.consumePlan(plan.id, guard);
      else await store.applyMoves(updates, plan.id, guard);
    });
    const moves = [];
    const receipts = [];
    const failed = [];
    let rows = current.changes;
    let result = external ? baseline : localResult;
    let revision = latest.revision;
    let warning;
    let reload = false;
    let uncertain = false;
    for (const [i, m] of plan.moves.entries()) {
      const row = updates[i];
      const remote = row.origin === 'jira';
      if (external && !warning && (!result || outOfTime())) warning = timeLimit;
      if (warning) {
        failed.push(warning === timeLimit ? deferredMove(m.key) : { key: m.key, reason: recheckPlan });
        continue;
      }
      const candidate = rows.map((c) => {
        if (c.id !== m.id) return c;
        return m.kind === 'requested' ? { ...row, bufferMin: c.bufferMin } : { ...c, ...m.to };
      });
      if (external && newBooking(m, candidate)) {
        failed.push({ key: m.key, reason: bookingChanged });
        continue;
      }
      const trial = external ? analyzeBy(latest, candidate, readBy) : null;
      if (external && (!trial || outOfTime())) {
        warning = timeLimit;
        failed.push(deferredMove(m.key));
        continue;
      }
      if (trial?.rollingFallback) {
        warning = rollingMessage(trial);
        failed.push({ key: m.key, reason: recheckPlan });
        continue;
      }
      if (external && !engine.safeTransition(result, trial)) {
        failed.push({ key: m.key, reason: 'This move would add downtime without an earlier move.' });
        continue;
      }
      let written = false;
      let labelled = false;
      if (external) {
        try {
          await store.withClaim('edit:' + m.id, async () => {
            // An earlier move can have taken several seconds. Keep a
            // revoked project grant from carrying over into another edit.
            if (projectAdminsOnly) await requireEdit(m.id, readBy, true);
            const verify = async () => {
              await store.checkRevision(revision);
              guard();
            };
            await verify();
            let confirmed = row;
            if (remote) {
              const edit = await writeIssue(latest.settings.source, row, latest.topology,
                { settings: latest.settings, deadline: writeBy, readBy, confirmBy, datesOnly: true, expectedKey: m.key,
                  previous: byId.get(m.id), guard: verify });
              confirmed = edit.row;
              written = edit.written;
              labelled = edit.labelled;
              if (edit.changed) {
                warning = 'Jira confirmed the dates. Other details changed during the move. Review the schedule and plan again.';
                reload = true;
                if (edit.parsed.problem) {
                  await source.refreshOne(m.id, { ...latest, revision }, { parsed: edit.parsed }, { reload: false });
                  return;
                }
              }
            } else {
              // Earlier Jira edits may have taken seconds in a mixed plan.
              const hits = await jira.pinMatches(latest.settings.source.pinJql, [m.id], readBy);
              const live = await jira.getIssueBasics(m.id, { asUserIdentity: true, deadline: readBy });
              if (!live.labelsKnown || live.key !== m.key || !sameWork(readWork(byId.get(m.id), live.labels), byId.get(m.id))) throw new Error(recheckPlan);
              if (hits.has(m.id)) throw new Error(searchPinnedMessage);
              if (pinJql && live.updated !== visible[m.id].updated) throw new Error(changedMessage);
              if (isPinned(live.labels)) {
                await refreshPins({ ...latest, revision }, { [m.id]: live }, true);
                throw new Error(pinnedMessage);
              }
            }
            revision = await store.withWriter(async () => {
              if (remote) await store.checkRevision(revision);
              else await verify();
              await store.putChange(confirmed);
              return store.getRevision();
            });
          });
        } catch (e) {
          // A definite rejection still deserves its own reason even
          // when it arrived too late to start another move.
          const timedOut = e.deferred || (e.ambiguous && outOfTime());
          const revisionChanged = revision !== await store.getRevision().catch(() => null);
          const stopped = written || !!e.conflict || e.ambiguous || timedOut || !remote || revisionChanged;
          if (revisionChanged) reload = true;
          if (stopped) warning = timedOut ? timeLimit : recheckPlan;
          // If a receipt was lost, re-read once, never retry a PUT. In
          // particular, a KVS fault cannot undo a Jira-confirmed move.
          let verified = written;
          if (remote && (written || e.conflict || e.writePending)) {
            reload = true;
            ({ verified, uncertain } = await recoverMove(latest, revision, revisionChanged, row, written, e.writePending, deadline));
          }
          if (!verified) {
            if (e.writePending) {
              uncertain = true;
              failed.push({ key: m.key, unconfirmed: true, reason: 'Check the work item in Jira before trying again.' });
            } else if (timedOut) failed.push(deferredMove(m.key));
            else failed.push({ key: m.key, reason: e.message, ...(remote ? { jiraUpdated: false, jiraError: e.message } : {}) });
            continue;
          }
        }
      }
      moves.push(m);
      receipts.push(remote ? { jiraUpdated: true, labelled } : {});
      rows = candidate;
      if (external) result = trial;
    }
    if (uncertain) await source.requestRecheck().catch(() => console.warn('Could not schedule a Jira recheck.'));
    // The successful trials isolate this actor's effects even if recovery
    // has to reload a newer schedule containing someone else's edits.
    const movedResult = result;
    let committed = { ...current, revision: external ? revision : latest.revision + 1 };
    if (!uncertain && (reload || !result)) {
      try {
        const final = reload ? effective(await loadAll()) : null;
        if (final) committed = final;
        result = analyzeBy(final || latest, final?.changes || rows, deadline + 1500);
      } catch { uncertain = true; }
    }
    // A clean refusal or a missing prerequisite had no effect. Restore
    // the FULL selection under both claims, keeping the original owner,
    // createdAt, revision and signatures. Never revive an uncertain PUT.
    let retained = false;
    if (saved && external && !moves.length && !uncertain && !reload && !warning && failed.length &&
        Date.now() < saved.createdAt + PLAN_TTL_MS && revision === await store.getRevision()) {
      await store.savePlan(saved);
      retained = true;
    }
    return { moves, receipts, failed, warning, retained, finalResult: uncertain ? null : result, committed, movedResult };
  };
  const { moves, receipts, failed, finalResult, warning, retained, committed, movedResult } = saved
    ? await store.withClaim('apply:' + plan.id, commit) : await commit();
  const after = finalResult?.totals ?? null;
  const zone = safeZone(latest.settings.tz);
  const applied = await moveComments(moves, latest.changes, zone, accountId, deadline, receipts, ownersAgreed, baseline, finalResult);
  if (moves.length && after && warning !== timeLimit && Date.now() + 2000 < deadline) {
    await syncQuietly(undefined, { deadline, priorityIds: moves.map((m) => m.id) });
  }
  // Permission may have changed even after the last preflight. Do not
  // disclose the old key (including in Jira's error message) on a miss.
  const checked = retained ? saved.moves : plan.moves;
  const allowed = await jira.visibleIssues(checked.map((m) => m.id), { idsOnly: true, deadline: deadline + 1500 }).catch(() => ({}));
  const visibleKeys = new Set(checked.filter((m) => allowed[m.id]?.key === m.key).map((m) => m.key));
  for (const item of [...applied, ...failed]) {
    if (visibleKeys.has(item.key)) continue;
    item.key = 'A restricted work item';
    if (item.reason && !item.deferred) item.reason = 'Jira could not confirm access to this work item.';
    if (item.jiraError) item.jiraError = item.reason;
  }
  const planRetained = retained && visibleKeys.size === saved.moves.length;
  if (moves.length && committed.seenEpoch === current.seenEpoch) {
    // Board Apply, Rovo Apply and a requested Rovo window all converge
    // here. A monitoring failure must never turn a receipt into a retry.
    try {
      const at = Date.now();
      const afterMoves = observed(current, movedResult, at);
      const reading = finalResult === movedResult ? afterMoves : finalResult && observed(committed, finalResult, at);
      await news.recordObservation(committed, reading, at,
        { accountId, moves, before: observed(current, baseline, at), after: afterMoves });
    } catch { console.warn('Could not record the schedule after Apply.'); }
  }
  const missingLabel = applied.filter((a) => !a.labelled).map((a) => a.key);
  const notice = [warning, planRetained && 'No moves were applied. Review the selection and try this plan again.',
    missingLabel.length > 0 && `Jira did not confirm the last-path-moved label on ${missingLabel.join(', ')}. Check Labels in Jira.`,
    !after && 'Last Path could not verify the final schedule. Sync again before planning.'].filter(Boolean).join(' ');
  const before = baseline.totals;
  const outcome = after && [
    `${plural(before.collisions, 'outage')} → ${after.collisions}.`,
    (before.exposures || after.exposures) && `Combinations with no spare left: ${before.exposures} → ${after.exposures}.`,
  ].filter(Boolean).join(' ');
  return { applied, failed, zone, before, after, ...(planRetained ? { planRetained } : {}),
    ...(outcome ? { outcome } : {}),
    ...(notice ? { warning: notice } : {}),
    jiraUpdated: applied.filter((a) => a.jiraUpdated).length,
    jiraFailed: failed.filter((a) => a.jiraError).length };
}

// ---------------------------------------------------------------- setup (admin)
const memberLabel = (m) => {
  if (typeof m === 'string') return m.replace(/^(ci|grp):/, '');
  if (m && Array.isArray(m.all)) return m.all.map(memberLabel).join(' + ');
  if (m && Array.isArray(m.of)) return `(${m.k} of ${m.of.map(memberLabel).join(' | ')})`;
  return '?';
};
export const zoneEstablished = (s, windows = []) => s.tzSet ?? Boolean(s.seeded || s.mapSource || s.autoWindows ||
  (windows.length && !s.windowRules) || (s.tz && s.tz !== 'UTC'));

function setupView(topology, settings, windows, changes) {
  const changeCount = settings.resetting?.previousCount ?? changes.length;
  const tz = safeZone(settings.tz);
  const groups = (topology.groups || []).map((g) => ({ id: g.id, name: g.name, k: g.k, n: g.of.length, members: g.of.map(memberLabel), unconfirmed: !!(g.kAssumed || g.unconfirmed) }));
  const services = (topology.services || []).map((s) => ({ id: s.id, name: s.name, users: s.users || 0, costPerHour: s.costPerHour || 0,
    ...(s.offHoursCostPerHour != null ? { offHoursCostPerHour: s.offHoursCostPerHour } : {}) }));
  const allSpof = services.length ? engine.singlePointsOfFailure(topology).filter((s) => s.singlePoints.length) : [];
  const spof = [];
  let space = 1_000_000;
  for (const row of allSpof) {
    space -= bytes(row) + 1;
    if (space < 0) break;
    spof.push(row);
  }
  return {
    settings: {
      topologyVersion: settings.topologyVersion || 0,
      seeded: !!settings.seeded && !settings.removal && !settings.resetting, removal: removalStatus(settings.removal),
      resetting: !!settings.resetting, resetDrops: resetDrops(settings, changes),
      pendingDemo: settings.pendingDemo ? {
        projectKey: settings.pendingDemo.projectKey,
        ...(settings.pendingDemo.inFlight?.length ? {
          unconfirmed: settings.pendingDemo.inFlight.length, recovered: Object.keys(settings.pendingDemo.byRef || {}).length,
        } : {}),
      } : null,
      projectKey: settings.projectKey || null, bufferMin: settings.bufferMin ?? BUFFER_MIN, demoSource: !!settings.demoSource, tz, zone: tz, issueType: settings.issueType || null,
      tzSet: zoneEstablished(settings, windows),
      demoWarning: settings.demoWarning || null,
      workflowComments: settings.seeded ? settings.demoComments !== false : settings.workflowComments === true,
      ...planningSettings(settings),
      source: { mode: settings.source?.mode || 'manual', lastSync: null },
      defaultWindows: usingDefaults(settings),
      windowRules: (settings.windowRules || []).map(({ id, name, weekday, start, end, repeat }) =>
        ({ id, name, weekday, start, end, ...(repeat !== undefined ? { repeat } : {}) })),
      mapSource: settings.mapSource || (settings.seeded ? 'demo' : null),
      assets: settings.mapSource === 'assets' ? settings.assets : null,
    },
    topology, mapCsv: services.length ? extras.exportCsv(topology) : '',
    groups, services, spof, spofOmitted: allSpof.length - spof.length, ciCount: (topology.cis || []).length, changeCount,
    windows: (windows || []).map((w) => ({ id: w.id, name: w.name, type: w.type, when: range(w.start, w.end, tz) })),
  };
}
export { setupView };

export async function setup() {
  await requireAdmin();
  let state = await store.readState({ allowReset: true });
  if (!state.settings.resetting) state = await keepDemoFresh(state, { persist: true });
  return visibleSetup(state);
}

// Use the same visibility check for Setup and the response to Reset.
export async function visibleSetup(state) {
  const { topology, settings, windows, changes } = state;
  const view = setupView(topology, settings, windows, changes);
  view.settings.demoWaiting = !!state.demoWaiting;
  if (settings.seeded) {
    const team = await store.teamSetup();
    view.settings.canRestoreTeam = !!(team.settings && team.topology && team.windows && settings.teamIds);
  }
  if (settings.source.mode === 'jira') {
    const visible = await jira.visibleIssues(changes.map((c) => c.id), { idsOnly: true }).catch(() => ({}));
    view.changeCount = Object.keys(visible).length;
    view.settings.source.lastSync = await source.safeReport(settings.source.lastSync, effective(state).changes, true, visible);
  }
  return view;
}

// Explicit admin maintenance, separate from read resolvers (including
// Rovo, the sidebar, board and setup). Only an overdue native demo can write.
export async function demoMaintenance() {
  await requireAdmin();
  const state = await loadAll();
  if (!state.settings.demoSource && !state.settings.retryDemoSource) return;
  await keepDemoFresh(state, { persist: true, allowDemoWrite: true });
  return { ok: true };
}

export async function sourceOptions() {
  await requireAdmin();
  const options = await source.options();
  // A suggestion must never replace an existing rule or silently undo
  // a team's decision to disable it. Demo setup does not use suggestions.
  if (options.current.mode === 'manual' && !(await store.getSettings()).seeded) {
    try {
      const query = suggestedPins(await jira.workflowStatuses(options.projects));
      if (query) options.suggested.pinJql = query;
      else options.pinHint = 'No approved or scheduled statuses were found in your visible workflows. Enter a keep-in-place search if needed.';
    } catch {
      options.pinHint = 'Could not suggest a keep-in-place search from Jira. Check the workflow statuses and enter a search before connecting.';
    }
  }
  return options;
}
export async function sourcePreview(payload) { await requireAdmin(); return source.preview(payload); }
export async function sourceSave(payload = {}) { await requireAdmin(); return source.runSync(payload); }
export async function syncNow() { await requireAdmin(); return source.runSync(); }

export async function projects() {
  await requireAdmin();
  return jira.listProjects();
}

const planningSettings = (s) => ({ preferExact: s.preferExact !== false, projectAdminsOnly: s.projectAdminsOnly === true });

export async function savePlanning({ preferExact, projectAdminsOnly, previous } = {}) {
  await requireAdmin();
  if (typeof preferExact !== 'boolean' || typeof projectAdminsOnly !== 'boolean') {
    throw new Error('Choose both rules for safe times.');
  }
  // The settings apply to every change source, including the demo. The
  // local revision also retires plans reviewed under a different policy.
  return store.withClaim('demo-operation', () => store.withWriter(async () => {
    const settings = await store.getSettings();
    const current = planningSettings(settings);
    if (current.preferExact !== previous?.preferExact || current.projectAdminsOnly !== previous?.projectAdminsOnly) {
      throw new Error('Another administrator changed the rules for safe times. Reload Last Path setup.');
    }
    if (preferExact !== current.preferExact || projectAdminsOnly !== current.projectAdminsOnly) {
      await store.commitMap(undefined, { ...settings, preferExact, projectAdminsOnly });
    }
    return { preferExact, projectAdminsOnly };
  }));
}

const validBuffer = (n) => Number.isInteger(n) && n >= 0 && n <= 480;
const bufferError = 'Choose a whole number of minutes from 0 to 480.';
export async function setBuffer({ minutes, previous } = {}) {
  await requireAdmin();
  if (!validBuffer(minutes)) return { ok: false, error: bufferError };
  const changed = await store.withWriter(async () => {
    const settings = await store.getSettings();
    if (previous !== undefined && previous !== settings.bufferMin) throw new Error('Another admin changed the rollback time. Reload to see it.');
    if (settings.bufferMin === minutes) return false;
    await store.commitMap(undefined, { ...settings, bufferMin: minutes });
    return true;
  });
  if (changed) await syncQuietly();
  return { ok: true };
}

// A zone change reinterprets weekly wall-clock rules. Absolute issue and
// freeze instants (including both sides of a DST fold) stay untouched.
export async function setTimeZone({ tz, previous, previousSet } = {}) {
  await requireAdmin();
  if (typeof tz !== 'string' || !tz || tz.length > 100 || /^[+-]/.test(tz) || safeZone(tz) !== tz) {
    throw new Error('Choose a time zone from the list.');
  }
  const waiting = 'Wait until the demo load, reset or removal finishes, then change the time zone.';
  const pending = await store.getSettings();
  if (pending.pendingDemo || pending.removal || pending.resetting) throw new Error(waiting);
  // Take the same outer claim as native demo writes, before the global
  // writer. A Jira PUT can be in flight before the rollover marker exists.
  return store.withClaim('demo-operation', () => store.withWriter(async () => {
    const state = await loadAll();
    const { settings } = state;
    if (state.rolling || settings.pendingDemo || settings.removal || settings.resetting) {
      throw new Error(waiting);
    }
    if (settings.seeded) throw new Error('Remove the demo before changing the time zone.');
    if (previous !== safeZone(settings.tz) || (previousSet !== undefined && previousSet !== zoneEstablished(settings, state.windows))) throw new Error('Another admin changed the time zone. Reload to see it.');
    if (tz !== settings.tz || !settings.tzSet) {
      const next = projectWindows({ ...state, settings: { ...settings, tz, tzSet: true, windowsVersion: randomUUID() } });
      await store.commitMap(undefined, next.settings, next.windows);
    }
    return { ok: true, tz };
  }));
}

// Save a validated value under the existing writer. Its revision invalidates
// any price comparison still awaiting approval, just like a zone change.
function hoursView(settings) {
  const hours = settings.businessHours ?? engine.DEFAULT_BUSINESS_HOURS;
  const tz = safeZone(settings.tz);
  return { hours, tz, revision: digest([tz, hours, !!settings.seeded]) };
}
export async function businessHoursGet() {
  await requireAdmin();
  return hoursView(await store.getSettings());
}
export async function businessHoursSave({ hours, revision }) {
  await requireAdmin();
  if (!engine.validBusinessHours(hours)) throw new Error('Choose at least one day and two different times in HH:mm.');
  return store.withWriter(async () => {
    const state = await loadAll();
    const { settings } = state;
    if (state.rolling || settings.pendingDemo || settings.removal || settings.resetting) {
      throw new Error('Finish the demo update before changing business hours.');
    }
    if (revision !== hoursView(settings).revision) throw new Error('Business hours or the site time zone changed. Reload before saving.');
    settings.businessHours = { days: [...hours.days].sort(), from: hours.from, to: hours.to };
    const next = hoursView(settings);
    if (next.revision !== revision) await store.commitMap(undefined, settings);
    return next;
  });
}

const windowsRevision = (s) => digest([s.windowsVersion, s.tz, s.windowRules, s.freezes, !!s.seeded]);
export async function windowsGet() {
  await requireAdmin();
  const { windows, settings } = projectWindows(await loadAll());
  const upcoming = [...windows].sort((a, b) => a.start - b.start)
    .map(({ id, name, type, start, end }) => ({ id, name, type, start, end }));
  if (settings.seeded) {
    const freezes = upcoming.filter((w) => w.type === 'freeze').map(({ id, name, start, end }) => ({ id, name, start, end }));
    return { rules: [], freezes, upcoming, revision: windowsRevision(settings) };
  }
  return { rules: settings.windowRules || [], freezes: settings.freezes || [], upcoming, revision: windowsRevision(settings) };
}

// The setup screen types a freeze as a local date and time (YYYY-MM-DD + HH:MM) in the site time zone.
function freezeInstants(freezes, tz, saved = []) {
  if (!Array.isArray(freezes)) return freezes;
  return freezes.map((f, i) => {
    if (!f || (f.startDate === undefined && f.endDate === undefined)) return f;
    const old = saved.find((v) => v.id === f.id);
    const endpoint = (name) => {
      const date = f[name + 'Date'];
      const time = f[name + 'Time'];
      const offset = f[name + 'Offset'];
      const wall = `${date} ${time}`;
      if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(wall)) return NaN;
      const parsed = parseTime(wall, { tz });
      let instant = parsed.ms;
      if (parsed.offsets?.length > 1) {
        if (!parsed.offsets.includes(offset)) {
          if (!offset && old && parsed.offsets.some((o) => Math.floor(old[name] / MIN) === parseTime(wall + o).ms / MIN)) return old[name];
          throw new Error(`Freeze ${i + 1} ${name} occurs twice in ${tz}. Choose a UTC offset (${parsed.offsets.join(' or ')}).`);
        }
        instant = parseTime(wall + offset).ms;
      }
      if (!Number.isFinite(instant)) throw new Error(`Freeze ${i + 1} ${name} does not exist in ${tz}. Check the date and time.`);
      // Preserve seconds if an existing exact instant is redisplayed with minute precision.
      return old && Math.floor(old[name] / MIN) === instant / MIN ? old[name] : instant;
    };
    return { id: f.id, name: f.name, start: endpoint('start'), end: endpoint('end') };
  });
}

export async function windowsSave(payload = {}) {
  await requireAdmin();
  let updateVerdicts = false;
  const result = await store.withWriter(async () => {
    const { settings } = projectWindows({ settings: await store.getSettings(), windows: [] });
    if (settings.seeded) return { ok: false, errors: ['The demo has fixed windows. Remove it first.'], upcoming: [] };
    if (payload.tz !== undefined && payload.tz !== safeZone(settings.tz)) {
      return { ok: false, errors: [zoneChanged], upcoming: [] };
    }
    if (payload.revision !== windowsRevision(settings)) {
      return { ok: false, errors: ['Another admin changed the windows; reload to see them'], upcoming: [] };
    }
    const missing = (Array.isArray(payload.freezes) ? payload.freezes : []).map((f, i) => (f && (f.startDate !== undefined || f.endDate !== undefined)
      && (!f.startDate || !f.endDate) ? `Freeze ${i + 1} needs a start date and an end date.` : null)).filter(Boolean);
    if (missing.length) return { ok: false, errors: missing, upcoming: [] };
    let dates;
    try { dates = freezeInstants(payload.freezes, safeZone(settings.tz), settings.freezes); }
    catch (e) { return { ok: false, errors: [e.message], upcoming: [] }; }
    const { windowRules, freezes, errors } = validateWindows({ ...payload, freezes: dates });
    if (errors.length) return { ok: false, errors, upcoming: [] };
    const next = { ...settings, windowRules, freezes, windowsConfirmed: true, windowsVersion: randomUUID() };
    delete next.autoWindows;
    delete next.saturday;
    const upcoming = materialize(next);
    await store.commitMap(undefined, next, upcoming);
    updateVerdicts = JSON.stringify(settings.freezes || []) !== JSON.stringify(freezes);
    return { ok: true, errors: [], upcoming };
  });
  // Adding or removing a freeze changes existing bookings' Jira verdicts.
  // Publish outside the settings writer, with the usual bounded retries.
  if (updateVerdicts) await syncQuietly();
  return result;
}

export async function setGroupK(groupId, k, expectedVersion) {
  await requireAdmin();
  await store.withWriter(async () => {
    const { topology, settings } = await loadAll();
    if (settings.mapSource === 'assets') throw new Error('Edit it in Assets, then Read again.');
    if (expectedVersion !== undefined && expectedVersion !== (settings.topologyVersion || 0)) {
      throw new Error('The service map changed. Reload Last Path setup before changing redundancy.');
    }
    const g = topology.groups.find((x) => x.id === groupId);
    if (!g) throw new Error('Unknown redundancy group.');
    const kk = Number(k);
    if (!Number.isInteger(kk) || kk < 1 || kk > g.of.length) throw new Error(`Choose between 1 and ${g.of.length}.`);
    g.k = kk;
    delete g.unconfirmed;
    delete g.kAssumed;
    const next = { ...settings, topologyVersion: (settings.topologyVersion || 0) + 1 };
    await store.commitMap(topology, next);
  });
  await syncQuietly();
  return setup();
}

// ---------------------------------------------------------------- text for the Rovo agent and MCP tools
// Budget the JSON string, including escaped characters and line breaks.
// A partial line could turn a necessary pair into a single sufficient cause.
const TEXT_BYTES = 24_000;
const shortNotice = 'Response shortened. Review the full findings on the Last Path board before making a decision.';
export function boundedText(text) {
  if (bytes(text) <= TEXT_BYTES) return text;
  const lines = [shortNotice];
  let room = TEXT_BYTES - bytes(shortNotice);
  for (const line of text.split('\n')) {
    room -= bytes(line); // replace the two quotes with an escaped newline
    if (room < 0) break;
    lines.push(line);
  }
  return lines.join('\n');
}
// Long lists of Jira items can exceed the entire text budget hundreds of
// times over. Stop accumulating as soon as a full finding no longer fits.
function reportLines(first) {
  const lines = [];
  let remaining = TEXT_BYTES - bytes(shortNotice);
  const push = (line) => {
    if (remaining < 0) return;
    remaining -= bytes(line);
    if (remaining >= 0) lines.push(line);
  };
  push(first);
  return { push, full: () => remaining < 0,
    text: () => (remaining < 0 ? [shortNotice, ...lines] : lines).join('\n') };
}
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
const quote = (s) => `"${String(s || '').replace(/["\n\r]/g, ' ').slice(0, 80)}"`;
const name = (x) => (x.key ? `${x.key} ${quote(x.summary)}` : x.summary.toLowerCase());
const exactKeys = (changes) => groupHiddenChanges(changes.map((c) => c.key || name(c))).join(' + ');
const cutText = (items) => `Too little is left running (${items.join(' and ')} down)`;
const altText = (ev) => {
  if (ev.alternativesComplete && ev.alternatives.length <= 1) return '';
  return ev.services.filter((s) => s.alternatives.length)
    .map((s) => ` For ${s.name}, ${s.alternatives.map((a) => a.join(' + ')).join(' or ')} suffices.`).join('');
};

export function outageCount(t) {
  return t.coveredCollisions ? `${plural(t.collisions, 'joint outage')} outside planned downtime` : plural(t.collisions, 'predicted outage');
}

export async function collisionsText(scope, report, { includeNotes = !report } = {}) {
  const b = await board({ persist: false, details: false, textOnly: true });
  const warning = b.warning ? b.warning + ' ' : '';
  if (b.empty) {
    const fromJira = b.source.mode === 'jira';
    const admin = fromJira && await jira.isJiraAdmin().catch(() => false);
    const detail = warning + (fromJira ? 'No changes are tracked from Jira. ' + (admin ? 'Check the search and planned dates in Last Path setup.'
      : 'Ask a Jira administrator to check the change search.')
      : 'No changes are tracked yet. A Jira administrator can load the demo from Jira settings > Marketplace apps > Last Path setup (left menu).');
    report?.({ ok: false, warnings: [detail], error: { code: 'no-changes', field: null, retryable: false } });
    return detail;
  }
  const match = resolveScope(b.windows, scope);
  const windows = match ? [match] : b.windows;
  const t = match ? match.totals : b.totals;
  const result = listReport(b, windows, match, t, includeNotes);
  const compact = !includeNotes && result.lastPathTotal > 3 && t.changes > 10;
  const when = (finding) => {
    if (!compact || finding.intervals.length > 1 || zoneLabel(b.tz, finding.start) !== zoneLabel(b.tz, finding.end)) return finding.when;
    return range(finding.start, finding.end, b.tz, { exact: true }).replace(/ UTC[+-]\d\d:\d\d$/, '');
  };
  const where = match ? `In ${match.name}` : 'Across all windows';
  const summary = `${where}: ${plural(t.changes, 'change')}, ${plural(t.naive, 'overlap warning')}, ${outageCount(t)}, ${plural(t.exposures, 'case')} with no spare, ${plural(t.alone, 'planned outage')}.`;
  const lines = reportLines(compact ? `${summary} Times in ${b.tz} include rollback. ${overlapHelp}` :
    `Times are ${b.zone}. Verdicts use each change's rollback time (site default ${b.bufferMin} minutes). ${match ? 'In ' + match.name : 'Across all windows'}, ${plural(t.changes, 'change')} ${t.changes === 1 ? 'is' : 'are'} tracked. The schedule shows ${plural(t.naive, 'overlap warning')}. ${overlapHelp} Last Path finds ${outageCount(t)} (${riskAmount(t, money, 'about ')} at risk${t.costBasis ? ', ' + t.costBasis : ''}, from illustrative service rates), ${plural(t.exposures, 'case')} with no spare left and ${plural(t.alone, 'planned outage')}.`,
  );
  if (b.warning) lines.push(b.warning);
  if (t.unfixed && !compact) lines.push(bookingNote(t));
  if (b.mapWarning) lines.push('Assets refresh failed. The previous map is in use.');
  if (t.coveredCollisions) lines.push(`Planned downtime also covers ${plural(t.coveredCollisions, 'joint finding')}.`);
  if (b.visibilityFailed) lines.push('Jira could not confirm visibility. Work items could not be named.');
  for (const w of windows) {
    if (compact && !w.collisions.length && !w.coveredCollisions.length && !w.exposures.length && !w.alone.length) continue;
    if (!compact) lines.push(`\n${w.label}`);
    for (const c of [...w.collisions, ...w.coveredCollisions]) {
      const participants = c.alternativesComplete && c.alternatives.length === 1
        ? `${exactKeys(c.changes)} ${c.rollingAlternatives ? 'can affect different services in different rolling phases ·' : c.unfixed ? 'could take down' : 'together take down'}`
        : `${c.alternativesComplete ? 'Participants' : 'Possible participants (limited search)'} · ${c.changes.map((x) => x.key || name(x)).join(', ')}. ${c.rollingAlternatives ? 'Services at risk in different rolling phases' : 'Services down'} ·`;
      const cost = c.coveredByPlanned ? 'Already counted as planned downtime.'
        : c.unfixed ? `${riskEstimate(c, money)}.` : `${riskAmount(c, money, 'About ')} at risk${basis(c)}.`;
      const loss = !compact || c.coveredByPlanned || c.rollingAlternatives ? ' ' + cost : '';
      const cut = c.rollingCuts || (c.lastPath.length
        ? compact ? `${c.lastPath.join(' and ')} down.` : cutText(c.lastPath) + '.' : 'Cause not established.');
      lines.push(`- Outage · ${participants} ${serviceImpacts(c.services)}${c.unfixed ? '.' : ''} ${when(c)}.${loss} ${cut}${c.rollingFallback ? ' ' + rollingMessage(c) : ''}${altText(c)}${c.allMembersChecked ? '' : ' Some configuration items were not checked.'}`);
      if (c.downtimeText) lines.push(c.downtimeText);
      for (const r of c.runUps) lines.push(`  No spare left around this outage · ${r.text}.`);
    }
    for (const e of w.exposures) lines.push(`- No spare left · ${e.alternativesComplete && e.alternatives.length === 1 ? exactKeys(e.changes) : 'Multiple possible causes'} leave ${e.services.map((s) => s.name).join(', ')} with no spare. ${e.phaseText || (e.singlePoints.length ? 'Everything depends on ' + e.singlePoints.join(', ') : 'Item details restricted.')} ${when(e)}.${e.rollingFallback ? ' ' + rollingMessage(e) : ''}${altText(e)}${e.downtimeText ? ' ' + e.downtimeText : ''}`);
    for (const a of w.alone) lines.push(`- Planned outage · ${name(a.changes[0])} ${a.rollingAlternatives ? 'can take' : 'takes'} ${a.services.map((s) => s.name).join(a.rollingAlternatives ? ' or ' : ', ')} down by itself ${when(a)}.${a.rollingFallback ? ' ' + rollingMessage(a) : ''}`);
  }
  if (b.factsFailed) lines.push('The facts scan failed. Retry it on the board before approval.');
  if (b.facts.length || b.factsTruncated) {
    if (compact) lines.push(`${plural(b.facts.length, 'fact')} to verify before the CAB.`);
    else {
      lines.push('\nFacts to verify before the CAB (whole schedule)');
      for (const sentence of result.facts) lines.push(`- ${sentence}`);
    }
    if (b.facts.length > result.facts.length) lines.push('See the board for the rest of the facts to confirm.');
    if (b.factsTruncated) lines.push('Facts scan partial: more groups may matter.');
  }
  const safeKeys = result.changes.filter((c) => c.verdict === 'safe' && !c.freeze).map((c) => c.key);
  lines.push(`${b.searchWarning ? 'Safe in the available schedule' : 'Safe'} · ${plural(t.safe, 'change')}.${safeKeys.length && !compact ? ' ' + safeKeys.join(', ') : ''}`);
  if (t.freeze) lines.push(`In a freeze. ${plural(t.freeze, 'change')}.`);
  const unmapped = t.unchecked - (t.rollingUnchecked || 0) - (t.scheduleUnchecked || 0);
  if (t.rollingUnchecked) lines.push(`Not checked · ${plural(t.rollingUnchecked, 'change')} affected by the rolling limit.`);
  if (unmapped) lines.push(`Not checked. ${plural(unmapped, 'change')} with missing items or dependencies.`);
  if (t.notFullyChecked > unmapped) lines.push(`${plural(t.notFullyChecked - unmapped, 'change')} with proven risk also had missing items or dependencies.`);
  for (const c of b.changes) {
    if (lines.full()) break;
    if (match && match.id !== 'other' && (c.start >= match.end || engine.changeEnd(c) <= match.start)) continue;
    if (match?.id === 'other' && !intersects(outside(b.windows.filter((w) => w.id !== 'other')), c.start, engine.changeEnd(c))) continue;
    if (c.freeze) lines.push(`${c.key} is in a freeze (${c.freeze}).`);
    if (c.unlinkedCis?.length) lines.push(`${c.key} was not fully checked. ${unlinkedNote(c.unlinkedCis)}`);
    for (const detail of c.checkWarnings || []) lines.push(`${c.key}. ${detail}`);
    if (c.overdueWarning) lines.push(`${c.key}. ${c.overdueWarning}`);
    if (c.dateWarning) lines.push(`${c.key}. ${c.dateWarning}`);
    if (batchName(c)) lines.push(`${c.key} · ${batchName(c)} · ${c.cis.join(', ')}.`);
    if (c.labelWarning) lines.push(`${c.key} · ${c.labelWarning}`);
    if (c.pinned) lines.push(`${c.key} · ${c.searchPinned ? searchPinnedMessage : pinnedMessage}.`);
    if (c.servicesOnly) {
      lines.push(`${c.key} · ${c.servicesOnlyWarning}. ${c.servicesOnlyFix}`);
      continue;
    }
    if (!c.unknownCis.length) continue;
    lines.push(`${c.key} · Not checked for ${c.unknownCis.join(', ')}. Any finding covers only mapped items.`);
  }
  if (b.hiddenCount) lines.push(`${plural(b.hiddenCount, 'tracked change')} across the schedule ${b.hiddenCount === 1 ? 'is' : 'are'} hidden by Jira permissions.`);
  const notes = [...new Set(windows.flatMap((w) => w.lastPaths))];
  const listNotes = [];
  if (notes.length) {
    const count = notes.length > 3 ? ` ${plural(notes.length, 'note')} in all.` : '';
    listNotes.push(`${lastPathHeading}.${!compact ? ' Times include rollback. If any item listed below fails, the services that need it go down.' : ''}${count}`);
    for (const p of includeNotes ? notes : notes.slice(0, 3)) {
      const { need } = lastPathParts(p, b.tz);
      const phase = p.whileDown ? ` With ${phaseItems(p.whileDown)} down.` : '';
      const noteTime = compact ? '' : ` · ${range(p.from, p.to, b.tz)}`;
      listNotes.push(`- ${p.key || anonymous({ failed: b.visibilityFailed })}${noteTime}.${phase} ${need}.`);
    }
  }
  if (report) report({ ...result, listNotes, includeNotes });
  else for (const note of listNotes) lines.push(note);
  return lines.text();
}

// Each service can have a different sufficient set. A redacted alternative keeps an anonymous
// participant in place. It must not turn into a shorter, apparently sufficient, visible subset.
function explainRisk(event, key, tz) {
  const outage = event.type === 'collision';
  const labels = new Map(event.changes.filter((c) => c.key).map((c) => [c.key, name(c)]));
  const shared = sharedBookingDuration(event.services);
  const lines = event.services.map((s) => {
    const span = s.intervals.length === event.intervals.length && JSON.stringify(s.intervals) === JSON.stringify(event.intervals)
      ? event.when : rangesText(s.intervals, tz);
    const when = s.unfixed && !shared ? `${span} · ${impactMinutes(s)}` : span;
    const sets = s.alternatives.map((a) => a.filter((k) => k !== key)).filter((set) => set.length);
    if (!sets.length) {
      return `${outage ? 'Outage' : 'No spare left'} on ${s.name} ${when}. This change may contribute. The limited search did not establish its partners.`;
    }
    const withPartners = sets.map((set) => `with ${set.map((k) => labels.get(k) || k).join(' + ')}`).join(', or ');
    const effect = outage ? `takes down ${s.name}` : `leaves ${s.name} with no spare`;
    const detail = !outage && !s.phaseText && s.singlePoints.length ? ` (everything depends on ${s.singlePoints.join(', ')})` : '';
    const covered = event.coveredByPlanned ? ' This period is already counted as planned downtime.' : '';
    const limited = s.alternativesComplete ? '' : ' The list of sufficient combinations may be partial.';
    const exact = s.alternatives.map((set) => `Exact changes for ${s.name} · ${set.join(' + ')}.`).join('\nOr · ');
    return `Together ${withPartners} it ${effect} ${when}${detail}.${s.phaseText ? ' ' + s.phaseText : ''}${covered}${limited}${event.rollingFallback ? ' ' + rollingMessage(event) : ''}\n${exact}`;
  });
  if (shared) lines.push(`Possible downtime · ${shared} because ${bookingCaveat.toLowerCase()}.`);
  else if (event.services.some((s) => s.unfixed)) lines.push(bookingCaveat + '.');
  return lines;
}

export async function changeText(issueKey, report) {
  await source.refreshIfDue();
  const notFound = 'I could not find that change among the work items you can see.';
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); }
  catch (e) {
    return [403, 404].includes(e.status) ? notFound
      : 'Jira could not confirm what you can see. Open Last Path once in Jira with this account, allow access if asked, then try again.';
  }
  const v = await issueView({ issueId: basics.id, issueKey: basics.key }, { textOnly: true });
  if (!v.tracked) return `${v.warning ? v.warning + ' ' : ''}${basics.key} is not in the Last Path change schedule. Open it and use the Outage check section (Last Path) in its sidebar to add its window and configuration items.`;
  const lines = v.warning ? [v.warning] : [];
  report?.(changeReport(v));
  const when = range(v.change.start, v.change.end, v.tz, { showUtc: true });
  if (v.servicesOnly) return [...lines, `${basics.key} · ${v.servicesOnlyWarning}. ${v.servicesOnlyFix}`,
    `${when}, plus ${v.bufferMin} minutes for rollback.`, v.labelWarning,
    v.pinned && (v.searchPinned ? searchPinnedMessage : pinnedMessage)].filter(Boolean).join('\n');
  lines.push(`${basics.key} ${quote(basics.summary)}${batchName(v) ? ' · ' + batchName(v) + ' ·' : ''} takes down ${v.change.cis.join(', ')} ${when}, plus ${v.bufferMin} minutes for rollback. Services that depend on it: ${v.servicesTouched.join(', ') || 'none'}.`);
  if (v.labelWarning) lines.push(v.labelWarning);
  if (v.downtimeMin) lines.push(`Declared downtime · ${v.downtimeMin} min. The verdict checks for overlaps anywhere in the booking.`);
  if (v.pinned) lines.push((v.searchPinned ? searchPinnedMessage : pinnedMessage) + '.');
  if (v.visibilityFailed) lines.push('Jira could not confirm which other work items this person can see, so they are not named.');
  if (v.change.unknownCis.length) lines.push(`Not checked because these items are absent from the map · ${v.change.unknownCis.join(', ')}. Call find-items to look them up.`);
  if (v.aloneVerdict.completed) {
    lines.push('This work and its rollback time have already ended.');
    return boundedText(lines.join('\n'));
  }
  if (v.aloneVerdict.safe || v.aloneVerdict.services.length) lines.push(v.aloneVerdict.safe ? 'On its own it is safe: every affected service keeps a working path.' : `On its own it ${v.rolling ? 'can take' : 'takes'} down ${v.aloneVerdict.services.join(v.rolling ? ' or ' : ', ')} (a planned outage).`);
  lines.push(...v.sameItem, ...v.toConfirm);
  for (const p of v.lastPaths) lines.push(p.text);
  if (v.lastPathsOmitted) lines.push(`${v.lastPathsOmitted} more no-spare notes omitted due to length.`);
  for (const event of [...v.collisions, ...v.exposures]) {
    lines.push(...explainRisk(event, basics.key, v.tz));
    if (event.rollingCuts) lines.push(event.rollingCuts);
    if (event.type === 'collision' && !event.coveredByPlanned) {
      lines.push(event.unfixed ? `${riskEstimate(event, money)}.`
        : `${riskAmount(event, money, 'About ')} at risk${basis(event)}, from illustrative service rates.`);
    }
    if (event.downtimeText) lines.push(event.downtimeText);
    for (const c of event.changes) {
      if (c.key && c.key !== basics.key && (batchName(c) || c.labelWarning)) lines.push([c.key, batchName(c), c.labelWarning].filter(Boolean).join(' · '));
    }
  }
  if (v.rollingUnchecked) lines.push('The rolling check could not rule out additional combinations involving this change.');
  else if (!v.aloneVerdict.unchecked && !v.collisions.length && !v.exposures.length && !v.omitted.collisions && !v.omitted.exposures) {
    lines.push(v.warning ? 'No joint risk found in the available schedule.' : 'It does not combine with any other scheduled change into an outage or a lost spare.');
  }
  if (Object.values(v.omitted).some(Boolean)) lines.push('More findings were omitted due to length. Review the board.');
  return boundedText([...new Set(lines)].join('\n'));
}

const hasPlanCoverageWarning = (warning) => !!warning && warning !== 'No changes are tracked yet.' &&
  warning !== 'No changes are tracked in this window.';

export async function proposeText(ctx, report, scope) {
  if (scope !== undefined && typeof scope !== 'string') return 'Use text for scope, or omit it for the whole schedule.';
  const p = await propose(ctx, { textOnly: true, scope });
  if (!p) return 'Last Path has no service map yet. Ask a Jira administrator to import one.';
  const prefix = p.scope ? `Moves from ${p.scope}. Risk totals cover the whole schedule.\n` : '';
  const limits = [];
  if (p.warning) limits.push(p.warning);
  if (p.incomplete) limits.push('Some upcoming changes were not checked. Review them on the Last Path board.');
  if (p.pinnedCount) limits.push(p.pinnedCount === 1 ? '1 pinned change stays where it is' : `${p.pinnedCount} pinned changes stay where they are`);
  if (p.lockedCount) limits.push(`${plural(p.lockedCount, 'change')} excluded from moves due to permissions`);
  if (p.truncated && !p.rollingFallback) limits.push(p.moves && p.moves.length
    ? 'the search reached its time limit. Apply these moves and plan again to continue'
    : 'the search reached its time limit. Try again later or move some changes by hand first');
  if (p.searchLimited) limits.push(`${plural(p.untried, 'case')} ${p.untried === 1 ? 'was' : 'were'} not fully searched (too many candidate slots)`);
  if (p.unsolved) limits.push(`${plural(p.unsolved, 'outage')} still pending a decision at the CAB`);
  report?.(planReport(p, limits));
  if (!p.moves.length) {
    const partial = p.incomplete || hasPlanCoverageWarning(p.warning);
    const line = p.clean ? partial
      ? 'Nothing to fix among the changes Last Path could check: no combination takes a service down and none uses up a spare.'
      : 'Nothing to fix: no combination takes a service down and none uses up a spare.'
      : `No safe plan was found (${plural(p.before.collisions, 'outage')}, ${plural(p.before.exposures, 'case')} with no spare left).`;
    return prefix + [line, ...limits.map((detail) => detail.replace(/\.?$/, '.'))].join(' ');
  }
  const unfixed = p.before.unfixed || p.after.unfixed;
  const cost = unfixed ? '' : ` (${riskAmount(p.before, money)} at risk before${basis(p.before)}, ${riskAmount(p.after, money)} after${basis(p.after)}, from illustrative service rates)`;
  const lines = [`Proposed plan: ${plural(p.moves.length, 'move')} ${p.moves.length === 1 ? 'takes' : 'take'} outages from ${p.before.collisions} to ${p.after.collisions}${cost} and cases with no spare left from ${p.before.exposures} to ${p.after.exposures} (a period with no spare that leads straight into an outage counts as part of that outage, so this can differ from the board). Times ${p.zone}.`];
  if (unfixed) lines.push(planRisk('Before', p.before, money), planRisk('After', p.after, money));
  if (Number.isInteger(p.after.noSpareServices)) lines.push(noSpareNote(p.after.noSpareServices));
  for (const m of p.moves) {
    const purpose = m.effect || m.kind;
    const effect = purpose === 'free' ? 'Makes room for another move' : m.clearsInPlan ? 'Part of the fix' : m.partial ? 'Partial improvement' : purpose === 'redundancy' ? 'Gives back a spare' : 'Removes an outage';
    lines.push(`- ${effect}. ${m.kind === 'exact' ? 'Set an exact time for' : 'Move'} ${m.key ? `${m.key} ${quote(m.summary)}` : 'a work item you cannot see'} from ${m.fromLabel} to ${m.toLabel} (${m.window}). ${m.reason}${batchName(m) ? ' ' + batchName(m) + '.' : ''}${m.labelWarning ? ' ' + m.labelWarning : ''}${m.coverage ? ' ' + m.coverage : ''}${m.sameItem ? ' ' + m.sameItem.join(' ') : ''}`);
  }
  if (p.newExposures.length) lines.push(`After these moves, ${p.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no spare left`).join('; ')}.`);
  if (p.newExposuresOmitted) lines.push(`${plural(p.newExposuresOmitted, 'additional case')} omitted due to length.`);
  if (limits.length) lines.push(`Note: ${limits.join('; ')}.`);
  lines.push('Nothing has changed yet. The plan is kept for one hour and only the person who asked for it can apply it. Confirm all moves or name just the work item keys to move. Apply when their owners agree. Moving an approved change in Jira does not re-run its approval.');
  lines.push('Moves to confirm', ...p.moves.map(confirmationLine));
  lines.push('Each move adds the last-path-moved label. The comment asks the assignee and reporter to re-approve if needed, only for human Atlassian accounts other than yours.');
  // Do not expose an actionable plan id with only a subset of the moves.
  const text = prefix + lines.join('\n');
  return bytes(text) <= TEXT_BYTES ? text : prefix + [p.warning, 'The plan is too long to show here. Review and apply it on the Last Path board. Nothing has changed.'].filter(Boolean).join(' ');
}

export async function applyText(ctx, planId, moveIds, confirmedMoves) {
  // Only Rovo uses the word "all". Missing input here must never become
  // the implicit full selection understood by the original board API.
  if (typeof moveIds !== 'string' || !moveIds.trim()) return 'Say which moves to apply, or all.';
  const selection = moveIds.trim().toLowerCase() === 'all' ? undefined : moveIds.split(',').map((id) => id.trim());
  const r = await apply(ctx, planId, selection, { allowKeys: true, confirmedMoves });
  if (r.mismatch) return r.mismatch;
  const ok = r.applied.filter((a) => a.commented).length;
  const note = (a) => (a.jiraUpdated ? ' (Jira updated)' : '') +
    (a.commented ? '' : a.commentUnconfirmed ? ' (comment unconfirmed)' : ' (no comment added)');
  return [`Applied ${plural(r.applied.length, 'move')}${r.zone ? ' (' + r.zone + ')' : ''}.`,
    ...(r.outcome ? [r.outcome] : []),
    ...r.applied.map((a) => `${a.kind === 'exact' ? 'Set an exact time for ' : ''}${a.key || 'a restricted item'} now ${a.toLabel}${note(a)}.`),
    ...r.failed.map((a) => `${a.key} ${a.unconfirmed ? 'unconfirmed' : 'not applied'}. ${a.reason}`),
    ...(r.needsProposal ? ['The other moves need a new proposal, because the schedule changed.'] : []),
    ...(r.warning ? [r.warning] : []), `Jira confirmed ${plural(ok, 'comment')}.`].join(' ');
}

// ---------------------------------------------------------------- verdicts on the work items
const VERDICT = { red: 'outage', amber: 'no-redundancy', planned: 'planned-outage', green: 'safe', unchecked: 'unchecked', freeze: 'freeze' };
export async function currentVerdict(issueId) {
  const state = effective(await keepDemoFresh(await loadAll(), { persist: false }));
  const now = Date.now();
  const change = state.changes.find((c) => c.id === String(issueId));
  if (!change) return undefined;
  if (completedAt(change, now)) return 'done';
  const res = boardAnalysis(state, now, { includeSlices: false });
  return VERDICT[res.perChange[String(issueId)]?.status];
}

function propertyFor(c, res, now) {
  const pc = res.perChange[c.id];
  const services = new Set();
  let fallback = pc.rollingFallback || pc.rollingHistoryFallback;
  let rollingTimedOut = pc.rollingTimedOut || pc.rollingHistoryTimedOut;
  // If the first publication is after completion, reconstruct the historical
  // verdict from this job's own slices. A later hand-off is not its outage.
  const completed = completedAt(c, now);
  let status = pc.status;
  // JQL history: a finding this occurrence took part in keeps its verdict after the finding ends, so the property
  // does not depend on when the board happens to be opened. A reschedule is a new occurrence (new row signature).
  const SEVERITY = { amber: 1, planned: 2, red: 3 };
  for (const [kind, risk] of [['exposures', 'amber'], ['alone', 'planned'], ['collisions', 'red']]) {
    const source = kind === 'collisions' ? [...res.collisions, ...res.coveredCollisions] : res[kind];
    for (const e of source) {
      const live = !completed && pc[kind].includes(e.id);
      if (!live && !e.changes.includes(c.id)) continue;
      for (const s of e.services) {
        const mine = s.slices.filter((part) => part.members.includes(c.id));
        if (!mine.length) continue;
        services.add(s.name);
        fallback ||= mine.some((part) => part.rollingFallback);
        rollingTimedOut ||= mine.some((part) => part.rollingTimedOut);
        if ((SEVERITY[risk] || 0) > (SEVERITY[status] || 0)) status = risk;
      }
    }
  }
  const value = {
    ...(fallback ? { warning: rollingMessage({ rollingTimedOut }) } : {}),
    start: c.start, end: c.end, cis: c.cis, ...(c.rolling ? { rolling: true } : {}),
    ...(c.batchSize ? { batchSize: c.batchSize } : {}), ...(c.downtimeMin ? { downtimeMin: c.downtimeMin } : {}),
    verdict: fallback && (status === 'green' || status === 'freeze') ? 'unchecked' : VERDICT[status],
    startIso: new Date(c.start).toISOString().replace(/\.\d{3}Z$/, 'Z'), services: [...services].join(', '),
  };
  // Jira limits an issue property to 32768 bytes. The schedule in KVS remains authoritative.
  if (bytes(value) > 32_768) {
    value.cis = [];
    value.cisOmitted = c.cis.length;
    if (bytes(value) > 32_768) {
      value.servicesTruncated = true;
      const names = [...services];
      while (bytes(value) > 32_768) { names.pop(); value.services = names.join(', '); }
    }
  }
  return value;
}

// An issue event checks the complete schedule once. Reuse the exact JQL
// history and receipt rules below but skip the site-wide cleanup scan and
// rotating cursor. Give the edited issue the first write and use spare
// slots in that same batch for changes affected in its old or new window.
export async function mirrorEvent(state, id, before, deadline, { previous, draftItems } = {}) {
  const base = effective(state);
  const now = Date.now();
  const checkBudget = () => {
    if (Date.now() + 1200 >= deadline) throw new Error('Workflow check deferred.');
  };
  checkBudget();
  const services = engine.compileServices(base.topology, checkBudget);
  const res = boardAnalysis(base, now, { services, rollingBudgetMs: rollingTime(deadline), checkBudget });
  checkBudget();
  const byId = new Map(base.changes.map((c) => [c.id, c]));
  const overlap = (a, b) => a && b.start < engine.changeEnd(a, base.settings.bufferMin) && a.start < engine.changeEnd(b);
  const after = byId.get(id);
  const peers = base.changes.filter((c) => overlap(before, c) || overlap(after, c)).map((c) => c.id);
  // A draft has no window. Compare the old and current service warnings,
  // including when this edit only changed which items a draft names.
  const oldGaps = previous && previous.revision !== state.revision && coverageWarnings(previous, now, services);
  const changed = [];
  // A prior read can persist the draft or Jira status before its event.
  // Select possible neighbours even on a close. Only the actual schedule
  // in res above ever supplies their verdict or comments.
  const draft = itemsOnSameServices(new Set(draftItems), services);
  const recheck = [];
  const occurrences = [before, after].filter((c) => c && c.jiraOpen !== undefined && completedAt(c, now, base.settings.bufferMin));
  const due = occurrences.length && coverageWarnings({ settings: { bufferMin: base.settings.bufferMin },
    changes: occurrences.map((c) => ({ ...c, jiraOpen: true })) }, now, services);
  if (oldGaps || due || draft.size) for (const c of base.changes) {
    if (c.id === id || completedAt(c, now)) continue;
    if (oldGaps && oldGaps(c.cis, c.start).join() !== (res.perChange[c.id].gaps || []).join()) changed.push(c.id);
    else if ((due && due(c.cis, c.start).length) || c.cis.some((ci) => draft.has(ci))) recheck.push(c.id);
  }
  checkBudget();
  // Never remove a property from a draft which was never tracked. Reserve
  // a slot for a real removal and keep the same one-batch event budget.
  const cleanup = !after && (before || await store.getVerdict(id)) ? [id] : [];
  const edited = after ? [id] : cleanup;
  const coveragePeers = new Set([...changed, ...recheck]);
  const ids = [...new Set([...edited, ...(res.perChange[id]?.partners || []), ...coveragePeers, ...peers])].slice(0, 5);
  const changes = ids.map((key) => byId.get(key)).filter(Boolean);
  const event = { base: { ...base, changes }, allChanges: base.changes, res, now, cleanup };
  const sync = await publishVerdicts({ event, priorityIds: [id], deadline, expectedRevision: state.revision, repair: false });
  // A rejected property on one neighbour does not invalidate the result
  // for the edited issue. Keep the mirror retry separate from its note.
  const current = Date.now();
  if (state.revision !== await store.getRevision() ||
      base.changes.some((c) => [c.start, engine.changeEnd(c)].some((at) => now < at && at <= current))) {
    throw new Error('Workflow publication deferred.');
  }
  const deferred = changed.some((key) => !ids.includes(key));
  return { state: base, res, now, coveragePeers, pending: sync.syncPending || deferred };
}

// Serialize property publication with cleanup only. A schedule edit can
// proceed while Jira answers, so invalidate receipts on a revision change.
async function publishVerdicts({ deadline = Date.now() + 12_000, priorityIds = [], resume = false, sync = {}, expectedRevision, repair = true, event, observe } = {}) {
  const base = event?.base || effective(await loadAll());
  const { changes, revision } = base;
  Object.assign(sync, { written: 0, syncRemaining: changes.length, syncFailed: false });
  const progress = (syncRemaining, paused = false) => Object.assign(sync, {
    syncRemaining, syncPending: paused || sync.syncFailed || syncRemaining > 0,
  });
  // A pass cannot certify the mirror for a different board revision. Also
  // reserve the same 250 ms as listPrefix: an unread page is not an empty queue.
  if ((expectedRevision != null && revision !== expectedRevision) || Date.now() + 250 >= deadline) {
    return progress(changes.length, true);
  }
  if (base.settings.pendingDemo || base.settings.removal || base.rolling) {
    return progress(changes.length + (await store.pendingCleanup(deadline)).length, true);
  }
  const now = event?.now ?? Date.now();
  const res = event?.res || boardAnalysis(base, now, { rollingBudgetMs: rollingTime(deadline) });
  if (observe) await observe(res, now);
  const tracked = new Set(changes.map((c) => c.id));
  const queue = event?.cleanup || await store.pendingCleanup(deadline);
  sync.syncRemaining += queue.length;
  const cached = event ? {} : await store.listVerdicts(deadline);
  // Include legacy receipts that have no queued cleanup yet, exactly once even when they
  // exceed this invocation's limit. Reuse this queue so a late deadline cannot hide work.
  const pending = new Set(queue);
  const stale = Object.keys(cached).filter((id) => !tracked.has(id) && !pending.has(id));
  sync.syncRemaining += stale.length;
  const cursor = event ? null : await store.getMirrorCursor();
  const enqueue = Date.now() + 500 < deadline ? stale.slice(0, SYNC_MAX_WRITES) : [];
  if (enqueue.length) await markCleanup(enqueue);
  queue.push(...enqueue);
  const backlog = stale.length - enqueue.length;
  const priority = new Set(priorityIds);
  // The review period for still-open work changes even without a Jira edit.
  const boundaries = (event?.allChanges || changes).flatMap((c) => [
    c.start - OVERDUE_AHEAD_MS, c.start, c.start + 1, engine.changeEnd(c), engine.changeEnd(c) + OVERDUE_LOOKBACK_MS + 1,
  ]).concat(overdueEntries(base.settings).map(([, until]) => until + 1)).filter((end) => end > now);
  const validUntil = boundaries.length ? Math.min(...boundaries) : Number.MAX_SAFE_INTEGER;
  const sorted = [...changes].sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)));
  // An explicit edit gets first priority once. Board passes rotate across the entire schedule,
  // including the demo-priority rows, even when every previous write was refused.
  if (resume || !priority.size) {
    const offset = sorted.findIndex((c) => c.id === cursor) + 1;
    sorted.push(...sorted.splice(0, offset));
  }
  // Start the first writes as soon as a page of receipts has been checked. A slow last
  // page must not consume the whole budget on every pass. Keep time for pending cleanup.
  const writeBy = deadline - (queue.length ? 2500 : 0);
  let unchecked = sorted.length;
  let due = 0;
  let attempted = 0;
  const outstanding = () => unchecked + due - sync.written + backlog;
  async function publishGroup(group) {
    if (attempted) await new Promise((resolve) => { setTimeout(resolve, 450); });
    return store.withClaim('property-mirror', async () => {
      if (await store.getRevision() !== revision || Date.now() >= validUntil) return false;
      if (!event) await store.setMirrorCursor(group.at(-1).id);
      attempted += group.length;
      await Promise.all(group.map(async ({ id, value, sig, rowSig, replace, legacy }) => {
        try {
          if (legacy) {
            // Upgrade a confirmed receipt under the same writer. No Jira PUT
            // is due and a later edit to another row must not erase history.
            await store.putVerdict(id, { ...legacy, rowSig });
            due -= 1;
            sync.syncRemaining -= 1;
            return;
          }
          // Invalidate the old receipt first. A successful PUT followed by a failed receipt must be retried,
          // even if the next edit puts the schedule back to exactly the old values.
          if (replace) await store.deleteVerdict(id);
          await jira.setPlannedProperty(id, value, writeBy);
          if (await store.getRevision() !== revision) {
            await store.deleteVerdict(id);
            sync.syncPending = true;
            return;
          }
          // JQL remembers earlier risk on this occurrence. The sidebar
          // needs the verdict that is still live at publication time.
          const currentVerdict = VERDICT[res.perChange[id].status];
          await store.putVerdict(id, { sig, rowSig, verdict: value.verdict, currentVerdict, revision, validUntil, version: 6 });
          sync.written += 1;
          sync.syncRemaining -= 1;
        } catch (e) {
          sync.syncFailed = true;
          console.warn('verdict write failed', e.message);
        }
      }));
      return revision === await store.getRevision();
    }, { optional: true });
  }
  for (let i = 0; i < sorted.length; i += 25) {
    if (Date.now() + 500 >= writeBy) {
      if (!due && i) await store.setMirrorCursor(sorted[i - 1].id);
      break;
    }
    const rows = sorted.slice(i, i + 25);
    const known = await Promise.all(rows.map((c) => store.getVerdict(c.id)));
    unchecked -= rows.length;
    const updates = [];
    rows.forEach((c, j) => {
      // Preserve a confirmed Jira verdict for a completed occurrence, even
      // after other jobs leave the schedule. A reschedule is a new occurrence.
      // Existing 30-minute occurrences retain their historical receipts.
      const rowSig = digest(c.rolling ? [c.start, c.end, c.cis, c.bufferMin, true] : c.bufferMin === BUFFER_MIN ? [c.start, c.end, c.cis] : [c.start, c.end, c.cis, c.bufferMin]);
      const receipt = known[j];
      if (completedAt(c, now) && receipt?.sig) {
        if (receipt.rowSig === rowSig) return;
        // A later label edit cannot change the verdict of this completed
        // occurrence, including an old receipt from before rolling existed.
        const ordinary = c.bufferMin === BUFFER_MIN ? [c.start, c.end, c.cis] : [c.start, c.end, c.cis, c.bufferMin];
        if (receipt.rowSig === digest(c.rolling ? ordinary : [c.start, c.end, c.cis, c.bufferMin, true])) return;
      }
      if (completedAt(c, now) && receipt?.sig && !receipt.rowSig && receipt.revision === revision) {
        updates.push({ id: c.id, rowSig, legacy: receipt });
        return;
      }
      const value = propertyFor(c, res, now);
      const sig = digest(value);
      if (receipt?.sig !== sig) updates.push({ id: c.id, value, sig, rowSig, replace: !!receipt });
      else if (!completedAt(c, now) && (receipt.version !== 6 || receipt.currentVerdict !== VERDICT[res.perChange[c.id].status])) {
        updates.push({ id: c.id, rowSig, legacy: { ...receipt, currentVerdict: VERDICT[res.perChange[c.id].status], revision, validUntil, version: 6 } });
      } else if (!receipt.rowSig) updates.push({ id: c.id, rowSig, legacy: receipt });
    });
    due += updates.length;
    sync.syncRemaining = outstanding() + queue.length;
    for (let start = 0; start < updates.length && attempted < SYNC_MAX_WRITES; start += 5) {
      if (Date.now() + 1000 >= writeBy) break;
      const group = updates.slice(start, start + Math.min(5, SYNC_MAX_WRITES - attempted));
      const before = attempted;
      if (!await publishGroup(group)) {
        // A newer edit could not take the mirror claim while these PUTs
        // were in flight. The claim has now been released. Give the live
        // revision one priority pass, bounded by the original deadline.
        // Missing receipts remain durable work for board maintenance.
        if (repair && attempted > before && Date.now() + 1000 < writeBy) {
          await publishVerdicts({ deadline, priorityIds: group.map((c) => c.id), repair: false });
        }
        return progress(outstanding() + queue.length, true);
      }
    }
  }
  const remaining = await cleanupProperties({ deadline, limit: SYNC_MAX_WRITES, queue,
    onBatch(left, failed) {
      sync.syncRemaining = outstanding() + left;
      if (failed) sync.syncFailed = true;
    },
  });
  return progress(outstanding() + remaining, Date.now() >= validUntil || Date.now() + 250 >= deadline);
}
export async function syncVerdicts(_preloaded, opts) { return (await publishVerdicts(opts)).written; }
export async function syncQuietly(preloaded, opts) {
  try { return await syncVerdicts(preloaded, opts); } catch (e) { console.warn('sync failed', e.message); return 0; }
}

export { effective, loadAll, keepDemoFresh, visibility, display, decorateEvent, diagramsFor, asEngineChanges, requireAdmin, requireEdit, range, safeZone, zoneLabel, localParts, BUFFER_MIN };
