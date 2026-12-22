// One wall-clock parser for the sidebar, Rovo and MCP. No implicit machine time zone.
const MIN = 60_000;
const DAY = 1440 * MIN;
export const pad = (n) => String(n).padStart(2, '0');
export const plural = (n, singular, many = `${singular}s`) => `${n} ${n === 1 ? singular : many}`;
const dates = new Map();
function formatter(tz, kind = 'parts') {
  const key = `${tz}/${kind}`;
  if (!dates.has(key)) {
    if (dates.size >= 48) dates.clear();
    const detail = {
      parts: { year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', second: '2-digit' },
      date: { weekday: 'short', month: 'short', day: 'numeric' },
      time: {},
    }[kind];
    dates.set(key, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', ...detail,
    }));
  }
  return dates.get(key);
}
export function safeZone(tz) {
  if (!tz || typeof tz !== 'string') return 'UTC';
  try { formatter(tz); return tz; } catch (e) { return 'UTC'; }
}
// A board asks for the same few instants thousands of times, and Intl is slow.
const parts = new Map();
export function localParts(ms, tz) {
  const key = `${tz}/${+ms}`;
  const known = parts.get(key);
  if (known) return known;
  const p = Object.fromEntries(formatter(tz).formatToParts(ms).map((x) => [x.type, x.value]));
  const found = Object.freeze({ y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: p.weekday, sec: +p.second });
  if (parts.size >= 5000) parts.clear();
  parts.set(key, found);
  return found;
}
export function tzOffsetMs(ms, tz) {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.sec) - Math.floor(ms / 1000) * 1000;
}
export function offsetLabel(ms, tz) {
  const minutes = Math.round(tzOffsetMs(ms, tz) / MIN);
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
export function zoneLabel(tz, ms = Date.now()) {
  return tz === 'UTC' ? 'UTC' : `UTC${offsetLabel(ms, tz)}`;
}
function validWall(y, mo, d, h, mi) {
  return [y, mo, d, h, mi].every(Number.isInteger) && y >= 1000 && y <= 9999 && mo >= 1 && mo <= 12
    && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() && h >= 0 && h < 24 && mi >= 0 && mi < 60;
}
// Try the offsets on both sides of the date and round-trip each candidate. This handles half-hour changes too.
function wallInstants(wall, tz) {
  const offsets = new Set([wall - DAY, wall, wall + DAY].map((t) => tzOffsetMs(t, tz)));
  return [...offsets].map((off) => wall - off).filter((t) => t + tzOffsetMs(t, tz) === wall).sort((a, b) => a - b);
}
// Automatic demo dates use the earlier instant on a fold and advance by the gap on a skipped clock time.
export function zonedToUtc(y, mo, d, h, mi, tz) {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  return wallInstants(wall, tz)[0] ?? (wall - tzOffsetMs(wall - DAY, tz));
}
export function localToUtc(y, mo, d, h, mi, tz) {
  if (!validWall(y, mo, d, h, mi)) return NaN;
  const hits = wallInstants(Date.UTC(y, mo - 1, d, h, mi), tz);
  return hits.length === 1 ? hits[0] : NaN;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAYS = [
  'sun sunday domingo dimanche sonntag',
  'mon monday lunes segunda segunda-feira lundi montag',
  'tue tuesday martes terca terca-feira mardi dienstag',
  'wed wednesday miercoles quarta quarta-feira mercredi mittwoch',
  'thu thursday jueves quinta quinta-feira jeudi donnerstag',
  'fri friday viernes sexta sexta-feira vendredi freitag',
  'sat saturday sabado samedi samstag sonnabend',
].flatMap((names, i) => names.split(' ').map((name) => [name, i]));
const dayIndex = new Map(WEEKDAYS);
const WEEKDAY = new RegExp(`\\b(?:${[...dayIndex.keys()].sort((a, b) => b.length - a.length).join('|')})\\b`);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const CLOCK = /\b(\d{1,2})(?:[:.](\d{2})\s*([ap]\.?m\.?)?|\s*([ap]\.?m\.?))(?=$|[\s,])/;
// "Tonight", "tomorrow" and "today" are relative to the real clock, even with
// the demo loaded. "Tonight 01:30" is the coming small hours, and work that
// late belongs to the night that starts today.
const RELATIVE = /\b(?:(today|tonight|tomorrow)(?: (morning|afternoon|evening|night))?|this (morning|afternoon|evening))\b/;
function relativeDay(match, h, tz) {
  const p = localParts(Date.now(), tz);
  const night = match[1] === 'tonight' || match[2] === 'night';
  const add = (match[1] === 'tomorrow' ? 1 : 0) + (night && h < 6 && p.h >= 6 ? 1 : 0);
  const base = new Date(Date.UTC(p.y, p.mo - 1, p.d + add));
  return [base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate()];
}
function humanTime(s, clock, settings, tz) {
  const ap = clock?.[3] || clock?.[4];
  let h = Number(clock?.[1] ?? 0);
  const mi = Number(clock?.[2] ?? 0);
  if (ap) {
    if (h < 1 || h > 12) return null;
    h = h % 12 + (ap[0] === 'p' ? 12 : 0);
  }
  let rest = (clock ? s.replace(clock[0], ' ') : s).normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/\bat\b|,/g, ' ').trim().replace(/\s+/g, ' ');
  const relative = rest.match(RELATIVE);
  // Anything else left over ("tomorrow or Sunday") stays unread, never guessed.
  if (relative) return relative[0] === rest
    ? { fields: [...relativeDay(relative, h, tz), h, mi], bareDay: !!relative[1] && !relative[2] } : null;
  const next = /\bnext\b/.test(rest);
  rest = rest.replace(/\b(?:on|this|coming|next)\b/g, ' ');
  const day = rest.match(WEEKDAY);
  const want = day ? dayIndex.get(day[0]) : -1;
  if (day) rest = rest.replace(day[0], ' ');
  rest = rest.trim().replace(/\s+/g, ' ');
  const now = Date.now();
  const p = localParts(settings.saturday || now, tz);
  const anchor = Date.UTC(p.y, p.mo - 1, p.d);
  if (day && (!rest || (!clock && /^(?:morning|afternoon|evening|night)$/.test(rest)))) {
    // Explicit "next" with today's name uses the real local day, even in the demo.
    const today = next ? localParts(now, tz) : null;
    const nextWeek = today?.wd.toLowerCase() === DAYS[want];
    const base = nextWeek ? new Date(Date.UTC(today.y, today.mo - 1, today.d + 7))
      : new Date(anchor + (want - new Date(anchor).getUTCDay() + 7) % 7 * DAY);
    // Outside the demo, a weekday time already past today rolls forward.
    // Advance the calendar so the requested wall time survives a clock change.
    if (clock && !settings.saturday && base.getTime() === anchor &&
        localToUtc(p.y, p.mo, p.d, h, mi, tz) < now) base.setUTCDate(base.getUTCDate() + 7);
    return { fields: [base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), h, mi], bareDay: !rest };
  }
  const date = rest.match(/^(?:(\d{1,2}) ([a-z]+)|([a-z]+) (\d{1,2}))(?: (\d{4}))?$/);
  if (!date) return null;
  const month = date[2] || date[3];
  if (!/^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/.test(month)) return null;
  const mo = MONTHS.indexOf(month.slice(0, 3)) + 1;
  const d = +(date[1] || date[4]);
  // A date without a year denotes the closest occurrence to the demo week (or today), including New Year.
  const distance = (y) => Math.abs(Date.UTC(y, mo - 1, d) - anchor);
  const y = date[5] ? +date[5] : [p.y, p.y + 1, p.y - 1].sort((a, b) => distance(a) - distance(b))[0];
  if (day && new Date(Date.UTC(y, mo - 1, d)).getUTCDay() !== want) return null;
  return { fields: [y, mo, d, h, mi], explicitDate: !!date[5] };
}

