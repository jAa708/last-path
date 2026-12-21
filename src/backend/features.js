// Features added on top of the core board: sidebar verdict, bring-your-own map, map health, what-if tools (Rovo and
// MCP) and the CAB pack. Same rules as service.js: setup is admin-only, names only for what the viewer can see, and
// the read-only tools (check-window, what-if-move) write nothing.
import * as demo from '../engine/demo.js';
import * as extras from '../engine/extras.js';
import * as store from './store.js';
import * as jira from './jira.js';
import {
  loadAll, keepDemoFresh, visibility, display, publicNamer, asEngineChanges, requireAdmin, range, safeZone, zoneLabel,
  localParts, BUFFER_MIN, syncQuietly, localToUtc, fmt, board, setupView, nextSaturday,
} from './service.js';

const MIN = 60 * 1000;
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;

// ---------------------------------------------------------------- sidebar lozenge (jira:issueContext)
const LOZENGE = {
  outage: { label: 'Outage risk', type: 'removed' },
  'no-redundancy': { label: 'No redundancy left', type: 'moved' },
  'planned-outage': { label: 'Planned outage', type: 'default' },
  safe: { label: 'Safe', type: 'success' },
};
export async function issueStatus(issueId) {
  if (!issueId) return {};
  const v = await store.getVerdict(String(issueId));
  if (!v) {
    const c = await store.getChange(String(issueId));
    return c ? { status: { type: 'lozenge', value: { label: 'Scheduled', type: 'default' } } } : {};
  }
  const l = LOZENGE[v.verdict] || { label: 'Scheduled', type: 'default' };
  return { status: { type: 'lozenge', value: { label: l.label, type: l.type } } };
}

// ---------------------------------------------------------------- map health and import (admin)
export async function mapHealth() {
  await requireAdmin();
  const topology = await store.getTopology();
  if (!(topology.services || []).length) return { empty: true };
  return extras.mapHealth(topology);
}

export const TINY_SAMPLE = [
  '# A tiny service map. Click Preview, then Replace the service map.',
  'type,id,name,extra',
  'service,checkout,Checkout,users=5000;costPerHour=20000',
  'ci,lb-1,Load balancer 1,dc=DC1',
  'ci,lb-2,Load balancer 2,dc=DC2',
  'ci,app-1,Checkout app 1,dc=DC1',
  'ci,app-2,Checkout app 2,dc=DC2',
  'ci,db-1,Orders database,dc=DC1',
  'group,g-lb,Load balancers,k=1',
  'member,g-lb,lb-1',
  'member,g-lb,lb-2',
  'depends,checkout,g-lb',
  'depends,checkout,app-1',
  'depends,checkout,app-2',
  'depends,checkout,db-1',
].join('\n');

export async function sampleCsv(kind) {
  await requireAdmin();
  if (kind === 'tiny') return { text: TINY_SAMPLE };
  const topology = await store.getTopology();
  return { text: extras.exportCsv((topology.services || []).length ? topology : demo.topology()) };
}

// Accepting a suggested group (for example app-1 and app-2) only helps if the services use it: wherever a service
// needs every member of the group in series, those members are replaced by the group.
function rewireSuggestion(topology, g) {
  const members = g.of.filter((m) => typeof m === 'string');
  let rewired = 0;
  const walk = (node) => {
    if (node && Array.isArray(node.all)) {
      const all = node.all.map(walk);
      if (members.length && members.every((m) => all.includes(m))) {
        rewired += 1;
        const first = all.findIndex((x) => members.includes(x));
        return { ...node, all: all.map((x, i) => (i === first ? `grp:${g.id}` : x)).filter((x, i) => i === first || !members.includes(x)) };
      }
      return { ...node, all };
    }
    if (node && Array.isArray(node.of)) return { ...node, of: node.of.map(walk) };
    return node;
  };
  const services = (topology.services || []).map((s) => ({ ...s, structure: walk(s.structure) }));
  return { topology: { ...topology, services }, rewired };
}

async function orphansFor(topology) {
  const changes = await store.listChanges();
  const known = new Set(((topology && topology.cis) || []).map((c) => c.id));
  return changes.filter((c) => c.cis.some((ci) => !known.has(ci)));
}

