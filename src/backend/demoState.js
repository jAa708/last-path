// Demo lifecycle and scheduled maintenance. Jira and KVS cannot share a transaction. Record the intent and
// progress of each cross-system operation before the next irreversible step, and resume by stable issue id.
import { randomUUID } from 'node:crypto';
import * as demo from '../engine/demo.js';
import * as jira from './jira.js';
import * as store from './store.js';
import { requireAdmin, setupView, syncQuietly } from './service.js';
import { localAtFor, localDayDiff, nextSaturday, plural, safeZone, satOf, shiftLocal } from './time.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MAX_CHANGES = 250;
const KEEP_PAST_DAYS = 14;
const pause = () => new Promise((resolve) => { setTimeout(resolve, 450); });
const unique = (ids) => [...new Set(ids.map(String))];
const demoRows = (sat, tz) => demo.changes(sat.ms, localAtFor(sat.date, tz));
const demoWindows = (sat, tz) => demo.windows(sat.ms, localAtFor(sat.date, tz)).map((w) => ({ ...w, weekOf: sat.ms }));
const tracked = (row, item, sat) => ({ ...row, id: String(item.id), key: item.key, demo: true, weekOf: sat.ms });
const demoDescription = (c) => [
  `Demo change created by Last Path. Configuration items: ${c.cis.join(', ')}.`,
  'Its planned window lives in the Outage check section (Last Path) in the sidebar of this work item.',
];

// Week rollover -------------------------------------------------------------
// Windows are local opening and closing times. Work has an elapsed duration, including on a DST transition.
// weekOf also lets us recover old installations interrupted halfway through a previous version's rollover.
function futureWeek(state) {
  const s = state.settings;
  if (!(s.seeded || s.autoWindows) || !s.saturday || s.pendingDemo || s.removal || s.resetting) return state;
  const due = Date.now() + 12 * HOUR;
  if (s.saturday > due) return state;
  const tz = safeZone(s.tz);
  const weeks = Math.max(1, Math.ceil((due - s.saturday) / (7 * DAY)));
  let target = shiftLocal(s.saturday, 7 * weeks, tz);
  if (target <= due) target = shiftLocal(target, 7, tz);
  function move(row, keepDuration) {
    const days = localDayDiff(row.weekOf || s.saturday, target, tz);
    if (!days) return { ...row, weekOf: target };
    const start = shiftLocal(row.start, days, tz);
    const end = keepDuration ? start + (row.end - row.start) : shiftLocal(row.end, days, tz);
    return { ...row, start, end, weekOf: target };
  }
  return {
    ...state,
    changes: state.changes.map((c) => c.demo ? move(c, true) : c).sort((a, b) => a.start - b.start),
    windows: state.windows.map((w) => move(w, false)),
    settings: { ...s, saturday: target, topologyVersion: (s.topologyVersion || 0) + 1 },
  };
}

export async function keepDemoFresh(state, { persist = true, deferSync = false } = {}) {
  const future = futureWeek(state);
  if (!persist || (future === state && !state.rolling)) return future;
  const deadline = Date.now() + 12_000;
  const result = await store.withWriter(async () => {
    const latest = await store.readState();
    const shifted = futureWeek(latest);
    if (shifted === latest && !latest.rolling) return { state: latest };
    await store.rollWeek(shifted);
    return { state: await store.readState(), changed: true };
  }, { maintenance: true, wait: false });
  // A concurrent rollover is still writing its batch. Show the same target week without writing a second time.
  if (!result) return { ...future, rolling: true };
  // Only the board resolver has a mandatory post-render maintenance call. All other rollover entry points
  // publish here. Unchanged receipts still identify pending work if the browser closes before maintenance.
  if (result.changed && !deferSync) {
    const priorityIds = result.state.changes.filter((c) => c.demo).map((c) => c.id);
    await syncQuietly(undefined, { deadline, priorityIds });
  }
  return result.state;
}

// Property cleanup ----------------------------------------------------------
export const markCleanup = store.queueCleanup;

