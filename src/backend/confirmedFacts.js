// Redundancy numbers an administrator has confirmed with their owner. The board and the CAB pack stop asking
// about them until the group changes or 90 days pass. No person, item name or note is stored.
import { createHash } from 'node:crypto';
import * as store from './store.js';

export { numberQuestions, numbersToConfirm } from './numbers.js';

export const CONFIRMED_DAYS = 90;
const LIFE = CONFIRMED_DAYS * 86_400_000;
export const membersOf = (group) => createHash('sha256').update(JSON.stringify(group.of.map((x) => JSON.stringify(x)).sort())).digest('hex').slice(0, 16);
export const dayOf = (ms, timeZone) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(ms);
const sizeOf = (group) => (Array.isArray(group?.of) ? group.of.length : 0);

function stillTrue(entry, group, now) {
  return !!entry && !!group && Number(group.k) === entry.k && sizeOf(group) === entry.n && membersOf(group) === entry.members &&
    now - entry.at >= 0 && now - entry.at < LIFE;
}

export async function confirmedFacts(topology, now, settings) {
  const saved = (await store.getConfirmedFacts(settings).catch(() => null)) || {};
  return (topology.groups || []).filter((g) => Object.hasOwn(saved, g.id) && stillTrue(saved[g.id], g, now))
    .map((g) => ({ groupId: g.id, groupName: g.name || g.id, k: saved[g.id].k, n: saved[g.id].n,
      members: saved[g.id].members, at: saved[g.id].at }));
}

// The person confirms the number that was on the screen. If the map moved on meanwhile, they look again.
export async function saveConfirmation({ groupId, k, n, members, confirmed }, now = Date.now()) {
  return store.withWriter(async () => {
    const [topology, settings] = await Promise.all([store.getTopology(), store.getSettings()]);
    const groups = new Map((topology.groups || []).map((g) => [g.id, g]));
    const group = groups.get(groupId);
    if (!group || Number(group.k) !== Number(k) || sizeOf(group) !== Number(n) || membersOf(group) !== members) {
      throw new Error('The service map changed. Reload the board and check the number again.');
    }
    const mapChanged = confirmed === true && group.kAssumed === true;
    if (mapChanged && settings.mapSource === 'assets') {
      throw new Error('This map comes from Assets. Write the minimum there, then read it again in setup.');
    }
    const saved = (await store.getConfirmedFacts(settings)) || {};
    const entries = Object.entries(saved).filter(([id, entry]) => id !== groupId && stillTrue(entry, groups.get(id), now));
    if (confirmed === true) entries.push([groupId, { k: Number(k), n: Number(n), members, at: now }]);
    const next = Object.fromEntries(entries);
    if (mapChanged) {
      delete group.kAssumed;
      delete group.unconfirmed;
      const updated = { ...settings, topologyVersion: (settings.topologyVersion || 0) + 1 };
      const importedTeam = settings.seeded && settings.mapSource === 'import' ? (await store.teamSetup()).settings : undefined;
      await store.commitMap(topology, updated, undefined, importedTeam, { confirmedFacts: next });
    } else {
      await store.setConfirmedFacts(next, settings);
    }
    return { groupId, confirmed: confirmed === true, mapChanged };
  });
}
