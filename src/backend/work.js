// Pure rules shared by the Jira reader, the what-if tools and Setup.
// Count distinct listed items, including unmapped ones. Filtering to a single
// service before rounding would understate the size of a patch wave.
const ROLLING = 'last-path-rolling';
const BATCH = 'last-path-batch-';
const DOWNTIME = 'last-path-downtime-';
const families = [BATCH, DOWNTIME];
const lower = (s) => String(s).trim().toLowerCase();
export const unlinkedNote = (ids) => `No service depends on ${ids.join(', ')} in this map. Add the dependency or confirm there is none.`;
// A start that follows another change closely depends on that change finishing on time.
export function handOverNote(next, start) {
  if (!next) return '';
  const gap = Math.round((new Date(start) - new Date(next.endsAt)) / 60000);
  return `Starts ${gap ? `${gap} min after` : 'right when'} the rollback time of ${next.key || 'a change you cannot see'} ends.`;
}

export function noSpareNote(n) {
  if (!Number.isInteger(n)) return '';
  if (!n) return 'No service loses its spare while a single job runs.';
  return `${n === 1 ? '1 service still runs' : n + ' services still run'} with no spare while single jobs run. That is normal for maintenance: have the way back ready.`;
}
export const overlapHelp = 'An overlap warning is two changes that touch the same service at the same time.';
export const reservedPrefix = (prefix) =>
  ['last-path-pinned', 'last-path-moved', ROLLING, ...families].some((word) => word.startsWith(lower(prefix))) ||
  families.some((word) => lower(prefix).startsWith(word));
export const workLabels = (labels) => (Array.isArray(labels) ? labels.map(lower) : [])
  .filter(isWorkLabel).sort();
export function isWorkLabel(value) {
  const label = lower(value);
  return label === ROLLING || families.some((prefix) => label.startsWith(prefix));
}

function batch(raw, n) {
  const match = /^(\d+)(%)?$/.exec(raw);
  if (!match || Number(match[1]) < 1) return;
  if (match[2]) {
    const pct = Number(match[1]);
    if (pct <= 100) return { size: Math.max(1, Math.ceil(pct * n / 100)), pct };
    return;
  }
  // Even an arbitrarily large positive integer unambiguously covers the fleet.
  return { size: Math.min(Number.MAX_SAFE_INTEGER, Number(match[1])) };
}

function describeBatch({ size, pct }, n) {
  const count = pct ? `${pct} % = ${size} of ${n} items` : size === 1 ? 'one item' : `${size} items`;
  if (!n) return 'Batch pending · no listed items';
  if (size > n) return 'All items together (batch covers all items)';
  if (size === n) return `All items together (batch covers all items, ${count})`;
  return `Rolling (${count} at a time)`;
}

export function checkBatch(raw, rolling, n) {
  if (raw === undefined && !rolling) return { rolling: false };
  const value = raw === undefined ? '1' : ['string', 'number'].includes(typeof raw) ? String(raw).trim() : '';
  const spec = batch(value, n);
  if (!spec) return { error: 'Use a positive whole number of items or 1% to 100% for batchSize. Nothing was saved.' };
  if (rolling !== undefined && (rolling ? spec.size !== 1 : spec.size < n)) {
    return { error: 'rolling and batchSize disagree. Send batchSize alone, or use rolling=true for one item at a time. Nothing was saved.' };
  }
  return { rolling: spec.size === 1 || spec.size < n, batchSize: Math.min(n, spec.size), batchText: describeBatch(spec, n) };
}

function duration(raw) {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(raw);
  if (!match || (match[1] && Number(match[2]) >= 60)) return 0;
  const minutes = Number(match[1] || 0) * 60 + Number(match[2] || 0);
  return Number.isSafeInteger(minutes) ? minutes : 0;
}

