// App storage (Forge KVS). The service map, maintenance windows and settings are single small documents; each tracked
// change is its own key (chg:<issue id>) so that two people editing different changes never overwrite each other.
// The last verdict written to each work item's issue property lives apart, under vrd:<issue id>, so that keeping the
// property current never rewrites a change record (a stale copy could otherwise undo someone's edit).
// Plans live under plan:<id> with a one-hour TTL; locks use FAIL_IF_EXISTS keys with a TTL.
import { kvs, WhereConditions } from '@forge/kvs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { upsertTrend } from './trend.js';

const KEYS = { topology: 'topology', windows: 'windows', settings: 'settings' };
const CHANGE_PREFIX = 'chg:';
const VERDICT_PREFIX = 'vrd:';
const CLEANUP_PREFIX = 'cleanup:';
const SCHEDULE = 'schedule-index';
export const MAX_CHANGES = 1000;
export const manualSource = () => ({
  mode: 'manual', jql: '', startField: null, endField: null, ciField: null, ciPrefix: '', lastSync: null,
});
const PREVIOUS_MAP = 'demo:previous-map';
const TEAM_FACTS = 'facts-confirmed';
const DEMO_FACTS = 'facts-confirmed:demo';
const LOOK_BACK = 'look-back';
const RESET_MESSAGE = 'The demo schedule is updating. Finish the reset in Last Path setup.';
const HOUR = { value: 1, unit: 'HOURS' };
const DRAFT_TTL = { value: 14, unit: 'DAYS' };
const draftKeys = Array.from({ length: 5 }, (_, i) => `map-draft:${i}`);
const draftReview = new AsyncLocalStorage();
export const MAP_DRAFT_BYTES = 100_000;
const fits = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') < 240 * 1024;
function bounded(value) {
  if (!fits(value)) throw new Error('This value is too large for Last Path storage. Reduce its size and try again.');
  return value;
}

export async function getTopology() {
  const [current, previous] = await Promise.all([kvs.get(KEYS.topology), kvs.get(PREVIOUS_MAP)]);
  return previous || current || { cis: [], groups: [], services: [] };
}

export async function getWindows() {
  const windows = await kvs.get(KEYS.windows) || [];
  // Existing demos retain the original label until the next weekly rollover or reset.
  return windows.map((w) => w.id === 'f-qe' && w.name === 'Quarter-end freeze' ? { ...w, name: 'Change freeze' } : w);
}

const defaults = (s) => ({ bufferMin: 30, tz: 'UTC', source: manualSource(), ...s });
export async function getSettings() { return defaults(await kvs.get(KEYS.settings)); }
export async function setSettings(s) { await kvs.set(KEYS.settings, bounded(s)); }

// Fixed keys give the site cap a strongly consistent read. Draft writes
// use the same writer as map edits, including reset and removal.
export async function listMapDrafts() {
  const records = await Promise.all(draftKeys.map((key) => kvs.get(key)));
  const now = Date.now();
  return records.flatMap((record, i) => record?.expiresAt > now ? [{ ...record, key: draftKeys[i] }] : []);
}

export async function putMapDraft(data) {
  const active = await listMapDrafts();
  const replaced = active.find((record) => record.accountId === data.accountId);
  const slot = replaced?.key || draftKeys.find((key) => !active.some((record) => record.key === key));
  if (!slot) return { full: true };
  const createdAt = Date.now();
  const { services, ...draft } = data;
  const record = { ...draft, createdAt, expiresAt: createdAt + DRAFT_TTL.value * 86_400_000 };
  if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAP_DRAFT_BYTES) return { tooLarge: true };
  // The names are a receipt for a later replacement. They must not reduce the size allowed for a draft.
  if (services && Buffer.byteLength(JSON.stringify({ ...record, services }), 'utf8') <= MAP_DRAFT_BYTES) record.services = services;
  await kvs.set(slot, record, { ttl: DRAFT_TTL });
  return { record, replaced };
}

export const deleteMapDraft = (key) => kvs.delete(key);

// Bind the reviewed draft to the existing import transaction. The key and
// id come from storage, and the context belongs only to this invocation.
export const withMapDraftReview = (draft, apply) => draftReview.run({ key: draft.key, id: draft.id }, apply);

