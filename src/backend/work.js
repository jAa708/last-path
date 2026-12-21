// Pure rules shared by the Jira reader, the what-if tools and Setup.
// Count distinct listed items, including unmapped ones. Filtering to a single
// service before rounding would understate the size of a patch wave.
const ROLLING = 'last-path-rolling';
const BATCH = 'last-path-batch-';
const DOWNTIME = 'last-path-downtime-';
const families = [BATCH, DOWNTIME];
const lower = (s) => String(s).trim().toLowerCase();
export const reservedPrefix = (prefix) =>
  ['last-path-pinned', 'last-path-moved', ROLLING, ...families].some((word) => word.startsWith(lower(prefix))) ||
  families.some((word) => lower(prefix).startsWith(word));
export const workLabels = (labels) => (Array.isArray(labels) ? labels.map(lower) : [])
  .filter((s) => s === ROLLING || families.some((word) => s.startsWith(word))).sort();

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

// Store only the effective rule and a bounded warning, never an arbitrary
// list of Jira labels. A stable tie break avoids churn when Jira reorders them.
export function parseWork(labels, n, start, end) {
  let winner, count = 0;
  const durations = new Set();
  const invalid = [];
  for (const label of workLabels(labels)) {
    if (label.startsWith(DOWNTIME)) {
      const minutes = duration(label.slice(DOWNTIME.length));
      if (minutes && start != null && end != null && minutes * 60000 < end - start) {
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
  return `up to ${value.unfixedMinutes ?? value.minutes} min · times inside the booking are not fixed yet`;
}
export const bookingNote = (totals) => totals?.unfixed
  ? `Longest possible joint outage per service with an unfixed booking · ${impactMinutes(totals)}.` : '';
export const riskAmount = (value, money, prefix = '') =>
  (value.unfixed ? 'up to ' : prefix) + money(value.costAtRisk);
