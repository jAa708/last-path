// App storage (Forge KVS). The service map, maintenance windows and settings are single small documents; each tracked
// change is its own key (chg:<issue id>) so that two people editing different changes never overwrite each other.
// The last verdict written to each work item's issue property lives apart, under vrd:<issue id>, so that keeping the
// property current never rewrites a change record (a stale copy could otherwise undo someone's edit).
// Plans live under plan:<id> with a one-hour TTL; locks use FAIL_IF_EXISTS keys with a TTL.
import { kvs, WhereConditions } from '@forge/kvs';

const KEYS = { topology: 'topology', windows: 'windows', settings: 'settings' };
const CHANGE_PREFIX = 'chg:';
const VERDICT_PREFIX = 'vrd:';
const HOUR = { value: 1, unit: 'HOURS' };

export async function getTopology() { return (await kvs.get(KEYS.topology)) || { cis: [], groups: [], services: [] }; }
export async function setTopology(t) { await kvs.set(KEYS.topology, t); }
export async function clearTopology() { await kvs.delete(KEYS.topology); }

export async function getWindows() { return (await kvs.get(KEYS.windows)) || []; }
export async function setWindows(w) { await kvs.set(KEYS.windows, w); }
export async function clearWindows() { await kvs.delete(KEYS.windows); }

export async function getSettings() { return (await kvs.get(KEYS.settings)) || { bufferMin: 30, tz: 'UTC' }; }
export async function setSettings(s) { await kvs.set(KEYS.settings, s); }

async function listPrefix(prefix) {
  const out = [];
  let cursor;
  do {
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
async function batchSetChecked(entries) {
  for (let i = 0; i < entries.length; i += 20) {
    const slice = entries.slice(i, i + 20);
    // eslint-disable-next-line no-await-in-loop
    let res = await kvs.batchSet(slice);
    let failed = (res && res.failedKeys) || [];
    if (failed.length) {
      const again = new Set(failed.map((f) => f.key));
      // eslint-disable-next-line no-await-in-loop
      res = await kvs.batchSet(slice.filter((e) => again.has(e.key)));
      failed = (res && res.failedKeys) || [];
      if (failed.length) throw new Error(`Storage refused ${failed.length} of ${slice.length} writes; nothing after them was saved. Try again.`);
    }
  }
}
async function batchDeleteChecked(keys) {
  for (let i = 0; i < keys.length; i += 20) {
    const slice = keys.slice(i, i + 20).map((key) => ({ key }));
    // eslint-disable-next-line no-await-in-loop
    let res = await kvs.batchDelete(slice);
    let failed = (res && res.failedKeys) || [];
    if (failed.length) {
      const again = new Set(failed.map((f) => f.key));
      // eslint-disable-next-line no-await-in-loop
      res = await kvs.batchDelete(slice.filter((e) => again.has(e.key)));
      failed = (res && res.failedKeys) || [];
      if (failed.length) throw new Error(`Storage could not delete ${failed.length} of ${slice.length} entries. Try again.`);
    }
  }
}

// ----- changes (one key per tracked work item, keyed by the stable issue id) -----
// listChanges uses a KVS query, which is eventually consistent: right after a write, read that key with getChange.
export async function listChanges() { return (await listPrefix(CHANGE_PREFIX)).map((r) => r.value); }
export async function getChange(id) { return kvs.get(CHANGE_PREFIX + id); }
export async function putChange(c) { await kvs.set(CHANGE_PREFIX + c.id, c); }
export async function putChanges(list) { await batchSetChecked(list.map((c) => ({ key: CHANGE_PREFIX + c.id, value: c }))); }
export async function deleteChange(id) { await kvs.delete(CHANGE_PREFIX + id); }
export async function deleteChanges(ids) { await batchDeleteChecked(ids.map((id) => CHANGE_PREFIX + id)); }

// ----- last verdict written to each work item's issue property -----
export async function listVerdicts() {
  const out = {};
  for (const r of await listPrefix(VERDICT_PREFIX)) out[r.key.slice(VERDICT_PREFIX.length)] = r.value;
  return out;
}
export async function getVerdict(id) { return kvs.get(VERDICT_PREFIX + id); }
export async function putVerdict(id, v) { await kvs.set(VERDICT_PREFIX + id, v); }
export async function deleteVerdict(id) { await kvs.delete(VERDICT_PREFIX + id); }
export async function deleteVerdicts(ids) { await batchDeleteChecked(ids.map((id) => VERDICT_PREFIX + id)); }

// ----- tracked changes whose work item the app could not read at the last hourly check -----
export async function getMissing() { return kvs.get('missing'); }
export async function setMissing(ids) { if (ids.length) await kvs.set('missing', ids); else await kvs.delete('missing'); }

// ----- cached "facts to verify" (recomputed when the map, the schedule or the hour changes) -----
export async function getFactsCache() { return kvs.get('facts-cache'); }
export async function setFactsCache(v) { await kvs.set('facts-cache', v); }

// ----- plans (expire after an hour; callers also check createdAt, because expired keys can linger before deletion) -----
export async function savePlan(plan) { await kvs.set(`plan:${plan.id}`, plan, { ttl: HOUR }); }
export async function getPlan(id) { return kvs.get(`plan:${id}`); }
export async function deletePlan(id) { await kvs.delete(`plan:${id}`); }

// Several changes and the plan deletion in one transaction (all or nothing; at most 25 operations).
export async function applyMoves(changes, planId) {
  if (changes.length + 1 > 25) {
    await putChanges(changes);
    await deletePlan(planId);
    return;
  }
  let tx = kvs.transact();
  for (const c of changes) tx = tx.set(CHANGE_PREFIX + c.id, c);
  tx = tx.delete(`plan:${planId}`);
  await tx.execute();
}

// ----- one-shot markers and locks -----
// Returns true if this call created the key (it did not exist), false if someone else holds it. A lock past its own
// expiry counts as free even if storage has not deleted it yet (TTL deletion can lag).
const TTL_MS = { SECONDS: 1000, MINUTES: 60000, HOURS: 3600000, DAYS: 86400000 };
export async function claim(key, ttl) {
  const now = Date.now();
  const until = now + ttl.value * (TTL_MS[ttl.unit] || 60000);
  try {
    await kvs.set(key, { at: now, until }, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    return true;
  } catch (e) {
    const existing = await kvs.get(key);
    if (existing && existing.until && existing.until < now) {
      await kvs.set(key, { at: now, until }, { ttl });
      return true;
    }
    if (existing) return false;
    throw e;
  }
}
export async function release(key) { await kvs.delete(key); }
