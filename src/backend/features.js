// Features added on top of the core board: sidebar verdict, bring-your-own map, map health, what-if tools (Rovo and
// MCP) and the CAB pack. Same rules as service.js: setup is admin-only, names only for what the viewer can see, and
// the what-if tools refresh stale source data but never save the hypothetical work.
import { prepareMapRefresh, refreshIfDue, servicesOnlyCount, servicesOnlyNote } from './source.js';
import { mapWarning, refusalData, simulationReport, span } from './toolReport.js';
import { coverageWarnings, durationText, findItems, findStarts, inspectMap, missingNeighbours, namedChanges,
  neighbourWarning, sameItemWork, titleGap, workLabelGap, workLabelWarnings } from './planningTools.js';
import { unscopedDateWarning } from './undated.js';
import { confirmedFacts, numbersToConfirm } from './confirmedFacts.js';
import { assumedMinimums } from './minimum.js';
import { rebindOverdue } from './overdue.js';
import { mapDiff, summarizeMapChange } from './assetsMap.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolveScope } from './scope.js';
import { configuredCab, generatedCabBlocks, openCabPack, recentPack, rememberCabBlocks, rememberPack } from './cabSettings.js';
import { fmt, fmtTime, jobTime, localDayDiff, offsetInstant, range, safeZone, zoneLabel, parseTime, plural } from './time.js';
export { parseWhen } from './time.js';
import { defaultRules, materialize, schedulingWindows, usingDefaults, windowFit } from './windows.js';
import * as demo from '../engine/demo.js';
import * as extras from '../engine/extras.js';
import { analyze, clipEvent, compileServices, proposeReslot, safeTransition, sameItemBookings, stillAffected } from '../engine/index.js';
import * as store from './store.js';
import * as jira from './jira.js';
import { basis, batchName, bookingCaveat, bookingNote, caseDowntimeText, checkBatch, displayWork, groupHiddenChanges, impactMinutes,
  overlapHelp, readWork, riskAmount, serviceImpacts, unlinkedNote } from './work.js';
import { ciMatcher, isPinned, sameItems, searchPinnedMessage } from './fields.js';
import { addTitleItems as writeTitleItems, titleReview, titleReviewIds } from './titleItemSetup.js';
import {
  applyRequestedWindow,
  scheduleRead,
  pricing, loadAll, keepDemoFresh, visibility, display, asEngineChanges, requireAdmin, syncQuietly, board, setupView, currentVerdict, completedAt, outageCount, lastPathHeading, lastPathText, namedList, phaseItems, zoneEstablished, readScheduleWork, scheduleWarning, rollingMessage, boundedText, compareMapVerdicts,
} from './service.js';

const MIN = 60 * 1000;
const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;

// ---------------------------------------------------------------- sidebar lozenge (jira:issueContext)
const LOZENGE = {
  outage: { label: 'Outage', type: 'removed' },
  'no-redundancy': { label: 'No spare left', type: 'moved' },
  'planned-outage': { label: 'Planned outage', type: 'new' },
  freeze: { label: 'In a freeze', type: 'moved' },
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
    && v?.revision === revision && v.validUntil > Date.now() && v.version === 6 && v.currentVerdict;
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
  const state = await store.readState();
  const { topology, changes, settings } = state;
  // Jira can report that an item wasn't identified at all. That is not an
  // item the administrator can add to the map by name.
  const placeholder = /^\((?:no configuration items|unidentified Assets object|Assets object .*|Assets label and key disagree)\)$/i;
  const missing = orphansFor(topology, changes).map(([id, items]) => [id, items.filter((item) => !placeholder.test(item))])
    .filter(([, items]) => items.length);
  const titleIds = titleReviewIds(state);
  const ids = [...missing.map(([id]) => id), ...changes.filter((c) => c.servicesOnly).map((c) => c.id), ...titleIds];
  const visible = await jira.visibleIssues(ids, { idsOnly: true, deadline: Date.now() + 3500,
    ...(titleIds.length && { itemField: settings.source.ciField.id }) }).catch(() => null);
  const counts = new Map();
  let hidden = visible ? 0 : null;
  if (visible) {
    for (const [id, items] of missing) {
      if (!Object.hasOwn(visible, id)) { hidden++; continue; }
      for (const item of new Set(items)) counts.set(item, (counts.get(item) || 0) + 1);
    }
  }
  const unmapped = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 10)
    .map(([id, changes]) => ({ id, changes }));
  const titles = titleReview(state, titleIds, visible);
  const coverage = { servicesOnlyCount: visible ? servicesOnlyCount(changes, visible) : null, unmapped, unmappedHiddenCount: hidden,
    ...(titles && { titleItems: titles }) };
  if (!(topology.services || []).length) return { empty: true, ...coverage };
  const health = { ...extras.mapHealth(topology), ...coverage };
  // The table shows the eight highest-impact rows. Repeated service names
  // in the other rows can fill a Forge response even for a small map.
  // Bound repeated identifiers and shared-fate descriptions as well. Keep
  // complete rows and leave room for the envelope under the 5 MB limit.
  health.blastRadius = health.blastRadius.slice(0, 8);
  const sectionBudget = Math.floor((4_500_000 - bytes(coverage)) / 3);
  for (const section of ['singlePoints', 'blastRadius', 'sharedFate']) {
    let room = sectionBudget;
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

export async function addTitleItems(payload) {
  await requireAdmin();
  return writeTitleItems(payload, await store.readState());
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
  // People know a group by its name. The ids stay in the report for software.
  if (result.ok) result.report.unconfirmedNames = result.topology.groups.filter((g) => g.kAssumed).map((g) => g.name || g.id);
  const prepared = result.ok ? await prepareMapRefresh(result.topology, deadline) : null;
  if (prepared && topologyVersion !== undefined && topologyVersion !== (prepared.settings.topologyVersion || 0)) {
    throw new Error('The service map changed. Reload Last Path setup before editing it.');
  }
  const diff = prepared ? mapDiff(prepared.currentTopology, result.topology, assets) : null;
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
  const checkTime = assets ? () => {
    if (Date.now() + 1500 >= deadline) throw new Error('The Assets read timed out. Narrow the service query or try again.');
  } : undefined;
  checkTime?.();
  const prepared = await prepareMapRefresh(topology, deadline - (assets ? 3000 : 10_000));
  const saved = await store.withWriter(async () => {
    const [settings, windows, revision] = await Promise.all([store.getSettings(), store.getWindows(), store.getRevision()]);
    if (settings.mapSource === 'assets' && !assets) throw new Error('Edit the map in Assets and click Read again, or choose “Edit in Last Path instead”.');
    checkTime?.();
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
    if (assets) {
      const readAt = Date.now();
      next.assets = { config: assets.config, schemaName: assets.schemaName, readAt, error: '' };
      if (scheduled) {
        const lastChange = summarizeMapChange(prepared.currentTopology, topology, readAt) || settings.assets?.lastChange;
        if (lastChange) next.assets.lastChange = lastChange;
      }
    } else delete next.assets;
    delete next.sourceCursor;
    if (prepared.settings.manualOverdue) next.manualOverdue = prepared.settings.manualOverdue;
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
      if (team?.manualOverdue) importedTeam.manualOverdue = rebindOverdue(team.manualOverdue, backup.topology, topology);
      if (assets) importedTeam.assets = next.assets;
      else delete importedTeam.assets;
      importedTeam.windowRules ??= defaultRules();
      importedTeam.freezes ??= [];
    }
    checkTime?.();
    if (prepared.rows.length) {
      await store.publish(prepared.rows, [], next, { mapImport: { topology, windows: initialWindows, importedTeam, checkTime } });
    } else await store.commitMap(topology, next, initialWindows, importedTeam);
    return { cis: topology.cis.length, groups: topology.groups.length, services: topology.services.length, orphans: orphans.length, rewired, windowsAdded: !windows.length && !!initialWindows?.length };
  });
  if (!scheduled && (!assets || Date.now() + 1500 < deadline)) {
    // Drafts have no stored Jira row. Resolve any renamed CIs against the
    // new catalogue before publishing verdicts for their new neighbours.
    if (prepared.settings.source.lastSync?.undatedPending || prepared.settings.source.lastSync?.overduePending) {
      await refreshIfDue({ deadline: Math.min(Date.now() + 1600, deadline ?? Infinity) });
    }
    await syncQuietly(undefined, { deadline });
  }
  return saved;
}

// ---------------------------------------------------------------- what-if (Rovo actions and MCP tools)
// Where a piece of work falls: inside which maintenance window, inside a freeze, or in the past.
function placeNotes(t, end, windows, tz, bufferMin) {
  const notes = [];
  if (t <= Date.now()) notes.push(`That start (${fmt(t, tz)}) is already in the past.`);
  const { freeze, opening: inside } = windowFit(t, end + bufferMin * MIN, windows);
  if (freeze) notes.push(`In a freeze. It does not fit. The work or its rollback time overlaps ${freeze.name} (${range(freeze.start, freeze.end, tz)}). Changes are not allowed then.`);
  if (inside && !freeze) notes.push(`It fits inside the ${inside.name}, rollback time included.`);
  else if (!freeze) notes.push('It is not inside any maintenance window (rollback time included).');
  return { notes, inside: !!inside && !freeze, window: inside?.name, freeze: freeze?.name };
}

function invalidStart(parsed, tz) {
  if (parsed.missingClock) return 'Give a clock time too, for example tomorrow 09:00.';
  if (parsed.offsets?.length > 1) {
    return `That time occurs twice in ${tz}. Include a UTC offset (${parsed.offsets.join(' or ')}) in an ISO date and time.`;
  }
  if (parsed.offsets?.length === 0) return `That time does not exist in ${tz}. Pick another date or time.`;
  return 'I could not read that time. Give a date and a 24-hour time, for example 2026-12-26 03:00.';
}

// Both a preview and a requested edit remove the original booking. Keep
// this assessment independent of the text and of partner visibility.
function simulate(state, candidate, search, checkWindow = false) {
  const { topology, changes, settings } = state;
  const others = changes.filter((c) => c.id !== candidate.key);
  const r = extras.whatIf({ ...pricing(settings), rollingBudgetMs: 1200, topology, changes: asEngineChanges(others), candidate, bufferMin: settings.bufferMin,
    now: Date.now(), includeExisting: checkWindow });
  if (r.error) return { error: `${r.error} Nothing was saved.` };
  const known = new Set(topology.cis.map((c) => c.id));
  const unused = r.unlinkedCis || [];
  const missing = missingNeighbours(others, known, Date.now(), settings.bufferMin)(candidate);
  const overlapWarning = neighbourWarning(missing, (id) => state.vis?.failed ? undefined : state.vis?.map[id]?.key);
  const gaps = coverageWarnings({ ...state, changes: others }, Date.now(), undefined, { includeTitles: checkWindow })(candidate.cis, candidate.start);
  const labelsWarning = workLabelWarnings({ ...state, changes: others })(candidate) ? workLabelGap : '';
  const warning = [scheduleWarning(settings, r.rollingFallback, r.rollingTimedOut, search), mapWarning(settings),
    ...gaps.filter((message) => message !== titleGap),
    unused.length && 'Not checked. ' + unlinkedNote(unused),
    overlapWarning].filter(Boolean).join(' ');
  return { r, others, checkWindow, unused, warning, labelsWarning,
    dateWarning: checkWindow ? unscopedDateWarning(settings) : '', titleWarning: gaps.includes(titleGap) ? titleGap : '' };
}

// A search can find drafts but no bookings. Use the private match count
// only to distinguish that quiet calendar from an empty source. Never
// infer coverage from the rows this viewer is allowed to see.
function trackingWarning({ settings, changes }) {
  const sync = settings.source?.lastSync;
  if (changes.length || settings.seeded || settings.demoSource) return '';
  if (settings.source?.mode === 'jira' && (sync?.matched || sync?.partial || sync?.errors?.length ||
      sync?.continuing || settings.sourceCursor)) return '';
  return settings.source?.mode === 'jira'
    ? 'No changes are tracked from Jira. This work could not be compared with other changes. Check the search in Last Path setup.'
    : 'No changes are tracked yet. This work could not be compared with other changes. Add them or connect Jira in Last Path setup.';
}