// Older installations may have stale verdicts without queue entries. Do not let a block of permanently
// unreadable issues monopolise the next run, or move queued items backwards on every sync.
export async function markStale(ids, limit = 40, deadline = Date.now() + 6000) {
  const pending = new Set(await store.pendingCleanup(deadline));
  if (Date.now() + 500 < deadline) await markCleanup(ids.filter((id) => !pending.has(id)).slice(0, limit));
}

// The caller owns the writer. A stale cleanup page must never delete a newly tracked item's property.
// Read errors leave the marker intact. Drop the cache only after Jira confirms deletion or property absence.
async function cleanupBatch(ids, deadline) {
  const removed = [];
  const retracked = [];
  const failed = [];
  await Promise.all(ids.map(async (id) => {
    try {
      if (await store.getChange(id)) { retracked.push(id); return; }
      await jira.deletePlannedProperty(id, deadline);
      removed.push(id);
    } catch { failed.push(id); }
  }));
  await store.deleteVerdicts(removed);
  await store.finishCleanup([...removed, ...retracked]);
  // Put unavailable items at the end of the queue so other removals can make progress.
  await markCleanup(failed);
  return failed;
}

// Called by the mirror after the board renders, and after writes. Limit the number of attempts as well as
// elapsed time. Five DELETEs per 450 ms is below the default free-site rate before network latency.
// https://developer.atlassian.com/cloud/jira/platform/rate-limiting/#burst-api-rate-limit-thresholds
export async function cleanupProperties({ deadline = Date.now() + 6000, limit = 40, queue, onBatch } = {}) {
  const pending = queue ?? await store.pendingCleanup(deadline);
  let left = pending.length;
  for (let i = 0; i < Math.min(pending.length, limit); i += 5) {
    if (Date.now() + (i ? 950 : 500) >= deadline) break;
    if (i) await pause();
    const batch = pending.slice(i, Math.min(i + 5, limit));
    const failed = await store.withWriter(() => cleanupBatch(batch, deadline), { wait: false, maintenance: true });
    if (!failed) break;
    left -= batch.length - failed.length;
    onBatch?.(left, failed.length);
  }
  return left;
}

// The board never drains the property queue. Expiration is cheap KVS work in bounded groups. When the
// budget runs out, skip expired entries in the response and let the next load continue immediately.
export async function housekeeping(state) {
  if (state.rolling || state.settings.removal || state.settings.pendingDemo) return state;
  const cutoff = Date.now() - KEEP_PAST_DAYS * DAY;
  const deadline = Date.now() + 1400;
  const active = state.changes.filter((c) => c.end >= cutoff);
  const old = state.changes.filter((c) => c.end < cutoff).map((c) => c.id);
  const filtered = old.length ? { ...state, changes: active } : state;
  let reserved = false;
  let complete = false;
  try {
    reserved = await store.claim('housekeeping', { value: 1, unit: 'HOURS' });
    if (!reserved) return filtered;
    let missing;
    try {
      const seen = await jira.visibleIssues(active.map((c) => c.id), { asUserIdentity: false, deadline });
      missing = active.filter((c) => !seen[c.id]).map((c) => c.id);
    } catch (e) { console.warn('Existence check deferred', e.message); }
    const revision = await store.withWriter(async () => {
      if (state.revision !== await store.getRevision()) return undefined;
      if (missing) await store.setMissing(missing);
      for (let i = 0; i < old.length; i += 24) {
        if (Date.now() >= deadline) return undefined;
        const ids = old.slice(i, i + 24);
        await markCleanup(ids);
        await store.deleteChanges(ids);
      }
      complete = !!missing;
      return store.getRevision();
    }, { wait: false });
    return { ...filtered, revision: revision ?? state.revision };
  } catch (e) {
    console.warn('Housekeeping deferred', e.message);
    return filtered;
  } finally {
    if (reserved && !complete) await store.release('housekeeping').catch((e) => console.warn('Housekeeping release deferred', e.message));
  }
}

// Seed ----------------------------------------------------------------------
// A slot must be either reserved or confirmed, and none of its receipts can refer to
// an existing tracked change. readState hides this operation's own staged rows on retry.
function reservedIds(pending, planned, changes) {
  const slots = new Set(planned.map((c) => c.ref));
  const taken = new Set(changes.map((c) => String(c.id)));
  const conflict = () => new Error('Conflicting demo slots. Check the Jira work items and cancel the pending load.');
  for (const [ref, item] of Object.entries(pending.byRef)) {
    const id = String(item?.id);
    if (!slots.delete(ref) || !/^\d+$/.test(id) || !item?.key || taken.has(id)) throw conflict();
    taken.add(id);
  }
  for (const ref of pending.inFlight || []) if (!slots.delete(ref)) throw conflict();
  return taken;
}

