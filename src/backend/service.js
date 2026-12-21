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
import * as demo from '../engine/demo.js';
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
const KEEP_PAST_DAYS = 14;

// ---------------------------------------------------------------- time
function zoneOk(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
function safeZone(tz) { return tz && zoneOk(tz) ? tz : 'UTC'; }

function tzOffsetMs(utcMs, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(utcMs).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - utcMs;
}
// Local wall-clock time in `tz` -> instant. Two passes so a DST change between the guess and the answer is handled.
// For a repeated hour (autumn) this returns one of the two instants.
export function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  let ms = guess - tzOffsetMs(guess, tz);
  ms = guess - tzOffsetMs(ms, tz);
  return ms;
}
function localParts(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' })
    .formatToParts(ms).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: p.weekday };
}
// Like zonedToUtc, but NaN for a date that does not exist (30 February, 25:00) or a local time skipped by a daylight
// saving change: the result must read back as the same wall-clock time.
export function localToUtc(y, mo, d, h, mi, tz) {
  if (![y, mo, d, h, mi].every(Number.isInteger) || mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59) return NaN;
  const ms = zonedToUtc(y, mo, d, h, mi, tz);
  const p = localParts(ms, tz);
  return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi ? ms : NaN;
}
// True when a local wall-clock time happens twice (the hour repeated when clocks go back).
function isAmbiguousLocal(ms, tz) {
  const p = localParts(ms, tz);
  return [-HOUR, HOUR].some((d) => {
    const q = localParts(ms + d, tz);
    return q.y === p.y && q.mo === p.mo && q.d === p.d && q.h === p.h && q.mi === p.mi;
  });
}
// Whole local days from the date of `a` to the date of `b`.
function localDayDiff(a, b, tz) {
  const p = localParts(a, tz);
  const q = localParts(b, tz);
  return Math.round((Date.UTC(q.y, q.mo - 1, q.d) - Date.UTC(p.y, p.mo - 1, p.d)) / DAY);
}
// Same wall-clock time, `days` later (keeps 01:30 at 01:30 across a daylight saving change).
function shiftLocal(ms, days, tz) {
  const p = localParts(ms, tz);
  const base = new Date(Date.UTC(p.y, p.mo - 1, p.d + days));
  return zonedToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), p.h, p.mi, tz);
}
const pad = (n) => String(n).padStart(2, '0');

export function fmt(ms, tz = 'UTC') {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return 'invalid date';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
  } catch (e) { return 'invalid date'; }
}
export function fmtTime(ms, tz = 'UTC') {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '--:--';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(ms); } catch (e) { return '--:--'; }
}
function zoneLabel(tz, ms = Date.now()) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(ms).find((x) => x.type === 'timeZoneName');
    return p ? p.value : tz;
  } catch (e) { return tz; }
}
// "Sat, Dec 26, 01:00 – 03:00"; the end date is spelled out when the span is longer than 12 hours.
const range = (a, b, tz) => `${fmt(a, tz)} – ${b - a > 12 * HOUR ? fmt(b, tz) : fmtTime(b, tz)}`;
// Several separate stretches: "Sat, Dec 26, 01:30 – 02:00 and 02:30 – 03:00".
function rangesText(intervals, tz) {
  if (!intervals.length) return '';
  return intervals.map(([a, b], i) => (i === 0 ? range(a, b, tz) : `${fmtTime(a, tz)} – ${fmtTime(b, tz)}`)).join(' and ');
}
function mergeIntervals(list) {
  const sorted = [...list].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}

// Next Saturday 00:00 in `tz`, at least two days ahead so the whole demo week is in the future.
export function nextSaturday(nowMs, tz) {
  const zone = safeZone(tz);
  const p = localParts(nowMs, zone);
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.wd);
  let add = (6 - dow + 7) % 7;
  if (add < 2) add += 7;
  const base = new Date(Date.UTC(p.y, p.mo - 1, p.d + add));
  const sat = { y: base.getUTCFullYear(), mo: base.getUTCMonth() + 1, d: base.getUTCDate() };
  return { ms: zonedToUtc(sat.y, sat.mo, sat.d, 0, 0, zone), date: sat, tz: zone };
}
// localAt(day, hour) for the demo builder: local wall-clock time on Saturday + day.
function localAtFor(sat, tz) {
  return (day, hour) => {
    const base = new Date(Date.UTC(sat.y, sat.mo - 1, sat.d + day));
    const h = Math.floor(hour);
    const mi = Math.round((hour - h) * 60);
    return zonedToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), h, mi, tz);
  };
}
const satOf = (ms, tz) => { const p = localParts(ms, tz); return { ms, date: { y: p.y, mo: p.mo, d: p.d } }; };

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

// ---------------------------------------------------------------- loading
async function loadAll() {
  const [topology, windows, changes, settings] = await Promise.all([store.getTopology(), store.getWindows(), store.listChanges(), store.getSettings()]);
  changes.sort((a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key)));
  return { topology, windows, changes, settings };
}

// Keep the demo in the future: once the demo Saturday is less than 12 hours away (or past), move every demo change
// and window forward by whole weeks, at the same local wall-clock times, keeping any re-slot the user applied.
// With persist=false (read-only entry points) the shifted state is computed but not saved.
async function keepDemoFresh(state, { persist = true } = {}) {
  const s = state.settings;
  if (!(s.seeded || s.autoWindows) || !s.saturday) return state;
  const now = Date.now();
  if (s.saturday - now > 12 * HOUR) return state;
  const tz = safeZone(s.tz);
  const weeks = Math.max(1, Math.ceil((now + 12 * HOUR - s.saturday) / (7 * DAY)));
  const target = shiftLocal(s.saturday, 7 * weeks, tz);
  // Each item remembers the week it belongs to (weekOf), so a roll-over interrupted halfway and retried never moves an
  // item twice.
  const move = (x) => {
    const days = localDayDiff(x.weekOf || s.saturday, target, tz);
    return days ? { ...x, start: shiftLocal(x.start, days, tz), end: shiftLocal(x.end, days, tz), weekOf: target } : { ...x, weekOf: target };
  };
  const changes = state.changes.map((c) => (c.demo ? move(c) : c));
  const windows = state.windows.map(move);
  const settings = { ...s, saturday: target, topologyVersion: (s.topologyVersion || 0) + 1 };
  if (persist) {
    // Only this one caller should move the week: a short lock keeps two page loads from shifting it twice.
    if (await store.claim(`demo-shift:${s.saturday}`, { value: 10, unit: 'MINUTES' })) {
      await store.putChanges(changes.filter((c) => c.demo));
      await store.setWindows(windows);
      await store.setSettings(settings);
    } else {
      return loadAll();
    }
  }
  return { ...state, changes, windows, settings };
}

