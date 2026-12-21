// Jira field discovery, normalization and user edits. Field ids vary by site.
// Never turn an arbitrary payload key into a field update. Source saves bind
// names and types to Jira's catalogue, demo loads to the create screen.
import { createHash } from 'node:crypto';
import * as jira from './jira.js';
import { parseTime } from './time.js';
import { literals } from './jql.js';

const lower = (s) => String(s ?? '').trim().toLowerCase();
const system = 'com.atlassian.jira.plugin.system.customfieldtypes:';
export const fallbackJql = 'labels = last-path ORDER BY created DESC';
export const changeJql = 'issuetype = Change AND statusCategory != Done ORDER BY created DESC';
export const demoJql = 'labels = last-path-demo ORDER BY created ASC';

export function discover(fields, issueTypes = []) {
  const datetimeFields = [];
  const ciFields = [];
  for (const f of fields) {
    const id = f.fieldId || f.id || f.key;
    const name = f.name || id;
    const schema = f.schema || {};
    const custom = schema.custom;
    if (f.operations && !f.operations.includes('set')) continue;
    if (id === 'labels' || id === 'components') ciFields.push({ id, name, kind: id });
    if (!/^customfield_\d+$/.test(id)) continue;
    if (schema.type === 'datetime' && (!custom || custom === system + 'datetime')) datetimeFields.push({ id, name });
    else if (custom === system + 'textfield' || (!custom && schema.type === 'string')) ciFields.push({ id, name, kind: 'text' });
    else if (custom === system + 'labels') ciFields.push({ id, name, kind: 'labels' });
    else if ([system + 'select', system + 'multiselect'].includes(custom) ||
      (!custom && (schema.type === 'option' || schema.items === 'option'))) ciFields.push({ id, name, kind: 'options' });
  }
  const named = (list, name) => list.find((f) => lower(f.name) === name);
  const pairs = [['planned start', 'planned end'], ['change start date', 'change completion date']]
    .map(([a, b]) => [named(datetimeFields, a), named(datetimeFields, b)]);
  const [startField = null, endField = null] = pairs.find(([a, b]) => a && b) || pairs.find(([a, b]) => a || b) || [];
  const ciField = ciFields.find((f) => f.kind === 'text' && lower(f.name) === 'affected hardware')
    || ciFields.find((f) => f.id === 'labels') || null;
  const change = issueTypes.some((t) => [t.name, t.untranslatedName].some((s) => /^(\[system\] )?change$/i.test(s)));
  const suggested = { jql: change ? changeJql : fallbackJql, startField, endField, ciField, ciPrefix: ciField?.kind === 'labels' ? 'ci:' : '' };
  return { datetimeFields, ciFields, suggested };
}

// A word fragment such as "ci" also matches "city". Legacy mappings with
// an empty or unsafe prefix use the same safe default as the editor.
const validPrefix = (value) => typeof value === 'string' && /^[^\s]{1,99}[:._/-]$/.test(value);
const prefixOf = (source) => validPrefix(source.ciPrefix) ? source.ciPrefix : 'ci:';
export function mapping(input, catalogue) {
  const { startField, endField, ciField, ciPrefix = '', jql } = input;
  if (typeof jql !== 'string' || !jql.trim() || jql.length > 16000) throw new Error('Enter a JQL query of up to 16,000 characters.');
  const bind = (field, candidates, ci = false) => {
    const hit = catalogue ? candidates.find((f) => f.id === field?.id) : field;
    if (!hit || !/^(?:customfield_\d+|labels|components)$/.test(hit.id) ||
        (!ci && !/^customfield_\d+$/.test(hit.id)) || (ci && !['text', 'labels', 'options', 'components'].includes(hit.kind))) {
      throw new Error('Choose two date and time fields and a supported configuration item field.');
    }
    return { id: hit.id, name: hit.name || hit.id, ...(ci ? { kind: hit.kind } : {}) };
  };
  const start = bind(startField, catalogue?.datetimeFields);
  const end = bind(endField, catalogue?.datetimeFields);
  const field = bind(ciField, catalogue?.ciFields, true);
  if (new Set([start.id, end.id, field.id]).size !== 3) throw new Error('Choose three different Jira fields.');
  if (typeof ciPrefix !== 'string' || ciPrefix.length > 100 || /\s/.test(ciPrefix)) throw new Error('Choose a label prefix without spaces.');
  if (field.kind === 'labels' && !validPrefix(ciPrefix)) throw new Error('Enter a label prefix ending in a separator, such as ci:');
  return { mode: 'jira', jql: jql.trim(), startField: start, endField: end, ciField: field,
    ciPrefix: field.kind === 'labels' ? ciPrefix : '', lastSync: null };
}