// Search can lag after an interrupted POST. A normal retry only adopts unique matches. Replacing
// missing slots needs an explicit admin decision and a fresh search, including late arrivals.
async function reconcile(settings, pending, planned, taken, deadline, recoverMissing) {
  if (!pending.inFlight?.length) return;
  const found = await jira.findSeeded(pending.projectKey, pending.operationId, deadline);
  const unresolved = [];
  let conflicts = 0;
  for (const ref of pending.inFlight) {
    const matches = found.filter((i) => i.ref === ref);
    if (matches.length !== 1 || !/^\d+$/.test(matches[0].id) || !matches[0].key || taken.has(matches[0].id) ||
        matches[0].summary !== planned.find((c) => c.ref === ref)?.summary) {
      unresolved.push(ref);
      if (matches.length) conflicts++;
      continue;
    }
    pending.byRef[ref] = { id: matches[0].id, key: matches[0].key };
    taken.add(matches[0].id);
  }
  if (!unresolved.length) delete pending.inFlight;
  else pending.inFlight = unresolved;
  await saveReceipt({ ...settings, pendingDemo: pending });
  if (conflicts) throw new Error('Jira returned conflicting demo markers. Check the items, then retry or cancel the pending load. No second request was sent.');
  if (unresolved.length && !recoverMissing) {
    throw new Error(`Jira has not confirmed ${plural(unresolved.length, 'demo work item')}. No second request was sent. Wait for indexing and click Load demo again. After checking Jira you can confirm replacement of missing items or cancel.`);
  }
}

// In particular a compacted *partial* Jira response is the only evidence of exactly which rows failed.
// Retry a transient receipt write here before falling back to reconciliation on the next user request.
async function saveReceipt(settings) {
  try { await store.setSettings(settings); } catch { await store.setSettings(settings); }
}

async function createMissing(settings, pending, missing, taken, deadline) {
  const { projectKey, operationId, byRef } = pending;
  const previousFlight = pending.inFlight || [];
  // A malformed response must not put a pre-existing Jira id into the demo or its deletion list.
  // Keep the whole batch reserved for reconciliation by marker before trusting any of its positions.
  const checkReceipt = (items) => {
    if (items.some(({ id }) => taken.has(id))) {
      throw new Error('Jira returned conflicting work item ids. Click Load demo again to check the previous request.');
    }
  };
  const candidates = await jira.issueTypeCandidates(projectKey, { deadline });
  let reason;
  for (const type of candidates.slice(0, 4)) {
    pending.issueType = type.untranslatedName || type.name;
    pending.inFlight = missing.map((c) => c.ref);
    await store.setSettings({ ...settings, pendingDemo: pending });
    let created;
    try {
      created = await jira.createIssues(projectKey, type.id, missing.map((c) => ({
        summary: c.summary, ref: c.ref, description: demoDescription(c),
      })), { operationId, deadline });
    } catch (e) {
      if (e.ambiguous || (!e.deferred && ![400, 401, 403, 404, 413, 415, 422, 429].includes(e.status))) {
        throw new Error(`Jira did not confirm demo creation (${e.message}). Click Load demo again to check the previous request.`);
      }
      checkReceipt(e.created || []);
      for (const { id, key, index } of e.created || []) byRef[missing[index].ref] = { id, key };
      // A refusal to replace a missing slot says nothing about the original unconfirmed request.
      pending.inFlight = previousFlight.filter((ref) => !byRef[ref]);
      if (!pending.inFlight.length) delete pending.inFlight;
      const partial = Object.keys(byRef).length || pending.inFlight?.length;
      const { pendingDemo, ...rest } = settings;
      await saveReceipt(partial ? { ...rest, pendingDemo: pending } : rest);
      if (e.created?.length) {
        throw new Error(`Created ${e.created.length} of ${missing.length} demo work items (${e.message}). Click Load demo again to finish.`);
      }
      reason = e.message;
      if (![400, 422].includes(e.status)) break;
      continue;
    }
    checkReceipt(created);
    for (const [i, c] of missing.entries()) byRef[c.ref] = created[i];
    delete pending.inFlight;
    return;
  }
  throw new Error(`Project ${projectKey} did not accept the demo work items (${reason || 'no usable issue type'}). Check the required fields before trying again.`);
}