async function whatIfLines(state, candidate, label, search) {
  const { settings } = state;
  const tz = safeZone(settings.tz);
  const { r, others, checkWindow, unused, warning: schedule, labelsWarning, dateWarning, titleWarning, error } =
    simulate(state, candidate, search, label === 'this work');
  if (error) return { error };
  const tracking = checkWindow && trackingWarning(state);
  const minimums = assumedMinimums({ ...state, changes: others }, Date.now())(candidate);
  const otherWarning = [schedule, tracking,
    state.demoWaiting && 'The demo needs a refresh before this check can be completed.'].filter(Boolean).join(' ');
  const warning = [otherWarning, dateWarning, labelsWarning, titleWarning, ...minimums.map((minimum) => minimum.text)].filter(Boolean).join(' ');
  const fit = placeNotes(candidate.start, candidate.end, schedulingWindows(state, candidate.start), tz, candidate.bufferMin);
  const lines = [];
  const subject = label === 'this work' ? 'This work' : label;
  if (r.unknownCis?.length) lines.push(`Not checked · ${r.unknownCis.join(', ')} outside the service map. Any findings cover only mapped items.`);
  if (r.rollingUnchecked) lines.push('Not checked · The rolling analysis could not rule out a joint risk for this work.');
  const planned = r.aloneServices.length ? `Planned outage. ${subject} ${candidate.rolling ? 'can take' : 'takes'} ${r.aloneServices.join(candidate.rolling ? ' or ' : ', ')} down on its own.`
    : r.rollingUnchecked ? 'No outage found for this work alone in the phases checked.'
    : unused.length && r.servicesTouched.length ? 'This check is for the mapped services only. This work alone does not take them down.'
    : unused.length ? 'There are no service dependencies to check.'
    : (warning || fit.freeze) && r.aloneSafe ? 'On its own, this work leaves a working path for each mapped service.'
    : r.aloneSafe ? `On its own: safe. Every affected service keeps a working path.`
    : 'On its own: no outage for the mapped items. Unmapped items were not checked.';
  const notes = r.lastPaths.map((p) => lastPathText(p, tz));
  if (!checkWindow) lines.push(planned, ...notes);
  if (!r.collisions.length && !r.exposures.length) {
    if (!r.rollingUnchecked) lines.push(tracking ? 'Not checked.'
      : r.unknownCis?.length ? 'With other changes: nothing found for the mapped items.'
      : unused.length ? 'In the recorded map this work does not combine with another change. Verify the missing dependencies.'
      : warning ? 'No joint risk found in the available schedule.' : 'It does not combine with any scheduled change into an outage or a lost spare.');
  }
  const vis = state.vis;
  if (vis.failed) lines.push('Jira could not confirm visibility. Partner work items are unnamed.');
  const byId = new Map(others.map((c) => [c.id, c]));
  const keyOf = (id) => vis.failed ? 'an unnamed change' : (byId.has(id) && display(byId.get(id), vis).key) || 'a work item you cannot see';
  const keysOf = (set) => groupHiddenChanges(set.map(keyOf), vis.failed ? 'an unnamed change' : undefined);
  r.restricted = (id) => vis.failed || !vis.map[id];
  r.partnerWarnings = new Set();
  r.partnerWork = new Map();
  const detailsFor = (ids, includeCandidate) => {
    const info = [];
    const bookings = [];
    for (const id of new Set(ids)) {
      const ch = byId.get(id);
      if (!ch || !vis.map[id]) continue;
      const { labelWarning } = displayWork(ch);
      if (labelWarning) r.partnerWarnings.add(`${keyOf(id)} · ${labelWarning}`);
      if (ch.rolling || ch.batchSize || ch.downtimeMin) r.partnerWork.set(id, {
        key: keyOf(id), rolling: !!ch.rolling, batchSize: ch.batchSize, batch: ch.batchText, downtimeMinutes: ch.downtimeMin });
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
    if (event.unfixed) info.unshift(`Possible overlap · ${impactMinutes(event)} because ${bookingCaveat.toLowerCase()}.`);
    const verdict = (outage ? 'Outage' : 'No spare left') + (event.rollingFallback ? ' · ' + rollingMessage(event) : '');
    const existing = event.already ? ' The existing schedule already has this risk then.' +
      (checkWindow && outage ? ' Point 3 shows the existing causes.' : '') : '';
    if (event.conservative) {
      lines.push(`${verdict} · ${range(event.start, event.end, tz, { exact: true })}. ${subject} may contribute to the risk for ${event.services.join(', ')}. The cause search was limited.${existing}`, ...info);
      return;
    }
    const sets = event.alternatives?.length ? event.alternatives : [event.with];
    const details = outage ? event.alternativeCuts : event.alternativePoints;
    const different = details?.some((items) => JSON.stringify(items) !== JSON.stringify(details[0]));
    const detail = (items) => outage ? `${items.join(' and ')} down` : `everything depends on ${items.join(', ')}`;
    const restricted = sets.map((set) => set.some(r.restricted));
    const partners = sets.map((set, i) => `with ${keysOf(set).join(' + ')}${different && !restricted[i] ? ' (' + detail(details[i]) + ')' : ''}`).join(', or ');
    const common = different || restricted.some(Boolean) ? '' : ` (${detail(outage ? event.lastPath : event.singlePoints)})`;
    const roll = [candidate, ...sets.flat().map((k) => byId.get(k))].filter((c) =>
      c && c.end < event.end && event.end <= c.end + (c.bufferMin ?? settings.bufferMin) * MIN);
    const minutes = [...new Set(roll.map((c) => c.bufferMin ?? settings.bufferMin))];
    // Only the actual item choices belong in the phase description.
    // Object keys are internal Jira IDs and may include restricted work.
    const down = [...new Set(Object.entries(event.choices || {})
      .filter(([id]) => id === candidate.key || !r.restricted(id)).flatMap(([, items]) => items))];
    const phase = !outage && down.length ? ` Rolling phase with ${down.length > 5 ? phaseItems(down) : down.join(' and ')} down.` : '';
    const when = range(event.start, event.end, tz, { exact: true }) + (minutes.length ? ` (incl. ${minutes.join('/')}-min rollback)` : '');
    const effect = outage ? 'cuts every working path for' : 'leaves no spare for';
    const limited = event.alternativesComplete === false ? ' Other combinations may also be sufficient.' : '';
    const exact = sets.map((set) => [subject, ...keysOf(set)].join(' + ')).join(' or ');
    lines.push(`${verdict} · ${when}.${phase} Together ${partners}, ${label} ${effect} ${event.services.join(', ')}${common}. Hypothetical combination · ${exact}.${limited}${existing}`, ...info);
  }
  r.collisions.forEach((event) => explain(event, true));
  if (r.costAtRisk != null) lines.push(`New joint downtime · ${riskAmount(r, money, 'about ')} at risk${basis(r)}, from illustrative service rates.`);
  r.exposures.forEach((event) => explain(event, false));
  const existing = [];
  r.existingSpans = [];
  for (const event of r.existingOutages || []) {
    const unfixed = event.services.filter((s) => s.unfixed);
    if (unfixed.length) existing.push(serviceImpacts(unfixed) + '.');
    for (const service of event.services) {
      // A continuous outage can have a hand-off. Only call two lists
      // alternatives when both apply in the same slice of time.
      const spans = [];
      for (const part of service.slices) {
        const alternatives = part.alternatives.map(keysOf);
        const causes = alternatives.map((set) => set.join(' + ')).join(' or ');
        const last = spans.at(-1);
        if (last && last.end === part.start && last.causes === causes && last.complete === part.complete) last.end = part.end;
        else spans.push({ service: service.name, start: part.start, end: part.end, alternatives, causes, complete: part.complete });
      }
      for (const span of spans) {
        const { start, end, causes, complete } = span;
        // A different cause can take over mid-outage. An upper bound for
        // the whole service is not necessarily the bound for either cause.
        const part = service.unfixed && spans.length > 1
          ? clipEvent({ ...event, services: [service] }, [[start, end]]).services[0] : service;
        if (part.unfixed) {
          span.unfixed = true;
          span.maxMinutes = part.minutes;
        }
        r.existingSpans.push(span);
        const limited = (complete ? '' : ' Other causes may exist (limited search).') + (event.rollingFallback ? ' ' + rollingMessage(event) : '');
        const bound = part.unfixed && spans.length > 1 ? ` · ${impactMinutes(part)}` : '';
        existing.push(`Existing outage · ${service.name} · ${causes || 'cause not established'} · ${range(start, end, tz, { exact: true })}${bound}.${limited}`);
      }
    }
    if (event.type !== 'alone') existing.push(...detailsFor(event.changes, false));
  }
  return { lines, planned, notes, warning, otherWarning, dateWarning, labelsWarning, titleWarning, minimums, existing,
    services: r.servicesTouched, result: r, keyOf, fit };
}

async function readState() {
  await refreshIfDue();
  const state = await keepDemoFresh(await loadAll(), { persist: false });
  const [vis, fresh] = await Promise.all([visibility(state.changes), readScheduleWork(state, { rememberStatus: true })]);
  return { ...fresh, vis };
}

const noMap = 'Last Path has no service map yet. A Jira administrator can load the demo or import a map in Jira settings > Marketplace apps > Last Path setup.';
const noTime = 'Not checked · The time limit was reached. Try again later.';
const createChange = 'Create the Jira change now: until it exists, the next check cannot see this work.';
const defaultWindows = "These are Last Path's example windows. An administrator has not set your own yet.";
const consent = 'Jira could not confirm what you can see. Open Last Path once in Jira with this account, allow access if asked, then try again.';

const itemSearch = 'Look up the item names or IDs on the service map. Call find-items.';
const unknownItemsHint = (list) => `Not checked. I need every configuration item to be on the service map. Not on the map: ${list.join(', ')}. ${itemSearch}`;

async function prepareWork({ cis, start, durationMinutes, rolling, batchSize, issueKey }, { search = false, legacy = false } = {}) {
  if (typeof rolling === 'string' && /^(true|false)$/i.test(rolling.trim())) rolling = rolling.trim().toLowerCase() === 'true';
  if (rolling !== undefined && typeof rolling !== 'boolean') return 'Set rolling to true for one item at a time or false for all items together. Nothing was saved.';
  const state = await readState();
  const { topology, settings } = state;
  if (!topology.services?.length) return noMap;
  let booking;
  if (issueKey !== undefined) {
    if (typeof issueKey !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey.trim().toUpperCase())) {
      return 'Give one visible Jira work item key, for example ITC-1.';
    }
    booking = await visibleChange(state, issueKey.trim().toUpperCase());
    if (typeof booking === 'string') return booking;
  }
  const bookedDuration = durationMinutes === undefined && !!booking;
  if (durationMinutes === undefined) durationMinutes = bookedDuration ? (booking.ch.end - booking.ch.start) / MIN : legacy ? 60 : undefined;
  const dur = Number(durationMinutes);
  if (bookedDuration ? !Number.isFinite(dur) || dur <= 0
    : !Number.isInteger(dur) || dur < 5 || dur > 10080 || !['number', 'string'].includes(typeof durationMinutes)) {
    return 'Duration must be at least 5 minutes and at most 10,080 minutes. Nothing was saved.';
  }
  const tz = safeZone(settings.tz);
  const known = new Set((topology.cis || []).map((c) => c.id));
  const input = cis ?? booking?.ch.cis;
  const list = cis == null && booking ? input : [];
  if (cis != null || !booking) {
    // Keep full Assets item labels. If no exact item matches, recognise a
    // whole service name or an entry in a comma-separated list of inputs.
    const match = ciMatcher(topology);
    const requested = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
    const serviceNames = new Set(requested.filter((part) => typeof part === 'string').map((part) => part.trim().toLowerCase()));
    const services = topology.services.filter((service) => [service.id, service.name].some((name) => name && serviceNames.has(name.toLowerCase())));
    if (services.length) {
      const exactItems = new Set();
      for (const part of requested) if (typeof part === 'string') {
        const parts = [];
        match.parse(part, { ciField: { kind: 'text' } }, (hit, raw) => parts.push(hit || raw));
        if (parts.length === 1 && known.has(parts[0])) exactItems.add(part.trim().toLowerCase());
      }
      const named = services.filter((service) => [service.id, service.name].some((name) =>
        name && serviceNames.has(name.toLowerCase()) && !exactItems.has(name.toLowerCase())));
      if (named.length) {
        return ['Not checked. I need configuration items.',
          ...compileServices({ ...topology, services: named }).map((service) =>
            `${service.name} is a service. Its items are ${namedList([...service.cis].slice(0, 12), Math.max(0, service.cis.size - 12))}.`),
          `${itemSearch} Confirm which items will go down.`].join(' ');
      }
    }
    match.parse(input, { ciField: { kind: 'text' } }, (hit, raw) => list.push(hit || raw));
  }
  const items = [...new Set(list)];
  // An explicit mode replaces the booked mode. An explicit rolling=true
  // starts at one at a time unless the caller also supplies a batch.
  const recordedBatch = booking?.work.batchText?.match(/\d+(?:\.\d+)?%/)?.[0] ?? booking?.work.batchSize;
  const mode = checkBatch(batchSize ?? (rolling === undefined ? recordedBatch : undefined),
    rolling ?? (batchSize === undefined && recordedBatch === undefined ? booking?.work.rolling : undefined), items.length);
  if (mode.error) return mode.error;
  if (bookedDuration && booking.work.downtimeMin) mode.downtimeMin = booking.work.downtimeMin;
  if (!items.some((x) => known.has(x))) {
    return ['Not checked. I need at least one configuration item from the service map.',
      items.length && `Unknown items include ${items.join(', ')}.`, itemSearch].filter(Boolean).join(' ');
  }
  const parsed = start === undefined && (booking || search) ? { ms: booking?.ch.start ?? Date.now() } : parseTime(start, settings);
  const t = parsed.ms;
  if (!Number.isFinite(t)) return invalidStart(parsed, tz);
  return { state, list: items, mode, t, end: t + Math.round(dur * MIN), tz, known, dur, legacy: legacy && !booking,
    ...(booking && { issueKey: booking.basics.key, issueId: booking.ch.id, bufferMin: booking.ch.bufferMin ?? settings.bufferMin,
      labelWarning: rolling === undefined && batchSize === undefined ? booking.work.labelWarning : undefined }) };
}

