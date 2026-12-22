// Read-only projections for the planning actions. No Jira or storage
// client is available here. A service dependency is never a deployment scope.
import * as engine from '../engine/index.js';
import { jobTime } from './time.js';
import { iso, span } from './toolReport.js';
import { undatedItems, unscopedDateWarning } from './undated.js';
import { minimumWarnings } from './minimum.js';
import { OVERDUE_LOOKBACK_MS, OVERDUE_AHEAD_MS, overdueEntries } from './overdue.js';
import { noSafeTimeText } from './windows.js';
import { handOverNote, unlinkedNote } from './work.js';
import { titleItemReader, titleRow } from './titleItems.js';

export { OVERDUE_LOOKBACK_MS, OVERDUE_AHEAD_MS };
const MIN = 60_000;
export const omittedDates = 'Changes with incomplete or invalid planned dates in Jira are not in this schedule.';
export const dateGap = 'A change on the same services has incomplete or invalid planned dates in Jira. It could not be compared. Check whether it has started.';
export const overdue = 'A change on the same services was due to end and is still open in Jira. Confirm it has finished.';
export const titleGap = 'A change on the same services names items only in its title, so it was not compared.';
export const workLabelGap = 'Jira could not confirm current work labels for every change in this check.';

// Expand only through a common service, never transitively via another
// service that uses the same infrastructure. A display name is not an ID.
export function itemsOnSameServices(items, services) {
  const result = new Set();
  if (items.size) for (const service of services) {
    for (const ci of service.cis) if (items.has(ci)) {
      for (const id of service.cis) result.add(id);
      break;
    }
  }
  return result;
}

// Build the sets once per snapshot, including work hidden from the viewer.
// Only the fixed sentences below may leave this check.
export function coverageWarnings({ topology, settings, changes }, now, services, { includeTitles = false } = {}) {
  const withoutDates = new Set(undatedItems(settings, topology));
  const open = new Set();
  const fromTitles = new Set();
  let readTitle;
  for (const [i, until] of overdueEntries(settings)) {
    if (until >= now && topology.cis[i]) open.add(topology.cis[i].id);
  }
  for (const c of changes) {
    if (c.demo) continue;
    if (!c.jiraOpen && !(includeTitles && titleRow(c))) continue;
    const due = engine.changeEnd(c, settings.bufferMin);
    if (c.jiraOpen && due <= now && due >= now - OVERDUE_LOOKBACK_MS) for (const id of c.cis) open.add(id);
    if (includeTitles && due > now && !settings.seeded && !settings.demoSource && titleRow(c) && c.summary !== c.key) {
      readTitle ??= titleItemReader(topology);
      for (const id of readTitle(c.summary).items) fromTitles.add(id);
    }
  }
  if (!withoutDates.size && !open.size && !fromTitles.size) return () => [];
  services ??= engine.compileServices(topology);
  const skipped = itemsOnSameServices(withoutDates, services);
  const overdueItems = itemsOnSameServices(open, services);
  const titleItems = itemsOnSameServices(fromTitles, services);
  return (cis, start) => {
    const messages = [];
    if (cis.some((id) => skipped.has(id))) messages.push(dateGap);
    if (start >= now && start <= now + OVERDUE_AHEAD_MS && cis.some((id) => overdueItems.has(id))) messages.push(overdue);
    if (cis.some((id) => titleItems.has(id))) messages.push(titleGap);
    return messages;
  };
}

export function workLabelWarnings({ topology, settings, changes, unreadWork }, services) {
  if (!unreadWork?.size) return () => false;
  services ??= engine.compileServices(topology);
  const unread = changes.filter((row) => unreadWork.has(row.id));
  return (candidate) => {
    if (unreadWork.has(candidate.id ?? candidate.key)) return true;
    const nearby = itemsOnSameServices(new Set(candidate.cis), services);
    const end = engine.changeEnd(candidate, settings.bufferMin);
    return unread.some((row) => row.start < end && engine.changeEnd(row, settings.bufferMin) > candidate.start &&
      row.cis.some((id) => nearby.has(id)));
  };
}
// A blank or unmapped booking can overlap any service. Use the same
// half-open intervals and per-change rollback as the rest of the check.
export function missingNeighbours(changes, known, now, bufferMin) {
  const incomplete = changes.filter((row) => row.jiraOpen !== false && engine.changeEnd(row, bufferMin) > now &&
    (!row.cis.length || row.cis.some((id) => !known.has(id))));
  return (work) => {
    const own = work.id ?? work.key;
    const end = engine.changeEnd(work, bufferMin);
    return incomplete.filter((row) => {
      const id = row.id ?? row.key;
      return id !== own && row.start < end && engine.changeEnd(row, bufferMin) > Math.max(now, work.start);
    }).map((row) => row.id ?? row.key);
  };
}