// ---------------------------------------------------------------- who sees what
// Keys and summaries only for items the viewer can browse. If the check fails, nothing is named.
async function visibility(changes, { asUserIdentity = true } = {}) {
  try {
    return { map: await jira.visibleIssues(changes.map((c) => c.id), { asUserIdentity }), checked: true, failed: false };
  } catch (e) {
    console.warn('visibility check failed', e.message);
    return { map: {}, checked: false, failed: true };
  }
}
function display(c, vis) {
  const v = vis.map[c.id];
  if (v) return { key: v.key, summary: v.summary, visible: true };
  return { key: null, summary: 'A work item you cannot see', visible: false };
}
// Names for text that other people will read (comments on a work item, the CAB pack): only changes in the same
// project and without an issue security level, as seen by the app; anything else stays anonymous.
async function publicNamer(changes, projectKey) {
  let facts = {};
  try { facts = await jira.visibleIssues(changes.map((c) => c.id), { asUserIdentity: false }); } catch (e) { console.warn('fact check failed', e.message); }
  return (id) => {
    const f = facts[id];
    if (!f) return 'a restricted change';
    if (f.restricted) return 'a restricted change';
    if (!projectKey) return 'another change';
    if (f.projectKey !== projectKey) return 'a change in another project';
    return f.key;
  };
}

function eventIntervals(ev) {
  return mergeIntervals(ev.services.flatMap((s) => (s.intervals && s.intervals.length ? s.intervals : [[ev.start, ev.end]])));
}
function decorateEvent(ev, byKey, vis, tz) {
  const shown = ev.changes.map((k) => {
    const c = byKey[k];
    const d = c ? display(c, vis) : { key: null, summary: 'Unknown', visible: false };
    return { key: d.key, summary: d.summary, visible: d.visible, cis: d.visible && c ? c.cis : [] };
  });
  const keyName = (k) => { const c = byKey[k]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const intervals = eventIntervals(ev);
  return {
    id: ev.id,
    type: ev.type,
    past: ev.past,
    changes: shown,
    alternatives: (ev.alternatives || []).map((alt) => alt.map(keyName)),
    alternativesComplete: ev.alternativesComplete !== false,
    start: ev.start,
    end: ev.end,
    intervals,
    when: rangesText(intervals, tz),
    services: ev.services.map((s) => ({
      id: s.id, name: s.name, minutes: s.minutes, users: s.users, cutSets: s.cutSets, singlePoints: s.singlePoints,
      alternatives: (s.alternatives || []).map((alt) => alt.map(keyName)),
    })),
    costAtRisk: ev.costAtRisk,
    usersAffected: ev.usersAffected,
    calendarFlags: ev.calendarFlags !== false,
    lastPath: [...new Set(ev.services.flatMap((s) => s.cutSets[0] || []))],
    singlePoints: [...new Set(ev.services.flatMap((s) => s.singlePoints || []))],
  };
}

function bucketOf(ms, windows) {
  const w = windows.find((x) => x.type !== 'freeze' && ms >= x.start && ms < x.end);
  return w ? w.id : 'other';
}

// The analysis keys changes by issue id (stable when a work item moves between projects).
const asEngineChanges = (changes) => changes.map((c) => ({ ...c, key: c.id }));
const scheduleSig = (changes) => changes.map((c) => `${c.id}:${c.start}:${c.end}:${[...c.cis].sort().join(',')}`).sort().join('|');

// Diagram data for every service in an event, as things stand at the first minute that service is affected: every
// change active then (including its rollback buffer) counts, not only the event's own changes.
function diagramsFor(topology, ev, changes, vis, tz) {
  try {
    return ev.services.map((s) => {
      const t0 = s.intervals && s.intervals.length ? s.intervals[0][0] : ev.start;
      const downByCi = {};
      for (const c of changes) {
        if (!(c.start <= t0 && t0 < c.end + BUFFER_MIN * MIN)) continue;
        const d = display(c, vis);
        for (const ci of c.cis) (downByCi[ci] = downByCi[ci] || []).push(d.visible ? d.key : 'a hidden change');
      }
      const diagram = extras.explainService(topology, s.id, downByCi);
      return diagram ? { ...diagram, at: fmtTime(t0, tz) } : null;
    }).filter(Boolean);
  } catch (e) { console.warn('diagram failed', e.message); return []; }
}

// Run `fn` over `list` five at a time with a short pause: free sites allow about 12 property writes a second.
async function throttled(list, fn, size = 5, pauseMs = 450) {
  for (let i = 0; i < list.length; i += size) {
    // eslint-disable-next-line no-await-in-loop
    if (i) await new Promise((r) => { setTimeout(r, pauseMs); });
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(list.slice(i, i + size).map(fn));
  }
}

// Untrack changes that ended more than KEEP_PAST_DAYS ago (they would fill the 250 cap) and note the ones whose work
// item Last Path can no longer read. Board page only, at most once an hour.
async function housekeeping(state) {
  const now = Date.now();
  // At most once an hour: it costs one Jira lookup per tracked change.
  if (!(await store.claim('housekeeping', { value: 1, unit: 'HOURS' }))) return state;
  // Work items Last Path can no longer read (deleted, or hidden from the app by issue security) are only counted; an
  // admin decides in setup whether to untrack them.
  try {
    const seen = await jira.visibleIssues(state.changes.map((c) => c.id), { asUserIdentity: false });
    await store.setMissing(state.changes.filter((c) => !seen[c.id]).map((c) => c.id));
  } catch (e) { console.warn('existence check failed', e.message); }
  const old = state.changes.filter((c) => c.end < now - KEEP_PAST_DAYS * DAY);
  if (!old.length) return state;
  const drop = old.map((c) => c.id);
  await store.deleteChanges(drop);
  await store.deleteVerdicts(drop).catch(() => null);
  await throttled(old, (c) => jira.deletePlannedProperty(c.id).catch(() => null));
  const dropSet = new Set(drop);
  return { ...state, changes: state.changes.filter((c) => !dropSet.has(c.id)) };
}

// ---------------------------------------------------------------- board
// persist=true only for the change board page: it is the one read that also keeps the demo week and the issue
// properties current. Rovo and MCP reads pass persist=false and write nothing.
export async function board({ persist = false, facts: wantFacts = true } = {}) {
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist });
  if (persist) state = await housekeeping(state);
  const { topology, windows, changes, settings } = state;
  const tz = safeZone(settings.tz);
  if (!changes.length) return { empty: true, seeded: !!settings.seeded, tz, zone: zoneLabel(tz) };
  if (persist) await syncQuietly({ topology, changes });
  const now = Date.now();
  const res = engine.analyze({ topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now });
  const byKey = Object.fromEntries(changes.map((c) => [c.id, c]));
  const vis = await visibility(changes);
  const live = (arr) => arr.filter((e) => !e.past).map((e) => ({ ...decorateEvent(e, byKey, vis, tz), diagrams: diagramsFor(topology, e, changes, vis, tz) }));
  const decorated = { collisions: live(res.collisions), exposures: live(res.exposures), alone: live(res.alone) };
  const aloneIds = new Set(res.alone.filter((e) => !e.past).flatMap((e) => e.changes));
  const nameOf = (k) => { const c = byKey[k]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const liveRunUps = (res.runUps || []).filter((r) => !r.past);
  for (const c of decorated.collisions) {
    c.someMemberAlone = res.collisions.find((x) => x.id === c.id).changes.some((k) => aloneIds.has(k));
    // Minutes just before or after the outage when the same changes leave the service with no spare.
    c.runUps = liveRunUps.filter((r) => r.of.includes(c.id)).map((r) => ({
      changes: r.changes.map(nameOf),
      services: r.services.map((s) => ({ name: s.name, minutes: s.minutes })),
    }));
  }
  const pastCount = [...res.collisions, ...res.exposures, ...res.alone].filter((e) => e.past).length;
  const buckets = [...windows.filter((w) => w.type !== 'freeze'), { id: 'other', name: 'Outside maintenance windows', type: 'other' }]
    .map((w) => ({ id: w.id, name: w.name, label: w.start ? `${w.name} · ${range(w.start, w.end, tz)}` : w.name, collisions: [], exposures: [], alone: [], changes: 0, naive: 0 }));
  const find = (id) => buckets.find((b) => b.id === id);
  for (const type of ['collisions', 'exposures', 'alone']) for (const ev of decorated[type]) find(bucketOf(ev.start, windows))[type].push(ev);
  const upcoming = changes.filter((c) => c.end + BUFFER_MIN * MIN > now);
  for (const c of upcoming) find(bucketOf(c.start, windows)).changes += 1;
  const upcomingIds = new Set(upcoming.map((c) => c.id));
  const naiveLive = res.naive.filter((n) => n.changes.every((k) => upcomingIds.has(k)));
  for (const n of naiveLive) find(bucketOf(byKey[n.changes[0]].start, windows)).naive += 1;
  const known = new Set((topology.cis || []).map((c) => c.id));
  const visibleUpcoming = upcoming.filter((c) => display(c, vis).visible);
  const list = visibleUpcoming.map((c) => {
    const d = display(c, vis);
    const pc = res.perChange[c.id] || {};
    return {
      id: c.id, key: d.key, summary: d.summary, cis: c.cis, unknownCis: c.cis.filter((ci) => !known.has(ci)),
      when: range(c.start, c.end, tz), status: pc.status || 'green',
      partners: (pc.partners || []).map(nameOf),
    };
  });
  const hidden = upcoming.length - visibleUpcoming.length;
  const freezes = windows.filter((w) => w.type === 'freeze').map((w) => ({ name: w.name, when: range(w.start, w.end, tz) }));
  // Timeline per maintenance window: one bar per change, bands for every stretch where a service is down or has no
  // spare left. Hidden changes get a bar without a name.
  const statusOf = Object.fromEntries(upcoming.map((c) => [c.id, (res.perChange[c.id] || {}).status || 'green']));
  const bandEvents = [
    ...decorated.collisions.map((e) => ({ type: 'collision', intervals: e.intervals, services: e.services })),
    ...decorated.exposures.map((e) => ({ type: 'exposure', intervals: e.intervals, services: e.services })),
    ...decorated.alone.map((e) => ({ type: 'alone', intervals: e.intervals, services: e.services })),
    ...liveRunUps.map((r) => ({ type: 'exposure', intervals: eventIntervals(r), services: r.services })),
  ].map((e) => ({ ...e, start: e.intervals[0][0], end: e.intervals[e.intervals.length - 1][1] }));
  for (const b of buckets) {
    const w = windows.find((x) => x.id === b.id);
    if (!w) continue;
    try {
      b.timeline = extras.timeline({
        window: { start: w.start, end: w.end },
        changes: upcoming.map((c) => ({ key: display(c, vis).key || 'hidden', start: c.start, end: c.end, status: statusOf[c.id] })),
        events: bandEvents,
        bufferMin: BUFFER_MIN,
        freezes: windows.filter((x) => x.type === 'freeze'),
      });
      // Hour marks on whole local hours (zones with half-hour offsets included).
      const ticks = [];
      const span = w.end - w.start;
      let t = Math.ceil(w.start / (15 * MIN)) * 15 * MIN;
      while (t < w.end && localParts(t, tz).mi !== 0) t += 15 * MIN;
      for (; t < w.end && ticks.length < 49; t += HOUR) {
        ticks.push({ leftPct: Math.round(((t - w.start) / span) * 1000) / 10, label: fmtTime(t, tz) });
      }
      b.timeline.ticks = ticks;
    } catch (e) { console.warn('timeline failed', e.message); }
  }
  let facts = [];
  let factsTruncated = false;
  if (wantFacts) {
    // The facts re-run the analysis for each redundancy group, so they are cached for an hour per map and schedule.
    const sig = `${settings.topologyVersion || 0}|${scheduleSig(changes)}|${Math.floor(now / HOUR)}`;
    const cached = await store.getFactsCache().catch(() => null);
    if (cached && cached.sig === sig) {
      facts = cached.facts; factsTruncated = cached.truncated;
    } else {
      try {
        const out = extras.sensitivity({ topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now });
        const all = Array.isArray(out) ? out : (out.facts || []);
        factsTruncated = !Array.isArray(out) && !!out.truncated;
        facts = all.slice(0, 5);
        if (persist) await store.setFactsCache({ sig, facts, truncated: factsTruncated }).catch(() => null);
      } catch (e) { console.warn('sensitivity failed', e.message); }
    }
  }
  return {
    empty: false,
    seeded: !!settings.seeded,
    tz,
    zone: `${tz} (${zoneLabel(tz, settings.saturday || now)})`,
    bufferMin: BUFFER_MIN,
    windows: buckets.filter((b) => b.changes || b.collisions.length || b.exposures.length || b.alone.length),
    freezes,
    changes: list,
    hiddenCount: hidden,
    missingCount: ((await store.getMissing().catch(() => null)) || []).filter((id) => byKey[id]).length,
    visibilityFailed: vis.failed,
    pastCount,
    facts,
    factsTruncated,
    totals: { ...res.totals, naive: naiveLive.length, changes: upcoming.length, safe: upcoming.filter((c) => statusOf[c.id] === 'green').length },
  };
}

