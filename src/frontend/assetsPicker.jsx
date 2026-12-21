import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Checkbox, Heading, Inline, Label, LoadingButton, SectionMessage, Select, Stack, Text, Textfield,
} from '@forge/react';
import { call } from './api';

// An absent number field can take a suggestion. An explicit empty string
// means the administrator cleared it, including in a saved configuration.
const empty = (schemaId = '') => ({ schemaId, typeId: '', aql: '', excluded: [] });
const option = (row) => ({ value: row.id, label: row.typeName ? `${row.typeName} · ${row.name}` : row.name });
const find = (options, id) => options.find((o) => o.value === id) || null;
// Assets may return one inherited attribute for several object types.
// The choice is stored by attribute id, so give it a single control.
function attributes(rows = []) {
  const byId = new Map();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, { ...row, types: new Set() });
    byId.get(row.id).types.add(row.typeName);
  }
  return [...byId.values()].map((row) => option({ ...row, typeName: [...row.types].join(', ') }));
}
const fields = [
  ['minimum', 'Minimum running'], ['users', 'Users'], ['costPerHour', 'Cost per hour'], ['offHoursCostPerHour', 'Off-hours cost per hour'],
];
const matches = {
  minimum: /^(minimumrunning|minimum|required|k)$/,
  users: /^users$/,
  costPerHour: /^(costperhour|hourlycost)$/,
  offHoursCostPerHour: /^(?:(off|after)hours(cost(perhour)?|hourlycost)|(cost(perhour)?|hourlycost)(off|after)hours)$/,
};

// Match the attribute itself, never a word in its object type. AQL can
// span several types, so two different IDs with the same name are ambiguous.
function suggest(key, rows) {
  const ids = new Set(rows.filter((row) => matches[key].test(
    (row.name || '').toLowerCase().replace(/[\s_()\u2010-\u2015-]+/g, ''),
  )).map((row) => row.id));
  return ids.size === 1 ? [...ids][0] : '';
}

