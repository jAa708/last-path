// Features added on top of the core board: sidebar verdict, bring-your-own map, map health, what-if tools (Rovo and
// MCP) and the CAB pack. Same rules as service.js: setup is admin-only, names only for what the viewer can see, and
// the what-if tools refresh stale source data but never save the hypothetical work.
import { prepareMapRefresh, refreshIfDue } from './source.js';
import { mapDiff } from './assetsMap.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolveScope } from './scope.js';
import { configuredCab } from './cabSettings.js';
import { fmt, range, safeZone, zoneLabel, parseTime, plural } from './time.js';
export { parseWhen } from './time.js';
import { defaultRules, materialize, schedulingWindows } from './windows.js';
import * as demo from '../engine/demo.js';
import * as extras from '../engine/extras.js';
import * as store from './store.js';
import * as jira from './jira.js';
import { basis, batchName, caseDowntimeText, checkBatch, readWork } from './work.js';
import { displayWork } from './demoState.js';
import { ciMatcher, isPinned, searchPinnedMessage } from './fields.js';
import {
  pricing, loadAll, keepDemoFresh, visibility, display, asEngineChanges, requireAdmin, syncQuietly, board, setupView, currentVerdict, completedAt, outageCount, lastPathText, namedList, phaseItems, zoneEstablished, refreshPins, scheduleWarning, rollingMessage, boundedText, compareMapVerdicts,
} from './service.js';

const MIN = 60 * 1000;
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;

// ---------------------------------------------------------------- sidebar lozenge (jira:issueContext)
const LOZENGE = {
  outage: { label: 'Outage', type: 'removed' },
  'no-redundancy': { label: 'No redundancy left', type: 'moved' },
  'planned-outage': { label: 'Planned outage', type: 'new' },
  safe: { label: 'Safe', type: 'success' },
  unchecked: { label: 'Not checked', type: 'default' },
  done: { label: 'Done', type: 'default' },
};
export async function issueStatus(issueId) {
  if (!issueId) return {};
  const id = String(issueId);
  const [v, revision, settings] = await Promise.all([store.getVerdict(id), store.getRevision(), store.getSettings()]);
  // A read-only projection can advance the demo without advancing the stored revision. Let the
  // same projection as issueView decide those statuses, even when an old receipt looks current.
  const canReuse = !settings.seeded && !settings.autoWindows && !settings.resetting && !settings.removal
    && v?.revision === revision && v.validUntil > Date.now() && v.version === 3 && v.currentVerdict;
  // The Jira property preserves historical outages. Only a distinct live
  // verdict can describe what remains after a shorter partner has finished.
  const change = canReuse ? await store.getChange(id) : null;
  const current = change && await store.getRevision() === revision && v.validUntil > Date.now();
  const verdict = current ? (completedAt(change, Date.now(), settings.bufferMin) ? 'done' : v.currentVerdict) : await currentVerdict(id);
  if (!verdict) return {};
  const l = LOZENGE[verdict] || { label: 'Scheduled', type: 'default' };
  return { status: { type: 'lozenge', value: { label: l.label, type: l.type } } };
}

// ---------------------------------------------------------------- map health and import (admin)
export async function mapHealth() {
  await requireAdmin();
  const topology = await store.getTopology();
  if (!(topology.services || []).length) return { empty: true };
  const health = extras.mapHealth(topology);
  // The table shows the eight highest-impact rows. Repeated service names
  // in the other rows can fill a Forge response even for a small map.
  // Bound repeated identifiers and shared-fate descriptions as well. Keep
  // complete rows and leave room for the envelope under the 5 MB limit.
  health.blastRadius = health.blastRadius.slice(0, 8);
  for (const section of ['singlePoints', 'blastRadius', 'sharedFate']) {
    let room = 1_500_000;
    const rows = health[section];
    const stop = rows.findIndex((row) => {
      room -= bytes(row) + 1;
      return room < 0;
    });
    if (stop >= 0) {
      health.shortened = true;
      health[section] = rows.slice(0, stop);
    }
  }
  return health;
}

export const TINY_SAMPLE = [
  '# Click Preview to see how Last Path reads a map. Replacing the demo map is optional.',
  'type,id,name,extra',
  'service,checkout,Checkout,users=5000;costPerHour=20000;offHoursCostPerHour=15000',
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

function orphansFor(topology, changes) {
  const known = new Set(((topology && topology.cis) || []).map((c) => c.id));
  return changes.map((c) => [c.id, c.cis.filter((ci) => !known.has(ci)).sort()])
    .filter(([, missing]) => missing.length).sort(([a], [b]) => String(a).localeCompare(String(b)));
}

// Bind a preview to both sides of the replacement. The text and the
// *current* map version must still match, even if every CI has the same ID.
// The second half also detects swaps that leave the orphan count unchanged.
const fingerprint = (text) => createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 32);
const mapFingerprint = (text, settings) => fingerprint(JSON.stringify([settings?.topologyVersion || 0, text]));
const orphanFingerprint = (orphans) => fingerprint(JSON.stringify(orphans));

export async function importPreview(text, topologyVersion) {
  await requireAdmin();
  return previewMap(String(text ?? ''), { topologyVersion });
}

// All sources use one parser, one read of the original map and schedule,
// and the same stale-preview and orphan checks. Assets is always read on
// the server. An admin payload cannot supply the graph for that source.
export async function previewMap(text, { assets, topologyVersion, deadline } = {}) {
  const result = extras.importMap(assets?.topology || text);
  if (assets) {
    result.format = 'assets';
    result.suggestions = [];
    result.report.warnings.unshift(...assets.warnings);
  }
  const prepared = result.ok ? await prepareMapRefresh(result.topology, deadline) : null;
  if (prepared && topologyVersion !== undefined && topologyVersion !== (prepared.settings.topologyVersion || 0)) {
    throw new Error('The service map changed. Reload Last Path setup before editing it.');
  }
  const diff = prepared ? mapDiff(prepared.currentTopology, result.topology, !!assets) : null;
  const verdicts = prepared ? await compareMapVerdicts(prepared, result.topology, deadline) : null;
  const orphans = prepared ? orphansFor(result.topology, prepared.changes) : [];
  return { ...result, diff, verdicts, orphans: orphans.length, previewHash: mapFingerprint(text, prepared?.settings) + orphanFingerprint(orphans) };
}

