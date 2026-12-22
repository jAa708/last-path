'use strict';

const { isDeepStrictEqual } = require('node:util');
const { importMap, LIMITS } = require('./extras.js');

const kinds = ['cis', 'groups', 'services'];
const kindOf = new Map([['ci', 'cis'], ['group', 'groups'], ['service', 'services']]);
const labelOf = { cis: 'CI', groups: 'Group', services: 'Service' };
const settingNames = {
  ci: ['type', 'dc'],
  group: ['k'],
  service: ['users', 'costPerHour', 'offHoursCostPerHour'],
};
const perKind = (build = () => []) => Object.fromEntries(kinds.map((kind) => [kind, build(kind)]));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (id) => /^[A-Za-z0-9._-]+$/.test(id);

// CSV can contain line breaks inside a quoted name. Record the physical
// start line and resume at the next record after a malformed field.
function* csvRecords(text, errors) {
  const parts = text.split(/(\r\n|\n|\r)/);
  for (let i = 0; i < parts.length; i += 2) {
    if (!parts[i].trim() || parts[i].trimStart().startsWith('#')) continue;
    const line = i / 2 + 1;
    const fields = [];
    let field = '';
    let inQuotes = false;
    let closed = false;
    let quoted = false;
    let error;
    for (;;) {
      const part = parts[i];
      for (let j = 0; j < part.length; j += 1) {
        const character = part[j];
        if (inQuotes) {
          if (character !== '"') field += character;
          else if (part[j + 1] === '"') { field += '"'; j += 1; }
          else { inQuotes = false; closed = true; }
        } else if (character === ',') {
          fields.push(closed ? field : field.trim());
          field = '';
          closed = false;
        } else if (closed) {
          if (character.trim()) error = 'Unexpected text after a closing quote.';
        } else if (character === '"') {
          if (field.trim()) error = 'Unexpected quote in an unquoted field.';
          field = '';
          quoted = true;
          inQuotes = true;
        } else field += character;
        if (error) break;
      }
      if (error || !inQuotes) break;
      if (i + 1 >= parts.length) { error = 'Unclosed double quote.'; break; }
      field += parts[i + 1];
      i += 2;
    }
    if (error) errors.push({ line: error === 'Unclosed double quote.' ? line : i / 2 + 1, message: error });
    else yield { line, fields: [...fields, closed ? field : field.trim()], quoted };
  }
}

function csvSettings(type, value, line, warnings) {
  const names = settingNames[type];
  const settings = {};
  // Ignore separators inside a quoted setting value and keep the quotes
  // themselves, as in the original four-column map format.
  const pairs = value.match(/(?:=[ \t]*"(?:[^"\\]|\\.|"")*"|[^;])+|;/g) || [];
  for (const pair of pairs) {
    if (pair === ';' || !pair.trim()) continue;
    const eq = pair.indexOf('=');
    const key = (eq < 0 ? pair : pair.slice(0, eq)).trim();
    const name = names.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    if (name) settings[name] = eq < 0 ? '' : pair.slice(eq + 1).trim();
    else warnings.push('Line ' + line + ': ' + JSON.stringify(key) + ' was ignored. Use ' + names.join(', ') + '.');
  }
  return settings;
}

// setup can export a structured CSV when a legacy row would lose data.
function unescapeCell(value) {
  return /^'([\s\u0000-\u001f]*[=+@'＝＋－＠-]|[\t\r\n])/u.test(value) ? value.slice(1) : value;
}

function structuredSettings(value) {
  if (!value.startsWith('base64:')) return JSON.parse(value);
  const encoded = value.slice(7);
  const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  if (Buffer.from(decoded).toString('base64url') !== encoded) throw new Error('Invalid encoded row');
  return JSON.parse(decoded);
}

function addEntry(entries, seen, kind, row, location, errors) {
  if (seen.has(row.id)) {
    const idLocation = location.path ? { path: location.path + '.id' } : location;
    errors.push({ ...idLocation, message: 'Duplicate id ' + JSON.stringify(row.id) + '.' });
    return;
  }
  seen.set(row.id, kind);
  entries[kind].push({ row, location, fields: new Map() });
}

