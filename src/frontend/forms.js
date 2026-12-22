// Plain UI helpers shared by the board, setup and offline screen tests.
import { reservedPrefix } from '../backend/work.js';
import { fmt, parseTime, safeZone, zoneLabel } from '../backend/time.js';
export { titleFindingNote, titleReadLine, unclearTitleRange } from '../backend/titleItems.js';

// The storage default is UTC even before an administrator has chosen a
// site zone. Browser time is for the initial seed/import only. In particular
// a later admin's browser must never override an explicitly saved UTC.
export function initialZone(settings) {
  if (settings.tzSet) return settings.tz;
  const local = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return local && !/^[+-]/.test(local) ? safeZone(local) : settings.tz;
}

export function zoneOptions(saved) {
  // Keep UTC and saved aliases even on browsers with a different IANA list.
  const zones = Intl.supportedValuesOf?.('timeZone') || [];
  return [...new Set(['UTC', saved, ...zones])].filter(Boolean).map((value) => ({ label: value, value }));
}

export function reloadEditors(previous, next, keepDrafts) {
  return !keepDrafts || !previous || previous.seeded !== next.seeded || previous.tz !== next.tz || previous.tzSet !== next.tzSet;
}

// Keep oversized text visible for correction. Silently truncating a pasted
// condition could turn a restrictive Jira search into a much broader one.
export function sourceProblem(form, fields) {
  if (form.jql.length > 16000) return 'Use up to 16,000 characters for the change search.';
  if (form.pinJql.length > 16000) return 'Use up to 16,000 characters for the keep-in-place search.';
  if (/^order\s+by\b/i.test(form.pinJql.trim())) return 'Enter a condition before ORDER BY in the keep-in-place search.';
  const ids = [fields.startField, fields.endField, fields.ciField].filter(Boolean).map((f) => f.id);
  if (new Set(ids).size !== ids.length) return 'Choose three different Jira fields.';
  if (fields.ciField?.kind === 'labels') {
    if (form.ciPrefix.length > 100) return 'Use up to 100 characters for the label prefix.';
    if (!/^\S{1,99}[:._/-]$/.test(form.ciPrefix)) return 'Enter a label prefix without spaces ending in a separator, such as ci:';
    if (reservedPrefix(form.ciPrefix)) {
      return 'Choose another prefix. Last Path reserves last-path-pinned, last-path-rolling, last-path-moved, last-path-batch-* and last-path-downtime-*.';
    }
  }
  return null;
}

export { batchName, basis as rateNote, bookingNote, handOverNote, impactMinutes, noSpareNote, overlapHelp, planRisk, riskAmount, riskEstimate, serviceImpacts, unlinkedNote } from '../backend/work.js';
export const rollingWarning = 'Rolling work checked as all items down: too many rolling combinations.';
export const rollingMessage = (event) => event.rollingTimedOut
  ? 'Rolling work checked as all items down because the time limit was reached.' : rollingWarning;