// Both tools read the same permission-filtered causes. Keep the snapshot
// for the alternative search rather than refreshing Jira a second time.
async function assessWindow(work) {
  const { state, list, mode, t, end, tz } = work;
  const { settings } = state;
  const candidate = { key: work.issueId ?? 'WHAT-IF', cis: list, start: t, end, bufferMin: work.bufferMin ?? settings.bufferMin, ...mode };
  const read = scheduleRead(settings);
  const r = await whatIfLines(state, candidate, 'this work', read.search);
  if (r.error) return r;
  if (work.legacy) {
    const assumed = 'Duration not supplied. Confirm the assumed 60 minutes before relying on this check.';
    r.warning = [assumed, r.warning].filter(Boolean).join(' ');
    r.otherWarning = [assumed, r.otherWarning].filter(Boolean).join(' ');
  }
  const { fit } = r;
  const sameItem = sameItemWork(candidate, state.changes, state.vis, settings.bufferMin, !work.issueKey);
  const data = simulationReport(r.result, candidate, r.keyOf, fit, tz, [r.otherWarning, r.dateWarning, r.labelsWarning, r.titleWarning, work.labelWarning,
    state.vis.failed && 'Jira could not confirm visibility. Partner work items are unnamed.', t <= Date.now() && fit.notes[0]],
  { ...read.fields, sameItem: sameItem.warnings, ...(work.issueKey && { issueKey: work.issueKey }) });
  const numbers = numbersToConfirm(state.topology, candidate, await confirmedFacts(state.topology, Date.now(), settings), [], Infinity);
  const unconfirmed = numbers.filter((n) => !n.assumed).map((n) => n.text);
  data.toConfirm = [...r.minimums.map((minimum) => minimum.text), ...unconfirmed];
  if (r.minimums.length) {
    if (data.verdict === 'safe') data.verdict = 'unchecked';
    data.warnings.push(...r.minimums.map((minimum) => minimum.text));
  }
  if (data.unknownItems.length) data.warnings.push(itemSearch);
  return { r, fit, data, read, sameItem, unconfirmed };
}

export const checkWindowText = async (input, report) => boundedText(await checkWindow(input, report));
async function checkWindow(input, report) {
  // Legacy direct callers used an hour. The public action schema now asks
  // for the actual duration and never defaults the safe-start search.
  const legacy = input.durationMinutes === undefined;
  const work = await prepareWork(input, { legacy });
  if (typeof work === 'string') return work;
  const { list, mode, dur, t, end, tz } = work;
  const { r, fit, data, read, sameItem, error } = await assessWindow(work);
  if (error) return error;
  report?.(data);
  const head = `What-if · ${list.join(', ')} down ${range(t, end, tz, { exact: true })} (${tz}), ${durationText(dur, mode)} plus ${data.bufferMinutes} minutes for rollback. Services affected — ${r.services.join(', ') || 'none identified'}.`;
  const lines = [...[r.otherWarning, r.dateWarning, r.labelsWarning, r.titleWarning, work.labelWarning, read.line, data.unknownItems.length && itemSearch].filter(Boolean), head,
    '1. Window fit', ...fit.notes,
    '2. Collisions and lost spares with this work', ...sameItem.warnings, ...sameItem.hints, ...r.lines,
    '3. Outages the schedule already has during this time (without this work)',
    ...(r.existing.length ? r.existing : [trackingWarning(work.state) ? 'Not checked.' : 'None found.']),
    '4. Planned outage from this work alone', r.planned, ...r.notes, ...data.toConfirm, 'Nothing was saved.'];
  return [...new Set(lines)].join('\n');
}

export async function findItemsText(query, report) {
  const deadline = Date.now() + 8000;
  const [topology, settings] = await Promise.all([store.getTopology(), store.getSettings()]);
  return findItems(topology, query, report, deadline, mapWarning(settings));
}

function jointReason(e, code, tz) {
  const sets = e.alternatives.map((set) => ['this work', ...set].join(' + ')).join(' or ');
  const services = e.services.join(', ');
  const when = range(Date.parse(e.start), Date.parse(e.end), tz, { exact: true });
  const effect = code === 'outage' ? `can take down ${services}` : `can leave ${services} with no spare`;
  const risk = sets ? `${sets} ${effect}` : `${services} at risk, cause not established`;
  const bound = e.unfixed ? `, up to ${e.maxMinutes} min` : '';
  return { code, services: e.services, detail: `${risk} · ${when}${bound}`,
    ...(e.unfixed && { unfixed: true, maxMinutes: e.maxMinutes }) };
}

// A pass can still leave services without a spare while the work runs.
function spareNote(paths) {
  const names = [...new Set(paths.flatMap((p) => p.services))];
  const more = Math.max(0, ...paths.map((p) => p.moreServices ?? 0));
  const items = [...new Set(paths.flatMap((p) => p.items))];
  const shown = names.slice(0, 4);
  const rest = names.length - shown.length + more;
  return `While it runs, ${shown.join(', ')}${rest ? ` and ${plural(rest, 'more service')}` : ''} ${names.length + more > 1 ? 'have' : 'has'} no spare${
    items.length && items.length <= 3 ? ` (everything depends on ${items.join(', ')})` : ''}. Have the way back ready.`;
}

export async function deploymentGateText(input, report) {
  const deadline = Date.now() + 8000;
  const unchecked = (detail) => {
    report?.(refusalData('deployment-gate', detail));
    return 'GATE · REVIEW. ' + detail;
  };
  const { acceptPlannedOutage = 'no' } = input;
  if (!['yes', 'no'].includes(acceptPlannedOutage)) return unchecked('Set acceptPlannedOutage to "yes" or "no".');
  const work = await prepareWork(input);
  if (Date.now() >= deadline) return unchecked(noTime);
  if (typeof work === 'string') return unchecked(work);
  const missing = work.list.filter((id) => !work.known.has(id));
  if (missing.length) {
    return unchecked(unknownItemsHint(missing));
  }
  const { r: check, data: r, read, sameItem, unconfirmed, error } = await assessWindow(work);
  if (Date.now() >= deadline) return unchecked(noTime);
  if (error) return unchecked(error);
  const { t, tz, dur, mode } = work;
  const fail = [];
  const review = [];
  for (const e of r.collisions) fail.push(jointReason(e, 'outage', tz));
  // Accepting this work's own downtime never turns into a pass. It asks a
  // person to confirm it, and every other reason still fails the gate.
  const accepted = acceptPlannedOutage === 'yes';
  if (r.plannedOutages.length) (accepted ? review : fail).push({ code: 'planned-outage', services: r.plannedOutages,
    detail: `this work alone can take down ${r.plannedOutages.join(r.rolling ? ' or ' : ', ')}${accepted ? '. The caller accepts it. A person must confirm it' : ''}` });
  for (const e of r.exposures) fail.push(jointReason(e, 'no-redundancy', tz));
  if (r.freeze) fail.push({ code: 'freeze', detail: `overlaps ${r.freeze}` });
  else if (!r.windowFit) {
    if (usingDefaults(work.state.settings)) review.push({ code: 'default-windows', detail: defaultWindows });
    else fail.push({ code: 'outside-window', detail: 'work plus rollback does not fit a maintenance window' });
  }
  for (const detail of sameItem.warnings) review.push({ code: 'same-item', detail });
  for (const minimum of check.minimums) {
    if (minimum.atMinimum) review.push({ code: 'minimum-not-stated', detail: minimum.text });
  }
  const busy = [...new Set(r.existingOutages.map((e) => e.service).filter((s) => r.services.includes(s)))];
  if (busy.length) review.push({ code: 'existing-outage', services: busy,
    detail: `the schedule already predicts an outage for ${busy.join(', ')} then` });
  if (r.existingOutages.some((e) => e.complete === false)) r.warnings.push('The existing outage cause search was limited.');
  let nextStart = null;
  if ((fail.length || sameItem.warnings.length) && (accepted || !r.plannedOutages.length) && !r.warnings.length && !r.truncated) {
    const windows = schedulingWindows(work.state, Math.max(t, Date.now()));
    let search;
    const message = findStarts({ ...work, deadline, acceptPlannedOutage: accepted, includeTitles: true }, windows, (result) => { search = result; }, 1);
    nextStart = search?.starts.find((slot) => !slot.sameItem) ?? null;
    r.warnings.push(...(search?.warnings ?? [message]));
  }
  for (const detail of r.warnings) {
    if (!review.some((reason) => reason.detail === detail)) review.push({ code: 'incomplete-check', detail });
  }
  if (r.truncated) review.push({ code: 'incomplete-check', detail: 'the result was shortened' });
  if (!fail.length && !review.length && r.verdict === 'safe') {
    for (const detail of unconfirmed) review.push({ code: 'minimum-not-confirmed', detail });
  }
  const gate = fail.length ? 'fail' : review.length || r.verdict !== 'safe' ? 'review' : 'pass';
  const reasons = [...fail, ...review];
  const book = gate === 'pass' && !work.issueKey;
  const { downtimeMin, ...workMode } = mode;
  report?.({ gate, verdict: r.verdict, reasons, nextStart, ...(book && { nextStep: 'create-change' }),
    ...(work.issueKey && { issueKey: work.issueKey }), ...(downtimeMin && { downtimeMinutes: downtimeMin }), ...read.fields,
    zone: tz, start: r.start, end: r.end, minutes: dur,
    rollbackEnd: r.rollbackEnd, bufferMinutes: r.bufferMinutes, ...workMode, items: r.items, services: r.services,
    window: r.window, lastPaths: r.lastPaths, toConfirm: r.toConfirm, warnings: r.warnings, truncated: r.truncated });
  return [`GATE · ${gate.toUpperCase()}. ${r.items.join(', ')} down ${jobTime(r, tz)}. Work · ${durationText(dur, mode)}.`,
    ...new Set(reasons.map(({ detail }) => detail[0].toUpperCase() + detail.slice(1).replace(/\.$/, '') + '.')),
    ...sameItem.hints,
    ...(!fail.length ? unconfirmed.filter((text) => !reasons.some((reason) => reason.detail === text)) : []),
    ...(read.line ? [read.line] : []),
    ...(gate === 'pass' ? ['No scheduled change combines with this work, and it fits the maintenance window. This is not an approval.'] : []),
    ...(r.lastPaths.length && !fail.length ? [spareNote(r.lastPaths)] : []),
    // Without this line a caller reads "no next start" as "we looked and found none".
    ...(!accepted && r.plannedOutages.length
      ? [`No other start is offered: this work takes ${r.plannedOutages.join(r.rolling ? ' or ' : ', ')} down at any time. If that downtime is planned and agreed, check again with acceptPlannedOutage "yes".`] : []),
    ...(nextStart ? [`Next start with no new risk · ${jobTime(nextStart, tz)} (${nextStart.window}).`] : []),
    book ? createChange : 'Nothing was saved.'].join('\n');
}

// Only a direct user read may select a real booking. Do not search the
// cache by a possibly outdated key, or tell callers that a hidden row exists.
async function visibleChange(state, issueKey) {
  const notFound = 'That change is not in the Last Path change schedule, or you cannot see it.';
  let basics;
  try { basics = await jira.getIssueBasics(issueKey, { asUserIdentity: true }); }
  catch (e) { return [403, 404].includes(e.status) ? notFound : consent; }
  const ch = state.changes.find((c) => c.id === basics.id);
  if (!ch) return notFound;
  const work = displayWork(ch);
  return { ch, basics, work, missing: servicesOnlyNote(ch, state.settings.source) };
}

