// Recurrences are local calendar dates. Adding 24 hours to an instant would move
// the window by an hour on a clock change. Freezes, by contrast, are absolute.
import { localParts, range, safeZone, tzOffsetMs, zonedToUtc } from './time.js';

const DAY = 86400000;
export const defaultRules = () => [
  { id: 'w-sat', name: 'Saturday night window', weekday: 6, start: '00:00', end: '06:00' },
  { id: 'w-sun', name: 'Sunday night window', weekday: 0, start: '00:00', end: '06:00' },
];

// A time-zone edit also changes windowsVersion. Only an explicit save of
// the rules confirms the defaults. Older custom rules are not defaults.
export function usingDefaults(settings) {
  const rules = settings.windowRules;
  const defaults = defaultRules();
  return !settings.seeded && !settings.windowsConfirmed &&
    (settings.autoWindows === true || (rules?.length === defaults.length && defaults.every((d) =>
      rules.some((rule) => Object.keys(d).every((key) => d[key] === rule[key])))));
}

export function validateWindows({ rules, freezes }, now = Date.now()) {
  const errors = [];
  const ids = new Set();
  const clock = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  const validDate = (n) => Number.isSafeInteger(n) && Number.isFinite(new Date(n).getTime());
  function check(rows, max, label, rule) {
    if (!Array.isArray(rows) || rows.length > max) {
      errors.push(`Provide a list of at most ${max} ${label}s.`);
      return [];
    }
    return rows.map((row, index) => {
      const { id, name, weekday, start, end } = row || {};
      const at = `${rule ? 'Weekly window' : 'Freeze'} ${index + 1}`;
      if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id) || id === 'other') {
        errors.push(`${at} duplicates another row. Remove it and add it again.`);
      }
      ids.add(id);
      if (typeof name !== 'string' || !name.trim() || name.length > 60) errors.push(`${at} needs a name of 1–60 characters.`);
      if (rule) {
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) errors.push(`${at} needs a day of the week.`);
        if (!clock(start) || !clock(end)) errors.push(`${at} needs local times in HH:MM format.`);
        else if (start === end) errors.push(`${at} needs different start and end times.`);
      } else if (!validDate(start) || !validDate(end) || end <= start || end > now + 400 * DAY) {
        errors.push(`${at} must end after it starts and within 400 days.`);
      }
      return { id, name: typeof name === 'string' ? name.trim() : '', start, end, ...(rule ? { weekday } : {}) };
    });
  }
  return { windowRules: check(rules, 14, 'rule', true), freezes: check(freezes, 20, 'freeze', false), errors };
}

// Intersect a local rule with each interval of constant UTC offset. On
// a spring jump the skipped minutes do not exist. On a fold both copies
// of a matching minute are allowed, but the intervening nonmatching
// minutes are never opened. A job can cross adjacent pieces of a window.
function offsetPeriods(from, to, zone) {
  if (zone === 'UTC') return [{ from, to, offset: 0 }];
  const periods = [];
  const step = 6 * 3600000;
  let offset = tzOffsetMs(from, zone);
  for (let at = from; at < to; at += step) {
    let high = Math.min(at + step, to);
    const next = tzOffsetMs(high, zone);
    if (next === offset) continue;
    let low = at;
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      if (tzOffsetMs(mid, zone) === offset) low = mid;
      else high = mid;
    }
    periods.push({ from, to: high, offset });
    from = high;
    offset = next;
  }
  periods.push({ from, to, offset });
  return periods;
}