async function removeReviewedDraft(tx) {
  const review = draftReview.getStore();
  if (!review) return tx;
  const current = await kvs.get(review.key);
  if (!current || current.expiresAt <= Date.now() || current.id !== review.id) {
    throw new Error('This draft is no longer waiting.');
  }
  return tx.delete(review.key);
}

export const getLookBackRecord = () => kvs.get(LOOK_BACK);
export const saveLookBackRecord = (record) => kvs.set(LOOK_BACK, bounded(record));

// History reads need the map and settings, without reading or refreshing the live work items.
export async function readLookBackSetup() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const index = await schedule();
    const [settings, topology] = await Promise.all([getSettings(), getTopology()]);
    if (index.revision === await getRevision()) return { settings, topology, index };
  }
  throw new Error('The schedule is updating. Try again in a moment.');
}

async function listPrefix(prefix, deadline = Infinity) {
  const out = [];
  let cursor;
  do {
    if (Date.now() + 250 >= deadline) break;
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    // eslint-disable-next-line no-await-in-loop
    const page = await q.getMany();
    for (const r of page.results || []) out.push({ key: r.key, value: r.value });
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

// Batch writes report per-key failures instead of failing as a whole: retry the failed keys once, then throw with the
// count so the caller never reports a partial write as complete.
async function batchSetChecked(entries, checkTime) {
  // 15 even at the 240 KiB per-value ceiling leaves space in a 4 MB request.
  for (let i = 0; i < entries.length; i += 15) {
    checkTime?.();
    const slice = entries.slice(i, i + 15);
    for (const entry of slice) bounded(entry.value);
    // eslint-disable-next-line no-await-in-loop
    let res = await kvs.batchSet(slice);
    let failed = (res && res.failedKeys) || [];
    if (failed.length) {
      const again = new Set(failed.map((f) => f.key));
      checkTime?.();
      // eslint-disable-next-line no-await-in-loop
      res = await kvs.batchSet(slice.filter((e) => again.has(e.key)));
      failed = (res && res.failedKeys) || [];
      if (failed.length) throw new Error(`Storage refused ${failed.length} of ${slice.length} writes; nothing after them was saved. Try again.`);
    }
  }
}
async function batchDeleteChecked(keys, checkTime) {
  for (let i = 0; i < keys.length; i += 20) {
    checkTime?.();
    const slice = keys.slice(i, i + 20).map((key) => ({ key }));
    // eslint-disable-next-line no-await-in-loop
    let res = await kvs.batchDelete(slice);
    let failed = (res && res.failedKeys) || [];
    if (failed.length) {
      const again = new Set(failed.map((f) => f.key));
      checkTime?.();
      // eslint-disable-next-line no-await-in-loop
      res = await kvs.batchDelete(slice.filter((e) => again.has(e.key)));
      failed = (res && res.failedKeys) || [];
      if (failed.length) throw new Error(`Storage could not delete ${failed.length} of ${slice.length} entries. Try again.`);
    }
  }
}

// ----- changes (one key per tracked work item, keyed by the stable issue id) -----
// Query results can lag. Keep a small membership index for additions, and confirm rows by key (strictly
// consistent). Include legacy keys from the query so existing installations need no offline migration.
// https://developer.atlassian.com/platform/forge/storage-reference/kvs/#data-consistency
const schedule = async () => await kvs.get(SCHEDULE) || { revision: 0, ids: [] };
export const getRevision = async () => (await schedule()).revision;

// One private read per signed-in board. The epoch switches in the same
// transaction as the demo schedule. A late board write or a lagging prefix
// query cannot bring a previous schedule's news back into view.
const seenKey = (epoch, accountId) => 'seen:' + epoch + ':' + createHash('sha256').update(accountId).digest('hex');
export const getSeen = (epoch, accountId) => kvs.get(seenKey(epoch, accountId));
export async function saveSeen(epoch, accountId, snapshot, { first = false, remainingSeconds } = {}) {
  const ttl = remainingSeconds === undefined ? { value: 60, unit: 'DAYS' } : { value: remainingSeconds, unit: 'SECONDS' };
  await kvs.set(seenKey(epoch, accountId), bounded(snapshot), { ttl, ...(first && { keyPolicy: 'FAIL_IF_EXISTS' }) });
}
function resetMonitoring(index) {
  index.seenEpoch = index.revision;
  delete index.trend;
}
export async function discardSeen(epoch) {
  // Expiry also takes care of any stragglers. Cleanup is best effort once
  // the new epoch has committed, so a slow scan cannot fail a demo reset.
  const until = Date.now() + 1000;
  try {
    const rows = await listPrefix('seen:' + epoch + ':', until);
    await batchDeleteChecked(rows.map((r) => r.key), () => {
      if (Date.now() >= until) throw new Error('Cleanup time limit');
    });
  } catch { console.warn('Earlier board snapshots will expire.'); }
}

// Written only under withWriter. Preserve the schedule revision and all
// plan guards. The board already reads this index, even on empty sites.
export async function recordTrend(revision, point) {
  const index = await schedule();
  if (index.revision !== revision) return;
  const trend = upsertTrend(index.trend, point);
  if (JSON.stringify(trend) !== JSON.stringify(index.trend)) await kvs.set(SCHEDULE, bounded({ ...index, trend }));
}

// Installations upgraded with existing rows have no aliases. Fill gaps under the same writer as edits.
// This is bookkeeping only, so it must not invalidate a reviewed plan or add a stale issue to the index.
export async function ensureAliases(ids, revision) {
  const load = async () => {
    const index = await schedule();
    if (index.revision !== revision) throw new Error('The schedule changed. Refresh and try again.');
    return index;
  };
  const current = await load();
  if (ids.every((id) => current.aliases?.[id])) return current.aliases || {};
  return withWriter(async () => {
    const index = await load();
    const aliases = { ...index.aliases };
    for (const id of ids) aliases[id] ??= randomUUID();
    await kvs.set(SCHEDULE, bounded({ ...index, aliases }));
    return aliases;
  }, { maintenance: true });
}
const byStart = (a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key));
function nextIndex(index, add = [], remove = [], fromSync = false) {
  const ids = new Set(index.ids);
  const aliases = { ...index.aliases };
  for (const id of add) {
    ids.add(String(id));
    aliases[id] ??= randomUUID();
  }
  for (const id of remove) {
    ids.delete(String(id));
    delete aliases[id];
  }
  // Cache refreshes can change Jira metadata without affecting a plan.
  // Keep the last local edit as a separate fence, including same-value
  // saves. The normal revision still protects every read and write.
  const revision = index.revision + 1;
  const localRevision = fromSync ? index.localRevision ?? index.revision : revision;
  return { ...index, aliases, revision, localRevision, ids: [...ids] };
}
export async function listChanges(index) {
  const [meta, rows] = await Promise.all([index || schedule(), listPrefix(CHANGE_PREFIX)]);
  if (meta.resetting) throw new Error(RESET_MESSAGE);
  const ids = [...new Set([...meta.ids, ...rows.map((r) => r.key.slice(CHANGE_PREFIX.length))])];
  const out = [];
  for (let i = 0; i < ids.length; i += 25) {
    const values = await Promise.all(ids.slice(i, i + 25).map((id) => getChange(id, meta)));
    for (const c of values) {
      if (!c) continue;
      const shifted = meta.rollover?.times[c.id];
      out.push(shifted ? { ...c, ...shifted } : c);
    }
  }
  if (!index && meta.revision !== await getRevision()) throw new Error('The schedule is updating. Refresh in a moment.');
  return out.sort(byStart);
}

// A reader straddling a commit retries. During rollover the index contains the complete target week, even if
// some of the change keys still contain last week's times. No reader needs to wait for batch writes to finish.
export async function readState({ allowReset = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const index = await schedule();
    if (index.resetting && !allowReset) throw new Error(RESET_MESSAGE);
    // Only setup and reset request metadata while reset batches are being written. No intermediate
    // combination of old and new rows can reach analysis, Jira mirrors or map import previews.
    const [topology, windows, changes, settings] = await Promise.all([
      getTopology(), getWindows(), index.resetting ? [] : listChanges(index), getSettings(),
    ]);
    if (index.revision !== await getRevision()) continue;
    const shift = index.rollover;
    return {
      topology, windows: shift?.windows || windows, settings: shift?.settings ? defaults(shift.settings) : settings,
      changes: index.seeding ? changes.filter((c) => !index.seeding.includes(c.id)) : changes,
      revision: index.revision, localRevision: index.localRevision ?? index.revision, rolling: !!shift,
      seenEpoch: index.seenEpoch ?? 0, trend: index.trend,
    };
  }
  throw new Error('The schedule is updating. Refresh in a moment.');
}

// All mutations below run under withWriter. Single edits, map commits and plan application include the
// revision in the same transaction. Bulk demo writes first publish a resumable operation record.
export async function getChange(id, index) {
  const meta = index || await schedule();
  if (meta.resetting) throw new Error(RESET_MESSAGE);
  if (meta.discarded?.includes(String(id))) return undefined;
  // During promotion a reader may still hold the pre-cleanup index.
  // A staging key disappears only after all canonical rows are durable.
  if (meta.staged?.includes(String(id))) {
    const staged = await kvs.get('stage:' + id);
    if (staged) return staged;
  }
  return kvs.get(CHANGE_PREFIX + id);
}
// An override belongs to the work item, even when a JQL or date change
// takes it off the schedule. Explicit removal and inheritance clear it.
export const getBuffer = (id) => kvs.get('buffer:' + id);
// One history page may contain many completed work items, most without an
// override. Use groups of 25 keys to keep that read inside the Forge budget.
export async function getLookBackBuffers(ids, index) {
  const { successfulKeys, failedKeys } = await kvs.batchGet(ids.map((id) => ({ key: 'buffer:' + id })));
  const saved = new Map(successfulKeys.map(({ key, value }) => [key.slice('buffer:'.length), value]));
  const retry = new Set(failedKeys.filter(({ error }) => error?.code !== 'NOT_FOUND').map(({ key }) => key.slice('buffer:'.length)));
  return Promise.all(ids.map(async (id) => {
    // A single read tells absence apart from a batch error for this key.
    const override = retry.has(id) ? await getBuffer(id) : saved.get(id);
    if (override != null || !index.ids?.includes(id)) return override;
    // Old rows can predate the separate override key.
    return (await getChange(id, index))?.bufferMin;
  }));
}
// Upgrade pre-v3-fix rows on the way out, before the only copy of
// an existing override could be lost to the search or housekeeping.
export async function preserveBuffers(changes, ids) {
  const leaving = new Set(ids);
  const overrides = changes.filter((c) => c.bufferMin != null && leaving.has(c.id));
  await batchSetChecked(overrides.map((c) => ({ key: 'buffer:' + c.id, value: c.bufferMin })));
}
export async function putChange(c, { saveBuffer = false, fromSync = false } = {}) {
  if (!saveBuffer) return putChanges([c], fromSync);
  const index = nextIndex(await schedule(), [c.id]);
  const tx = kvs.transact().set(SCHEDULE, bounded(index)).set(CHANGE_PREFIX + c.id, bounded(c));
  const key = 'buffer:' + c.id;
  await (c.bufferMin == null ? tx.delete(key) : tx.set(key, c.bufferMin)).execute();
}
// The index and each set of rows share a revision. A reader straddling a
// batch sees a new revision and an outstanding plan can no longer be applied.
export async function putChanges(rows, fromSync = false) {
  if (!rows.length) return;
  let index = await schedule();
  for (let i = 0; i < rows.length;) {
    // Leave room in a 4 MB transaction for the index even if individual
    // Jira fields approach the value ceiling.
    let size = 0;
    const slice = [];
    while (i < rows.length && slice.length < 24) {
      const bytes = Buffer.byteLength(JSON.stringify(rows[i]));
      if (slice.length && size + bytes > 3500000) break;
      size += bytes;
      slice.push(rows[i++]);
    }
    index = nextIndex(index, slice.map((c) => c.id), [], fromSync);
    let tx = kvs.transact();
    for (const row of slice) tx = tx.set(CHANGE_PREFIX + row.id, bounded(row));
    await tx.set(SCHEDULE, bounded(index)).execute();
  }
}
export async function deleteChange(id) {
  const index = nextIndex(await schedule(), [], [id]);
  await kvs.transact().set(SCHEDULE, index).delete(CHANGE_PREFIX + id).delete('buffer:' + id).execute();
}
export async function deleteChanges(ids, { fromSync = false } = {}) {
  let index = await schedule();
  for (let i = 0; i < ids.length; i += 24) {
    const slice = ids.slice(i, i + 24);
    index = nextIndex(index, [], slice, fromSync);
    let tx = kvs.transact().set(SCHEDULE, index);
    for (const id of slice) tx = tx.delete(CHANGE_PREFIX + id);
    await tx.execute();
  }
}

// Publish a complete replacement in one transaction. Larger replacements
// stage rows outside the live prefix. Until the index flips, a failed batch
// cannot change the schedule. After the flip, readers use stage: until all
// canonical keys exist. A later writer can finish an interrupted copy.
export async function publish(rows, drop, settings, options = {}) {
  const checkTime = options.mapImport?.checkTime;
  const reset = options.topology ? options : null;
  const ids = rows.map((row) => row.id);
  const index = nextIndex(await schedule(), ids, drop, options.fromSync);
  if (reset) resetMonitoring(index);
  delete index.resetting;
  const stage = !!reset || !!options.mapImport || rows.length + drop.length > 23 || Buffer.byteLength(JSON.stringify(rows)) > 3400000;
  if (stage) {
    if (ids.length) index.staged = ids;
    if (drop.length) index.discarded = drop;
  }
  let tx = kvs.transact().set(SCHEDULE, bounded(index)).set(KEYS.settings, bounded(settings));
  if (!stage) {
    for (const row of rows) tx = tx.set(CHANGE_PREFIX + row.id, bounded(row));
    for (const id of drop) tx = tx.delete(CHANGE_PREFIX + id);
  }
  if (reset) {
    tx = tx.set(KEYS.topology, bounded(reset.topology)).set(KEYS.windows, bounded(reset.windows)).delete(LOOK_BACK).delete(DEMO_FACTS);
    tx = reset.missing.length ? tx.set('missing', reset.missing) : tx.delete('missing');
  }
  // Rebinding Jira names can update the entire schedule. Flip the staged
  // rows and their new map together, leaving demo reset metadata alone.
  if (options.mapImport) {
    const { topology, windows, importedTeam } = options.mapImport;
    tx = tx.set(KEYS.topology, bounded(topology));
    if (windows !== undefined) tx = tx.set(KEYS.windows, bounded(windows));
    if (importedTeam) tx = tx.set('team:map', bounded(topology)).set('team:settings', bounded(importedTeam));
  }
  if (options.clearMapDrafts) for (const key of draftKeys) tx = tx.delete(key);
  try {
    if (stage) await batchSetChecked(rows.map((value) => ({ key: 'stage:' + value.id, value })), checkTime);
    await queueCleanup(drop);
    // Stop before the atomic switch if staging consumed the read budget.
    // Once committed, the next writer can resume promotion instead.
    checkTime?.();
    if (options.mapImport) tx = await removeReviewedDraft(tx);
    await tx.execute();
  } catch (error) {
    // A lost receipt is not evidence that the switch failed. Do not
    // remove a published row or turn a committed reset into a retry.
    const live = await schedule();
    if (live.revision !== index.revision) {
      if (stage) await batchDeleteChecked(ids.map((id) => 'stage:' + id))
        .catch(() => console.warn('Could not discard unused staging rows.'));
      throw error;
    }
  }
  if (stage) {
    try { await finishPublication(index, rows, checkTime); } catch (e) { console.warn('Row cleanup deferred', e.message); }
  }
}

async function finishPublication(index, rows, checkTime) {
  if (index.staged?.length) {
    const { staged, ...clean } = index;
    const values = rows || await Promise.all(staged.map((id) => getChange(id, index)));
    await batchSetChecked(values.map((value) => ({ key: CHANGE_PREFIX + value.id, value })), checkTime);
    await batchDeleteChecked(staged.map((id) => 'stage:' + id), checkTime);
    await kvs.set(SCHEDULE, clean);
    index = clean;
  }
  await discardRows(index);
}

export async function saveTeam(topology, settings, windows) {
  const { pendingDemo, sourceCursor, ...team } = settings;
  // Keep large maps separate from settings. A failed seed leaves these
  // dormant until the next load replaces them.
  await kvs.transact().set('team:map', bounded(topology)).set('team:settings', bounded(team))
    .set('team:windows', bounded(windows)).execute();
}
export async function teamSetup() {
  const [topology, settings, windows] = await Promise.all(['team:map', 'team:settings', 'team:windows'].map((key) => kvs.get(key)));
  return { topology, settings, windows };
}
export async function forgetTeam() {
  await batchDeleteChecked(['team:map', 'team:settings', 'team:windows']);
}

// Prefix queries also find pre-index rows. Keep the committed exclusion list until all those keys are
// physically gone, even if cleanup was interrupted. Every writer completes this before re-adding a row.
async function discardRows(index) {
  if (!index.discarded?.length) return;
  await batchDeleteChecked(index.discarded.map((id) => CHANGE_PREFIX + id));
  const { discarded, ...clean } = index;
  await kvs.set(SCHEDULE, clean);
}
// The 25 demo rows plus their map and settings do not fit in one transaction. Readers use the previous
// map and skip staged rows until commitMap removes both guards atomically. A retry sees the previous map too.
export async function stageDemo(previous, topology, rows) {
  const ids = rows.map((c) => c.id);
  const index = nextIndex(await schedule(), ids);
  await kvs.transact().set(PREVIOUS_MAP, bounded(previous)).set(SCHEDULE, { ...index, seeding: ids }).execute();
  await kvs.set(KEYS.topology, bounded(topology));
  await batchSetChecked(rows.map((c) => ({ key: CHANGE_PREFIX + c.id, value: c })));
}
export async function cancelSeed(previous, settings) {
  const { seeding } = await schedule();
  if (!seeding) return setSettings(settings);
  // Leave the staging guard in place if either deletion or the final commit is interrupted.
  await deleteChanges(seeding);
  await commitMap(previous, settings);
}
export async function commitMap(topology, settings, windows, importedTeam, { clearMapDrafts, confirmedFacts } = {}) {
  const index = nextIndex(await schedule());
  const staged = index.seeding;
  const demoChanged = (staged && settings.seeded) || settings.removal;
  if (demoChanged) resetMonitoring(index);
  delete index.resetting;
  delete index.seeding;
  delete index.rollover;
  let tx = kvs.transact().set(SCHEDULE, index).set(KEYS.settings, bounded(settings));
  if (demoChanged) tx = tx.delete(LOOK_BACK).delete(DEMO_FACTS);
  if (staged) tx = tx.delete(PREVIOUS_MAP);
  if (importedTeam) tx = tx.set('team:map', bounded(topology)).set('team:settings', bounded(importedTeam));
  if (topology !== undefined) tx = topology ? tx.set(KEYS.topology, bounded(topology)) : tx.delete(KEYS.topology);
  if (windows !== undefined) tx = windows ? tx.set(KEYS.windows, bounded(windows)) : tx.delete(KEYS.windows);
  if (clearMapDrafts) for (const key of draftKeys) tx = tx.delete(key);
  else tx = await removeReviewedDraft(tx);
  if (confirmedFacts !== undefined) tx = writeConfirmedFacts(tx, confirmedFacts, settings);
  await tx.execute();
}
export async function rollWeek({ changes, windows, settings }) {
  const moved = changes.filter((c) => c.demo);
  const times = Object.fromEntries(moved.map(({ id, start, end, weekOf }) => [id, { start, end, weekOf }]));
  const index = nextIndex(await schedule(), moved.map((c) => c.id));
  await kvs.set(SCHEDULE, bounded({ ...index, rollover: { times, windows, settings } }));
  await batchSetChecked(moved.map((c) => ({ key: CHANGE_PREFIX + c.id, value: c })));
  await commitMap(undefined, settings, windows);
}

// ----- last verdict written to each work item's issue property -----
export async function listVerdicts(deadline) {
  const out = {};
  for (const r of await listPrefix(VERDICT_PREFIX, deadline)) out[r.key.slice(VERDICT_PREFIX.length)] = r.value;
  return out;
}
export async function getVerdict(id) { return kvs.get(VERDICT_PREFIX + id); }
export const getMirrorCursor = () => kvs.get('mirror-cursor');
export const setMirrorCursor = (id) => kvs.set('mirror-cursor', String(id));
export async function putVerdict(id, v) { await kvs.set(VERDICT_PREFIX + id, v); }
export async function deleteVerdict(id) { await kvs.delete(VERDICT_PREFIX + id); }
export async function deleteVerdicts(ids) { await batchDeleteChecked(ids.map((id) => VERDICT_PREFIX + id)); }

// Queue work before removing a schedule row. One key per id keeps retries bounded even across many removals.
export async function queueCleanup(ids) {
  await batchSetChecked([...new Set(ids)].map((id) => ({ key: CLEANUP_PREFIX + id, value: Date.now() })));
}
export async function pendingCleanup(deadline) {
  const rows = await listPrefix(CLEANUP_PREFIX, deadline);
  return rows.sort((a, b) => a.value - b.value).map((r) => r.key.slice(CLEANUP_PREFIX.length));
}
export const WORKFLOW_RETRY = 'workflow:retry:';
export const WORKFLOW_COMMENT = 'workflow:comment:';
// A refusal moves to the back. Do not let one issue without permission
// prevent the next hourly pass from attempting the other pending issues.
export async function workflowRows(prefix, deadline) {
  const rows = await listPrefix(prefix, deadline);
  return rows.sort((a, b) => (a.value.at || 0) - (b.value.at || 0));
}
// Only a yes/no warning is public. Never send issue ids or the count of
// pending events to the board, including when the search itself failed.
export async function workflowPending() {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(WORKFLOW_RETRY)).limit(1).getMany();
  return !!page.results?.length;
}
export async function finishCleanup(ids) {
  await batchDeleteChecked(ids.map((id) => CLEANUP_PREFIX + id));
}

