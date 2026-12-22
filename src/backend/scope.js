// CAB creation and the read-only actions must interpret the same request the same way.
// An empty input means all windows. Never silently widen an unrecognised or ambiguous scope.
const normalize = (s) => String(s ?? '').trim().toLowerCase().replace(/[’']s\b/g, '').replace(/\s+/g, ' ');
const weekdays = (s) => (s.match(/\b(?:sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)\b/g) || []).map((name) => name.slice(0, 3));
export function resolveScope(windows, scope) {
  const query = normalize(scope);
  if (!query) return null;
  // “this week”, “this week's CAB”, “all windows”, “everything” mean the whole schedule, like an empty scope.
  if (/^(?:(?:for )?this week|all(?: (?:the )?windows)?|everything|the whole schedule|whole schedule|the cab|cab)(?: cab)?$/.test(query)) return null;
  if (/^(?:(?:for )?(?:this |the )?weekend)(?: cab)?$/.test(query)) {
    // Two or more windows cannot be one scope. The full review names the window of every finding.
    const nights = windows.filter((w) => weekdays(normalize(w.name)).some((day) => day === 'sat' || day === 'sun'));
    return nights.length === 1 ? nights[0] : null;
  }
  const exact = windows.filter((w) => normalize(w.id) === query || normalize(w.name) === query);
  if (exact.length === 1) return exact[0];
  const days = weekdays(query);
  const short = query.replace(/\b(this|next|the|cab|for|window)\b/g, ' ').replace(/\s+/g, ' ').trim();
  let matches = windows.filter((w) => short && (' ' + normalize(w.name) + ' ').includes(' ' + short + ' '));
  if (!matches.length && days.length === 1) matches = windows.filter((w) => weekdays(normalize(w.name)).includes(days[0]));
  if (matches.length === 1) return matches[0];
  const options = windows.map((w) => w.name + ' (' + w.id + ')').join(', ') || 'none scheduled';
  throw new Error((matches.length ? 'More than one window matches' : 'No window matches') +
    ' "' + String(scope).slice(0, 70) + '". Available windows include ' + options + '.');
}
