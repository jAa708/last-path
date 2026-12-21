// Actions return one string. The two views use the same snapshot, never a
// second search or a parser for the English text. Only project public fields.
// In particular never spread Jira rows, engine witnesses or KVS plans here.
const LIMIT = 24_000; // bytes of the serialized string, including escapes
const shortened = 'Response shortened. Review the full findings on the Last Path board before making a decision.';
const size = (s) => Buffer.byteLength(JSON.stringify(s), 'utf8');
const encode = (data) => JSON.stringify(data).replaceAll('`', '\\u0060');
const block = (data) => '\n\n```json\n' + encode(data) + '\n```';
export const iso = (ms) => new Date(ms).toISOString();
export const span = ({ start, end }) => ({ start: iso(start), end: iso(end), minutes: (end - start) / 60000 });
const charge = (r) => Number.isFinite(r.costAtRisk)
  ? { costAtRisk: Math.round(r.costAtRisk), costBasis: r.costBasis || 'illustrative hourly rates by service' } : {};
const mode = (r) => ({ rolling: !!r.rolling, batchSize: r.batchSize, batch: r.batchText, downtimeMinutes: r.downtimeMin });
const pending = (r) => r.servicesOnly ? [r.servicesOnlyWarning, r.servicesOnlyFix].join(' ') : '';
export const mapWarning = (settings) => settings.mapSource === 'assets' && settings.assets?.error
  ? 'Assets refresh failed. The previous map is in use.' : '';
const hidden = (key) => key || 'a work item you cannot see';
const conditions = (notes) => [...new Set(notes.filter(Boolean))];