// ----- tracked changes whose work item the app could not read at the last hourly check -----
export async function getMissing() { return kvs.get('missing'); }
export async function setMissing(ids) { if (ids.length) await kvs.set('missing', ids); else await kvs.delete('missing'); }

// ----- cached "facts to verify" (invalidated by edits and live schedule boundaries) -----
export async function getFactsCache() { return kvs.get('facts-cache'); }
export async function setFactsCache(v) { if (fits(v)) await kvs.set('facts-cache', v); }
// A team's imported map still uses the team record if the demo work items are kept during setup.
const confirmedFactsKey = (settings) => settings.seeded && (!settings.mapSource || settings.mapSource === 'demo') ? DEMO_FACTS : TEAM_FACTS;
export async function getConfirmedFacts(settings) { return kvs.get(confirmedFactsKey(settings ?? await getSettings())); }
function writeConfirmedFacts(tx, facts, settings) {
  const key = confirmedFactsKey(settings);
  return Object.keys(facts).length ? tx.set(key, bounded(facts)) : tx.delete(key);
}
export async function setConfirmedFacts(facts, settings) {
  await writeConfirmedFacts(kvs.transact(), facts, settings).execute();
}

// ----- plans (expire after an hour; callers also check createdAt, because expired keys can linger before deletion) -----
// Rovo confirms times, never an internal id. Remember only which plan each
// person asked for last. Applying still checks its owner, age and exact moves.
export async function savePlan(plan) {
  await kvs.set(`plan:${plan.id}`, bounded(plan), { ttl: HOUR });
  if (plan.by) await kvs.set(`plan-latest:${plan.by}`, plan.id, { ttl: HOUR });
}
export async function latestPlanId(accountId) { return accountId ? kvs.get(`plan-latest:${accountId}`) : undefined; }
export async function getPlan(id) { return kvs.get(`plan:${id}`); }
export async function deletePlan(id) { await kvs.delete(`plan:${id}`); }
export async function saveCabLinks(token, data) { await kvs.set(`cab-links:${token}`, bounded(data), { ttl: HOUR }); }
export async function getCabLinks(token) { return kvs.get(`cab-links:${token}`); }
// Keep the job for its original owner and expiry checks. A conditional marker
// lives at least as long as the remaining job lifetime, including if posting is
// interrupted. Replace it with aggregate counts only, never with a fresh job.
export async function runCabLinksOnce(token, post) {
  const key = `cab-link-result:${token}`;
  if (!await claim(key, HOUR)) {
    const receipt = await kvs.get(key);
    if (receipt?.counts) return receipt.counts;
    throw new Error('Last Path is already linking this CAB pack or could not confirm the result. Check the pack in Jira.');
  }
  const counts = await post();
  try { await kvs.set(key, { counts }, { ttl: HOUR }); }
  catch (e) {
    // Never release the marker or hide what Jira confirmed after a receipt failure.
    console.warn('Could not save CAB link counts', e.message);
  }
  return counts;
}

