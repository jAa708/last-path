// Domain operations shared by the UI resolvers and the Rovo agent actions.
import * as engine from '../engine/index.js';
import * as demo from '../engine/demo.js';
import * as store from './store.js';
import * as jira from './jira.js';

const DAY = 24 * 60 * 60 * 1000;

// ---------- time helpers (the backend has no browser: format in the tz saved at setup) ----------
export function fmt(ms, tz = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
  } catch (e) {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}
export function fmtTime(ms, tz = 'UTC') {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(ms); } catch (e) { return fmt(ms, tz); }
}

function tzOffsetMs(utcMs, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(utcMs).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return asUtc - utcMs;
}

// Next Saturday 00:00 in the given time zone (at least 24 h ahead so the demo always sits in the future).
export function nextSaturday(nowMs, tz) {
  let zone = tz;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch (e) { zone = 'UTC'; }
  const local = new Date(nowMs + tzOffsetMs(nowMs, zone));
  const dow = local.getUTCDay();
  let add = (6 - dow + 7) % 7;
  if (add < 2) add += 7; // on Friday or Saturday use the following week, so the whole demo is comfortably ahead
  const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + add, 0, 0, 0);
  return { ms: guess - tzOffsetMs(guess, zone), tz: zone };
}

// ---------- loading ----------
async function loadAll() {
  const [topology, windows, changesMap, settings] = await Promise.all([store.getTopology(), store.getWindows(), store.getChanges(), store.getSettings()]);
  const changes = Object.values(changesMap).sort((a, b) => a.start - b.start || a.key.localeCompare(b.key));
  return { topology, windows, changesMap, changes, settings };
}

function svcDescr(ev) {
  return ev.services.map((s) => s.name).join(', ');
}

function decorateEvent(ev, byKey, tz) {
  return {
    id: ev.id,
    type: ev.type,
    changes: ev.changes.map((k) => ({ key: k, summary: (byKey[k] && byKey[k].summary) || k, cis: (byKey[k] && byKey[k].cis) || [] })),
    start: ev.start,
    end: ev.end,
    when: `${fmt(ev.start, tz)} – ${fmtTime(ev.end, tz)}`,
    services: ev.services.map((s) => ({ id: s.id, name: s.name, minutes: Math.round(s.minutes), users: s.users, cutSets: s.cutSets })),
    costAtRisk: ev.costAtRisk,
    usersAffected: ev.usersAffected,
    lastPath: [...new Set(ev.services.flatMap((s) => s.cutSets[0] || []))],
  };
}

function bucketOf(ms, windows) {
  const w = windows.find((x) => x.type !== 'freeze' && ms >= x.start && ms < x.end);
  return w ? w.id : 'other';
}

// ---------- board ----------
export async function board() {
  const { topology, windows, changes, settings } = await loadAll();
  const tz = settings.tz || 'UTC';
  if (!changes.length) return { empty: true, settings, windows: [], changes: [], totals: { collisions: 0, exposures: 0, alone: 0, naive: 0, changes: 0 } };
  const res = engine.analyze({ topology, changes, bufferMin: settings.bufferMin || 30 });
  const byKey = Object.fromEntries(changes.map((c) => [c.key, c]));
  const decorated = {
    collisions: res.collisions.map((e) => decorateEvent(e, byKey, tz)),
    exposures: res.exposures.map((e) => decorateEvent(e, byKey, tz)),
    alone: res.alone.map((e) => decorateEvent(e, byKey, tz)),
  };
  const buckets = [...windows.filter((w) => w.type !== 'freeze'), { id: 'other', name: 'Outside maintenance windows', type: 'other' }]
    .map((w) => ({ ...w, label: w.start ? `${w.name} · ${fmt(w.start, tz)} – ${fmtTime(w.end, tz)}` : w.name, collisions: [], exposures: [], alone: [], changes: [], naive: 0 }));
  const find = (id) => buckets.find((b) => b.id === id);
  for (const type of ['collisions', 'exposures', 'alone']) for (const ev of decorated[type]) find(bucketOf(ev.start, windows))[type].push(ev);
  for (const c of changes) find(bucketOf(c.start, windows)).changes.push(c.key);
  for (const n of res.naive) find(bucketOf(byKey[n.changes[0]].start, windows)).naive += 1;
  const list = changes.map((c) => ({
    key: c.key,
    summary: c.summary,
    cis: c.cis,
    start: c.start,
    end: c.end,
    when: `${fmt(c.start, tz)} – ${fmtTime(c.end, tz)}`,
    status: (res.perChange[c.key] || {}).status || 'green',
    partners: (res.perChange[c.key] || {}).partners || [],
  }));
  return {
    empty: false,
    settings,
    windows: buckets.filter((b) => b.changes.length),
    changes: list,
    totals: { collisions: res.collisions.length, exposures: res.exposures.length, alone: res.alone.length, naive: res.naiveCount, changes: changes.length,
      costAtRisk: res.collisions.reduce((a, c) => a + c.costAtRisk, 0) },
  };
}