// ---------------------------------------------------------------- one change (issue sidebar, Rovo "explain")
// `override` is a change just written (KVS queries are eventually consistent); `removedId` one just untracked.
export async function issueView({ issueId, issueKey }, { persist = false, override = null, removedId = null } = {}) {
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist });
  const { topology, settings } = state;
  let changes = state.changes.filter((c) => c.id !== removedId && (!override || c.id !== override.id));
  if (override) changes = [...changes, override];
  const tz = safeZone(settings.tz);
  const zone = zoneLabel(tz, settings.saturday || Date.now());
  const cis = (topology.cis || []).map((c) => ({ id: c.id, label: `${c.id} · ${c.type || 'item'}` }));
  const ch = changes.find((c) => c.id === String(issueId));
  const demoMap = settings.seeded && settings.mapSource !== 'import' && (topology.cis || []).some((c) => c.id === 'san-b');
  const sat = settings.saturday && settings.saturday > Date.now() ? localParts(settings.saturday, tz) : null;
  const defaults = demoMap && sat
    ? { date: `${sat.y}-${pad(sat.mo)}-${pad(sat.d)}`, time: '01:30', durationMin: 60, hint: 'Try san-b on the demo Saturday at 01:30 for 60 minutes: with the SAN-A firmware change it takes Online store, Payments API, Warehouse scanning and Payroll down, and Reporting on its own.' }
    : null;
  if (!ch) return { tracked: false, key: issueKey, cis, tz, zone, defaults };
  const now = Date.now();
  const all = asEngineChanges(changes);
  const res = engine.analyze({ topology, changes: all, bufferMin: BUFFER_MIN, now });
  const solo = engine.analyze({ topology, changes: asEngineChanges([ch]), bufferMin: BUFFER_MIN, now });
  const byKey = Object.fromEntries(changes.map((c) => [c.id, c]));
  const vis = await visibility(changes);
  // The person is looking at this work item (sidebar) or Jira just showed it to them (explain): name it.
  if (!vis.map[ch.id]) vis.map[ch.id] = { id: ch.id, key: issueKey || ch.key, summary: ch.summary };
  const mine = (arr) => arr.filter((e) => e.changes.includes(ch.id) && !e.past).map((e) => ({ ...decorateEvent(e, byKey, vis, tz), diagrams: diagramsFor(topology, e, changes, vis, tz) }));
  const servicesTouched = engine.compileServices(topology).filter((s) => ch.cis.some((ci) => s.cis.has(ci))).map((s) => s.name);
  const known = new Set((topology.cis || []).map((c) => c.id));
  const lp = localParts(ch.start, tz);
  return {
    tracked: true,
    key: issueKey,
    tz,
    zone,
    cis,
    defaults: { date: `${lp.y}-${pad(lp.mo)}-${pad(lp.d)}`, time: `${pad(lp.h)}:${pad(lp.mi)}`, durationMin: Math.round((ch.end - ch.start) / MIN), hint: null },
    change: { cis: ch.cis, unknownCis: ch.cis.filter((ci) => !known.has(ci)), when: range(ch.start, ch.end, tz), past: ch.end <= now, started: ch.start <= now },
    status: (res.perChange[ch.id] || {}).status || 'green',
    aloneVerdict: solo.alone.some((e) => !e.past) ? { safe: false, services: [...new Set(solo.alone.filter((e) => !e.past).flatMap((e) => e.services.map((s) => s.name)))] } : { safe: true },
    servicesTouched,
    collisions: mine(res.collisions),
    exposures: mine(res.exposures),
    alone: mine(res.alone),
    visibilityFailed: vis.failed,
  };
}