export const hiddenChanges = (count) => count === 1 ? 'a change you cannot see' : `${count} changes you cannot see`;
export function namedChanges(ids, keyFor) {
  const names = ids.map(keyFor).filter(Boolean);
  if (ids.length > names.length) names.push(hiddenChanges(ids.length - names.length));
  return names;
}

export function neighbourWarning(ids, keyFor) {
  if (!ids.length) return '';
  const names = namedChanges(ids, keyFor);
  const subject = names.join(' and ');
  return `${subject[0].toUpperCase()}${subject.slice(1)} ${ids.length === 1
    ? 'runs at the same time and does not say what it takes down. Add its items'
    : 'run at the same time and do not say what they take down. Add their items'} to finish this check.`;
}

const timeout = new Error('Planning budget exhausted');
function budget(deadline = Date.now() + 8000) {
  return () => { if (Date.now() >= deadline) throw timeout; };
}

export function unlinkedItems(topology, list, services = engine.compileServices(topology)) {
  return list.filter((id) => !services.some((s) => s.cis.has(id)));
}

// Use the booked interval, including rollback. Separate teams can interfere
// even when their rolling phases would leave every service up.
export function sameItemWork(candidate, changes, vis, bufferMin, hint = false) {
  const items = new Set(candidate.cis);
  const warnings = new Set();
  const hints = new Set();
  let hidden = 0;
  for (const { row, shared } of engine.sameItemBookings(candidate, changes, bufferMin)) {
    const key = vis?.map[row.id ?? row.key]?.key;
    if (!key) {
      hidden++;
      continue;
    }
    const named = shared.slice(0, 5);
    const rest = shared.length - named.length;
    const last = rest ? `${rest} more` : named.length > 1 && named.pop();
    warnings.add(`${key} already works on ${named.join(', ')}${last ? ` and ${last}` : ''} at that time.`);
    if (hint && shared.length === row.cis.length && shared.length === items.size) hints.add(`If ${key} is this same job, ask again with its key.`);
  }
  if (hidden) warnings.add(hidden === 1 ? 'A change you cannot see already works on the same item at that time.'
    : `${hiddenChanges(hidden)} already work on the same item at that time.`);
  return { warnings: [...warnings], hints: [...hints] };
}

export function durationText(dur, mode) {
  const batch = mode.rolling && (!mode.batchSize || mode.batchSize === 1) && !/%|Using/.test(mode.batchText) ? ', one item at a time'
    : mode.batchText ? ', ' + mode.batchText : '';
  return `${dur} minutes in total${batch}`;
}

