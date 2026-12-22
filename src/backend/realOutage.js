// A real outage, drawn by the same engine and the same view as the reader's own changes.
// Source: Bandwidth's public report on 19 November 2026. The report gives the cause and the minutes. It does not give
// the two bookings, so those are assumed and the page says so. Nothing here is stored or mixed with the site's data.
import engine from '../engine/index.js';
import { describeService, scenario } from './pathView.js';

const at = (time) => Date.parse(`2026-11-19T${time}:00Z`);
const SETTINGS = { tz: 'UTC', bufferMin: 0 }; // The times are what happened, so no rollback time is added.
const WINDOW = { id: 'bandwidth-2026-11-19', name: '19 November 2026', type: 'maintenance', start: at('12:27'), end: at('17:27') };

export const TOPOLOGY = {
  services: [{ id: 'profile-lookup', name: 'Number profile lookup', structure: { all: ['grp:cluster'] } }],
  groups: [{ id: 'cluster', name: 'Database cluster', k: 1, of: ['ci:db-node-1', 'ci:db-node-2'] }],
  cis: [{ id: 'db-node-1', name: 'Database node 1' }, { id: 'db-node-2', name: 'Database node 2' }],
};
export const CHANGES = [
  { id: 'first', cis: ['db-node-1'], start: at('12:57'), end: at('14:39') },
  { id: 'second', cis: ['db-node-2'], start: at('13:27'), end: at('15:09') },
];
const NAMES = { map: {
  first: { key: 'Maintenance 1', summary: 'Maintenance on database node 1' },
  second: { key: 'Maintenance 2', summary: 'Maintenance on database node 2' },
} };

export function realOutage() {
  const state = { topology: TOPOLOGY, settings: SETTINGS };
  const now = WINDOW.start;
  // The first maintenance is already booked. The second one asks for a time, as it would in Jira.
  const plan = engine.proposeReslot({ topology: TOPOLOGY, changes: CHANGES.map((c) => ({ ...c, key: c.id, ...(c.id === 'first' ? { pinned: true } : {}) })),
    windows: [WINDOW], bufferMin: SETTINGS.bufferMin, now });
  const to = new Map(plan.moves.map((m) => [m.key, m.to]));
  const clock = (t) => new Date(t).toISOString().slice(11, 16);
  const moved = CHANGES.map((c) => (to.has(c.id) ? { ...c, start: to.get(c.id).start, end: to.get(c.id).end } : c));
  return {
    zone: 'UTC', now, revision: 'real-outage', bufferMin: SETTINGS.bufferMin,
    windows: [{ id: WINDOW.id, name: WINDOW.name, start: WINDOW.start, end: WINDOW.end, label: '19 November 2026, 12:27 to 17:27 UTC' }],
    services: TOPOLOGY.services.map((s) => describeService(s, TOPOLOGY)), moreServices: 0,
    scenarios: { now: scenario(state, CHANGES, NAMES, now), plan: scenario(state, moved, NAMES, now, new Set(to.keys())) },
    replay: {
      title: 'A real outage: Bandwidth, 19 November 2026',
      text: 'Some phone calls in one data center did not complete from 13:27 to 14:39 UTC. The cause: maintenance on the two database nodes of a cluster overlapped, so neither accepted new connections.',
      source: { label: 'Read Bandwidth’s report', url: 'https://www.bandwidth.com/support/en/articles/19021934-rfo-20261119-voice-jfk' },
      facts: 'From the report: the two nodes, the overlap and the 72 minutes. Assumed: when each maintenance was booked, and the names. Last Path can only warn about work that is in Jira, and the report does not say if this was.',
      scenarios: { now: 'What happened', plan: 'With the time Last Path offers' },
      offer: moved.filter((c) => to.has(c.id)).map((c) => `${NAMES.map[c.id].key} would start at ${clock(c.start)}, once ${TOPOLOGY.cis[0].name.toLowerCase()} is back.`).join(' '),
    },
  };
}