// ---------- one change (issue panel, Rovo "explain") ----------
export async function issueView(key) {
  const { topology, changes, changesMap, settings } = await loadAll();
  const tz = settings.tz || 'UTC';
  const ch = changesMap[key];
  const cis = (topology.cis || []).map((c) => ({ id: c.id, label: `${c.id} · ${c.type}` }));
  if (!ch) return { tracked: false, key, cis, tz };
  const bufferMin = settings.bufferMin || 30;
  const res = engine.analyze({ topology, changes, bufferMin });
  const solo = engine.analyze({ topology, changes: [ch], bufferMin });
  const byKey = Object.fromEntries(changes.map((c) => [c.key, c]));
  const mine = (arr) => arr.filter((e) => e.changes.includes(key)).map((e) => decorateEvent(e, byKey, tz));
  const servicesTouched = engine.compileServices(topology).filter((s) => ch.cis.some((ci) => s.cis.has(ci))).map((s) => s.name);
  return {
    tracked: true,
    key,
    tz,
    cis,
    change: { ...ch, when: `${fmt(ch.start, tz)} – ${fmtTime(ch.end, tz)}` },
    status: (res.perChange[key] || {}).status || 'green',
    aloneVerdict: solo.alone.length ? { safe: false, services: solo.alone.flatMap((e) => e.services.map((s) => s.name)) } : { safe: true },
    servicesTouched,
    collisions: mine(res.collisions),
    exposures: mine(res.exposures),
    alone: mine(res.alone),
  };
}