function validatedMap(input) {
  const result = extras.importMap(input);
  if (!result.ok) throw new Error(`The map has errors. ${result.report.errors.slice(0, 3).join(' ')}`);
  return result;
}

export async function importApply(text, acceptIds, force, browserTz, previewHash) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  return replaceMap(String(text ?? ''), { acceptIds, force, browserTz, previewHash, deadline });
}

export async function replaceMap(text, { acceptIds, force, browserTz, previewHash, deadline, assets, scheduled }) {
  // The resolver always supplies a hash (empty when missing). Direct backend
  // callers without a preview can still validate and import in a single step.
  const stale = assets ? 'The Assets map changed or its preview is missing. Click Preview again.'
    : 'The service map or its text changed, or the preview is missing. Click Preview again.';
  if (previewHash !== undefined && (typeof previewHash !== 'string' || !/^[a-f0-9]{64}$/.test(previewHash)
    || !previewHash.startsWith(mapFingerprint(text, await store.getSettings())))) {
    throw new Error(stale);
  }
  const result = validatedMap(assets?.topology || text);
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
  if (topology !== result.topology) topology = validatedMap(topology).topology;
  setupView(topology, {}, [], []); // Fail before saving if setup cannot display the map.
  // Keep network reads outside the writer. Check the resulting snapshot
  // under the lock before using its orphan list or publishing its rows.
  const prepared = await prepareMapRefresh(topology, deadline - (assets ? 3000 : 10_000));
  const saved = await store.withWriter(async () => {
    const [settings, windows, revision] = await Promise.all([store.getSettings(), store.getWindows(), store.getRevision()]);
    if (settings.mapSource === 'assets' && !assets) throw new Error('Edit the map in Assets and click Read again, or choose “Edit in Last Path instead”.');
    if (assets && Date.now() + 1500 >= deadline) throw new Error('The Assets read timed out. Narrow the service query or try again.');
    if (scheduled && (settings.mapSource !== 'assets' || settings.topologyVersion !== scheduled.topologyVersion)) throw new Error(stale);
    if (previewHash !== undefined && !previewHash.startsWith(mapFingerprint(text, settings))) throw new Error(stale);
    if (revision !== prepared.revision || settings.syncGeneration !== prepared.syncGeneration) {
      throw new Error('The schedule changed while checking the map. Click Preview again.');
    }
    const orphans = orphansFor(topology, prepared.changes);
    // An existing gap must not freeze every future refresh. An automatic
    // read must never extend that gap, even by one item on the same row.
    let unconfirmed = orphans.length;
    if (scheduled && orphans.length) {
      const previous = new Map(orphansFor(prepared.currentTopology, prepared.currentChanges));
      unconfirmed = orphans.filter(([id, items]) => items.some((ci) => !previous.get(id)?.includes(ci))).length;
    } else if (force === true && (previewHash === undefined || previewHash.endsWith(orphanFingerprint(orphans)))) {
      unconfirmed = 0;
    }
    if (unconfirmed) {
      throw new Error(`${unconfirmed} tracked change${unconfirmed === 1 ? ' now takes' : 's now take'} down items outside this map. Preview again to review them.`);
    }
    // Preserve explicit UTC too, including sites created before the tzSet flag.
    const established = zoneEstablished(settings, windows);
    const tz = safeZone(established ? settings.tz : browserTz);
    const next = { ...settings, tz, tzSet: true, mapSource: assets ? 'assets' : 'import', topologyVersion: (settings.topologyVersion || 0) + 1 };
    if (assets) next.assets = { config: assets.config, schemaName: assets.schemaName, readAt: Date.now(), error: '' };
    else delete next.assets;
    delete next.sourceCursor;
    if (prepared.settings.source.lastSync) next.source = { ...settings.source, lastSync: prepared.settings.source.lastSync };
    let initialWindows;
    if (!settings.seeded) {
      next.windowRules ??= defaultRules();
      next.freezes ??= [];
      delete next.autoWindows;
      delete next.saturday;
      initialWindows = materialize(next);
    }
    let importedTeam;
    if (settings.seeded) {
      const backup = await store.teamSetup();
      const team = backup.settings;
      importedTeam = { ...team, mapSource: next.mapSource, tz: team?.tzSet || team?.mapSource || team?.windowRules ? team.tz : tz, tzSet: true };
      if (assets) importedTeam.assets = next.assets;
      else delete importedTeam.assets;
      importedTeam.windowRules ??= defaultRules();
      importedTeam.freezes ??= [];
    }
    if (prepared.rows.length) {
      await store.publish(prepared.rows, [], next, { mapImport: { topology, windows: initialWindows, importedTeam } });
    } else await store.commitMap(topology, next, initialWindows, importedTeam);
    return { cis: topology.cis.length, groups: topology.groups.length, services: topology.services.length, orphans: orphans.length, rewired, windowsAdded: !windows.length && !!initialWindows?.length };
  });
  if (!scheduled) await syncQuietly(undefined, { deadline });
  return saved;
}