export async function saveChange({ issueId, issueKey }, { date, time, durationMin, cis }) {
  if (!issueId) throw new Error('Open this from a work item.');
  await requireEdit(issueId);
  const settings = await store.getSettings();
  const tz = safeZone(settings.tz);
  const dm = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(time || '').match(/^(\d{1,2}):(\d{2})/);
  if (!dm || !tm) throw new Error('Pick a date and a start time.');
  const start = localToUtc(+dm[1], +dm[2], +dm[3], +tm[1], +tm[2], tz);
  if (!Number.isFinite(start)) throw new Error(`${date} ${time} does not exist in ${tz} (it is not a valid date, or the clocks skip that hour). Pick another time.`);
  if (isAmbiguousLocal(start, tz)) throw new Error(`${date} ${time} happens twice in ${tz} (the clocks go back that night). Pick a time outside the repeated hour.`);
  const dur = Number(durationMin);
  if (start < Date.now() - DAY || start > Date.now() + 400 * DAY) throw new Error('Pick a start between yesterday and about a year from now.');
  if (!Number.isFinite(dur) || dur < 5 || dur > 7 * 24 * 60) throw new Error('A change lasts between 5 minutes and 7 days.');
  const topology = await store.getTopology();
  const known = new Set((topology.cis || []).map((c) => c.id));
  const clean = [...new Set(cis || [])].filter((c) => known.has(c));
  if (!clean.length) throw new Error('Pick at least one configuration item the change takes down.');
  const existing = await store.getChange(String(issueId));
  if (!existing) {
    const count = (await store.listChanges()).length;
    if (count >= MAX_CHANGES) throw new Error(`Last Path tracks up to ${MAX_CHANGES} changes per site in this version.`);
  }
  const basics = await jira.getIssueBasics(String(issueId), { asUserIdentity: true });
  const c = { ...(existing || {}), id: String(issueId), key: basics.key, summary: basics.summary, start, end: start + dur * MIN, cis: clean, demo: existing ? !!existing.demo : false };
  delete c.sig; delete c.verdict; // older versions kept these on the change record
  await store.putChange(c);
  const view = await issueView({ issueId, issueKey: basics.key || issueKey }, { override: c });
  await syncQuietly(null, { override: c });
  return view;
}

export async function removeChange({ issueId, issueKey }) {
  if (!issueId) throw new Error('Open this from a work item.');
  await requireEdit(issueId);
  const id = String(issueId);
  await store.deleteChange(id);
  await store.deleteVerdict(id).catch(() => null);
  try { await jira.deletePlannedProperty(id); } catch (e) { console.warn('property delete failed', e.message); }
  await syncQuietly(null, { removedId: id });
  return issueView({ issueId, issueKey }, { removedId: id });
}

