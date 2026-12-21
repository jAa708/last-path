// A visit compares the whole live schedule, independent of clipping, card
// budgets or permissions. Only the last step turns ids into today's Jira
// keys. No previous key, summary, permission or rendered text is stored.
import { changeEnd } from '../engine/index.js';
import { fmt, fmtTime, localDayDiff, localParts, offsetLabel, plural, range, safeZone } from './time.js';
import { trendPoint } from './trend.js';
import * as store from './store.js';

const DAYS_60 = 60 * 86400000;
const SNAPSHOT_BYTES = 192 * 1024;
const MAX_ITEMS = 8;
const signedIn = (id) => typeof id === 'string' && !!id;
const current = (seen, now) => seen && now < seen.at + DAYS_60;
const slot = (c) => [c.id, c.start, c.end, changeEnd(c)];
const priority = { outage: 0, 'no-spare': 1, planned: 2 };
const identity = ([kind, services, ids]) => JSON.stringify([priority[kind], services, ids]);
const knownThrough = (seen) => seen.findings.length ? identity(seen.findings.at(-1)) : '';

// Use the engine's original participant set even if a hand-off crosses
// windows. A run-up counts separately only where the board promoted it.
function findings(result, exposureIds) {
  const entries = new Map();
  if (!result) return entries;
  const add = (kind, event) => {
    if (event.past) return;
    const row = [kind, event.services.map((s) => s.id).sort(), [...event.changes].sort(), event.end];
    entries.set(identity(row), { row, event });
  };
  for (const e of result.collisions) add('outage', e);
  const ordinary = new Set();
  for (const e of result.exposures) {
    if (!e.past) ordinary.add(e.id);
    add('no-spare', e);
  }
  for (const e of result.runUps) {
    const id = e.id.replace(/^runup:/, 'exposure:');
    if (exposureIds.has(id) && !ordinary.has(id)) add('no-spare', e);
  }
  for (const e of result.alone) add('planned', e);
  return entries;
}

// Retain every schedule slot (the site limit is 1,000). In a very dense
// map compare only the known prefix of finding identities. Never announce
// the omitted tail again on every reload, or claim that it was cleared.
function compact(snapshot) {
  const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (!snapshot.limited && bytes(snapshot) <= SNAPSHOT_BYTES) return snapshot;
  const reduced = { ...snapshot, limited: true, findings: [] };
  let size = bytes(reduced);
  const rows = snapshot.findings.map((row) => [identity(row), row]);
  rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [, row] of rows) {
    size += bytes(row) + 1;
    if (size > SNAPSHOT_BYTES) break;
    reduced.findings.push(row);
  }
  return reduced;
}
function capture(state, entries, at) {
  return compact({ at, revision: state.revision, changes: state.changes.filter((c) => changeEnd(c) > at).map(slot),
    findings: [...entries.values()].map(({ row }) => row) });
}

const list = (values) => values.length < 2 ? values.join('') : values.slice(0, -1).join(', ') + ' and ' + values.at(-1);
function participants(ids, vis) {
  const visible = ids.map((id) => vis.map[id]?.key).filter(Boolean);
  const keys = visible.slice(0, 5);
  const names = [...keys];
  if (visible.length > keys.length) names.push(`${visible.length - keys.length} more`);
  const hidden = ids.length - visible.length;
  if (hidden) names.push(`${hidden} you cannot see`);
  return { keys, names: list(names) };
}
const shortTime = (at, tz) => localParts(at, tz).wd + ' ' + fmtTime(at, tz);
function movement(key, start, end, old, tz) {
  const endOnly = start === old[1];
  const from = endOnly ? old[2] : old[1];
  const to = endOnly ? end : start;
  const stamp = Math.abs(localDayDiff(from, to, tz)) >= 7 ? fmt : shortTime;
  const offsets = offsetLabel(from, tz) !== offsetLabel(to, tz);
  const time = (ms) => stamp(ms, tz) + (offsets ? ' UTC' + offsetLabel(ms, tz) : '');
  return `${key}${endOnly ? "'s end time" : ''} moved from ${time(from)} to ${time(to)}.`;
}

