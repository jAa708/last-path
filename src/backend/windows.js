// Recurrences are local calendar dates. Adding 24 hours to an instant would move
// the window by an hour on a clock change. Freezes, by contrast, are absolute.
import { fmt, localParts, range, safeZone, tzOffsetMs, zoneLabel, zonedToUtc } from './time.js';

const DAY = 86400000;
const DISPLAY_DAYS = 28;
// Three months plus room for weekday alignment. Even if a clock jump
// erases one short opening, the search can reach two more dates.
const MONTHLY_SEARCH_DAYS = 100;
export const windowRepeats = [
  { value: 'weekly', label: 'Every' },
  { value: 'first', label: 'First' },
  { value: 'second', label: 'Second' },
  { value: 'third', label: 'Third' },
  { value: 'fourth', label: 'Fourth' },
  { value: 'last', label: 'Last' },
];
const ordinals = new Map([['first', 1], ['second', 2], ['third', 3], ['fourth', 4]]);
const repeatOf = ({ repeat }) => repeat === undefined ? 'weekly' : repeat;
const hasMonthly = (rules) => rules.some((r) => repeatOf(r) !== 'weekly');
const validClock = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const validName = (name) => typeof name === 'string' && !!name.trim() && name.length <= 60;

function scheduleProblem(rule) {
  const { weekday, start, end } = rule;
  if (!windowRepeats.some(({ value }) => value === repeatOf(rule))) return 'needs a choice for how often it repeats.';
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return 'needs a day of the week.';
  if (!validClock(start) || !validClock(end)) return 'needs times in 24-hour format, like 22:00.';
  if (start === end) return 'needs different start and end times.';
  return '';
}

export const windowRuleProblem = (rule) =>
  !validName(rule.name) ? 'needs a name of 1–60 characters.' : scheduleProblem(rule);
export const defaultRules = () => [
  { id: 'w-sat', name: 'Saturday window', weekday: 6, start: '00:00', end: '06:00' },
  { id: 'w-sun', name: 'Sunday window', weekday: 0, start: '00:00', end: '06:00' },
];

// A time-zone edit also changes windowsVersion. Only an explicit save of
// the rules confirms the defaults. Older custom rules are not defaults.
export function usingDefaults(settings) {
  const rules = settings.windowRules;
  const defaults = defaultRules();
  return !settings.seeded && !settings.windowsConfirmed &&
    (settings.autoWindows === true || (rules?.length === defaults.length && defaults.every(({ id, name, weekday, start, end }) =>
      rules.some((rule) => repeatOf(rule) === 'weekly' && id === rule.id && weekday === rule.weekday &&
        start === rule.start && end === rule.end && (name === rule.name || name.replace(' window', ' night window') === rule.name)))));
}

