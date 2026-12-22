// The UPDATE card is the user's last chance to see the destination. Compare
// the whole input, not just a key and a clock found somewhere in the text.
import { fmt, fmtTime, localDayDiff, localParts, pad, zoneLabel } from './time.js';

const plain = (s) => s.toLowerCase().replace(/[‐‑‒–—−]/g, '-');
const normalize = (s) => s
  .replace(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|june|july|august|september|october|november|december)\b/g,
    (word) => word.slice(0, 3))
  .replace(/(\d)t(?=\d\d:)/g, '$1 ')
  .replace(/(\d)\s+(?:at|·)\s+(?=\d\d:)/g, '$1 ')
  .replace(/\bto\b/g, '-')
  .replace(/[\s,;|•]+/g, ' ').trim()
  .replace(/ *- */g, '-');

// Generate spellings from the stored instant in the proposal's zone. Never
// infer a date from a weekday or use the server's time zone. If the end or
// a UTC offset is shown it must also agree, including across a clock change.
function labels(ms, zone, timeOnly = false) {
  const stamp = normalize(plain(fmt(ms, zone)));
  const { y, mo, d } = localParts(ms, zone);
  const clock = fmtTime(ms, zone);
  const dates = [stamp, stamp.replace(/^\w+ /, ''), `${y}-${pad(mo)}-${pad(d)} ${clock}`];
  if (timeOnly) dates.push(clock);
  const offset = zoneLabel(zone, ms).toLowerCase();
  return [...dates, ...dates.map((date) => `${date} ${offset}`)];
}

function matchesTarget(target, { to, toLabel }, zone) {
  // A plan cached just before the upgrade only has the printed zone offset.
  if (!zone) {
    const start = toLabel.split(' – ')[0];
    return [toLabel, start, start.replace(/ UTC[+-]\d\d:\d\d$/, '')].some((s) => target === normalize(plain(s)));
  }
  const starts = labels(to.start, zone);
  const ends = labels(to.end, zone, localDayDiff(to.start, to.end, zone) === 0);
  return starts.some((start) => target === start ||
    (target.startsWith(start + '-') && ends.includes(target.slice(start.length + 1))));
}

export const shortMoveTitle = (title) => {
  const clean = String(title || 'Change').replace(/[\p{Cc}\p{Cf}\u2028\u2029·→]+/gu, ' ').replace(/\x60{3,}/g, 'ˋˋˋ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > 58 ? chars.slice(0, 57).join('') + '…' : clean || 'Change';
};

export const confirmationLine = (move) => {
  const times = move.title && move.fromLabel
    ? `${move.key} · ${move.title} · ${move.fromLabel} → ${move.toLabel}`
    : `${move.key} → ${move.toLabel}`;
  return move.sameItem?.length ? `${times} | ${move.sameItem.join(' ')}` : times;
};

function matchesList(raw, moves, zone) {
  const lines = raw.trim().split(/\r?\n/).filter((line) => line.trim());
  if (lines.length !== moves.length) return false;
  const remaining = new Map(moves.map((move) => [move.key.toUpperCase(), move]));
  for (const line of lines) {
    const parts = line.trim().replace(/^[-*]\s+/, '').split(/\s+·\s+/);
    if (parts.length !== 3) return false;
    const [key, title, times] = parts;
    const move = remaining.get(key.toUpperCase());
    const [from, destination, extra] = times.split(/\s+→\s+/);
    const [to, warning] = destination?.split(' | ', 2) || [];
    if (!move?.title || title !== move.title || !to || extra ||
        warning !== move.sameItem?.join(' ') ||
        !matchesTarget(normalize(plain(from)), { to: move.from, toLabel: move.fromLabel }, zone) ||
        !matchesTarget(normalize(plain(to)), move, zone)) return false;
    remaining.delete(key.toUpperCase());
  }
  return !remaining.size;
}

export function matchesConfirmedMoves(raw, moves, zone) {
  if (typeof raw !== 'string' || !moves.length) return false;
  if (/^\s*(?:[-*] )?[a-z][a-z\d_]*-\d+[ \t]+·[^\n]+→/im.test(raw) && raw.split(/\r?\n/).some((line) => line.split(/ +· +/).length === 3)) return matchesList(raw, moves, zone);
  if (moves.some((move) => move.sameItem?.length)) return false;
  // A comma can be part of a date. Split at whole Jira keys instead, keeping
  // UTC-05:00 inside the time. "All" still needs one destination per move.
  const parts = plain(raw).replace(/^[ \t]*[-*][ \t]+(?=[a-z][a-z\d_]*-\d+)/gm, '')
    .split(/\b((?!utc-\d\d:\d\d)[a-z][a-z\d_]*-\d+)\b/);
  if (parts.length !== moves.length * 2 + 1 || !/^(?:all\b)?[ :-]*$/.test(normalize(parts[0]))) return false;
  const remaining = new Map(moves.map((m) => [m.key.toLowerCase(), m]));
  for (let i = 1; i < parts.length; i += 2) {
    const move = remaining.get(parts[i]);
    const target = normalize(parts[i + 1]).replace(/^(?:→|->|=>|:|=|-|@|·) */, '');
    if (!move || !matchesTarget(target, move, zone)) return false;
    remaining.delete(parts[i]);
  }
  return !remaining.size;
}
