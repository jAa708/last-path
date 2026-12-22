// Historical analysis has its own storage record. Jira reads use the caller's
// identity, and no part of the run refreshes or writes the live schedule.
import { setTimeout as startTimer, clearTimeout as stopTimer } from 'node:timers';
import * as engine from '../engine/index.js';
import { topology as demoTopology } from '../engine/demo.js';
import { history, SAMPLE_HISTORY } from '../engine/demoHistory.js';
import { assetField, ambiguousAssets, checkAssets, ciMatcher, fieldIds, parseIssue, rowFrom } from './fields.js';
import * as jira from './jira.js';
import { asEngineChanges, pricing, requireAdmin } from './service.js';
import { redactReferences } from './source.js';
import * as store from './store.js';
import { titleItemReader, titleRangeHistory } from './titleItems.js';
import { parseWork, replaceWork } from './work.js';

const DAY = 86_400_000;
const READ_LIMIT = 1_000;
const TIME_LIMIT = 20_000;
const OUT_OF_TIME = new Error('The time limit ended the history run.');
const LIMIT_NOTE = "Uses today's service map and the planned times in Jira. It cannot tell whether an outage really happened.";
const iso = (ms) => new Date(ms).toISOString();
const changeDetails = ({ key, summary }, itemsFromTitle) => ({ key, summary: String(summary || key).slice(0, 255), itemsFromTitle });
const freshSkips = () => ({ noDates: 0, badDates: 0, noItems: 0, unmappedItems: 0, outsidePeriod: 0, declined: 0 });

function readDays(value) {
  const days = value == null || value === '' ? 90 : value;
  if (![30, 90, 180, '30', '90', '180'].includes(days)) throw new Error('Choose 30, 90 or 180 days.');
  return Number(days);
}