// ---------------------------------------------------------------- what-if (Rovo actions and MCP tools)
// Where a piece of work falls: inside which maintenance window, inside a freeze, or in the past.
function placeNotes(t, end, windows, tz, bufferMin) {
  const notes = [];
  if (t <= Date.now()) notes.push(`That start (${fmt(t, tz)}) is already in the past.`);
  const freeze = windows.find((w) => w.type === 'freeze' && t < w.end && w.start < end + bufferMin * MIN);
  if (freeze) notes.push(`It does not fit. The work or its rollback buffer overlaps ${freeze.name} (${range(freeze.start, freeze.end, tz)}). Changes are not allowed then.`);
  const inside = windows.find((w) => w.type !== 'freeze' && t >= w.start && end + bufferMin * MIN <= w.end);
  if (inside && !freeze) notes.push(`It fits inside the ${inside.name}, rollback buffer included.`);
  else if (!freeze) notes.push('It is not inside any maintenance window (rollback buffer included).');
  return notes;
}

function invalidStart(raw, parsed, tz) {
  if (parsed.offsets?.length > 1) {
    return `That time occurs twice in ${tz}. Include a UTC offset (${parsed.offsets.join(' or ')}) in an ISO date and time.`;
  }
  return `I could not read "${String(raw).slice(0, 40)}", or that time does not exist in ${tz}. Use "YYYY-MM-DD HH:mm" or a weekday and time such as "Saturday 01:30".`;
}

async function whatIfLines(state, candidate, label) {
  const { topology, changes, settings } = state;
  const tz = safeZone(settings.tz);
  const others = changes.filter((c) => c.id !== candidate.key);
  const checkWindow = candidate.key === 'WHAT-IF';
  const r = extras.whatIf({ ...pricing(settings), rollingBudgetMs: 1200, topology, changes: asEngineChanges(others), candidate, bufferMin: settings.bufferMin,
    now: Date.now(), includeExisting: checkWindow });
  if (r.error) return { error: `${r.error} Nothing was saved.` };
  const lines = [];
  const subject = label === 'this work' ? 'This work' : label;
  if (r.unknownCis?.length) lines.push(`Not checked · ${r.unknownCis.join(', ')} outside the service map. Any findings cover only mapped items.`);
  if (r.rollingUnchecked) lines.push('Not checked · The rolling analysis could not rule out a joint risk for this work.');
  const planned = r.aloneServices.length ? `Planned outage. ${subject} ${candidate.rolling ? 'can take' : 'takes'} ${r.aloneServices.join(candidate.rolling ? ' or ' : ', ')} down on its own.`
    : r.rollingUnchecked ? 'No outage found for this work alone in the phases checked.'
    : r.aloneSafe ? `On its own: safe. Every affected service keeps a working path.`
    : 'On its own: no outage for the mapped items. Unmapped items were not checked.';
  const notes = r.lastPaths.map((p) => lastPathText(p, tz));
  const warning = scheduleWarning(settings, r.rollingFallback, r.rollingTimedOut);
  if (!checkWindow) lines.push(planned, ...notes);
  if (!r.collisions.length && !r.exposures.length) {
    if (!r.rollingUnchecked) lines.push(r.unknownCis?.length ? 'With other changes: nothing found for the mapped items.'
      : warning ? 'No joint risk found in the available schedule.' : 'It does not combine with any scheduled change into an outage or a loss of redundancy.');
    if (!r.existingOutages?.length) return { lines, planned, notes, warning, existing: [], services: r.servicesTouched };
  }
  const vis = state.vis;
  if (vis.failed) lines.push('Jira could not confirm visibility. Partner work items are unnamed.');
  const byId = new Map(others.map((c) => [c.id, c]));
  const keyOf = (id) => vis.failed ? 'an unnamed change' : (byId.has(id) && display(byId.get(id), vis).key) || 'a work item you cannot see';
  const detailsFor = (ids, includeCandidate) => {
    const info = [];
    const bookings = [];
    for (const id of new Set(ids)) {
      const ch = byId.get(id);
      if (!ch || !vis.map[id]) continue;
      const { labelWarning } = displayWork(ch);
      const mode = [batchName(ch), labelWarning].filter(Boolean).join(' · ');
      if (mode) info.push(`${keyOf(id)} · ${mode}${labelWarning ? '' : '.'}`);
      if (ch.downtimeMin) bookings.push({ row: ch, key: keyOf(id) });
    }
    if (includeCandidate && candidate.downtimeMin) bookings.push({ row: candidate, key: label });
    const hint = caseDowntimeText(bookings);
    if (hint) info.push(hint);
    return info;
  };
  function explain(event, outage) {
    const info = detailsFor((event.alternatives || [event.with]).flat(), true);
    const verdict = (outage ? 'Outage' : 'No redundancy left') + (event.rollingFallback ? ' · ' + rollingMessage(event) : '');
    const existing = event.already ? ' The existing schedule already has this risk then.' +
      (checkWindow && outage ? ' Use the existing change lists in point 3 for its cause.' : '') : '';
    if (event.conservative) {
      lines.push(`${verdict} · ${range(event.start, event.end, tz)}. ${subject} may contribute to the risk for ${event.services.join(', ')}. The cause search was limited.${existing}`, ...info);
      return;
    }
    const sets = event.alternatives?.length ? event.alternatives : [event.with];
    const details = outage ? event.alternativeCuts : event.alternativePoints;
    const different = details?.some((items) => JSON.stringify(items) !== JSON.stringify(details[0]));
    const detail = (items) => outage ? `${items.join(' and ')} down` : `everything depends on ${items.join(', ')}`;
    const partners = sets.map((set, i) => `with ${set.map(keyOf).join(' + ')}${different ? ' (' + detail(details[i]) + ')' : ''}`).join(', or ');
    const common = different ? '' : ` (${detail(outage ? event.lastPath : event.singlePoints)})`;
    const roll = [candidate, ...sets.flat().map((k) => byId.get(k))].filter((c) =>
      c && c.end < event.end && event.end <= c.end + (c.bufferMin ?? settings.bufferMin) * MIN);
    const minutes = [...new Set(roll.map((c) => c.bufferMin ?? settings.bufferMin))];
    // Only the actual item choices belong in the phase description.
    // Object keys are internal Jira IDs and may include restricted work.
    const down = [...new Set(Object.values(event.choices || {}).flat())];
    const phase = !outage && down.length ? ` Rolling phase with ${down.length > 5 ? phaseItems(down) : down.join(' and ')} down.` : '';
    const when = range(event.start, event.end, tz) + (minutes.length ? ` (incl. ${minutes.join('/')}-min rollback)` : '');
    const effect = outage ? 'cuts every working path for' : 'leaves no spare for';
    const limited = event.alternativesComplete === false ? ' Other combinations may also be sufficient.' : '';
    const exact = sets.map((set) => [subject, ...set.map(keyOf)].join(' + ')).join(' or ');
    lines.push(`${verdict} · ${when}.${phase} Together ${partners}, ${label} ${effect} ${event.services.join(', ')}${common}. Hypothetical combination · ${exact}.${limited}${existing}`, ...info);
  }
  r.collisions.forEach((event) => explain(event, true));
  if (r.costAtRisk != null) lines.push(`New joint downtime · about ${money(r.costAtRisk)} at risk${basis(r)}, from illustrative service rates.`);
  r.exposures.forEach((event) => explain(event, false));
  const existing = [];
  for (const event of r.existingOutages || []) {
    for (const service of event.services) {
      // A continuous outage can have a hand-off. Only call two lists
      // alternatives when both apply in the same slice of time.
      const spans = [];
      for (const part of service.slices) {
        const causes = part.alternatives.map((set) => set.map(keyOf).join(' + ')).join(' or ');
        const last = spans.at(-1);
        if (last && last.end === part.start && last.causes === causes && last.complete === part.complete) last.end = part.end;
        else spans.push({ start: part.start, end: part.end, causes, complete: part.complete });
      }
      for (const { start, end, causes, complete } of spans) {
        const limited = (complete ? '' : ' Other causes may exist (limited search).') + (event.rollingFallback ? ' ' + rollingMessage(event) : '');
        existing.push(`Existing outage · ${service.name} · ${causes || 'cause not established'} · ${range(start, end, tz)}.${limited}`);
      }
    }
    if (event.type !== 'alone') existing.push(...detailsFor(event.changes, false));
  }
  return { lines, planned, notes, warning, existing, services: r.servicesTouched };
}