function inspectWork(labels, n, span) {
  let winner, count = 0;
  const durations = new Set();
  const invalid = [];
  for (const label of workLabels(labels)) {
    if (label.startsWith(DOWNTIME)) {
      const minutes = duration(label.slice(DOWNTIME.length));
      if (minutes && minutes * 60000 < span) {
        durations.add(minutes);
      } else invalid.push(label);
      continue;
    }
    const spec = label === ROLLING ? { size: 1 } : batch(label.slice(BATCH.length).replace(/pct$/, '%'), n);
    if (!spec || label.includes('%')) invalid.push(label);
    else {
      count++;
      if (!winner || spec.size > winner.size) winner = { ...spec, label };
    }
  }
  return { winner, count, durations, invalid };
}

// Store only the effective rule and a bounded warning, never an arbitrary
// list of Jira labels. A stable tie break avoids churn when Jira reorders them.
export function parseWork(labels, n, start, end) {
  const { winner, count, durations, invalid } = inspectWork(labels, n, start != null && end != null ? end - start : 0);
  // Keep the existing one-item witness even on a one-item change.
  const result = { rolling: !!winner && (winner.size === 1 || winner.size < n) };
  if (winner) {
    result.batchSize = Math.min(n || 1, winner.size);
    result.batchText = describeBatch(winner, n);
    if (count > 1) result.batchText += ` · Using ${winner.label} (largest batch)`;
  }
  // Never narrow to one duration only to make a shorter one win on
  // read-back. Equivalent spellings, such as 90m and 1h30m, agree.
  if (durations.size === 1) result.downtimeMin = [...durations][0];
  const warnings = [];
  if (invalid.length) {
    const examples = invalid.slice(0, 4).map((s) => s.replace(/[^a-z0-9%._-]/g, '?').slice(0, 60));
    warnings.push(`Ignored invalid labels · ${examples.join(', ')}${invalid.length > 4 ? ' and ' + (invalid.length - 4) + ' more' : ''}.`);
    if (invalid.some((s) => s.startsWith(DOWNTIME))) warnings.push('Downtime must be positive and shorter than the booked window, for example 20m or 1h30m.');
    if (invalid.some((s) => s.startsWith(BATCH))) warnings.push('Use a positive item count or 1–100pct.');
  }
  if (durations.size > 1) warnings.push('Conflicting downtime labels. Keep one duration to set an exact time.');
  if (warnings.length) result.labelWarning = warnings.join(' ');
  // Keep the original label warning in the write guards. A reboot whose
  // label now fills its entire slot needs no warning on the board.
  if (!durations.size && invalid.length && end > start &&
      invalid.every((s) => s.startsWith(DOWNTIME) && duration(s.slice(DOWNTIME.length)) * 60000 === end - start)) {
    result.exactDuration = true;
  }
  return result;
}

export function editorWorkDefaults(labels, count, { start, end }, pinned) {
  const span = start != null && end != null && end > start ? end - start : Infinity;
  const { winner, durations } = inspectWork(labels, count, span);
  const mode = !winner ? 'all' : winner.label === ROLLING ? 'rolling' : 'batch';
  return {
    mode, ...(mode === 'batch' && { batchSize: winner.pct ?? winner.size, batchUnit: winner.pct ? 'percent' : 'items' }),
    downtimeMin: durations.size === 1 ? [...durations][0] : null, pinned,
  };
}