// ---------------------------------------------------------------- re-slot
// Changes the viewer cannot see are never moved by their plan (they could not apply it anyway).
export async function propose({ accountId }) {
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist: true });
  const { topology, windows, changes, settings } = state;
  const tz = safeZone(settings.tz);
  const now = Date.now();
  const vis = await visibility(changes);
  const input = asEngineChanges(changes).map((c) => (display(c, vis).visible ? c : { ...c, locked: true }));
  const plan = engine.proposeReslot({ topology, changes: input, windows, bufferMin: BUFFER_MIN, now });
  if (!plan.before || plan.before.collisions === null) throw new Error('This schedule is too large to plan within the time limit. Try again, or plan one window at a time by moving some changes first.');
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const keyName = (id) => { const c = byId[id]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const id = `plan-${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const moves = plan.moves.map((m) => {
    const d = display(byId[m.key], vis);
    const reason = m.reason.replace(/\b\d+\b/g, (x) => (byId[x] ? keyName(x) : x));
    return { id: m.key, kind: m.kind || 'outage', key: d.key, summary: d.summary, from: m.from, to: m.to, cis: m.cis, window: m.window, reason, resolves: m.resolves, fromLabel: range(m.from.start, m.from.end, tz), toLabel: range(m.to.start, m.to.end, tz) };
  });
  const stored = {
    id, createdAt: now, by: accountId || null, topologyVersion: settings.topologyVersion || 0, scheduleSig: scheduleSig(changes),
    moves, before: plan.before, after: plan.after,
    newExposures: plan.newExposures.map((e) => ({ changes: e.changes.map(keyName), services: e.services })),
    unsolved: plan.unsolved.length, unsolvedExposures: (plan.unsolvedExposures || []).length,
    truncated: !!plan.truncated, searchLimited: !!plan.searchLimited && (plan.untried || []).length > 0, untried: (plan.untried || []).length,
  };
  if (moves.length) await store.savePlan(stored);
  return { ...stored, by: undefined, scheduleSig: undefined, zone: zoneLabel(tz, moves.length ? moves[0].to.start : now) };
}

export async function apply({ accountId }, planId) {
  const plan = planId ? await store.getPlan(String(planId)) : null;
  const now = Date.now();
  // Expired keys can linger in storage before deletion: the plan's own time decides.
  if (!plan || !plan.createdAt || now - plan.createdAt > PLAN_TTL_MS) throw new Error('That plan has expired or does not exist. Propose a new re-slot.');
  if (!accountId || !plan.by || plan.by !== accountId) throw new Error('Only the person who proposed this plan can apply it.');
  const settings = await store.getSettings();
  if ((settings.topologyVersion || 0) !== plan.topologyVersion) throw new Error('The service map or the demo week changed since this plan was made. Propose a new re-slot.');
  const fresh = {};
  for (const m of plan.moves) {
    // eslint-disable-next-line no-await-in-loop
    const c = await store.getChange(m.id);
    if (!c || c.start !== m.from.start || c.end !== m.from.end || [...c.cis].sort().join(',') !== [...m.cis].sort().join(',')) throw new Error(`${m.key || 'A change'} changed since the plan was made. Propose a new re-slot.`);
    if (m.from.start <= now) throw new Error(`${m.key || 'A change'} has already started; it cannot be moved. Propose a new re-slot.`);
    if (m.to.start <= now) throw new Error(`${m.key || 'A change'} would move into the past. Propose a new re-slot.`);
    fresh[m.id] = c;
  }
  for (const m of plan.moves) {
    // eslint-disable-next-line no-await-in-loop
    await requireEdit(m.id);
  }
  if (!(await store.claim(`applied:${plan.id}`, { value: 2, unit: 'HOURS' }))) throw new Error('This plan was already applied.');
  // One lock for every plan: two plans applied at the same moment could each be safe alone and unsafe together. The
  // schedule is compared only once the lock is held.
  if (!(await store.claim('apply-lock', { value: 2, unit: 'MINUTES' }))) {
    await store.release(`applied:${plan.id}`);
    throw new Error('Another re-slot is being applied right now. Wait a moment, then propose again.');
  }
  // Any other change added, moved or removed since the proposal could make a move unsafe: re-plan instead.
  const latest = await store.listChanges();
  const merged = latest.filter((c) => !fresh[c.id]).concat(Object.values(fresh));
  if (scheduleSig(merged) !== plan.scheduleSig) {
    await store.release(`applied:${plan.id}`);
    await store.release('apply-lock');
    throw new Error('The change schedule changed since this plan was made. Propose a new re-slot.');
  }
  const tz = safeZone(settings.tz);
  const zone = zoneLabel(tz, plan.moves[0] ? plan.moves[0].to.start : now);
  try {
    await store.applyMoves(plan.moves.map((m) => ({ ...fresh[m.id], start: m.to.start, end: m.to.end })), plan.id);
  } catch (e) {
    await store.release(`applied:${plan.id}`);
    await store.release('apply-lock');
    throw new Error(`The moves could not be saved (${e.message}). Nothing was applied; try again.`);
  }
  await store.release('apply-lock');
  const applied = [];
  for (const m of plan.moves) {
    let commented = false;
    let projectKey = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      const [perm, facts] = await Promise.all([jira.myPermissions(['ADD_COMMENTS'], { issueId: m.id }), jira.visibleIssues([m.id], { asUserIdentity: false })]);
      projectKey = facts[m.id] && facts[m.id].projectKey;
      if (perm.ADD_COMMENTS) {
        // eslint-disable-next-line no-await-in-loop
        const nameIn = await publicNamer(latest, projectKey);
        const why = m.reason.replace(/[A-Z][A-Z0-9_]+-\d+|a work item you cannot see/g, (k) => {
          const c = latest.find((x) => x.key === k);
          return c ? nameIn(c.id) : 'a restricted change';
        });
        const who = accountId ? ['Applied by ', jira.mention(accountId), ' with Last Path.'] : ['Applied with Last Path.'];
        // eslint-disable-next-line no-await-in-loop
        await jira.addComment(m.id, [`Last Path re-slot: moved from ${fmt(m.from.start, tz)} to ${fmt(m.to.start, tz)} (${zone}, ${m.window}).`, `Why: ${why}`, who]);
        commented = true;
      }
    } catch (e) { console.warn('comment failed', e.message); }
    applied.push({ key: m.key, toLabel: m.toLabel, commented });
  }
  await syncQuietly();
  return { applied, zone };
}

// ---------------------------------------------------------------- setup (admin)
const memberLabel = (m) => {
  if (typeof m === 'string') return m.replace(/^(ci|grp):/, '');
  if (m && Array.isArray(m.all)) return m.all.map(memberLabel).join(' + ');
  if (m && Array.isArray(m.of)) return `(${m.k} of ${m.of.map(memberLabel).join(' | ')})`;
  return '?';
};
function setupView(topology, settings, windows, changeCount) {
  const tz = safeZone(settings.tz);
  const groups = (topology.groups || []).map((g) => ({ id: g.id, name: g.name, k: g.k, n: g.of.length, members: g.of.map(memberLabel), unconfirmed: !!g.unconfirmed }));
  const services = (topology.services || []).map((s) => ({ id: s.id, name: s.name, users: s.users || 0, costPerHour: s.costPerHour || 0 }));
  const spof = (topology.services || []).length ? engine.singlePointsOfFailure(topology).filter((s) => s.singlePoints.length) : [];
  return {
    settings: { seeded: !!settings.seeded, projectKey: settings.projectKey || null, tz, zone: zoneLabel(tz), issueType: settings.issueType || null, mapSource: settings.mapSource || (settings.seeded ? 'demo' : null) },
    groups, services, spof, ciCount: (topology.cis || []).length, changeCount,
    windows: (windows || []).map((w) => ({ name: w.name, type: w.type, when: range(w.start, w.end, tz) })),
  };
}
export { setupView };

export async function setup() {
  await requireAdmin();
  let state = await loadAll();
  state = await keepDemoFresh(state, { persist: true });
  return setupView(state.topology, state.settings, state.windows, state.changes.length);
}

export async function projects() {
  await requireAdmin();
  return jira.listProjects();
}

const demoDescription = (c) => [
  `Demo change created by Last Path. Configuration items: ${c.cis.join(', ')}.`,
  'Its planned window lives in the Last Path section in the sidebar of this work item (and in the issue property "last-path").',
];

// Load the demo. Work items are created in the chosen project after checking that the admin can create there; any
// item created by an interrupted earlier attempt is remembered by id and reused, never guessed from its title.
export async function seed({ projectKey, tz, confirmReplace }) {
  await requireAdmin();
  const settings = await store.getSettings();
  if (settings.seeded) return { alreadySeeded: true, projectKey: settings.projectKey, count: (settings.demoIds || []).length };
  if (!projectKey || !/^[A-Z][A-Z0-9_]{1,19}$/.test(projectKey)) throw new Error('Choose a project for the demo changes.');
  const topologyNow = await store.getTopology();
  if ((topologyNow.services || []).length && !confirmReplace) throw new Error('This site already has a service map. Loading the demo replaces it; confirm to continue.');
  let perm;
  try { perm = await jira.myPermissions(['CREATE_ISSUES', 'BROWSE_PROJECTS'], { projectKey }); } catch (e) { throw new Error(`Could not check your permissions: ${e.message}`); }
  if (!perm.CREATE_ISSUES || !perm.BROWSE_PROJECTS) throw new Error(`You need permission to create work items in ${projectKey}.`);
  if (!(await store.claim('seed-lock', { value: 10, unit: 'MINUTES' }))) throw new Error('The demo is already being loaded. Wait a moment and refresh.');
  try {
    const zone = safeZone(tz);
    const sat = nextSaturday(Date.now(), zone);
    const planned = demo.changes(sat.ms, localAtFor(sat.date, zone));
    // Items created by an earlier, interrupted attempt in this project (by ref), if they still exist.
    const pending = settings.pendingDemo && settings.pendingDemo.projectKey === projectKey ? settings.pendingDemo.byRef || {} : {};
    const stillThere = Object.keys(pending).length ? await jira.visibleIssues(Object.values(pending).map((x) => x.id), { asUserIdentity: false }) : {};
    const byRef = {};
    for (const [ref, it] of Object.entries(pending)) if (stillThere[it.id]) byRef[ref] = { id: it.id, key: stillThere[it.id].key };
    const missing = planned.filter((c) => !byRef[c.ref]);
    let issueType = settings.issueType || null;
    if (missing.length) {
      let created = null;
      let lastError = null;
      for (const candidate of (await jira.issueTypeCandidates(projectKey)).slice(0, 4)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          created = await jira.createIssues(projectKey, candidate.id, missing.map((c) => ({ summary: c.summary, description: demoDescription(c) })));
          issueType = candidate.untranslatedName || candidate.name;
          break;
        } catch (e) {
          lastError = e;
          if (e.created && e.created.length) {
            // Remember what was created (bulk create keeps input order) so the next attempt reuses it.
            e.created.forEach((it, i) => { if (missing[i]) byRef[missing[i].ref] = it; });
            // eslint-disable-next-line no-await-in-loop
            await store.setSettings({ ...settings, pendingDemo: { projectKey, byRef } });
            break;
          }
        }
      }
      if (!created) {
        if (lastError && lastError.created && lastError.created.length) {
          throw new Error(`Created ${lastError.created.length} of ${missing.length} demo work items (${lastError.message}). Click Load demo again to finish; nothing will be duplicated.`);
        }
        throw new Error(`Project ${projectKey} did not accept the demo work items (${lastError ? lastError.message : 'unknown reason'}). Choose another project: a team-managed software project or a Jira Service Management project works without extra fields.`);
      }
      missing.forEach((c, i) => { if (created[i]) byRef[c.ref] = created[i]; });
    }
    const changes = planned.filter((c) => byRef[c.ref]).map((c) => ({ id: String(byRef[c.ref].id), key: byRef[c.ref].key, ref: c.ref, summary: c.summary, start: c.start, end: c.end, cis: c.cis, demo: true, weekOf: sat.ms }));
    if (changes.length !== planned.length) throw new Error(`Created ${changes.length} of ${planned.length} demo changes. Click Load demo again to finish; nothing will be duplicated.`);
    await store.setTopology(demo.topology());
    await store.setWindows(demo.windows(sat.ms, localAtFor(sat.date, zone)).map((w) => ({ ...w, weekOf: sat.ms })));
    await store.putChanges(changes);
    const { pendingDemo, ...rest } = settings;
    await store.setSettings({ ...rest, seeded: true, mapSource: 'demo', projectKey, tz: zone, saturday: sat.ms, seededAt: Date.now(), demoIds: changes.map((c) => c.id), demoRefs: Object.fromEntries(changes.map((c) => [c.ref, c.id])), issueType, topologyVersion: (settings.topologyVersion || 0) + 1 });
    await syncQuietly({ topology: demo.topology(), changes });
    return { alreadySeeded: false, projectKey, count: changes.length, issueType, adopted: planned.length - missing.length };
  } finally {
    await store.release('seed-lock');
  }
}

// Put the demo back to its starting state: original redundancy, original planned times (next weekend once this one
// is close or past), every demo change tracked again (if its work item still exists), and only those: changes you
// added are untracked (their work items are untouched, their Last Path property removed).
export async function resetDemo() {
  await requireAdmin();
  const settings = await store.getSettings();
  if (!settings.seeded) throw new Error('Load the demo first.');
  const zone = safeZone(settings.tz);
  const now = Date.now();
  const sat = settings.saturday && settings.saturday - now > 12 * HOUR ? satOf(settings.saturday, zone) : nextSaturday(now, zone);
  const planned = demo.changes(sat.ms, localAtFor(sat.date, zone));
  const current = await store.listChanges();
  const refs = { ...(settings.demoRefs || {}) };
  for (const c of current) if (c.demo && c.ref && !refs[c.ref]) refs[c.ref] = c.id;
  let exists;
  try { exists = await jira.visibleIssues(Object.values(refs), { asUserIdentity: false }); } catch (e) {
    throw new Error(`Jira did not answer while checking the demo work items (${e.message}). Nothing was changed; try again.`);
  }
  const changes = planned.filter((p) => refs[p.ref] && exists[refs[p.ref]]).map((p) => {
    const idd = String(refs[p.ref]);
    return { id: idd, key: exists[idd].key, ref: p.ref, summary: p.summary, start: p.start, end: p.end, cis: p.cis, demo: true, weekOf: sat.ms };
  });
  const keep = new Set(changes.map((c) => c.id));
  const extra = current.filter((c) => !keep.has(c.id));
  await store.deleteChanges(extra.map((c) => c.id));
  await store.deleteVerdicts(extra.map((c) => c.id)).catch(() => null);
  await store.putChanges(changes);
  await store.setTopology(demo.topology());
  const windows = demo.windows(sat.ms, localAtFor(sat.date, zone)).map((w) => ({ ...w, weekOf: sat.ms }));
  await store.setWindows(windows);
  const next = { ...settings, mapSource: 'demo', saturday: sat.ms, demoRefs: Object.fromEntries(changes.map((c) => [c.ref, c.id])), demoIds: changes.map((c) => c.id), topologyVersion: (settings.topologyVersion || 0) + 1 };
  await store.setSettings(next);
  await throttled(extra, (c) => jira.deletePlannedProperty(c.id).catch(() => null));
  await syncQuietly({ topology: demo.topology(), changes });
  const missingDemo = planned.length - changes.length;
  return { ...setupView(demo.topology(), next, windows, changes.length), untracked: extra.filter((c) => !c.demo).length, missingDemo };
}

// Remove the demo: untrack everything and clear the service map; optionally delete the demo work items (as the user,
// so Jira applies the user's own delete permission). The Last Path property is removed from every other work item.
export async function removeDemo({ deleteIssues }) {
  await requireAdmin();
  const settings = await store.getSettings();
  const current = await store.listChanges();
  await store.deleteChanges(current.map((c) => c.id));
  const verdicts = await store.listVerdicts().catch(() => ({}));
  await store.deleteVerdicts([...new Set([...current.map((c) => c.id), ...Object.keys(verdicts)])]).catch(() => null);
  const demoIds = new Set((settings.demoIds || []).map(String));
  let deleted = 0;
  let notDeleted = 0;
  const keepProperty = [];
  for (const c of current) {
    if (deleteIssues && c.demo && demoIds.has(c.id)) {
      // eslint-disable-next-line no-await-in-loop
      try { await jira.deleteIssue(c.id); deleted += 1; } catch (e) { notDeleted += 1; keepProperty.push(c); console.warn('delete failed', e.message); }
    } else keepProperty.push(c);
  }
  await throttled(keepProperty, (c) => jira.deletePlannedProperty(c.id).catch(() => null));
  await store.setMissing([]).catch(() => null);
  await store.clearTopology();
  await store.clearWindows();
  await store.setSettings({ bufferMin: BUFFER_MIN, tz: settings.tz || 'UTC', topologyVersion: (settings.topologyVersion || 0) + 1 });
  return { untracked: current.length, deleted, notDeleted };
}

export async function setGroupK(groupId, k) {
  await requireAdmin();
  const topology = await store.getTopology();
  const g = (topology.groups || []).find((x) => x.id === groupId);
  if (!g) throw new Error('Unknown redundancy group.');
  const kk = Number(k);
  if (!Number.isInteger(kk) || kk < 1 || kk > g.of.length) throw new Error(`Choose between 1 and ${g.of.length}.`);
  g.k = kk;
  delete g.unconfirmed;
  await store.setTopology(topology);
  const settings = await store.getSettings();
  const next = { ...settings, topologyVersion: (settings.topologyVersion || 0) + 1 };
  await store.setSettings(next);
  const [windows, changes] = await Promise.all([store.getWindows(), store.listChanges()]);
  await syncQuietly({ topology, changes });
  return setupView(topology, next, windows, changes.length);
}

// Untrack the tracked changes whose work item Last Path can no longer read (deleted in Jira, or hidden from the app by
// issue security). Admin only, on purpose: an item hidden from the app is not necessarily gone.
export async function untrackMissing() {
  await requireAdmin();
  const changes = await store.listChanges();
  let seen;
  try { seen = await jira.visibleIssues(changes.map((c) => c.id), { asUserIdentity: false }); } catch (e) {
    throw new Error(`Jira did not answer (${e.message}). Nothing was changed; try again.`);
  }
  const missing = changes.filter((c) => !seen[c.id]).map((c) => c.id);
  if (missing.length) {
    await store.deleteChanges(missing);
    await store.deleteVerdicts(missing).catch(() => null);
  }
  await store.setMissing([]);
  await syncQuietly();
  return { untracked: missing.length };
}

// ---------------------------------------------------------------- text for the Rovo agent and MCP tools
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
const quote = (s) => `"${String(s || '').replace(/["\n\r]/g, ' ').slice(0, 80)}"`;
const name = (x) => (x.key ? `${x.key} ${quote(x.summary)}` : 'a work item you cannot see');
const cutText = (items) => `every working path is cut (${items.join(' and ')} down)`;
const altText = (ev) => {
  const per = ev.services.filter((s) => s.alternatives && s.alternatives.length > 1);
  if (per.length) return per.map((s) => ` For ${s.name}, any of these is enough: ${s.alternatives.map((a) => a.join(' + ')).join('; ')}.`).join('');
  return ev.alternatives.length > 1 ? ` Any of these combinations is enough: ${ev.alternatives.map((a) => a.join(' + ')).join('; ')}.` : '';
};

