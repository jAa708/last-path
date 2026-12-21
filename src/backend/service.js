// Domain operations shared by the UI resolvers and the Rovo agent actions.
// Rules that hold everywhere:
//   - setup operations require a Jira administrator (checked as the calling user, not by page visibility);
//   - adding, editing or moving a change requires Edit permission on that work item (checked as the calling user);
//   - work item keys and summaries are shown only for items the viewer can browse; if Jira cannot confirm what the
//     viewer can see, nothing is named (fail closed);
//   - a re-slot plan can be applied once, only by the person who proposed it, within an hour, and only if the schedule
//     has not changed since;
//   - read-only entry points (Rovo list/explain, MCP tools) write nothing.
import * as engine from '../engine/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { fmt, fmtTime, localParts, offsetLabel, pad, parseTime, plural, range, rangesText, safeZone, zoneLabel } from './time.js';
import { cleanupProperties, housekeeping, keepDemoFresh, markCleanup, removalStatus, resetDrops } from './demoState.js';
import { resolveScope } from './scope.js';
export { seed, resetDemo, removeDemo, untrackMissing } from './demoState.js';
export { zonedToUtc, localToUtc, fmt, fmtTime, nextSaturday } from './time.js';
import * as extras from '../engine/extras.js';
import * as store from './store.js';
import * as jira from './jira.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BUFFER_MIN = 30;
const MAX_CHANGES = 250;
const PLAN_TTL_MS = HOUR;
const SYNC_MAX_WRITES = 40;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scheduleSig = (changes) => digest(changes.map((c) => [c.id, c.start, c.end, [...c.cis].sort()])
  .sort(([a], [b]) => String(a).localeCompare(String(b))));
const loadAll = () => store.readState();
const asEngineChanges = (changes) => changes.map((c) => ({ ...c, key: c.id }));
const order = (a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key));
export const completedAt = (change, now) => change.end + BUFFER_MIN * MIN <= now;

