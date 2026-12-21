import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Checkbox, Heading, Inline, Label, LoadingButton, SectionMessage, Select, Stack, Text, xcss,
} from '@forge/react';
import { call } from './api';
import { Small, TypedField } from './parts';

// An absent field can take a suggestion. An explicit empty string
// means the administrator cleared it, including in a saved configuration.
const empty = (schemaId = '') => ({ schemaId, typeId: '', aql: '', excluded: [] });
const REFS_PER_PAGE = 20;
const formWidth = xcss({ maxWidth: '720px' });
const fieldWidth = xcss({ width: '100%', maxWidth: '340px' });
const option = (row) => ({ value: row.id, label: row.typeName ? `${row.name} (${row.typeName})` : row.name });
const find = (options, id) => options.find((o) => o.value === id) || null;
// Assets may return one inherited attribute for several object types.
// The choice is stored by attribute id, so give it a single control.
function attributes(rows = []) {
  const byId = new Map();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, { ...row, types: new Set() });
    byId.get(row.id).types.add(row.typeName);
  }
  return [...byId.values()].map((row) => {
    const names = [...row.types];
    const typeName = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} + ${names.length - 3} others`;
    return option({ ...row, typeName });
  });
}
const fields = [
  ['minimum', 'Minimum running'], ['users', 'Users'], ['costPerHour', 'Cost per hour'], ['offHoursCostPerHour', 'Off-hours cost per hour'],
];
const textFields = [['itemType', 'Item type'], ['location', 'Location']];
const matches = {
  itemType: /^(kind|type|itemtype)$/,
  location: /^(datacentre|datacenter|location|site)$/,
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
  const [refPage, setRefPage] = useState(0);
  const [error, setError] = useState(null);
  const [reading, setReading] = useState(false);
  const request = useRef(0);

  const fetchOptions = async (schemaId, list) => {
    const seq = ++request.current;
    setOptions(null); setReading(true); setError(null); setRefPage(0);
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
  const firstRef = refPage * REFS_PER_PAGE;
  const excluded = new Set(form.excluded);
  const none = { label: 'Not mapped', value: '' };
  const numbers = options?.numbers || [];
  // A type selection tells us which numeric attributes can be read on
  // services. AQL can return services of more than one type.
  const allNumbers = [none, ...attributes(numbers)];
  const serviceRows = query || !form.typeId ? numbers : numbers.filter((row) => row.typeId === form.typeId);
  const serviceNumbers = [none, ...attributes(serviceRows)];
  const texts = (options?.texts || []).filter((row) => query || !form.typeId || row.typeId !== form.typeId);
  const itemTexts = [none, ...attributes(texts)];
  const choices = (key) => textFields.some(([k]) => key === k) ? itemTexts : key === 'minimum' ? allNumbers : serviceNumbers;
  const selected = Object.fromEntries(fields.map(([key]) =>
    [key, form[key] ?? suggest(key, key === 'minimum' ? numbers : serviceRows)]));
  for (const [key] of textFields) selected[key] = form[key] ?? suggest(key, texts);
  const suggested = fields.some(([key]) => form[key] == null && selected[key]);
  const suggestedText = textFields.some(([key]) => form[key] == null && selected[key]);
  const missing = Object.keys(selected).some((key) => selected[key] && !find(choices(key), selected[key]));
  const ready = !!options && !missing && (query
    ? !!form.aql.trim() && form.aql.length <= 2000 : !!find(types, form.typeId));
  const picker = ([key, label]) => (
    <Stack space="space.050">
      <Label labelFor={`lp-assets-${key}`}>{label}</Label>
      <Select id={`lp-assets-${key}`} isSearchable options={choices(key)} isDisabled={locked} value={find(choices(key), selected[key])}
        placeholder="Choose an attribute" onChange={(o) => update({ [key]: o?.value || '' })} />
    </Stack>
  );
  const preview = () => {
    if (!ready || locked) return;
    // AQL is an alternative to a type selection. Hidden input must never
    // constrain an apparently unrelated query or select every service.
    const config = { ...form, ...selected, typeId: query ? '' : form.typeId, aql: query ? form.aql.trim() : '',
      excluded: refs.filter((o) => excluded.has(o.value)).map((o) => o.value) };
    return onPreview({ config });
  };
  return (
    <Box xcss={formWidth}>
      <Stack space="space.150">
        <Heading size="small">Read the map from Assets</Heading>
        <Text>Last Path only reads Assets. It needs permission to read your workspace, schemas, types, attributes and objects.</Text>
        <Small>After you save, the app reads the map every hour. Select up to 2,000 objects in one schema, including services and dependencies. Narrow the query if the map is too large or the read times out.</Small>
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
                <TypedField id="lp-assets-aql" isDisabled={locked} value={form.aql} onChange={(e) => update({ aql: e.target.value })} />
                <Box><Text size="small" color={form.aql.length > 2000 ? 'color.text.danger' : 'color.text.subtle'}>Use a condition within this schema, up to 2,000 characters, without ORDER BY.</Text></Box>
              </Stack>
            ) : (
              <Stack space="space.050">
                <Label labelFor="lp-assets-type">Business service object type</Label>
                <Select id="lp-assets-type" isSearchable isDisabled={locked} options={types} value={find(types, form.typeId)}
                  placeholder="Choose an object type" onChange={(o) => update({ typeId: o.value })} />
              </Stack>
            )}
            <Heading size="small">Redundancy, users and cost (optional)</Heading>
            <Text>Which attribute says how many members must stay up? On 2 servers, 1 means either is enough.</Text>
            <Text>If your services link directly to items, you can review suggested groups in the preview.</Text>
            {suggested ? <Small>Last Path matched number attributes by name. Change a match or choose Not mapped to clear it.</Small> : null}
            <Inline space="space.200" shouldWrap>
              {fields.map((field) => <Box key={field[0]} xcss={fieldWidth}>{picker(field)}</Box>)}
            </Inline>
            <Heading size="small">Item text attributes (optional)</Heading>
            {suggestedText ? <Small>Last Path matched text attributes by name. Choose Not mapped to clear a match.</Small> : null}
            <Stack space="space.150">{textFields.map((field) => <Box key={field[0]}>{picker(field)}</Box>)}</Stack>
            {missing ? <Box><Text color="color.text.danger">A saved attribute is unavailable. Choose another or select Not mapped.</Text></Box> : null}
            {form.overrides?.length ? (
              <Stack space="space.050">
                <Text>{`Last Path has ${form.overrides.length} saved group choices.`}</Text>
                <Text>Clear them to review group membership again. The saved map stays in use until you replace it.</Text>
                <Inline><Button isDisabled={locked} onClick={() => update({ overrides: [] })}>Clear group choices</Button></Inline>
              </Stack>
            ) : null}
            <Heading size="small">References to follow in this schema</Heading>
            {refs.length > REFS_PER_PAGE ? (
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Button isDisabled={locked || !refPage} onClick={() => setRefPage(refPage - 1)}>Previous references</Button>
                <Text>{`${firstRef + 1}–${Math.min(firstRef + REFS_PER_PAGE, refs.length)} of ${refs.length}. ${refs.filter((r) => !excluded.has(r.value)).length} selected across all pages.`}</Text>
                <Button isDisabled={locked || firstRef + REFS_PER_PAGE >= refs.length} onClick={() => setRefPage(refPage + 1)}>Next references</Button>
              </Inline>
            ) : null}
            {refs.length ? refs.slice(firstRef, firstRef + REFS_PER_PAGE).map((o) => {
              const checked = !excluded.has(o.value);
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
    </Box>
  );
}
