import React, { useEffect, useState } from 'react';
import {
  Box, Button, DynamicTable, Heading, Inline, Label, LoadingButton, Select, Stack, Text, xcss,
} from '@forge/react';
import { Small, TypedField } from './parts';

// Edit the actual map, including ids and nested expressions that would be
// lost by rebuilding it from the abbreviated tables in the setup summary.
// The editor never writes a map. It hands the exact JSON to the import card.
const PAGE = 6;
const EMPTY_ITEMS = [];
const searchWidth = xcss({ maxWidth: '360px' });
const labels = { cis: 'items', groups: 'groups', services: 'services' };
const title = (row) => row.name && row.name !== row.id ? `${row.name} (${row.id})` : row.id;
const head = (...columns) => ({ cells: columns.map(([key, content, width]) => ({ key, content, width })) });
const cell = (key, content) => ({ key, content });
const pathLabel = (node) => {
  if (typeof node === 'string') return node.replace(/^(ci|grp):/, '');
  if (node.all) return node.all.map(pathLabel).join(' + ');
  return `(minimum ${node.k} running: ${node.of.map(pathLabel).join(', ')})`;
};

// Keep existing references stable. Removing an item that's inside a
// database + storage path must never turn that path into just a database.
function dependents(map) {
  const used = new Map();
  const visit = (node, parent, kind) => {
    if (typeof node === 'string') {
      if (!used.has(node)) used.set(node, new Map());
      used.get(node).set(`${kind}:${parent.id}`, parent.name || parent.id);
    } else (node.all || node.of).forEach((child) => visit(child, parent, kind));
  };
  map.services.forEach((service) => visit(service.structure, service, 'service'));
  map.groups.forEach((group) => group.of.forEach((node) => visit(node, group, 'group')));
  return used;
}

function addDraftItems(map, ids) {
  const known = new Set(map.cis.map((item) => item.id));
  const added = [...new Set(ids)].filter((id) => !known.has(id))
    .map((id) => ({ id, name: '', type: '', dc: '', newItem: true }));
  return added.length ? { ...map, cis: [...map.cis, ...added] } : map;
}

function newRow(kind, map, original) {
  // A removed id may still be in Jira. Do not reuse it automatically.
  const taken = new Set([map, original].filter(Boolean)
    .flatMap((m) => [...m.cis, ...m.groups, ...m.services].map((row) => row.id)));
  const prefix = { cis: 'item-', groups: 'group-', services: 'service-' }[kind];
  let n = 1;
  while (taken.has(prefix + n)) n++;
  const row = { id: prefix + n, name: '' };
  if (kind === 'groups') return { ...row, of: [], k: 1 };
  if (kind === 'services') return { ...row, users: 0, costPerHour: 0, structure: { all: [] } };
  return { ...row, type: '', dc: '', newItem: true };
}

// Blank off-hours rates follow future changes to the ordinary rate. An
// explicit zero is a different instruction and must survive serialization.
function draftText(map) {
  const services = map.services.map((service) => {
    const row = { ...service };
    for (const key of ['users', 'costPerHour', 'offHoursCostPerHour']) {
      const text = String(row[key] ?? '').trim();
      if (key === 'offHoursCostPerHour' && !text) delete row[key];
      else row[key] = Number(text);
    }
    return row;
  });
  const cis = map.cis.map(({ newItem, ...item }) => item);
  return JSON.stringify({ ...map, cis, services });
}