export const fieldNames = (source) => ({
  start: source.startField?.name ?? null, end: source.endField?.name ?? null, ci: source.ciField?.name ?? null,
});
// The pin always lives in Jira's system labels, even with a custom CI field.
const PIN = 'last-path-pinned';
export const isPinned = (labels) => Array.isArray(labels) && labels.some((label) => lower(label) === PIN);
export const pinnedMessage = 'Pinned: Last Path will not move it';
export const fieldIds = (s) => [...new Set(['summary', 'status', 'resolution', s.startField.id, s.endField.id, s.ciField.id, 'labels'])];
const declined = /\b(declined|cancelled|canceled|rejected|withdrawn|abandoned)\b/i;
const rejected = (f) => [f.status, f.resolution].some((v) => declined.test(v?.name || v || ''));

// Names can contain spaces. Match the longest complete name at a word
// boundary within each comma/semicolon/newline group. Duplicate names are
// ambiguous and stay unchecked. An exact id takes priority over a name.
export function ciMatcher(topology) {
  const exact = new Map(topology.cis.map((c) => [c.id, c]));
  const ids = new Map();
  const names = new Map();
  function add(map, key, id) {
    const k = lower(key).replace(/\s+/g, ' ');
    if (k) map.set(k, map.has(k) && map.get(k) !== id ? null : id);
  }
  for (const c of topology.cis) {
    add(ids, c.id, c.id);
    add(names, c.name, c.id);
  }
  const resolve = (v) => {
    const k = lower(v).replace(/\s+/g, ' ');
    if (exact.has(String(v).trim())) return String(v).trim();
    return ids.has(k) ? ids.get(k) : names.get(k);
  };
  const width = Math.max(1, ...[...ids.keys(), ...names.keys()].map((k) => k.split(' ').length));
  function parse(value, source, visit) {
    const cis = new Set();
    const unknown = new Set();
    const accept = (v, original = v, gap) => {
      const hit = resolve(v);
      visit?.(hit, original, gap);
      if (hit) cis.add(hit);
      else if (lower(v)) unknown.add(String(v).trim());
    };
    if (source.ciField.kind === 'text') {
      for (const group of String(value ?? '').split(/[,;\r\n]+/)) {
        const matches = [...group.matchAll(/\S+/g)];
        const words = matches.map((m) => m[0]);
        for (let i = 0; i < words.length;) {
          let n = Math.min(width, words.length - i);
          while (n > 1 && !resolve(words.slice(i, i + n).join(' '))) n--;
          const last = matches[i + n - 1];
          const gap = i && group.slice(matches[i - 1].index + words[i - 1].length, matches[i].index);
          accept(words.slice(i, i + n).join(' '), group.slice(matches[i].index, last.index + last[0].length), gap);
          i += n;
        }
      }
    } else {
      for (const entry of [].concat(value ?? [])) {
        if (source.ciField.kind === 'labels') {
          const prefix = prefixOf(source);
          if (source.ciField.id === 'labels' && lower(entry) === PIN) visit?.(null, entry);
          else if (typeof entry === 'string' && entry.toLowerCase().startsWith(lower(prefix)) && entry.length > prefix.length) {
            accept(entry.slice(prefix.length), entry);
          } else visit?.(null, entry);
        } else {
          const text = entry?.name ?? entry?.value ?? entry?.id ?? entry;
          accept(resolve(text) ? text : resolve(entry?.id) ? entry.id : text, entry);
        }
      }
    }
    return { cis: [...cis], unknown: [...unknown] };
  }
  return { resolve, parse, name: (id) => exact.get(id)?.name || id };
}

export const retentionCutoff = () => Date.now() - 14 * 86400000;
export function parseIssue(issue, source, matcher, settings) {
  const f = issue.fields;
  const a = f[source.startField.id];
  const b = f[source.endField.id];
  const time = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]/i.test(v) ? parseTime(v, settings).ms : NaN;
  const start = time(a);
  const end = time(b);
  const problem = rejected(f) ? 'declined' : !a || !b ? 'noDates' :
    !Number.isFinite(start) || !Number.isFinite(end) || end <= start ? 'badDates' : end < retentionCutoff() ? 'past' : null;
  // Compare raw item values too. A rename can resolve to the same map id.
  const pinned = isPinned(f.labels);
  const version = createHash('sha256').update(JSON.stringify([
    source.jql, source.ciPrefix, ...fieldIds(source).slice(1),
    Number.isFinite(start) ? start : a, Number.isFinite(end) ? end : b,
    f[source.ciField.id], f.status?.name ?? f.status, f.resolution?.name ?? f.resolution, pinned,
  ])).digest('hex');
  return { version, pinned, key: issue.key, summary: f.summary || issue.key, start: Number.isFinite(start) ? start : null,
    end: Number.isFinite(end) ? end : null, ...matcher.parse(f[source.ciField.id], source), ...(problem ? { problem } : {}) };
}