function findingText([kind, services, ids], event, names, serviceNames, tz) {
  const labels = services.slice(0, 4).map((id) => serviceNames.get(id)?.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '') || 'a service');
  if (services.length > labels.length) labels.push(`${services.length - labels.length} more`);
  const affected = list(labels);
  if (!event) {
    // A different combination may still take the same service down.
    // Resolve just this warning, without declaring the service safe.
    const risk = kind === 'outage' ? 'outage warning' : 'warning about no spare';
    return `Cleared: the ${risk} for ${affected} involving ${names} no longer applies.`;
  }
  const when = range(event.start, event.end, tz);
  if (kind === 'planned') return `New planned outage: ${names} takes ${affected} down (${when}).`;
  if (kind === 'no-spare') return `No spare left for ${affected} during ${names} (${when}).`;
  const action = event.unfixed || event.rollingAlternatives || event.rollingFallback || !event.alternativesComplete || event.alternatives.length > 1
    ? 'could take' : ids.length > 1 ? 'together take' : 'takes';
  return `New outage: ${names} ${action} ${affected} down (${when}).`;
}

function difference(seen, state, entries, vis, now) {
  const tz = safeZone(state.settings.tz);
  const items = [];
  let more = 0;
  const add = (type, keys, sentence) => {
    if (items.length < MAX_ITEMS) items.push({ type, text: sentence(), keys });
    else more++;
  };
  const services = new Map(state.topology.services.map((s) => [s.id, s.name || s.id]));
  const past = new Map(seen.findings.map((row) => [identity(row), row]));
  const lastKnown = seen.limited && knownThrough(seen);
  const finding = (type, row, event) => {
    const { keys, names } = participants(row[2], vis);
    if (!keys.length) return;
    add(type, keys, () => findingText(row, event, names, services, tz));
  };
  // Put decisions still needed first, then resolutions and schedule edits.
  for (const [id, { row, event }] of entries) {
    if (!past.has(id) && (!seen.limited || id <= lastKnown)) finding('new-' + row[0], row, event);
  }
  // A lost spare that turned into an outage got worse: the new outage says so.
  const gotWorse = ([kind, services, ids]) => kind === 'no-spare' && [...entries].some(([id, { row }]) => row[0] === 'outage' && !past.has(id)
    && ids.every((c) => row[2].includes(c)) && services.every((s) => row[1].includes(s)));
  for (const kind of ['outage', 'no-spare']) {
    for (const [id, row] of past) {
      if (row[0] === kind && row[3] > now && !entries.has(id) && !gotWorse(row)) finding('cleared-' + kind, row);
    }
  }
  const previous = new Map(seen.changes.map((row) => [row[0], row]));
  const added = [];
  for (const c of state.changes) {
    const old = previous.get(c.id);
    previous.delete(c.id);
    if (changeEnd(c) <= now) continue;
    if (!old) added.push(c.id);
    else if (c.start !== old[1] || c.end !== old[2]) {
      const key = vis.map[c.id]?.key;
      if (key) add('moved', [key], () => movement(key, c.start, c.end, old, tz));
    }
  }
  if (added.length) {
    const { keys, names } = participants(added, vis);
    add('added', keys, () => `${plural(added.length, 'change')} added to the schedule${keys.length ? ': ' + names : ''}.`);
  }
  // Jira's existing bulk read cannot verify an item no longer tracked.
  // Only the count is safe, and a finished job (including rollback) ages
  // out naturally even when housekeeping has already removed its row.
  const removed = [...previous.values()].filter((row) => row[3] > now).length;
  if (removed) add('removed', [], () => `${plural(removed, 'change')} removed from the schedule.`);
  if (!items.length) return null;
  if (more) items.at(-1).text = items.at(-1).text.replace(/\.$/, '') + ` … and ${more} more.`;
  return { at: seen.at, label: shortTime(seen.at, tz), items };
}

// Start alongside the board's existing Jira reads. An unavailable store
// is different from a first visit: never replace a baseline on a read error.
export function readSeen({ seenEpoch }, accountId) {
  if (!signedIn(accountId)) return null;
  return store.getSeen(seenEpoch, accountId).then((seen) => ({ seen }), () => null);
}