export function editorLabelRules(input, { start, end }, previous) {
  if (!input || !['all', 'rolling', 'batch'].includes(input.mode)) throw new Error('Choose how the work is done.');
  if (input.pinned !== undefined && typeof input.pinned !== 'boolean') throw new Error('Choose whether to keep this change in place.');
  const labels = [];
  if (input.mode === 'rolling') labels.push(ROLLING);
  if (input.mode === 'batch') {
    const { batchUnit, batchSize } = input;
    const percent = batchUnit === 'percent';
    if ((!percent && batchUnit !== 'items') || !Number.isSafeInteger(batchSize) || batchSize < 1 || (percent && batchSize > 100)) {
      throw new Error('Enter a positive whole number of items or a percentage from 1 to 100.');
    }
    labels.push(`${BATCH}${batchSize}${percent ? 'pct' : ''}`);
  }
  if (input.downtimeMin != null) {
    const minutes = input.downtimeMin;
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes * 60000 >= end - start) {
      throw new Error('Enter a whole number of minutes shorter than the planned time.');
    }
    labels.push(`${DOWNTIME}${minutes}m`);
  } else if (previous?.exactDuration && end - start === previous.end - previous.start) {
    // A prior exact-time move left a label equal to the planned span. It
    // already means the whole planned time and must survive unrelated edits.
    labels.push(...(previous.labelRules || []).filter((label) => label.startsWith(DOWNTIME) &&
      duration(label.slice(DOWNTIME.length)) * 60000 === end - start));
  }
  return labels;
}

export const workFields = (row) => ({
  rolling: !!row?.rolling, ...(row?.batchSize ? { batchSize: row.batchSize } : {}),
  ...(row?.batchText ? { batchText: row.batchText } : {}),
  ...(row?.downtimeMin ? { downtimeMin: row.downtimeMin } : {}),
  ...(row?.labelWarning ? { labelWarning: row.labelWarning } : {}),
  ...(row?.exactDuration && { exactDuration: true }),
});
export function displayWork(work) {
  const { exactDuration, ...view } = workFields(work);
  if (exactDuration) delete view.labelWarning;
  return view;
}
export const sameWork = (a, b) => JSON.stringify(workFields(a)) === JSON.stringify(workFields(b));

// Replacing a row must also remove any labels that disappeared in Jira.
export function replaceWork(row, work) {
  for (const key of ['batchSize', 'batchText', 'downtimeMin', 'labelWarning', 'exactDuration', 'manualRolling']) delete row[key];
  return Object.assign(row, workFields(work), work.manualRolling === undefined ? {} : { manualRolling: work.manualRolling });
}

export function readWork(row, labels) {
  if (row.origin === 'jira') {
    const n = row.cis.length === 1 && row.cis[0] === '(no configuration items)' ? 0 : row.cis.length;
    return parseWork(labels, n, row.start, row.end);
  }
  // The manual checkbox remains independent of the legacy rolling label.
  // Explicit wave labels override it until the label is removed.
  const manualRolling = row.manualRolling ?? !!row.rolling;
  const rules = workLabels(labels);
  const work = parseWork(rules.some((s) => s.startsWith(BATCH)) ? rules : rules.filter((s) => s !== ROLLING),
    row.cis.length, row.start, row.end);
  if (work.batchSize) return { ...work, manualRolling };
  return { ...work, rolling: manualRolling };
}

const durationText = (n) => `${n} minute${n === 1 ? '' : 's'}`;
export function downtimeText(row, key) {
  if (!row?.downtimeMin) return '';
  const minutes = (row.end - row.start) / 60000;
  const span = minutes % 60 ? `${minutes}-minute` : `${minutes / 60}-hour`;
  const detail = `${key} needs only ${durationText(row.downtimeMin)} of its ${span} window`;
  return row.pinned ? `${detail} but is pinned, so the verdict checks the full window.`
    : `${detail}, so setting an exact time could clear this risk within the booked window.`;
}

