// Both boundaries are inclusive. The end of work includes rollback.
export const OVERDUE_LOOKBACK_MS = 30 * 86400000;
export const OVERDUE_AHEAD_MS = 72 * 3600000;

// The schedule drops rows after 14 days. For older open work we only
// need the latest warning expiry per map item, never an issue or a count.
// Positions keep the receipt bounded even with long, repeated item names.
export function overdueIndex(topology, entries = [], now = Date.now()) {
  const positions = new Map(topology.cis.map(({ id }, i) => [id, i]));
  const through = new Map();
  const keep = (i, until) => {
    if (i != null && until >= now && until > (through.get(i) ?? 0)) through.set(i, until);
  };
  const merge = (rows) => { for (const [i, until] of rows) keep(i, until); };
  merge(entries);
  return {
    merge,
    add(cis, end, bufferMin = 30) {
      const until = end + bufferMin * 60000 + OVERDUE_LOOKBACK_MS;
      for (const id of cis) keep(positions.get(id), until);
    },
    entries: () => [...through].sort(([a], [b]) => a - b),
  };
}

export function rebindOverdue(entries, before, after) {
  const positions = new Map(after.cis.map(({ id }, i) => [id, i]));
  return entries.flatMap(([i, until]) => {
    const position = positions.get(before.cis[i]?.id);
    return position == null ? [] : [[position, until]];
  });
}

export function overdueEntries(settings) {
  return [...(settings.manualOverdue || []), ...(settings.source?.lastSync?.overdueThrough || [])];
}