async function readState() {
  await refreshIfDue();
  const state = await keepDemoFresh(await loadAll(), { persist: false });
  const vis = await visibility(state.changes);
  const fresh = await refreshPins(state, vis.map, false);
  return { ...fresh, vis };
}

export const checkWindowText = async (input) => boundedText(await checkWindow(input));
async function checkWindow({ cis, start, durationMinutes, rolling, batchSize }) {
  if (typeof rolling === 'string' && /^(true|false)$/i.test(rolling.trim())) rolling = rolling.trim().toLowerCase() === 'true';
  if (rolling !== undefined && typeof rolling !== 'boolean') return 'Set rolling to true for one item at a time or false for all items together. Nothing was saved.';
  const dur = durationMinutes === undefined ? 60 : Number(durationMinutes);
  if (!Number.isFinite(dur) || dur < 5 || dur > 10080 || Array.isArray(durationMinutes)) {
    return 'Duration must be at least 5 minutes and at most 10,080 minutes. Nothing was saved.';
  }
  const state = await readState();
  const { topology, settings } = state;
  if (!(topology.services || []).length) return 'Last Path has no service map yet. A Jira administrator can load the demo or import a map in Jira settings > Marketplace apps > Last Path setup.';
  const tz = safeZone(settings.tz);
  const known = new Set((topology.cis || []).map((c) => c.id));
  // An Assets item id can be a multi-word label. Use the same longest
  // match as Jira text fields, including aliases and unresolved tokens.
  const parsedItems = [];
  ciMatcher(topology).parse(cis, { ciField: { kind: 'text' } }, (hit, raw) => parsedItems.push(hit || raw));
  const list = [...new Set(parsedItems)];
  const mode = checkBatch(batchSize, rolling, list.length);
  if (mode.error) return mode.error;
  if (!list.some((x) => known.has(x))) {
    return `Not checked. I need at least one configuration item from the service map (for example ${[...known].slice(0, 4).join(', ')}).${list.length ? ' Unknown items include ' + list.join(', ') + '.' : ''}`;
  }
  const parsed = parseTime(start, settings);
  const t = parsed.ms;
  if (!Number.isFinite(t)) return invalidStart(start, parsed, tz);
  const end = t + dur * MIN;
  const r = await whatIfLines(state, { key: 'WHAT-IF', cis: list, start: t, end, ...mode }, 'this work');
  if (r.error) return r.error;
  const head = `What-if · ${mode.batchText ? mode.batchText + ' · ' : ''}${list.join(', ')} down ${range(t, end, tz)} (${tz}), plus a ${settings.bufferMin}-minute rollback buffer. Services affected — ${r.services.join(', ') || 'none identified'}.`;
  return [...(r.warning ? [r.warning] : []), head, 'Keep all four points. Quote each full change list exactly, including every + and each alternative.',
    '1. Window fit', ...placeNotes(t, end, schedulingWindows(state, t), tz, settings.bufferMin),
    '2. Collisions and loss of redundancy with this work', ...r.lines,
    '3. Outages the schedule already has during this time (without this work)',
    ...(r.existing.length ? r.existing : ['None found.']),
    '4. Planned outage from this work alone', r.planned, ...r.notes, 'Nothing was saved.'].join('\n');
}