export async function collisionsText(scope) {
  const b = await board({ persist: false });
  if (b.empty) return 'No changes are tracked yet. A Jira administrator can load the demo from Jira settings > Apps > Last Path setup (left menu).';
  const want = String(scope || '').trim().toLowerCase();
  const matched = want ? b.windows.filter((w) => w.name.toLowerCase().includes(want) || w.label.toLowerCase().includes(want)) : [];
  const windows = matched.length ? matched : b.windows;
  const lines = [];
  if (want && !matched.length) lines.push(`No window matches "${String(scope).slice(0, 40)}"; showing all windows.`);
  if (b.visibilityFailed) lines.push('Jira could not confirm which work items this person can see, so no work item is named.');
  if (matched.length) {
    const sum = (f) => matched.reduce((a, w) => a + f(w), 0);
    lines.push(`Times are ${b.zone}; verdicts include a ${b.bufferMin}-minute rollback buffer after each change. In ${matched.map((w) => w.name).join(' and ')}: ${sum((w) => w.changes)} tracked change(s); a plain change calendar shows ${sum((w) => w.naive)} overlap warning(s) between changes on the same service; Last Path finds ${sum((w) => w.collisions.length)} real outage(s) (about ${money(sum((w) => w.collisions.reduce((a, c) => a + c.costAtRisk, 0)))} at risk), ${sum((w) => w.exposures.length)} case(s) with no redundancy left and ${sum((w) => w.alone.length)} planned single-change outage(s).`);
  } else {
    lines.push(`Times are ${b.zone}; verdicts include a ${b.bufferMin}-minute rollback buffer after each change. ${b.totals.changes} upcoming tracked changes. A plain change calendar shows ${b.totals.naive} overlap warnings between changes on the same service; Last Path finds ${b.totals.collisions} real outage(s) (about ${money(b.totals.costAtRisk)} at risk), ${b.totals.exposures} case(s) with no redundancy left and ${b.totals.alone} planned single-change outage(s).`);
  }
  for (const w of windows) {
    if (!w.collisions.length && !w.exposures.length && !w.alone.length) continue;
    lines.push(`\n${w.label}:`);
    for (const c of w.collisions) {
      lines.push(`- OUTAGE: ${c.changes.map(name).join(' + ')} together take down ${c.services.map((s) => `${s.name} (${s.minutes} min)`).join(', ')} ${c.when}; about ${money(c.costAtRisk)} at risk; ${cutText(c.lastPath)}.${altText(c)}${c.alternativesComplete ? '' : ' Other combinations may also be enough.'}${(c.runUps || []).length ? ` Just before and after it, ${c.runUps.map((r) => `${r.changes.join(' + ')} leave ${r.services.map((s) => `${s.name} with no spare for ${s.minutes} min`).join(', ')}`).join('; ')}.` : ''}`);
    }
    for (const e of w.exposures) lines.push(`- NO REDUNDANCY LEFT (still up): ${e.changes.map(name).join(' + ')} leave ${e.services.map((s) => s.name).join(', ')} with no spare: everything depends on ${e.singlePoints.join(', ')} ${e.when}.`);
    for (const a of w.alone) lines.push(`- PLANNED OUTAGE (single change): ${name(a.changes[0])} takes ${a.services.map((s) => s.name).join(', ')} down by itself ${a.when}.`);
  }
  if (b.facts && b.facts.length) {
    lines.push(`\nFacts to verify before the CAB (assumptions in the service map that would change these verdicts${matched.length ? '; they cover the whole schedule, not only this window' : ''}):`);
    for (const f of b.facts) lines.push(`- ${f.sentence}`);
  }
  if (!matched.length) lines.push(`\n${b.totals.safe} upcoming change(s) are safe as scheduled.`);
  if (b.hiddenCount) lines.push(`${b.hiddenCount} tracked change(s) are in work items this person cannot see and are not named.`);
  return lines.join('\n');
}