export function findStarts({ state, list, mode, t, tz, dur, known, issueKey, issueId, bufferMin, acceptPlannedOutage, deadline, includeTitles },
  windows, report, limit = 3) {
  const { topology, settings } = state;
  const changes = issueId ? state.changes.filter((c) => c.id !== issueId) : state.changes;
  if (!list?.length) return 'Not checked. I need the configuration items this change takes down. No start suggested.';
  const unknown = list.filter((id) => !known.has(id));
  if (unknown.length) return `Not checked · ${unknown.join(', ')} outside the service map. ${includeTitles ? 'Call find-items to look them up. ' : ''}No start suggested.`;
  const now = Date.now();
  const first = Math.max(t, Math.ceil((now + 1) / MIN) * MIN);
  const siteBuffer = settings.bufferMin ?? 30;
  bufferMin ??= siteBuffer;
  const durationMs = Math.round(dur * MIN);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 'Duration must be positive. No start suggested.';
  const spanMs = durationMs + bufferMin * MIN;
  const freezes = windows.filter((w) => w.type === 'freeze');
  const openings = windows.filter((w) => w.type !== 'freeze' && w.end >= first + spanMs);
  const starts = [];
  const checkBudget = budget(deadline);
  const at = (start) => ({ key: 'WHAT-IF', cis: list, start, end: start + durationMs, bufferMin, ...mode });
  const base = { zone: tz, earliestStart: iso(t), durationMinutes: dur, bufferMinutes: bufferMin,
    items: list, ...mode, issueKey, starts, acceptedPlannedOutages: [] };
  const head = `${issueKey ? issueKey + ' · ' : ''}${list.join(', ')} · ${durationText(dur, mode)} plus ${bufferMin} for rollback (${tz}).`;
  try {
    checkBudget();
    const services = engine.compileServices(topology, checkBudget);
    base.services = services.filter((s) => list.some((id) => s.cis.has(id))).map((s) => s.name);
    const unused = unlinkedItems(topology, list, services);
    const coverage = coverageWarnings({ ...state, changes }, now, services, { includeTitles });
    const missingLabels = workLabelWarnings({ ...state, changes }, services);
    const unchecked = (warnings) => {
      report?.({ ...base, starts: [], ...(unused.length && { ok: false }), verdict: 'unchecked', warnings });
      return ['Not checked.', ...warnings, 'No start suggested.'].join(' ');
    };
    // Undated work affects every start. A recently overdue job matters
    // only at an actual opening, which can be days after the lower bound.
    const missing = coverage(list);
    const unscoped = unscopedDateWarning(settings);
    if (unscoped) missing.push(unscoped);
    if (issueId && state.unreadWork?.has(issueId)) missing.push(workLabelGap);
    if (unused.length) missing.unshift(unlinkedNote(unused));
    if (missing.length) return unchecked(missing);
    const candidate = at(first);
    const analyze = (jobs) => engine.analyze({ topology, services, changes: jobs, bufferMin: siteBuffer, now, checkBudget,
      timeZone: tz, businessHours: settings.businessHours, rollingBudgetMs: 1200 });
    const solo = analyze([candidate]);
    if (solo.rollingFallback) return 'Not checked · The rolling search reached its limit. No start suggested.';
    const planned = [...new Set(solo.alone.flatMap((e) => e.services.map((s) => s.name)))];
    const outage = `This work can take down ${planned.join(mode.rolling ? ' or ' : ', ')} on its own at any time.`;
    if (planned.length) {
      base.plannedOutages = planned;
      if (!acceptPlannedOutage) {
        report?.({ ...base, verdict: 'planned-outage' });
        return `${head}\nNo safe start. ${outage} To allow only this planned outage, set acceptPlannedOutage to "yes". Nothing was saved.`;
      }
      base.acceptedPlannedOutages = planned;
    }
    // One change that uses a group's own spare is normal maintenance, here as
    // on the board and in every other tool. Say so, and keep searching for
    // starts where nothing on the schedule combines with it.
    const paths = solo.perChange[candidate.key].lastPaths;
    const lastPaths = paths.map(({ services, items, whileDown, moreItems, moreServices }) =>
      ({ services, items, whileDown, moreItems: moreItems || undefined, moreServices: moreServices || undefined }));
    const solitary = paths.map((p) => `During this work${p.whileDown ? `, with ${[p.whileDown].flat().join(', ')} down` : ''}, ${p.services.join(', ')} would depend on ${p.items.join(', ')}. This is the same at any start.`);

    // For a fixed duration, sliding forward cannot leave a conflicting
    // slice before its right endpoint. Test the lower bound and all such
    // boundaries, including per-change rollback, freezes and overnight
    // openings. No minute grid, so a 02:07:30 release is not rounded away.
    const jobs = changes.map((c) => ({ ...c, key: c.id }));
    const missingAt = missingNeighbours(jobs, known, now, siteBuffer);
    const ends = jobs.map((c) => engine.changeEnd(c, siteBuffer));
    const candidates = new Set([...openings.map((w) => Math.max(w.start, first)), ...freezes.map((w) => w.end), ...ends]);
    const used = new Set();
    const fallback = new Map();
    let blocked = false;
    for (const start of [...candidates].filter((n) => n >= first).sort((a, b) => a - b)) {
      checkBudget();
      const through = start + spanMs;
      const available = openings.filter((w) => !used.has(w) && start >= w.start && through <= w.end);
      if (!available.length || freezes.some((w) => start < w.end && through > w.start)) continue;
      // Jobs outside these half-open bounds cannot contribute to this check.
      const overlaps = jobs.filter((c, i) => start < ends[i] && c.start < through);
      const work = at(start);
      if (missingAt(work).length) { blocked = true; continue; }
      if (missingLabels(work)) return unchecked([workLabelGap]);
      const test = analyze([...overlaps, work]);
      if (test.rollingFallback) return 'Not checked · The rolling search reached its limit. No start suggested.';
      // 'planned' outranks 'amber'. The aggregate status alone would
      // allow a simultaneous lost spare on another service.
      const result = test.perChange[work.key];
      if (result.status !== 'green' && !(planned.length && result.status === 'planned')) continue;
      if (result.collisions.length || result.exposures.length || test.runUps.some((e) => e.changes.includes(work.key))) continue;
      const gaps = coverage(list, start);
      gaps.push(...minimumWarnings({ ...state, changes: overlaps }, work, now, services, checkBudget));
      if (gaps.length) return unchecked(gaps);
      const slot = { ...span(work), rollbackEnd: iso(through), window: available[0].name,
        ...engine.startContext(work, jobs, services, siteBuffer, (id) => (state.vis?.failed ? undefined : state.vis?.map[id]?.key), iso) };
      const { warnings: sameItem } = sameItemWork(work, overlaps, state.vis, siteBuffer);
      if (sameItem.length) {
        for (const w of available) if (!fallback.has(w)) fallback.set(w, { ...slot, window: w.name, sameItem });
        continue;
      }
      starts.push(slot);
      for (const w of available) used.add(w);
      if (starts.length === limit) break;
    }
    for (const [window, slot] of fallback) {
      if (starts.length === limit) break;
      if (used.has(window)) continue;
      starts.push({ ...slot, sameItem: true });
      // Overlapping openings may share the very same alternative.
      for (const w of openings) if (Date.parse(slot.start) >= w.start && Date.parse(slot.rollbackEnd) <= w.end) used.add(w);
    }
    checkBudget();
    const warnings = blocked ? ['Skipped starts that overlap work with missing or unmapped items.'] : [];
    const sameItem = [...new Set([...fallback.values()].flatMap((slot) => slot.sameItem))];
    const verdict = !starts.length ? 'no-start' : planned.length ? 'planned-outage' : starts.every((slot) => slot.sameItem) ? 'same-item' : 'safe';
    const noStartText = starts.length ? undefined : noSafeTimeText({ settings }, Math.max(t, now), windows);
    report?.({ ...base, verdict, warnings, lastPaths, ...(noStartText && { noStartText }), ...(sameItem.length && { sameItem }) });
    const lines = starts.length ? [sameItem.length ? 'Starts without another booking on the same item come first. Review any start flagged below.'
      : 'First start per window with no joint risk, including rollback and excluding freezes.',
      ...starts.map((s) => `- ${s.window} · ${jobTime(s, tz)}.${s.sameItem ? ' Same item already booked.' : ''}${s.startsAsEnds ? ` ${handOverNote(s.startsAsEnds, s.start)}` : ''}`),
      ...(sameItem.length ? ['Same-item bookings found during the search', ...sameItem] : [])]
      : [noStartText || 'No clear start found in the available maintenance windows.'];
    if (planned.length) lines.unshift('Accepted planned outage. ' + outage);
    return [head, `Services affected · ${base.services.join(', ')}.`, ...warnings, ...lines, ...solitary, 'Nothing was saved.'].join('\n');
  } catch (error) {
    if (error !== timeout) throw error;
    return 'Not checked · The time limit was reached. No start suggested. Try a later earliest start.';
  }
}