export const whatIfMoveText = async (input) => boundedText(await whatIfMove(input));
async function whatIfMove({ issueKey, newStart }) {
  const state = await readState();
  const { changes, settings } = state;
  const tz = safeZone(settings.tz);
  const notFound = `${issueKey} is not in the Last Path change schedule, or you cannot see it.`;
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); }
  catch (e) { return [403, 404].includes(e.status) ? notFound : 'Jira could not confirm visibility. Try again later.'; }
  const ch = changes.find((c) => c.id === basics.id);
  if (!ch) return notFound;
  const work = displayWork(ch, basics.labelsKnown ? readWork(ch, basics.labels) : ch);
  const searchPinned = ch.searchPinned;
  const pinnedNote = searchPinned ? `${basics.key} · ${searchPinnedMessage}. ` : basics.labelsKnown && isPinned(basics.labels) ? `${basics.key} is pinned: the re-slot will not move it. ` : '';
  const parsed = parseTime(newStart, settings);
  const t = parsed.ms;
  if (!Number.isFinite(t)) return invalidStart(newStart, parsed, tz);
  const end = t + (ch.end - ch.start);
  const r = await whatIfLines(state, { key: ch.id, cis: ch.cis, ...work, pinned: !!pinnedNote, start: t, end, bufferMin: ch.bufferMin }, basics.key);
  if (r.error) return r.error;
  const notes = placeNotes(t, end, schedulingWindows(state, t), tz, ch.bufferMin ?? settings.bufferMin);
  if (ch.start <= Date.now()) notes.unshift(`${basics.key} has already started, so it cannot be moved.`);
  if (r.warning) notes.unshift(r.warning);
  if (work.labelWarning) notes.unshift(work.labelWarning);
  if (pinnedNote) notes.unshift(pinnedNote.trim());
  return [`What-if · ${basics.key}${batchName(work) ? ' · ' + batchName(work) + ' ·' : ''} moved from ${range(ch.start, ch.end, tz)} to ${range(t, end, tz)} (${tz}), plus a ${ch.bufferMin ?? settings.bufferMin}-minute rollback buffer.`, ...notes, ...r.lines, 'Nothing was saved. To move it for real, ask CAB Prep to propose a re-slot or edit the window in the work item.'].join('\n');
}

// ---------------------------------------------------------------- CAB pack
const txt = (text) => ({ type: 'text', text: String(text || '—') });
const para = (...parts) => ({ type: 'paragraph', content: parts.map((p) => (typeof p === 'string' ? txt(p) : p)) });
const heading = (t, level = 2) => ({ type: 'heading', attrs: { level }, content: [txt(t)] });
const MAX_LINKS = 30;
const ADF_MAX = 30_000; // Local budget, measured on the entire serialized UTF-8 document.
const bytes = (doc) => Buffer.byteLength(JSON.stringify(doc), 'utf8');
const clip = (s, max) => s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';

function cabTitle(scope, b) {
  const date = new Intl.DateTimeFormat('en-US', { timeZone: b.tz, month: 'short', day: 'numeric', year: 'numeric' });
  const starts = scope.map((w) => w.start).filter(Number.isFinite);
  // Do not borrow dates from in-window changes for a scoped "outside" report.
  if (!starts.length && b.windows.length === 1) starts.push(...b.changes.map((c) => c.start).filter(Number.isFinite));
  const span = starts.length ? `${date.format(Math.min(...starts))} – ${date.format(Math.max(...starts))}` : 'Outside maintenance windows';
  return `CAB pack · ${span} (prepared ${fmt(Date.now(), b.tz)} ${zoneLabel(b.tz)})`;
}