export function rowFrom(id, parsed, prior) {
  // Retain unrecognized values for the engine's existing unchecked verdict.
  // A blank CI field supplies no evidence that the work is safe either.
  const { key, summary, start, end, cis, unknown, pinned } = parsed;
  const items = [...cis, ...unknown];
  return { ...prior, id, key, summary, start, end, pinned, origin: 'jira', jiraVersion: parsed.version, cis: items.length ? items : ['(no configuration items)'] };
}

const timestamp = (ms) => new Date(ms).toISOString().replace(/Z$/, '+0000');
export const dateFields = (source, row) => ({
  [source.startField.id]: timestamp(row.start), [source.endField.id]: timestamp(row.end),
});

export function sameItems(a, b) {
  return a.length === b.length && a.every((id) => b.includes(id));
}

// Only remove resolved, deselected items. Retain the spelling of existing
// names and labels, and the Jira ids of components/options we don't own.
function ciValue(source, row, current, metadata, matcher) {
  const { ciField } = source;
  const keep = [];
  const add = new Set(row.cis);
  const aliases = [ciField.id, lower(ciField.name), ciField.id.replace(/^customfield_(\d+)$/, 'cf[$1]')];
  const required = new Set(ciField.kind === 'labels' ? literals(source.jql)
    .filter(({ field }) => aliases.includes(field)).map(({ value }) => lower(value)) : []);
  let previousUnknown = false;
  matcher.parse(current, source, (id, raw, gap) => {
    // Preserve a multi-word unknown name and its original internal spacing.
    const join = previousUnknown && !id && gap;
    previousUnknown = !id;
    if (join) {
      keep[keep.length - 1] += gap + raw;
      return;
    }
    if (id && !row.cis.includes(id)) {
      // A label used literally by this search also controls membership.
      if (required.has(lower(raw))) {
        throw new Error('This label is part of the Jira search. Keep it or change the search first.');
      }
      return;
    }
    add.delete(id);
    keep.push(raw);
  });
  if (ciField.kind === 'text') {
    const names = [...add].map((id) => {
      const name = matcher.name(id);
      return matcher.resolve(name) === id && !/[,;\r\n]/.test(name) ? name : id;
    });
    const text = [...keep, ...names].join(', ');
    if (!sameItems(matcher.parse(text, source).cis, row.cis)) {
      throw new Error(`Check the item names in ${ciField.name}. A name does not identify a single item.`);
    }
    return text;
  }
  if (ciField.kind === 'labels') {
    const added = [...add].map((id) => prefixOf(source) + id);
    if (ciField.id === 'labels' && isPinned(added)) throw new Error('The label last-path-pinned is reserved. Choose another item prefix.');
    return [...keep, ...added];
  }
  const option = (v) => v?.id != null ? { id: String(v.id) } : v;
  const values = keep.map(option);
  for (const id of add) {
    const hit = metadata?.allowedValues?.find((v) => !v.disabled && (matcher.resolve(v.name ?? v.value) || matcher.resolve(v.id)) === id);
    if (metadata?.allowedValues && !hit) throw new Error(`${ciField.name} has no option for ${matcher.name(id)}.`);
    values.push(hit ? option(hit) : ciField.kind === 'components' ? { name: matcher.name(id) } : { value: matcher.name(id) });
  }
  if (ciField.kind === 'options' && metadata?.schema?.type === 'option') {
    if (values.length !== 1) throw new Error(`${ciField.name} accepts only one item. Review its current value in Jira.`);
    return values[0];
  }
  return values;
}

export function demoFields(source, row) {
  return { ...dateFields(source, row),
    [source.ciField.id]: source.ciField.kind === 'labels'
      ? ['last-path-demo', ...row.cis.map((id) => prefixOf(source) + id)] : row.cis.join(', ') };
}

export const changedMessage = 'This work item changed in Jira, so please check it again.';
export function matchesRow(before, previous) {
  return !before.problem && before.start === previous.start && before.end === previous.end &&
    (!previous.jiraVersion || before.version === previous.jiraVersion) && sameItems(rowFrom(previous.id, before).cis, previous.cis);
}