export function materialize({ windowRules = [], freezes = [], tz }, now = Date.now()) {
  const zone = safeZone(tz);
  const { y, mo, d, h, mi } = localParts(now, zone);
  const today = Date.UTC(y, mo - 1, d);
  const periods = offsetPeriods(today - 2 * DAY, today + 31 * DAY, zone);
  const wall = (day, time) => {
    const [hh, mm] = time.split(':').map(Number);
    return Date.UTC(y, mo - 1, d + day, hh, mm);
  };
  const horizon = zonedToUtc(y, mo, d + 28, h, mi, zone) + now % 60000;
  const upcoming = freezes.filter((f) => f.start < horizon && f.end > now).map((f) => ({ ...f, type: 'freeze' }));
  // Include the remainder of an open overnight window, and the full last
  // occurrence even when its end is on the far side of the horizon.
  for (let day = -1; day <= 28; day++) {
    const weekday = new Date(today + day * DAY).getUTCDay();
    for (const rule of windowRules) {
      if (rule.weekday !== weekday || rule.start === rule.end) continue;
      const a = wall(day, rule.start);
      const b = wall(day + Number(rule.end < rule.start), rule.end);
      const runs = [];
      for (const p of periods) {
        const start = Math.max(a - p.offset, p.from);
        const end = Math.min(b - p.offset, p.to);
        if (start >= end) continue;
        if (runs.at(-1)?.end === start) runs.at(-1).end = end;
        else runs.push({ start, end });
      }
      for (const { start, end } of runs) {
        if (start >= horizon || end <= now) continue;
        upcoming.push({ id: `${rule.id}@${start}`, name: rule.name, type: 'maintenance', start, end });
      }
    }
  }
  return upcoming.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
}

// Old imports used an autoWindows flag. Promote them on their first refresh.
// An explicit empty rule list stays empty, including across later map imports.
export function projectWindows(state) {
  const { settings: s } = state;
  if (s.seeded || s.pendingDemo || s.removal || s.resetting || (!s.windowRules && !s.autoWindows)) return state;
  const settings = { ...s, windowRules: s.windowRules ?? defaultRules(), freezes: s.freezes ?? [] };
  delete settings.autoWindows;
  delete settings.saturday;
  const windows = materialize(settings);
  if (!s.autoWindows && JSON.stringify(windows) === JSON.stringify(state.windows)) return state;
  return { ...state, settings, windows };
}

// The last overnight opening can extend beyond the four-week display
// horizon. A later freeze still constrains that opening, and what-if can
// also ask about dates outside the board. Never borrow real-site freezes
// for the demo.
export function schedulingWindows({ settings, windows }, at) {
  if (settings.seeded) return windows;
  // The board displays four weeks from today. What-if can ask about any
  // date, including the second day of a window that started overnight.
  if (Number.isFinite(at) && settings.windowRules) windows = materialize(settings, at);
  if (!settings.freezes?.length) return windows;
  return [...windows.filter((w) => w.type !== 'freeze'), ...settings.freezes.map((f) => ({ ...f, type: 'freeze' }))];
}

// Bookings are half open. Finishing rollback at the exact end of the
// maintenance window or start of a freeze is allowed. Check each rule on
// its own, even if the next maintenance window starts at the same instant.
export function windowFit(start, through, windows) {
  const freeze = windows.find((w) => w.type === 'freeze' && start < w.end && w.start < through);
  const opening = windows.find((w) => w.type !== 'freeze' && start >= w.start && through <= w.end);
  return { freeze, opening };
}

export function bookingWindow(state, change) {
  const { start, end, bufferMin = state.settings.bufferMin ?? 30 } = change;
  const through = end + bufferMin * 60000;
  const { freeze, opening } = windowFit(start, through, schedulingWindows(state, start));
  const tz = safeZone(state.settings.tz);
  const times = (a, b) => range(a, b, tz, { exact: true, showUtc: true });
  const notes = [];
  if (freeze) notes.push(`In a freeze. The work or its rollback overlaps ${freeze.name} (${times(freeze.start, freeze.end)}).`);
  if (!opening) {
    notes.push(`The work or its rollback is outside every maintenance window. Work runs ${times(start, end)}.`);
    if (through > end) notes.push(`Rollback runs ${times(end, through)}.`);
  }
  return { windowFit: !!opening && !freeze, window: opening?.name, freeze: freeze?.name, windowWarning: notes.join(' ') };
}