// Groups that depend on other groups are copied into every member path when resolved; a small map can expand into
// millions of references. Count the resolved size with memoised group sizes and refuse maps that are too big.
const MAX_RESOLVED = 20000;
function resolvedSize(topology) {
  const groups = Object.fromEntries((topology.groups || []).map((g) => [g.id, g]));
  const memo = {};
  const size = (node, depth = 0) => {
    if (depth > 64) return Infinity;
    if (typeof node === 'string') {
      if (!node.startsWith('grp:')) return 1;
      const id = node.slice(4);
      if (memo[id] === undefined) { memo[id] = Infinity; memo[id] = groups[id] ? size({ of: groups[id].of }, depth + 1) : 1; }
      return memo[id];
    }
    if (node && Array.isArray(node.all)) return node.all.reduce((a, x) => a + size(x, depth + 1), 0);
    if (node && Array.isArray(node.of)) return node.of.reduce((a, x) => a + size(x, depth + 1), 0);
    return 1;
  };
  return (topology.services || []).reduce((a, s) => a + size(s.structure), 0);
}
function checkSize(result) {
  if (!result.ok || !result.topology) return result;
  const n = resolvedSize(result.topology);
  if (n > MAX_RESOLVED) {
    const report = { ...result.report, errors: [...(result.report.errors || []), `When its groups are resolved, this map has ${Number.isFinite(n) ? n.toLocaleString('en-US') : 'too many'} item references (the limit is ${MAX_RESOLVED.toLocaleString('en-US')}). Groups that depend on other groups multiply: make a tier depend on the next tier once, in series, instead of inside every member.`] };
    return { ...result, ok: false, topology: null, report };
  }
  return result;
}

export async function importPreview(text) {
  await requireAdmin();
  const result = checkSize(extras.importMap(String(text || '')));
  const orphans = result.ok ? (await orphansFor(result.topology)).length : 0;
  return { ...result, orphans };
}

export async function importApply(text, acceptIds, force, browserTz) {
  await requireAdmin();
  const result = checkSize(extras.importMap(String(text || '')));
  if (!result.ok) throw new Error(`The map has errors: ${(result.report.errors || []).slice(0, 3).join('; ')}`);
  const accept = new Set(acceptIds || []);
  let topology = result.topology;
  let rewired = 0;
  for (const g of result.suggestions || []) {
    if (!accept.has(g.id) || topology.groups.some((x) => x.id === g.id)) continue;
    const group = { id: g.id, name: g.name.replace(/ \(suggested\)$/, ''), k: g.k, of: g.of };
    const r = rewireSuggestion({ ...topology, groups: [...topology.groups, group] }, group);
    topology = r.topology;
    rewired += r.rewired;
  }
  const orphans = await orphansFor(topology);
  if (orphans.length && !force) {
    throw new Error(`${orphans.length} tracked change(s) take down items that are not in this map, so Last Path could not check them. Click "Replace anyway" to import it and fix those changes afterwards.`);
  }
  setupView(topology, {}, [], 0); // throws now, before saving, if the setup page could not show this map
  const [settings, windows] = await Promise.all([store.getSettings(), store.getWindows()]);
  await store.setTopology(topology);
  let next = { ...settings, mapSource: 'import', topologyVersion: (settings.topologyVersion || 0) + 1 };
  // A site without the demo has no schedule time zone yet: use the importing admin's (shown on every page).
  if (!settings.seeded && (!settings.tz || settings.tz === 'UTC') && browserTz && safeZone(browserTz) === browserTz) next = { ...next, tz: browserTz };
  // A site without the demo has no maintenance windows yet: start with two night windows next weekend, so re-slot has
  // somewhere to move changes. They roll forward each week like the demo.
  if (!windows.length) {
    const tz = safeZone(next.tz);
    const sat = nextSaturday(Date.now(), tz);
    const at = (day, h) => {
      const d = new Date(Date.UTC(sat.date.y, sat.date.mo - 1, sat.date.d + day));
      return localToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, 0, tz);
    };
    await store.setWindows([
      { id: 'w-sat', name: 'Saturday night window', type: 'maintenance', start: at(0, 0), end: at(0, 6) },
      { id: 'w-sun', name: 'Sunday night window', type: 'maintenance', start: at(1, 0), end: at(1, 6) },
    ].filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end)));
    next = { ...next, autoWindows: true, saturday: next.saturday || sat.ms };
  }
  await store.setSettings(next);
  await syncQuietly();
  return { cis: topology.cis.length, groups: topology.groups.length, services: topology.services.length, orphans: orphans.length, rewired, windowsAdded: !windows.length };
}

