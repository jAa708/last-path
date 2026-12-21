// Convert a bounded graph of Assets objects to the existing engine grammar.
// Keep the two phases separate: first prove the graph is complete and acyclic,
// then expand series paths. A repeated inbound link is not a new group vote.
import { LIMITS, assetLabel } from '../engine/extras.js';

export const MAX_OBJECTS = 200;
export const tooMany = (key) => new Error(`Assets returned more than ${MAX_OBJECTS} objects near ${key}. Narrow the service query or untick references.`);
const normalized = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');

export function buildMap(objects) {
  if (!objects.length) throw new Error('Assets found no business services. Check the schema, type or AQL.');
  if (objects.length > MAX_OBJECTS) throw tooMany(objects[MAX_OBJECTS].key);
  // Stable ordering makes a preview independent of pagination and of the
  // order in which Assets happens to return a multi-valued attribute.
  const nodes = [...objects].sort((a, b) => a.key.localeCompare(b.key));
  const keys = new Map();
  const names = new Map();
  const warnings = [];
  for (const node of nodes) {
    const { key, name } = node;
    if (keys.has(key)) throw new Error(`Assets repeated ${key}. Read again.`);
    keys.set(key, node);
    const label = normalized(name);
    names.set(label, (names.get(label) || 0) + 1);
  }
  const ids = new Map();
  const edges = new Map();
  const reserved = new Set(nodes.map((n) => normalized(n.key)));
  for (const { key, name, refs, service, minimum } of nodes) {
    const links = [...new Set(refs)].sort();
    edges.set(key, links);
    if (service) {
      if (!links.length) throw new Error(`Assets service ${key} has no dependencies. Check its references.`);
    } else if (minimum != null) {
      if (!Number.isInteger(minimum) || minimum < 1 || minimum > links.length) {
        throw new Error(`Assets group ${key} needs ${minimum} of ${links.length} members. Choose a whole minimum between 1 and the member count.`);
      }
    } else {
      const label = normalized(name);
      // Object keys must always resolve, even if a second object has that
      // string as its name. The same folding rules apply to Jira fields.
      const unique = label && names.get(label) === 1 && (!reserved.has(label) || label === normalized(key));
      const useName = unique && assetLabel(name);
      ids.set(key, useName ? name : key);
      if (!useName) warnings.push(`Assets item ${key} uses its key because its label is missing, ambiguous, reserved or contains a path separator.`);
    }
  }

  const done = new Set();
  const path = [];
  function visit(key) {
    if (done.has(key)) return;
    if (!keys.has(key)) throw new Error(`Assets could not read ${key}, referenced by ${path.at(-1)}. Check access and references.`);
    const index = path.indexOf(key);
    if (index >= 0) throw new Error(`Assets reference cycle: ${[...path.slice(index), key].join(' → ')}.`);
    path.push(key);
    edges.get(key).forEach(visit);
    path.pop();
    done.add(key);
  }
  for (const key of keys.keys()) visit(key);

  // A CI and everything it needs form ONE member in its parent group.
  // Flatten consecutive series and stop at named groups. Never recursively
  // materialise all paths of a diamond-shaped graph.
  const paths = new Map();
  function needs(key) {
    if (paths.has(key)) return paths.get(key);
    const node = keys.get(key);
    const all = new Set();
    if (!node.service && node.minimum != null) all.add('grp:' + key);
    else {
      if (!node.service) all.add('ci:' + ids.get(key));
      for (const dep of edges.get(key)) for (const ref of needs(dep)) all.add(ref);
    }
    paths.set(key, [...all]);
    return paths.get(key);
  }
  let count = 0;
  let chars = 0;
  function series(key) {
    const all = needs(key);
    count += all.length;
    for (const ref of all) chars += ref.length;
    if (count > LIMITS.resolved || chars > LIMITS.bytes) throw new Error(`Too many dependencies under Assets object ${key}. Narrow the map.`);
    return { all };
  }
  function member(key) {
    const result = series(key);
    return result.all.length === 1 ? result.all[0] : result;
  }
  const topology = { cis: [], groups: [], services: [] };
  for (const node of nodes) {
    const { key, name, service, minimum, users, costPerHour, offHoursCostPerHour } = node;
    if (service) {
      topology.services.push({ id: key, name: name || key, users: users ?? 0, costPerHour: costPerHour ?? 0,
        ...(offHoursCostPerHour != null && { offHoursCostPerHour }), structure: series(key) });
    } else if (minimum != null) {
      topology.groups.push({ id: key, name: name || key, k: minimum, of: edges.get(key).map(member) });
    } else {
      topology.cis.push({ id: ids.get(key), assetKey: key, name: name || key, type: node.typeName || '', dc: '' });
    }
  }
  return { topology, warnings };
}