export async function saveChange(key, { start, end, cis }) {
  if (!key || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('A change needs a start before its end.');
  const topology = await store.getTopology();
  const known = new Set((topology.cis || []).map((c) => c.id));
  const clean = [...new Set(cis || [])].filter((c) => known.has(c));
  if (!clean.length) throw new Error('Pick at least one configuration item the change works on.');
  const changes = await store.getChanges();
  const summary = changes[key] ? changes[key].summary : await jira.getIssueSummary(key);
  changes[key] = { ...(changes[key] || {}), key, summary, start, end, cis: clean };
  await store.setChanges(changes);
  try { await jira.setPlannedProperty(key, { start, end, cis: clean }); } catch (e) { console.warn('property write failed', key, e.message); }
  return issueView(key);
}

export async function removeChange(key) {
  const changes = await store.getChanges();
  delete changes[key];
  await store.setChanges(changes);
  return issueView(key);
}

// ---------- re-slot ----------
export async function propose() {
  const { topology, windows, changes, settings } = await loadAll();
  const tz = settings.tz || 'UTC';
  const plan = engine.proposeReslot({ topology, changes, windows, bufferMin: settings.bufferMin || 30, now: Date.now() });
  const id = `plan-${Date.now().toString(36)}`;
  const moves = plan.moves.map((m) => ({ ...m, fromLabel: `${fmt(m.from.start, tz)} – ${fmtTime(m.from.end, tz)}`, toLabel: `${fmt(m.to.start, tz)} – ${fmtTime(m.to.end, tz)}` }));
  const pending = { id, createdAt: Date.now(), moves, before: plan.before, after: plan.after };
  await store.setPendingPlan(pending);
  return pending;
}

export async function apply(planId, actorAccountId) {
  const pending = await store.getPendingPlan();
  if (!pending || pending.id !== planId) throw new Error('That plan is no longer current. Propose a new re-slot first.');
  if (Date.now() - pending.createdAt > 60 * 60 * 1000) throw new Error('That plan is older than an hour. Propose a new re-slot first.');
  const changes = await store.getChanges();
  for (const m of pending.moves) {
    const c = changes[m.key];
    if (!c || c.start !== m.from.start) throw new Error(`${m.key} changed since the plan was made. Propose a new re-slot first.`);
  }
  const settings = await store.getSettings();
  const tz = settings.tz || 'UTC';
  for (const m of pending.moves) changes[m.key] = { ...changes[m.key], start: m.to.start, end: m.to.end };
  await store.setChanges(changes);
  await store.setPendingPlan(null);
  const applied = [];
  for (const m of pending.moves) {
    const note = [
      `Last Path re-slot: moved from ${fmt(m.from.start, tz)} to ${fmt(m.to.start, tz)} (${m.window}).`,
      `Why: ${m.reason}`,
    ];
    let commented = true;
    try { await jira.addComment(m.key, note); } catch (e) { commented = false; console.warn('comment failed', m.key, e.message); }
    try { await jira.setPlannedProperty(m.key, { start: m.to.start, end: m.to.end, cis: changes[m.key].cis }); } catch (e) { console.warn('property write failed', m.key, e.message); }
    applied.push({ key: m.key, toLabel: m.toLabel, commented });
  }
  // No account ids are stored (no personal data in app storage); Jira's own comment history records who applied it.
  await store.appendMoveLog(pending.moves.map((m) => ({ key: m.key, from: m.from, to: m.to, reason: m.reason, at: Date.now() })));
  return { applied };
}

// ---------- setup (admin page) ----------
export async function setup() {
  const [topology, settings, windows, changes] = await Promise.all([store.getTopology(), store.getSettings(), store.getWindows(), store.getChanges()]);
  const groups = (topology.groups || []).map((g) => ({ id: g.id, name: g.name, k: g.k, n: g.of.length, members: g.of.map((m) => (typeof m === 'string' ? m.replace(/^ci:/, '') : (m.all || []).map((x) => x.replace(/^ci:/, '')).join(' + '))) }));
  const services = (topology.services || []).map((s) => ({ id: s.id, name: s.name, users: s.users, costPerHour: s.costPerHour }));
  return { settings, groups, services, ciCount: (topology.cis || []).length, windows, changeCount: Object.keys(changes).length };
}

export async function seed({ projectKey, tz }) {
  const settings = await store.getSettings();
  if (settings.seeded && settings.projectKey) return { alreadySeeded: true, projectKey: settings.projectKey, count: (settings.issueKeys || []).length };
  if (!projectKey) throw new Error('Choose a project for the demo changes.');
  const { ms: saturday, tz: zone } = nextSaturday(Date.now(), tz || 'UTC');
  const planned = demo.changes(saturday);
  const items = planned.map((c) => ({
    summary: c.summary,
    description: [
      `Planned: ${fmt(c.start, zone)} – ${fmtTime(c.end, zone)} (${zone}).`,
      `Configuration items: ${c.cis.join(', ')}.`,
      'Demo change created by Last Path. The app keeps the planned window in its own storage and in the issue property "last-path".',
    ],
  }));
  // Try the best issue type first (a JSM Change type, then Task...). If a type needs fields we do not fill and
  // nothing was created, fall back to the next one.
  let type = null;
  let keys = null;
  let lastError = null;
  for (const candidate of (await jira.issueTypeCandidates(projectKey)).slice(0, 4)) {
    try {
      keys = await jira.createIssues(projectKey, candidate.id, items);
      type = candidate;
      break;
    } catch (e) {
      lastError = e;
      if (e.created && e.created.length) throw new Error(`Created only ${e.created.length} of ${items.length} demo changes: ${e.message}`);
    }
  }
  if (!keys) throw lastError || new Error('Could not create the demo changes.');
  if (keys.length !== planned.length) throw new Error(`Created ${keys.length} of ${planned.length} demo changes.`);
  const changes = {};
  planned.forEach((c, i) => { changes[keys[i]] = { key: keys[i], ref: c.ref, summary: c.summary, start: c.start, end: c.end, cis: c.cis, demo: true }; });
  await store.setTopology(demo.topology());
  await store.setWindows(demo.windows(saturday));
  await store.setChanges(changes);
  await store.setSettings({ ...settings, seeded: true, projectKey, tz: zone, bufferMin: 30, saturday, seededAt: Date.now(), issueKeys: keys, issueType: type.name });
  await Promise.all(keys.map((k, i) => jira.setPlannedProperty(k, { start: planned[i].start, end: planned[i].end, cis: planned[i].cis }).catch(() => null)));
  return { alreadySeeded: false, projectKey, count: keys.length, issueType: type.name };
}

// Put the demo back to its starting state (topology and planned times); keeps the same Jira issues.
export async function resetDemo() {
  const settings = await store.getSettings();
  if (!settings.seeded) throw new Error('Load the demo first.');
  const { ms: saturday } = nextSaturday(Date.now(), settings.tz || 'UTC');
  const planned = demo.changes(saturday);
  const changes = await store.getChanges();
  const keys = settings.issueKeys || [];
  planned.forEach((c, i) => { if (keys[i]) changes[keys[i]] = { key: keys[i], ref: c.ref, summary: c.summary, start: c.start, end: c.end, cis: c.cis, demo: true }; });
  await store.setTopology(demo.topology());
  await store.setWindows(demo.windows(saturday));
  await store.setChanges(changes);
  await store.setSettings({ ...settings, saturday });
  await store.setPendingPlan(null);
  return setup();
}

export async function setGroupK(groupId, k) {
  const topology = await store.getTopology();
  const g = (topology.groups || []).find((x) => x.id === groupId);
  if (!g) throw new Error('Unknown redundancy group.');
  const kk = Number(k);
  if (!Number.isInteger(kk) || kk < 1 || kk > g.of.length) throw new Error(`k must be between 1 and ${g.of.length}.`);
  g.k = kk;
  await store.setTopology(topology);
  return setup();
}

// ---------- text for the Rovo agent ----------
const money = (n) => `$${Math.round(n).toLocaleString('en-US')}`;

export async function collisionsText() {
  const b = await board();
  if (b.empty) return 'No changes are tracked yet. An admin can load the demo in Apps > Manage apps > Last Path setup.';
  const lines = [];
  lines.push(`Tracked changes: ${b.totals.changes}. A plain change calendar shows ${b.totals.naive} overlap warnings; Last Path finds ${b.totals.collisions} real outage(s), ${b.totals.exposures} loss(es) of all redundancy and ${b.totals.alone} planned single-change outage(s).`);
  for (const w of b.windows) {
    if (!w.collisions.length && !w.exposures.length && !w.alone.length) continue;
    lines.push(`\n${w.label}:`);
    for (const c of w.collisions) {
      lines.push(`- OUTAGE: ${c.changes.map((x) => `${x.key} (${x.summary})`).join(' + ')} together take down ${svcDescr(c)} ${c.when} (${c.services.map((s) => `${s.name} ${s.minutes} min`).join(', ')}; about ${money(c.costAtRisk)} at risk). Last path cut: ${c.lastPath.join(', ')}.`);
    }
    for (const e of w.exposures) lines.push(`- NO REDUNDANCY LEFT (still up): ${e.changes.map((x) => x.key).join(' + ')} leave ${svcDescr(e)} on a single path ${e.when}.`);
    for (const a of w.alone) lines.push(`- PLANNED OUTAGE (single change): ${a.changes[0].key} (${a.changes[0].summary}) takes ${svcDescr(a)} down ${a.when}.`);
  }
  const ok = b.changes.filter((c) => c.status === 'green').length;
  lines.push(`\n${ok} change(s) are safe as scheduled.`);
  return lines.join('\n');
}

export async function changeText(key) {
  const v = await issueView(key);
  if (!v.tracked) return `${key} is not in the Last Path change schedule.`;
  const lines = [`${key} "${v.change.summary}" works on ${v.change.cis.join(', ')} ${v.change.when}. Services that depend on it: ${v.servicesTouched.join(', ') || 'none'}.`];
  lines.push(v.aloneVerdict.safe ? 'On its own it is safe: every affected service keeps a working path.' : `On its own it takes down ${v.aloneVerdict.services.join(', ')} (a planned outage).`);
  for (const c of v.collisions) lines.push(`Together with ${c.changes.filter((x) => x.key !== key).map((x) => `${x.key} (${x.summary})`).join(' + ')} it takes down ${svcDescr(c)} ${c.when}: the last path (${c.lastPath.join(', ')}) is cut.`);
  for (const e of v.exposures) lines.push(`Together with ${e.changes.filter((x) => x.key !== key).map((x) => x.key).join(' + ')} it leaves ${svcDescr(e)} without redundancy ${e.when}.`);
  if (!v.collisions.length && !v.exposures.length) lines.push('It does not combine with any other scheduled change into an outage.');
  return lines.join('\n');
}

export async function proposeText() {
  const p = await propose();
  if (!p.moves.length) return `No re-slot needed or possible right now (collisions: ${p.before.collisions}).`;
  const lines = [`Plan ${p.id}: ${p.moves.length} move(s) clear ${p.before.collisions - p.after.collisions} of ${p.before.collisions} outage(s) (${money(p.before.costAtRisk)} at risk before, ${money(p.after.costAtRisk)} after).`];
  for (const m of p.moves) lines.push(`- Move ${m.key} "${m.summary}" from ${m.fromLabel} to ${m.toLabel} (${m.window}). ${m.reason}`);
  lines.push(`To apply it, ask the user to confirm, then call apply-reslot with planId ${p.id}.`);
  return lines.join('\n');
}

export async function applyText(planId, accountId) {
  const r = await apply(planId, accountId);
  return `Applied ${r.applied.length} move(s): ${r.applied.map((a) => `${a.key} now ${a.toLabel}${a.commented ? '' : ' (comment not added)'}`).join('; ')}. Each work item got a comment explaining why.`;
}

export { DAY };