// Several changes and the plan deletion in one transaction (all or nothing; at most 25 operations).
export async function consumePlan(id, guard) {
  const tx = kvs.transact().delete('plan:' + id);
  guard();
  await tx.execute();
}
export async function applyMoves(changes, planId, guard) {
  if (changes.length > 12) throw new Error('This plan is too large to apply. Plan again.');
  const index = nextIndex(await schedule(), changes.map((c) => c.id));
  let tx = kvs.transact().set(SCHEDULE, index);
  for (const c of changes) tx = tx.set(CHANGE_PREFIX + c.id, bounded(c));
  if (planId) tx = tx.delete(`plan:${planId}`);
  if (guard) guard();
  await tx.execute();
}

// ----- one-shot markers and locks -----
// Returns true if this call created the key (it did not exist), false if someone else holds it. A lock past its own
// expiry counts as free even if storage has not deleted it yet (TTL deletion can lag).
const TTL_MS = { SECONDS: 1000, MINUTES: 60000, HOURS: 3600000, DAYS: 86400000 };
export async function claim(key, ttl) {
  const now = Date.now();
  const until = now + ttl.value * (TTL_MS[ttl.unit] || 60000);
  const value = { at: now, until, token: randomUUID() };
  const reserve = () => kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
  try {
    await reserve();
    return true;
  } catch (e) {
    const existing = await kvs.get(key);
    if (!existing) {
      // The previous owner may have released the lock between our conditional set and this read.
      try { await reserve(); } catch (again) { if (await kvs.get(key)) return false; throw again; }
      return true;
    }
    if (!existing.until || existing.until > now) return false;
    // TTL deletion may lag expiry. Only one contender may retire this generation. Never unconditionally
    // overwrite the original key, since a fresh owner may already hold it by the time we get here.
    const marker = `retire:${existing.token || key + ':' + existing.at}`;
    if (!await claim(marker, { value: 90, unit: 'SECONDS' })) return false;
    const stale = await kvs.get(key);
    if (stale && (stale.token !== existing.token || stale.until !== existing.until)) return false;
    if (stale) await kvs.delete(key);
    try { await reserve(); } catch (again) { if (await kvs.get(key)) return false; throw again; }
    return true;
  }
}
export async function release(key) { await kvs.delete(key); }