export function parseTime(raw, settings = {}) {
  const tz = safeZone(settings.tz);
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  // The next whole minute, so a check for "now" is never already in the past.
  if (/^(?:right )?now$/.test(s)) return { ms: Math.floor(Date.now() / MIN) * MIN + MIN };
  const elapsed = s.match(/^in (\d+) (minute|hour|day)s?$/);
  if (elapsed) {
    const units = { minute: MIN, hour: 60 * MIN, day: DAY };
    const ms = Date.now() + Number(elapsed[1]) * units[elapsed[2]];
    return { ms: Number.isFinite(new Date(ms).getTime()) ? ms : NaN };
  }
  const iso = s.match(/^(\d{4})-(\d\d)-(\d\d)(?:[ t](\d{1,2}):(\d\d)(?::(\d\d)(?:\.(\d+))?)?\s*(z|[+-]\d\d:?\d\d)?)?$/);
  const clock = iso ? iso[4] : s.match(CLOCK);
  const { fields, explicitDate = false, bareDay = false } = iso ? { fields: iso.slice(1, 6).map((field) => Number(field ?? 0)), explicitDate: true }
    : humanTime(s, clock, settings, tz) || {};
  if (!fields || !validWall(...fields) || +(iso?.[6] || 0) > 59) return { ms: NaN };
  if (!clock) return { ms: NaN, missingClock: true, ...(bareDay && { bareDay }) };
  const [y, mo, d, h, mi] = fields;
  const wall = Date.UTC(y, mo - 1, d, h, mi, +(iso?.[6] || 0), Number((iso?.[7] || '').padEnd(3, '0').slice(0, 3)));
  const offset = iso?.[8];
  if (offset) {
    if (offset === 'z') return { ms: wall, explicitDate };
    const hours = +offset.slice(1, 3);
    const mins = +offset.slice(-2);
    if (hours > 23 || mins > 59) return { ms: NaN };
    return { ms: wall - (offset[0] === '+' ? 1 : -1) * (hours * 60 + mins) * MIN, explicitDate };
  }
  const hits = wallInstants(wall, tz);
  return { ms: hits.length === 1 ? hits[0] : NaN, explicitDate, offsets: hits.map((ms) => offsetLabel(ms, tz)) };
}
export const parseWhen = (raw, settings) => parseTime(raw, settings).ms;