export async function changeText(issueKey) {
  const notFound = `I could not find ${issueKey} among the work items you can see.`;
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); } catch (e) { return notFound; }
  const v = await issueView({ issueId: basics.id, issueKey: basics.key });
  if (!v.tracked) return `${basics.key} is not in the Last Path change schedule. Open it and use the Last Path section in its sidebar to add its window and configuration items.`;
  const lines = [`${basics.key} ${quote(basics.summary)} takes down ${v.change.cis.join(', ')} ${v.change.when} (${v.zone}). Services that depend on it: ${v.servicesTouched.join(', ') || 'none'}.`];
  if (v.visibilityFailed) lines.push('Jira could not confirm which other work items this person can see, so they are not named.');
  if (v.change.unknownCis.length) lines.push(`Not in the current service map, so not checked: ${v.change.unknownCis.join(', ')}.`);
  lines.push(v.aloneVerdict.safe ? 'On its own it is safe: every affected service keeps a working path.' : `On its own it takes down ${v.aloneVerdict.services.join(', ')} (a planned outage).`);
  for (const c of v.collisions) lines.push(`Together with ${c.changes.filter((x) => x.key !== basics.key).map(name).join(' + ')} it takes down ${c.services.map((s) => s.name).join(', ')} ${c.when}: ${cutText(c.lastPath)}.`);
  for (const e of v.exposures) lines.push(`Together with ${e.changes.filter((x) => x.key !== basics.key).map(name).join(' + ')} it leaves ${e.services.map((s) => s.name).join(', ')} with no spare (everything depends on ${e.singlePoints.join(', ')}) ${e.when}.`);
  if (!v.collisions.length && !v.exposures.length) lines.push('It does not combine with any other scheduled change into an outage or a loss of redundancy.');
  return lines.join('\n');
}