// People say "the storage arrays" for an item typed "Storage array". Only
// loosen a search that found nothing, so an exact word always wins and
// "storage array a" keeps its last letter.
const FILLER = new Set(['the', 'an', 'our', 'all', 'my', 'both', 'of', 'for', 'and', 'items', 'item', 'pair', 'group']);
const singular = (word) => word.length < 4 ? word : word.replace(/ies$/, 'y').replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^su])s$/, '$1');
export function looseWords(words) {
  return words.filter((w, i) => !FILLER.has(w) && !(w === 'a' && i < words.length - 1)).map(singular);
}

const GROUPS_SHOWN = 40;
const memberText = (node) => typeof node === 'string' ? node.replace(/^(ci|grp):/, '')
  : node.all ? node.all.map(memberText).join(' + ') : `${node.k ?? 1} of (${node.of.map(memberText).join(', ')})`;
const itemsIn = (node) => typeof node === 'string' ? (node.startsWith('ci:') ? [node.slice(3)] : [])
  : (node.all || node.of || []).flatMap(itemsIn);

// Without these ids an agent that adds a service has to guess that two items
// cover for each other, and may write that the service needs both.
function groupsOf(topology, items) {
  const wanted = new Set(items.map((row) => row.id));
  return (topology.groups || []).filter((group) => group.of.some((node) => itemsIn(node).some((id) => wanted.has(id))))
    .map((group) => ({ id: group.id, name: group.name === group.id ? undefined : group.name, minimum: Number(group.k ?? 1),
      assumed: group.kAssumed === true || undefined, members: group.of.map(memberText) }));
}