function mergeIntervals(list) {
  const sorted = [...list].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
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
async function requireEdit(issueId) {
  let p;
  try { p = await jira.myPermissions(['EDIT_ISSUES', 'BROWSE_PROJECTS'], { issueId }); } catch (e) { throw new Error(`Could not check your permissions: ${e.message}`); }
  if (!p.EDIT_ISSUES || !p.BROWSE_PROJECTS) throw new Error('You need permission to edit this work item to change its schedule.');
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

function decorateEvent(ev, byKey, vis, tz, reference, perChange) {
  const shown = ev.changes.map((k) => {
    const c = byKey[k];
    const d = c ? display(c, vis) : { key: null, summary: 'Unknown', visible: false };
    return { id: d.visible ? c.id : null, key: d.key, summary: d.summary, visible: d.visible, cis: d.visible && c ? c.cis : [] };
  });
  const keyName = (k) => { const c = byKey[k]; const d = c ? display(c, vis) : null; return d?.key || anonymous(vis); };
  const intervals = eventIntervals(ev);
  return {
    id: reference(ev.id),
    type: ev.type,
    ...(ev.type === 'collision' ? {
      allMembersChecked: ev.changes.every((k) => perChange[k] && !perChange[k].unknownCis?.length),
      coveredByPlanned: !!ev.coveredByPlanned,
      // clipEvent preserves the engine's full-event calendar comparison. Only
      // calendarFlags below is replaced with the warnings inside this window.
      plannedOverlap: !!ev.calendarFlags,
    } : {}),
    past: ev.past,
    changes: shown,
    alternatives: (ev.alternatives || []).map((alt) => alt.map(keyName)),
    alternativesComplete: ev.alternativesComplete !== false,
    start: ev.start,
    end: ev.end,
    intervals,
    when: eventTime(ev, intervals, byKey, tz),
    services: ev.services.map((s) => ({
      id: s.id, name: s.name, minutes: s.minutes, users: s.users, intervals: s.intervals, cutSets: s.cutSets, singlePoints: s.singlePoints,
      alternatives: (s.alternatives || []).map((alt) => alt.map(keyName)),
      alternativesComplete: s.alternativesComplete !== false,
    })),
    costAtRisk: ev.coveredByPlanned ? 0 : ev.costAtRisk,
    usersAffected: ev.usersAffected,
    calendarFlags: ev.calendarFlags !== false,
    lastPath: [...new Set(ev.services.flatMap((s) => s.cutSets[0] || []))],
    singlePoints: [...new Set(ev.services.flatMap((s) => s.singlePoints || []))],
  };
}

const anonymous = (vis) => vis.failed ? 'a work item Jira could not verify' : 'a work item you cannot see';
function eventTime(ev, intervals, byId, tz) {
  const rollback = ev.changes.some((id) => {
    const c = byId[id];
    return c && intervals.some(([, end]) => c.end < end && end <= c.end + BUFFER_MIN * MIN);
  });
  return rangesText(intervals, tz) + (rollback ? ` (incl. ${BUFFER_MIN}-min rollback)` : '');
}
async function editable(vis) {
  try { return await jira.editableIssueIds(Object.keys(vis.map)); }
  catch (e) { throw new Error(`Could not check edit permissions. ${e.message}`); }
}

// Diagram data for every service in an event, as things stand at the first minute that service is affected: every
// change active then (including its rollback buffer) counts, not only the event's own changes.
function diagramsFor(topology, ev, changes, vis, tz) {
  try {
    return ev.services.map((s) => {
      const t0 = s.intervals && s.intervals.length ? s.intervals[0][0] : ev.start;
      const downByCi = Object.create(null);
      for (const c of changes) {
        if (!(c.start <= t0 && t0 < c.end + BUFFER_MIN * MIN)) continue;
        const d = display(c, vis);
        for (const ci of c.cis) (downByCi[ci] = downByCi[ci] || []).push(d.visible ? d.key : anonymous(vis));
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
  for (; t < w.end && ticks.length < 49; t += HOUR) {
    ticks.push({ leftPct: Math.round(((t - w.start) / (w.end - w.start)) * 1000) / 10, label: fmtTime(t, tz) });
  }
  return ticks;
}

// Separate budgets preserve the totals and every change row even when one service diagram is enormous.
// The Forge response limit is 5 MB. Keep ample room for JSON structure and the resolver envelope.
function responseBudget() {
  const left = { diagrams: 1_100_000, cards: 1_100_000, rows: 750_000, timelines: 320_000 };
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

function windowView(w, spans, { state, byId, upcoming, res, naive, now, tz, vis, nameOf, details, fits, reference, exposureIds }) {
  const timed = w.id !== 'other';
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
  const occupied = upcoming.filter((c) => intersects(spans, c.start, c.end + BUFFER_MIN * MIN));
  const warnings = naive.filter((n) => intersects(spans, n.start, n.end));
  if (!timed && !occupied.some((c) => intersects(spans, c.start, c.end)) && !TYPES.some((k) => events[k].length)) return null;
  const status = Object.fromEntries(occupied.map((c) => [c.id, res.perChange[c.id].unknownCis?.length ? 'unchecked' : 'green']));
  for (const [kind, verdict] of [['exposures', 'amber'], ['alone', 'planned'], ['collisions', 'red'], ['coveredCollisions', 'red']]) {
    for (const ev of events[kind]) for (const s of ev.services) for (const part of s.slices) {
      if (part.end <= now) continue;
      for (const id of part.members) if (status[id]) status[id] = verdict;
    }
  }
  const count = (value) => occupied.filter((c) => status[c.id] === value).length;
  const totals = {
    changes: occupied.length, naive: warnings.length, safe: count('green'), unchecked: count('unchecked'),
    notFullyChecked: occupied.filter((c) => res.perChange[c.id].unknownCis?.length).length,
    collisions: events.collisions.length, exposures: events.exposures.length, alone: events.alone.length,
    coveredCollisions: events.coveredCollisions.length,
    costAtRisk: events.collisions.reduce((sum, ev) => sum + ev.costAtRisk, 0),
  };
  const b = {
    id: w.id, name: w.name, start: w.start ?? null, end: w.end ?? null, zone: timed ? zoneLabel(tz, w.start) : tz,
    label: timed ? `${w.name} · ${range(w.start, w.end, tz)}` : w.name,
    changes: totals.changes, naive: totals.naive, totals, collisions: [], exposures: [], alone: [], coveredCollisions: [],
    omitted: { ...omissions(), coveredCollisions: 0 },
    timelineOmitted: false,
  };
  const aloneIds = new Set(events.alone.flatMap((e) => e.changes));
  for (const kind of WINDOW_TYPES) {
    for (const ev of events[kind]) {
      const card = decorateEvent(ev, byId, vis, tz, reference, res.perChange);
      card.calendarFlags = warnings.some((n) => n.changes.every((id) => ev.changes.includes(id)));
      if (ev.type === 'collision') {
        card.someMemberAlone = ev.changes.some((id) => aloneIds.has(id));
        card.runUps = runUps.filter((r) => r.of.includes(ev.id)).map((r) => ({
          changes: r.changes.map(nameOf),
          services: r.services.map((s) => ({ name: s.name, minutes: s.minutes })),
        }));
      }
      if (addCard(b, kind, card, fits) && details) attachDiagrams(card, ev, state, vis, tz, fits);
    }
  }
  if (timed && details) {
    const timeline = extras.timeline({
      window: w, changes: state.changes.map((c) => ({
        key: display(c, vis).key || (vis.failed ? 'unnamed' : 'hidden'), start: c.start, end: c.end,
        status: completedAt(c, now) ? 'done' : status[c.id],
      })),
      events: [...TYPES.flatMap((k) => events[k]), ...runUps.map((r) => ({ ...r, type: 'exposure' }))],
      bufferMin: BUFFER_MIN, freezes: state.windows.filter((x) => x.type === 'freeze'),
    });
    timeline.ticks = tickMarks(w, tz);
    if (fits('timelines', timeline)) b.timeline = timeline;
    else b.timelineOmitted = true;
  }
  return b;
}

function factsSignature(state, now) {
  // A start can end an exposure even if no job expires then. Include both sweep boundaries.
  const livePhase = state.changes.map((c) => now < c.start ? 0 : now < c.end + BUFFER_MIN * MIN ? 1 : 2);
  // Discard pre-upgrade scans which did not compare covered causes or change verdicts.
  return digest(['facts-v2', state.revision, state.settings.topologyVersion || 0, scheduleSig(state.changes), livePhase, Math.floor(now / HOUR)]);
}
async function factsFor(state, now, { cacheOnly = false, persist = false } = {}) {
  const sig = factsSignature(state, now);
  const cached = await store.getFactsCache().catch(() => null);
  if (cached?.sig === sig) return { facts: cached.facts, factsTruncated: cached.truncated, factsPending: false, factsFailed: false };
  if (cacheOnly) return { facts: [], factsTruncated: false, factsPending: true, factsFailed: false };
  try {
    const out = extras.sensitivity({ topology: state.topology, changes: asEngineChanges(state.changes), bufferMin: BUFFER_MIN, now });
    const value = { sig, facts: out.facts.slice(0, 5), truncated: !!out.truncated };
    while (bytes(value) > 220 * 1024) { value.facts.pop(); value.truncated = true; }
    if (persist) await store.setFactsCache(value).catch(() => null);
    return { facts: value.facts, factsTruncated: value.truncated, factsPending: false, factsFailed: false };
  } catch (e) {
    console.warn('sensitivity failed', e.message);
    return { facts: [], factsTruncated: false, factsPending: false, factsFailed: true };
  }
}

// This second UI invocation runs after the board is visible. An obsolete response must not overwrite newer facts.
export async function boardMaintenance() {
  const deadline = Date.now() + 18_000;
  const state = await loadAll();
  const facts = await factsFor(state, Date.now(), { persist: true });
  const priorityIds = state.changes.filter((c) => c.demo).map((c) => c.id);
  // The facts already belong to this revision. A failure loading receipts,
  // writing a batch or draining cleanup must not discard them. Until we can
  // enumerate the queues, every tracked row still needs a check.
  const sync = { written: 0, syncPending: true, syncRemaining: state.changes.length, syncFailed: false };
  try {
    await publishVerdicts({ deadline, priorityIds, resume: true, sync, expectedRevision: state.revision });
  } catch (e) {
    console.warn('Jira sync failed', e.message);
    sync.syncFailed = true;
    sync.syncPending = true;
  }
  return { revision: state.revision, ...facts, ...sync };
}

export async function board({ persist = false, facts: wantFacts = true, details = true, deferRolloverSync = false, textOnly = false } = {}) {
  const admin = details ? jira.isJiraAdmin().catch(() => false) : false;
  let state = await keepDemoFresh(await loadAll(), { persist, deferSync: deferRolloverSync });
  // Start user visibility in parallel with the independent app-side existence check.
  const viewer = visibility(state.changes).then(async (vis) => ({
    vis, editableIds: details ? await editable(vis).catch(() => null) : new Set(),
  }));
  if (persist) state = await housekeeping(state);
  const { topology, windows, changes, settings, revision } = state;
  const tz = safeZone(settings.tz);
  const common = { seeded: !!settings.seeded && !settings.removal, isAdmin: await admin, tz, zone: tz, revision, maintenancePending: persist };
  if (!changes.length) { await viewer; return { ...common, empty: true }; }
  const now = Date.now();
  const missing = store.getMissing().catch(() => null);
  const factResult = wantFacts ? factsFor(state, now, { cacheOnly: persist }) : { facts: [], factsTruncated: false, factsPending: false, factsFailed: false };
  const res = engine.analyze({ topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now, includeSlices: true });
  const { vis, editableIds } = await viewer;
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const nameOf = (k) => byId[k] && display(byId[k], vis).key || anonymous(vis);
  const pastCount = TYPES.flatMap((type) => res[type]).filter((e) => e.past).length;
  const upcoming = changes.filter((c) => !completedAt(c, now)).sort(order);
  const upcomingIds = new Set(upcoming.map((c) => c.id));
  const naive = res.naive.filter((n) => n.changes.every((id) => upcomingIds.has(id)));
  const fits = details ? responseBudget() : () => true;
  const exposureIds = new Set(res.exposures.filter((e) => !e.past).map((e) => e.id));
  const view = { state, byId, upcoming, res, naive, now, tz, vis, nameOf, details, fits, exposureIds, reference: await references(state, textOnly) };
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
    const row = {
      id: c.id, key: d.key, summary: d.summary, cis: c.cis, unknownCis: pc.unknownCis || [],
      start: c.start, end: c.end, when: range(c.start, c.end, tz), status: completedAt(c, now) ? 'done' : pc.status,
      projectKey: vis.map[c.id].projectKey, canEdit: !!editableIds?.has(c.id), partners: pc.partners.map(nameOf),
      ...(textOnly ? { restricted: vis.map[c.id].restricted } : {}),
    };
    if (!fits('rows', row)) {
      for (const key of ['cis', 'unknownCis', 'partners']) {
        const preview = bytes(row[key].slice(0, 1)) <= 200 ? row[key].slice(0, 1) : [];
        row[`${key}Omitted`] = row[key].length - preview.length;
        row[key] = preview;
      }
      if (row.summary.length > 120) { row.summary = row.summary.slice(0, 119) + '…'; row.summaryTruncated = true; }
    }
    list.push(row);
  }
  const unnamed = upcoming.filter((c) => !vis.map[c.id]).length;
  const count = (status) => upcoming.filter((c) => res.perChange[c.id].status === status).length;
  return {
    ...common, empty: false, bufferMin: BUFFER_MIN, windows: buckets,
    freezes: windows.filter((w) => w.type === 'freeze').map((w) => ({ name: w.name, when: range(w.start, w.end, tz) })),
    changes: list, hiddenCount: vis.failed ? 0 : unnamed, unverifiedCount: vis.failed ? unnamed : 0,
    missingCount: ((await missing) || []).filter((id) => byId[id]).length,
    visibilityFailed: vis.failed, editCheckFailed: !editableIds, pastCount, ...await factResult,
    totals: { ...res.totals, exposures: exposureIds.size, naive: naive.length, changes: upcoming.length, safe: count('green'), unchecked: count('unchecked'),
      notFullyChecked: upcoming.filter((c) => res.perChange[c.id].unknownCis?.length).length,
      coveredCollisions: res.coveredCollisions.filter((e) => !e.past).length },
  };
}

// ---------------------------------------------------------------- one change (issue sidebar, Rovo "explain")
// Check the revision again after Jira answers. The client must also discard responses from superseded requests.
export async function issueView({ issueId, issueKey }, { persist = false, textOnly = false, deadline } = {}) {
  const id = String(issueId);
  const [basics, perms] = await Promise.all([
    jira.getIssueBasics(id, { asUserIdentity: true, deadline }),
    jira.myPermissions(['BROWSE_PROJECTS', 'EDIT_ISSUES'], { issueId: id, deadline }).catch(() => null),
  ]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const state = await keepDemoFresh(await loadAll(), { persist });
    const reference = await references(state, textOnly);
    const view = await issueSnapshot(state, id, basics.key || issueKey, {
      canEdit: !!(perms?.BROWSE_PROJECTS && perms.EDIT_ISSUES), isCabPack: basics.labels.includes('last-path-cab-pack'),
    }, reference, deadline);
    if (state.revision === await store.getRevision()) return { ...view, revision: state.revision };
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

async function issueSnapshot(state, issueId, issueKey, flags, reference, deadline) {
  const { topology, settings, changes } = state;
  const tz = safeZone(settings.tz);
  const cis = (topology.cis || []).map((c) => ({ id: c.id, label: `${c.id} · ${c.type || 'item'}` }));
  const ch = changes.find((c) => c.id === String(issueId));
  const demoMap = settings.seeded && settings.mapSource !== 'import' && (topology.cis || []).some((c) => c.id === 'san-b');
  const sat = settings.saturday && settings.saturday > Date.now() ? localParts(settings.saturday, tz) : null;
  const defaults = !flags.isCabPack && demoMap && sat
    ? { date: `${sat.y}-${pad(sat.mo)}-${pad(sat.d)}`, time: '01:30', durationMin: 60, hint: 'Try san-b on the demo Saturday at 01:30 for 60 minutes: with the SAN-A firmware change it takes Online store, Payments API, Warehouse scanning and Payroll down, and Reporting on its own.' }
    : null;
  const zone = zoneLabel(tz, ch?.start ?? settings.saturday ?? Date.now());
  const common = { ...flags, key: issueKey, cis, tz, zone };
  if (!ch) return { ...common, tracked: false, defaults };
  const now = Date.now();
  const compiled = engine.compileServices(topology);
  const structures = new Map(compiled.map((s) => [s.id, s]));
  const res = engine.analyze({ topology, services: compiled, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now, includeSlices: true });
  const pc = res.perChange[ch.id];
  const completed = completedAt(ch, now);
  const solo = engine.analyze({ topology, services: compiled, changes: asEngineChanges([ch]), bufferMin: BUFFER_MIN, now });
  const soloServices = [...new Set(solo.alone.filter((e) => !e.past).flatMap((e) => e.services.map((s) => s.name)))];
  const byKey = Object.fromEntries(changes.map((c) => [c.id, c]));
  const vis = await visibility(changes, { deadline });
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
        const down = witness?.flatMap((k) => byKey[k].cis).filter((ci) => service.cis.has(ci));
        s.cutSets = down ? [engine.minimalCut(service.structure, new Set(down))] : [];
      }
      const card = decorateEvent(mine, byKey, vis, tz, reference, res.perChange);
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
  return {
    ...common, ...result, tracked: true,
    defaults: { date: `${lp.y}-${pad(lp.mo)}-${pad(lp.d)}`, time: `${pad(lp.h)}:${pad(lp.mi)}`, offset: offsetLabel(ch.start, tz),
      durationMin: Math.round((ch.end - ch.start) / MIN), hint: null },
    change: { cis: ch.cis, unknownCis, when: range(ch.start, ch.end, tz), past: ch.end <= now, started: ch.start <= now },
    status: completed ? 'done' : pc.status,
    aloneVerdict: { completed, safe: !completed && !unknownCis.length && !soloServices.length,
      services: soloServices, unchecked: !!unknownCis.length },
    servicesTouched, visibilityFailed: vis.failed,
  };
}

// Only enter here once the schedule transaction has committed. Retain the previous top-level
// issue view shape on success. A failed read calls for Re-check, never a second edit.
async function committedView(context, deadline, priorityIds = []) {
  // Leave time for the final read and for Forge to return the receipt even if Jira is slow.
  const syncBy = Math.min(deadline - 4500, Date.now() + 12_000);
  if (Date.now() < syncBy) await syncQuietly(undefined, { deadline: syncBy, priorityIds });
  try { return { ...await issueView(context, { deadline }), committed: true, viewError: null }; }
  catch (e) { return { committed: true, viewError: e.message || 'Could not refresh this work item. Re-check it.' }; }
}

export async function saveChange({ issueId, issueKey }, { date, time, offset, durationMin, cis }) {
  const deadline = Date.now() + 20_000;
  if (!issueId) throw new Error('Open this from a work item.');
  const id = String(issueId);
  await requireEdit(id);
  const basics = await jira.getIssueBasics(id, { asUserIdentity: true });
  await store.withWriter(async () => {
    const { settings, topology, changes } = await loadAll();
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
    if (start < Date.now() - DAY || start > Date.now() + 400 * DAY) throw new Error('Pick a start between yesterday and about a year from now.');
    if (!Number.isFinite(dur) || dur < 5 || dur > 7 * 24 * 60) throw new Error('A change lasts between 5 minutes and 7 days.');
    const known = new Set(topology.cis.map((c) => c.id));
    const clean = [...new Set(cis || [])];
    if (!clean.length) throw new Error('Pick at least one configuration item the change takes down.');
    if (clean.some((ci) => !known.has(ci))) throw new Error('Some items are missing from this map. Check the configuration items and try again.');
    const existing = changes.find((c) => c.id === id);
    if (!existing && changes.length >= MAX_CHANGES) throw new Error(`Last Path tracks up to ${MAX_CHANGES} changes per site in this version.`);
    const c = { ...existing, id, key: basics.key, summary: basics.summary, start, end: start + dur * MIN, cis: clean, demo: !!existing?.demo };
    delete c.sig; delete c.verdict;
    await store.putChange(c);
  });
  return committedView({ issueId, issueKey }, deadline, [id]);
}

export async function removeChange({ issueId, issueKey }) {
  const deadline = Date.now() + 20_000;
  if (!issueId) throw new Error('Open this from a work item.');
  await requireEdit(issueId);
  const id = String(issueId);
  await store.withWriter(async () => {
    await markCleanup([id]);
    await store.deleteChange(id);
  });
  return committedView({ issueId, issueKey }, deadline);
}

// ---------------------------------------------------------------- re-slot
// Analyse every change. Lock both hidden and browse-only work items in the search.
export async function propose({ accountId }) {
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist: true });
  const { topology, windows, changes, settings } = state;
  const tz = safeZone(settings.tz);
  const now = Date.now();
  const vis = await visibility(changes);
  if (vis.failed) throw new Error('Jira could not confirm which work items you can see. Try planning again.');
  const editableIds = await editable(vis);
  const input = asEngineChanges(changes).map((c) => (vis.map[c.id] && editableIds.has(c.id) ? c : { ...c, locked: true }));
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const keyName = (id) => { const c = byId[id]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const reference = await references(state);
  const plan = engine.proposeReslot({ topology, changes: input, windows, bufferMin: BUFFER_MIN, now, displayKey: keyName });
  if (!plan.before || plan.before.collisions === null) throw new Error('This schedule is too large to plan within the time limit. Try again, or plan one window at a time by moving some changes first.');
  const id = `plan-${randomUUID().replaceAll('-', '')}`;
  const moves = plan.moves.map((m) => {
    const d = display(byId[m.key], vis);
    const reason = m.reason.length <= 1800 ? m.reason : 'Review the full risk on the board for this move.';
    return { id: reference(`move:${m.key}`), kind: m.kind || 'outage', partial: !!m.partial, key: d.key, summary: d.summary,
      from: m.from, to: m.to, cis: m.cis, window: m.window, reason, resolves: reference(m.resolves),
      fromLabel: range(m.from.start, m.from.end, tz), toLabel: range(m.to.start, m.to.end, tz) };
  });
  // Keep only what the commit needs. The digest covers all times, ids and CIs, including unmoved jobs.
  const topologyVersion = settings.topologyVersion || 0;
  if (moves.length) {
    await store.savePlan({
      id, createdAt: now, by: accountId || null, topologyVersion, revision: state.revision, scheduleSig: scheduleSig(changes),
      moves: moves.map(({ key, from, to, reason, window, toLabel }, i) => ({ id: plan.moves[i].key, key, from, to, reason, window, toLabel })),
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
  return {
    id, createdAt: now, topologyVersion, moves, before: plan.before, after: plan.after, zone: tz,
    lockedCount: input.filter((c) => c.locked && c.end + BUFFER_MIN * MIN > now).length,
    newExposures, newExposuresOmitted: plan.newExposures.length - newExposures.length,
    unsolved: plan.unsolved.length, unsolvedExposures: (plan.unsolvedExposures || []).length,
    truncated: !!plan.truncated, searchLimited: !!plan.searchLimited && (plan.untried || []).length > 0, untried: (plan.untried || []).length,
  };
}

function checkPlan(plan, accountId) {
  if (!plan?.createdAt || Date.now() - plan.createdAt > PLAN_TTL_MS) throw new Error('That plan has expired or does not exist. Plan again.');
  if (!accountId || plan.by !== accountId) throw new Error('Only the person who proposed this plan can apply it.');
}
function guardMoves(plan, accountId) {
  checkPlan(plan, accountId);
  const now = Date.now();
  for (const m of plan.moves) {
    if (m.from.start <= now) throw new Error(`${m.key} has already started. Plan again.`);
    if (m.from.start <= now + 30 * MIN || m.to.start < now + 30 * MIN) {
      throw new Error(`${m.key} is inside the 30-minute lead time. The plan is out of date. Plan again.`);
    }
  }
}

async function moveComments(plan, latest, tz, accountId, deadline) {
  const applied = plan.moves.map(({ key, toLabel }) => ({ key, toLabel, commented: false, commentUnconfirmed: false }));
  let facts, visible;
  try {
    const ids = latest.map((c) => c.id);
    [facts, visible] = await Promise.all([
      jira.visibleIssues(ids, { asUserIdentity: false, deadline }),
      jira.visibleIssues(ids, { deadline }),
    ]);
  } catch { return applied; }
  const byKey = new Map(Object.values(facts).map((f) => [f.key, f]));
  for (let i = 0; i < plan.moves.length && Date.now() + 1500 < deadline; i += 5) {
    await Promise.all(plan.moves.slice(i, i + 5).map(async (m, j) => {
      const projectKey = facts[m.id]?.projectKey;
      if (!projectKey) return;
      let sending = false;
      try {
        const perm = await jira.myPermissions(['ADD_COMMENTS'], { issueId: m.id, deadline });
        if (!perm.ADD_COMMENTS) return;
        const why = m.reason.replace(/[A-Z][A-Z0-9_]*-\d+|a work item you cannot see/g, (key) => {
          const item = byKey.get(key);
          const userItem = item && visible[item.id];
          return item?.restricted === false && item.projectKey === projectKey && userItem?.restricted === false
            && userItem.projectKey === projectKey ? key : 'a restricted change';
        });
        const who = ['Applied by ', jira.mention(accountId), ' with Last Path.'];
        sending = true;
        await jira.addComment(m.id, [`Last Path re-slot moved this change from ${range(m.from.start, m.from.end, tz)} to ${m.toLabel} (${m.window}).`, why, who], deadline);
        applied[i + j].commented = true;
      } catch (e) {
        applied[i + j].commentUnconfirmed = sending && jira.uncertainWrite(e);
        console.warn('comment failed', e.message);
      }
    }));
  }
  return applied;
}

export async function apply({ accountId }, planId) {
  const deadline = Date.now() + 20_000;
  const plan = planId ? await store.getPlan(String(planId)) : null;
  checkPlan(plan, accountId);
  await Promise.all(plan.moves.map(async (m) => {
    try { await requireEdit(m.id); } catch (e) { throw new Error(`${m.key} — ${e.message}`); }
  }));
  const state = await store.withWriter(async () => {
    const current = await store.getPlan(plan.id);
    if (!current) throw new Error('This plan was already applied or has expired. Plan again.');
    checkPlan(current, accountId);
    const latest = await loadAll();
    guardMoves(current, accountId);
    if (latest.revision !== current.revision || (latest.settings.topologyVersion || 0) !== current.topologyVersion
        || scheduleSig(latest.changes) !== current.scheduleSig) {
      throw new Error('The plan is out of date because the service map or schedule changed. Plan again.');
    }
    const byId = new Map(latest.changes.map((c) => [c.id, c]));
    const updates = current.moves.map((m) => ({ ...byId.get(m.id), start: m.to.start, end: m.to.end }));
    await store.applyMoves(updates, current.id, () => guardMoves(current, accountId));
    return latest;
  });
  const zone = safeZone(state.settings.tz);
  const applied = await moveComments(plan, state.changes, zone, accountId, deadline);
  await syncQuietly(undefined, { deadline, priorityIds: plan.moves.map((m) => m.id) });
  return { applied, zone };
}

// ---------------------------------------------------------------- setup (admin)
const memberLabel = (m) => {
  if (typeof m === 'string') return m.replace(/^(ci|grp):/, '');
  if (m && Array.isArray(m.all)) return m.all.map(memberLabel).join(' + ');
  if (m && Array.isArray(m.of)) return `(${m.k} of ${m.of.map(memberLabel).join(' | ')})`;
  return '?';
};
function setupView(topology, settings, windows, changes) {
  const changeCount = settings.resetting?.previousCount ?? changes.length;
  const tz = safeZone(settings.tz);
  const groups = (topology.groups || []).map((g) => ({ id: g.id, name: g.name, k: g.k, n: g.of.length, members: g.of.map(memberLabel), unconfirmed: !!(g.kAssumed || g.unconfirmed) }));
  const services = (topology.services || []).map((s) => ({ id: s.id, name: s.name, users: s.users || 0, costPerHour: s.costPerHour || 0 }));
  const spof = (topology.services || []).length ? engine.singlePointsOfFailure(topology).filter((s) => s.singlePoints.length) : [];
  return {
    settings: {
      seeded: !!settings.seeded && !settings.removal && !settings.resetting, removal: removalStatus(settings.removal),
      resetting: !!settings.resetting, resetDrops: resetDrops(settings, changes),
      pendingDemo: settings.pendingDemo ? {
        projectKey: settings.pendingDemo.projectKey,
        ...(settings.pendingDemo.inFlight?.length ? {
          unconfirmed: settings.pendingDemo.inFlight.length, recovered: Object.keys(settings.pendingDemo.byRef || {}).length,
        } : {}),
      } : null,
      projectKey: settings.projectKey || null, tz, zone: tz, issueType: settings.issueType || null,
      mapSource: settings.mapSource || (settings.seeded ? 'demo' : null),
    },
    groups, services, spof, ciCount: (topology.cis || []).length, changeCount,
    windows: (windows || []).map((w) => ({ id: w.id, name: w.name, type: w.type, when: range(w.start, w.end, tz) })),
  };
}
export { setupView };

export async function setup() {
  await requireAdmin();
  let state = await store.readState({ allowReset: true });
  if (!state.settings.resetting) state = await keepDemoFresh(state, { persist: true });
  return setupView(state.topology, state.settings, state.windows, state.changes);
}

export async function projects() {
  await requireAdmin();
  return jira.listProjects();
}

export async function setGroupK(groupId, k) {
  await requireAdmin();
  const result = await store.withWriter(async () => {
    const { topology, settings, windows, changes } = await loadAll();
    const g = topology.groups.find((x) => x.id === groupId);
    if (!g) throw new Error('Unknown redundancy group.');
    const kk = Number(k);
    if (!Number.isInteger(kk) || kk < 1 || kk > g.of.length) throw new Error(`Choose between 1 and ${g.of.length}.`);
    g.k = kk;
    delete g.unconfirmed;
    delete g.kAssumed;
    const next = { ...settings, topologyVersion: (settings.topologyVersion || 0) + 1 };
    await store.commitMap(topology, next);
    return setupView(topology, next, windows, changes);
  });
  await syncQuietly();
  return result;
}

// ---------------------------------------------------------------- text for the Rovo agent and MCP tools
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
const quote = (s) => `"${String(s || '').replace(/["\n\r]/g, ' ').slice(0, 80)}"`;
const name = (x) => (x.key ? `${x.key} ${quote(x.summary)}` : x.summary.toLowerCase());
const cutText = (items) => `Every working path is cut (${items.join(' and ')} down)`;
const altText = (ev) => {
  if (ev.alternativesComplete && ev.alternatives.length <= 1) return '';
  return ev.services.filter((s) => s.alternatives.length)
    .map((s) => ` For ${s.name}, ${s.alternatives.map((a) => a.join(' + ')).join(' or ')} suffices.`).join('');
};

export function outageCount(t) {
  return t.coveredCollisions ? `${plural(t.collisions, 'joint outage')} outside planned downtime` : plural(t.collisions, 'real outage');
}

export async function collisionsText(scope) {
  const b = await board({ persist: false, details: false, textOnly: true });
  if (b.empty) return 'No changes are tracked yet. A Jira administrator can load the demo from Jira settings > Marketplace apps > Last Path setup (left menu).';
  const match = resolveScope(b.windows, scope);
  const windows = match ? [match] : b.windows;
  const t = match ? match.totals : b.totals;
  const lines = [
    `Times are ${b.zone}. Verdicts include a ${b.bufferMin}-minute rollback buffer after each change. ${match ? 'In ' + match.name : 'Across all windows'}, ${plural(t.changes, 'change')} ${t.changes === 1 ? 'is' : 'are'} tracked. A plain change calendar shows ${plural(t.naive, 'overlap warning')} between changes on the same service. Last Path finds ${outageCount(t)} (about ${money(t.costAtRisk)} at risk), ${plural(t.exposures, 'case')} with no redundancy left and ${plural(t.alone, 'planned outage')}.`,
  ];
  if (t.coveredCollisions) lines.push(`Planned downtime also covers ${plural(t.coveredCollisions, 'joint finding')}.`);
  if (b.visibilityFailed) lines.push('Jira could not confirm visibility. Work items could not be named.');
  for (const w of windows) {
    lines.push(`\n${w.label}`);
    for (const c of [...w.collisions, ...w.coveredCollisions]) {
      const participants = c.alternativesComplete && c.alternatives.length === 1
        ? `${c.changes.map(name).join(' + ')} together take down`
        : `${c.alternativesComplete ? 'Participants' : 'Possible participants (limited search)'} · ${c.changes.map(name).join(', ')}. Services down ·`;
      const cost = c.coveredByPlanned ? 'Already counted as planned downtime.' : `About ${money(c.costAtRisk)} at risk.`;
      lines.push(`- Outage · ${participants} ${c.services.map((s) => `${s.name} (${s.minutes} min)`).join(', ')} ${c.when}. ${cost} ${cutText(c.lastPath)}.${altText(c)}${c.allMembersChecked ? '' : ' Some configuration items were not checked.'}`);
      for (const r of c.runUps) lines.push(`  No redundancy left around this outage · ${r.changes.join(' + ')} leave ${r.services.map((s) => `${s.name} with no spare for ${s.minutes} min`).join(', ')}.`);
    }
    for (const e of w.exposures) lines.push(`- No redundancy left · ${e.changes.map(name).join(' + ')} leave ${e.services.map((s) => s.name).join(', ')} with no spare. Everything depends on ${e.singlePoints.join(', ')} ${e.when}.`);
    for (const a of w.alone) lines.push(`- Planned outage · ${name(a.changes[0])} takes ${a.services.map((s) => s.name).join(', ')} down by itself ${a.when}.`);
  }
  if (b.factsFailed) lines.push('The facts scan failed. Retry it on the board before approval.');
  if (b.facts.length || b.factsTruncated) {
    lines.push('\nFacts to verify before the CAB (whole schedule)');
    for (const f of b.facts) lines.push(`- ${f.sentence}`);
    if (b.factsTruncated) lines.push('Facts scan partial: more groups may matter.');
  }
  lines.push(`Safe · ${plural(t.safe, 'change')}.`);
  if (t.unchecked) lines.push(`Not checked · ${plural(t.unchecked, 'change')} with items missing from the map.`);
  if (t.notFullyChecked > t.unchecked) lines.push(`${plural(t.notFullyChecked - t.unchecked, 'change')} with proven risk also had unmapped items.`);
  for (const c of b.changes) {
    if (!c.unknownCis.length) continue;
    if (match && match.id !== 'other' && (c.start >= match.end || c.end + BUFFER_MIN * MIN <= match.start)) continue;
    if (match?.id === 'other' && !intersects(outside(b.windows.filter((w) => w.id !== 'other')), c.start, c.end + BUFFER_MIN * MIN)) continue;
    lines.push(`${c.key} · Not checked for ${c.unknownCis.join(', ')}. Any finding covers only mapped items.`);
  }
  if (b.hiddenCount) lines.push(`${plural(b.hiddenCount, 'tracked change')} across the schedule ${b.hiddenCount === 1 ? 'is' : 'are'} hidden by Jira permissions.`);
  return lines.join('\n');
}

// Each service can have a different sufficient set. A redacted alternative keeps an anonymous
// participant in place. It must not turn into a shorter, apparently sufficient, visible subset.
function explainRisk(event, key, tz) {
  const outage = event.type === 'collision';
  const labels = new Map(event.changes.filter((c) => c.key).map((c) => [c.key, name(c)]));
  return event.services.map((s) => {
    const when = s.intervals.length === event.intervals.length && JSON.stringify(s.intervals) === JSON.stringify(event.intervals)
      ? event.when : rangesText(s.intervals, tz);
    const sets = s.alternatives.map((a) => a.filter((k) => k !== key)).filter((set) => set.length);
    if (!sets.length) {
      return `${outage ? 'Outage' : 'No redundancy left'} on ${s.name} ${when}. This change may contribute. The limited search did not establish its partners.`;
    }
    const withPartners = sets.map((set) => `with ${set.map((k) => labels.get(k) || k).join(' + ')}`).join(', or ');
    const effect = outage ? `takes down ${s.name}` : `leaves ${s.name} with no spare`;
    const detail = !outage && s.singlePoints.length ? ` (everything depends on ${s.singlePoints.join(', ')})` : '';
    const covered = event.coveredByPlanned ? ' This period is already counted as planned downtime.' : '';
    const limited = s.alternativesComplete ? '' : ' The list of sufficient combinations may be partial.';
    return `Together ${withPartners} it ${effect} ${when}${detail}.${covered}${limited}`;
  });
}

export async function changeText(issueKey) {
  const notFound = `I could not find ${issueKey} among the work items you can see.`;
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); }
  catch (e) { return [403, 404].includes(e.status) ? notFound : 'Jira could not confirm visibility. Try again later.'; }
  const v = await issueView({ issueId: basics.id, issueKey: basics.key }, { textOnly: true });
  if (!v.tracked) return `${basics.key} is not in the Last Path change schedule. Open it and use the Outage check section (Last Path) in its sidebar to add its window and configuration items.`;
  const lines = [`${basics.key} ${quote(basics.summary)} takes down ${v.change.cis.join(', ')} ${v.change.when} (${v.zone}). Services that depend on it: ${v.servicesTouched.join(', ') || 'none'}.`];
  if (v.visibilityFailed) lines.push('Jira could not confirm which other work items this person can see, so they are not named.');
  if (v.change.unknownCis.length) lines.push(`Not checked because these items are absent from the map — ${v.change.unknownCis.join(', ')}.`);
  if (v.aloneVerdict.completed) {
    lines.push('This work and its rollback buffer have already ended.');
    return lines.join('\n');
  }
  if (v.aloneVerdict.safe || v.aloneVerdict.services.length) lines.push(v.aloneVerdict.safe ? 'On its own it is safe: every affected service keeps a working path.' : `On its own it takes down ${v.aloneVerdict.services.join(', ')} (a planned outage).`);
  for (const event of [...v.collisions, ...v.exposures]) lines.push(...explainRisk(event, basics.key, v.tz));
  if (!v.change.unknownCis.length && !v.collisions.length && !v.exposures.length && !v.omitted.collisions && !v.omitted.exposures) lines.push('It does not combine with any other scheduled change into an outage or a loss of redundancy.');
  if (Object.values(v.omitted).some(Boolean)) lines.push('More findings were omitted due to length. Review the board.');
  return lines.join('\n');
}

export async function proposeText(ctx) {
  const p = await propose(ctx);
  const limits = [];
  if (p.lockedCount) limits.push(`${plural(p.lockedCount, 'change')} excluded from moves due to permissions`);
  if (p.truncated) limits.push(p.moves && p.moves.length
    ? 'the search stopped at its 15-second limit on this busy schedule; apply these moves and plan again to continue'
    : 'the search stopped at its 15-second limit on this busy schedule; try again later or move some changes by hand first');
  if (p.searchLimited) limits.push(`${plural(p.untried, 'case')} ${p.untried === 1 ? 'was' : 'were'} not fully searched (too many candidate slots)`);
  if (p.unsolved) limits.push(`${plural(p.unsolved, 'outage')} still pending a decision at the CAB`);
  if (!p.moves.length) return `No re-slot was found (${plural(p.before.collisions, 'outage')}, ${plural(p.before.exposures, 'case')} with no redundancy left).${limits.length ? ` Note: ${limits.join('; ')}.` : ''}`;
  const lines = [`Plan ${p.id}: ${plural(p.moves.length, 'move')} ${p.moves.length === 1 ? 'takes' : 'take'} outages from ${p.before.collisions} to ${p.after.collisions} (${money(p.before.costAtRisk)} at risk before, ${money(p.after.costAtRisk)} after) and cases with no redundancy left from ${p.before.exposures} to ${p.after.exposures} (a period with no spare that leads straight into an outage counts as part of that outage, so this can differ from the board). Times ${p.zone}.`];
  for (const m of p.moves) {
    const effect = m.partial ? 'Partial improvement' : m.kind === 'redundancy' ? 'Optional, restores redundancy' : 'Removes an outage';
    lines.push(`- ${effect} · move ${m.key ? `${m.key} ${quote(m.summary)}` : 'a work item you cannot see'} from ${m.fromLabel} to ${m.toLabel} (${m.window}). ${m.reason}`);
  }
  if (p.newExposures.length) lines.push(`After these moves, ${p.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no redundancy left`).join('; ')}.`);
  if (p.newExposuresOmitted) lines.push(`${plural(p.newExposuresOmitted, 'additional case')} omitted due to length.`);
  if (limits.length) lines.push(`Note: ${limits.join('; ')}.`);
  lines.push('Nothing has changed yet. The plan is kept for one hour and only the person who asked for it can apply it.');
  return lines.join('\n');
}

export async function applyText(ctx, planId) {
  const r = await apply(ctx, planId);
  const ok = r.applied.filter((a) => a.commented).length;
  const note = (a) => a.commented ? '' : a.commentUnconfirmed ? ' (comment unconfirmed)' : ' (no comment added)';
  return `Applied ${plural(r.applied.length, 'move')} (${r.zone}): ${r.applied.map((a) => `${a.key || 'a work item you cannot see'} now ${a.toLabel}${note(a)}`).join('; ')}. Jira confirmed ${plural(ok, 'comment')}.`;
}

// ---------------------------------------------------------------- verdicts on the work items
const VERDICT = { red: 'outage', amber: 'no-redundancy', planned: 'planned-outage', green: 'safe', unchecked: 'unchecked' };
export async function currentVerdict(issueId) {
  const { topology, changes } = await keepDemoFresh(await loadAll(), { persist: false });
  const now = Date.now();
  const change = changes.find((c) => c.id === String(issueId));
  if (!change) return undefined;
  if (completedAt(change, now)) return 'done';
  const res = engine.analyze({ topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now });
  return VERDICT[res.perChange[String(issueId)]?.status];
}

function propertyFor(c, res, now) {
  const pc = res.perChange[c.id];
  const services = new Set();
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
        if ((SEVERITY[risk] || 0) > (SEVERITY[status] || 0)) status = risk;
      }
    }
  }
  const value = {
    start: c.start, end: c.end, cis: c.cis, verdict: VERDICT[status],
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

// Never publish from a caller's saved snapshot. Hold the schedule writer through each small Jira batch and its
// cache writes. Recheck the revision after every pause so an older batch cannot follow a newer commit.
async function publishVerdicts({ deadline = Date.now() + 12_000, priorityIds = [], resume = false, sync = {}, expectedRevision } = {}) {
  const base = await loadAll();
  const { changes, topology, revision } = base;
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
  const now = Date.now();
  const res = engine.analyze({ topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now, includeSlices: true });
  const tracked = new Set(changes.map((c) => c.id));
  const queue = await store.pendingCleanup(deadline);
  sync.syncRemaining += queue.length;
  const cached = await store.listVerdicts(deadline);
  // Include legacy receipts that have no queued cleanup yet, exactly once even when they
  // exceed this invocation's limit. Reuse this queue so a late deadline cannot hide work.
  const pending = new Set(queue);
  const stale = Object.keys(cached).filter((id) => !tracked.has(id) && !pending.has(id));
  sync.syncRemaining += stale.length;
  const cursor = await store.getMirrorCursor();
  const enqueue = Date.now() + 500 < deadline ? stale.slice(0, SYNC_MAX_WRITES) : [];
  if (enqueue.length) await markCleanup(enqueue);
  queue.push(...enqueue);
  const backlog = stale.length - enqueue.length;
  const priority = new Set(priorityIds);
  const boundaries = changes.flatMap((c) => [c.start, c.end + BUFFER_MIN * MIN]).filter((end) => end > now);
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
    return store.withWriter(async () => {
      if (await store.getRevision() !== revision || Date.now() >= validUntil) return false;
      await store.setMirrorCursor(group.at(-1).id);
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
          await store.putVerdict(id, { sig, rowSig, verdict: value.verdict, revision, validUntil, version: 2 });
          sync.written += 1;
          sync.syncRemaining -= 1;
        } catch (e) {
          sync.syncFailed = true;
          console.warn('verdict write failed', e.message);
        }
      }));
      return true;
    }, { maintenance: true });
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
      const rowSig = digest([c.start, c.end, c.cis]);
      const receipt = known[j];
      if (completedAt(c, now) && receipt?.sig && receipt.rowSig === rowSig) return;
      if (completedAt(c, now) && receipt?.sig && !receipt.rowSig && receipt.revision === revision) {
        updates.push({ id: c.id, rowSig, legacy: receipt });
        return;
      }
      const value = propertyFor(c, res, now);
      const sig = digest(value);
      if (receipt?.sig !== sig) updates.push({ id: c.id, value, sig, rowSig, replace: !!receipt });
      else if (!receipt.rowSig) updates.push({ id: c.id, rowSig, legacy: receipt });
    });
    due += updates.length;
    sync.syncRemaining = outstanding() + queue.length;
    for (let start = 0; start < updates.length && attempted < SYNC_MAX_WRITES; start += 5) {
      if (Date.now() + 1000 >= writeBy) break;
      const group = updates.slice(start, start + Math.min(5, SYNC_MAX_WRITES - attempted));
      if (!await publishGroup(group)) return progress(outstanding() + queue.length, true);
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

export { loadAll, keepDemoFresh, visibility, display, decorateEvent, diagramsFor, asEngineChanges, requireAdmin, requireEdit, range, safeZone, zoneLabel, localParts, BUFFER_MIN };
