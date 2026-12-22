// Jira field discovery, normalization and user edits. Field ids vary by site.
// Never turn an arbitrary payload key into a field update. Source saves bind
// names and types to Jira's catalogue, demo loads to the create screen.
import { createHash } from 'node:crypto';
import * as jira from './jira.js';
import { parseTime } from './time.js';
import { isWorkLabel, parseWork, replaceWork, reservedPrefix, sameWork, workFields, workLabels } from './work.js';
import { literals } from './jql.js';
import { mayBeUnderWay } from './undated.js';

const lower = (s) => String(s ?? '').trim().toLowerCase();
const system = 'com.atlassian.jira.plugin.system.customfieldtypes:';
export const fallbackJql = 'labels = last-path ORDER BY created DESC';
export const changeJql = 'issuetype = Change AND statusCategory != Done ORDER BY created DESC';
export const demoJql = 'labels = last-path-demo ORDER BY created ASC';

// Build an editable suggestion from actual workflow names. "Awaiting
// approval" is different from "Approved". Quote every Jira name as a
// literal so that a custom status cannot add an operator to the search.
export function suggestedPins(statuses) {
  const names = new Map();
  for (const { name } of statuses) {
    if (typeof name !== 'string' || /[\r\n]/.test(name)) continue;
    if (/\b(?:not|unapproved|unscheduled|cancelled|canceled|rejected|declined)\b/i.test(name)) continue;
    if (/\b(?:approved|scheduled|implementing|(?:ready|awaiting|pending) (?:for )?(?:implementation|deployment))\b/i.test(name)) {
      names.set(lower(name), name);
    }
  }
  if (!names.size) return '';
  const values = [...names.values()].sort().map((name) => '"' + name.replace(/["\\]/g, '\\$&') + '"');
  const query = 'status in (' + values.join(', ') + ')';
  if (query.length > 16000) throw new Error('Too many matching statuses.');
  return query;
}

// JSM installs this read-only input under a different customfield id on
// each site. Prefer the service entity schema when the field is renamed
// or translated. A similarly named text or Assets field is not evidence.
const serviceType = /(?:^|:)service-entity(?:-field)?(?:-cftype)?$/i;
function serviceCandidate(f) {
  const schema = f.schema || {};
  const named = [f.name, f.untranslatedName].some((name) => lower(name) === 'affected services');
  if (serviceType.test(schema.custom) || serviceType.test(schema.items) || serviceType.test(schema.type)) return named ? 3 : 2;
  if (named && !schema.custom && (!schema.type || schema.type === 'array') && schema.items !== 'option') return 1;
  return 0;
}

export function discover(fields, issueTypes = []) {
  const datetimeFields = [];
  const ciFields = [];
  const services = [];
  for (const f of fields) {
    const id = f.fieldId || f.id || f.key;
    const name = f.name || id;
    const schema = f.schema || {};
    const custom = schema.custom;
    const rank = serviceCandidate(f);
    if (/^customfield_\d+$/.test(id) && rank) {
      services.push({ id, name, rank });
      continue; // Never offer a service reference as an editable item field.
    }
    // Assets is read-only in Last Path. Do not require a Jira set operation.
    if (/^customfield_\d+$/.test(id) && custom === 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype') {
      ciFields.push({ id, name, kind: 'assets' });
      continue;
    }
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
  const best = Math.max(0, ...services.map((f) => f.rank));
  const candidates = services.filter((f) => f.rank === best);
  const affectedServicesField = candidates.length === 1 ? { id: candidates[0].id, name: candidates[0].name } : null;
  return { datetimeFields, ciFields, suggested, affectedServicesField };
}

// A word fragment such as "ci" also matches "city". Legacy mappings with
// an empty or unsafe prefix use the same safe default as the editor.
const validPrefix = (value) => typeof value === 'string' && /^[^\s]{1,99}[:._/-]$/.test(value);
export const prefixOf = (source) => validPrefix(source.ciPrefix) ? source.ciPrefix : 'ci:';
export function itemFieldBlank(value, source) {
  // A missing response property is not evidence that Jira returned an empty field.
  if (value === undefined) return false;
  if (value === null) return true;
  if (source.ciField.kind === 'text') return typeof value === 'string' && !value.trim();
  if (!Array.isArray(value)) return false;
  if (source.ciField.kind === 'labels') {
    const prefix = lower(prefixOf(source));
    return value.every((label) => typeof label === 'string' && !lower(label).startsWith(prefix));
  }
  return value.length === 0;
}
const PIN = 'last-path-pinned';
const ROLLING = 'last-path-rolling';
const RESERVED = [PIN, ROLLING, jira.MOVED];
export function prefixWarning(source) {
  if (source?.ciField?.kind === 'labels' && reservedPrefix(prefixOf(source))) {
    return 'The item prefix matches reserved labels. Last Path ignores last-path-pinned, last-path-rolling, last-path-moved, last-path-batch-* and last-path-downtime-* as items. Choose another prefix in setup.';
  }
}

export function mapping(input, catalogue) {
  const { startField, endField, ciField, ciPrefix = '', jql, pinJql = '', excludeRestricted = false } = input;
  if (typeof pinJql !== 'string' || pinJql.length > 16000) throw new Error('Enter a keep-in-place search of up to 16,000 characters.');
  if (typeof jql !== 'string' || !jql.trim() || jql.length > 16000) throw new Error('Enter a JQL query of up to 16,000 characters.');
  if (!jira.predicateOf(jql)) throw new Error('Enter a change search before ORDER BY.');
  if (pinJql.trim() && !jira.predicateOf(pinJql)) throw new Error('Enter a keep-in-place search before ORDER BY.');
  if (typeof excludeRestricted !== 'boolean') throw new Error('Choose whether to leave out work items with an issue security level.');
  const bind = (field, candidates, ci = false) => {
    const hit = catalogue ? candidates.find((f) => f.id === field?.id) : field;
    if (!hit || (ci && field?.kind != null && field.kind !== hit.kind) || !/^(?:customfield_\d+|labels|components)$/.test(hit.id) ||
        (!ci && !/^customfield_\d+$/.test(hit.id)) || (ci && !['text', 'labels', 'options', 'components', 'assets'].includes(hit.kind))) {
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
  const warning = prefixWarning({ ciField: field, ciPrefix });
  if (warning) throw new Error(warning);
  return { mode: 'jira', jql: jql.trim(), excludeRestricted, ...(pinJql.trim() ? { pinJql: pinJql.trim() } : {}), startField: start, endField: end, ciField: field,
    affectedServicesField: catalogue?.affectedServicesField ?? null, ciPrefix: field.kind === 'labels' ? ciPrefix : '', lastSync: null };
}

export const fieldNames = (source) => ({
  start: source.startField?.name ?? null, end: source.endField?.name ?? null, ci: source.ciField?.name ?? null,
});
// The pin always lives in Jira's system labels, even with a custom CI field.
export const isRolling = (labels, n = Number.MAX_SAFE_INTEGER) => parseWork(labels, n).rolling;
export const isPinned = (labels) => Array.isArray(labels) && labels.some((label) => lower(label) === PIN);
export function applyEditorLabels(current, rules, pinned) {
  const labels = current.filter((label) => !isWorkLabel(label) && (pinned === undefined || lower(label) !== PIN));
  return [...labels, ...rules, ...(pinned === true ? [PIN] : [])];
}
export const searchPinnedMessage = 'Pinned: Last Path will not move it (matches the keep-in-place search)';
export const pinnedMessage = 'Pinned: Last Path will not move it';
export const assetField = (s) => s.ciField.kind === 'assets' ? s.ciField.id : undefined;
// The new read-only context cannot affect a verdict. Discovering it on an
// existing installation must not invalidate all reviewed item versions.
const workFieldIds = (s) => [...new Set(['summary', 'status', 'resolution', s.startField.id, s.endField.id, s.ciField.id, 'labels'])];
export const fieldIds = (s) => s.affectedServicesField ? [...workFieldIds(s), s.affectedServicesField.id] : workFieldIds(s);
export function affectedValues(fields, source) {
  const value = source.affectedServicesField && fields[source.affectedServicesField.id];
  const list = value?.fieldId || Array.isArray(value?.value) ? value.value : value;
  return [].concat(list ?? []).filter((v) => v != null && (typeof v === 'object' ? Object.keys(v).length > 0 : String(v).trim()));
}
const declined = /\b(declined|cancelled|canceled|rejected|withdrawn|abandoned)\b/i;
const rejected = (f) => [f.status, f.resolution].some((v) => declined.test(v?.name || v || ''));

// Names can contain spaces. Match the longest complete name at a word
// boundary within each comma/semicolon/newline group. Duplicate names are
// ambiguous and stay unchecked. An exact id takes priority over a name.
export function ciMatcher(topology) {
  const exact = new Map(topology.cis.map((c) => [c.id, c]));
  const ids = new Map();
  const names = new Map();
  const assetNumbers = new Map();
  const assetIndex = new Map();
  function add(map, key, id) {
    const k = lower(key).replace(/\s+/g, ' ');
    if (k) map.set(k, map.has(k) && map.get(k) !== id ? null : id);
  }
  for (const [index, c] of topology.cis.entries()) {
    add(ids, c.id, c.id);
    add(names, c.name, c.id);
    if (c.assetKey) add(ids, c.assetKey, c.id);
    // Ordinary map ids such as web-1 are not Assets keys. A second
    // schema with the same object number makes the reference ambiguous.
    const number = /^[A-Z][A-Z0-9_]*-(\d+)$/.exec(c.assetKey || c.id)?.[1];
    if (number) {
      add(assetNumbers, number, c.id);
      assetIndex.set(c.id, index);
    }
  }
  const resolve = (v) => {
    const k = lower(v).replace(/\s+/g, ' ');
    if (exact.has(String(v).trim())) return String(v).trim();
    return ids.has(k) ? ids.get(k) : names.get(k);
  };
  const width = Math.max(1, ...[...ids.keys(), ...names.keys()].map((k) => k.split(' ').length));
  function parse(value, source, visit, assetRefs) {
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
        let joined = false;
        for (let i = 0; i < words.length;) {
          let n = Math.min(width, words.length - i);
          while (n > 1 && !resolve(words.slice(i, i + n).join(' '))) n--;
          // Only standalone connectors between items are punctuation.
          // Keep a longer mapped name intact and never swallow an id.
          if (n === 1 && i > 0 && i + 1 < words.length && /^(and|&|y)$/i.test(words[i]) && !ids.has(lower(words[i]))) {
            joined = true;
            i++;
            continue;
          }
          const last = matches[i + n - 1];
          const gap = !joined && i && group.slice(matches[i - 1].index + words[i - 1].length, matches[i].index);
          joined = false;
          accept(words.slice(i, i + n).join(' '), group.slice(matches[i].index, last.index + last[0].length), gap);
          i += n;
        }
      }
    } else {
      const entries = [].concat(value ?? []);
      const assets = source.ciField.kind === 'assets' && entries.map((entry) => jira.assetAttributes(entry, source.ciField.id));
      // A number alone is useful only if it denotes one qualified object
      // here and one map key. Check the entire field before admitting any
      // bare suffix, even if one of its namesakes has been expanded.
      const owners = new Map();
      const inferred = new Set();
      const explicit = new Set();
      if (assets) for (const { number, identity } of assets) {
        if (number) owners.set(number, owners.has(number) && owners.get(number) !== identity ? null : identity);
      }
      for (const [index, entry] of entries.entries()) {
        if (assets) {
          const { label, key, number, conflict } = assets[index];
          const byKey = key && resolve(key);
          // For imported items, a label may itself look like the key of
          // a different object. An exact recorded pair disambiguates it.
          const recorded = exact.get(byKey);
          const pair = recorded?.assetKey && lower(recorded.assetKey) === lower(key) && lower(recorded.name) === lower(label);
          const byLabel = pair ? byKey : label && resolve(label);
          const knownKey = exact.get(byLabel || byKey)?.assetKey;
          const unidentified = number ? `(Assets object ${number})` : '(unidentified Assets object)';
          if (entry?.unverifiedAsset || conflict) unknown.add(unidentified);
          else if ((byLabel && byKey && byLabel !== byKey) || (key && knownKey && lower(key) !== lower(knownKey))) {
            // Never put either recognized id into the unknown list. That
            // list travels with the CIs into the engine's unchecked verdict.
            unknown.add(number ? `(Assets object ${number}: label and key disagree)` : '(Assets label and key disagree)');
          } else {
            const id = byLabel || byKey || (!label && !key && owners.get(number) && assetNumbers.get(number));
            if (id) {
              cis.add(id);
              (byLabel || byKey ? explicit : inferred).add(id);
            } else unknown.add(label || key || unidentified);
          }
        } else if (source.ciField.kind === 'labels') {
          const prefix = prefixOf(source);
          if (lower(entry) === PIN || lower(entry) === jira.MOVED || workLabels([entry]).length) visit?.(null, entry);
          else if (typeof entry === 'string' && entry.toLowerCase().startsWith(lower(prefix)) && entry.length > prefix.length) {
            accept(entry.slice(prefix.length), entry);
          } else visit?.(null, entry);
        } else {
          const text = entry?.name ?? entry?.value ?? entry?.id ?? entry;
          accept(resolve(text) ? text : resolve(entry?.id) ? entry.id : text, entry);
        }
      }
      // Keep only the CI's position in this map, an opaque identity
      // tag and an optional inference flag. This avoids storing a
      // workspace id or duplicating arbitrarily long keys. Map imports
      // rebind the positions before publishing the new map.
      if (assetRefs) for (const [number, owner] of owners) {
        const id = assetNumbers.get(number);
        if (!id) continue;
        const ref = [assetIndex.get(id), owner ? createHash('sha256').update(owner).digest('base64url').slice(0, 16) : null];
        if (inferred.has(id) && !explicit.has(id)) ref.push(1);
        assetRefs.push(ref);
      }
    }
    return { cis: [...cis], unknown: [...unknown] };
  }
  return { resolve, parse, name: (id) => exact.get(id)?.name || id, label: (id) => /\s/.test(id) ? exact.get(id)?.assetKey || id : id };
}

// A second workspace can appear on another issue or a later search
// page. Treat the number as ambiguous throughout this schedule. A fresh
// complete search can restore a unique match after the conflict leaves.
export function ambiguousAssets(rows) {
  const owners = new Map();
  const ambiguous = new Set();
  for (const row of rows) for (const [index, owner] of row.assetRefs || []) {
    if (!owner || (owners.has(index) && owners.get(index) !== owner)) ambiguous.add(index);
    owners.set(index, owner);
  }
  return ambiguous;
}

export function checkAssets(row, ambiguous, topology) {
  if (!row.assetRefs || !ambiguous.size) return row;
  const known = new Set(row.cis);
  const ids = new Set();
  for (const [index, , inferred] of row.assetRefs) {
    if (!inferred || !ambiguous.has(index)) continue;
    const id = topology.cis[index]?.id;
    if (known.has(id)) ids.add(id);
  }
  if (!ids.size) return row;
  const cis = row.cis.filter((id) => !ids.has(id));
  const missing = [...ids].map((id) => {
    const key = topology.cis.find((c) => c.id === id)?.assetKey || id;
    return `(Assets object ${key.split('-').at(-1)})`;
  });
  if (row.unknown) return { ...row, cis, unknown: [...new Set([...row.unknown, ...missing])] };
  return { ...row, cis: [...new Set([...cis, ...missing])] };
}

export const retentionCutoff = () => Date.now() - 14 * 86400000;
export function parseIssue(issue, source, matcher, settings, prior) {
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
  // Keep the actual label in the version check. Once rollback ends, a
  // later label edit cannot change this occurrence's recorded mode. A
  // rescheduled occurrence takes the new label on the read after the PUT.
  const labels = workLabels(f.labels);
  const historical = prior?.origin === 'jira' && prior.start === start && prior.end === end &&
    end + (prior.bufferMin ?? settings.bufferMin ?? 30) * 60000 <= Date.now();
  const version = createHash('sha256').update(JSON.stringify([
    jira.sourceJql(source), source.ciPrefix, ...workFieldIds(source).slice(1),
    Number.isFinite(start) ? start : a, Number.isFinite(end) ? end : b,
    f[source.ciField.id], f.status?.name ?? f.status, f.resolution?.name ?? f.resolution, pinned, ...labels.map((label) => label === ROLLING ? true : label),
  ])).digest('hex');
  const assetRefs = [];
  const items = matcher.parse(f[source.ciField.id], source, undefined, assetRefs);
  const servicesOnly = !items.cis.length && !items.unknown.length && affectedValues(f, source).length > 0;
  const work = historical ? workFields(prior) : parseWork(labels, items.cis.length + items.unknown.length, start, end);
  const jiraOpen = jira.openStatus(f.status);
  const partialDates = problem === 'noDates' && !!(a || b);
  const possiblyActive = problem === 'noDates' && !a && !b && mayBeUnderWay(f.status);
  const category = f.status?.statusCategory;
  const notStarted = category?.key ? /^new$/i.test(category.key) : String(category?.id) === '2';
  const unscopedUndated = (problem === 'badDates' || partialDates || possiblyActive) && !items.cis.length &&
    jiraOpen !== false && !notStarted && !(start > Date.now()) &&
    !(end + (prior?.bufferMin ?? settings.bufferMin ?? 30) * 60000 <= Date.now());
  return { version, pinned, jiraOpen, ...work, ...(Array.isArray(f.labels) ? { labelRules: labels } : {}),
    key: issue.key, summary: f.summary || issue.key, start: Number.isFinite(start) ? start : null,
    end: Number.isFinite(end) ? end : null, ...items, ...(servicesOnly ? { servicesOnly } : {}),
    ...(itemFieldBlank(f[source.ciField.id], source) ? { itemsBlank: true } : {}),
    ...(assetRefs.length ? { assetRefs } : {}), ...(problem ? { problem } : {}),
    ...(partialDates && { partialDates }), ...(possiblyActive && { possiblyActive }),
    ...(unscopedUndated && { unscopedUndated }) };
}

export function rowFrom(id, parsed, prior) {
  // Retain unrecognized values for the engine's existing unchecked verdict.
  // A blank CI field supplies no evidence that the work is safe either.
  const { key, summary, start, end, cis, unknown, pinned } = parsed;
  const items = [...cis, ...unknown];
  const searchPinned = parsed.searchPinned ?? prior?.searchPinned ?? false;
  const row = { ...prior, id, key, summary, start, end, pinned: pinned || searchPinned,
    ...(searchPinned || prior?.searchPinned != null ? { searchPinned, labelPinned: pinned } : {}), origin: 'jira', jiraVersion: parsed.version, cis: items.length ? items : ['(no configuration items)'] };
  if (parsed.jiraOpen !== undefined) row.jiraOpen = parsed.jiraOpen;
  // Never persist the native service names or ids. A direct user read in
  // the sidebar provides them, independently from this coverage flag.
  if (parsed.servicesOnly) row.servicesOnly = true;
  else delete row.servicesOnly;
  if (parsed.itemsBlank) row.itemsBlank = true;
  else delete row.itemsBlank;
  replaceWork(row, parsed);
  if (parsed.assetRefs) row.assetRefs = parsed.assetRefs;
  else delete row.assetRefs;
  return row;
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
export function ciValue(source, row, current, metadata, matcher) {
  const { ciField } = source;
  const keep = [];
  const add = new Set(row.cis);
  const aliases = [ciField.id, lower(ciField.name), ciField.id.replace(/^customfield_(\d+)$/, 'cf[$1]')];
  const required = new Set(ciField.kind === 'labels' ? [...literals(source.jql), ...literals(source.pinJql || '')]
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
    const added = [...add].map((id) => prefixOf(source) + matcher.label(id));
    if (workLabels(added).length) throw new Error('That label is reserved for rolling batches or downtime. Choose another item prefix.');
    if (isPinned(added)) throw new Error('The label last-path-pinned is reserved. Choose another item prefix.');
    if (added.some((label) => lower(label) === jira.MOVED)) throw new Error('The label last-path-moved is reserved. Choose another item prefix.');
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

export const demoDowntimeLabel = (minutes) => `last-path-downtime-${minutes}m`;

export function demoFields(source, row) {
  // Downtime always lives in system labels, even with a text CI field
  // or a local schedule. Build that field once so CI labels survive.
  const labels = ['last-path-demo'];
  if (row.downtimeMin) labels.push(demoDowntimeLabel(row.downtimeMin));
  if (!source) return { labels };
  const fields = { ...dateFields(source, row), labels };
  if (assetField(source)) return fields;
  const ci = source.ciField;
  if (ci.kind === 'labels') {
    fields[ci.id] = [...(ci.id === 'labels' ? labels : []), ...row.cis.map((id) => prefixOf(source) + id)];
  } else fields[ci.id] = row.cis.join(', ');
  return fields;
}

export const changedMessage = 'This work item changed in Jira, so please check it again.';
export function matchesRow(before, previous) {
  return !before.problem && sameWork(before, previous) && before.start === previous.start && before.end === previous.end &&
    (!previous.jiraVersion || before.version === previous.jiraVersion) && sameItems(rowFrom(previous.id, before).cis, previous.cis);
}

export async function writeIssue(source, row, topology, {
  deadline, readBy = deadline, confirmBy = deadline, previous, missing, settings = {}, demo = false, datesOnly = false, guard,
  demoDowntimeMin, expectedKey, editorLabels,
} = {}) {
  // Include Jira's update time for the two direct reads only. A site
  // rule can inspect fields outside the mapped set. Keep this out of
  // the stored version so a comment cannot invalidate an older plan.
  const ids = source.pinJql ? [...fieldIds(source), 'updated'] : fieldIds(source);
  const restore = [];
  if (demo && !datesOnly) restore.push('last-path-demo');
  if (demo && demoDowntimeMin) restore.push(demoDowntimeLabel(demoDowntimeMin));
  const matcher = ciMatcher(topology);
  // A single-issue read cannot disprove an ambiguity found elsewhere.
  const reviewed = previous || missing;
  const blocked = new Set();
  for (const [index, , inferred] of reviewed?.assetRefs || []) {
    if (inferred && !reviewed.cis.includes(topology.cis[index]?.id)) blocked.add(index);
  }
  const parse = (issue) => checkAssets(parseIssue(issue, source, matcher, settings, previous), blocked, topology);
  const current = await jira.issueFields(row.id, ids, readBy, demo, assetField(source));
  const before = parse(current);
  // A Jira transfer can preserve every mapped field and the issue id.
  // The reviewed key must still identify this project on the first read
  // as well as on the last check before the date write.
  if (expectedKey && current.key !== expectedKey) throw Object.assign(new Error(changedMessage), { conflict: before });
  // A demo rollover can discover a new pin after its initial bulk read.
  // Keep the actual Jira occurrence instead of falling back to shifted dates.
  if (demo && datesOnly && before.pinned && !before.problem) {
    return { row: rowFrom(row.id, before, row), written: false };
  }
  // JQL indexing may lag. Check the direct read again immediately before a
  // date edit, including plans created before a pin was added.
  if (before.start !== row.start || before.end !== row.end) {
    if (!Array.isArray(current.fields.labels)) throw new Error('Jira could not confirm the pin label. Check the work item again.');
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
  const editItems = !assetField(source) && !datesOnly && (demo || !sameItems(before.cis, row.cis));
  if (editItems) {
    if (current.fields[ci.id] === undefined) throw new Error(`Jira did not return ${ci.name}. Check access before replacing items.`);
    const meta = ['options', 'components'].includes(ci.kind) ? (await jira.editFields(row.id, deadline))?.fields?.[ci.id] : null;
    if (ci.kind === 'options' && !meta) throw new Error(`${ci.name} is not on the edit screen of this work item.`);
    fields[ci.id] = demo && ci.kind === 'text' ? row.cis.join(', ') : ciValue(source, row, current.fields[ci.id], meta, matcher);
  }
  const labelEdits = [];
  if (editorLabels) {
    const labels = current.fields.labels;
    if (!Array.isArray(labels)) throw new Error('Jira did not return the labels. Check the work item again.');
    const requested = applyEditorLabels(fields.labels ?? labels, editorLabels.rules, editorLabels.pinned);
    if (fields.labels) fields.labels = requested;
    else {
      labelEdits.push(...labels.filter((label) => !requested.includes(label)).map((remove) => ({ remove })));
      labelEdits.push(...requested.filter((label) => !labels.includes(label)).map((add) => ({ add })));
    }
  }
  // A full demo reset owns this marker, a week rollover does not.
  // Jira accepts either a replacement or incremental edits on Labels.
  const reset = demo && !datesOnly;
  if (reset && current.fields.labels?.includes(jira.MOVED)) {
    if (fields.labels) fields.labels = fields.labels.filter((label) => label !== jira.MOVED);
    else labelEdits.push({ remove: jira.MOVED });
  }
  for (const label of restore) {
    if (!Array.isArray(current.fields.labels)) throw new Error('Jira did not return the demo labels.');
    if (current.fields.labels.includes(label)) continue;
    // Jira permits a field in either "fields" or "update", never both.
    if (fields.labels) fields.labels.push(label);
    else labelEdits.push({ add: label });
  }
  if (!Object.keys(fields).length && !labelEdits.length) return { row: rowFrom(row.id, before, row), written: false };
  const chosen = [source.startField, source.endField, ci];
  if (!demo && source.pinJql && (before.start !== row.start || before.end !== row.end)) {
    const hits = await jira.pinMatches(source.pinJql, [row.id], readBy);
    if (hits.has(row.id)) throw Object.assign(new Error(searchPinnedMessage), { conflict: { ...before, searchPinned: true } });
  }
  if (guard) await guard();
  if (!demo) {
    // Metadata, app-side pin lookup and revision checks can take seconds.
    // Re-read *all* protected inputs as the caller after those waits.
    // Keep the local revision guard too. These reads cannot make a Jira
    // edit atomic with an external update inside the final request.
    const live = await jira.issueFields(row.id, ids, readBy, false, assetField(source));
    const latest = parse(live);
    if (before.start !== row.start || before.end !== row.end) {
      if (!Array.isArray(live.fields.labels)) throw new Error('Jira could not confirm the pin label. Check the work item again.');
      if (latest.pinned) throw Object.assign(new Error(pinnedMessage), { conflict: latest });
    }
    if (latest.key !== before.key || latest.version !== before.version || live.fields.updated !== current.fields.updated ||
        (Array.isArray(current.fields.labels) && (!Array.isArray(live.fields.labels) || !sameItems(live.fields.labels, current.fields.labels)))) {
      throw Object.assign(new Error(changedMessage), { conflict: latest });
    }
    if (guard) await guard();
  }
  // Use the same confirmation for a normal sidebar edit and for a
  // recovery read after a lost receipt. Dates alone cannot confirm a CI
  // edit. The caller must also preserve previously unmapped values.
  const confirm = (parsed) => {
    if (!parsed || parsed.problem || parsed.start !== row.start || parsed.end !== row.end ||
        !sameItems(parsed.cis, assetField(source) || (datesOnly && !demo) ? before.cis : row.cis) ||
        (!demo && before.unknown.some((v) => !parsed.unknown.includes(v)))) return;
    if (editorLabels && (!parsed.labelRules || !sameItems(parsed.labelRules, editorLabels.rules) ||
        (editorLabels.pinned !== undefined && parsed.pinned !== editorLabels.pinned))) return;
    return rowFrom(row.id, parsed, row);
  };
  const pending = (e) => Object.assign(e, { ambiguous: true, writePending: true, confirm });
  const markMoved = datesOnly && !demo && !current.fields.labels?.includes(jira.MOVED);
  if (markMoved) labelEdits.push({ add: jira.MOVED });
  try { await jira.updateFields(row.id, fields, deadline, demo, labelEdits); }
  catch (e) {
    if (jira.uncertainWrite(e)) throw pending(e);
    if (markMoved && e.body?.errors?.labels) throw new Error('Jira refused the last-path-moved label. Check that Labels is editable before trying again.');
    if (editorLabels && e.body?.errors?.labels) throw new Error('Jira could not update the work settings. Check that Labels is editable on this work item.');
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
  const fresh = await jira.issueFields(row.id, ids, confirmBy, demo, assetField(source))
    .catch((e) => { throw pending(e); });
  const parsed = parse(fresh);
  // A simultaneous item change cannot undo the date confirmation, but
  // the next move needs a new analysis. Report a missing label separately.
  if (datesOnly && !demo && parsed.start === row.start && parsed.end === row.end) {
    const changed = !!parsed.problem || parsed.pinned || !sameItems(workLabels(fresh.fields.labels), workLabels(current.fields.labels)) || parsed.rolling !== before.rolling || parsed.batchSize !== before.batchSize || !sameItems(parsed.cis, before.cis) || !sameItems(parsed.unknown, before.unknown);
    return { row: rowFrom(row.id, parsed, row), written: true, changed, parsed, labelled: fresh.fields.labels?.includes(jira.MOVED) === true };
  }
  const confirmed = confirm(parsed);
  if (!confirmed || restore.some((label) => !fresh.fields.labels?.includes(label)) ||
      (reset && fresh.fields.labels?.includes(jira.MOVED))) {
    throw Object.assign(new Error('Jira did not confirm the requested field values. Re-check the work item.'), { conflict: parsed });
  }
  return { row: confirmed, written: true };
}
