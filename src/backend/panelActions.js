// Issue panel actions use the issue ID supplied by Forge and check Jira as the viewer.
import * as engine from '../engine/index.js';
import * as extras from '../engine/extras.js';
import { changedMessage, isPinned, rowFrom } from './fields.js';
import * as jira from './jira.js';
import { coverageWarnings, findStarts, missingNeighbours, neighbourWarning, workLabelGap, workLabelWarnings } from './planningTools.js';
import { assumedMinimums } from './minimum.js';
import { applyRequestedWindow, asEngineChanges, effective, editedTimes, editorBuffer, editorItems,
  issueView, keepDemoFresh, loadAll, pricing, readScheduleWork, requireBrowse, requireEdit, scheduleWarning,
  visibility } from './service.js';
import { lookup } from './source.js';
import { getBuffer } from './store.js';
import { parseTime, safeZone } from './time.js';
import { mapWarning } from './toolReport.js';
import { bookingWindow, schedulingWindows } from './windows.js';
import { displayWork, editorLabelRules, readWork, unlinkedNote } from './work.js';

const MIN = 60_000;
const noStart = 'No safe time found in the available maintenance windows.';
const startUnchecked = 'Last Path could not confirm a safe time. Re-check the schedule.';

const scheduleWarnings = (state, result) => [
  scheduleWarning(state.settings, result?.rollingFallback, result?.rollingTimedOut),
  mapWarning(state.settings),
  (state.rolling || state.demoWaiting) && 'Refresh the demo on the board before checking a new time.',
].filter(Boolean);

// Neither read action refreshes a cache or creates an issue-view reference. In particular,
// previewing a draft must be read-only even when Jira has edits waiting to be synced.
async function readPanel(context, deadline, forMove = false) {
  const { issueId } = context;
  await requireBrowse(issueId);
  const id = String(issueId);
  const state = await keepDemoFresh(await loadAll(), { persist: false });
  if (forMove) await requireEdit(id, deadline, state.settings.projectAdminsOnly === true);
  const [basics, hit, vis, fresh] = await Promise.all([
    jira.getIssueBasics(id, { asUserIdentity: true, deadline }),
    lookup(id, state, deadline),
    visibility(state.changes, { deadline }),
    readScheduleWork(state, { deadline }),
  ]);
  const existing = fresh.changes.find((change) => change.id === id);
  if (basics.id !== id) throw new Error('Jira could not confirm this work item.');
  return { id, basics, hit, vis, existing, state: effective(fresh) };
}

function planStarts(state, row, earliest, windows) {
  const { settings, topology, changes } = state;
  const tz = safeZone(settings.tz);
  const mode = displayWork(row);
  const warnings = scheduleWarnings(state);
  if (mode.labelWarning) warnings.push('Check how this work is done and how long it interrupts service before moving it.');
  if (warnings.length) return { starts: [], tz, warning: warnings.join(' ') };
  const known = new Set(topology.cis.map((item) => item.id));
  let report;
  findStarts({
    state: { ...state, settings: { ...settings, bufferMin: row.bufferMin }, changes: changes.filter((c) => c.id !== row.id) },
    list: row.cis, mode, t: earliest, tz, dur: (row.end - row.start) / MIN, known,
  }, windows, (data) => { report = data; });
  const starts = report?.starts || [];
  let warning = report?.warnings?.join(' ');
  if (!report) warning = startUnchecked;
  else if (report.verdict === 'planned-outage') warning = 'This work can take a service down on its own. Check the work before changing its time.';
  else if (!starts.length && report.verdict !== 'unchecked') warning = [report.noStartText || noStart, warning].filter(Boolean).join(' ');
  return { starts, tz, ...(warning ? { warning } : {}) };
}

export async function safeStarts(context) {
  const deadline = Date.now() + 11_000;
  const { id, basics, hit, vis, existing, state } = await readPanel(context, deadline, true);
  const { settings } = state;
  const local = !!existing && existing.origin !== 'jira';
  const live = local ? null : hit?.parsed;
  if (!existing || settings.teamIds?.includes(id) || (settings.seeded && !existing.demo) ||
      (!local && (settings.source.mode !== 'jira' || !live || live.problem))) {
    throw new Error('Only changes in the current schedule can be moved here.');
  }
  if (!basics.labelsKnown || vis.failed) throw new Error('Jira could not confirm the current work details. Re-check the schedule.');
  const pinned = await jira.pinMatches(settings.source.pinJql, [id], deadline);
  if (pinned.has(id) || live?.pinned || isPinned(basics.labels)) throw new Error('This change is kept in place.');
  const now = Date.now();
  const row = local ? { ...existing, ...readWork(existing, basics.labels) } : rowFrom(id, live, existing);
  if (row.start <= now) throw new Error('This change has already started.');
  return planStarts({ ...state, vis }, { ...row, bufferMin: row.bufferMin ?? settings.bufferMin }, now, schedulingWindows(state, now));
}