// ---------------------------------------------------------------- what-if (Rovo actions and MCP tools)
// Parse a time a person or an agent typed: "2027-01-09 01:30" (site time zone), an ISO time with a zone, or a weekday
// and time ("Saturday 01:30", "Sat at 1:30 am", "1:30pm Sunday"). Weekdays mean the demo week if a demo is loaded,
// otherwise the next such day. Returns NaN for a time that does not exist in the site time zone.
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export function parseWhen(raw, settings) {
  const tz = safeZone(settings.tz);
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?$/);
  if (m) {
    if (m[6]) { const t = Date.parse(String(raw).trim().replace(' ', 'T')); return Number.isFinite(t) ? t : NaN; }
    return localToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], tz);
  }
  const day = s.match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/);
  const clock = s.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=$|[\s,.])/);
  if (!day || !clock || (!clock[2] && !clock[3])) return NaN;
  let h = +clock[1];
  const mi = clock[2] ? +clock[2] : 0;
  const ap = clock[3] ? clock[3][0] : null;
  if (ap) { if (h < 1 || h > 12) return NaN; if (ap === 'p' && h !== 12) h += 12; if (ap === 'a' && h === 12) h = 0; }
  const want = DAYS.indexOf(day[1]);
  let base;
  if (settings.saturday) {
    const p = localParts(settings.saturday, tz);
    base = new Date(Date.UTC(p.y, p.mo - 1, p.d + ((want - 6 + 7) % 7)));
  } else {
    const p = localParts(Date.now(), tz);
    const today = DAYS.indexOf(p.wd.slice(0, 3).toLowerCase());
    base = new Date(Date.UTC(p.y, p.mo - 1, p.d + ((want - today + 7) % 7)));
  }
  return localToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), h, mi, tz);
}

// Where a piece of work falls: inside which maintenance window, inside a freeze, or in the past.
function placeNotes(t, end, windows, tz) {
  const notes = [];
  if (t <= Date.now()) notes.push(`That start (${fmt(t, tz)}) is already in the past.`);
  const freeze = windows.find((w) => w.type === 'freeze' && t < w.end && w.start < end + BUFFER_MIN * MIN);
  if (freeze) notes.push(`It falls in the ${freeze.name} (${range(freeze.start, freeze.end, tz)}): changes are not allowed then.`);
  const inside = windows.find((w) => w.type !== 'freeze' && t >= w.start && end + BUFFER_MIN * MIN <= w.end);
  if (inside) notes.push(`It fits inside the ${inside.name}, rollback buffer included.`);
  else if (!freeze) notes.push('It is not inside any maintenance window (rollback buffer included).');
  return notes;
}

function whatIfLines(r, label, tz, keyOf) {
  const lines = [];
  lines.push(r.aloneSafe ? `${label} is safe on its own: every affected service keeps a working path.` : `${label} takes ${r.aloneServices.join(', ')} down on its own (a planned outage).`);
  for (const c of r.collisions) {
    const with_ = c.with.map(keyOf).join(' + ');
    lines.push(c.already
      ? `${c.services.join(', ')} is already down then because of ${with_} (${range(c.start, c.end, tz)}); this work adds to that outage.`
      : `Together with ${with_} it takes down ${c.services.join(', ')} ${range(c.start, c.end, tz)}: every working path is cut (${c.lastPath.join(' and ')} down).`);
  }
  for (const e of r.exposures) {
    const with_ = e.with.map(keyOf).join(' + ');
    lines.push(e.already
      ? `${e.services.join(', ')} already has no spare then because of ${with_}.`
      : `Together with ${with_} it leaves ${e.services.join(', ')} with no spare: everything depends on ${e.singlePoints.join(', ')} ${range(e.start, e.end, tz)}.`);
  }
  if (!r.collisions.length && !r.exposures.length) lines.push('It does not combine with any scheduled change into an outage or a loss of redundancy.');
  return lines;
}