// IDs take priority. Only use a name when it identifies one remaining
// group or service on each side. CI IDs, in contrast, are used by Jira
// changes and cannot be silently substituted on the basis of a label.
const label = (row) => row.name || row.id;
function uniqueNames(rows) {
  const index = new Map();
  for (const row of rows) {
    const key = normalized(label(row));
    if (key) index.set(key, index.has(key) ? null : row);
  }
  return index;
}

export function matchRows(kind, before = [], after = []) {
  const old = new Map(before.map((row) => [row.id, row]));
  const ids = new Set(after.map((row) => row.id));
  const from = uniqueNames(before.filter((row) => !ids.has(row.id)));
  const to = uniqueNames(after.filter((row) => !old.has(row.id)));
  const pairs = new Map();
  for (const row of after) {
    const name = normalized(label(row));
    const match = old.get(row.id) || (kind !== 'cis' && to.get(name) === row && from.get(name));
    if (match) pairs.set(row.id, match);
  }
  const kept = new Set(pairs.values());
  return { pairs, added: after.filter((r) => !pairs.has(r.id)), removed: before.filter((r) => !kept.has(r)) };
}

// Assets returns references in object-key order. Translate nested references
// before comparing and ignore that incidental order. Preserve deliberate
// reordering in the editor when the IDs are stable.
function canonical(row, groups, unordered) {
  const visit = (v) => {
    if (typeof v === 'string' && v.startsWith('grp:') && groups?.has(v.slice(4))) {
      return 'grp:' + groups.get(v.slice(4)).id;
    }
    if (Array.isArray(v)) {
      const children = v.map(visit);
      return unordered ? children.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : children;
    }
    if (v && typeof v === 'object') {
      if (unordered && v.all?.length === 1 && Object.keys(v).length === 1) return visit(v.all[0]);
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, visit(v[k])]));
    }
    return v;
  };
  const { id, name = id, ...values } = row;
  return JSON.stringify([name, visit(values)]);
}

function itemEdits(before, after) {
  const edits = [];
  if (before.assetKey !== after.assetKey) {
    edits.push(!before.assetKey ? 'Assets keys added' : !after.assetKey ? 'Assets keys removed' : 'Assets keys changed');
  }
  if (label(before) !== label(after)) edits.push('Names changed');
  if ((before.type || '') !== (after.type || '')) edits.push('Item types changed');
  if ((before.dc || '') !== (after.dc || '')) edits.push(!after.dc ? 'Data centres removed' : 'Data centres changed');
  return edits;
}

export function mapDiff(previous, next, assets = false) {
  const diff = {};
  const groups = matchRows('groups', previous?.groups, next.groups);
  const unordered = assets || [...groups.pairs].some(([id, old]) => id !== old.id);
  for (const kind of ['cis', 'groups', 'services']) {
    const { pairs, added, removed } = kind === 'groups' ? groups : matchRows(kind, previous?.[kind], next[kind]);
    const changed = [];
    const edits = {};
    for (const row of next[kind] || []) {
      const old = pairs.get(row.id);
      if (!old) continue;
      if (kind === 'cis') {
        const reasons = itemEdits(old, row);
        if (reasons.length) changed.push(label(row));
        for (const reason of reasons) edits[reason] = (edits[reason] || 0) + 1;
      } else {
        const defaults = kind === 'services' ? { users: 0, costPerHour: 0 } : {};
        if (canonical({ ...defaults, ...old }, null, unordered) !== canonical({ ...defaults, ...row }, groups.pairs, unordered)) {
          changed.push(label(row));
        }
      }
    }
    diff[kind] = { added: added.map(label), removed: removed.map(label), changed, ...(kind === 'cis' && { edits }) };
  }
  return diff;
}