function cabDocument(b, chosen, scope, accountId, names) {
  const t = chosen ? chosen.totals : b.totals;
  const summary = `A plain change calendar shows ${plural(t.naive, 'overlap warning')} between changes on the same service. Last Path finds ${outageCount(t)} with ${money(t.costAtRisk)} at risk ${t.costBasis ? '(estimated, ' + t.costBasis + ', from illustrative service rates)' : "(estimated, from the map's cost per hour)"}, ${plural(t.exposures, 'case')} with no redundancy left and ${plural(t.alone, 'planned outage')}.`;
  const panelType = (b.warning || t.collisions || t.exposures || t.unchecked || t.alone) ? 'warning' : 'info';
  const intro = [
    { type: 'panel', attrs: { panelType }, content: [para(summary)] },
    para(`Times in ${b.tz}. Verdicts use each change's rollback buffer (site default ${b.bufferMin} minutes).`),
  ];
  if (b.warning) intro.push(para(b.warning));
  if (t.coveredCollisions) intro.push(para(`Planned downtime also covers ${plural(t.coveredCollisions, 'joint finding')}. Its cost is counted once as planned downtime.`));
  const unmapped = t.unchecked - (t.rollingUnchecked || 0);
  if (unmapped) intro.push(para(`Not checked · ${plural(unmapped, 'change')} with unmapped items. Review the service map before approval.`));
  if (t.rollingUnchecked) intro.push(para(`Not checked · Rolling analysis could not rule out a joint risk for ${plural(t.rollingUnchecked, 'change')}.`));
  if (t.notFullyChecked > unmapped) intro.push(para(`${plural(t.notFullyChecked - unmapped, 'change')} with proven risk also had unmapped items.`));
  if (b.factsTruncated) intro.push(para('Schedule-wide facts to verify (partial: more groups may matter).'));
  if (b.factsFailed) intro.push(para('The facts scan failed. Retry it on the board before approval.'));
  const footer = para(...(accountId ? ['Requested by ', jira.mention(accountId), ' with Last Path.'] : ['Created with Last Path.']));
  const partial = new Set(b.changes.filter((c) => c.unknownCis.length).map((c) => c.id));
  const rows = new Map(b.changes.map((c) => [c.id, c]));
  const modeFor = (id) => names.has(id) && rows.has(id) ? batchName(rows.get(id)) : '';
  const name = (x) => names.has(x.id) ? names.get(x.id).text + (modeFor(x.id) ? ' · ' + modeFor(x.id) : '') +
    (partial.has(x.id) ? ' (unmapped items not checked)' : '') : 'a restricted change';
  // The same event may have several sufficient sets. Resolve each
  // member via cabNames, including every placeholder for restricted work.
  const work = (event) => {
    if (!event.alternativesComplete) return `Possible participants (limited search) · ${event.changes.map(name).join(', ')}`;
    if (event.alternatives.length <= 1) return event.changes.map(name).join(' + ');
    const byKey = new Map(event.changes.filter((c) => c.key).map((c) => [c.key, c]));
    const keyFor = (key) => names.get(byKey.get(key)?.id)?.key || 'a restricted change';
    const combinations = event.alternatives.map((set) => set.map(keyFor).join(' + ')).join(' or ');
    return [combinations, ...event.changes.filter((c) => modeFor(c.id))
      .map((c) => names.get(c.id).key + ' · ' + modeFor(c.id))].join(' · ');
  };
  // Rebuild the hint with the CAB audience's names. An administrator
  // creating the pack may see more Jira details than the eventual reader.
  const when = (event) => {
    const hint = caseDowntimeText(event.changes.filter((c) => names.has(c.id) && c.downtimeMin)
      .map((c) => ({ row: rows.get(c.id), key: names.get(c.id).key })));
    return hint ? `${event.when} ${hint}` : event.when;
  };
  const services = (event) => event.services.map((s) => `${s.name} (${s.minutes} min)`)
    .join(event.rollingAlternatives ? ' or ' : ', ') + (event.rollingFallback ? ' · ' + rollingMessage(event) : '');
  // A CAB reader may have less access than the person who created it.
  // Translate each run-up's alternatives through the same project and
  // security checks as the associated outage, even when the keys differ.
  const publicKey = new Map(b.changes.filter((c) => names.has(c.id)).map((c) => [c.key, names.get(c.id).key]));
  const runUp = (s) => {
    const causes = (s.alternatives || []).map((set) => set.map((key) => publicKey.get(key) || 'a restricted change').join(' + ')).join(' or ');
    return `${s.name} (${s.minutes} min)${causes ? ' · ' + causes : ''}${s.alternativesComplete === false ? ' (limited search)' : ''}`;
  };
  let shortened = false;
  const bounded = (value, max = 360) => {
    const s = String(value ?? '');
    if (s.length > max) shortened = true;
    return clip(s, max);
  };
  const table = (head, events, row, max, where = 'on the board') => {
    const tr = (values, type) => ({ type: 'tableRow', content: values.map((s) => ({ type, content: [para(bounded(s))] })) });
    const rows = events.slice(0, max).map((ev) => tr(row(ev), 'tableCell'));
    if (events.length > max) {
      shortened = true;
      rows.push(tr([`… and ${events.length - max} more ${where}`, ...head.slice(1).map(() => '—')], 'tableCell'));
    }
    return { type: 'table', attrs: { isNumberColumnEnabled: false, layout: 'default' }, content: [tr(head, 'tableHeader'), ...rows] };
  };
  const factsRow = (f) => {
    const prefix = `If the group "${f.groupName}" `;
    const sentence = f.sentence.startsWith(prefix) ? 'If it ' + f.sentence.slice(prefix.length) : f.sentence;
    return [`${f.groupName} (recorded ${f.k} of ${f.n})`, sentence];
  };

  // Build complete sections so shortening never leaves an orphaned heading.
  // Keep a visible notice even when no table at all fits the budget.
  for (const max of [24, 12, 6, 3, 1, 0]) {
    const content = [...intro];
    const seenNotes = new Set();
    for (const w of scope) {
      if (!max) break;
      content.push(heading(bounded(w.label)));
      if (w.collisions.length) {
        content.push(heading('Outages to resolve', 3),
          table(['Changes', 'Services down', 'When', 'Items down together', 'At risk'], w.collisions,
            (c) => [work(c), services(c), when(c), c.rollingCuts || c.lastPath.join(', '), money(c.costAtRisk) + basis(c)], max));
        const runs = w.collisions.slice(0, max).flatMap((c) => c.runUps || []);
        if (runs.length) {
          const details = runs.flatMap((r) => r.services.map(runUp)).join('. ');
          if (details.length > 540) shortened = true;
          content.push(para('No redundancy left next to these outages · ' +
            (details.length <= 540 ? details + '.' : 'See the board for the full change lists.')));
        }
      }
      if (w.exposures.length) content.push(heading('No redundancy left', 3),
        table(['Changes', 'Services with no spare', 'When', w.exposures.some((e) => e.phaseText) ? 'Critical items by phase' : 'Everything depends on'], w.exposures,
          (e) => [work(e), services(e), when(e), e.phaseText || e.singlePoints.join(', ')], max));
      if (w.alone.length) content.push(heading('Planned outages (approve as downtime)', 3),
        table(['Change', 'Services down', 'When'], w.alone, (e) => [work(e), services(e), e.when], max));
      if (w.coveredCollisions.length) content.push(heading('Joint risks during planned downtime (already counted)', 3),
        table(['Changes', 'Services down', 'When'], w.coveredCollisions, (e) => [work(e), services(e), when(e)], max));
      const invalid = w.visibleIds.filter((id) => names.has(id) && rows.get(id)?.labelWarning);
      if (invalid.length) content.push(para(bounded(invalid.map((id) =>
        `${names.get(id).key} · ${rows.get(id).labelWarning}`).join(' '))));
      const notes = w.lastPaths.filter((p) => !seenNotes.has(p));
      for (const p of notes) seenNotes.add(p);
      if (notes.length) content.push(heading('On its last path', 3),
        table(['Change', 'Service', 'New single points of failure', 'When (rollback included)'], notes,
          (p) => [name(p) + (p.safe && !b.warning ? ' · Safe' : ''), namedList(p.services, p.moreServices),
            (p.whileDown ? `With ${phaseItems(p.whileDown)} down · ` : '') + namedList(p.items, p.moreItems),
            range(p.from, p.to, b.tz)], max, 'in individual work items'),
        para(b.warning ? 'Check the schedule warning before approval. During each change on its own, failure of any listed item takes the service down.'
          : (notes.every((p) => p.safe) ? 'These changes are safe as scheduled' : 'Check each verdict separately. Only changes marked Safe are safe as scheduled') +
            ', but during each change on its own the failure of any listed item takes the service down.'));
      const unknown = w.totals.unchecked - (w.totals.rollingUnchecked || 0);
      if (unknown) content.push(para(`Not checked · ${plural(unknown, 'change')} with unmapped items.`));
      if (w.totals.rollingUnchecked) content.push(para(`Not checked · Rolling analysis could not rule out a joint risk for ${plural(w.totals.rollingUnchecked, 'change')}.`));
      if (!w.totals.changes) content.push(para('No changes are scheduled in this window.'));
      else if (!b.warning && !notes.length && w.totals.changes === w.totals.safe) content.push(para('Every change in this window is safe as scheduled.'));
    }
    if (b.facts?.length && max >= 3) content.push(heading('Facts to verify before the CAB (whole schedule)'),
      table(['Group', 'If the recorded redundancy is wrong'], b.facts, factsRow, max));
    if (!max || (b.facts?.length && max < 3)) shortened = true;
    if (shortened) content.push(para('This pack was shortened. Review risks on the Last Path board and last-path notes in individual work items.'));
    content.push(footer);
    const adf = { type: 'doc', version: 1, content };
    if (bytes(adf) <= ADF_MAX) return { adf, shortened };
    shortened = true;
  }
  throw new Error('The CAB summary is too large to send to Jira.');
}