// The same counts the board shows, for the schedule as booked and with this
// one move. Shown before a write so nobody learns the effect afterwards.
function scheduleEffect(state, ch, to) {
  const until = Date.now() + 2500;
  const timeout = new Error('Schedule comparison time limit');
  const checkBudget = () => { if (Date.now() >= until) throw timeout; };
  const now = Date.now();
  const compare = (changes) => {
    const res = analyze({ ...pricing(state.settings), topology: state.topology, changes: asEngineChanges(changes),
      bufferMin: state.settings.bufferMin, now, rollingBudgetMs: 800, checkBudget });
    if (res.rollingFallback) return null;
    const exposures = res.exposures.filter((event) => !event.past);
    return {
      totals: { outages: res.totals.collisions, noRedundancy: res.totals.exposures,
        servicesWithNoSpare: new Set(exposures.flatMap((e) => e.services.map((service) => service.id))).size },
      exposures,
    };
  };
  try {
    const before = compare(state.changes);
    const after = before && compare(state.changes.map((c) => c.id === ch.id ? { ...c, ...to } : c));
    if (!after) return null;
    const more = after.totals.noRedundancy > before.totals.noRedundancy ||
      after.totals.servicesWithNoSpare > before.totals.servicesWithNoSpare;
    const prior = new Map(before.exposures.map((event) => [event.id, new Set(event.services.map((service) => service.id))]));
    const additions = more ? after.exposures.flatMap((event) => {
      const services = event.services.filter((service) => !prior.get(event.id)?.has(service.id)).map(({ name }) => name);
      if (!services.length) return [];
      return [{ changes: namedChanges(event.changes, (id) => state.vis.failed ? undefined : state.vis.map[id]?.key), services }];
    }) : [];
    return { before: before.totals, after: after.totals, ...(additions.length && { newNoSpare: additions }) };
  } catch (error) {
    if (error !== timeout) throw error;
    return null;
  }
}
const effectText = ({ before, after }) => `Whole schedule with this move · joint outages ${before.outages} → ${after.outages}, combinations with no spare left ${
  before.noRedundancy} → ${after.noRedundancy}.`;

const windowConfirmation = (key, start, end, sameItem) =>
  [`Set ${key} to start ${start} and end ${end}.`, ...sameItem].join(' ');

export const whatIfMoveText = async (input, report) => boundedText(await whatIfMove(input, report));
async function whatIfMove({ issueKey, newStart }, report) {
  const state = await readState();
  const { settings } = state;
  const tz = safeZone(settings.tz);
  const found = await visibleChange(state, issueKey);
  if (typeof found === 'string') return found;
  const { ch, basics, work, missing } = found;
  const searchPinned = ch.searchPinned;
  const pinnedNote = searchPinned ? `${basics.key} · ${searchPinnedMessage}. ` : ch.pinned ? `${basics.key} is pinned: Last Path will not move it. ` : '';
  if (missing.servicesOnly) return [pinnedNote.trim(), scheduleWarning(settings), mapWarning(settings), work.labelWarning,
    missing.servicesOnlyWarning + '.', missing.servicesOnlyFix].filter(Boolean).join(' ');
  const parsed = parseTime(newStart, settings);
  const t = parsed.ms;
  if (!Number.isFinite(t)) return invalidStart(parsed, tz);
  const end = t + (ch.end - ch.start);
  const candidate = { key: ch.id, cis: ch.cis, ...work, pinned: !!pinnedNote, start: t, end, bufferMin: ch.bufferMin ?? settings.bufferMin };
  const r = await whatIfLines(state, candidate, basics.key);
  if (r.error) return r.error;
  const { fit } = r;
  const notes = [...fit.notes];
  if (ch.start <= Date.now()) notes.unshift(`${basics.key} has already started, so it cannot be moved.`);
  if (r.warning) notes.unshift(r.warning);
  if (work.labelWarning) notes.unshift(work.labelWarning);
  if (pinnedNote) notes.unshift(pinnedNote.trim());
  const effect = scheduleEffect(state, ch, { start: t, end });
  const { warnings: sameItem } = sameItemWork(candidate, state.changes, state.vis, settings.bufferMin);
  const resolvedStart = offsetInstant(t, tz);
  const resolvedEnd = offsetInstant(end, tz);
  const confirmation = windowConfirmation(basics.key, resolvedStart, resolvedEnd, sameItem);
  const data = simulationReport(r.result, candidate, r.keyOf, fit, tz, [...notes.slice(0, -1),
    state.vis.failed && 'Jira could not confirm visibility. Partner work items are unnamed.'],
  { issueKey: basics.key, from: span(ch), pinned: !!pinnedNote, resolvedStart, resolvedEnd, confirmation,
    ...(sameItem.length && { sameItem }), ...(effect && { schedule: effect }) });
  const additions = effect?.newNoSpare || [];
  if (additions.length && data.verdict === 'safe') data.verdict = 'no-redundancy';
  if (sameItem.length && data.verdict === 'safe') data.verdict = 'same-item';
  const spares = additions.map((event) =>
    `After the move, ${namedList(event.changes)} ${event.changes.length === 1 && !/^\d+ changes you cannot see$/.test(event.changes[0]) ? 'leaves' : 'leave'} ${namedList(event.services)} with no spare.`);
  if (effect && effect.after.servicesWithNoSpare > effect.before.servicesWithNoSpare) {
    spares.unshift(`The number of services with no spare rises from ${effect.before.servicesWithNoSpare} to ${effect.after.servicesWithNoSpare}.`);
  }
  report?.(data);
  return [`What-if · ${basics.key}${batchName(work) ? ' · ' + batchName(work) + ' ·' : ''} moved from ${range(ch.start, ch.end, tz, { exact: true })} to ${range(t, end, tz, { exact: true })} (${tz}), plus ${ch.bufferMin ?? settings.bufferMin} minutes for rollback.`,
    confirmation, ...notes, ...r.lines, ...(effect ? [effectText(effect)] : []), ...spares, 'Nothing was saved.'].join('\n');
}

async function requestedWindow(state, row, labels, input, deadline) {
  const { settings } = state;
  const tz = safeZone(settings.tz);
  let usedBookingClock = false;
  const instant = (raw, bookedAt) => {
    let parsed = parseTime(raw, settings);
    if (typeof raw === 'string' && parsed.bareDay) {
      // Suggest the booked wall clock if the request named only the day.
      // This is a proposed instant and still needs explicit confirmation.
      parsed = parseTime(`${raw} ${fmtTime(bookedAt, tz)}`, settings);
      parsed.ms += (bookedAt % MIN + MIN) % MIN;
      usedBookingClock = true;
    }
    if (typeof raw !== 'string' || !Number.isFinite(parsed.ms)) throw new Error(invalidStart(parsed, tz));
    return parsed;
  };
  const requestedStart = instant(input.start, row.start);
  const requestedEnd = input.end === undefined ? null : instant(input.end, row.end);
  const start = requestedStart.ms;
  const end = requestedEnd?.ms ?? start + (row.end - row.start);
  const resolvedStart = offsetInstant(start, tz);
  const resolvedEnd = offsetInstant(end, tz);
  if (!requestedStart.explicitDate || (requestedEnd && !requestedEnd.explicitDate)) {
    const next = start <= Date.now() ? 'That start has already passed. Choose another date and time.'
      : 'Confirm the exact date and time, then submit both instants.';
    throw new Error(['Nothing was saved.', usedBookingClock && 'I used the existing booking time for the missing clock time.',
      windowConfirmation(input.key, resolvedStart, resolvedEnd, []), next].filter(Boolean).join(' '));
  }
  // Preserve an existing short Jira booking, just as the editor does.
  const duration = end - start;
  if (duration <= 0 || (duration !== row.end - row.start && (duration < 5 * MIN || duration > 10080 * MIN))) {
    throw new Error('A new duration must be between 5 minutes and 7 days.');
  }
  if (start === row.start && end === row.end) throw new Error('This change is already scheduled for that time.');
  const fit = placeNotes(start, end, schedulingWindows(state, start), tz, row.bufferMin);
  if (start <= Date.now()) throw new Error(fit.notes[0]);

  // A different end can change the interpretation of a downtime label.
  // Evaluate exactly what Jira will return, including the rollback time.
  const work = displayWork(readWork({ ...row, start, end }, labels));
  const candidate = { key: row.id, cis: row.cis, ...work, start, end, bufferMin: row.bufferMin };
  const { r, warning, labelsWarning, error } = simulate(state, candidate);
  if (error) throw new Error(error);
  const outages = new Set([...r.aloneServices, ...r.collisions.flatMap((e) => e.services)]);
  const exposed = new Set(r.exposures.flatMap((e) => e.services));
  const risks = [!fit.inside && fit.notes[0], outages.size && `Outage for ${[...outages].join(', ')}.`,
    exposed.size && `No spare left for ${[...exposed].join(', ')}.`].filter(Boolean);
  if (risks.length) throw new Error(risks.join(' ') + ' Look for another start or use Find safe times on the board.');
  if (warning || labelsWarning || work.labelWarning) throw new Error(warning || labelsWarning || work.labelWarning);
  if (!r.aloneSafe || r.rollingUnchecked || !r.servicesTouched.length) {
    throw new Error('The service map or rolling check could not confirm this move is safe.');
  }
  const partners = [...sameItemBookings(candidate, state.changes, settings.bufferMin)].map(({ row }) => row.id);
  if (partners.length) {
    const map = await jira.visibleIssues(partners, { idsOnly: true, deadline }).catch(() => ({}));
    const { warnings: sameItem } = sameItemWork(candidate, state.changes, { map }, settings.bufferMin);
    const confirmation = windowConfirmation(input.key, resolvedStart, resolvedEnd, sameItem);
    if (input.confirmedWindow !== confirmation) {
      throw new Error(`Nothing was saved. Confirm this booking with the user. ${confirmation}`);
    }
  }
  return { to: { start, end }, window: fit.window, bookedWith: partners };
}

export async function setChangeWindowText(ctx, input) {
  const result = await applyRequestedWindow(ctx, input.key,
    (state, row, labels, deadline) => requestedWindow(state, row, labels, input, deadline));
  const [move] = result.applied;
  if (!move) return (result.failed[0]?.reason || result.warning).replace(/[\r\n]+/g, ' ');
  const note = move.commented ? '' : move.commentUnconfirmed ? ' Comment unconfirmed.' : ' No comment added.';
  return [`${move.key} now ${move.toLabel} (${result.zone}). Jira updated.${note}`,
    [result.outcome, result.warning].filter(Boolean).join(' ')].filter(Boolean).join('\n');
}

async function existingWork({ issueKey, start }) {
  const state = await readState();
  const { settings, topology } = state;
  const found = await visibleChange(state, issueKey);
  if (typeof found === 'string') return found;
  const { ch, basics, work: mode, missing } = found;
  if (!topology.services?.length) return noMap;
  if (missing.servicesOnly) return missing.servicesOnlyWarning + '. ' + missing.servicesOnlyFix;
  if (ch.pinned) return 'That change is pinned. No start suggested.';
  if (ch.start <= Date.now()) return 'That change has already started. No start suggested.';
  if (mode.labelWarning) return 'Not checked · ' + mode.labelWarning;
  const tz = safeZone(settings.tz);
  const parsed = start === undefined ? { ms: Date.now() } : parseTime(start, settings);
  if (!Number.isFinite(parsed.ms)) return invalidStart(parsed, tz);
  // Keep the entire booking, even if only part is declared downtime.
  // Only the candidate gets its override. Other rows use their own buffer.
  return { state: { ...state, changes: state.changes.filter((c) => c.id !== ch.id) },
    issueKey: basics.key, issueId: ch.id, list: ch.cis, mode, tz, t: parsed.ms, dur: (ch.end - ch.start) / MIN,
    bufferMin: ch.bufferMin ?? settings.bufferMin, known: new Set(topology.cis.map((c) => c.id)) };
}

export async function suggestSafeStartText(input, report) {
  const deadline = Date.now() + 8000;
  const { acceptPlannedOutage = 'no' } = input;
  if (!['yes', 'no'].includes(acceptPlannedOutage)) return 'Set acceptPlannedOutage to "yes" or "no".';
  if (!input.issueKey) {
    const missing = [];
    if (!String(input.cis ?? '').trim()) missing.push('configurationItems');
    if (input.durationMinutes === undefined) missing.push('durationMinutes');
    if (missing.length) return `Provide ${missing.join(' and ')}, or give the issueKey of a visible change.`;
  }
  const work = input.issueKey ? await existingWork(input) : await prepareWork({ ...input, issueKey: undefined }, { search: true });
  if (Date.now() >= deadline) return noTime;
  if (typeof work === 'string') return work;
  const { state, t } = work;
  const read = scheduleRead(state.settings);
  const warning = [scheduleWarning(state.settings, false, false, read.search), mapWarning(state.settings),
    state.vis.failed && 'Jira could not confirm visibility or current work labels.',
    state.demoWaiting && 'The demo needs a refresh before a start can be suggested.'].filter(Boolean).join(' ');
  const dated = (text, result) => {
    report?.({ ...(result ?? refusalData('suggest-safe-start', text)), ...read.fields });
    return [text, read.line].filter(Boolean).join('\n');
  };
  if (warning) {
    const text = `Not checked · ${warning} No start suggested.`;
    return dated(text, { ...refusalData('suggest-safe-start', text), starts: [], warnings: [warning] });
  }
  // An existing booking was removed from this snapshot for the trial.
  const tracking = !work.issueKey && trackingWarning(state);
  if (tracking) {
    return dated(`Not checked. ${tracking} No start suggested.`, { verdict: 'unchecked', starts: [], warnings: [tracking] });
  }
  let result;
  const text = findStarts({ ...work, deadline, acceptPlannedOutage: acceptPlannedOutage === 'yes', includeTitles: true },
    schedulingWindows(state, Math.max(t, Date.now())), (value) => { result = value; });
  return dated(text, result);
}