// Load the site catalogue only after the administrator chooses Assets.
// A schema switch clears all bindings before fetching new attributes. A
// late response (or error) cannot put the old schema back into the form.
export function AssetsPicker({ saved, locked, loading, onEdit, onPreview, onCancel }) {
  const [schemas, setSchemas] = useState([]);
  const [options, setOptions] = useState(null);
  const [form, setForm] = useState(() => saved || empty());
  const [query, setQuery] = useState(!!saved?.aql);
  const [error, setError] = useState(null);
  const [reading, setReading] = useState(false);
  const request = useRef(0);

  const fetchOptions = async (schemaId, list) => {
    const seq = ++request.current;
    setOptions(null); setReading(true); setError(null);
    try {
      if (list) {
        const result = await call('assetsSchemas');
        if (seq !== request.current) return;
        const found = result.schemas.map(option);
        setSchemas(found);
        if (!found.length) throw new Error('No Assets schema is available to you. Check your Assets permissions.');
        if (schemaId && !find(found, schemaId)) throw new Error('The saved schema is unavailable. Choose a schema or check your Assets permissions.');
      }
      if (schemaId) {
        const result = await call('assetsOptions', { schemaId });
        if (seq === request.current) setOptions(result);
      }
    } catch (e) { if (seq === request.current) setError(e.message); }
    finally { if (seq === request.current) setReading(false); }
  };
  useEffect(() => { fetchOptions(saved?.schemaId, true); }, []);
  const changeSchema = (schemaId) => {
    if (locked || schemaId === form.schemaId || !onEdit()) return;
    setForm(empty(schemaId)); setQuery(false);
    return fetchOptions(schemaId, false);
  };
  const update = (patch) => {
    if (locked || !onEdit()) return;
    setForm((old) => ({ ...old, ...patch }));
  };
  const types = (options?.types || []).map(option);
  const refs = attributes(options?.references);
  const none = { label: 'Not mapped', value: '' };
  const numbers = options?.numbers || [];
  // A type selection tells us which numeric attributes can be read on
  // services. AQL can return services of more than one type.
  const allNumbers = [none, ...attributes(numbers)];
  const serviceRows = query || !form.typeId ? numbers : numbers.filter((row) => row.typeId === form.typeId);
  const serviceNumbers = [none, ...attributes(serviceRows)];
  const choices = (key) => key === 'minimum' ? allNumbers : serviceNumbers;
  const selected = Object.fromEntries(fields.map(([key]) =>
    [key, form[key] ?? suggest(key, key === 'minimum' ? numbers : serviceRows)]));
  const suggested = fields.some(([key]) => form[key] == null && selected[key]);
  const missingNumber = fields.some(([key]) => selected[key] && !find(choices(key), selected[key]));
  const ready = !!options && !missingNumber && (query
    ? !!form.aql.trim() && form.aql.length <= 2000 : !!find(types, form.typeId));
  const preview = () => {
    if (!ready || locked) return;
    // AQL is an alternative to a type selection. Hidden input must never
    // constrain an apparently unrelated query or select every service.
    const config = { ...form, ...selected, typeId: query ? '' : form.typeId, aql: query ? form.aql.trim() : '',
      excluded: refs.filter((o) => form.excluded.includes(o.value)).map((o) => o.value) };
    return onPreview({ config });
  };
  return (
    <Stack space="space.150">
      <Heading size="small">Read the map from Assets</Heading>
      <Box><Text>Last Path only reads Assets. It uses Jira Service Management request read access to find the workspace and read access to Assets schemas, types, attributes and objects.</Text></Box>
      <Box><Text size="small" color="color.text.subtle">After you save, the app reads the map every hour. The limit is 200 services and dependencies in total.</Text></Box>
      <Stack space="space.050">
        <Label labelFor="lp-assets-schema">Object schema</Label>
        <Select id="lp-assets-schema" options={schemas} value={find(schemas, form.schemaId)} isSearchable
          placeholder="Choose a schema" isDisabled={locked || !schemas.length} onChange={(o) => changeSchema(o.value)} />
      </Stack>
      {reading ? <Box><Text>Reading Assets settings…</Text></Box> : null}
      {error ? <SectionMessage appearance="error"><Stack space="space.100">
        <Text>{error}</Text>
        <Inline><Button isDisabled={locked} onClick={() => fetchOptions(form.schemaId, true)}>Retry</Button></Inline>
      </Stack></SectionMessage> : null}
      {options ? (
        <Stack space="space.150">
          <Checkbox label="Find business services with AQL" isChecked={query} isDisabled={locked}
            onChange={() => { if (!locked && onEdit()) setQuery(!query); }} />
          {query ? (
            <Stack space="space.050">
              <Label labelFor="lp-assets-aql">Business services (AQL)</Label>
              <Textfield id="lp-assets-aql" isDisabled={locked} value={form.aql} onChange={(e) => update({ aql: e.target.value })} />
              <Box><Text size="small" color={form.aql.length > 2000 ? 'color.text.danger' : 'color.text.subtle'}>Use a condition within this schema, up to 2,000 characters, without ORDER BY.</Text></Box>
            </Stack>
          ) : (
            <Stack space="space.050">
              <Label labelFor="lp-assets-type">Business service object type</Label>
              <Select id="lp-assets-type" isSearchable isDisabled={locked} options={types} value={find(types, form.typeId)}
                placeholder="Choose an object type" onChange={(o) => update({ typeId: o.value })} />
            </Stack>
          )}
          <Heading size="small">Number attributes (optional)</Heading>
          <Box><Text>Services need all their dependencies. An object with a minimum needs that many of its members. Other items can be taken down and need all their dependencies.</Text></Box>
          {suggested ? <Box><Text size="small" color="color.text.subtle">Last Path matched number attributes by name. Change a match or choose Not mapped to clear it.</Text></Box> : null}
          <Stack space="space.150">
            {fields.map(([key, label]) => (
              <Stack key={key} space="space.050">
                <Label labelFor={`lp-assets-${key}`}>{label}</Label>
                <Select id={`lp-assets-${key}`} isSearchable options={choices(key)} isDisabled={locked} value={find(choices(key), selected[key])}
                  placeholder="Choose an attribute" onChange={(o) => update({ [key]: o?.value || '' })} />
              </Stack>
            ))}
          </Stack>
          {missingNumber ? <Box><Text color="color.text.danger">A saved attribute is unavailable. Choose another or select Not mapped.</Text></Box> : null}
          <Heading size="small">References to follow in this schema</Heading>
          {refs.length ? refs.map((o) => {
            const checked = !form.excluded.includes(o.value);
            return <Checkbox key={o.value} label={o.label} isDisabled={locked} isChecked={checked}
              onChange={() => update({ excluded: checked ? [...form.excluded, o.value] : form.excluded.filter((id) => id !== o.value) })} />;
          }) : <Box><Text>No reference attributes found in this schema.</Text></Box>}
        </Stack>
      ) : null}
      <Inline space="space.100" shouldWrap>
        <LoadingButton appearance="primary" isLoading={loading} isDisabled={locked || !ready} onClick={preview}>Preview</LoadingButton>
        <Button appearance="subtle" isDisabled={locked} onClick={onCancel}>Cancel</Button>
      </Inline>
    </Stack>
  );
}