async function destination(changes, deadline) {
  const projects = [...new Set(changes.map((c) => c.projectKey).filter(Boolean))];
  for (const projectKey of projects) {
    const perm = await jira.myPermissions(['CREATE_ISSUES', 'LINK_ISSUES'], { projectKey, deadline });
    if (perm.CREATE_ISSUES) return { projectKey, linkPermission: perm.LINK_ISSUES };
  }
  throw new Error('You need permission to create work items in a project with a visible tracked change.');
}

// Use stable ids end to end. A CAB pack can be read by others in its own
// project, so only publicly visible changes in that same project can be named.
async function cabNames(scope, projectKey, deadline, changes) {
  const shareable = new Set(changes.filter((c) => c.projectKey === projectKey && c.restricted === false).map((c) => c.id));
  const ids = new Set();
  for (const w of scope) {
    for (const event of [...w.collisions, ...w.exposures, ...w.alone, ...w.coveredCollisions]) {
      for (const c of event.changes) if (c.visible && shareable.has(c.id)) ids.add(c.id);
    }
  }
  // Information-only findings do not create additional Jira links.
  const linkable = new Set(ids);
  for (const w of scope) for (const p of w.lastPaths) if (p.id && shareable.has(p.id)) ids.add(p.id);
  const warned = new Set(changes.filter((c) => c.labelWarning).map((c) => c.id));
  for (const w of scope) for (const id of w.visibleIds) if (warned.has(id) && shareable.has(id)) ids.add(id);
  const map = await jira.visibleIssues([...ids], { asUserIdentity: false, deadline });
  const names = new Map();
  for (const id of ids) {
    const info = map[id];
    if (info?.restricted === false && info.projectKey === projectKey) {
      names.set(id, { key: info.key, text: `${info.key} ${clip(info.summary || '', 52)}`.trimEnd() });
    }
  }
  return { names, linkable };
}

async function createPack(projectKey, title, adf, deadline, accountId, configured) {
  const types = configured ? [configured.type] : await jira.issueTypeCandidates(projectKey, { cab: true, deadline });
  const claim = `cabpack:${accountId || 'anon'}`;
  if (!(await store.claimCabPack(claim))) {
    throw new Error('A CAB pack was just created or is being created. Check Jira before trying again in a minute.');
  }
  let waitingForResponse = false;
  const typeWarnings = [];
  try {
    for (const type of types) {
      const issueType = String(type.name || type.id);
      let blocked;
      try {
        blocked = await jira.cabFieldBlockers(projectKey, type.id, deadline);
      } catch (e) {
        // Only a definitive refusal for this advertised type warrants trying the next one.
        if (![400, 403, 404, 422].includes(e.status)) throw e;
        typeWarnings.push(`${issueType} — field metadata unavailable (${e.status}). ${e.message}`);
        continue;
      }
      if (blocked.length) {
        typeWarnings.push(`${issueType} — ${blocked.join(', ')}.`);
        continue;
      }
      try {
        waitingForResponse = true;
        const issue = await jira.createIssueAdf(projectKey, type.id, title, adf, deadline, configured?.projectId);
        return { issue, issueType, typeWarnings };
      } catch (e) {
        // Jira may already have committed the POST, even when a gateway replied.
        // Only a refusal or a pre-dispatch deferral can exclude a creation.
        if (jira.uncertainWrite(e) || (!e.deferred && e.status < 400)) throw e;
        waitingForResponse = false;
        if (e.status !== 400 && e.status !== 422) throw e;
        typeWarnings.push(`${issueType} — ${e.message}`);
      }
    }
    if (configured) throw new Error(typeWarnings.join(' '));
    throw new Error(`No issue type in ${projectKey} can take this CAB pack. ${typeWarnings.join(' ')}`);
  } catch (e) {
    // A transport failure may hide a successful POST. Keep the claim in that case.
    if (!waitingForResponse) await store.release(claim);
    else throw new Error('Jira did not confirm creation. Check the project for the CAB pack before trying again.');
    throw e;
  }
}

function linkCounts(total, links = 0, failed = 0, pending = 0, unconfirmed = 0) {
  return {
    links, notLinked: total - links, failed, linksFailed: failed,
    linksPending: pending, linksUnconfirmed: unconfirmed, linksSkipped: total - links - failed - pending - unconfirmed,
  };
}