async function readState() {
  const state = await loadAll();
  return keepDemoFresh(state, { persist: false });
}

export async function checkWindowText({ cis, start, durationMinutes }) {
  const { topology, changes, settings, windows } = await readState();
  if (!(topology.services || []).length) return 'Last Path has no service map yet. A Jira administrator can load the demo or import a map in Jira settings > Apps > Last Path setup.';
  const tz = safeZone(settings.tz);
  const known = new Set((topology.cis || []).map((c) => c.id));
  const list = String(cis || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  const unknown = list.filter((x) => !known.has(x));
  const good = list.filter((x) => known.has(x));
  if (!good.length) return `I need at least one configuration item from the service map (for example ${[...known].slice(0, 4).join(', ')}).${unknown.length ? ` Unknown: ${unknown.join(', ')}.` : ''}`;
  const t = parseWhen(start, settings);
  if (!Number.isFinite(t)) return `I could not read the start time "${String(start).slice(0, 40)}", or it does not exist in ${tz}. Use "YYYY-MM-DD HH:mm" (${zoneLabel(tz)}) or a weekday and time such as "Saturday 01:30".`;
  const dur = Math.max(5, Math.min(7 * 24 * 60, Number(durationMinutes) || 60));
  const end = t + dur * MIN;
  const vis = await visibility(changes);
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const keyOf = (id) => { const c = byId[id]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const r = extras.whatIf({ topology, changes: asEngineChanges(changes), candidate: { key: 'WHAT-IF', cis: good, start: t, end }, bufferMin: BUFFER_MIN, now: Date.now() });
  const head = `What-if: ${good.join(', ')} down ${range(t, end, tz)} (${zoneLabel(tz, t)}), plus a ${BUFFER_MIN}-minute rollback buffer. Services that depend on it: ${r.servicesTouched.join(', ') || 'none'}.${unknown.length ? ` Ignored unknown items: ${unknown.join(', ')}.` : ''}`;
  return [head, ...placeNotes(t, end, windows, tz), ...whatIfLines(r, 'This work', tz, keyOf), 'Nothing was saved.'].join('\n');
}

export async function whatIfMoveText({ issueKey, newStart }) {
  const { topology, changes, settings, windows } = await readState();
  const tz = safeZone(settings.tz);
  const notFound = `${issueKey} is not in the Last Path change schedule, or you cannot see it.`;
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); } catch (e) { return notFound; }
  const ch = changes.find((c) => c.id === basics.id);
  if (!ch) return notFound;
  const t = parseWhen(newStart, settings);
  if (!Number.isFinite(t)) return `I could not read the new start "${String(newStart).slice(0, 40)}", or it does not exist in ${tz}. Use "YYYY-MM-DD HH:mm" (${zoneLabel(tz)}) or a weekday and time such as "Sunday 02:00".`;
  const end = t + (ch.end - ch.start);
  const vis = await visibility(changes);
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  const keyOf = (id) => { const c = byId[id]; const d = c ? display(c, vis) : null; return d && d.visible ? d.key : 'a work item you cannot see'; };
  const others = asEngineChanges(changes.filter((c) => c.id !== ch.id));
  const r = extras.whatIf({ topology, changes: others, candidate: { key: ch.id, cis: ch.cis, start: t, end }, bufferMin: BUFFER_MIN, now: Date.now() });
  const notes = placeNotes(t, end, windows, tz);
  if (ch.start <= Date.now()) notes.unshift(`${basics.key} has already started, so it cannot be moved.`);
  return [`What-if: ${basics.key} moved from ${range(ch.start, ch.end, tz)} to ${range(t, end, tz)} (${zoneLabel(tz, t)}).`, ...notes, ...whatIfLines(r, basics.key, tz, keyOf), 'Nothing was saved. To move it for real, ask CAB Prep to propose a re-slot or edit the window in the work item.'].join('\n');
}