// Storage can expire an old marker between the final read and the delete
// in claim(). Serialize just that acquisition per creator. This short guard
// is never retired manually by a contender, even if TTL cleanup is late.
export async function claimCabPack(key) {
  const guard = 'acquire:' + key;
  try {
    await kvs.set(guard, true, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'MINUTES' } });
  } catch (e) {
    if (await kvs.get(guard)) return false;
    throw e;
  }
  try { return await claim(key, { value: 1, unit: 'MINUTES' }); }
  finally {
    try { await release(guard); }
    catch (e) { console.warn('CAB acquisition guard will expire', e.message); }
  }
}

// Forge KVS is installation-scoped. One conditional lock serializes all schedule writers across invocations,
// including the revision check and commit. It lasts longer than either a UI invocation or a Rovo action.
// https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/#change-write-conflict-strategy
const WRITER = 'schedule-writer';
export async function checkRevision(revision) {
  if (revision !== await getRevision()) throw new Error('The schedule changed. Refresh and try again.');
}

// Only serialize competing operations on the same resource. A Jira round
// trip must never reserve the installation-wide schedule writer.
export async function withClaim(key, fn, { optional = false } = {}) {
  if (!await claim(key, { value: 90, unit: 'SECONDS' })) {
    if (optional) return undefined;
    throw new Error('This operation is already in progress. Try again in a moment.');
  }
  try { return await fn(); }
  finally { await release(key).catch((e) => console.warn('Operation lock will expire', e.message)); }
}