export async function seed({ projectKey, tz, confirmReplace, recoverMissing, cancelPending }) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  if (!projectKey || !/^[A-Z][A-Z0-9_]{1,19}$/.test(projectKey)) throw new Error('Choose a project for the demo changes.');
  if (cancelPending !== true) {
    const perm = await jira.myPermissions(['CREATE_ISSUES', 'BROWSE_PROJECTS'], { projectKey, deadline });
    if (!perm.CREATE_ISSUES || !perm.BROWSE_PROJECTS) throw new Error(`You need permission to create work items in ${projectKey}.`);
  }
  const result = await store.withWriter(async () => {
    const { settings, topology, changes, rolling } = await store.readState();
    if (rolling || settings.removal) throw new Error('Finish the update in Last Path setup before loading the demo.');
    if (settings.seeded) return { alreadySeeded: true, projectKey: settings.projectKey, count: (settings.demoIds || []).length };
    const previous = settings.pendingDemo;
    if (previous && previous.projectKey !== projectKey) throw new Error(`Finish loading the demo in ${previous.projectKey} first.`);
    if (cancelPending === true) {
      if (!previous) throw new Error('There is no pending demo load to cancel.');
      // This escape must work even when the project is no longer accessible. Never delete anything
      // in Jira on cancel. The pre-load map, windows and non-demo rows remain the live schedule.
      const { pendingDemo, ...rest } = settings;
      await store.cancelSeed(topology, rest);
      return {
        cancelled: true, retained: changes.length, created: Object.keys(previous.byRef || {}).length,
        unconfirmed: previous.inFlight?.length || 0,
      };
    }
    if (recoverMissing === true && !previous) throw new Error('There is no pending demo load to recover.');
    const zone = safeZone(previous?.zone || (settings.tzSet || settings.mapSource || settings.autoWindows ? settings.tz : tz));
    const sat = previous?.saturday ? satOf(previous.saturday, zone) : nextSaturday(Date.now(), zone);
    const planned = demoRows(sat, zone);
    const pending = { ...previous, projectKey, operationId: previous?.operationId || randomUUID(), zone, saturday: sat.ms, byRef: { ...previous?.byRef } };
    const taken = reservedIds(pending, planned, changes);
    const retained = changes.length;
    if (retained + planned.length > MAX_CHANGES) {
      throw new Error(`Loading the demo keeps ${plural(retained, 'existing change')} and adds ${planned.length}. The schedule limit is ${MAX_CHANGES}. Untrack at least ${retained + planned.length - MAX_CHANGES} before trying again.`);
    }
    if (!previous && (topology.services.length || retained) && !confirmReplace) {
      throw new Error(`Loading the demo replaces the service map and windows. It keeps ${plural(retained, 'existing change')}. Items outside the new map will be marked Not checked. Please confirm to continue.`);
    }
    await reconcile(settings, pending, planned, taken, deadline, recoverMissing === true);
    const missing = planned.filter((c) => !pending.byRef[c.ref]);
    if (missing.length) await createMissing(settings, pending, missing, taken, deadline);
    // Keep the receipt through every map and schedule write. A retry after any of them reuses these exact ids.
    const rows = planned.map((c) => tracked(c, pending.byRef[c.ref], sat));
    const ids = unique(rows.map((c) => c.id));
    if (ids.length !== rows.length) throw new Error('Jira returned duplicate work item ids. Check the demo before continuing.');
    await saveReceipt({ ...settings, pendingDemo: pending });
    await store.stageDemo(topology, demo.topology(), rows);
    const { pendingDemo, ...rest } = settings;
    const next = {
      ...rest, seeded: true, mapSource: 'demo', projectKey, tz: zone, tzSet: true, saturday: sat.ms, seededAt: Date.now(),
      demoIds: ids, demoRefs: Object.fromEntries(rows.map((c) => [c.ref, c.id])), issueType: pending.issueType || null,
      topologyVersion: (settings.topologyVersion || 0) + 1,
    };
    await store.commitMap(undefined, next, demoWindows(sat, zone));
    return { alreadySeeded: false, projectKey, count: rows.length, issueType: pending.issueType, adopted: rows.length - missing.length, retained, priorityIds: ids };
  }, { maintenance: true });
  const { priorityIds, ...response } = result;
  if (priorityIds) await syncQuietly(undefined, { deadline, priorityIds });
  return response;
}