// ---------------------------------------------------------------- CAB pack
const txt = (t) => ({ type: 'text', text: String(t) });
const para = (...parts) => ({ type: 'paragraph', content: parts.map((p) => (typeof p === 'string' ? txt(p) : p)) });
const cell = (t, header) => ({ type: header ? 'tableHeader' : 'tableCell', content: [para(String(t))] });
const table = (head, rows) => ({ type: 'table', attrs: { isNumberColumnEnabled: false, layout: 'default' }, content: [
  { type: 'tableRow', content: head.map((h) => cell(h, true)) },
  ...rows.map((r) => ({ type: 'tableRow', content: r.map((c) => cell(c, false)) })),
] });
const heading = (t, level = 2) => ({ type: 'heading', attrs: { level }, content: [txt(t)] });
const MAX_LINKS = 30;

// Jira rejects descriptions over 32,767 characters of ADF JSON: tables are cut to the first rows, then the facts table
// is dropped, until the pack fits.
const ADF_MAX = 30000;
// Keep the header and the first `max` rows of an ADF table, then one row saying how many were left out.
const capTable = (t, max) => {
  const [head, ...rows] = t.content;
  if (rows.length <= max) return t;
  const cols = head.content.length;
  const more = { type: 'tableRow', content: [cell(`… and ${rows.length - max} more on the Last Path board`, false), ...Array.from({ length: cols - 1 }, () => cell('', false))] };
  return { ...t, content: [head, ...rows.slice(0, max), more] };
};
const isFactsTable = (n) => n.type === 'table' && JSON.stringify(n.content[0]).includes('"Group"');