export async function moveToSafeStart(context, input) {
  const deadline = Date.now() + 23_000;
  const { issueId } = context;
  if (!issueId) throw new Error('Open this from a work item.');
  // Resolve the current key without trusting the payload. The shared move checks browse and edit again.
  const basics = await jira.getIssueBasics(String(issueId), { asUserIdentity: true, deadline: deadline - 20_000 });
  if (basics.id !== String(issueId)) throw new Error('Jira could not confirm this work item.');
  const instant = (stamp) => typeof stamp === 'string' && stamp.endsWith('Z') ? parseTime(stamp).ms : NaN;
  const start = instant(input.start);
  const end = instant(input.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Choose one of the listed safe times.');
  let jiraDates = false;
  const result = await applyRequestedWindow(context, basics.key, (state, row, labels) => {
    jiraDates = row.origin === 'jira';
    if (start <= Date.now() || end - start !== row.end - row.start ||
        start === row.start) throw new Error('Find a safe time again. The planned time or duration has changed.');
    // Run the same scheduling check against Apply's fresh schedule under its lock.
    // Cap the openings at the end of rollback, so the search only checks this exact start.
    const through = engine.changeEnd({ end, bufferMin: row.bufferMin });
    const windows = schedulingWindows(state, start).map((w) => w.type === 'freeze' ? w : { ...w, end: Math.min(w.end, through) });
    const { starts: [slot] } = planStarts(state, { ...row, ...readWork(row, labels) }, start, windows);
    if (!slot) throw new Error('This time is no longer confirmed safe. Find a safe time again.');
    return { to: { start, end }, window: slot.window };
  }, { local: true });
  const [move] = result.applied;
  if (!move || (jiraDates && !move.jiraUpdated)) throw new Error(result.failed[0]?.reason || result.warning || 'Jira did not confirm the move.');
  const warning = [result.warning, move.commentUnconfirmed && 'Jira did not confirm the comment.',
    !move.commented && !move.commentUnconfirmed && 'Jira did not add the comment.'].filter(Boolean).join(' ');
  const receipt = { moved: true, jiraUpdated: jiraDates, ...(warning ? { warning } : {}) };
  try { return { ...receipt, view: await issueView(context, { deadline }) }; }
  catch { return { ...receipt, view: null, viewError: 'Could not refresh this work item. Re-check it.' }; }
}

export async function whatIf(context, payload) {
  const deadline = Date.now() + 11_000;
  const { id, basics, hit, vis, existing, state } = await readPanel(context, deadline);
  const { topology, settings, changes } = state;
  const before = hit?.parsed;
  if (payload.tz !== undefined && payload.tz !== safeZone(settings.tz)) {
    throw new Error('The site time zone changed. Reopen the editor to check the local times.');
  }
  if ((payload.jiraVersion !== undefined && payload.jiraVersion !== (before?.version || null)) ||
      (existing?.origin === 'jira' && !before)) throw new Error(changedMessage);
  if (before?.problem && before.problem !== 'noDates') throw new Error('Check this change in Jira before checking a new time.');
  const { clean } = editorItems(payload.cis, state, before, existing);
  // Save preserves unrecognized Jira values, which still affect percentage batches.
  const cis = [...new Set([...clean, ...(before?.unknown || [])])];
  const times = editedTimes(payload, settings, before || existing);
  const bufferMin = editorBuffer(payload.bufferMin, existing ? existing.bufferMin : await getBuffer(id)) ?? settings.bufferMin;
  const candidate = { key: id, cis, origin: before ? 'jira' : 'manual', bufferMin, ...times,
    manualRolling: (payload.rolling ?? existing?.manualRolling ?? existing?.rolling) === true };
  const supplied = before && payload.workLabels !== undefined;
  const labels = supplied ? editorLabelRules(payload.workLabels, times, before) :
    before?.labelRules ?? (basics.labelsKnown ? basics.labels : null);
  Object.assign(candidate, labels ? displayWork(readWork(candidate, labels)) : displayWork(existing));

  if (!cis.length) return { verdict: 'not-checked', findings: [], warnings: [...scheduleWarnings(state), 'No configuration items were available to check.'] };
  const others = changes.filter((change) => change.id !== id);
  const known = new Set(topology.cis.map((item) => item.id));
  const result = extras.whatIf({ ...pricing(settings), topology, changes: asEngineChanges(others),
    candidate, bufferMin: settings.bufferMin, now: Date.now() });
  const warnings = scheduleWarnings(state, result);
  if (result.error) return { verdict: 'not-checked', findings: [], warnings: [...warnings, result.error] };
  warnings.push(...coverageWarnings({ ...state, changes: others }, Date.now())(cis, times.start));
  if (workLabelWarnings({ ...state, changes: others })(candidate)) warnings.push(workLabelGap);
  warnings.push(...assumedMinimums({ ...state, changes: others }, Date.now())(candidate).map((minimum) => minimum.text));
  if (result.unknownCis?.length) warnings.push('Some items are outside the service map. Search again in “Configuration items this change takes down.”');
  if (result.unlinkedCis?.length) warnings.push(unlinkedNote(result.unlinkedCis));
  if (!labels) warnings.push('Jira could not confirm how this work is done.');
  if (candidate.labelWarning) warnings.push('Check the work method and interruption length in Jira.');
  const neighbours = missingNeighbours(others, known, Date.now(), settings.bufferMin)(candidate);
  if (neighbours.length) warnings.push(neighbourWarning(neighbours, (id) => vis.failed ? undefined : vis.map[id]?.key));
  if (vis.failed) warnings.push('Jira could not confirm the details of every work item.');
  const placement = bookingWindow(state, candidate);
  const verdict = warnings.length ? 'not-checked' : placement.freeze ? 'freeze' : 'safe';
  if (placement.windowWarning) warnings.push(placement.windowWarning);
  const outsideWindow = placement.window === undefined;

  const finding = (event) => ({ services: event.services,
    partners: event.with.map((partner) => vis.map[partner]?.key || 'a work item you cannot see'),
    ...(event.unfixed ? { unfixed: true } : {}) });
  if (result.collisions.length || result.aloneServices.length) return {
    verdict: 'outage', findings: [...result.collisions.slice(0, 3).map(finding),
      ...(result.aloneServices.length ? [{ services: result.aloneServices, partners: [], alone: true }] : [])], warnings, outsideWindow,
  };
  if (result.exposures.length) return { verdict: 'no-spare', findings: result.exposures.slice(0, 3).map(finding), warnings, outsideWindow };
  return { verdict, findings: [], warnings, outsideWindow };
}