function readCsv(text, current, errors, warnings) {
  const entries = perKind();
  const seen = new Map();
  const relations = [];
  let columns;
  let root = { line: 1 };
  for (const { line, fields, quoted } of csvRecords(text, errors)) {
    if (!columns) {
      root = { line };
      const lower = fields.map((field) => field.toLowerCase());
      const extended = lower.join(',') === 'type,id,name,extra-json';
      if (lower.includes('type') && lower.includes('id')) {
        columns = { type: lower.indexOf('type'), id: lower.indexOf('id'), name: lower.indexOf('name'),
          extra: extended ? 3 : lower.indexOf('extra'), extended };
        continue;
      }
      errors.push({ line, message: 'The first row must be the header type,id,name,extra.' });
      columns = { type: 0, id: 1, name: 2, extra: 3 };
    }
    if (columns.extended && fields.length !== 4) {
      errors.push({ line, message: 'Expected four columns including extra-json.' });
      continue;
    }
    if (!quoted && fields.length > 4 && columns.type === 0 && columns.id === 1 && columns.name === 2) {
      const last = fields.at(-1);
      const hasSettings = last.includes('=') || last === '';
      fields.splice(2, fields.length - 2, fields.slice(2, hasSettings ? -1 : undefined).join(', '), hasSettings ? last : '');
      warnings.push('Line ' + line + ': Extra columns were read as part of the name. Put names with commas in double quotes.');
    } else if (fields.length > 4) warnings.push('Line ' + line + ': Columns after the fourth were ignored.');
    const type = (fields[columns.type] || '').toLowerCase();
    const kind = kindOf.get(type);
    const relation = type === 'member' || type === 'depends';
    const rawId = fields[columns.id] || '';
    const id = columns.extended ? unescapeCell(rawId) : rawId;
    const name = fields[columns.name] || '';
    const extra = fields[columns.extra] || '';
    if (!kind && !relation) {
      errors.push({ line, message: 'Unknown row type ' + JSON.stringify(type) + '. Use service, ci, group, member or depends.' });
    } else if (!id || (!validId(id) && !(columns.extended && type === 'ci'))) {
      errors.push({ line, message: 'Invalid id ' + JSON.stringify(id) + '. Use letters, digits, dots, underscores and hyphens.' });
    } else if (columns.extended) {
      let settings;
      try { settings = structuredSettings(extra); } catch { /* Report each invalid row below. */ }
      if (relation || !object(settings) || Object.hasOwn(settings, 'id')) {
        errors.push({ line, message: 'Use extra-json for settings and dependencies. Keep the id in its own column.' });
      } else addEntry(entries, seen, kind, { ...settings, id, name: name ? unescapeCell(name) : settings.name }, { line }, errors);
    } else if (relation) {
      if (!name) errors.push({ line, message: 'The third column must name the member or dependency.' });
      else relations.push({ type, id, names: name.split('+').map((value) => value.trim()), line });
    } else {
      const settings = csvSettings(type, extra, line, warnings);
      addEntry(entries, seen, kind, { id, name, ...settings }, { line }, errors);
    }
  }
  if (!columns) errors.push({ ...root, message: 'The file must start with the header type,id,name,extra.' });
  applyRelations(entries, seen, current, relations, errors, warnings);
  return { entries, root };
}

