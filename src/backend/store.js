// App storage (Forge KVS). Everything the app knows lives here: the service topology, maintenance windows,
// tracked changes and settings. Values are small JSON documents (well under the KVS value limit).
import { kvs } from '@forge/kvs';

const KEYS = { topology: 'topology', windows: 'windows', changes: 'changes', settings: 'settings', plan: 'pending-plan', log: 'move-log' };

export async function getTopology() { return (await kvs.get(KEYS.topology)) || { cis: [], groups: [], services: [] }; }
export async function setTopology(t) { await kvs.set(KEYS.topology, t); }

export async function getWindows() { return (await kvs.get(KEYS.windows)) || []; }
export async function setWindows(w) { await kvs.set(KEYS.windows, w); }

export async function getChanges() { return (await kvs.get(KEYS.changes)) || {}; }
export async function setChanges(c) { await kvs.set(KEYS.changes, c); }

export async function getSettings() { return (await kvs.get(KEYS.settings)) || { bufferMin: 30, tz: 'UTC' }; }
export async function setSettings(s) { await kvs.set(KEYS.settings, s); }

export async function getPendingPlan() { return kvs.get(KEYS.plan); }
// KVS rejects null values, so clearing the plan deletes the key.
export async function setPendingPlan(p) { if (p == null) { await kvs.delete(KEYS.plan); } else { await kvs.set(KEYS.plan, p); } }

export async function getMoveLog() { return (await kvs.get(KEYS.log)) || []; }
export async function appendMoveLog(entries) {
  const log = await getMoveLog();
  await kvs.set(KEYS.log, [...entries, ...log].slice(0, 50));
}