export async function mapHealthText(service, report) {
  const { topology, changes, settings, vis } = await readState();
  const count = vis.failed ? null : servicesOnlyCount(changes, vis.map);
  return inspectMap(topology, service, count, [mapWarning(settings), scheduleWarning(settings)], report);
}

// ---------------------------------------------------------------- CAB pack
// The board uses separators between labels. Read each CAB cell as prose instead.
const cabText = (text) => String(text || '—').replaceAll(' · ', '. ')
  .replaceAll('outside business hours, rates by service', 'illustrative off-hours rates');
const txt = (text) => ({ type: 'text', text: cabText(text) });
const para = (...parts) => ({ type: 'paragraph', content: parts.map((p) => (typeof p === 'string' ? txt(p) : p)) });
const heading = (t, level = 2) => ({ type: 'heading', attrs: { level }, content: [txt(t)] });
const MAX_LINKS = 30;
const ADF_MAX = 30_000; // Local budget, measured on the entire serialized UTF-8 document.
const bytes = (doc) => Buffer.byteLength(JSON.stringify(doc), 'utf8');
const clip = (s, max) => s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
const allWindowsLabel = 'All upcoming windows';
const cabLabel = (w, tz) => Number.isFinite(w.start) ? `${cabText(w.name)}, ${range(w.start, w.end, tz)}` : cabText(w.name);

function cabHeading(b, chosen) {
  const date = new Intl.DateTimeFormat('en-US', { timeZone: b.tz, month: 'short', day: 'numeric', year: 'numeric' });
  // Never use private changes to determine a public title. With no dated
  // windows, reuse the open report for its scope until the CAB closes it.
  if (!Number.isFinite(chosen?.start)) {
    const starts = b.windows.map((w) => w.start).filter(Number.isFinite);
    const span = starts.length && `${date.format(Math.min(...starts))} – ${date.format(Math.max(...starts))}`;
    if (chosen) return 'CAB pack for changes outside maintenance windows' + (span ? ` (CAB period ${span})` : '');
    // Preserve the existing all-windows lookup, including legacy Jira packs.
    return span ? `CAB pack · ${span}` : 'CAB pack for all upcoming changes';
  }
  // An explicit window has its own title, lock and link register even if
  // it is the only window on the board. Never reuse a date-only title.
  const labelFor = (w) => clip(`${cabText(w.name)}, ${date.format(w.start)}, ${fmtTime(w.start, b.tz)} – ${fmtTime(w.end, b.tz)} ${w.zone}`, 164);
  const label = labelFor(chosen);
  const sameLabel = b.windows.some((w) => w !== chosen && Number.isFinite(w.start) && labelFor(w) === label);
  const suffix = sameLabel ? ' ' + createHash('sha256').update(String(chosen.id)).digest('hex').slice(0, 10) : '';
  return `CAB pack for ${label}${suffix}`;
}

// The same finding can appear in several window tables. Its board id is
// consistent *within* this call. It is not a persistent decision id.
const cabFindTimes = '“Find safe times” on the Last Path board can propose new times. It leaves the changes that must stay in place.';

const cabSearchStopped = 'The search for proposed times stopped early. Use “Find safe times” on the Last Path board to continue.';

function cabDecisions(b, scope, names, proposals, exposureNotes, bounded) {
  const tasks = [];
  let size = 0;
  let omitted = 0;
  const add = (sentence) => {
    const task = { type: 'taskItem', attrs: { localId: randomUUID(), state: 'TODO' }, content: [txt(bounded(sentence, 1000))] };
    // Leave room for the caveats, footer and shortening notice. Once the
    // list fills up, do not let a less serious decision jump the queue.
    size += bytes(task) + 1;
    if (size > 24_000) omitted += 1;
    else tasks.push(task);
  };
  for (const kind of ['collisions', 'exposures', 'alone']) {
    const findings = new Map();
    for (const w of scope) for (const event of w[kind]) {
      if (!findings.has(event.id)) findings.set(event.id, []);
      findings.get(event.id).push(event);
    }
    for (const cards of findings.values()) {
      const [ev] = cards;
      const keys = [...new Set(cards.flatMap((c) => c.changes.map((x) => names.get(x.id)?.text)).filter(Boolean))];
      const restricted = Math.max(...cards.map((c) => c.changes.filter((x) => !names.has(x.id)).length));
      if (restricted) keys.push(restricted === 1 ? 'a restricted change' : `${restricted} changes you cannot see`);
      const services = [...new Map(cards.flatMap((c) => c.services.map((s) => [s.id, s]))).values()];
      const serviceNames = services.map((s) => s.name);
      const list = ev.rollingAlternatives ? serviceNames.join(' or ') : namedList(serviceNames);
      const details = cards.map((c) => serviceImpacts(c.services)).join(' and ');
      const cost = (c) => kind === 'exposures' ? 'Cost depends on whether a service goes down'
        : Number.isFinite(c.costAtRisk) ? `${riskAmount(c, money)} ${kind === 'alone' ? 'estimated downtime cost' : 'at risk'}`
          : 'No downtime cost estimated';
      const at = cards.length > 1 ? 'during the periods below' : ev.unfixed
        ? `during the booking starting ${fmt(ev.start, b.tz)}` : `on ${fmt(ev.start, b.tz)}`;
      if (kind === 'alone') {
        add(`Approve ${keys.join(' and ')} as downtime for ${details} ${at}. ${cards.map(cost).join(' and ')}.`);
        continue;
      }
      const simple = cards.length === 1 && ev.alternativesComplete && ev.alternatives.length === 1;
      const move = simple && ev.changes.length === 1 ? 'move ' + keys[0]
        : simple && keys.length > 1 ? 'move one of ' + keys.join(', ')
        : 'review which changes to move (' + keys.join(', ') + ')';
      const possible = cards.some((c) => c.unfixed || c.rollingAlternatives || c.rollingFallback);
      if (kind === 'exposures') {
        const verb = possible ? 'could have' : services.length > 1 ? 'have' : 'has';
        const note = exposureNotes.get(ev.id);
        add(`Accept the risk or ${move}. ${list} ${verb} no spare left ${at}. ${details}. ${cost(ev)}.` + (note ? ' ' + note : ''));
        continue;
      }
      const verb = possible ? 'could go down' : services.length > 1 ? 'go down' : 'goes down';
      // Never add durations across clipped or overlapping windows.
      const duration = cards.length === 1 && services.every((s) => impactMinutes(s) === impactMinutes(services[0]))
        ? ' for ' + impactMinutes(services[0]) + (services.length > 1 ? ' each' : '') : '';
      const action = ev.unfixed ? 'Set exact times for ' + namedList(keys) : move[0].toUpperCase() + move.slice(1);
      const suggestion = proposals?.moves.get(ev.id);
      const estimate = cards.map((c) => (duration ? '' : serviceImpacts(c.services) + '. ') + cost(c) + '.').join(' ');
      add(`${action} or accept that ${list} ${verb}${duration} ${at}. ${estimate} ` +
        (suggestion ? `Last Path proposes: ${namedList(suggestion)}.` : proposals?.limited ? cabSearchStopped : cabFindTimes));
    }
  }
  for (const f of b.facts || []) {
    add(`Confirm with the owner of ${bounded(f.groupName, 300)}: does it really work with ${f.k} of ${f.n} up?`);
  }
  const nodes = [heading('Decisions for this CAB')];
  if (proposals?.limited && proposals.moves.size) nodes.push(para(cabSearchStopped));
  if (tasks.length) nodes.push({ type: 'taskList', attrs: { localId: randomUUID() }, content: tasks });
  else nodes.push(para('There are no decisions listed for this period.'));
  if (omitted) nodes.push(para(`Review ${plural(omitted, 'more decision')} on the Last Path board.`));
  return { nodes, omitted };
}