// Omit complete rows only. In particular a hidden or long cause must
// never shrink into a different sufficient subset of changes.
function envelope(tool, text, report) {
  let prose = text.replace(/`{3,}/g, 'ˋˋˋ').trim();
  const data = { tool, ok: !!report, verdict: 'unchecked', warnings: [], truncated: false, ...report };
  if (!report) data.warnings = [prose];
  if (data.planId && !prose.includes(data.planId)) return shortPlan(tool);
  if (prose.startsWith('Response shortened.')) data.truncated = true;
  if (data.truncated && data.planId) return shortPlan(tool);
  if (data.truncated) {
    if (!prose.startsWith('Response shortened.')) prose += '\n' + shortened;
    data.warnings = conditions([...data.warnings, shortened]);
  }
  if (size(prose + block(data)) <= LIMIT) return prose + block(data);
  if (tool === 'propose-reslot') return shortPlan(tool);
  data.truncated = true;
  // Reserve space for prose, then keep the summary and a prefix of each
  // table in priority order. Even the first row may exceed the entire limit.
  const lists = Object.entries(data).filter(([, value]) => Array.isArray(value));
  for (const [key] of lists) data[key] = [];
  if (size(block(data)) > 12_000) {
    return shortened + block({ tool, ok: false, verdict: 'unchecked', warnings: [shortened], truncated: true });
  }
  let left = 14_000 - size(block(data));
  for (const [key, rows] of lists) for (const row of rows) {
    const cost = size(encode(row)) + 1;
    if (cost > left) break;
    left -= cost;
    data[key].push(row);
  }
  if (!data.warnings.includes(shortened)) data.warnings.push(shortened);
  const suffix = block(data);
  const lines = [shortened];
  let room = LIMIT - size(shortened + suffix);
  for (const line of prose.split('\n')) {
    if (line === shortened) continue;
    room -= size(line);
    if (room < 0) break;
    lines.push(line);
  }
  return lines.join('\n') + suffix;
}

function shortPlan(tool) {
  const message = 'The plan is too long to show here. Review and apply it on the Last Path board. Nothing has changed.';
  return message + block({ tool, ok: false, verdict: 'unchecked', truncated: true, warnings: [message] });
}

export const toolAction = (tool, fn) => async (payload, context) => {
  try {
    let report;
    const text = await fn(payload || {}, context, (result) => { report = result; });
    return envelope(tool, text, report);
  } catch (error) {
    // Scope diagnostics contain only the requested name and public windows.
    // A raw API/storage error may include private query text or internal ids.
    const detail = /^(More than one window matches|No window matches|Jira could not confirm which work items|This schedule is too large to plan|Jira could not confirm the keep-in-place search)/.test(error?.message)
      ? error.message : 'The check failed. Try again or review the schedule on the board.';
    return envelope(tool, 'Last Path could not do that: ' + detail);
  }
};

const eventVerdict = { collision: 'outage', exposure: 'no-redundancy', alone: 'planned-outage' };
const status = { green: 'safe', red: 'outage', amber: 'no-redundancy', planned: 'planned-outage' };
const intervals = (rows) => rows?.length > 1 ? rows.map(([a, b]) => [iso(a), iso(b)]) : undefined;

function finding(c) {
  return {
    verdict: eventVerdict[c.type], start: iso(c.start), end: iso(c.end), intervals: intervals(c.intervals),
    changes: c.changes.map((x) => x.key || x.summary.toLowerCase()),
    services: c.services.map((s) => ({
      name: s.name, minutes: s.minutes, intervals: intervals(s.intervals),
      ...(s.intervals?.length === 1 && (s.intervals[0][0] !== c.start || s.intervals[0][1] !== c.end)
        ? { start: iso(s.intervals[0][0]), end: iso(s.intervals[0][1]) } : {}),
      alternatives: s.alternatives, complete: s.alternativesComplete, cuts: s.cutSets?.length ? s.cutSets : undefined,
      singlePoints: s.singlePoints?.length ? s.singlePoints : undefined, phase: s.phaseText,
    })),
    ...(c.coveredByPlanned ? { coveredByPlanned: true } : c.type === 'collision' ? charge(c) : {}),
    rollingAlternatives: c.rollingAlternatives || undefined, allMembersChecked: c.allMembersChecked,
    runUps: c.runUps?.length ? c.runUps.map((r) => r.services) : undefined,
    work: c.changes.some((x) => x.key && (x.downtimeMin || x.rolling || x.batchSize))
      ? c.changes.filter((x) => x.key).map((x) => ({ key: x.key, ...mode(x) })) : undefined,
  };
}

export const pathNote = (p) => ({
  services: p.services, items: p.items, whileDown: p.whileDown,
  start: iso(p.from), end: iso(p.to), moreItems: p.moreItems || undefined, moreServices: p.moreServices || undefined,
});
const partialNote = (p) => p.moreItems > 0 || p.moreServices > 0;
const counts = (t) => ({ collisions: t.collisions, exposures: t.exposures, ...charge(t) });

export function listReport(b, windows, scope, t) {
  const ids = new Set(windows.flatMap((w) => w.visibleIds));
  const visible = b.changes.filter((c) => ids.has(c.id));
  const paths = [...new Set(windows.flatMap((w) => w.lastPaths))];
  const events = windows.flatMap((w) => [...w.collisions, ...w.coveredCollisions, ...w.exposures, ...w.alone]);
  const warnings = conditions([b.warning, b.mapWarning && 'Assets refresh failed. The previous map is in use.',
    b.visibilityFailed && 'Jira could not confirm visibility. Work items could not be named.',
    b.hiddenCount && `${b.hiddenCount} tracked change(s) hidden across the schedule.`,
    b.factsFailed && 'The facts scan failed. Retry it on the board before approval.',
    b.factsTruncated && 'Facts scan partial: more groups may matter.',
    t.rollingUnchecked && `${t.rollingUnchecked} change(s) affected by the rolling limit.`,
    t.notFullyChecked && `${t.notFullyChecked} change(s) not fully mapped.`,
    ...visible.flatMap((c) => [c.labelWarning && `${c.key} · ${c.labelWarning}`, pending(c) && `${c.key} · ${pending(c)}`]),
  ]);
  return {
    zone: b.tz, bufferMinutes: b.bufferMin, scope: scope?.name || 'all',
    verdict: t.collisions || t.coveredCollisions ? 'outage' : t.alone ? 'planned-outage' : t.exposures ? 'no-redundancy'
      : t.unchecked || b.warning || b.mapWarning || b.visibilityFailed ? 'unchecked' : t.changes ? 'safe' : 'empty',
    totals: { ...counts(t), changes: t.changes, naive: t.naive, safe: t.safe, unchecked: t.unchecked,
      notFullyChecked: t.notFullyChecked, coveredCollisions: t.coveredCollisions, plannedOutages: t.alone },
    warnings, findings: events.slice(0, 32).map(finding),
    changes: visible.slice(0, 32).map((c) => ({ key: c.key, ...span(c), ...mode(c), pinned: c.pinned, searchPinned: c.searchPinned || undefined,
      ...(c.servicesOnly ? { servicesOnly: true } : { items: c.cis, unknownItems: c.unknownCis.length ? c.unknownCis : undefined }) })),
    facts: b.facts.map((f) => f.sentence),
    lastPaths: paths.slice(0, 32).map((p) => ({ key: hidden(p.key), ...pathNote(p) })),
    truncated: events.length > 32 || visible.length > 32 || paths.length > 32 || paths.some(partialNote) || !!b.factsTruncated,
  };
}

export function changeReport(v) {
  const events = [...v.collisions, ...v.exposures, ...v.alone];
  return {
    zone: v.tz, issueKey: v.key, verdict: v.status === 'green' && (v.warning || v.visibilityFailed)
      ? 'unchecked' : status[v.status] || v.status,
    ...span(v.change), bufferMinutes: v.bufferMin, ...mode(v), pinned: v.pinned, searchPinned: v.searchPinned,
    items: v.servicesOnly ? [] : v.change.cis, servicesOnly: v.servicesOnly, services: v.servicesTouched,
    unknownItems: v.servicesOnly ? [] : v.change.unknownCis, plannedOutages: v.aloneVerdict.services,
    warnings: conditions([v.warning, v.labelWarning, pending(v), v.servicesOnly ? '' :
      v.change.unknownCis.length && 'Some items are absent from the service map.',
      v.visibilityFailed && 'Jira could not confirm partner visibility.',
      v.rollingUnchecked && 'The rolling check could not rule out additional combinations.',
      ...events.flatMap((e) => e.changes.map((c) => c.key && c.labelWarning && `${c.key} · ${c.labelWarning}`))]),
    findings: events.slice(0, 32).map(finding), lastPaths: v.lastPaths.slice(0, 32).map(pathNote),
    truncated: events.length > 32 || !!v.lastPathsOmitted || v.lastPaths.length > 32 ||
      v.lastPaths.some(partialNote) || Object.values(v.omitted).some(Boolean),
  };
}

export function planReport(p, warnings) {
  return {
    zone: p.zone, verdict: p.moves.length ? 'proposed' : 'no-plan', applied: false, warnings,
    ...(p.moves.length ? { planId: p.id, expires: iso(p.createdAt + 3600000) } : {}),
    before: counts(p.before), after: counts(p.after), pinnedCount: p.pinnedCount, lockedCount: p.lockedCount,
    searchLimited: p.searchLimited || p.truncated, unsolved: p.unsolved, unsolvedExposures: p.unsolvedExposures,
    moves: p.moves.map((m) => ({ key: m.key, kind: m.kind, effect: m.effect, partial: m.partial, items: m.cis, services: m.services,
      from: span(m.from), to: span(m.to), window: m.window, reason: m.reason, ...mode(m),
      coverage: m.coverage, labelWarning: m.labelWarning })),
    newExposures: p.newExposures, truncated: !!p.newExposuresOmitted,
  };
}

export function simulationReport(r, candidate, keyOf, fit, zone, warnings, previous) {
  // The engine uses internal ids even as object keys in rolling witnesses.
  // Project only the actual choices and the same redacted causes as the prose.
  const risk = (e) => ({
    ...span(e), services: e.services, already: e.already, complete: !e.conservative && e.alternativesComplete !== false,
    alternatives: e.conservative ? [] : (e.alternatives || [e.with]).map((set) => set.map(keyOf)),
    cuts: e.alternativeCuts || (e.lastPath && [e.lastPath]), singlePoints: e.alternativePoints || (e.singlePoints && [e.singlePoints]),
    phaseItems: e.choices && [...new Set(Object.values(e.choices).flat())], rollingFallback: e.rollingFallback,
  });
  const existing = r.existingSpans;
  const limited = [...r.collisions, ...r.exposures].some((e) => e.conservative || e.alternativesComplete === false);
  const caution = conditions([...warnings, ...r.partnerWarnings, limited && 'Other combinations may also be sufficient.',
    r.unknownCis?.length && 'Not checked for items outside the service map.',
    r.rollingUnchecked && 'The rolling analysis could not rule out a joint risk.']);
  const verdict = r.collisions.length ? 'outage' : r.aloneServices.length ? 'planned-outage' : r.exposures.length ? 'no-redundancy'
    : !fit.inside ? 'outside-window' : caution.length ? 'unchecked' : 'safe';
  return {
    zone, verdict, warnings: caution, ...span(candidate), bufferMinutes: candidate.bufferMin, ...mode(candidate), ...charge(r),
    ...(previous || {}), items: candidate.cis, unknownItems: r.unknownCis || [], services: r.servicesTouched,
    windowFit: fit.inside, window: fit.window, freeze: fit.freeze, plannedOutages: r.aloneServices,
    partnerWork: [...r.partnerWork.values()],
    collisions: r.collisions.slice(0, 32).map(risk), exposures: r.exposures.slice(0, 32).map(risk),
    existingOutages: existing.slice(0, 32).map(({ service, start, end, alternatives, complete }) =>
      ({ service, ...span({ start, end }), alternatives, complete })),
    lastPaths: r.lastPaths.slice(0, 32).map(pathNote),
    truncated: [r.collisions, r.exposures, existing, r.lastPaths].some((rows) => rows.length > 32) || r.lastPaths.some(partialNote),
  };
}
