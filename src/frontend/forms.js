// Plain UI helpers shared by the board, setup and offline screen tests.
import { fmt, parseTime, zoneLabel } from '../backend/time.js';

export function reloadEditors(previous, next, keepDrafts) {
  return !keepDrafts || !previous || previous.seeded !== next.seeded || previous.tz !== next.tz;
}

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
  return report.partial || report.countsUnavailable ? 'warning' : 'success';
}

export function syncLine(r) {
  if (!r) return 'First sync in a moment: Jira is still indexing.';
  if (r.errors?.length) return `Last sync failed. ${r.errors[0]} The schedule may be out of date.`;
  if (r.countsUnavailable) return 'Jira could not verify the sync counts. Sync again.';
  const sk = r.skipped || {};
  const skipped = [
    sk.noDates && `${plural(sk.noDates, 'work item')} without planned dates`,
    sk.badDates && `${sk.badDates} with invalid dates`,
    sk.declined && `${sk.declined} cancelled or turned down`,
    sk.past && `${sk.past} ended more than 14 days ago`,
    sk.overCap && `${sk.overCap} over the limit`,
  ].filter(Boolean);
  return [
    r.partial ? 'Sync incomplete.' : `Synced ${ago(r.at)}.`,
    `The search found ${plural(r.matched, 'visible work item')}. ${plural(r.tracked, 'change')} on the schedule.`,
    skipped.length && `Left out · ${skipped.join(', ')}.`,
    r.unknownCount && `${plural(r.unknownCount, 'work item')} with items outside the map.`,
    sk.overCap ? 'Narrow the Jira search.' : r.continuing && 'The next refresh will continue the search.',
  ].filter(Boolean).join(' ');
}

export function previewLine(preview) {
  const { count, hiddenCount, partial, overCap } = preview;
  return [
    `${partial ? 'At least ' : ''}${plural(count, 'visible match', 'visible matches')}.`,
    hiddenCount && `${plural(hiddenCount, 'match', 'matches')} hidden from you. Only scheduled hidden matches appear on the board, with times and risks but no names.`,
    (partial || overCap) && 'Narrow the search to check the full schedule.',
  ].filter(Boolean).join(' ');
}

function unusedId(prefix, rows) {
  const used = new Set(rows.map((r) => r.id));
  let n = 1;
  while (used.has(prefix + n)) n++;
  return prefix + n;
}
export const newRule = (rows) => ({ id: unusedId('r-', rows), name: 'Maintenance window', weekday: 6, start: '00:00', end: '06:00' });
export const newFreeze = (rows) => ({ id: unusedId('f-', rows), name: 'Change freeze', startDate: '', startTime: '08:00', endDate: '', endTime: '20:00' });

export function acceptSave(result, onSaved, setError) {
  if (result?.committed === false) {
    setError(result.jiraError || result.viewError || 'Could not save this change. Check it again.');
    return;
  }
  onSaved(result);
}

export function moveNotice(result, fields) {
  const { applied, failed = [], zone } = result;
  const named = (a) => a.key || 'a restricted item';
  const missing = applied.filter((a) => !a.commented && !a.commentUnconfirmed).map(named);
  const unsure = applied.filter((a) => a.commentUnconfirmed).map(named);
  const deferred = failed.filter((a) => a.deferred).map(named);
  const updated = applied.filter((a) => a.jiraUpdated).length;
  return [
    result.outcome,
    applied.length && `Moved ${applied.map((a) => `${named(a)} to ${a.toLabel}`).join(', ')} (${zone}).`,
    updated && `Updated ${fields?.start || 'start'} and ${fields?.end || 'end'} in Jira for ${plural(updated, 'work item')}.`,
    ...failed.filter((a) => !a.deferred).map((a) => `${named(a)} was ${a.unconfirmed ? 'not confirmed' : 'not applied'}. ${a.reason}`),
    deferred.length && `Not applied · ${deferred.join(', ')}.`,
    result.warning,
    missing.length && `Could not comment on ${missing.join(', ')}.`,
    unsure.length && `Jira did not confirm the comment on ${unsure.join(', ')}. Check before adding it again.`,
    applied.length && !missing.length && !unsure.length && 'Each moved work item has a comment explaining why.',
  ].filter(Boolean).join(' ');
}