function cabDocument(b, chosen, scope, accountId, names, proposals, exposureNotes, limit = ADF_MAX) {
  const t = chosen ? chosen.totals : b.totals;
  const basisText = t.costBasis && cabText(t.costBasis);
  const rates = !basisText ? "estimated, from the map's cost per hour"
    : basisText.includes('illustrative') ? basisText : 'illustrative rates, ' + basisText;
  const partly = !!(b.warning || t.unchecked);
  const summary = t.collisions ? `Last Path finds ${outageCount(t)} with ${riskAmount(t, money)} at risk (${rates}).`
    : `Last Path finds no joint outage${partly ? ' among the items it could check' : ''}.`;
  const panelType = t.collisions ? 'error' : partly || t.exposures || t.freeze ? 'warning' : t.changes ? 'success' : 'info';
  const also = [t.exposures && `${plural(t.exposures, 'combination')} with no spare left`, t.alone && plural(t.alone, 'planned outage')].filter(Boolean);
  const panel = { type: 'panel', attrs: { panelType }, content: [para(summary)] };
  const intro = [
    para(`The schedule shows ${plural(t.naive, 'overlap warning')} between changes on the same service. ${overlapHelp}`),
    ...(also.length ? [para(`The schedule also has ${also.join(' and ')}.`)] : []),
    para(`Times in ${b.tz}. Verdicts and cost estimates include each change's rollback time (site default ${b.bufferMin} minutes).`),
  ];
  if (t.unfixed) intro.push(para(bookingNote(t)));
  if (b.warning) intro.push(para(b.warning));
  if (t.coveredCollisions) intro.push(para(`Planned downtime also covers ${plural(t.coveredCollisions, 'joint finding')}. Its cost is counted once as planned downtime.`));
  if (t.freeze) intro.push(para(`In a freeze. ${plural(t.freeze, 'change')}.`));
  const unmapped = t.unchecked - (t.rollingUnchecked || 0) - (t.scheduleUnchecked || 0);
  if (unmapped) intro.push(para(`Not checked. ${plural(unmapped, 'change')} with missing items or dependencies. Review the service map before approval.`));
  if (t.rollingUnchecked) intro.push(para(`Not checked. Rolling analysis could not rule out a joint risk for ${plural(t.rollingUnchecked, 'change')}.`));
  if (t.notFullyChecked > unmapped) intro.push(para(`${plural(t.notFullyChecked - unmapped, 'change')} with proven risk also had missing items or dependencies.`));
  if (b.factsTruncated) intro.push(para('Schedule-wide facts to verify (partial: more groups may matter).'));
  if (b.factsFailed) intro.push(para('The facts scan failed. Retry it on the board before approval.'));
  const requester = para(...(accountId ? ['Requested by ', jira.mention(accountId), ' with Last Path.'] : ['Created with Last Path.']));
  const footer = para('Tick each decision when the CAB takes it. Last Path asks before it rewrites a pack that has ticks. Record the reasons as comments.');
  const partial = new Set(b.changes.filter((c) => c.unknownCis.length || c.unlinkedCis?.length).map((c) => c.id));
  const rows = new Map(b.changes.map((c) => [c.id, c]));
  const modeFor = (id) => names.has(id) && rows.has(id) ? batchName(rows.get(id)) : '';
  const name = (x) => names.has(x.id) ? names.get(x.id).text + (modeFor(x.id) ? ', ' + modeFor(x.id) : '') +
    (partial.has(x.id) ? ' (unmapped items not checked)' : '') : 'a restricted change';
  // The same event may have several sufficient sets. Resolve each
  // member via cabNames, including every placeholder for restricted work.
  const work = (event) => {
    if (!event.alternativesComplete) return `Possible participants (limited search). ${groupHiddenChanges(event.changes.map(name), 'a restricted change').join(', ')}`;
    if (event.alternatives.length <= 1) return groupHiddenChanges(event.changes.map(name), 'a restricted change').join(' + ');
    const byKey = new Map(event.changes.filter((c) => c.key).map((c) => [c.key, c]));
    const keyFor = (key) => names.get(byKey.get(key)?.id)?.key || (/^\d+ changes you cannot see$/.test(key) ? key : 'a restricted change');
    const combinations = event.alternatives.map((set) => groupHiddenChanges(set.map(keyFor), 'a restricted change').join(' + ')).join(' or ');
    return [combinations, ...event.changes.filter((c) => modeFor(c.id))
      .map((c) => names.get(c.id).key + ', ' + modeFor(c.id))].join('. ');
  };
  // Rebuild the hint with the CAB audience's names. An administrator
  // creating the pack may see more Jira details than the eventual reader.
  const when = (event) => {
    const hint = caseDowntimeText(event.changes.filter((c) => names.has(c.id) && c.downtimeMin)
      .map((c) => ({ row: rows.get(c.id), key: names.get(c.id).key })));
    return hint ? `${event.when} ${hint}` : event.when;
  };
  const sharedFinding = (event) => event.changes.every((c) => names.has(c.id));
  const services = (event) => serviceImpacts(event.services, { separator: event.rollingAlternatives ? ' or ' : ', ' })
    + (event.rollingFallback ? '. ' + rollingMessage(event) : '');
  // A CAB reader may have less access than the person who created it.
  // Translate each run-up's alternatives through the same project and
  // security checks as the associated outage, even when the keys differ.
  const publicKey = new Map(b.changes.filter((c) => names.has(c.id)).map((c) => [c.key, names.get(c.id).key]));
  const runUp = (s) => {
    const causes = (s.alternatives || []).map((set) => groupHiddenChanges(set.map((key) => publicKey.get(key) || 'a restricted change'), 'a restricted change').join(' + ')).join(' or ');
    return `${s.name} (${s.minutes} min)${causes ? ' during ' + causes : ''}${s.alternativesComplete === false ? ' (limited search)' : ''}`;
  };
  let shortened = false;
  const bounded = (value, max = 480) => {
    const s = cabText(value);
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
    return [`${f.groupName} (${f.assumed ? 'map assumes' : 'recorded'} ${f.k} of ${f.n})`, sentence.replace(/; (\w)/g, (_, first) => '. ' + first.toUpperCase())];
  };

  // Build complete sections so shortening never leaves an orphaned heading.
  // Keep a visible notice even when no table at all fits the budget.
  const decisions = cabDecisions(b, scope, names, proposals, exposureNotes, bounded);
  if (decisions.omitted) shortened = true;
  for (const max of [24, 12, 6, 3, 1, 0]) {
    const content = [panel, ...decisions.nodes, ...intro];
    const seenNotes = new Set();
    for (const w of scope) {
      if (!max) break;
      content.push(heading(bounded(cabLabel(w, b.tz))));
      if (w.collisions.length) {
        content.push(heading('Outages to resolve', 3),
          table(['Changes', 'Services down', 'When', 'Items down together', 'At risk'], w.collisions,
            (c) => [work(c), services(c), when(c), sharedFinding(c) ? c.rollingCuts || c.lastPath.join(', ') : 'Restricted by Jira', riskAmount(c, money) + basis(c)], max));
        const runs = w.collisions.slice(0, max).flatMap((c) => c.runUps || []);
        if (runs.length) {
          const details = runs.flatMap((r) => r.services.map(runUp)).join('. ');
          if (details.length > 540) shortened = true;
          content.push(para('No spare left next to these outages. ' +
            (details.length <= 540 ? details + '.' : 'See the board for the full change lists.')));
        }
      }
      if (w.exposures.length) content.push(heading('No spare left', 3),
        table(['Changes', 'Services with no spare', 'When', w.exposures.some((e) => e.phaseText) ? 'Critical items by phase' : 'Everything depends on'], w.exposures,
          (e) => [work(e), services(e), when(e), sharedFinding(e) ? e.phaseText || e.singlePoints.join(', ') : 'Restricted by Jira'], max));
      if (w.alone.length) content.push(heading('Planned outages (approve as downtime)', 3),
        table(['Change', 'Services down', 'When'], w.alone, (e) => [work(e), services(e), e.when], max));
      if (w.coveredCollisions.length) content.push(heading('Joint risks during planned downtime (already counted)', 3),
        table(['Changes', 'Services down', 'When'], w.coveredCollisions, (e) => [work(e), services(e), when(e)], max));
      const invalid = w.visibleIds.filter((id) => names.has(id) && rows.get(id)?.labelWarning);
      if (invalid.length) content.push(para(bounded(invalid.map((id) =>
        `${names.get(id).key}. ${rows.get(id).labelWarning}`).join(' '))));
      const unchecked = w.visibleIds.filter((id) => names.has(id) && w.visibleStatus[id] === 'unchecked');
      for (const id of unchecked) {
        const row = rows.get(id);
        const checks = [neighbourWarning(row.missingNeighbours || [], (peer) => names.get(peer)?.key), ...(row.minimums || [])].filter(Boolean);
        if (checks.length) content.push(para(bounded(`${names.get(id).text} · Not checked. ${checks.join(' ')}`, 1000)));
      }
      const notes = w.lastPaths.filter((p) => names.has(p.id) && !seenNotes.has(p));
      for (const p of notes) seenNotes.add(p);
      if (notes.length) content.push(heading(lastPathHeading, 3),
        table(['Change', 'Services', 'Items that must stay up', 'When (rollback included)'], notes,
          (p) => [name(p) + (p.safe && !b.warning ? ' (Safe)' : unchecked.includes(p.id) ? ' (Not checked)' : ''), namedList(p.services, p.moreServices),
            (p.whileDown ? `With ${phaseItems(p.whileDown)} down, ` : '') + namedList(p.items, p.moreItems),
            range(p.from, p.to, b.tz)], max, 'in individual work items'),
        para(b.warning ? 'Check the schedule warning before approval.'
          : notes.every((p) => p.safe) ? 'These changes are safe as scheduled.'
            : unchecked.length ? 'Review each change’s verdict before approval.' : 'Only changes marked Safe are safe as scheduled.'),
        para('While each change runs alone in the time and any rolling phase shown, failure of any listed item takes the services in that row down.'));
      const unknown = w.totals.unchecked - (w.totals.rollingUnchecked || 0) - (w.totals.scheduleUnchecked || 0);
      if (unknown) content.push(para(`Not checked. ${plural(unknown, 'change')} with missing items or dependencies.`));
      if (w.totals.rollingUnchecked) content.push(para(`Not checked. Rolling analysis could not rule out a joint risk for ${plural(w.totals.rollingUnchecked, 'change')}.`));
      if (!w.totals.changes) content.push(para('No changes are scheduled in this window.'));
      else if (!b.warning && !notes.length && w.totals.changes === w.totals.safe) content.push(para('Every change in this window is safe as scheduled.'));
    }
    if (b.facts?.length && max >= 3) content.push(heading('Facts to verify before the CAB (whole schedule)'),
      table(['Group', 'What the minimum changes'], b.facts, factsRow, max));
    if (!max || (b.facts?.length && max < 3)) shortened = true;
    if (shortened) content.push(para('This pack was shortened. Review risks on the Last Path board and no-spare notes in individual work items.'));
    content.push(requester, footer);
    const adf = { type: 'doc', version: 1, content };
    if (bytes(adf) <= limit) return { adf, shortened };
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

const cabName = (item) => `${item.key} ${clip(item.summary || '', 52)}`.trimEnd();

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
  const rows = new Map(changes.map((c) => [c.id, c]));
  for (const w of scope) for (const id of w.visibleIds) {
    if (!shareable.has(id)) continue;
    const row = rows.get(id);
    if (!row?.labelWarning && !row?.checkWarnings?.length) continue;
    ids.add(id);
    for (const peer of row.missingNeighbours || []) if (shareable.has(peer)) ids.add(peer);
  }
  const map = await jira.visibleIssues([...ids], { asUserIdentity: false, deadline });
  const names = new Map();
  for (const id of ids) {
    const info = map[id];
    if (info?.restricted === false && info.projectKey === projectKey) {
      names.set(id, { key: info.key, text: cabName(info), movable: info.labelsKnown && !isPinned(info.labels) });
    }
  }
  return { names, linkable };
}

// Planning, metadata and even a rejected format can take time. The final
// preflight for *each* POST/PUT must still authorize exactly the names
// that went into this document. Fail without disclosing a stale key.
async function checkCabNames(names, projectKey, deadline) {
  const ids = [...names.keys()];
  if (!ids.length) return;
  const changed = 'Jira could not confirm that every named change can still be shared. Refresh the board and try again.';
  const readers = await Promise.all([true, false].map((asUserIdentity) =>
    jira.visibleIssues(ids, { asUserIdentity, deadline }))).catch(() => { throw new Error(changed); });
  for (const [id, name] of names) for (const reader of readers) {
    const issue = reader[id];
    if (issue?.restricted !== false || issue.projectKey !== projectKey ||
        issue.key !== name.key || cabName(issue) !== name.text) throw new Error(changed);
  }
}

// An outage takes priority over a loss of spare on the same service and
// minutes. Check a single named combination on its own to explain when a
// service listed under a current outage can appear in the plan's next step.
async function cabExposureNotes(b, scope, names, deadline) {
  const notes = new Map();
  if (b.warning || b.mapWarning || b.hiddenCount || b.totals.notFullyChecked || b.changes.length > 50) return notes;
  const namedCause = (e) => e.alternativesComplete && e.alternatives.length === 1 && !e.rollingFallback &&
    e.changes.every((c) => !c.rolling && names.has(c.id));
  const windows = scope.filter((w) => w.exposures.some(namedCause) && w.collisions.some(namedCause));
  if (!windows.length) return notes;
  const now = Date.now();
  const until = deadline - 2000;
  const monotonicEnd = performance.now() + Math.max(0, until - now);
  let trials = 32;
  const timeout = Symbol();
  const checkBudget = () => { if (Date.now() >= until || performance.now() >= monotonicEnd) throw timeout; };
  const overlaps = (left, right) => left.some(([a, b]) => right.some(([c, d]) => a < d && c < b));
  const byId = new Map(b.changes.map((c) => [c.id, c]));
  const keys = (e) => namedList(e.changes.map((c) => names.get(c.id).key));
  const topology = await store.getTopology();
  await store.checkRevision(b.revision);
  let compiled;
  try {
    for (const w of windows) for (const e of w.exposures.filter(namedCause)) {
      checkBudget();
      const shown = new Set(e.services.map((s) => s.id));
      const down = w.collisions.filter(namedCause).flatMap((outage) => outage.services
        .filter((s) => !shown.has(s.id) && overlaps(s.intervals, e.intervals)).map((service) => ({ outage, service })));
      if (!down.length) continue;
      if (!trials--) return notes;
      compiled ||= compileServices(topology, checkBudget);
      const candidates = new Set(down.map(({ service }) => service.id));
      const services = compiled.filter((s) => candidates.has(s.id));
      const changes = asEngineChanges(e.changes.map((c) => byId.get(c.id)));
      const comparison = analyze({ services, changes, now, bufferMin: b.bufferMin, planning: true, checkBudget });
      const withoutOutage = comparison.exposures.flatMap((finding) => clipEvent(finding, e.intervals, now)?.services || []);
      const reasons = new Map();
      for (const { outage, service } of down) {
        if (reasons.has(service.id) || !withoutOutage.some((s) => s.id === service.id && overlaps(s.intervals, service.intervals))) continue;
        reasons.set(service.id, `The pack lists ${service.name} under the ${outage.unfixed ? 'possible ' : ''}outage from ${keys(outage)}. ` +
          `${keys(e)} can leave that service with no spare once the outage is cleared.`);
      }
      if (reasons.size) notes.set(e.id, [...reasons.values()].join(' '));
    }
  } catch (error) {
    if (error !== timeout) throw error;
  }
  return notes;
}

// The full proposal action can spend 15 seconds and save an actionable plan.
// For a meeting note use the same planner only on a small, complete board.
// No plan is saved, and the Jira write always has priority over this hint.
async function cabProposals(b, scope, names, deadline) {
  const proposals = { moves: new Map(), limited: false };
  const ids = scope.flatMap((w) => w.collisions.flatMap((e) => e.changes.map((c) => c.id)));
  if (!ids.length) return proposals;
  if (b.warning || b.mapWarning || b.demoWaiting || b.hiddenCount || b.totals.notFullyChecked ||
      b.changes.length > 50) return null;
  if (Date.now() + 5000 >= deadline) return { ...proposals, limited: true };
  const candidates = [...new Set(ids.filter((id) => names.get(id)?.movable))];
  if (!candidates.length) return null;
  const [settings, topology, savedWindows, editable] = await Promise.all([
    store.getSettings(), store.getTopology(), store.getWindows(), jira.editableIssueIds(candidates),
  ]);
  if (settings.projectAdminsOnly || settings.resetting || settings.removal || settings.pendingDemo) return null;
  if (Date.now() + 2000 >= deadline) return { ...proposals, limited: true };
  if (!editable.size) return proposals;
  const windows = b.windows.filter((w) => w.id !== 'other');
  // Do not pick a destination in an older calendar while the demo rolls forward.
  if (settings.seeded && windows.some((w) => !savedWindows.some((s) => s.id === w.id && s.start === w.start))) return null;
  const calendar = [...windows, ...savedWindows.filter((w) => w.type === 'freeze')];
  // Confirm the administrator's search as the app, just as the board planner
  // does. Only eligible moves need a fresh result. A failed check leaves the
  // pack without proposed times, even if the cached results had no pins.
  const targets = new Set(candidates.filter((id) => editable.has(id) && !settings.teamIds?.includes(id)));
  const searchPins = await jira.pinMatches(settings.source?.pinJql, [...targets], Math.min(deadline - 2000, Date.now() + 5000));
  const changes = asEngineChanges(b.changes).map((c) => ({
    ...c, pinned: c.pinned || searchPins.has(c.id), locked: !targets.has(c.id),
  }));
  await store.checkRevision(b.revision);
  const now = Date.now();
  const until = deadline - 2000;
  const budgetMs = Math.max(0, until - now);
  const started = performance.now();
  const monotonicEnd = started + budgetMs;
  const plan = proposeReslot({ ...pricing(settings), topology, changes,
    windows: schedulingWindows({ windows: calendar, settings }), bufferMin: b.bufferMin,
    preferExact: settings.preferExact !== false, now, maxTrials: 64,
    budgetMs, rollingBudgetMs: budgetMs });
  // The planner can leave its preferred search after consuming a fifth
  // of the clock budget and return a fallback without marking it truncated.
  // Every move is replayed below, so its times hold either way. Only the claim
  // that no move exists needs a search that beat that outer guard.
  const incomplete = plan.truncated || plan.rollingFallback;
  const clockLimited = incomplete || performance.now() - started >= budgetMs / 5 ||
    Date.now() - now >= budgetMs / 5;
  proposals.limited = !!(clockLimited || plan.untried?.length);
  if (incomplete || !plan.moves.length || plan.moves.some((move) => !names.has(move.key))) return proposals;

  // A partial step or a prerequisite can change the planner's finding ID.
  // Check the original finding against the final schedule, then replay the
  // moves that involve its changes. If they depend on earlier moves, show
  // the full ordered prefix that clears the finding instead.
  const timeout = Symbol();
  const checkBudget = () => { if (Date.now() >= until || performance.now() >= monotonicEnd) throw timeout; };
  const moveJob = (jobs, move) => jobs.map((job) => job.key === move.key ? { ...job, ...move.to } : job);
  const remaining = (result) => [...result.collisions, ...result.coveredCollisions].filter((event) => !event.past);
  const cards = scope.flatMap((w) => w.collisions);
  try {
    const services = compileServices(topology, checkBudget);
    const evaluate = (jobs, includeSlices = false) => analyze({ ...pricing(settings), services, changes: jobs, now,
      bufferMin: b.bufferMin, planning: true, includeSlices, checkBudget, rollingBudgetMs: budgetMs });
    const before = evaluate(changes, true);
    const prefixes = [];
    let jobs = changes;
    for (const move of plan.moves) {
      jobs = moveJob(jobs, move);
      prefixes.push(evaluate(jobs));
    }
    if (before.rollingFallback || prefixes.some((result) => result.rollingFallback)) return { ...proposals, limited: true };
    const final = remaining(prefixes.at(-1));
    for (const risk of before.collisions) {
      if (risk.past || stillAffected(risk, final)) continue;
      const matches = cards.filter((card) => {
        if (risk.end <= card.start || card.end <= risk.start) return false;
        checkBudget();
        const clipped = clipEvent(risk, card.intervals, now);
        return clipped && sameItems(clipped.changes, card.changes.map((c) => c.id)) &&
          sameItems(clipped.services.map((s) => s.id), card.services.map((s) => s.id));
      });
      if (!matches.length) continue;
      const related = plan.moves.filter((move) => risk.changes.includes(move.key));
      let chosen = [];
      let state = before;
      let trial = changes;
      for (const move of related) {
        trial = moveJob(trial, move);
        const after = evaluate(trial);
        if (!safeTransition(state, after)) break;
        state = after;
        if (!stillAffected(risk, remaining(state))) {
          chosen = related.slice(0, related.indexOf(move) + 1);
          break;
        }
      }
      if (!chosen.length) {
        const lastUncleared = prefixes.findLastIndex((result) => stillAffected(risk, remaining(result)));
        chosen = plan.moves.slice(0, lastUncleared + 2);
      }
      const suggestion = chosen.map((move) => {
        const to = move.to.start;
        const when = localDayDiff(move.from.start, to, b.tz) ? fmt(to, b.tz)
          : `${fmt(to, b.tz).slice(0, 3)} ${fmtTime(to, b.tz)}`;
        return `${names.get(move.key).key} to ${when}`;
      });
      for (const card of matches) proposals.moves.set(card.id, suggestion);
    }
  } catch (error) {
    if (error !== timeout) throw error;
    proposals.limited = true;
  }
  return proposals;
}

// The existing app-side lookup prevents duplicate creation even if the
// newest issue is hidden. Discover *other* keys only in the caller's Jira
// search. Recheck the same generated title, project and open status on
// every page. Never infer a duplicate count from the app's search.
async function olderCabPacks(projectKey, projectId, heading, prior, deadline) {
  if (!prior) return [];
  const jql = `project = "${projectKey}" AND labels = "last-path-cab-pack" AND statusCategory != Done ORDER BY created DESC, key DESC`;
  const prefix = heading + ' (prepared ';
  const stamp = /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} UTC(?:[+-]\d{2}:\d{2})?\)$/;
  const keys = new Set();
  const seen = new Set();
  let token;
  do {
    const page = await jira.searchIssues(jql, ['project', 'summary', 'labels', 'status'], token, deadline,
      { asUserIdentity: true }).catch(() => { throw new Error('Jira could not check the older open CAB packs. Try again.'); });
    for (const { id, key, fields: f } of page.issues) {
      if (id === prior.id || f.project?.key !== projectKey || (projectId && String(f.project.id) !== projectId)) continue;
      if (f.labels?.includes('last-path-cab-pack') && f.summary?.startsWith(prefix) && stamp.test(f.summary.slice(prefix.length))
        && ['new', 'indeterminate'].includes(f.status?.statusCategory?.key)) keys.add(key);
    }
    token = page.token;
    if (token && seen.has(token)) throw new Error('Jira could not finish checking the older open CAB packs.');
    seen.add(token);
  } while (token);
  return [...keys];
}