function applyRelations(entries, seen, current, relations, errors, warnings) {
  const existing = new Map(kinds.flatMap((kind) => (current?.[kind] || []).map(({ id }) => [id, kind])));
  const reference = (id) => {
    if (/^(ci|grp):/.test(id)) return id;
    return (seen.get(id) === 'groups' || (!seen.has(id) && existing.get(id) === 'groups') ? 'grp:' : 'ci:') + id;
  };
  const owners = new Map([...entries.groups, ...entries.services].map((entry) => [entry.row.id, {
    entry, members: [], dependencies: new Map(),
  }]));
  for (const { type, id, names, line } of relations) {
    const owner = owners.get(id);
    if (!owner || (type === 'member' && seen.get(id) !== 'groups')) {
      errors.push({ line, message: type === 'member' ? 'Add a group row for ' + JSON.stringify(id) + '.'
        : 'Add a service or group row for ' + JSON.stringify(id) + '.' });
      continue;
    }
    const nodes = names.map(reference);
    if (type === 'member') owner.members.push({ node: nodes.length === 1 ? nodes[0] : { all: nodes }, line });
    else {
      for (const node of nodes) {
        if (owner.dependencies.has(node)) warnings.push('Line ' + line + ': A repeated dependency was ignored.');
        else owner.dependencies.set(node, line);
      }
    }
  }
  let expansion = 0;
  for (const [id, { entry, members, dependencies }] of owners) {
    const { row, fields, location } = entry;
    const refs = [...dependencies.keys()];
    if (seen.get(id) === 'services') {
      if (!refs.length) continue;
      row.structure = { all: refs };
      refs.forEach((node, i) => fields.set('.structure.all[' + i + ']', dependencies.get(node)));
    } else {
      if (!members.length) continue;
      if (refs.length) expansion += members.length * (Buffer.byteLength(JSON.stringify(refs)) - 1);
      if (expansion > LIMITS.bytes && refs.length) {
        errors.push({ ...location, message: 'The group dependencies expand the service map beyond the storage limit.' });
        continue;
      }
      row.of = members.map(({ node, line }, i) => {
        const path = '.of[' + i + ']';
        fields.set(path, line);
        if (!refs.length) return node;
        const member = typeof node === 'string' ? [node] : node.all;
        refs.forEach((ref, j) => fields.set(path + '.all[' + (member.length + j) + ']', dependencies.get(ref)));
        return { all: [...member, ...refs] };
      });
    }
  }
}

function readJson(text, errors) {
  const entries = perKind();
  const seen = new Map();
  let root = { path: '$' };
  let draft;
  try { draft = JSON.parse(text); }
  catch (error) {
    errors.push({ ...root, message: 'The JSON could not be read. ' + error.message });
    return { entries, root };
  }
  if (object(draft) && draft.topology && !draft.cis) {
    draft = draft.topology;
    root = { path: '$.topology' };
  }
  if (!object(draft)) {
    errors.push({ ...root, message: 'The JSON must be an object with cis, groups and services.' });
    return { entries, root };
  }
  for (const kind of kinds) {
    const list = draft[kind];
    const path = root.path + '.' + kind;
    if (list == null) continue;
    if (!Array.isArray(list)) {
      errors.push({ path, message: 'Expected a list.' });
      continue;
    }
    list.forEach((row, index) => {
      const location = { path: path + '[' + index + ']' };
      if (!object(row) || typeof row.id !== 'string' || !row.id) {
        errors.push({ path: location.path + '.id', message: 'Expected an id made of text.' });
      } else addEntry(entries, seen, kind, row, location, errors);
    });
  }
  return { entries, root };
}

function at(entry, suffix = '') {
  if (entry.location.path) return { path: entry.location.path + suffix };
  if (entry.fields.has(suffix)) return { line: entry.fields.get(suffix) };
  for (const [field, line] of entry.fields) {
    if (suffix.startsWith(field + '.') || suffix.startsWith(field + '[')) return { line };
  }
  return entry.location;
}

function short(value) {
  const json = JSON.stringify(value);
  return json?.length > 60 ? json.slice(0, 57) + '...' : json ?? String(value);
}