function openOnly(clause) {
  if (/^(?:statusCategory\s*!=\s*(?:["']Done["']|Done|3)|resolution\s*=\s*(?:["']Unresolved["']|Unresolved)|resolution\s+is\s+empty)$/i.test(clause)) return true;
  const list = /^statusCategory\s+in\s*\(([^()]*)\)$/i.exec(clause);
  return !!list && list[1].trim() && !list[1].split(',').some((value) => /^(?:["'](?:Done|3)["']|Done|3)$/i.test(value.trim()));
}

// Work from the outside in so a quoted term or a function's arguments
// cannot be mistaken for a clause. Keep the original expression when no
// known open-only condition was removed, and keep OR below its parentheses.
function withoutOpenOnly(query) {
  const expression = query.trim();
  if (openOnly(expression)) return '';
  const tokens = expression.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()]|(?<![\w.-])(?:AND|OR)(?![\w.-])/gi);
  const operators = [];
  let depth = 0;
  let firstClose = -1;
  for (const match of tokens) {
    const [token] = match;
    if (token === '(') depth++;
    else if (token === ')') {
      depth--;
      if (depth === 0 && firstClose < 0) firstClose = match.index;
    } else if (depth === 0 && /^(and|or)$/i.test(token)) operators.push(match);
  }
  if (expression.startsWith('(') && firstClose === expression.length - 1) {
    const inner = withoutOpenOnly(expression.slice(1, -1));
    return inner ? '(' + inner + ')' : '';
  }
  const join = operators.some(([token]) => token.toUpperCase() === 'OR') ? 'OR' : 'AND';
  const splits = operators.filter(([token]) => token.toUpperCase() === join);
  if (!splits.length) return expression;
  let offset = 0;
  const parts = [];
  for (const split of splits) {
    parts.push(expression.slice(offset, split.index).trim());
    offset = split.index + split[0].length;
  }
  parts.push(expression.slice(offset).trim());
  const stripped = parts.map(withoutOpenOnly);
  return stripped.every((part, i) => part === parts[i]) ? expression : stripped.filter(Boolean).join(' ' + join + ' ');
}

function splitSearch(text) {
  const input = text.trim();
  const predicate = jira.predicateOf(input);
  return { predicate, order: input.slice(predicate.length).trim() };
}

export function startingSearch(jql) {
  const { predicate, order } = splitSearch(jql);
  return [withoutOpenOnly(predicate) || 'issuetype = Change', order].filter(Boolean).join(' ');
}

function executeSearch(editable, source, days) {
  if (typeof editable !== 'string' || editable.length > 16_000) throw new Error('Enter a Jira search of up to 16,000 characters.');
  const { predicate, order } = splitSearch(editable);
  if (!predicate) throw new Error('Enter a Jira search before ORDER BY.');
  const field = (entry) => `cf[${entry.id.slice('customfield_'.length)}]`;
  const start = field(source.startField);
  const end = field(source.endField);
  // Give Jira a narrow first pass while retaining rows with missing dates.
  // The extra day avoids dropping boundary times around a timezone shift.
  // The exact instant boundaries are checked below using the parsed dates.
  const dates = `((${start} >= "-${days + 1}d" AND ${end} <= now()) OR ${start} IS EMPTY OR ${end} IS EMPTY)`;
  return jira.sourceJql({ ...source, jql: [`(${predicate}) AND ${dates}`, order].filter(Boolean).join(' ') });
}

function availability({ settings, topology, index }) {
  if (index.resetting || index.seeding || settings.pendingDemo || settings.removal) return 'demo-busy';
  if (settings.seeded) return 'sample';
  const source = settings.source;
  const isDateField = (field) => /^customfield_\d+$/.test(field?.id);
  if (source?.mode !== 'jira' || !source.jql || !source.ciField?.id || !isDateField(source.startField) || !isDateField(source.endField)) {
    return 'no-connection';
  }
  return topology.services?.length ? 'jira' : 'no-map';
}

function setupStamp(state) {
  const { settings, index } = state;
  const { lastSync, ...source } = settings.source || {};
  const mode = availability(state);
  return JSON.stringify([mode, index.seenEpoch, settings.topologyVersion, settings.tz,
    settings.bufferMin, settings.businessHours, mode === 'jira' ? source : null]);
}

function timeCheck(deadline) {
  if (Date.now() >= deadline) throw OUT_OF_TIME;
}

async function before(deadline, fn) {
  timeCheck(deadline);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = startTimer(() => reject(OUT_OF_TIME), deadline - Date.now());
  });
  try { return await Promise.race([fn(), timeout]); } finally { stopTimer(timer); }
}

function issueProblem(parsed, period) {
  // The live parser's retention cutoff only governs live schedule membership.
  if (parsed.problem && parsed.problem !== 'past') return parsed.problem;
  if (parsed.start < period.start || parsed.start >= period.end || parsed.end >= period.end) return 'outsidePeriod';
  if (!parsed.cis.length && !parsed.unknown.length) return 'noItems';
  return parsed.unknown.length ? 'unmappedItems' : null;
}

async function readPast(search, state, period, deadline) {
  const { topology, settings, index } = state;
  const { source } = settings;
  const matcher = ciMatcher(topology);
  const readTitle = titleItemReader(topology);
  const fields = fieldIds(source);
  const asset = assetField(source);
  const skipped = freshSkips();
  const rows = [];
  const visited = new Set();
  const tokens = new Set();
  let token, stopped, truncatedPage = false, pageCount = 0;
  do {
    let page;
    try { page = await jira.searchIssues(search, fields, token, deadline, { asUserIdentity: true, asset }); }
    catch (error) {
      if (error.deferred || error.ambiguous || Date.now() >= deadline) { stopped = 'time'; break; }
      if (pageCount) { stopped = 'jira'; break; }
      if ([400, 422].includes(error.status)) throw new Error('Jira rejected the history search. Check the search and try again.');
      throw new Error('Jira could not read past changes. Try again.');
    }
    pageCount++;
    if (page.token && tokens.has(page.token)) { stopped = 'jira'; break; }
    if (page.token) tokens.add(page.token);
    token = page.token;
    const pageRows = [];
    for (const issue of page.issues) {
      if (Date.now() >= deadline) { stopped = 'time'; break; }
      const id = String(issue.id);
      if (visited.has(id)) continue;
      if (visited.size === READ_LIMIT) { truncatedPage = true; break; }
      visited.add(id);
      const parsed = parseIssue(issue, source, matcher, settings);
      if (parsed.itemsBlank && parsed.jiraOpen === false) {
        const { items, unclear } = readTitle(issue.fields.summary);
        if (items.length) {
          parsed.cis = items;
          parsed.itemsFromTitle = true;
          parsed.titleRange = unclear;
          replaceWork(parsed, parseWork(parsed.labelRules || [], items.length, parsed.start, parsed.end));
        }
      }
      const problem = issueProblem(parsed, period);
      if (!problem) pageRows.push({ ...rowFrom(id, parsed), itemsFromTitle: parsed.itemsFromTitle, titleRange: parsed.titleRange });
      else {
        skipped[problem]++;
        // Keep asset identity evidence even when a CI in this row is unknown.
        if (asset && problem !== 'outsidePeriod' && parsed.assetRefs) rows.push({ assetRefs: parsed.assetRefs });
      }
    }
    try {
      // Rollback overrides can outlive their schedule rows. A retained row is
      // a fallback for older overrides that have no separate storage record.
      for (let offset = 0; offset < pageRows.length; offset += 25) {
        const batch = pageRows.slice(offset, offset + 25);
        const buffers = await before(deadline, () => store.getLookBackBuffers(batch.map((row) => row.id), index));
        for (const [i, row] of batch.entries()) if (Number.isFinite(buffers[i])) row.bufferMin = buffers[i];
        rows.push(...batch);
      }
    } catch (error) {
      stopped = error === OUT_OF_TIME ? 'time' : 'rollback';
      break;
    }
  } while (!stopped && token && visited.size < READ_LIMIT);

  const ambiguous = asset ? ambiguousAssets(rows) : new Set();
  const ready = [];
  for (const row of rows) {
    if (!row.id) continue;
    if (ambiguous.size && checkAssets(row, ambiguous, topology) !== row) skipped.unmappedItems++;
    else ready.push(row);
  }
  return { rows: ready, read: visited.size, skipped, stopped, capped: truncatedPage || (!!token && visited.size >= READ_LIMIT) };
}

// A time boundary between two sets of changes keeps every possible joint
// outage, including rollback, inside one batch. Completed batches remain
// valid if the engine runs out of time in a later one.
function analyzePast(rows, topology, settings, deadline) {
  const changes = [...rows].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const collisions = [];
  let checked = 0, calendarWarnings = 0, noSpare = 0, planned = 0, rollingFallback = false, rollingTimedOut = false;
  const titleIds = new Set();
  let titleRange = false;
  let bufferEnd = -Infinity;
  try {
    const checkBudget = () => timeCheck(deadline);
    const services = engine.compileServices(topology, checkBudget);
    for (const [i, change] of changes.entries()) {
      if (i - checked >= 100 && change.start >= bufferEnd) analyzeBatch(i);
      bufferEnd = Math.max(bufferEnd, engine.changeEnd(change, settings.bufferMin));
    }
    if (checked < changes.length) analyzeBatch(changes.length);

    function analyzeBatch(end) {
      // Omitting `now` asks the engine to report all analyzed events. The
      // dates were already filtered above, so no live board is involved.
      const batch = changes.slice(checked, end);
      const result = engine.analyze({ ...pricing(settings), topology, services, changes: asEngineChanges(batch),
        bufferMin: settings.bufferMin, checkBudget, rollingBudgetMs: Math.max(0, Math.min(1200, deadline - Date.now() - 250)) });
      for (const row of batch) if (row.itemsFromTitle) {
        titleIds.add(row.id);
        titleRange ||= row.titleRange;
      }
      checked = end;
      for (const event of result.collisions) collisions.push(event);
      calendarWarnings += result.naive.length;
      noSpare += result.exposures.length;
      planned += result.alone.length;
      rollingFallback ||= result.rollingFallback;
      rollingTimedOut ||= result.rollingTimedOut;
    }
  } catch (error) {
    if (error !== OUT_OF_TIME) throw error;
  }
  return { checked, calendarWarnings, collisions, noSpare, planned, rollingFallback, rollingTimedOut, titleIds, titleRange };
}

function reattach(result, byId) {
  return { ...result, readFromTitle: result.readFromTitle ?? 0,
    findings: result.findings.filter(({ ids }) => ids.every((id) => byId.has(id)))
      .map(({ ids, itemsFromTitleIds = [], ...finding }) => ({ ...finding,
        changes: ids.map((id) => changeDetails(byId.get(id), itemsFromTitleIds.includes(id))) })) };
}

function resultFor(coverage, analysis, period, search, sample, timeZone, deadline) {
  const { rows, read, skipped, stopped, capped } = coverage;
  const { checked, calendarWarnings, collisions, noSpare, planned, rollingFallback, rollingTimedOut, titleIds, titleRange } = analysis;
  const notes = [];
  if (sample) notes.push(SAMPLE_HISTORY, 'Sample changes cover one past quarter.');
  if (capped) notes.push(`This run read the first ${read.toLocaleString('en-US')} matching changes in Jira search order. The limit is 1,000.`);
  if (stopped === 'time') notes.push(`The time limit ended the Jira read after ${read} matching changes in search order.`);
  if (stopped === 'jira') notes.push(`Jira stopped returning results after ${read} matching changes in search order.`);
  if (stopped === 'rollback') notes.push('Last Path could not read all saved rollback times.');
  const usable = read - Object.values(skipped).reduce((sum, count) => sum + count, 0);
  if (checked < rows.length) notes.push('The time limit ended the analysis.');
  if (checked < usable) notes.push(`Last Path checked ${checked} of the ${usable} changes with usable dates and items.`);
  if (titleRange) notes.push(titleRangeHistory);
  if (rollingFallback) notes.push('Last Path treated some rolling work as if all its items were down at once.');
  if (collisions.some((event) => event.unfixed)) notes.push('The exact downtime inside some planned windows is unknown. The estimate uses the longest joint outages those windows allow.');

  let costAtRisk = null;
  try { costAtRisk = engine.collisionCost(collisions, () => timeCheck(deadline)); }
  catch (error) {
    if (error !== OUT_OF_TIME) throw error;
    notes.push('The time limit ended the cost calculation.');
  }
  const minutes = (event) => event.services.reduce((sum, service) => sum + service.minutes, 0);
  const ordered = [...collisions].sort((a, b) => b.costAtRisk - a.costAtRisk || minutes(b) - minutes(a) || a.start - b.start);
  const findings = ordered.slice(0, 10).map((event) => ({ services: event.services.map((service) => service.name),
    ids: event.changes, ...(event.changes.some((id) => titleIds.has(id)) ? { itemsFromTitleIds: event.changes.filter((id) => titleIds.has(id)) } : {}),
    start: iso(event.start), end: iso(event.end), minutes: minutes(event), cost: event.costAtRisk,
    serviceMinutes: event.services.map(({ name, minutes, unfixed }) => ({ name, minutes, ...(unfixed && { unfixed: true }) })) }));
  if (ordered.length > findings.length) notes.push(`Showing the ${findings.length} highest-cost findings.`);
  if (collisions.length) notes.push('Downtime and cost estimates include any overlapping rollback time.');
  notes.push(LIMIT_NOTE);
  return { period: { days: period.days, start: iso(period.start), end: iso(period.end) }, search, sample, timeZone,
    read, checked, readFromTitle: titleIds.size, skipped, calendarWarnings, outages: collisions.length,
    outageMinutes: collisions.reduce((sum, event) => sum + minutes(event), 0), costAtRisk,
    costBasis: engine.costBasis(collisions) || (collisions.length ? 'hourly rates by service' : null),
    noSpare, planned, findings, partial: !!(stopped || capped || checked < usable || titleRange || rollingFallback || rollingTimedOut || costAtRisk == null), notes };
}

function readSample(period) {
  const rows = history(period.end).filter((row) => row.start >= period.start && row.end < period.end)
    .map((row) => ({ ...row, id: row.key }));
  return { rows, read: rows.length, skipped: freshSkips() };
}

function storageRecord(jql, result) {
  const record = { jql, result };
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes(record) < 230 * 1024) return record;
  // Keep complete groups in the saved copy. The search and aggregate result
  // still fit even when thousands of work item ids make the findings large.
  const findings = [...result.findings];
  const notes = [...result.notes.slice(0, -1), 'Some findings were too large to save. Run the search again to see the complete list.', LIMIT_NOTE];
  const smaller = { jql, result: { ...result, findings, notes } };
  while (findings.length && bytes(smaller) >= 230 * 1024) findings.pop();
  return smaller;
}

export async function getLookBack() {
  await requireAdmin();
  const deadline = Date.now() + 4_000;
  const [state, record] = await Promise.all([store.readLookBackSetup(), store.getLookBackRecord()]);
  const mode = availability(state);
  const sample = mode === 'sample';
  const available = sample || mode === 'jira';
  const saved = record?.result.sample === sample ? record : null;
  const input = mode === 'jira' ? saved?.jql ?? startingSearch(state.settings.source.jql) : null;
  const jql = input ? await redactReferences(input, {}, false, deadline) : null;
  const view = { available, availabilityReason: available ? null : mode, sample, jql, searchRestricted: jql !== input,
    days: saved?.result.period.days ?? 90, result: null, timeZone: pricing(state.settings).timeZone };
  if (!available || !saved) return view;
  if (sample) return { ...view, result: saved.result };

  const ids = [...new Set(saved.result.findings.flatMap((finding) => finding.ids))];
  const visible = await jira.visibleIssues(ids, { deadline }).catch(() => ({}));
  const result = reattach(saved.result, new Map(Object.entries(visible)));
  if (result.findings.length < saved.result.findings.length) {
    result.notes = [...result.notes.slice(0, -1), 'Some saved findings include work items Jira could not confirm you can see. Run the search again to check the changes you can see today.', LIMIT_NOTE];
  }
  const search = await redactReferences(result.search, visible, false, deadline);
  return { ...view, result: { ...result, search, searchRestricted: search !== result.search } };
}

export async function lookBack({ jql, days: requestedDays } = {}, { useSaved = false } = {}) {
  const start = Date.now();
  const deadline = start + TIME_LIMIT;
  if (!useSaved) await requireAdmin();
  const days = readDays(requestedDays);
  const [state, record] = await Promise.all([store.readLookBackSetup(), store.getLookBackRecord()]);
  const mode = availability(state);
  if ((mode !== 'sample' && mode !== 'jira') || (useSaved && mode === 'jira' && !record?.jql)) return null;
  const sample = mode === 'sample';
  const topology = sample ? demoTopology() : state.topology;
  const source = state.settings.source;
  const period = { days, start: start - days * DAY, end: start };
  const editable = sample ? null : (useSaved ? record.jql : jql ?? record?.jql ?? startingSearch(source.jql));
  const search = sample ? null : executeSearch(editable, source, days);
  if (!sample && !useSaved && await redactReferences(editable, {}, false, Math.min(deadline - 3_000, Date.now() + 3_500)) !== editable) {
    throw new Error('This search names Jira work items you cannot see. Edit the search and try again.');
  }
  const coverage = sample ? readSample(period) : await readPast(search, state, period, deadline - 3_000);
  const analysis = analyzePast(coverage.rows, topology, state.settings, deadline - 750);
  const raw = resultFor(coverage, analysis, period, search, sample, pricing(state.settings).timeZone, deadline);
  const result = reattach(raw, new Map(coverage.rows.map((row) => [row.id, row])));

  if (!useSaved) {
    // Only this write shares the demo lifecycle guard. A run in flight when
    // a demo is reset or removed cannot resurrect its deleted result.
    const saved = await store.withClaim('demo-operation', async () => {
      const current = await store.readLookBackSetup();
      if (setupStamp(current) !== setupStamp(state)) return false;
      await store.saveLookBackRecord(storageRecord(editable, sample ? result : raw));
      return true;
    }, { optional: true });
    if (!saved) result.notes = [...result.notes.slice(0, -1), 'Setup is changing. Run the search again to save the result.', LIMIT_NOTE];
  }
  return result;
}