// Reset ---------------------------------------------------------------------
// Slot references are independent of the demo week. A demo item removed and then re-added
// from the sidebar can have demo=false, but reset still restores its recorded Jira id.
const demoSlots = demo.changes(0).map((row) => row.ref);
function resetMembership(settings, current) {
  const refs = { ...settings.demoRefs };
  for (const c of current) if (c.demo && c.ref && !refs[c.ref]) refs[c.ref] = c.id;
  const restored = new Set(demoSlots.map((ref) => String(refs[ref] || '')));
  const extra = current.filter((c) => !restored.has(c.id));
  return { refs, drop: extra.map((c) => c.id), untracked: extra.filter((c) => !c.demo).length };
}

export function resetDrops(settings, changes) {
  if (settings.resetting) return settings.resetting.untracked;
  return settings.seeded ? resetMembership(settings, changes).untracked : 0;
}

async function resetTarget(settings, current, membership, deadline) {
  const zone = safeZone(settings.tz);
  const now = Date.now();
  const sat = settings.saturday - now > 12 * HOUR ? satOf(settings.saturday, zone) : nextSaturday(now, zone);
  const planned = demoRows(sat, zone);
  const { refs } = membership;
  const ids = unique([...(settings.demoIds || []), ...Object.values(refs)]);
  let visible;
  try { visible = await jira.visibleIssues(ids, { asUserIdentity: false, deadline }); } catch (e) {
    throw new Error(`Jira did not answer while checking the demo work items (${e.message}). Nothing was changed. Try again.`);
  }
  // A hidden item is indistinguishable from a deleted item. Keep its id and, if already scheduled, its row.
  const unreadable = ids.filter((id) => !visible[id]);
  const rows = [];
  for (const row of planned) {
    const id = String(refs[row.ref] || '');
    const item = visible[id] || current.find((c) => c.id === id);
    if (item) rows.push(tracked(row, item, sat));
  }
  if (new Set(rows.map((c) => c.id)).size !== rows.length) {
    throw new Error('Two demo slots refer to the same Jira work item. Nothing was changed. Remove the demo before loading it again.');
  }
  return {
    ...membership, previousCount: current.length, rows, unreadable, saturday: sat.ms,
    ids, windows: demoWindows(sat, zone),
    missingDemo: planned.filter((p) => !refs[p.ref]).length,
  };
}

export async function resetDemo({ confirmDrops } = {}) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  const result = await store.withWriter(async () => {
    const { settings, changes } = await store.readState({ allowReset: true });
    if (!settings.seeded) throw new Error('Load the demo first.');
    // Freeze the dates, dropped ids and counts through every retry, even across a weekly rollover.
    const { resetting, ...prior } = settings;
    // Recheck under the schedule writer before any reset writes. While resuming, normal
    // schedule reads are blocked, so the persisted target also supplies the count to setup.
    const membership = resetting || resetMembership(prior, changes);
    if (membership.untracked > 0 && confirmDrops !== membership.untracked) {
      throw new Error(`The schedule changed: ${membership.untracked} added change${membership.untracked === 1 ? '' : 's'} would be taken off. Confirm again.`);
    }
    const op = resetting || await resetTarget(prior, changes, membership, deadline);
    const { rows, unreadable, saturday, refs, ids, windows, untracked, missingDemo } = op;
    const map = demo.topology();
    const next = { ...prior, mapSource: 'demo', saturday, demoRefs: refs, demoIds: ids, topologyVersion: (prior.topologyVersion || 0) + 1 };
    if (!resetting) await store.beginReset(prior, op);
    await store.finishReset(op, map, next, windows);
    return {
      ...setupView(map, next, windows, rows),
      untracked, missingDemo,
      unreadableDemo: unreadable.length,
      warning: unreadable.length ? `${plural(unreadable.length, 'demo work item')} could not be checked. Last Path cannot read ${unreadable.length === 1 ? 'it' : 'them'}. The references were kept.` : null,
    };
  }, { resumeReset: true });
  await syncQuietly(undefined, { deadline });
  return result;
}