export function validateWindows({ rules, freezes }, now = Date.now()) {
  const errors = [];
  const ids = new Set();
  const validDate = (n) => Number.isSafeInteger(n) && Number.isFinite(new Date(n).getTime());
  function check(rows, max, label, rule) {
    if (!Array.isArray(rows) || rows.length > max) {
      errors.push(`Provide a list of at most ${max} ${label}s.`);
      return [];
    }
    return rows.map((row, index) => {
      const { id, name, weekday, start, end, repeat } = row || {};
      const at = `${rule ? 'Window' : 'Freeze'} ${index + 1}`;
      if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id) || id === 'other') {
        errors.push(`${at} duplicates another row. Remove it and add it again.`);
      }
      ids.add(id);
      if (rule) {
        const problem = windowRuleProblem(row || {});
        if (problem) errors.push(`${at} ${problem}`);
      } else {
        if (!validName(name)) errors.push(`${at} needs a name of 1–60 characters.`);
        if (!validDate(start) || !validDate(end) || end <= start || end > now + 400 * DAY) {
          errors.push(`${at} must end after it starts and within 400 days.`);
        }
      }
      return { id, name: typeof name === 'string' ? name.trim() : '', start, end,
        ...(rule ? { weekday, ...(repeat !== undefined && repeat !== 'weekly' ? { repeat } : {}) } : {}) };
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

function searchDays(rules = []) {
  return hasMonthly(rules) ? MONTHLY_SEARCH_DAYS : DISPLAY_DAYS;
}

function localHorizon(now, zone, days) {
  const { y, mo, d, h, mi } = localParts(now, zone);
  return zonedToUtc(y, mo, d + days, h, mi, zone) + now % 60000;
}

function matchesDay(rule, date) {
  if (rule.weekday !== date.getUTCDay()) return false;
  const repeat = repeatOf(rule);
  if (repeat === 'weekly') return true;
  const day = date.getUTCDate();
  if (repeat === 'last') return new Date(+date + 7 * DAY).getUTCMonth() !== date.getUTCMonth();
  return Math.ceil(day / 7) === ordinals.get(repeat);
}

// Group each local date's runs so a split during a clock fold still
// counts as one date in the preview. For scheduling the runs stay separate.
function* ruleDates(rules, zone, now, days, horizon, onlyNew = false) {
  if (!rules.length) return;
  const { y, mo, d } = localParts(now, zone);
  const today = Date.UTC(y, mo - 1, d);
  const periods = offsetPeriods(today - 2 * DAY, today + (days + 3) * DAY, zone);
  const wall = (date, time) => {
    const [hours, minutes] = time.split(':').map(Number);
    return date + (hours * 60 + minutes) * 60000;
  };
  // The window that opened yesterday may be open after midnight today.
  for (let day = -1; day <= days; day++) {
    const date = new Date(today + day * DAY);
    for (const rule of rules) {
      if (!matchesDay(rule, date) || rule.start === rule.end) continue;
      const a = wall(+date, rule.start);
      const b = wall(+date + (rule.end < rule.start ? DAY : 0), rule.end);
      const runs = [];
      for (const p of periods) {
        const start = Math.max(a - p.offset, p.from);
        const end = Math.min(b - p.offset, p.to);
        if (start >= end) continue;
        if (runs.at(-1)?.end === start) runs.at(-1).end = end;
        else runs.push({ start, end });
      }
      if (onlyNew && runs.length && runs[0].start < now) continue;
      const upcoming = runs.filter(({ start, end }) => start < horizon && end > now);
      if (upcoming.length) yield { rule, upcoming };
    }
  }
}

export function materialize({ windowRules = [], freezes = [], tz }, now = Date.now(), { days = searchDays(windowRules) } = {}) {
  const zone = safeZone(tz);
  const horizon = localHorizon(now, zone, days);
  const upcoming = freezes.filter((f) => f.start < horizon && f.end > now).map((f) => ({ ...f, type: 'freeze' }));
  for (const { rule, upcoming: runs } of ruleDates(windowRules, zone, now, days, horizon)) {
    for (const { start, end } of runs) {
      upcoming.push({ id: `${rule.id}@${start}`, name: rule.name, type: 'maintenance', start, end });
    }
  }
  return upcoming.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
}

export function previewWindows(rules, tz, now = Date.now()) {
  const ready = rules.filter((r) => !scheduleProblem(r));
  const dates = new Map(ready.map((r) => [r.id, []]));
  const zone = safeZone(tz);
  // Leave room for a date whose chosen hours are entirely skipped.
  const days = hasMonthly(ready) ? 135 : DISPLAY_DAYS;
  let remaining = ready.length;
  for (const { rule, upcoming } of ruleDates(ready, zone, now, days, localHorizon(now, zone, days), true)) {
    const list = dates.get(rule.id);
    if (list.length === 3) continue;
    list.push(upcoming);
    if (list.length === 3 && --remaining === 0) break;
  }
  return dates;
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

// Safe-start callers use the same calendar horizon as the board, but can
// ask from a different date. A fit check only needs the opening at its start.
export function schedulingWindows({ settings, windows }, at, { search = true } = {}) {
  if (settings.seeded) return windows;
  if (Number.isFinite(at) && settings.windowRules) {
    const days = search ? searchDays(settings.windowRules) : 1;
    windows = materialize(settings, at, { days });
  }
  // A freeze beyond the display horizon can still close the tail of an
  // overnight opening. What-if also needs the site's other dated freezes.
  if (!settings.freezes?.length) return windows;
  return [...windows.filter((w) => w.type !== 'freeze'), ...settings.freezes.map((f) => ({ ...f, type: 'freeze' }))];
}

export function safeStartHorizon({ settings }, at, windows) {
  const recurring = !settings.seeded && settings.windowRules;
  const horizon = recurring ? localHorizon(at, safeZone(settings.tz), searchDays(recurring)) : at;
  return windows.reduce((end, w) => w.type === 'freeze' ? end : Math.max(end, w.end), horizon);
}

export function noSafeTimeText(state, at, windows) {
  const tz = safeZone(state.settings.tz);
  const until = safeStartHorizon(state, at, windows);
  return `No safe time found through ${fmt(until, tz)} ${zoneLabel(tz, until)}.`;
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
  const { freeze, opening } = windowFit(start, through, schedulingWindows(state, start, { search: false }));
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
