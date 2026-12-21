// Convert a bounded graph of Assets objects to the existing engine grammar.
// Keep the two phases separate: first prove the graph is complete and acyclic,
// then expand series paths. A repeated inbound link is not a new group vote.
import { LIMITS, assetLabel } from '../engine/extras.js';
import { createHash } from 'node:crypto';

export const MAX_OBJECTS = 2_000;
export const tooMany = (key) => new Error(`Assets returned more than ${MAX_OBJECTS.toLocaleString('en-US')} objects near ${key}. Narrow the service query or untick references.`);
export const late = () => new Error('The Assets read timed out. Narrow the service query or try again.');
const normalized = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');

// The browser can select only a candidate and a minimum. Never accept paths,
// members or a group name from the client. Sorting also stabilises the preview.
export function groupChoices(rows = []) {
  const bad = () => new Error('Assets group choices need one whole minimum per suggested group.');
  if (!Array.isArray(rows)) throw bad();
  if (rows.length > LIMITS.groups) throw new Error(`Assets import exceeds the Last Path limit of ${LIMITS.groups} groups. Narrow the service query.`);
  const seen = new Set();
  return rows.map((row) => {
    const { id, k } = row || {};
    if (typeof id !== 'string' || !/^lp-[0-9a-f]{32}$/.test(id) || seen.has(id) ||
        !Number.isInteger(k) || k < 1 || k > MAX_OBJECTS) throw bad();
    seen.add(id);
    return { id, k };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

// Insert a virtual group *before* expanding series. A server and its disk
// still form one vote. A different service requiring that same server, or a
// separate direct reference to the disk, keeps its own dependency.
function suggestGroups(nodes, keys, edges, ids, choices, useItemType) {
  const selected = new Map(choices.map(({ id, k }) => [id, k]));
  const suggestions = [];
  for (const service of nodes.filter((n) => n.service)) {
    const byType = new Map();
    const direct = edges.get(service.key);
    for (const key of direct) {
      const { typeId, itemType } = keys.get(key);
      if (!ids.has(key) || !typeId) continue;
      // A blank or unmapped Kind is not evidence that two items are peers.
      if (useItemType && !itemType) continue;
      const bucket = useItemType ? JSON.stringify([typeId, itemType]) : typeId;
      if (!byType.has(bucket)) byType.set(bucket, []);
      byType.get(bucket).push(key);
    }
    const grouped = new Set();
    const groups = [];
    for (const members of byType.values()) {
      if (members.length < 2) continue;
      const { typeId, typeName, itemType } = keys.get(members[0]);
      // Object keys, unlike labels, survive a rename. Bind the decision to
      // the service, actual object type and exact sorted set of direct keys.
      const token = JSON.stringify([service.key, typeId, members]);
      const id = 'lp-' + createHash('sha256').update(token).digest('hex').slice(0, 32);
      const type = typeName || 'item';
      const typeLabel = /s$/i.test(type) ? type : type + 's';
      const serviceName = service.name || service.key;
      const name = `${serviceName} · ${typeLabel}${useItemType ? ` · ${itemType}` : ''}`;
      const k = selected.get(id);
      suggestions.push({ id, service: service.key, serviceName, name, typeLabel, ...(useItemType && { itemType }),
        items: members.map((key) => ids.get(key)), k: k ?? null });
      if (k == null) continue;
      if (k > members.length) throw new Error(`Assets group for ${service.key} needs ${k} of ${members.length} members. Check Minimum running.`);
      if (keys.has(id)) throw new Error(`Assets object ${id} conflicts with a suggested group.`);
      selected.delete(id);
      const group = { key: id, name, minimum: k };
      nodes.push(group);
      keys.set(id, group);
      edges.set(id, members);
      groups.push(id);
      for (const key of members) grouped.add(key);
    }
    if (groups.length) edges.set(service.key, [...direct.filter((key) => !grouped.has(key)), ...groups]);
  }
  if (selected.size) throw new Error('Assets group membership changed. Open Change Assets settings, select Clear group choices and preview the groups again.');
  return suggestions;
}

export function buildMap(objects, overrides, deadline = Infinity, useItemType = false) {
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
  // Walk iteratively so a deep CMDB chain cannot overflow the call stack.
  // Record children before their parents for expansion below.
  for (const key of keys.keys()) {
    if (done.has(key)) continue;
    const path = [key];
    const positions = [0];
    while (path.length) {
      const current = path.at(-1);
      const links = edges.get(current);
      const i = positions.length - 1;
      if (positions[i] === links.length) {
        done.add(current);
        path.pop();
        positions.pop();
        continue;
      }
      const child = links[positions[i]++];
      if (done.has(child)) continue;
      if (!keys.has(child)) throw new Error(`Assets could not read ${child}, referenced by ${current}. Check access and references.`);
      const index = path.indexOf(child);
      if (index >= 0) throw new Error(`Assets reference cycle: ${[...path.slice(index), child].join(' → ')}.`);
      path.push(child);
      positions.push(0);
    }
  }
  const suggestions = suggestGroups(nodes, keys, edges, ids, groupChoices(overrides), useItemType);

  // A CI and everything it needs form ONE member in its parent group.
  // Flatten consecutive series and stop at named groups. Never recursively
  // materialise all paths of a diamond-shaped graph.
  const paths = new Map();
  for (const key of done) {
    if (Date.now() >= deadline) throw late();
    const node = keys.get(key);
    if (node.minimum != null) continue;
    const all = new Set();
    if (!node.service) all.add('ci:' + ids.get(key));
    for (const dep of edges.get(key)) {
      if (keys.get(dep).minimum != null) all.add('grp:' + dep);
      else for (const ref of paths.get(dep)) all.add(ref);
    }
    paths.set(key, [...all]);
  }
  let count = 0;
  let chars = 0;
  function series(key) {
    const all = paths.get(key) || ['grp:' + key];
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
      topology.cis.push({ id: ids.get(key), assetKey: key, name: name || key, type: node.itemType || '', dc: node.location || '' });
    }
  }
  return { topology, warnings, suggestions };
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
function canonicalValue(value, groups, unordered) {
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
  return visit(value);
}

function canonical(row, groups, unordered) {
  const { id, name = id, ...values } = row;
  return JSON.stringify([name, canonicalValue(values, groups, unordered)]);
}

// Record actual item ids coming and going. Group and service changes are
// counted too, including a group minimum that changes without any item edits.
export function summarizeMapChange(previous, next, at) {
  const before = new Map(previous.cis.map((row) => [row.id, row]));
  const after = new Map(next.cis.map((row) => [row.id, row]));
  const added = [...after.keys()].filter((id) => !before.has(id)).sort().slice(0, 10);
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort().slice(0, 10);
  let changed = next.cis.filter((row) => before.has(row.id) && canonical(before.get(row.id)) !== canonical(row)).length;
  for (const kind of ['groups', 'services']) {
    const old = new Map(previous[kind].map((row) => [row.id, canonical(row, null, true)]));
    for (const row of next[kind]) {
      if (old.get(row.id) !== canonical(row, null, true)) changed++;
      old.delete(row.id);
    }
    changed += old.size;
  }
  if (added.length || removed.length || changed) return { at, added, removed, changed };
}

// CI records carry metadata only. Find topology edits in the paths that
// contain those items. A group minimum or a service rate alone changes no
// membership. Compare each group path as a unit to catch changes in series.
function changedItems(previous, next, groups, services) {
  const changed = new Set();
  function collectLeaves(topology) {
    const byId = new Map(topology?.groups?.map((group) => [group.id, group.of]));
    const expanded = new Set();
    function collect(path) {
      if (typeof path !== 'string') {
        for (const child of path?.all || path?.of || []) collect(child);
      } else if (path.startsWith('ci:')) {
        changed.add(path.slice(3));
      } else if (path.startsWith('grp:')) {
        const id = path.slice(4);
        if (expanded.has(id)) return;
        expanded.add(id);
        for (const child of byId.get(id) || []) collect(child);
      }
    }
    return collect;
  }
  const collectBefore = collectLeaves(previous);
  const collectAfter = collectLeaves(next);
  const index = (paths, aliases) => new Map(paths.map((path) => [JSON.stringify(canonicalValue(path, aliases, true)), path]));
  function comparePaths(from, to) {
    const before = index(from, null);
    const after = index(to, groups.pairs);
    for (const [key, path] of before) if (!after.has(key)) collectBefore(path);
    for (const [key, path] of after) if (!before.has(key)) collectAfter(path);
  }
  function compare(rows, matches, paths) {
    for (const row of rows) comparePaths(paths(matches.pairs.get(row.id)), paths(row));
    for (const row of matches.removed) comparePaths(paths(row), []);
  }
  compare(next.groups || [], groups, (row) => row?.of || []);
  compare(next.services || [], services, (row) => {
    const structure = row?.structure;
    if (!structure) return [];
    return structure.all || [structure];
  });
  return changed;
}

function itemEdits(before, after, assets) {
  const edits = [];
  if (before.assetKey !== after.assetKey) {
    edits.push(!before.assetKey ? 'Assets keys added' : !after.assetKey ? 'Assets keys removed' : 'Assets keys changed');
  }
  if (label(before) !== label(after)) edits.push('Names changed');
  const read = (field) => !assets || (assets.config?.[field] && !assets.unmapped?.[field]?.has(after.assetKey));
  if (read('itemType') && (before.type || '') !== (after.type || '')) edits.push('Item types changed');
  if (read('location') && (before.dc || '') !== (after.dc || '')) edits.push(!after.dc ? 'Data centres removed' : 'Data centres changed');
  return edits;
}

export function mapDiff(previous, next, assets = false) {
  const diff = {};
  const groups = matchRows('groups', previous?.groups, next.groups);
  const services = matchRows('services', previous?.services, next.services);
  const topologyEdits = assets ? changedItems(previous, next, groups, services) : null;
  const unordered = assets || [...groups.pairs].some(([id, old]) => id !== old.id);
  for (const kind of ['cis', 'groups', 'services']) {
    const { pairs, added, removed } = kind === 'groups' ? groups
      : kind === 'services' ? services : matchRows(kind, previous?.[kind], next[kind]);
    const changed = [];
    const edits = {};
    let linked = 0;
    let detailsUpdated = 0;
    for (const row of next[kind] || []) {
      const old = pairs.get(row.id);
      if (!old) continue;
      if (kind === 'cis') {
        const reasons = itemEdits(old, row, assets);
        if (assets && reasons.length && !topologyEdits.has(row.id) && !reasons.includes('Names changed')) {
          if (!old.assetKey && row.assetKey) { linked++; continue; }
          detailsUpdated++;
        } else if (reasons.length || topologyEdits?.has(row.id)) changed.push(label(row));
        for (const reason of reasons) edits[reason] = (edits[reason] || 0) + 1;
      } else {
        const defaults = kind === 'services' ? { users: 0, costPerHour: 0 } : {};
        if (canonical({ ...defaults, ...old }, null, unordered) !== canonical({ ...defaults, ...row }, groups.pairs, unordered)) {
          const minimum = kind === 'groups' && old.k !== row.k && Number.isInteger(old.k) && Number.isInteger(row.k);
          changed.push(minimum ? label(row) + ' (minimum ' + old.k + ' → ' + row.k + ')' : label(row));
        }
      }
    }
    diff[kind] = { added: added.map(label), removed: removed.map(label), changed, ...(kind === 'cis' && { edits }) };
    if (kind === 'cis' && assets) {
      diff.cis.linked = linked;
      diff.cis.detailsUpdated = detailsUpdated;
      diff.cis.topology = {
        added: added.filter((row) => topologyEdits.has(row.id)).map(label),
        removed: removed.filter((row) => topologyEdits.has(row.id)).map(label),
        changed: (next.cis || []).filter((row) => pairs.has(row.id) && topologyEdits.has(row.id)).map(label),
      };
    }
  }
  return diff;
}