function indexNodes(entry) {
  const byMessage = new Map();
  const add = (message, path) => {
    if (!byMessage.has(message)) byMessage.set(message, []);
    byMessage.get(message).push(path);
  };
  const walk = (node, path) => {
    if (node?.id != null) {
      add('invalid id ' + short(node.id) + ". Use only letters A-Z or a-z, digits, '.', '_' and '-'.", path + '.id');
    }
    if (typeof node === 'string' && /^(ci|grp):/.test(node)) {
      const id = node.slice(node.indexOf(':') + 1);
      const kind = node.startsWith('ci:') ? 'item' : 'group';
      add("unknown reference '" + id + "' (no " + kind + ' has that id).', path);
      add('invalid id ' + short(id) + ". Use only letters A-Z or a-z, digits, '.', '_' and '-'.", path);
    } else if (Array.isArray(node?.all)) {
      if (!node.all.length) add('an empty series.', path + '.all');
      node.all.forEach((child, i) => walk(child, path + '.all[' + i + ']'));
    } else if (Array.isArray(node?.of)) {
      const n = node.of.length;
      if (!n) add('the group has no members.', path + '.of');
      else if (!Number.isInteger(node.k) || node.k < 1 || node.k > n) {
        add('k must be a whole number from 1 to ' + n + ', not ' + short(node.k) + '.', path + '.k');
      }
      node.of.forEach((child, i) => walk(child, path + '.of[' + i + ']'));
    } else add('not a valid structure node (' + short(node) + ').', path);
  };
  if (entry.kind === 'groups') {
    const { k, of } = entry.row;
    walk({ k: k == null || k === '' ? 1 : typeof k === 'string' ? Number(k) : k, of: Array.isArray(of) ? of : [] }, '');
  } else walk(entry.row.structure, '.structure');
  return byMessage;
}

// The importer is the authority for topology rules. Its messages identify
// the owning entry. Index its nodes once, even when a draft contains many
// bad references in one service. Aggregate errors point to the draft root.
function locateErrors(messages, entries, root) {
  if (!messages.length) return [];
  const all = kinds.flatMap((kind) => entries[kind].map((entry) => ({ ...entry, kind })));
  const owner = new Map(all.filter(({ kind }) => kind !== 'cis')
    .map((entry) => [labelOf[entry.kind] + " '" + entry.row.id + "'", entry]));
  const positions = new Map();
  const indexed = new Map();
  return messages.map((message) => {
    const split = message.search(/':|' has no dependencies/);
    const prefix = split < 0 ? '' : message.slice(0, split + 1);
    const entry = owner.get(prefix);
    let location = root;
    if (entry) {
      const position = positions.get(message) || 0;
      positions.set(message, position + 1);
      if (!indexed.has(prefix)) indexed.set(prefix, indexNodes(entry));
      const paths = indexed.get(prefix).get(message.slice(split + 3));
      location = at(entry, paths?.[position] ?? (entry.kind === 'groups' ? '.of' : '.structure'));
    } else {
      const asset = all.find(({ row }) => row.assetKey != null && (message.startsWith('Assets key: invalid id ' + short(row.assetKey) + '.')
        || message.startsWith("Assets key '" + row.assetKey + "' identifies more than one item.")));
      const match = all.find(({ row, kind }) => message.startsWith((kind === 'cis' ? 'CI' : labelOf[kind].toLowerCase()) + ': invalid id ' + short(row.id) + '.')
        || message.startsWith("Duplicate id '" + row.id + "'")
        || (message.startsWith('Groups refer to each other in a loop: ') &&
          message.slice('Groups refer to each other in a loop: '.length, -1).split(' -> ').includes(row.id)));
      if (asset) location = at(asset, '.assetKey');
      else if (match) location = at(match, '.id');
      else if (root.path && message.includes('at least one service')) location = { path: root.path + '.services' };
      else if (root.path && message.includes('at least one configuration item')) location = { path: root.path + '.cis' };
    }
    return { ...location, message };
  });
}

function comparable(kind, row) {
  const { id } = row;
  const name = row.name || id;
  if (kind === 'cis') {
    return { id, name, type: row.type ?? '', dc: row.dc ?? '', ...(row.assetKey != null && { assetKey: row.assetKey }) };
  }
  if (kind === 'groups') {
    const k = row.k == null || row.k === '' ? 1 : Number(row.k);
    const assumed = row.k == null || row.k === '' || (k === 1 && row.kAssumed === true);
    return { id, name, k, of: row.of, ...(assumed && { kAssumed: true }) };
  }
  return { id, name, users: row.users ?? 0, costPerHour: row.costPerHour ?? 0, structure: row.structure,
    ...(row.offHoursCostPerHour != null && { offHoursCostPerHour: row.offHoursCostPerHour }) };
}