export function fmt(ms, tz = 'UTC') {
  try { return formatter(tz, 'date').format(ms); } catch (e) { return 'invalid date'; }
}
export function fmtTime(ms, tz = 'UTC') {
  try { return formatter(tz, 'time').format(ms); } catch (e) { return '--:--'; }
}
// A release may fall between whole minutes. Dropping its seconds could
// put the displayed suggestion back inside a freeze or a collision.
function seconds(ms) {
  if (ms % MIN === 0) return '';
  const t = new Date(ms);
  const fraction = t.getUTCMilliseconds();
  return ':' + pad(t.getUTCSeconds()) + (fraction ? '.' + String(fraction).padStart(3, '0') : '');
}
export function offsetInstant(ms, tz) {
  const { y, mo, d, h, mi } = localParts(ms, tz);
  return `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}${seconds(ms)}${offsetLabel(ms, tz)}`;
}
export function range(a, b, tz, { showUtc = false, exact = false } = {}) {
  const from = zoneLabel(tz, a);
  const to = zoneLabel(tz, b);
  const end = localDayDiff(a, b, tz) ? fmt(b, tz) : fmtTime(b, tz);
  const startText = fmt(a, tz) + (exact ? seconds(a) : '');
  const endText = end + (exact ? seconds(b) : '');
  return `${startText}${from !== to ? ' ' + from : ''} – ${endText}${tz === 'UTC' && !showUtc ? '' : ' ' + to}`;
}
export function jobTime({ start, end, rollbackEnd }, tz) {
  const [a, b, through] = [start, end, rollbackEnd].map(Date.parse);
  const until = localDayDiff(a, through, tz) ? fmt(through, tz) : fmtTime(through, tz);
  const offset = zoneLabel(tz, through);
  const suffix = zoneLabel(tz, b) === offset ? '' : ' ' + offset;
  return `${range(a, b, tz, { exact: true })}, rollback until ${until}${seconds(through)}${suffix}`;
}

// Free text (for example, a Jira summary or a requested scope) can also
// contain a timestamp. Never guess a site zone when a check was refused.
export function localProse(text, tz) {
  return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/gi, (raw) => {
    if (!tz) return 'the supplied timestamp';
    const ms = parseWhen(raw, { tz });
    return Number.isFinite(ms) ? `${fmt(ms, tz)}${seconds(ms)} ${zoneLabel(tz, ms)}` : 'invalid timestamp';
  });
}
export const rangesText = (intervals, tz) => intervals.map(([a, b]) => range(a, b, tz)).join(' and ');

// Whole local days from the date of `a` to the date of `b`.
export function localDayDiff(a, b, tz) {
  const p = localParts(a, tz);
  const q = localParts(b, tz);
  return Math.round((Date.UTC(q.y, q.mo - 1, q.d) - Date.UTC(p.y, p.mo - 1, p.d)) / DAY);
}
// Same wall-clock time, `days` later (keeps 01:30 at 01:30 across a daylight saving change).
export function shiftLocal(ms, days, tz) {
  const p = localParts(ms, tz);
  const base = new Date(Date.UTC(p.y, p.mo - 1, p.d + days));
  return zonedToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), p.h, p.mi, tz);
}

// Next Saturday 00:00 in `tz`, at least two days ahead so the whole demo week is in the future.
export function nextSaturday(nowMs, tz) {
  const zone = safeZone(tz);
  const p = localParts(nowMs, zone);
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.wd);
  let add = (6 - dow + 7) % 7;
  if (add < 2) add += 7;
  const base = new Date(Date.UTC(p.y, p.mo - 1, p.d + add));
  const sat = { y: base.getUTCFullYear(), mo: base.getUTCMonth() + 1, d: base.getUTCDate() };
  return { ms: zonedToUtc(sat.y, sat.mo, sat.d, 0, 0, zone), date: sat, tz: zone };
}
// localAt(day, hour) for the demo builder: local wall-clock time on Saturday + day.
export function localAtFor(sat, tz) {
  return (day, hour) => {
    const base = new Date(Date.UTC(sat.y, sat.mo - 1, sat.d + day));
    const h = Math.floor(hour);
    const mi = Math.round((hour - h) * 60);
    return zonedToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), h, mi, tz);
  };
}
export const satOf = (ms, tz) => { const p = localParts(ms, tz); return { ms, date: { y: p.y, mo: p.mo, d: p.d } }; };