async function linkBatch(key, keys, total, deadline) {
  let links = 0;
  let failed = 0;
  let unconfirmed = 0;
  let throttled = false;
  for (let i = 0; i < keys.length && !throttled && Date.now() + 500 < deadline; i += 3) {
    await Promise.all(keys.slice(i, i + 3).map(async (target) => {
      try {
        await jira.linkIssues(key, target, deadline);
        links += 1;
      } catch (e) {
        if (jira.uncertainWrite(e)) unconfirmed += 1;
        else if (!e.deferred || e.status) failed += 1;
        if (e.status === 429 || e.deferred || e.ambiguous) throttled = true;
      }
    }));
  }
  return linkCounts(total, links, failed, 0, unconfirmed);
}

// The UI can show the created key before any link request starts. Never accept
// arbitrary issue keys from the client or rely on a cached permission decision.
export async function linkCabPack({ accountId }, linkToken) {
  const job = typeof linkToken === 'string' && /^[a-f0-9-]{36}$/.test(linkToken) && await store.getCabLinks(linkToken);
  const checkJob = () => {
    if (!job || !accountId || job.accountId !== accountId || !(Date.now() < job.createdAt + 60 * MIN)) {
      throw new Error('This CAB link request has expired or belongs to someone else.');
    }
  };
  checkJob();
  const deadline = Date.now() + 10_000;
  const { issue, ids, projectKey, total } = job;
  const [perm, user, app] = await Promise.all([
    jira.myPermissions(['LINK_ISSUES'], { issueId: issue.id, deadline }),
    jira.visibleIssues([issue.id, ...ids], { deadline }),
    jira.visibleIssues(ids, { asUserIdentity: false, deadline }),
  ]);
  const pack = user[issue.id];
  if (pack?.projectKey !== projectKey || !pack.labels.includes('last-path-cab-pack')) {
    throw new Error('The CAB pack is no longer available in its original project.');
  }
  if (!perm.LINK_ISSUES) return { key: pack.key, linkPermission: false, ...linkCounts(total) };
  const allowed = ids.filter((id) => user[id]?.projectKey === projectKey && user[id].restricted === false
    && app[id]?.projectKey === projectKey && app[id].restricted === false);
  // Recheck access above even when returning the winning invocation's receipt.
  const counts = await store.runCabLinksOnce(linkToken, () => {
    checkJob(); // Permissions or storage can take us past the job and its original claim.
    return linkBatch(pack.key, allowed.map((id) => app[id].key), total, deadline);
  });
  return { key: pack.key, linkPermission: true, ...counts };
}

export async function cabPack({ accountId }, windowName, { deferLinks = false } = {}) {
  const deadline = Date.now() + 20_000;
  const b = await board({ persist: false, details: false, textOnly: true });
  if (b.empty || !b.totals.changes || !b.windows?.length) throw new Error('No upcoming changes are tracked yet.');
  if (b.visibilityFailed) throw new Error('Jira could not confirm visibility. Try creating the CAB pack again later.');
  const chosen = resolveScope(b.windows, windowName);
  const scope = chosen ? [chosen] : b.windows;
  // Automatic selection still requires a visible in-scope change. An
  // explicit site destination may be a central CAB project, in which case
  // other projects' changes remain anonymous and are never linked.
  const idsInWindow = chosen?.totals.changes ? new Set(chosen.visibleIds) : null;
  const candidates = idsInWindow ? b.changes.filter((c) => idsInWindow.has(c.id)) : b.changes;
  const configured = await configuredCab(deadline);
  if (configured && !candidates.length) throw new Error('You need a visible tracked change to create the CAB pack.');
  const { projectKey, linkPermission } = configured || await destination(candidates, deadline);
  const { names, linkable } = await cabNames(scope, projectKey, deadline, b.changes);
  const { adf, shortened } = cabDocument(b, chosen, scope, accountId, names);
  const { issue, issueType, typeWarnings } = await createPack(projectKey, cabTitle(scope, b), adf, deadline, accountId, configured)
    .catch((e) => {
      if (!configured) throw e;
      throw new Error(`CAB pack in ${projectKey} (${configured.type.name}). ${e.message}`);
    });
  const links = [...names.keys()].filter((id) => linkable.has(id));
  const total = links.length;
  const result = {
    key: issue.key, windows: scope.length, shortened, issueType, typeWarnings,
    linkPermission, linkToken: null, ...linkCounts(total),
  };
  if (!linkPermission || !total) return result;
  const ids = links.slice(0, MAX_LINKS);
  if (!deferLinks) {
    const counts = await linkBatch(issue.key, ids.map((id) => names.get(id).key), total, Math.min(deadline, Date.now() + 8000));
    return { ...result, ...counts };
  }
  try {
    const linkToken = randomUUID();
    await store.saveCabLinks(linkToken, { accountId, issue, ids, total, projectKey, createdAt: Date.now() });
    return { ...result, linkToken, ...linkCounts(total, 0, 0, ids.length) };
  } catch (e) {
    // The pack exists. Preserve its key and report the skipped links.
    console.warn('Could not queue CAB links', e.message);
    return result;
  }
}

export async function cabPackText(ctx, windowName) {
  const r = await cabPack(ctx, windowName);
  const lines = [`Created the CAB pack ${r.key} covering ${plural(r.windows, 'window')}, linked to ${plural(r.links, 'change')}.`];
  if (!r.linkPermission) lines.push('You cannot link work items in that project.');
  else {
    if (r.linksFailed) lines.push(`${plural(r.linksFailed, 'link')} failed.`);
    if (r.linksUnconfirmed) lines.push(`Jira did not confirm ${plural(r.linksUnconfirmed, 'link')}. Check the pack before retrying.`);
    if (r.linksSkipped) lines.push(`${plural(r.linksSkipped, 'link was', 'links were')} skipped.`);
  }
  if (r.shortened) lines.push('Some details were shortened. See the board for risks and individual work items for last-path notes.');
  if (r.typeWarnings.length) lines.push(`Used ${r.issueType}. ${r.typeWarnings.join(' ')}`);
  // Keep the creation receipt on its own line even if Jira returns more
  // issue-type warnings than the transport can carry.
  return boundedText(lines.join('\n'));
}