// Callers supply only the keys this audience may see. Use the same key
// order when a what-if names the candidate after its partners.
const list = new Intl.ListFormat('en-US');
const keyOrder = new Intl.Collator('en-US', { numeric: true });
export function caseDowntimeText(entries) {
  const jobs = entries.filter(({ row, key }) => key && row?.downtimeMin);
  if (!jobs.length) return '';
  const { row, key } = jobs[0];
  if (jobs.length === 1) return downtimeText(row, key);
  jobs.sort((a, b) => keyOrder.compare(a.key, b.key));
  const names = (items) => list.format(items.map((item) => item.key));
  const durationFor = (job) => `${durationText(job.row.downtimeMin)} for ${job.key}`;
  const detail = jobs.every((job) => job.row.downtimeMin === row.downtimeMin)
    ? `${names(jobs)} each need only ${durationText(row.downtimeMin)} of their booked windows`
    : `These changes need only part of their booked windows (${list.format(jobs.map(durationFor))})`;
  const pinned = jobs.filter((job) => job.row.pinned);
  if (!pinned.length) return `${detail}, so setting exact times could clear this risk within those windows.`;
  if (pinned.length === 1) return `${detail}, but ${names(pinned)} is pinned, so the verdict checks its full window.`;
  const subject = pinned.length === jobs.length ? 'they' : names(pinned);
  return `${detail}, but ${subject} are pinned, so the verdict checks their full windows.`;
}

export const batchName = (row) => row.batchText || (row.rolling ? 'Rolling (one item at a time)' : '');
export const basis = (value) => value?.costBasis ? ` (${value.costBasis})` : '';

// The window still determines the verdict. Its full elapsed time is not
// the outage estimate. Totals report the largest individual bound, never
// a sum of concurrent durations or a bound on unrelated fixed outages.
export function impactMinutes(value) {
  if (!value.unfixed) return `${value.minutes} min`;
  return `up to ${value.unfixedMinutes ?? value.minutes} min`;
}
export const bookingCaveat = 'The times inside the bookings are not fixed yet';

export function sharedBookingDuration(services) {
  if (!services[0]?.unfixed) return '';
  const duration = impactMinutes(services[0]);
  return services.every((s) => s.unfixed && impactMinutes(s) === duration)
    ? duration + (services.length > 1 ? ' each' : '') : '';
}

// Preserve the anonymous participants in each sufficient combination.
export function groupHiddenChanges(names, placeholder = 'a work item you cannot see') {
  const count = names.filter((name) => name === placeholder).length;
  if (count < 2) return names;
  const label = placeholder === 'an unnamed change' ? 'unnamed changes' : 'changes you cannot see';
  return [...names.filter((name) => name !== placeholder), `${count} ${label}`];
}

export function serviceImpacts(services, { users = false, separator = ', ' } = {}) {
  const name = (s) => users ? `${s.name} · ${s.users.toLocaleString('en-US')} users` : s.name;
  const withDuration = (label, duration) => users ? `${label} · ${duration}` : `${label} (${duration})`;
  const shared = sharedBookingDuration(services);
  if (shared) {
    return withDuration(services.map(name).join(separator), `${shared}${users ? ',' : ''} because ${bookingCaveat.toLowerCase()}`);
  }
  const individual = services.map((s) => withDuration(name(s), impactMinutes(s))).join(separator);
  return individual + (services.some((s) => s.unfixed) ? ` · ${bookingCaveat}` : '');
}

export const bookingNote = (totals) => totals?.unfixed
  ? `For possible overlaps, the estimate uses the longest joint outage each service could have (${impactMinutes(totals)} per service).` : '';
export const riskAmount = (value, money, prefix = '') =>
  (value.unfixed ? 'up to ' : prefix) + money(value.costAtRisk);

export function riskEstimate(value, money) {
  const rates = value.costBasis === 'outside business hours, rates by service'
    ? 'at illustrative off-hours rates by service'
    : value.costBasis === 'illustrative hourly rates by service'
      ? 'at illustrative hourly rates by service' : `from illustrative service rates${basis(value)}`;
  return `${riskAmount(value, money)} at risk ${rates}`;
}

export function planRisk(phase, value, money) {
  const booking = value.unfixed
    ? `, counting the longest joint outage the bookings allow (${impactMinutes(value)} per service) while ${bookingCaveat.toLowerCase()}` : '';
  const risk = value.costAtRisk || value.unfixed ? riskEstimate(value, money) : `${riskAmount(value, money)} at risk`;
  return `${phase}: ${risk}${booking}.`;
}
