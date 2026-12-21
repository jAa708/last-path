// Read-only projections for the two planning actions. No Jira or storage
// client is available here. A service dependency is never a deployment scope.
import * as engine from '../engine/index.js';
import { range } from './time.js';
import { iso, span } from './toolReport.js';

const MIN = 60_000;
const timeout = new Error('Planning budget exhausted');
function budget() {
  const deadline = Date.now() + 8000;
  return () => { if (Date.now() >= deadline) throw timeout; };
}

export function unlinkedItems(topology, list, services = engine.compileServices(topology)) {
  return list.filter((id) => !services.some((s) => s.cis.has(id)));
}

export function findStarts({ state, list, mode, t, tz, dur, known }, windows, report) {
  const { topology, changes, settings } = state;
  const unknown = list.filter((id) => !known.has(id));
  if (unknown.length) return `Not checked · ${unknown.join(', ')} outside the service map. No start suggested.`;
  const now = Date.now();
  const first = Math.max(t, Math.ceil((now + 1) / MIN) * MIN);
  const bufferMin = settings.bufferMin ?? 30;
  const spanMs = (dur + bufferMin) * MIN;
  const freezes = windows.filter((w) => w.type === 'freeze');
  const openings = windows.filter((w) => w.type !== 'freeze' && w.end >= first + spanMs);
  const starts = [];
  const checkBudget = budget();
  const at = (start) => ({ key: 'WHAT-IF', cis: list, start, end: start + dur * MIN, bufferMin, ...mode });
  const base = { zone: tz, earliestStart: iso(t), durationMinutes: dur, bufferMinutes: bufferMin,
    items: list, ...mode, starts };
  const head = `${list.join(', ')} · ${dur} minutes plus ${bufferMin} for rollback (${tz}).${mode.batchText ? ' ' + mode.batchText + '.' : ''}`;
  try {
    const services = engine.compileServices(topology, checkBudget);
    base.services = services.filter((s) => list.some((id) => s.cis.has(id))).map((s) => s.name);
    const unused = unlinkedItems(topology, list, services);
    if (unused.length) return `Not checked · No service depends on ${unused.join(', ')} in this map. Verify the dependencies first.`;
    const candidate = at(first);
    const analyze = (jobs) => engine.analyze({ topology, services, changes: jobs, bufferMin, now, checkBudget,
      timeZone: tz, businessHours: settings.businessHours, rollingBudgetMs: 1200 });
    const solo = analyze([candidate]);
    if (solo.rollingFallback) return 'Not checked · The rolling search reached its limit. No start suggested.';
    if (solo.alone.length) {
      const plannedOutages = [...new Set(solo.alone.flatMap((e) => e.services.map((s) => s.name)))];
      report?.({ ...base, verdict: 'planned-outage', plannedOutages });
      return `${head}\nNo safe start. This work can take down ${plannedOutages.join(' or ')} on its own at any time. Review the planned outage or change the batch. Nothing was saved.`;
    }
    // The board distinguishes solo last-path notes from joint exposure.
    // A request for *no loss of redundancy* excludes both, at any hour.
    const paths = solo.perChange[candidate.key].lastPaths;
    if (paths.length) {
      const lastPaths = paths.map(({ services, items, whileDown, moreItems, moreServices }) =>
        ({ services, items, whileDown, moreItems, moreServices }));
      report?.({ ...base, verdict: 'no-redundancy', lastPaths,
        truncated: paths.some((p) => p.moreItems > 0 || p.moreServices > 0) });
      return [head, 'No safe start. This work alone leaves a service on its last path at any time.',
        ...paths.map((p) => `- ${p.services.join(', ')} would depend on ${p.items.join(', ')}.`),
        'Review the items or change the batch. Nothing was saved.'].join('\n');
    }

    // For a fixed duration, sliding forward cannot leave a conflicting
    // slice before its right endpoint. Test the lower bound and all such
    // boundaries, including per-change rollback, freezes and overnight
    // openings. No minute grid, so a 02:07:30 release is not rounded away.
    const jobs = changes.map((c) => ({ ...c, key: c.id }));
    const ends = jobs.map((c) => engine.changeEnd(c, bufferMin));
    const candidates = new Set([...openings.map((w) => Math.max(w.start, first)), ...freezes.map((w) => w.end), ...ends]);
    const used = new Set();
    let blocked = false;
    for (const start of [...candidates].filter((n) => n >= first).sort((a, b) => a - b)) {
      checkBudget();
      const through = start + spanMs;
      const available = openings.filter((w) => !used.has(w) && start >= w.start && through <= w.end);
      if (!available.length || freezes.some((w) => start < w.end && through > w.start)) continue;
      // Jobs outside these half-open bounds cannot contribute to this check.
      const overlaps = jobs.filter((c, i) => start < ends[i] && c.start < through);
      if (overlaps.some((c) => c.cis.some((id) => !known.has(id)))) { blocked = true; continue; }
      const work = at(start);
      const test = analyze([...overlaps, work]);
      if (test.rollingFallback) return 'Not checked · The rolling search reached its limit. No start suggested.';
      if (test.perChange[work.key].status !== 'green' || test.runUps.some((e) => e.changes.includes(work.key))) continue;
      starts.push({ ...span(work), rollbackEnd: iso(through), window: available[0].name });
      for (const w of available) used.add(w);
      if (starts.length === 3) break;
    }
    const warnings = blocked ? ['Skipped starts that overlap work with missing or unmapped items.'] : [];
    report?.({ ...base, verdict: starts.length ? 'safe' : 'no-start', warnings, lastPaths: [] });
    const lines = starts.length ? ['First clear start per window, including rollback and excluding freezes.',
      ...starts.map((s) => `- ${s.window} · ${range(Date.parse(s.start), Date.parse(s.end), tz)}. Rollback ends ${s.rollbackEnd}.`)]
      : ['No clear start found in the available maintenance windows.'];
    return [head, `Services affected · ${base.services.join(', ')}.`, ...warnings, ...lines, 'Nothing was saved.'].join('\n');
  } catch (error) {
    if (error !== timeout) throw error;
    return 'Not checked · The time limit was reached. No start suggested. Try a later earliest start.';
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
      if (baselineSpof.size) singlePoints.push({ serviceId: id, serviceName: name, cis: [...baselineSpof].sort() });
      for (const ci of cis) {
        check();
        if (!impacts.has(ci)) impacts.set(ci, { ci, down: [], noRedundancy: [] });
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