export async function untrackMissing() {
  const deadline = Date.now() + 18_000;
  await requireAdmin();
  const result = await store.withWriter(async () => {
    const changes = await store.listChanges();
    let seen;
    try { seen = await jira.visibleIssues(changes.map((c) => c.id), { asUserIdentity: false, deadline }); } catch (e) {
      throw new Error(`Jira did not answer (${e.message}). Nothing was changed. Try again.`);
    }
    const missing = changes.filter((c) => !seen[c.id]).map((c) => c.id);
    await markCleanup(missing);
    await store.deleteChanges(missing);
    await store.setMissing([]);
    return { untracked: missing.length };
  });
  await syncQuietly(undefined, { deadline });
  return result;
}

// Removal -------------------------------------------------------------------
// Persist the complete work list before untracking anything. A subsequent call repeats only unfinished work.
// Setup gets counts, never issue ids. Declining deletion on a retry allows the admin to leave inaccessible
// Jira issues alone, with property cleanup still queued for when Last Path can read them again.
export function removalStatus(op) {
  if (!op) return null;
  const { remaining, deleteIssues, deleted, notDeleted, untracked, unconfirmed = 0 } = op;
  return { remaining, deleteIssues, deleted, notDeleted, untracked, unconfirmed };
}

// An app read can prove presence for a retry. Even its 404 can mean hidden work, so only
// the positive DELETE receipt can add to the confirmed count and retire the cleanup marker.
async function deleteOutcome(id, checkOnly, deadline) {
  try {
    if (checkOnly) {
      const item = await jira.getIssueBasics(id, { deadline });
      return item.id === id ? 'present' : 'unknown';
    }
    await jira.deleteIssue(id, deadline);
    return 'gone';
  } catch (e) {
    if (checkOnly) return 'unknown';
    if (e.deferred && !e.status) return 'deferred'; // no request was sent
    if (e.status >= 400 && e.status < 500 && ![404, 408].includes(e.status)) return 'refused';
    return 'unknown';
  }
}