const blank = (value) => value == null || value === '';
const settingsToKeep = { cis: ['type', 'dc', 'assetKey'], services: ['users', 'costPerHour', 'offHoursCostPerHour'] };

// Drafts often repeat an item only to point at it. Nobody said the missing
// name, type, data centre, cost or minimum should go, so the saved one stays.
function keepSaved(kind, row, saved) {
  if (!saved) return row;
  const kept = { ...row };
  if ((blank(row.name) || row.name === row.id) && !blank(saved.name)) kept.name = saved.name;
  if (kind === 'groups') {
    const members = Array.isArray(row.of) ? row.of.length : 0;
    if (blank(row.k) && !blank(saved.k) && saved.k <= members) {
      kept.k = saved.k;
      if (saved.kAssumed) kept.kAssumed = true;
    }
  } else for (const name of settingsToKeep[kind]) if (blank(row[name]) && !blank(saved[name])) kept[name] = saved[name];
  return kept;
}

const membersOf = (group) => Array.isArray(group.of) && group.of.length > 1
  ? JSON.stringify(group.of.map((node) => JSON.stringify(node)).sort()) : null;

const partsOf = (node) => {
  if (typeof node === 'string') return [node];
  return Array.isArray(node?.all) && node.all.every((part) => typeof part === 'string') ? node.all : null;
};

// "db-1, db-2" is a shorter way to say "db-1 + storage a, db-2 + storage b".
// True when every drafted member sits inside a different saved member and at
// least one of them leaves something out.
function lessDetailed(row, saved) {
  if (!Array.isArray(row.of) || !Array.isArray(saved?.of) || !row.of.length || row.of.length !== saved.of.length) return false;
  const drafted = row.of.map(partsOf);
  const kept = saved.of.map(partsOf);
  if (drafted.includes(null) || kept.includes(null)) return false;
  const used = new Set();
  let shorter = false;
  for (const parts of drafted) {
    const inside = kept.flatMap((full, i) => parts.every((part) => full.includes(part)) ? [i] : []);
    if (inside.length !== 1 || used.has(inside[0])) return false;
    used.add(inside[0]);
    shorter ||= new Set(parts).size < new Set(kept[inside[0]]).size;
  }
  return shorter;
}

// Someone who describes a new service rarely knows what else its database
// needs. Dropping that part would hide the outages it explains, so the saved
// members stay. An administrator can still remove them in the map editor.
function keepMembers(entries, saved) {
  const kept = [];
  for (const { row } of entries.groups) {
    const group = saved.get(row.id);
    if (!group || !lessDetailed(row, group)) continue;
    row.of = group.of;
    row.name = group.name;
    kept.push({ id: group.id, name: group.name || group.id });
  }
  return kept;
}

// "Invoicing needs db-1 and db-2" when the map says that one covers for the
// other. It may be true, so the draft stands, but a person should look at it.
function needsBoth(entries, groups) {
  const notes = [];
  for (const { row } of entries.services) {
    const direct = new Set((Array.isArray(row.structure?.all) ? row.structure.all : [row.structure]).filter((node) => typeof node === 'string' && node.startsWith('ci:')));
    if (direct.size < 2) continue;
    for (const group of groups) {
      if (!Array.isArray(group.of) || Number(group.k ?? 1) >= group.of.length) continue;
      const hits = group.of.map((node) => (partsOf(node) || []).filter((part) => direct.has(part))).filter((parts) => parts.length);
      if (hits.length < 2) continue;
      const items = hits.map((parts) => parts[0].slice(3)).join(' and ');
      notes.push(JSON.stringify(row.name || row.id) + ' needs ' + items + ' at the same time here. In ' + JSON.stringify(group.name || group.id)
        + ' they cover for each other. If that is what you mean, depend on ' + group.id + ' instead.');
    }
  }
  return notes;
}