// A checked task can be nested or added by hand. Matching text, order or
// localId would risk accepting a different finding after a schedule edit.
function completedDecisions(description) {
  const pending = [description];
  let count = 0;
  while (pending.length) {
    const node = pending.pop();
    if (['taskItem', 'blockTaskItem'].includes(node?.type) && node.attrs?.state === 'DONE') count++;
    if (Array.isArray(node?.content)) pending.push(...node.content);
  }
  return count;
}

const notesHeading = heading('Notes added by your team');
const unreadablePack = 'Last Path could not read the CAB pack description. The open pack was left as it is.';

// Jira adds attributes of its own when it stores a document (table layouts, task ids) and may join or split text runs.
// Compare what a person can read: the kind of block, its words and its links. A tick has its own protection.
const readable = (node) => {
  if (node?.type === 'text') return node.text || '';
  if (/card$/i.test(node?.type)) return `<${node.attrs?.url || ''}>`;
  if (node?.type === 'mention') return `<@${node.attrs?.id || ''}>`;
  return `${node?.type}(${(node?.content || []).map(readable).join('')})`;
};
const blockDigest = (block) => createHash('sha256').update(readable(block).replace(/\s+/g, ' ')).digest('hex');

function teamBlocks(description, generatedBlocks) {
  const remaining = new Map();
  for (const digest of generatedBlocks || []) remaining.set(digest, (remaining.get(digest) || 0) + 1);
  // Old packs lack a digest register. Keep their blocks because any could be a team edit.
  return (description?.content || []).filter((block) => {
    const digest = blockDigest(block);
    const matches = remaining.get(digest);
    if (!matches) return true;
    remaining.set(digest, matches - 1);
    return false;
  });
}

// Jira support for ADF tasks varies. Retry once with ordinary ADF list
// items only after a definitive document-format rejection. Never replay
// an ambiguous write or an error about permissions or required fields.
async function writeCabDescription(adf, write) {
  try {
    return await write(adf);
  } catch (e) {
    if (![400, 422].includes(e.status) || jira.uncertainWrite(e) ||
        !/taskList|taskItem|INVALID_INPUT|(?:invalid|unsupported).{0,40}(?:document|ADF)|description:.*(?:valid|format|supported)/i.test(e.message) ||
        !adf.content.some((n) => n.type === 'taskList')) throw e;
    const content = adf.content.map((node) => node.type !== 'taskList' ? node : ({
      type: 'bulletList', content: node.content.map((item) => ({
        type: 'listItem', content: [{ type: 'paragraph', content: item.content }],
      })),
    }));
    return { ...await write({ ...adf, content }), taskListFallback: true };
  }
}

async function createPack(projectKey, title, adf, deadline, configured, verify) {
  const types = configured ? [configured.type] : await jira.issueTypeCandidates(projectKey, { cab: true, deadline });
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
        const saved = await writeCabDescription(adf, async (doc) => {
          waitingForResponse = false;
          await verify();
          waitingForResponse = true;
          const issue = await jira.createIssueAdf(projectKey, type.id, title, doc, deadline, configured?.projectId);
          return { issue, generatedBlocks: doc.content.map(blockDigest) };
        });
        return { ...saved, issueType, typeWarnings };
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
    if (waitingForResponse) throw Object.assign(new Error('Jira did not confirm creation. Check the project for the CAB pack before trying again.'), { uncertainCreation: true });
    throw e;
  }
}

// A lost reply can hide a successful write. Trust its register only if Jira returns that document.
const blocksOf = (record, description) =>
  record?.pending?.digest === blockDigest(description) ? record.pending.blocks : record?.blocks;

async function updatePack({ prior, recent, period, title, adf, rebuild, deadline, force, verify }) {
  const record = await generatedCabBlocks(prior.id);
  // The team's notes come first: the generated part shrinks to leave them room.
  const saved = record && await jira.issueFields(prior.id, ['description'], deadline).catch(() => null);
  const kept = Array.isArray(saved?.fields.description?.content) ? teamBlocks(saved.fields.description, blocksOf(record, saved.fields.description)) : [];
  if (kept.length) {
    try { adf = rebuild(ADF_MAX - bytes([notesHeading, ...kept])); } catch { /* The size check below keeps the pack as it is. */ }
  }
  return writeCabDescription(adf, async (doc) => {
    // A box may have been ticked since lookup or during a rejected PUT.
    // Both checks run again before each write, under the period lock.
    await verify();
    const current = await jira.issueFields(prior.id, ['summary', 'description', 'project', 'status', 'labels'], deadline)
      .catch(() => null);
    if (!current) return { descriptionProblem: unreadablePack };
    if (current.key !== prior.key || current.fields.summary !== prior.fields.summary ||
        current.fields.project?.key !== prior.fields.project.key || current.fields.project.id !== prior.fields.project.id ||
        !current.fields.labels?.includes('last-path-cab-pack') ||
        !['new', 'indeterminate'].includes(current.fields.status?.statusCategory?.key)) {
      throw new Error('The CAB pack changed. Check Jira and try again.');
    }
    const previousDescription = current.fields.description;
    if (previousDescription !== null && (previousDescription?.type !== 'doc' ||
        !Array.isArray(previousDescription.content) || previousDescription.content.some((block) => !block?.type))) {
      return { descriptionProblem: unreadablePack };
    }
    const decisionsMarked = completedDecisions(previousDescription);
    if (decisionsMarked && force !== true) return { decisionsMarked };
    const previousBlocks = blocksOf(record, previousDescription);
    const notes = teamBlocks(previousDescription, previousBlocks);
    const generated = notes.length ? [...doc.content, notesHeading] : doc.content;
    const description = { ...doc, content: [...generated, ...notes] };
    if (bytes(description) > ADF_MAX) {
      return { descriptionProblem: 'The updated summary and team notes are too large for one CAB pack. The open pack was left as it is.' };
    }
    const generatedBlocks = generated.map(blockDigest);
    // A lost Jira reply can hide a successful write. Use its digests on the next
    // attempt only if Jira returns the document this invocation prepared.
    await rememberCabBlocks(prior.id, { blocks: previousBlocks || [], pending: { digest: blockDigest(description), blocks: generatedBlocks } });
    // Retire the deferred link token before the edit. Restore it only
    // when Jira definitively refused the write, never on a lost receipt.
    if (recent?.version) await rememberPack(period, { ...recent, version: null });
    try {
      await jira.updateFields(prior.id, { summary: title, description }, deadline);
    } catch (e) {
      if (recent?.version && !jira.uncertainWrite(e)) await rememberPack(period, recent);
      throw e;
    }
    return { issue: { id: prior.id, key: prior.key }, issueType: prior.fields.issuetype?.name, typeWarnings: [],
      previousDescription, generatedBlocks };
  });
}