export async function removeDemo({ deleteIssues }) {
  const deadline = Date.now() + 16_000;
  const jiraDeadline = deadline - 1000;
  await requireAdmin();
  return store.withWriter(async () => {
    const { settings, changes, rolling } = await store.readState();
    if (rolling) throw new Error('The demo week is updating. Refresh in a moment.');
    if (settings.pendingDemo?.inFlight?.length && deleteIssues !== false) {
      throw new Error('Click Load demo to check the last request or cancel the pending load before deleting work items.');
    }
    const recorded = unique([...(settings.demoIds || []), ...Object.values(settings.demoRefs || {}),
      ...Object.values(settings.pendingDemo?.byRef || {}).map((item) => item.id)]);
    const clean = {
      seeded: false, bufferMin: 30, tz: settings.tz || 'UTC', tzSet: !!(settings.tzSet || settings.seeded || settings.mapSource),
      topologyVersion: (settings.topologyVersion || 0) + 1,
    };
    const op = settings.removal || {
      deleteIssues: deleteIssues === true, issueIds: deleteIssues === true ? recorded : [],
      // Keep the operation small. Legacy stale verdicts have their own independent repair queue.
      cleanupIds: unique([...recorded, ...changes.map((c) => c.id)]),
      deleted: 0, notDeleted: 0, untracked: changes.length, abandoned: settings.pendingDemo?.inFlight?.length || 0,
    };
    op.started ||= [];
    if (op.deleteIssues && typeof deleteIssues !== 'boolean') throw new Error('Confirm whether to continue deleting the remaining demo work items.');
    if (op.deleteIssues) {
      op.notDeleted = 0;
      if (deleteIssues === false) {
        // Save Leave before any confirmation read. A slow Jira response must never turn this
        // choice back into permission to delete. Unknown outcomes stay unknown, and any
        // cleanup for those ids is already queued independently for board maintenance.
        op.deleteIssues = false;
        op.notDeleted = op.issueIds.filter((id) => !op.started.includes(id)).length;
        op.abandoned = (op.abandoned || 0) + op.started.length;
        op.cleanupIds = op.cleanupIds.filter((id) => !op.started.includes(id));
        op.started = [];
        op.issueIds = [];
      }
    }
    const save = async () => {
      op.remaining = unique([...op.issueIds, ...op.cleanupIds]).filter((id) => !op.started.includes(id)).length;
      op.unconfirmed = op.started.length + (op.abandoned || 0);
      await store.setSettings({ ...clean, removal: op });
    };
    await save();
    if (!op.cleared) {
      await markCleanup(op.cleanupIds);
      // Include any staged demo rows from an interrupted seed. They are hidden from readState until its commit.
      await store.deleteChanges(unique([...changes.map((c) => c.id), ...recorded, ...op.cleanupIds]));
      await store.setMissing([]);
      op.cleared = true;
      await store.commitMap(null, { ...clean, removal: op }, null);
    }

    // Rotate each attempted batch before dispatch. Even a request that consumes the entire
    // time allowance leaves the next invoker able to reach other items. Only send a second
    // DELETE for an ambiguous outcome once Jira has confirmed the item still exists.
    const processDeletes = async (ids, checkOnly, until = jiraDeadline) => {
      for (let i = 0; i < ids.length && Date.now() + 1000 < until; i += 5) {
        if (i) await pause();
        const batch = ids.slice(i, i + 5);
        op.started = [...op.started.filter((id) => !batch.includes(id)), ...batch];
        if (!checkOnly) op.issueIds = [...op.issueIds.filter((id) => !batch.includes(id)), ...batch];
        await save();
        const outcomes = await Promise.all(batch.map((id) => deleteOutcome(id, checkOnly, until)));
        // If even the checkpoint allowance is gone, the durable started list is the only receipt.
        if (Date.now() >= deadline) return false;
        const removed = batch.filter((_, n) => outcomes[n] === 'gone');
        const known = batch.filter((_, n) => outcomes[n] !== 'unknown');
        op.notDeleted += outcomes.filter((s) => s === 'refused').length;
        op.started = op.started.filter((id) => !known.includes(id));
        op.deleted += removed.length;
        op.issueIds = op.issueIds.filter((id) => !removed.includes(id));
        op.cleanupIds = op.cleanupIds.filter((id) => !removed.includes(id));
        await store.deleteVerdicts(removed);
        await store.finishCleanup(removed);
        await save();
      }
      return true;
    };
    if (op.deleteIssues) {
      // Reserve part of a mixed pass for confirmation, without letting an unavailable
      // GET consume every pass before any known work has been attempted.
      const pending = [...op.started];
      const known = op.issueIds.filter((id) => !pending.includes(id));
      const until = pending.length ? Math.floor((Date.now() + jiraDeadline) / 2) : jiraDeadline;
      if (!await processDeletes(known, false, until)) return { ...removalStatus(op), done: false };
      if (!await processDeletes(pending, true)) return { ...removalStatus(op), done: false };
      const present = pending.filter((id) => op.issueIds.includes(id) && !op.started.includes(id));
      if (!await processDeletes(present, false)) return { ...removalStatus(op), done: false };
    }

    // Failed property deletions keep a durable queue entry. Ordinary sync retries them even when the demo is
    // gone. A slow removal keeps its *unattempted* portion on the setup page for explicit continuation.
    const cleanable = op.cleanupIds.filter((id) => !op.started.includes(id)).slice(0, 80);
    for (let i = 0; i < cleanable.length && Date.now() + 1000 < jiraDeadline; i += 5) {
      if (i) await pause();
      const batch = cleanable.slice(i, i + 5);
      await cleanupBatch(batch, jiraDeadline);
      op.cleanupIds = op.cleanupIds.filter((id) => !batch.includes(id));
      await save();
    }
    const done = !op.remaining && !op.started.length;
    if (done) await store.setSettings(clean);
    return { ...removalStatus(op), done };
  }, { maintenance: true });
}