// A second group with the same members would ask for the same minimum twice,
// and the two answers could drift apart. Point the draft at the saved group.
function reuseGroups(entries, saved) {
  const byMembers = new Map();
  for (const group of saved.values()) {
    const key = membersOf(group);
    if (key) byMembers.set(key, byMembers.has(key) ? null : group);
  }
  const target = new Map();
  const reused = [];
  entries.groups = entries.groups.filter(({ row }) => {
    const detailed = saved.has(row.id) || byMembers.get(membersOf(row)) ? [] : [...saved.values()].filter((group) => lessDetailed(row, group));
    const match = saved.has(row.id) ? null : byMembers.get(membersOf(row)) || (detailed.length === 1 ? detailed[0] : null);
    const silent = match && (blank(row.k) || row.kAssumed === true);
    if (!match || (!silent && Number(row.k) !== Number(match.k ?? 1))) return true;
    target.set('grp:' + row.id, 'grp:' + match.id);
    reused.push({ name: row.name || row.id, id: match.id, savedName: match.name || match.id, ...(detailed.length === 1 && { detailed: true }) });
    return false;
  });
  if (!target.size) return reused;
  const point = (node) => {
    if (typeof node === 'string') return target.get(node) || node;
    if (Array.isArray(node?.all)) return { ...node, all: node.all.map(point) };
    if (Array.isArray(node?.of)) return { ...node, of: node.of.map(point) };
    return node;
  };
  for (const { row } of entries.groups) if (Array.isArray(row.of)) row.of = row.of.map(point);
  for (const { row } of entries.services) if (row.structure !== undefined) row.structure = point(row.structure);
  return reused;
}

function mergeMap(current, text) {
  const input = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
  const head = input.trimStart()[0];
  const format = head === '{' || head === '[' ? 'json' : 'csv';
  const errors = [];
  const warnings = [];
  const { entries, root } = format === 'json' ? readJson(input, errors) : readCsv(input, current, errors, warnings);
  const originals = perKind((kind) => new Map((current?.[kind] || []).map((row) => [row.id, row])));
  const kept = keepMembers(entries, originals.groups);
  for (const { name } of kept) {
    warnings.push(JSON.stringify(name) + ' has more detail on the map than in the draft. Its saved members stay.');
  }
  const reused = reuseGroups(entries, originals.groups);
  for (const { name, savedName, detailed } of reused) {
    warnings.push(JSON.stringify(name) + (detailed ? ' is on the map with more detail as ' : ' has the same members as ') + JSON.stringify(savedName)
      + (detailed ? '. The draft uses that group.' : ', which is already on the map. The draft uses that group.'));
  }
  const topology = perKind((kind) => {
    const merged = new Map(originals[kind]);
    // Replacing an existing key preserves that entry's place in the map.
    for (const { row } of entries[kind]) merged.set(row.id, keepSaved(kind, row, originals[kind].get(row.id)));
    return [...merged.values()];
  });
  const doubts = needsBoth(entries, topology.groups);
  warnings.push(...doubts);
  const result = importMap(topology);
  errors.push(...locateErrors(result.report.errors, entries, root));
  const ok = errors.length === 0;
  const added = perKind();
  const changed = perKind();
  if (ok) for (const kind of kinds) {
    const drafted = new Set(entries[kind].map(({ row }) => row.id));
    for (const row of result.topology[kind]) {
      const { id, name } = row;
      if (!drafted.has(id)) continue;
      const old = originals[kind].get(id);
      if (!old) added[kind].push({ id, name });
      else if (!isDeepStrictEqual(comparable(kind, old), row)) changed[kind].push({ id, name });
    }
  }
  return { ...result, ok, format, topology: ok ? result.topology : null, suggestions: ok ? result.suggestions : [], errors, added, changed, reused: ok ? reused : [], kept: ok ? kept : [], doubts: ok ? doubts : [],
    report: { ...result.report, warnings: [...warnings, ...result.report.warnings],
      errors: errors.map(({ path, line, message }) => (path || 'Line ' + line) + ': ' + message) } };
}

module.exports = { mergeMap };
