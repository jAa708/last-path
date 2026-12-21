'use strict';

// The weekday belongs to the start of the shift. For example, Friday
// 22:00–02:00 includes the first two hours of Saturday. All intervals
// include their start and exclude their end, like the outage sweep.
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const DEFAULT_BUSINESS_HOURS = Object.freeze({
  days: Object.freeze([1, 2, 3, 4, 5]), from: '08:00', to: '18:00',
});
const wallTime = (s) => typeof s === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s);
function validBusinessHours(value) {
  const days = value?.days;
  return Array.isArray(days) && days.length > 0 && days.length <= 7 && new Set(days).size === days.length
    && [...days].every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    && wallTime(value.from) && wallTime(value.to) && value.from !== value.to;
}

// Work forwards from real instants. Converting the local start and end
// back to UTC loses a repeated hour or invents a skipped one. Instead,
// split a UTC day at the offset change and use local arithmetic only
// while the offset is constant. This covers half-hour DST changes too.
// Cache only zone rules, never a site's schedule, across planner trials.
const zones = new Map();
function zoneDays(timeZone) {
  if (zones.has(timeZone)) return zones.get(timeZone);
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset', hour: '2-digit' });
  const offset = (ms) => {
    const label = formatter.formatToParts(ms).find((p) => p.type === 'timeZoneName').value;
    if (label === 'GMT') return 0;
    const [h, m, s = 0] = label.slice(4).split(':').map(Number);
    return (label[3] === '-' ? -1 : 1) * ((60 * h + m) * MINUTE + s * 1000);
  };
  const cache = new Map();
  const dayParts = (day) => {
    if (cache.has(day)) return cache.get(day);
    const end = day + DAY;
    const first = offset(day);
    const last = offset(end - 1);
    let parts;
    if (first === last) parts = [[day, end, first]];
    else {
      let lo = day;
      let hi = end - 1;
      while (hi - lo > 1) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (offset(mid) === first) lo = mid;
        else hi = mid;
      }
      parts = [[day, hi, first], [hi, end, last]];
    }
    if (cache.size >= 2048) cache.clear();
    cache.set(day, parts);
    return parts;
  };
  if (zones.size >= 8) zones.clear();
  zones.set(timeZone, dayParts);
  return dayParts;
}

const wallMs = (time) => (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * MINUTE;
class BusinessClock {
  constructor(hours, timeZone = 'UTC') {
    const { days, from, to } = hours ?? DEFAULT_BUSINESS_HOURS;
    this.days = new Set(days);
    this.from = wallMs(from);
    this.to = wallMs(to) + (from > to ? DAY : 0);
    this.timeZone = timeZone;
  }

  elapsed(start, end, checkBudget) {
    const { days, from, to, timeZone } = this;
    const dayParts = zoneDays(timeZone);
    let total = 0;
    for (let day = Math.floor(start / DAY) * DAY; day < end; day += DAY) {
      checkBudget?.();
      for (const [a, b, offset] of dayParts(day)) {
        const lo = Math.max(start, a) + offset;
        const hi = Math.min(end, b) + offset;
        // Start with the latest possible opening at or before lo. This
        // may be on the previous local date for an overnight shift.
        for (let d = Math.floor((lo - from) / DAY) * DAY; d + from < hi; d += DAY) {
          if (days.has(new Date(d).getUTCDay())) {
            total += Math.max(0, Math.min(hi, d + to) - Math.max(lo, d + from));
          }
        }
      }
    }
    return total;
  }
}

const dollars = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 });
const rate = (n) => `$${dollars.format(n)}/h`;
// Use the actual spans left in a view, including after window clipping.
// A total for several services must never imply one common hourly rate.
function costBasis(events) {
  let first;
  let multiple = false;
  let flat = false;
  let inside = false;
  let outside = false;
  for (const event of events) for (const s of event.services) {
    first ||= s;
    multiple ||= first.id !== s.id;
    if (s.businessMs == null) { flat = true; continue; }
    inside ||= s.businessMs > 0;
    outside ||= s.offHoursMs > 0;
  }
  if (!inside && !outside) return '';
  if (flat) return 'flat and time-of-day rates by service';
  if (inside && outside) return multiple ? 'business and off-hours rates by service'
    : `business hours ${rate(first.costPerHour)}, off-hours ${rate(first.offHoursCostPerHour)}`;
  const period = inside ? 'during business hours' : 'outside business hours';
  return `${period}, ${multiple ? 'rates by service' : rate(inside ? first.costPerHour : first.offHoursCostPerHour)}`;
}

module.exports = { DEFAULT_BUSINESS_HOURS, validBusinessHours, BusinessClock, costBasis };