export async function withWriter(fn, { maintenance = false, wait = true, resumeReset = false } = {}) {
  for (let attempt = 0; attempt < (wait ? 16 : 1); attempt += 1) {
    if (attempt) await new Promise((resolve) => { setTimeout(resolve, 75); });
    if (!await claim(WRITER, { value: 90, unit: 'SECONDS' })) continue;
    try {
      const [index, settings] = await Promise.all([schedule(), maintenance ? null : getSettings()]);
      if (index.resetting && !resumeReset) throw new Error(RESET_MESSAGE);
      if (index.staged || index.discarded) await finishPublication(index);
      if (!maintenance) {
        if (settings.removal) throw new Error('Demo removal is in progress. Finish it in Last Path setup.');
        if (settings.pendingDemo) throw new Error('Demo loading is in progress. Click Load demo again in Last Path setup.');
        if (index.rollover) throw new Error('The demo week is updating. Refresh in a moment.');
      }
      return await fn();
    } finally {
      // The write may already have committed. Preserve its receipt (or its original error).
      // An unreleased lock expires and can then be reclaimed by the next writer.
      try { await release(WRITER); } catch (e) { console.warn('Writer lock will expire', e.message); }
    }
  }
  if (!wait) return undefined;
  throw new Error('The schedule is updating. Try again in a moment.');
}
