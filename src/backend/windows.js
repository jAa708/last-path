// Recurrences are local calendar dates. Adding 24 hours to an instant would move
// the window by an hour on a clock change. Freezes, by contrast, are absolute.
import { localParts, safeZone, zonedToUtc } from './time.js';

const DAY = 86400000;
export const defaultRules = () => [
  { id: 'w-sat', name: 'Saturday night window', weekday: 6, start: '00:00', end: '06:00' },
  { id: 'w-sun', name: 'Sunday night window', weekday: 0, start: '00:00', end: '06:00' },
];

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
      } else if (!validDate(start) || !validDate(end) || end <= start || end > now + 400 * DAY) {
        errors.push(`${at} must end after it starts and within 400 days.`);
      }
      return { id, name: typeof name === 'string' ? name.trim() : '', start, end, ...(rule ? { weekday } : {}) };
    });
  }
  return { windowRules: check(rules, 14, 'rule', true), freezes: check(freezes, 20, 'freeze', false), errors };
}

export function materialize({ windowRules = [], freezes = [], tz }, now = Date.now()) {
  const zone = safeZone(tz);
  const { y, mo, d, h, mi } = localParts(now, zone);
  const today = Date.UTC(y, mo - 1, d);
  const local = (day, time) => {
    const [hh, mm] = time.split(':').map(Number);
    return zonedToUtc(y, mo, d + day, hh, mm, zone);
  };
  const horizon = zonedToUtc(y, mo, d + 28, h, mi, zone) + now % 60000;
  const upcoming = freezes.filter((f) => f.start < horizon && f.end > now).map((f) => ({ ...f, type: 'freeze' }));
  // Include the remainder of an open overnight window, and the full last
  // occurrence even when its end is on the far side of the horizon.
  for (let day = -1; day <= 28; day++) {
    const weekday = new Date(today + day * DAY).getUTCDay();
    for (const rule of windowRules) {
      if (rule.weekday !== weekday) continue;
      const start = local(day, rule.start);
      const end = local(day + Number(rule.end <= rule.start), rule.end);
      if (start >= horizon || end <= now || end <= start) continue;
      upcoming.push({ id: `${rule.id}@${start}`, name: rule.name, type: 'maintenance', start, end });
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
export function schedulingWindows({ settings, windows }) {
  if (settings.seeded || !settings.freezes?.length) return windows;
  return [...windows.filter((w) => w.type !== 'freeze'), ...settings.freezes.map((f) => ({ ...f, type: 'freeze' }))];
}