// This catalogue uses only public map fields. No change rows, import
// metadata or Jira visibility queries are needed to look up an item.
export function findItems(topology, query = '', report, deadline, warning) {
  if (typeof query !== 'string') return 'Use text for query, or omit it to list map items.';
  if (!topology?.services?.length || !topology.cis?.length) return 'Last Path has no service map yet. Ask a Jira administrator to import one.';
  const check = budget(deadline);
  try {
    check();
    const compiled = engine.compileServices(topology, check);
    const services = compiled.map(({ id, name }) => ({ id, name }));
    const needle = query.trim().toLowerCase();
    const words = needle.split(/[\s,]+/).filter(Boolean);
    let direct = [];
    let related = [];
    // A service name may occur more than once. Include the dependencies
    // of every exact match, and leave actual scope selection to the caller.
    const matches = compiled.filter((s) => [s.id, s.name].some((v) => v.toLowerCase() === needle));
    const search = (terms) => {
      [direct, related] = [[], []];
      for (const { id, name, type, dc } of topology.cis) {
        check();
        if (matches.length && !matches.some((s) => s.cis.has(id))) continue;
        const dependencies = compiled.filter((s) => s.cis.has(id)).map((s) => s.name);
        const text = [id, name, type, dc].join(' ').toLowerCase();
        const row = { id, name: name === id ? undefined : name, type, location: dc, services: dependencies };
        if (matches.length || terms.every((w) => text.includes(w))) direct.push(row);
        else if (!direct.length) {
          const all = text + ' ' + dependencies.join(' ').toLowerCase();
          if (terms.every((w) => all.includes(w))) related.push(row);
        }
      }
    };
    search(words);
    const loose = looseWords(words);
    if (!direct.length && !related.length && loose.length && loose.join(' ') !== words.join(' ')) search(loose);
    check();
    const found = direct.length ? direct : related;
    const items = found.slice(0, 100);
    const inGroups = groupsOf(topology, items);
    const groups = inGroups.slice(0, GROUPS_SHOWN);
    const warnings = [warning, matches.length > 1 && 'Several services match. These are their combined dependencies.',
      found.length > items.length && `Showing the first ${items.length}. Add a type, a location or a service to see the others.`,
      inGroups.length > groups.length && `Showing ${groups.length} of ${inGroups.length} redundancy groups. Search for fewer items to see the others.`].filter(Boolean);
    report?.({ verdict: items.length ? 'found' : 'not-found', query, total: found.length, items, groups,
      services, warnings, truncated: found.length > items.length || inGroups.length > groups.length });
    if (!items.length) return [...warnings, `No map item matches. Omit the query to list all ${topology.cis.length} items.`].join('\n');
    return [...warnings, words.length ? `Matching map items · ${found.length} of ${topology.cis.length}.` : `Map items · ${found.length}.`,
      ...items.map((r) => `- ${r.id} · ${[r.name, r.type, r.location].filter(Boolean).join(', ')} · ${r.services.join(', ') || 'no service depends on it'}`),
      ...(groups.length ? ['Redundancy groups with these items',
        ...groups.map((g) => `- ${g.id}${g.name ? ` · ${g.name}` : ''} · ${g.minimum} of ${g.members.length} must stay up${g.assumed ? ' (assumed)' : ''} · ${g.members.join(', ')}`)] : [])].join('\n');
  } catch (error) {
    if (error !== timeout) throw error;
    return 'Not checked · The map analysis reached its time limit. Try a narrower query.';
  }
}

