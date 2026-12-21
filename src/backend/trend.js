import { localParts, pad, safeZone } from './time.js';

const STORED_DAYS = 60;
const DISPLAY_DAYS = 14;
const label = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
});

// Capture the site's calendar day at observation time. A later time zone
// change must not shift earlier points into another day. Only copy the
// three site totals, never service names, issue keys or the pricing notes.
export function trendPoint(totals, tz, now = Date.now()) {
  const { y, mo, d } = localParts(now, safeZone(tz));
  const day = `${y}-${pad(mo)}-${pad(d)}`;
  return { day, outages: totals.collisions, noSpare: totals.exposures, costAtRisk: totals.costAtRisk };
}

// Use the last observation on each day, including a fresh zero after
// Apply. Missing observations must not turn into days without risk.
function daily(points) {
  const days = new Map();
  for (const p of points) {
    if (!p || !/^\d{4}-\d\d-\d\d$/.test(p.day)) continue;
    const { day, outages, noSpare, costAtRisk } = p;
    if (![outages, noSpare, costAtRisk].every((v) => Number.isFinite(v) && v >= 0)) continue;
    const date = Date.parse(day);
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== day) continue;
    days.set(day, { day, outages, noSpare, costAtRisk });
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export function upsertTrend(points = [], point) {
  return daily([...points, point]).slice(-STORED_DAYS);
}

export function boardTrend(points = []) {
  const recent = daily(points).slice(-DISPLAY_DAYS);
  if (recent.length < 2) return [];
  return recent.map(({ day, outages, noSpare, costAtRisk }) => ({
    day: label.format(Date.parse(day)), outages, noSpare, costAtRisk,
  }));
}