export async function cabPack({ accountId }, windowName) {
  const b = await board({ persist: false });
  if (b.empty) throw new Error('No changes are tracked yet.');
  const [settings, changes] = await Promise.all([store.getSettings(), store.listChanges()]);
  // The pack goes to the demo project, or else to the project of the first tracked change the person can see.
  let projectKey = settings.projectKey;
  if (!projectKey) {
    const vis = await visibility(changes);
    const first = changes.find((c) => vis.map[c.id]);
    projectKey = first ? vis.map[first.id].projectKey : null;
  }
  if (!projectKey) throw new Error('There is no project to write the CAB pack to: track at least one change you can see.');
  let perm;
  try { perm = await jira.myPermissions(['CREATE_ISSUES', 'LINK_ISSUES'], { projectKey }); } catch (e) { throw new Error(`Could not check your permissions: ${e.message}`); }
  if (!perm.CREATE_ISSUES) throw new Error(`You need permission to create work items in ${projectKey}.`);
  // A double click (or a retry after a slow first call) must not create two packs.
  if (!(await store.claim(`cabpack:${accountId || 'anon'}`, { value: 1, unit: 'MINUTES' }))) throw new Error('A CAB pack was just created; wait a minute before creating another.');
  const want = String(windowName || '').toLowerCase();
  const matched = want ? b.windows.filter((w) => w.name.toLowerCase().includes(want)) : [];
  const scope = matched.length ? matched : b.windows;
  // Everyone who can see the project reads the pack: name only changes from this project without issue security.
  const nameIn = await publicNamer(changes, projectKey);
  const keyToId = Object.fromEntries(changes.map((c) => [c.key, c.id]));
  const nameOfShown = (x) => (x.key && keyToId[x.key] ? nameIn(keyToId[x.key]) : 'a restricted change');
  const isPublic = (x) => Boolean(x.key && keyToId[x.key] && nameIn(keyToId[x.key]) === x.key);
  const content = [
    para(`Prepared by Last Path. Times are ${b.zone}; verdicts include a ${b.bufferMin}-minute rollback buffer. A plain change calendar shows ${b.totals.naive} overlap warnings between changes on the same service; Last Path finds ${b.totals.collisions} real outage(s) (about ${money(b.totals.costAtRisk)} at risk), ${b.totals.exposures} case(s) with no redundancy left and ${b.totals.alone} planned outage(s).`),
  ];
  if (!matched.length && want) content.push(para(`No window matches "${String(windowName).slice(0, 40)}", so the pack covers every upcoming window.`));
  const linked = new Set();
  for (const w of scope) {
    content.push(heading(w.label, 2));
    if (w.collisions.length) {
      content.push(heading('Outages to resolve', 3));
      content.push(table(['Changes', 'Services down', 'When', 'Items down together', 'At risk'], w.collisions.map((c) => [c.changes.map(nameOfShown).join(' + '), c.services.map((s) => `${s.name} (${s.minutes} min)`).join(', '), c.when, c.lastPath.join(', '), money(c.costAtRisk)])));
      const runUps = w.collisions.flatMap((c) => c.runUps || []);
      if (runUps.length) content.push(para(`Just before and after these outages: ${runUps.map((r) => r.services.map((s) => `${s.name} has no spare for ${s.minutes} min`).join(', ')).join('; ')}.`));
    }
    if (w.exposures.length) {
      content.push(heading('No redundancy left', 3));
      content.push(table(['Changes', 'Services with no spare', 'When', 'Everything depends on'], w.exposures.map((e) => [e.changes.map(nameOfShown).join(' + '), e.services.map((s) => s.name).join(', '), e.when, e.singlePoints.join(', ')])));
    }
    if (w.alone.length) {
      content.push(heading('Planned outages (approve as downtime)', 3));
      content.push(table(['Change', 'Services down', 'When'], w.alone.map((a) => [nameOfShown(a.changes[0]), a.services.map((s) => s.name).join(', '), a.when])));
    }
    if (!w.collisions.length && !w.exposures.length && !w.alone.length) content.push(para('Every change in this window is safe as scheduled.'));
    for (const ev of [...w.collisions, ...w.exposures, ...w.alone]) for (const x of ev.changes) if (isPublic(x)) linked.add(x.key);
  }
  if (b.facts && b.facts.length) {
    content.push(heading('Facts to verify before the CAB', 2));
    content.push(table(['Group', 'If the recorded redundancy is wrong'], b.facts.map((f) => [`${f.groupName} (recorded: ${f.k} of ${f.n})`, f.sentence])));
  }
  content.push(para(accountId ? 'Requested by ' : 'Created ', ...(accountId ? [jira.mention(accountId), txt(' with Last Path.')] : [txt('with Last Path.')])));
  let adf = { type: 'doc', version: 1, content };
  for (const max of [12, 6, 3]) {
    if (JSON.stringify(adf).length <= ADF_MAX) break;
    adf = { ...adf, content: content.map((n) => (n.type === 'table' ? capTable(n, max) : n)) };
  }
  if (JSON.stringify(adf).length > ADF_MAX) adf = { ...adf, content: adf.content.filter((n) => !isFactsTable(n)) };
  const types = await jira.issueTypeCandidates(projectKey);
  const task = types.find((t) => ['Task', 'Story'].includes(String(t.untranslatedName || t.name))) || types[0];
  const title = `CAB pack: ${scope.length === 1 ? scope[0].name : 'upcoming change windows'} (${fmt(Date.now(), safeZone(settings.tz))})`;
  const issue = await jira.createIssueAdf(projectKey, task.id, title, adf);
  let links = 0;
  let failed = 0;
  const toLink = [...linked];
  if (perm.LINK_ISSUES) {
    for (const k of toLink.slice(0, MAX_LINKS)) {
      // eslint-disable-next-line no-await-in-loop
      try { await jira.linkIssues(issue.key, k); links += 1; } catch (e) { failed += 1; console.warn('link failed', e.message); }
    }
  }
  return { key: issue.key, links, notLinked: toLink.length - links, linkPermission: !!perm.LINK_ISSUES, failed, windows: scope.length, shortened: JSON.stringify(adf).length < JSON.stringify({ type: 'doc', version: 1, content }).length };
}

export async function cabPackText(ctx, windowName) {
  const r = await cabPack(ctx, windowName);
  const extra = !r.linkPermission ? ' It is not linked to the changes because you cannot link work items in that project.' : (r.notLinked ? ` ${r.notLinked} change(s) were not linked.` : '');
  return `Created the CAB pack ${r.key} covering ${r.windows} window(s), linked to ${r.links} change(s).${extra}`;
}