export async function boardNews(read, accountId, state, vis, now, result, exposureIds) {
  const loaded = await read;
  if (!loaded || vis.failed || state.rolling || state.settings.pendingDemo || state.settings.removal) return null;
  const { seen } = loaded;
  if (seen?.revision > state.revision) return null;
  const entries = findings(result, exposureIds);
  if (current(seen, now)) return difference(seen, state, entries, vis, now);
  // Concurrent first visits use create-only writes. KVS may also return
  // an expired key until asynchronous deletion finishes.
  await store.saveSeen(state.seenEpoch, accountId, capture(state, entries, now), { first: !seen })
    .catch(() => console.warn('Could not initialize the board snapshot.'));
  return null;
}

// The client supplies only a revision. Rebuild from server state outside
// the writer, then fence the actual acknowledgement against every edit.
export async function markSeen(accountId, revision, analyze) {
  const skipped = { marked: false };
  if (!signedIn(accountId) || !Number.isSafeInteger(revision)) return skipped;
  const state = await store.readState();
  if (state.revision !== revision || state.rolling || state.settings.pendingDemo || state.settings.removal) return skipped;
  const now = Date.now();
  const { effective, result, exposureIds } = analyze(state, now);
  const snapshot = capture(effective, findings(result, exposureIds), now);
  return store.withWriter(async () => {
    if (await store.getRevision() !== revision) return skipped;
    await store.saveSeen(state.seenEpoch, accountId, snapshot);
    return { marked: true };
  }, { maintenance: true });
}

// Apply may solve one risk and expose another even among the changes
// left in place. Apply just that delta to the reader's previous baseline.
// Unrelated pending edits and the time of the last actual visit survive.
async function acknowledgeMoves(state, { accountId, moves, before, after }) {
  if (!signedIn(accountId)) return;
  const { revision } = state;
  const seen = await store.getSeen(state.seenEpoch, accountId);
  if (!current(seen, Date.now()) || seen.revision >= revision) return;
  const byId = new Map(state.changes.map((c) => [c.id, c]));
  const rows = new Map(seen.changes.map((row) => [row[0], row]));
  for (const m of moves) {
    const row = byId.get(m.id);
    if (row) rows.set(m.id, slot({ ...row, ...m.to }));
  }
  // Over many partial acknowledgements the set of scheduled ids can
  // turn over completely. Retain current rows ahead of anonymous removals.
  if (rows.size > store.MAX_CHANGES) {
    for (const id of rows.keys()) {
      if (!byId.has(id)) rows.delete(id);
      if (rows.size <= store.MAX_CHANGES) break;
    }
  }
  const events = new Map(seen.findings.map((row) => [identity(row), row]));
  const old = findings(before.result, before.exposureIds);
  const next = findings(after.result, after.exposureIds);
  for (const id of old.keys()) if (!next.has(id)) events.delete(id);
  const lastKnown = seen.limited && knownThrough(seen);
  for (const [id, { row }] of next) {
    if (seen.limited && id > lastKnown) continue;
    if (!old.has(id) || events.has(id)) events.set(id, row);
  }
  const updated = { ...seen, revision, changes: [...rows.values()], findings: [...events.values()] };
  // A partial acknowledgement must not renew unrelated unread data.
  const remaining = Math.ceil((seen.at + DAYS_60 - Date.now()) / 1000);
  if (remaining > 0) await store.saveSeen(state.seenEpoch, accountId, compact(updated), { remainingSeconds: remaining });
}

// Serialize the two read-modify-write operations with markSeen, schedule
// commits and demo resets. Only a confirmed final schedule gets a point.
// A failed private write must not discard a valid site observation.
export async function recordObservation(state, reading, now, applied) {
  const point = reading && trendPoint({ ...reading.result.totals, exposures: reading.exposureIds.size }, state.settings.tz, now);
  await store.withWriter(async () => {
    if (applied) {
      await acknowledgeMoves(state, applied)
        .catch(() => console.warn('Could not update the board snapshot after Apply.'));
    }
    if (point) await store.recordTrend(state.revision, point);
  }, { maintenance: true, wait: !!applied });
}