export async function writeIssue(source, row, topology, {
  deadline, readBy = deadline, confirmBy = deadline, previous, missing, demo = false, datesOnly = false, guard,
} = {}) {
  const ids = fieldIds(source);
  const restoreLabel = demo && !datesOnly;
  const matcher = ciMatcher(topology);
  const current = await jira.issueFields(row.id, ids, readBy, demo);
  const before = parseIssue(current, source, matcher, {});
  // A demo rollover can discover a new pin after its initial bulk read.
  // Keep the actual Jira occurrence instead of falling back to shifted dates.
  if (demo && datesOnly && before.pinned && !before.problem) {
    return { row: rowFrom(row.id, before, row), written: false };
  }
  // JQL indexing may lag. Check the direct read again immediately before a
  // date edit, including plans created before a pin was added.
  if (before.start !== row.start || before.end !== row.end) {
    // No Labels field on this work item (hidden for its type) means it cannot be pinned.
    if (before.pinned) throw Object.assign(new Error(pinnedMessage), { conflict: before });
  }
  if (!demo && !(previous ? matchesRow(before, previous) : missing && missing.version === before.version)) {
    throw Object.assign(new Error(changedMessage), { conflict: before });
  }
  const fields = {};
  for (const name of ['start', 'end']) {
    if ((demo && !before.pinned) || before[name] !== row[name]) fields[source[name + 'Field'].id] = timestamp(row[name]);
  }
  const ci = source.ciField;
  const editItems = !datesOnly && (demo || !sameItems(before.cis, row.cis));
  if (editItems) {
    if (current.fields[ci.id] === undefined) throw new Error(`Jira did not return ${ci.name}. Check access before replacing items.`);
    const meta = ['options', 'components'].includes(ci.kind) ? (await jira.editFields(row.id, deadline))?.fields?.[ci.id] : null;
    if (ci.kind === 'options' && !meta) throw new Error(`${ci.name} is not on the edit screen of this work item.`);
    fields[ci.id] = demo && ci.kind === 'text' ? row.cis.join(', ') : ciValue(source, row, current.fields[ci.id], meta, matcher);
  }
  if (restoreLabel && !current.fields.labels?.includes('last-path-demo')) {
    fields.labels = [...(fields.labels || current.fields.labels || []), 'last-path-demo'];
  }
  if (!Object.keys(fields).length) return { row: rowFrom(row.id, before, row), written: false };
  const chosen = [source.startField, source.endField, ci];
  if (guard) await guard();
  try { await jira.updateFields(row.id, fields, deadline, demo); }
  catch (e) {
    if (jira.uncertainWrite(e)) throw Object.assign(e, { ambiguous: true, writePending: true });
    const field = chosen.find((d) => e.body?.errors?.[d.id]);
    if (field) {
      const message = String(e.body.errors[field.id]);
      if (/screen|cannot be set|not editable/i.test(message)) throw new Error(`${field.name} is not on the edit screen of this work item.`);
      throw new Error(`${field.name} could not be updated. ${message.slice(0, 200)}`);
    }
    throw e;
  }
  // A refused field, an ambiguous transport result, or a read-back that
  // differs from the requested values must never yield a success receipt.
  const fresh = await jira.issueFields(row.id, ids, confirmBy, demo)
    .catch((e) => { throw Object.assign(e, { ambiguous: true, writePending: true }); });
  const parsed = parseIssue(fresh, source, matcher, {});
  // Only the dates belong to Apply. A simultaneous item change cannot
  // undo their confirmation, but the next move needs a new analysis.
  if (datesOnly && !demo && parsed.start === row.start && parsed.end === row.end) {
    const changed = !!parsed.problem || parsed.pinned || !sameItems(parsed.cis, before.cis) || !sameItems(parsed.unknown, before.unknown);
    return { row: rowFrom(row.id, parsed, row), written: true, changed, parsed };
  }
  if (parsed.problem || parsed.start !== row.start || parsed.end !== row.end ||
      (restoreLabel && !fresh.fields.labels?.includes('last-path-demo')) ||
      !sameItems(parsed.cis, datesOnly && !demo ? before.cis : row.cis) ||
      (!demo && before.unknown.some((v) => !parsed.unknown.includes(v)))) {
    throw Object.assign(new Error('Jira did not confirm the requested field values. Re-check the work item.'), { conflict: parsed });
  }
  return { row: rowFrom(row.id, parsed, row), written: true };
}
