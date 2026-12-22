// No dates at all means the work is not scheduled yet. Last Path checks it on
// the edit that gives it a time. One date, an unreadable date or an end before
// the start means somebody did schedule it, at a time nobody can compare.
export const brokenDates = (parsed) => parsed?.problem === 'badDates' || !!parsed?.partialDates;

// Only this private coverage index crosses Jira search pages. The map has
// at most 2,000 items. Positions in map order bound the stored array even
// when thousands of drafts repeat the same long Assets names.
export function undatedPositions(ids, topology) {
  return topology.cis.flatMap(({ id }, index) => ids.has(id) ? [index] : []);
}

export function hasUndated(settings) {
  const report = settings.source?.lastSync;
  return settings.source?.mode === 'jira' && !!(report?.brokenDates ||
    report?.undatedCis?.length || report?.undatedPending);
}

export function undatedItems(settings, topology) {
  if (!hasUndated(settings)) return [];
  return (settings.source.lastSync.undatedCis || []).map((i) => topology.cis[i]?.id).filter(Boolean);
}