function linkCounts(total, links = 0, failed = 0, pending = 0, unconfirmed = 0) {
  return {
    links, notLinked: total - links, failed, linksFailed: failed,
    linksPending: pending, linksUnconfirmed: unconfirmed, linksSkipped: total - links - failed - pending - unconfirmed,
  };
}

// Never assume that every link on a pack is ours. Match Relates against
// the previous target ids. For packs from before the register existed,
// take only keys from the Changes column of the original CAB tables.
function planLinks(prior, recent, wanted) {
  const previous = prior && recent?.id === prior.id ? recent : null;
  const added = new Set(previous?.ids);
  const managed = new Set(previous?.managed);
  const legacy = new Set();
  if (prior && !previous) {
    const cell = (row) => row?.content?.[0]?.content?.[0]?.content?.[0]?.text || '';
    for (const table of prior.fields.description?.content || []) {
      if (table.type !== 'table' || !/^Changes?$/.test(cell(table.content?.[0]))) continue;
      for (const row of table.content.slice(1)) {
        for (const [, key] of cell(row).matchAll(/(?:^| \+ | or |^Possible participants \(limited search\)(?: ·|\.) |, )([A-Z][A-Z0-9_]*-\d+)\b/g)) legacy.add(key);
      }
    }
  }
  const missing = new Set(wanted);
  const remove = [];
  const known = [];
  for (const link of prior?.fields.issuelinks || []) {
    if (link.type?.name !== 'Relates') continue;
    const target = link.outwardIssue || link.inwardIssue;
    const id = String(target?.id);
    if (wanted.includes(id)) missing.delete(id);
    if (/^\d+$/.test(link.id) && (managed.has(link.id) || added.has(id) || legacy.has(target?.key))) {
      known.push(link.id);
      if (!wanted.includes(id)) remove.push(link.id);
    }
  }
  return { ids: [...missing], kept: wanted.length - missing.size, remove, known };
}

async function linkBatch(key, keys, total, deadline, { kept, remove }) {
  let links = kept;
  let linksOutdated = remove.length;
  let failed = 0;
  let unconfirmed = 0;
  let throttled = false;
  const tasks = [...remove.map((id) => ({ id })), ...keys.map((target) => ({ target }))];
  for (let i = 0; i < tasks.length && !throttled && Date.now() + 500 < deadline; i += 3) {
    await Promise.all(tasks.slice(i, i + 3).map(async ({ id, target }) => {
      try {
        if (id) {
          await jira.unlinkCabChange(id, deadline);
          linksOutdated -= 1;
          return;
        }
        await jira.linkIssues(key, target, deadline);
        links += 1;
      } catch (e) {
        if (!id && jira.uncertainWrite(e)) unconfirmed += 1;
        else if (!id && (!e.deferred || e.status)) failed += 1;
        if (e.status === 429 || e.deferred || e.ambiguous) throttled = true;
      }
    }));
  }
  return { ...linkCounts(total, links, failed, 0, unconfirmed), linksOutdated };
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
  const counts = await store.runCabLinksOnce(linkToken, () => store.withClaim('cab:write:' + job.period, async () => {
    if (!job.period || (await recentPack(job.period))?.version !== linkToken) {
      throw new Error('The CAB pack has been updated. Discard this older link request.');
    }
    checkJob(); // Permissions or storage can take us past the job and its original claim.
    return linkBatch(pack.key, allowed.map((id) => app[id].key), total, deadline, job);
  }));
  return { key: pack.key, linkPermission: true, ...counts };
}

export async function cabPack({ accountId }, windowName, { deferLinks = false, force = false, newPackFor } = {}) {
  const deadline = Date.now() + 20_000;
  const b = await board({ persist: false, details: false, textOnly: true });
  if (b.empty || !b.totals.changes || !b.windows?.length) throw new Error('No upcoming changes are tracked yet.');
  if (b.visibilityFailed) throw new Error('Jira could not confirm visibility. Try creating the CAB pack again later.');
  // The board can pass the displayed occurrence as well as its unique id.
  // Recurring windows can have identical names, so never choose by prefix.
  const labels = windowName && b.windows.filter((w) => w.label === windowName || cabLabel(w, b.tz) === windowName);
  const chosen = labels?.length === 1 ? labels[0] : resolveScope(b.windows, windowName === allWindowsLabel ? undefined : windowName);
  const scope = chosen ? [chosen] : b.windows;
  const scopeLabel = chosen ? cabLabel(chosen, b.tz) : allWindowsLabel;
  // Automatic selection still requires a visible in-scope change. An
  // explicit site destination may be a central CAB project, in which case
  // other projects' changes remain anonymous and are never linked.
  const idsInWindow = chosen?.totals.changes ? new Set(chosen.visibleIds) : null;
  const candidates = idsInWindow ? b.changes.filter((c) => idsInWindow.has(c.id)) : b.changes;
  const configured = await configuredCab(deadline);
  if (configured && !candidates.length) throw new Error('You need a visible tracked change to create the CAB pack.');
  const { projectKey, linkPermission } = configured || await destination(candidates, deadline);
  const heading = cabHeading(b, chosen);
  const period = createHash('sha256').update(projectKey + '/' + heading).digest('hex');
  const claim = `cabpack:${accountId || 'anon'}`;
  if (!(await store.claimCabPack(claim))) {
    throw new Error('A CAB pack is being created or awaiting confirmation. Check Jira before trying again in a minute.');
  }
  let uncertain = false;
  try {
    // Different callers can prepare the same period. Serialize the lookup
    // and the write together, without holding the global schedule lock.
    return await store.withClaim('cab:write:' + period, async () => {
      const recent = await recentPack(period);
      const prior = await openCabPack(projectKey, configured?.projectId, heading, recent, deadline);
      if (newPackFor && (prior?.key !== newPackFor || recent?.replaces === newPackFor)) {
        throw new Error('The open CAB pack changed. Check it on the board before creating another pack.');
      }
      const updating = prior && !newPackFor;
      const [olderPacks, { names, linkable }] = await Promise.all([
        olderCabPacks(projectKey, configured?.projectId, heading, prior, deadline),
        cabNames(scope, projectKey, deadline, b.changes),
      ]);
      const receipt = { windows: scope.length, scopeLabel, olderPacks: newPackFor ? [...new Set([prior.key, ...olderPacks])] : olderPacks };
      const [proposals, exposureNotes] = await Promise.all([
        cabProposals(b, scope, names, deadline).catch(() => ({ moves: new Map(), limited: true })),
        cabExposureNotes(b, scope, names, deadline).catch(() => new Map()),
      ]);
      const { adf, shortened } = cabDocument(b, chosen, scope, accountId, names, proposals, exposureNotes);
      const rebuild = (limit) => cabDocument(b, chosen, scope, accountId, names, proposals, exposureNotes, limit).adf;
      const verify = () => checkCabNames(names, projectKey, deadline);
      const links = [...names.keys()].filter((id) => linkable.has(id));
      const title = `${heading} (prepared ${fmt(Date.now(), b.tz)} ${zoneLabel(b.tz)})`;
      const version = randomUUID();
      let saved;
      let canLink = linkPermission;
      if (updating) {
        const perm = await jira.myPermissions(['EDIT_ISSUES', 'LINK_ISSUES'], { issueId: prior.id, deadline });
        if (!perm.EDIT_ISSUES) throw new Error('You need permission to edit the open CAB pack for this period.');
        canLink = canLink && perm.LINK_ISSUES;
        if (canLink && !Array.isArray(prior.fields.issuelinks)) throw new Error('Jira could not confirm the current CAB links.');
        saved = await updatePack({ prior, recent, period, title, adf, rebuild, deadline, force, verify });
        if (saved.decisionsMarked) {
          return { ...receipt, key: prior.key, updated: false, decisionsMarked: saved.decisionsMarked, linkToken: null };
        }
        if (saved.descriptionProblem) {
          return { ...receipt, key: prior.key, updated: false, descriptionProblem: saved.descriptionProblem };
        }
      } else {
        if (recent?.pendingUntil > Date.now()) throw new Error('CAB creation was not confirmed. Check Jira before trying again.');
        try {
          saved = await createPack(projectKey, title, adf, deadline, configured, verify);
        } catch (e) {
          if (e.uncertainCreation) {
            uncertain = true;
            await rememberPack(period, { pendingUntil: Date.now() + MIN }).catch(() => console.warn('Could not record pending CAB pack'));
          }
          throw e;
        }
      }
      // Keep actual link IDs until Jira stops returning them, including
      // after a failed unlink or a refresh without Link permission.
      const previous = updating ? { ...prior, fields: { ...prior.fields, description: saved.previousDescription } } : null;
      const { known, ...plan } = planLinks(previous, recent, links.slice(0, MAX_LINKS));
      const replaces = newPackFor || (prior?.id === recent?.id && recent?.replaces);
      let linkError = false;
      try {
        await rememberCabBlocks(saved.issue.id, { blocks: saved.generatedBlocks });
        await rememberPack(period, { id: saved.issue.id, version, ids: canLink ? plan.ids : [], managed: known,
          ...(replaces && { replaces }) });
      } catch {
        // Jira has already confirmed the key. Preserve that receipt, skip
        // untracked link edits and retain the guard against a quick retry.
        uncertain = !updating;
        linkError = true;
      }
      const { issue, issueType, typeWarnings } = saved;
      // Creation runs as the app. A default issue security level can hide
      // a new pack even in a project where the requester can create issues.
      if (!updating) {
        const visible = await jira.visibleIssues([issue.id], { idsOnly: true, deadline }).catch(() => ({}));
        if (visible[issue.id]?.key !== issue.key) {
          throw new Error('Jira created the CAB pack but could not confirm your access. Check the project before trying again.');
        }
      }
      const result = {
        ...receipt, key: issue.key, updated: !!updating, shortened, issueType, typeWarnings,
        ...(saved.taskListFallback && { taskListFallback: true }),
        linkPermission: canLink, linkError, linkToken: null, linksOutdated: plan.remove.length, ...linkCounts(links.length, plan.kept),
      };
      const job = { accountId, issue, ...plan, period, total: links.length, projectKey };
      return finishPack(result, job, { version, deferLinks, names, deadline });
    });
  } catch (e) {
    if (!configured) throw e;
    throw new Error(`CAB pack in ${projectKey} (${configured.type.name}). ${e.message}`);
  } finally {
    // A lost creation receipt must still block a second POST.
    if (!uncertain) await store.release(claim).catch((e) => console.warn('CAB claim will expire', e.message));
  }
}

async function finishPack(result, job, { version, deferLinks, names, deadline }) {
  const { total, ids, remove, kept } = job;
  if (result.linkError || !result.linkPermission || (!ids.length && !remove.length)) return result;
  if (!deferLinks) {
    const counts = await linkBatch(result.key, ids.map((id) => names.get(id).key), total, Math.min(deadline, Date.now() + 8000), job);
    return { ...result, ...counts };
  }
  try {
    await store.saveCabLinks(version, { ...job, createdAt: Date.now() });
    return { ...result, linkToken: version, ...linkCounts(total, kept, 0, ids.length) };
  } catch (e) {
    // The pack exists. Preserve its key and report the skipped links.
    console.warn('Could not queue CAB links', e.message);
    return result;
  }
}

export async function cabPackText(ctx, windowName) {
  const r = await cabPack(ctx, windowName);
  if (r.descriptionProblem) return `${r.descriptionProblem} You can create a new CAB pack from the board.`;
  if (r.decisionsMarked) {
    return `CAB pack ${r.key} has ${plural(r.decisionsMarked, 'completed task')}. Nothing changed. Record the decisions in comments before updating the pack from the board.`;
  }
  const lines = [`${r.updated ? 'Updated the open' : 'Created the'} CAB pack ${r.key} covering ${plural(r.windows, 'window')}, linked to ${plural(r.links, 'change')}.`];
  if (r.linksOutdated) lines.push('Some previous links may remain. Check the pack in Jira.');
  if (!r.linkPermission) lines.push('You cannot link work items in that project.');
  else {
    if (r.linksFailed) lines.push(`${plural(r.linksFailed, 'link')} failed.`);
    if (r.linksUnconfirmed) lines.push(`Jira did not confirm ${plural(r.linksUnconfirmed, 'link')}. Check the pack before retrying.`);
    if (r.linksSkipped) lines.push(`${plural(r.linksSkipped, 'link was', 'links were')} skipped.`);
  }
  if (r.shortened) lines.push('Some details were shortened. See the board for risks and individual work items for no-spare notes.');
  if (r.typeWarnings.length) lines.push(`Used ${r.issueType}. ${r.typeWarnings.join(' ')}`);
  // Keep the creation receipt on its own line even if Jira returns more
  // issue-type warnings than the transport can carry.
  return boundedText(lines.join('\n'));
}
