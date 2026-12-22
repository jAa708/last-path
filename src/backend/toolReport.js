// Actions return one string. The two views use the same snapshot, never a
// second search or a parser for the English text. Only project public fields.
// In particular never spread Jira rows, engine witnesses or KVS plans here.
import { localProse } from './time.js';
import { unlinkedNote } from './work.js';

const LIMIT = 24_000; // bytes of the serialized string, including escapes
const size = (s) => Buffer.byteLength(JSON.stringify(s), 'utf8');
const encode = (data) => JSON.stringify(data).replaceAll('`', '\\u0060');
const block = (data) => '\n\n```json\n' + encode(data) + '\n```';
export const mapDraftReviewLine = 'Nothing changed in the map. A Jira administrator reviews it in Last Path setup > Service map.';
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

// Match the application's refusal prefixes, never text from a Jira error.
// The field names are the public action inputs, not the engine's aliases.
const refusals = [
  [/^(?:I could not read|That time occurs twice|That work and its rollback)/, 'invalid-start', 'start'],
  [/^Duration must|^Provide durationMinutes/, 'invalid-duration', 'durationMinutes'],
  [/^(?:Not checked\. (?:I need|No service depends)|Not checked · this change names|Provide configurationItems)|^Not checked · .* outside the service map/, 'unknown-item', 'configurationItems'],
  [/^(?:No window matches|More than one window matches|Use text for scope)/, 'unknown-window', 'scope'],
  [/^(?:Tell me which work item|Give one visible Jira|I could not find that change|That change is not in)|\bis not in the Last Path change schedule\b/, 'not-found', 'issueKey'],
  [/^Use one unambiguous service/, 'not-found', 'service'],
  [/^Last Path has no service map/, 'no-map'],
  [/^(?:Not checked · The (?:time limit|map analysis|rolling search)|This schedule is too large to plan)/, 'time-limit'],
  [/^(?:Not checked · )?(?:Jira could not confirm|The Jira search failed)/, 'jira-unavailable'],
  [/^Use text for query/, 'failed', 'query'],
  [/^Choose 30, 90 or 180 days\.$/, 'invalid-period', 'days'],
  [/^Ask a Jira administrator to set up Look back/, 'not-configured'],
  [/^Set acceptPlannedOutage/, 'failed', 'acceptPlannedOutage'],
  [/^Set rolling/, 'failed', 'rolling'],
  [/^(?:Use a positive whole number|rolling and batchSize)/, 'failed', 'batchSize'],
];
function errorFor(tool, message) {
  const detail = message.replace(/^(?:Last Path could not do that: |GATE · REVIEW\. )/, '');
  const [, code = 'failed', input = null] = refusals.find(([prefix]) => prefix.test(detail)) || [];
  const field = input === 'start' ? ({ 'what-if-move': 'newStart', 'suggest-safe-start': 'earliestStart' }[tool] || input) : input;
  return { code, field, retryable: code === 'time-limit' || code === 'jira-unavailable' };
}

export function refusalData(tool, detail, truncated = false) {
  const data = { tool, ok: false, verdict: 'unchecked', warnings: [detail], truncated, error: errorFor(tool, detail) };
  if (tool === 'deployment-gate') {
    Object.assign(data, { gate: 'review', reasons: [{ code: 'not-checked', detail }], nextStart: null });
  }
  return data;
}

function refusal(tool, detail, truncated = false) {
  const data = refusalData(tool, detail, truncated);
  return (data.gate ? 'GATE · REVIEW. ' : '') + detail + block(data);
}