// Use the same wall clock and elapsed minutes as the server. On a
// repeated hour show both possible ends before the offset choice.
export function replacementEnd(date, time, minutes, tz) {
  if (!date || !time || !Number.isInteger(minutes) || minutes < 5 || minutes > 10080) return '';
  const wall = `${date} ${time}`;
  const parsed = parseTime(wall, { tz });
  const starts = Number.isFinite(parsed.ms) ? [parsed.ms] :
    (parsed.offsets || []).map((offset) => parseTime(wall + offset, { tz }).ms);
  return starts.map((start) => {
    const end = start + minutes * 60000;
    return `${fmt(end, tz)} ${zoneLabel(tz, end)}`;
  }).join(' or ');
}
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
export function ago(ms) {
  if (!ms) return 'never';
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${plural(min, 'minute')} ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${plural(h, 'hour')} ago` : `${plural(Math.round(h / 24), 'day')} ago`;
}

export function syncTone(report) {
  if (report?.errors?.length) return 'error';
  if (!report) return 'pending';
  return report.partial || report.countsUnavailable || report.pinWarning ? 'warning' : 'success';
}

// The board carries a single schedule-wide date warning, even if the viewer
// cannot see the omitted changes. Only Setup needs the visible date counts.
export function syncLine(r, { includeDateCounts = true } = {}) {
  if (!r) return 'First sync in a moment: Jira is still indexing.';
  if (r.errors?.length) return [`Last sync failed. ${r.errors[0]} The schedule may be out of date.`, r.pinWarning].filter(Boolean).join(' ');
  if (r.countsUnavailable) return ['Jira could not verify the sync counts. Sync again.', r.pinWarning].filter(Boolean).join(' ');
  const sk = r.skipped || {};
  const skipped = [
    includeDateCounts && sk.noDates && `${plural(sk.noDates, 'work item')} without planned dates`,
    includeDateCounts && sk.badDates && `${sk.badDates} with invalid dates`,
    sk.declined && `${sk.declined} cancelled or turned down`,
    sk.past && `${sk.past} ended more than 14 days ago`,
    sk.overCap && `${sk.overCap} over the limit`,
  ].filter(Boolean);
  return [
    r.partial ? 'Sync incomplete.' : `Synced ${ago(r.at)}.`,
    `The search found ${plural(r.matched, 'visible work item')}. ${plural(r.tracked, 'change')} on the schedule.`,
    skipped.length && `The sync left out ${skipped.join(', ')}.`,
    r.unknownCount && `${plural(r.unknownCount, 'work item')} with items outside the map.`,
    sk.overCap ? 'Narrow the Jira search.' : r.continuing && 'The next refresh will continue the search.',
    r.pinWarning,
  ].filter(Boolean).join(' ');
}

export function previewLine(preview) {
  const { count, hiddenCount, partial, overCap } = preview;
  return [
    `${partial ? 'At least ' : ''}${plural(count, 'visible match', 'visible matches')}.`,
    hiddenCount && `${plural(hiddenCount, 'match', 'matches')} hidden from you. Only scheduled hidden matches appear on the board, with times and risks but no names.`,
    (partial || overCap) && 'Narrow the search to check the full schedule.',
    preview.pinWarning,
  ].filter(Boolean).join(' ');
}

function unusedId(prefix, rows) {
  const used = new Set(rows.map((r) => r.id));
  let n = 1;
  while (used.has(prefix + n)) n++;
  return prefix + n;
}
// A second window starts on the first free day after Saturday, so it never repeats the one above it.
export const newRule = (rows) => {
  const taken = new Set((rows || []).map((r) => r.weekday).filter((d) => d !== undefined));
  const weekday = [6, 0, 1, 2, 3, 4, 5].find((d) => !taken.has(d)) ?? 6;
  return { id: unusedId('r-', rows), name: 'Maintenance window', weekday, start: '00:00', end: '06:00' };
};
export const newFreeze = (rows) => ({ id: unusedId('f-', rows), name: 'Change freeze', startDate: '', startTime: '08:00', endDate: '', endTime: '20:00' });

export function acceptSave(result, onSaved, setError) {
  if (result?.committed === false) {
    setError(result.jiraError || result.viewError || 'Could not save this change. Check it again.');
    return;
  }
  onSaved(result);
}

// Each move that Jira confirmed, with the time it had before. The page header already names the time zone,
// and the date is written once when the day does not change.
export function movedRows(result, plan) {
  const plain = (label) => String(label || '').replace(/ UTC(?:[+-]\d\d:\d\d)?$/, '');
  const day = (label) => label.match(/^\w+, \w+ \d+, /)?.[0];
  const before = new Map((plan?.moves || []).map((m) => [m.key, plain(m.fromLabel)]));
  return result.applied.filter((a) => a.toLabel).map((a) => {
    const from = before.get(a.key) || '';
    const to = plain(a.toLabel);
    return { key: a.key || 'A restricted item', from, to: from && day(from) && day(from) === day(to) ? to.slice(day(to).length) : to };
  });
}

export function moveNotice(result, fields, { listed = false } = {}) {
  const { applied, failed = [], zone } = result;
  const named = (a) => a.key || 'a restricted item';
  const exact = applied.filter((a) => a.kind === 'exact');
  const moved = applied.filter((a) => a.kind !== 'exact');
  const missing = applied.filter((a) => !a.commented && !a.commentUnconfirmed).map(named);
  const unsure = applied.filter((a) => a.commentUnconfirmed).map(named);
  const deferred = failed.filter((a) => a.deferred).map(named);
  const updated = applied.filter((a) => a.jiraUpdated).length;
  return [
    result.outcome,
    !listed && exact.length && `Set an exact time for ${exact.map((a) => `${named(a)} · ${a.toLabel}`).join(', ')} (${zone}).`,
    !listed && moved.length && `Moved ${moved.map((a) => `${named(a)} to ${a.toLabel}`).join(', ')} (${zone}).`,
    updated && `Updated ${fields?.start || 'start'} and ${fields?.end || 'end'} in Jira for ${plural(updated, 'work item')}.`,
    ...failed.filter((a) => !a.deferred).map((a) => `${named(a)} was ${a.unconfirmed ? 'not confirmed' : 'not applied'}. ${a.reason}`),
    deferred.length && `Not applied · ${deferred.join(', ')}.`,
    result.warning,
    missing.length && `Could not comment on ${missing.join(', ')}.`,
    unsure.length && `Jira did not confirm the comment on ${unsure.join(', ')}. Check before adding it again.`,
    applied.length && !missing.length && !unsure.length && 'Each moved work item has a comment explaining why.',
  ].filter(Boolean).join(' ');
}