export async function proposeText(ctx) {
  const p = await propose(ctx);
  const limits = [];
  if (p.truncated) limits.push('the search stopped at its 15-second limit on this busy schedule; apply these moves and plan again to continue');
  if (p.searchLimited) limits.push(`${p.untried} case(s) were not fully searched (too many candidate slots)`);
  if (p.unsolved) limits.push(`${p.unsolved} outage(s) have no allowed move inside the maintenance windows and need a decision at the CAB`);
  if (!p.moves.length) return `No re-slot was found (${p.before.collisions} outage(s), ${p.before.exposures} case(s) with no redundancy left).${limits.length ? ` Note: ${limits.join('; ')}.` : ''}`;
  const lines = [`Plan ${p.id}: ${p.moves.length} move(s) take outages from ${p.before.collisions} to ${p.after.collisions} (${money(p.before.costAtRisk)} at risk before, ${money(p.after.costAtRisk)} after) and cases with no redundancy left from ${p.before.exposures} to ${p.after.exposures}. Times ${p.zone}.`];
  for (const m of p.moves) lines.push(`- ${m.kind === 'redundancy' ? 'Optional, restores redundancy' : 'Removes an outage'}: move ${m.key ? `${m.key} ${quote(m.summary)}` : 'a work item you cannot see'} from ${m.fromLabel} to ${m.toLabel} (${m.window}). ${m.reason}`);
  if (p.newExposures.length) lines.push(`After these moves, ${p.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no redundancy left`).join('; ')}.`);
  if (limits.length) lines.push(`Note: ${limits.join('; ')}.`);
  lines.push('Nothing has changed yet. The plan is kept for one hour and only the person who asked for it can apply it.');
  return lines.join('\n');
}

export async function applyText(ctx, planId) {
  const r = await apply(ctx, planId);
  const ok = r.applied.filter((a) => a.commented).length;
  return `Applied ${r.applied.length} move(s) (${r.zone}): ${r.applied.map((a) => `${a.key || 'a work item you cannot see'} now ${a.toLabel}${a.commented ? '' : ' (no comment added)'}`).join('; ')}. ${ok} work item(s) got a comment explaining why.`;
}

// ---------------------------------------------------------------- verdicts on the work items
// Writes each change's verdict into its `last-path` issue property (indexed for JQL: lastPathVerdict, lastPathStart,
// lastPathServices). The signature of what was last written lives under vrd:<id>, apart from the change record, and is
// stored only after the property write succeeds. At most SYNC_MAX_WRITES writes per call; the rest follow on the next.
const VERDICT = { red: 'outage', amber: 'no-redundancy', planned: 'planned-outage', green: 'safe' };
export async function syncVerdicts(preloaded, { override = null, removedId = null } = {}) {
  const base = preloaded || await loadAll();
  let changes = base.changes.filter((c) => c.id !== removedId && (!override || c.id !== override.id));
  if (override) changes = [...changes, override];
  const known = await store.listVerdicts();
  const tracked = new Set(changes.map((c) => c.id));
  let stale = Object.keys(known).filter((id) => !tracked.has(id) && id !== removedId);
  // The change list is eventually consistent: confirm with a direct read before treating a verdict as stale.
  if (stale.length) {
    const still = await Promise.all(stale.slice(0, SYNC_MAX_WRITES).map((id) => store.getChange(id).catch(() => null)));
    stale = stale.slice(0, SYNC_MAX_WRITES).filter((id, i) => !still[i]);
  }
  if (stale.length) {
    await Promise.all(stale.slice(0, SYNC_MAX_WRITES).map((id) => jira.deletePlannedProperty(id).catch(() => null)));
    await store.deleteVerdicts(stale.slice(0, SYNC_MAX_WRITES)).catch(() => null);
  }
  if (!changes.length) return 0;
  const res = engine.analyze({ topology: base.topology, changes: asEngineChanges(changes), bufferMin: BUFFER_MIN, now: Date.now() });
  const events = [...res.collisions, ...res.exposures, ...res.alone].filter((e) => !e.past);
  const updates = [];
  for (const c of changes) {
    const pc = res.perChange[c.id] || { status: 'green' };
    const verdict = VERDICT[pc.status] || 'safe';
    const services = [...new Set(events.filter((e) => e.changes.includes(c.id)).flatMap((e) => e.services.map((s) => s.name)))];
    const value = {
      start: c.start, end: c.end, cis: c.cis, verdict,
      startIso: new Date(c.start).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      services: services.join(', '),
    };
    const sig = JSON.stringify(value);
    if (!known[c.id] || known[c.id].sig !== sig) updates.push({ c, value, sig, verdict });
  }
  const batch = updates.slice(0, SYNC_MAX_WRITES);
  for (let i = 0; i < batch.length; i += 5) {
    // Five at a time with a short pause: free sites allow about 12 property writes a second.
    // eslint-disable-next-line no-await-in-loop
    if (i) await new Promise((r) => { setTimeout(r, 450); });
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(batch.slice(i, i + 5).map(async (u) => {
      try {
        await jira.setPlannedProperty(u.c.id, u.value);
        await store.putVerdict(u.c.id, { sig: u.sig, verdict: u.verdict });
      } catch (e) { console.warn('verdict write failed', e.message); }
    }));
  }
  return batch.length;
}
export async function syncQuietly(preloaded, opts) { try { return await syncVerdicts(preloaded, opts); } catch (e) { console.warn('sync failed', e.message); return 0; } }

// Shared with features.js
export { loadAll, keepDemoFresh, visibility, display, publicNamer, decorateEvent, diagramsFor, bucketOf, asEngineChanges, requireAdmin, requireEdit, range, safeZone, zoneLabel, localParts, BUFFER_MIN };