// Omit complete rows only. In particular a hidden or long cause must
// never shrink into a different sufficient subset of changes.
function envelope(tool, text, report) {
  const shortened = tool === 'look-back' ? 'Response shortened. Run Look back in Last Path setup to see the findings.'
    : 'Response shortened. Review the full findings on the Last Path board before making a decision.';
  let prose = localProse(text.replace(/`{3,}/g, 'ˋˋˋ').trim(), report?.zone);
  if (!report) {
    const reply = refusal(tool, prose);
    return size(reply) <= LIMIT ? reply : refusal(tool, shortened, true);
  }
  const data = { tool, ok: true, verdict: 'unchecked', warnings: [], truncated: false, ...report };
  if (!data.ok) data.error ??= errorFor(tool, prose);
  const plan = tool === 'propose-reslot' && data.verdict === 'proposed';
  if (plan && !prose.includes('Proposed plan: ')) return shortPlan(tool);
  if (prose.startsWith('Response shortened.')) data.truncated = true;
  // A pass is only meaningful with the complete evidence, including the
  // final transport envelope. Never leave a pass in either view on overflow.
  if (data.gate === 'pass' && data.truncated) {
    return refusal(tool, shortened, true);
  }
  if (data.truncated && plan) return shortPlan(tool);
  if (data.truncated) {
    if (!prose.startsWith('Response shortened.')) prose += '\n' + shortened;
    data.warnings = conditions([...data.warnings, shortened]);
  }
  const complete = prose + block(data);
  if (size(complete) <= LIMIT) return complete;
  if (tool === 'draft-service-map') return shortenedDraft(prose, data);
  if (data.gate === 'pass' || !data.ok) return refusal(tool, shortened, true);
  if (tool === 'propose-reslot') return shortPlan(tool);
  data.truncated = true;
  // Reserve space for prose, then keep the summary and a prefix of each
  // table in priority order. Even the first row may exceed the entire limit.
  const lists = Object.entries(data).filter(([, value]) => Array.isArray(value));
  for (const [key] of lists) data[key] = [];
  if (size(block(data)) > 12_000) {
    return refusal(tool, shortened, true);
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

function shortenedDraft(prose, data) {
  const note = data.ok ? 'The reply is shortened. Review the full draft in Last Path setup.'
    : 'The reply is shortened. Fix the listed errors and submit a smaller draft.';
  data.truncated = true;
  const lists = Object.entries(data).filter(([key, value]) => key !== 'warnings' && Array.isArray(value));
  for (const [key] of lists) data[key] = [];
  data.warnings = conditions([...data.warnings, note]);
  let room = 17_000 - size(block(data));
  for (const [key, rows] of lists) for (const row of rows) {
    const cost = size(encode(row)) + 1;
    if (cost > room) continue;
    data[key].push(row);
    room -= cost;
  }
  const tail = (data.ok ? `\n${mapDraftReviewLine}` : '') + block(data);
  let reply = note;
  for (const line of prose.split('\n')) {
    if (line === mapDraftReviewLine || size(reply + '\n' + line + tail) > LIMIT) continue;
    reply += '\n' + line;
  }
  return reply + tail;
}

function shortPlan(tool) {
  const message = 'The plan is too long to show here. Review and apply it on the Last Path board. Nothing has changed.';
  return refusal(tool, message, true);
}

export const toolAction = (tool, fn) => async (payload, context) => {
  try {
    let report;
    const text = await fn(payload || {}, context, (result) => { report = result; });
    return envelope(tool, text, report);
  } catch (error) {
    if (tool === 'draft-service-map') {
      const detail = 'Last Path could not save this draft. Try again in a moment.';
      return envelope(tool, detail, { ok: false, warnings: [detail], error: { code: 'draft-unavailable', field: null, retryable: true } });
    }
    // Scope diagnostics contain only the requested name and public windows.
    // A raw API/storage error may include private query text or internal ids.
    const message = error?.message;
    const safeScopeError = /^(More than one window matches|No window matches|Jira could not confirm which work items|This schedule is too large to plan|Jira could not confirm the keep-in-place search)/.test(message);
    const historyError = tool === 'look-back' && message === 'Choose 30, 90 or 180 days.';
    const fallback = tool === 'look-back' ? 'The history check failed. Try again or ask a Jira administrator to review the search in Last Path setup.'
      : 'The check failed. Try again or review the schedule on the board.';
    const detail = safeScopeError || historyError ? message : fallback;
    return envelope(tool, 'Last Path could not do that: ' + detail);
  }
};

export function lookBackText(result, report) {
  if (!result) return 'Ask a Jira administrator to set up Look back in Last Path setup. They can open Changes and windows, review the history search and select Look back.';
  // The backend has already filtered work items to the caller's Jira access.
  // Raw administrator JQL can itself name restricted work items or their summaries.
  const { period, read, checked, skipped, calendarWarnings, outages, outageMinutes, costAtRisk,
    costBasis, noSpare, planned, findings, partial, notes, sample, timeZone } = result;
  report({ period, read, checked, skipped, calendarWarnings, outages, outageMinutes, costAtRisk,
    costBasis, noSpare, planned, findings, partial, notes, sample, zone: timeZone,
    verdict: outages ? 'outage' : partial ? 'unchecked' : checked ? 'no-joint-outage' : 'empty', warnings: notes });
  const sampleLabel = 'Sample history (invented)';
  const found = outages === 1 ? '1 pair or group of changes would have taken a service down together.'
    : `${outages} pairs or groups of changes would have taken a service down together.`;
  const first = outages ? `In the last ${period.days} days, ${found}`
    : partial ? `Last Path found no joint outage in the part it checked.`
      : `Last Path found no joint outage in the last ${period.days} days.`;
  const lines = [sample && sampleLabel, first,
    `${calendarWarnings} ${calendarWarnings === 1 ? 'pair' : 'pairs'} of changes overlapped on a service they share.`,
    `Last Path checked ${checked} of ${read} ${read === 1 ? 'change it read' : 'changes it read'}.`,
    outages && `Across all affected services, the joint outages add up to ${outageMinutes} ${outageMinutes === 1 ? 'minute' : 'minutes'}.`,
    !sample && 'This run used the administrator’s saved history search.', ...notes.filter((note) => note !== sampleLabel)];
  for (const { services, changes, start, end, minutes } of findings) {
    const keys = changes.map(({ key }) => key).join(', ');
    const duration = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}${services.length > 1 ? ' across those services' : ''}`;
    lines.push(`- ${services.join(' and ')}. Last Path estimates ${duration} of joint outage between ${start} and ${end}.${keys ? ` Visible changes are ${keys}.` : ''}`);
  }
  return lines.filter(Boolean).join('\n');
}

const eventVerdict = { collision: 'outage', exposure: 'no-redundancy', alone: 'planned-outage' };
const status = { green: 'safe', red: 'outage', amber: 'no-redundancy', planned: 'planned-outage' };
const intervals = (rows) => rows?.length > 1 ? rows.map(([a, b]) => [iso(a), iso(b)]) : undefined;

function finding(c) {
  return {
    verdict: eventVerdict[c.type], start: iso(c.start), end: iso(c.end), intervals: intervals(c.intervals),
    changes: c.changes.map((x) => x.key || x.summary.toLowerCase()),
    services: c.services.map((s) => ({
      name: s.name, minutes: s.minutes, unfixed: s.unfixed || undefined, intervals: intervals(s.intervals),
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
const counts = (t) => ({ collisions: t.collisions, exposures: t.exposures, noSpareServices: t.noSpareServices, ...charge(t) });

export function listReport(b, windows, scope, t) {
  const ids = new Set(windows.flatMap((w) => w.visibleIds));
  const visible = b.changes.filter((c) => ids.has(c.id));
  const verdictOf = (c) => {
    const value = scope?.visibleStatus?.[c.id] ?? c.status;
    return status[value] || value;
  };
  const paths = [...new Set(windows.flatMap((w) => w.lastPaths))];
  const events = windows.flatMap((w) => [...w.collisions, ...w.coveredCollisions, ...w.exposures, ...w.alone]);
  const warnings = conditions([b.warning, b.mapWarning && 'Assets refresh failed. The previous map is in use.',
    b.visibilityFailed && 'Jira could not confirm visibility. Work items could not be named.',
    b.hiddenCount && `${b.hiddenCount} tracked change(s) hidden across the schedule.`,
    b.factsFailed && 'The facts scan failed. Retry it on the board before approval.',
    b.factsTruncated && 'Facts scan partial: more groups may matter.',
    t.rollingUnchecked && `${t.rollingUnchecked} change(s) affected by the rolling limit.`,
    t.notFullyChecked && `${t.notFullyChecked} change(s) not fully mapped.`,
    ...visible.flatMap((c) => [c.overdueWarning, c.dateWarning, c.unlinkedCis?.length && unlinkedNote(c.unlinkedCis),
      c.labelWarning && `${c.key} · ${c.labelWarning}`, pending(c) && `${c.key} · ${pending(c)}`]),
  ]);
  return {
    zone: b.tz, bufferMinutes: b.bufferMin, scope: scope?.name || 'all',
    verdict: t.collisions || t.coveredCollisions ? 'outage' : t.alone ? 'planned-outage' : t.exposures ? 'no-redundancy'
      : t.unchecked || b.warning || b.mapWarning || b.visibilityFailed ? 'unchecked' : t.freeze ? 'freeze' : t.changes ? 'safe' : 'empty',
    totals: { ...counts(t), changes: t.changes, naive: t.naive, calendarWarnings: t.naive, overlapWarnings: t.naive, safe: t.safe, unchecked: t.unchecked, freeze: t.freeze,
      notFullyChecked: t.notFullyChecked, coveredCollisions: t.coveredCollisions, plannedOutages: t.alone },
    warnings, findings: events.slice(0, 32).map(finding),
    changes: visible.slice(0, 32).map((c) => ({ key: c.key, ...span(c), ...mode(c), pinned: c.pinned, searchPinned: c.searchPinned || undefined,
      verdict: verdictOf(c), freeze: c.freeze, unlinkedItems: c.unlinkedCis,
      ...(c.servicesOnly ? { servicesOnly: true } : { items: c.cis, unknownItems: c.unknownCis.length ? c.unknownCis : undefined }) })),
    facts: b.facts.map((f) => f.sentence),
    lastPaths: paths.slice(0, 32).map((p) => ({ key: hidden(p.key), ...pathNote(p) })),
    truncated: events.length > 32 || visible.length > 32 || paths.length > 32 || !!b.factsTruncated,
  };
}

export function changeReport(v) {
  const events = [...v.collisions, ...v.exposures, ...v.alone];
  return {
    zone: v.tz, issueKey: v.key, verdict: v.status === 'green' && (v.incompleteCheck || v.visibilityFailed)
      ? 'unchecked' : status[v.status] || v.status,
    ...span(v.change), rollbackEnd: iso(v.change.end + v.bufferMin * 60000),
    windowFit: v.windowFit, window: v.window, freeze: v.freeze, unlinkedItems: v.change.unlinkedCis,
    bufferMinutes: v.bufferMin, ...mode(v), pinned: v.pinned, searchPinned: v.searchPinned,
    items: v.servicesOnly ? [] : v.change.cis, servicesOnly: v.servicesOnly, services: v.servicesTouched,
    unknownItems: v.servicesOnly ? [] : v.change.unknownCis, plannedOutages: v.aloneVerdict.services,
    warnings: conditions([v.warning, v.labelWarning, pending(v), v.servicesOnly ? '' :
      v.change.unknownCis.length && 'Some items are absent from the service map.',
      v.visibilityFailed && 'Jira could not confirm partner visibility.',
      v.rollingUnchecked && 'The rolling check could not rule out additional combinations.',
      ...events.flatMap((e) => e.changes.map((c) => c.key && c.labelWarning && `${c.key} · ${c.labelWarning}`))]),
    findings: events.slice(0, 32).map(finding), lastPaths: v.lastPaths.slice(0, 32).map(pathNote),
    truncated: events.length > 32 || !!v.lastPathsOmitted || v.lastPaths.length > 32 ||
      Object.values(v.omitted).some(Boolean),
  };
}

export function planReport(p, warnings) {
  return {
    zone: p.zone, verdict: p.moves.length ? 'proposed' : 'no-plan', applied: false, warnings,
    ...(p.moves.length ? { expires: iso(p.createdAt + 3600000) } : {}),
    before: counts(p.before), after: counts(p.after), pinnedCount: p.pinnedCount, lockedCount: p.lockedCount,
    searchLimited: p.searchLimited || p.truncated, unsolved: p.unsolved, unsolvedExposures: p.unsolvedExposures,
    moves: p.moves.map((m) => ({ key: m.key, kind: m.kind, effect: m.effect, partial: m.partial, items: m.cis, services: m.services,
      from: span(m.from), to: span(m.to), window: m.window, reason: m.reason, ...mode(m),
      clearsInPlan: m.clearsInPlan, coverage: m.coverage, labelWarning: m.labelWarning })),
    newExposures: p.newExposures, truncated: !!p.newExposuresOmitted,
  };
}

export function simulationReport(r, candidate, keyOf, fit, zone, warnings, previous) {
  // The engine uses internal ids even as object keys in rolling witnesses.
  // Project only the actual choices and the same redacted causes as the prose.
  const risk = (e) => ({
    ...span(e), services: e.services, already: e.already, complete: !e.conservative && e.alternativesComplete !== false,
    ...(e.unfixed && { unfixed: true, maxMinutes: e.unfixedMinutes }),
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
    : caution.length ? 'unchecked' : fit.freeze ? 'freeze' : !fit.inside ? 'outside-window' : 'safe';
  return {
    zone, verdict, warnings: caution, ...span(candidate), rollbackEnd: iso(candidate.end + candidate.bufferMin * 60000),
    bufferMinutes: candidate.bufferMin, ...mode(candidate), ...charge(r),
    ...(previous || {}), items: candidate.cis, unknownItems: r.unknownCis || [], services: r.servicesTouched,
    windowFit: fit.inside, window: fit.window, freeze: fit.freeze, plannedOutages: r.aloneServices,
    partnerWork: [...r.partnerWork.values()],
    collisions: r.collisions.slice(0, 32).map(risk), exposures: r.exposures.slice(0, 32).map(risk),
    existingOutages: existing.slice(0, 32).map(({ service, start, end, alternatives, complete, unfixed, maxMinutes }) =>
      ({ service, ...span({ start, end }), alternatives, complete, unfixed, maxMinutes })),
    lastPaths: r.lastPaths.slice(0, 32).map(pathNote),
    truncated: [r.collisions, r.exposures, existing, r.lastPaths].some((rows) => rows.length > 32),
  };
}