// As in extras.mapHealth, an item can take a service down or leave it
// dependent on a new single point. Keep the calls interruptible on wide
// graphs. Only the public map and a visibility-filtered count come back.
export function inspectMap(topology, filter, count, warnings, report) {
  if (!topology.services?.length) return 'Last Path has no service map yet. Ask a Jira administrator to import one.';
  const wanted = String(filter || '').trim().toLowerCase();
  const matches = topology.services.filter((s) => !wanted || [s.id, s.name].some((n) => n.toLowerCase() === wanted));
  if (wanted && matches.length !== 1) return 'Use one unambiguous service name or id from the map.';
  const check = budget();
  try {
    const compiled = engine.compileServices({ ...topology, services: matches }, check);
    const singlePoints = [];
    const impacts = new Map();
    for (const service of compiled) {
      const { id, name, baselineSpof, structure, cis } = service;
      if (baselineSpof.size) {
        const items = [...baselineSpof].sort();
        singlePoints.push({ serviceId: id, serviceName: name, cis: items, items });
      }
      for (const ci of cis) {
        check();
        if (!impacts.has(ci)) impacts.set(ci, { ci, item: ci, down: [], noRedundancy: [] });
        const row = impacts.get(ci);
        if (baselineSpof.has(ci)) row.down.push(name);
        else if (engine.singlePoints(structure, cis, new Set([ci]), check).some((other) => !baselineSpof.has(other))) {
          row.noRedundancy.push(name);
        }
      }
    }
    const blastRadius = [...impacts.values()].filter((x) => x.down.length || x.noRedundancy.length)
      .sort((a, b) => b.down.length - a.down.length || b.noRedundancy.length - a.noRedundancy.length).slice(0, 8);
    const items = wanted ? [...compiled[0].cis].sort() : undefined;
    if (count === null) warnings.push('Jira could not confirm visibility. The change count is unavailable.');
    const services = compiled.map(({ id, name }) => ({ id, name }));
    const notes = warnings.filter(Boolean);
    report?.({ verdict: singlePoints.length ? 'single-points' : 'no-single-points', services, items, singlePoints, blastRadius,
      servicesOnlyCount: count, warnings: notes });
    return [...notes, `Services · ${services.map((s) => s.name + ' (' + s.id + ')').join(', ')}.`,
      ...(items ? [`Map item ids · ${items.join(', ')}. Confirm which items actually go down.`] : []),
      'Single points of failure', ...(singlePoints.length ? singlePoints.map((s) => `- ${s.serviceName} · ${s.cis.join(', ')}`) : ['None found.']),
      'Biggest blast radius (top eight)', ...(blastRadius.length ? blastRadius.map((r) =>
        `- ${r.ci} · down: ${r.down.join(', ') || 'none'}. No spare: ${r.noRedundancy.join(', ') || 'none'}.`) : ['None found.']),
      ...(count === null ? [] : [`Visible changes Last Path cannot check yet across the schedule · ${count} name services only.`]),
    ].join('\n');
  } catch (error) {
    if (error !== timeout) throw error;
    return 'Not checked · The map analysis reached its time limit. Try one service name or id.';
  }
}