export function MapEditor({ topology, topologyVersion, locked, readOnly, loading, onEdit, onPreview, draftItems = EMPTY_ITEMS }) {
  const [map, setMap] = useState(() => topology || { cis: [], groups: [], services: [] });
  const [pages, setPages] = useState({ cis: 0, groups: 0, services: 0 });
  const [search, setSearch] = useState('');
  const [baseVersion] = useState(topologyVersion);
  useEffect(() => {
    const next = addDraftItems(map, draftItems);
    if (next === map) return;
    setMap(next);
    setSearch('');
    setPages((old) => ({ ...old, cis: Math.floor(map.cis.length / PAGE) }));
  }, [draftItems]);
  const disabled = !!(locked || readOnly);
  const term = search.trim().toLowerCase();
  const used = dependents(map);
  const change = (kind, update) => {
    if (disabled || !onEdit()) return;
    setMap((old) => ({ ...old, [kind]: update(old[kind]) }));
  };
  const edit = (kind, i, patch) => change(kind, (rows) => rows.map((r, j) => i === j ? { ...r, ...patch } : r));
  const invalid = map.services.find((s) => [s.users, s.costPerHour, s.offHoursCostPerHour].some((v) =>
    v != null && (!Number.isFinite(Number(v)) || Number(v) < 0)));
  const preview = () => {
    if (disabled || invalid) return;
    return onPreview({ text: draftText(map), topologyVersion: baseVersion });
  };
  const choices = [
    ...map.cis.filter((c) => !c.newItem || /^[A-Za-z0-9._-]+$/.test(c.id))
      .map((c) => ({ label: title(c), value: `ci:${c.id}` })),
    ...map.groups.map((g) => ({ label: `${g.name || g.id} (group)`, value: `grp:${g.id}` })),
  ];
  const indexed = new Map(choices.map((o) => [o.value, o]));

  // An imported series or inline threshold is one choice. Its label is
  // descriptive only. Selections round-trip the node itself, never its text.
  const picker = (label, nodes, update, self) => {
    const paths = [];
    const value = nodes.map((node, i) => {
      if (typeof node === 'string') return indexed.get(node);
      const option = { label: pathLabel(node), value: `path:${i}` };
      paths.push(option);
      return option;
    });
    const options = self ? choices.filter((o) => o.value !== self) : choices;
    return <Select aria-label={label} isDisabled={disabled} isMulti isSearchable
      placeholder="Choose items or groups" options={paths.length ? [...paths, ...options] : options} value={value}
      onChange={(selected) => update((selected || []).map((o) => o.value.startsWith('path:') ? nodes[Number(o.value.slice(5))] : o.value))} />;
  };
  const input = (kind, i, key, label, placeholder = '') => (
    <TypedField aria-label={`${label} ${i + 1}`} isDisabled={disabled} value={String(map[kind][i][key] ?? '')}
      placeholder={placeholder} onChange={(e) => edit(kind, i, { [key]: e.target.value })} />
  );
  const name = (kind, i, label) => (
    <Stack space="space.050">
      {input(kind, i, 'name', label, map[kind][i].id)}
      <Small>{map[kind][i].id}</Small>
    </Stack>
  );
  const remove = (kind, i, ref) => {
    if (readOnly) return null;
    const owners = used.get(ref);
    if (owners?.size) {
      const first = owners.values().next().value;
      return <Small>{`In use by ${first}${owners.size > 1 ? ` and ${owners.size - 1} more` : ''}`}</Small>;
    }
    return (
      <Button appearance="subtle" isDisabled={disabled} onClick={() => change(kind, (rows) => rows.filter((_, j) => i !== j))}>Remove</Button>
    );
  };
  const item = (c, i) => {
    const ref = `ci:${c.id}`;
    // Once saved, ids may already be used by Jira labels or tracked changes.
    // New ids can be typed until a dependency picks them.
    const duplicate = map.cis.some((other) => other !== c && other.id === c.id);
    const fixed = readOnly || !c.newItem || (used.has(ref) && !duplicate);
    return [
      cell('id', fixed ? <Stack space="space.050">
        <Text>{c.id}</Text>
        {c.assetKey && c.assetKey !== c.id ? <Small>{c.assetKey}</Small> : null}
      </Stack> : input('cis', i, 'id', 'Item ID')),
      cell('name', input('cis', i, 'name', 'Item name', c.id)),
      cell('type', input('cis', i, 'type', 'Item type')),
      cell('dc', input('cis', i, 'dc', 'Data centre')),
      cell('remove', remove('cis', i, ref)),
    ];
  };
  const group = (g, i) => {
    const ref = `grp:${g.id}`;
    const opts = Array.from({ length: g.of.length }, (_, n) => ({ label: `${n + 1} must stay up`, value: n + 1 }));
    // Never lower a minimum silently when members are removed. The same
    // invalid k goes to preview and the server explains the validation error.
    const choose = (k) => edit('groups', i, { k, kAssumed: undefined, unconfirmed: undefined });
    return [
      cell('name', name('groups', i, 'Group name')),
      cell('of', picker(`Members ${i + 1}`, g.of, (of) => edit('groups', i, { of }), ref)),
      cell('k', <Stack space="space.050">
        <Select aria-label={`Minimum running ${i + 1}`} isDisabled={disabled || !opts.length} options={opts}
          value={opts[g.k - 1] || null} placeholder={opts.length ? 'Choose minimum' : 'Add members'} onChange={(o) => choose(o.value)} />
        {!readOnly && opts[g.k - 1] && (g.kAssumed || g.unconfirmed)
          ? <Button isDisabled={disabled} appearance="subtle" onClick={() => choose(g.k)}>{`Confirm minimum of ${g.k}`}</Button> : null}
      </Stack>),
      cell('remove', remove('groups', i, ref)),
    ];
  };
  const service = (s, i) => {
    const nodes = s.structure.all || [s.structure];
    const update = (all) => {
      const structure = s.structure.all ? { ...s.structure, all } : all.length === 1 ? all[0] : { all };
      edit('services', i, { structure });
    };
    return [
      cell('name', name('services', i, 'Service name')),
      cell('all', picker(`Depends on ${i + 1}`, nodes, update)),
      cell('users', input('services', i, 'users', 'Users', '0')),
      cell('cost', input('services', i, 'costPerHour', 'Cost per hour', '0')),
      cell('off', input('services', i, 'offHoursCostPerHour', 'Off-hours cost per hour', 'Same rate')),
      cell('remove', remove('services', i)),
    ];
  };
  // Construct controls only for visible rows. A full-size map can have
  // thousands of choices for each member and dependency picker.
  const section = (kind, heading, columns, cells, addLabel) => {
    const rows = map[kind].map((row, index) => ({ row, index })).filter(({ row }) =>
      !term || [row.id, row.name, row.assetKey].some((value) => value?.toLowerCase().includes(term)));
    const page = Math.max(0, Math.min(pages[kind], Math.ceil(rows.length / PAGE) - 1));
    const start = page * PAGE;
    const go = (n) => setPages((p) => ({ ...p, [kind]: n }));
    const shown = rows.slice(start, start + PAGE).map(({ row, index }) => ({
      key: `${kind}-${index}`, cells: cells(row, index),
    }));
    const add = () => {
      change(kind, (all) => [...all, newRow(kind, { ...map, [kind]: all }, topology)]);
      setSearch('');
      go(Math.floor(map[kind].length / PAGE));
    };
    return (
      <Stack space="space.100">
        <Heading size="small">{`${heading} (${rows.length})`}</Heading>
        {shown.length ? <DynamicTable head={columns} rows={shown} /> : term ? <Text>No matches.</Text> : null}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {!readOnly ? <Button isDisabled={disabled} onClick={add}>{addLabel}</Button> : null}
          {rows.length > PAGE ? (
            <Inline space="space.100" alignBlock="center">
              <Button isDisabled={locked || !page} onClick={() => go(page - 1)}>{`Previous ${labels[kind]}`}</Button>
              <Text>{`${start + 1}–${start + shown.length} of ${rows.length}`}</Text>
              <Button isDisabled={locked || start + PAGE >= rows.length} onClick={() => go(page + 1)}>{`Next ${labels[kind]}`}</Button>
            </Inline>
          ) : null}
        </Inline>
      </Stack>
    );
  };
  return (
    <Stack space="space.200">
      <Box xcss={searchWidth}>
        <Stack space="space.050">
          <Label labelFor="lp-map-search">Find in the map</Label>
          <TypedField id="lp-map-search" aria-label="Find in the map" isDisabled={locked}
            placeholder="Item, group or service id or name" value={search} onChange={(e) => {
              setSearch(e.target.value); setPages({ cis: 0, groups: 0, services: 0 });
            }} />
        </Stack>
      </Box>
      {!readOnly ? <Stack space="space.050">
        <Text>Use the item ID in Jira. New IDs can contain A–Z, a–z, digits, dots, underscores and hyphens. Remove dependencies before removing an item or group.</Text>
        {draftItems.length ? <Box><Text>Link the draft items to groups or services, then preview the map.</Text></Box> : null}
      </Stack> : null}
      {section('cis', 'Configuration items', head(['id', 'Item ID'], ['name', 'Name'], ['type', 'Type'], ['dc', 'Data centre'], ['remove', '']), item, 'Add item')}
      {section('groups', 'Redundancy groups', head(['name', 'Name', 24], ['of', 'Members'], ['k', 'Minimum running', 20], ['remove', '', 16]), group, 'Add group')}
      <Small>A member written a + b is one path that needs both.</Small>
      {section('services', 'Business services', head(['name', 'Name', 19], ['all', 'Depends on'], ['users', 'Users', 11], ['cost', 'Cost per hour', 13], ['off', 'Off-hours cost per hour', 15], ['remove', '', 11]), service, 'Add service')}
      {!readOnly ? <Small>Leave the off-hours rate blank to use the ordinary rate.</Small> : null}
      {invalid ? <Box><Text color="color.text.danger">{`Use non-negative numbers for users and rates in ${title(invalid)}.`}</Text></Box> : null}
      {!readOnly ? <Inline><LoadingButton isLoading={loading} isDisabled={disabled || !!invalid} onClick={preview}>Preview</LoadingButton></Inline> : null}
    </Stack>
  );
}
