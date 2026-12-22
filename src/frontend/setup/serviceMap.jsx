import React, { useEffect, useRef, useState } from 'react';
import {
  Badge, Box, Button, Checkbox, DynamicTable, FilePicker, Heading, Icon, Inline, Label, LoadingButton,
  SectionMessage, Select, Stack, Text, TextArea, xcss,
} from '@forge/react';
import { call, plural } from '../api';
import { Failure, Loading, Small, TypedField } from '../parts';
import { AssetsPicker } from '../assetsPicker';
import { MapEditor } from '../mapEditor';
import { MapDrafts } from './mapDrafts';
import { unclearTitleRange } from '../forms';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const prose = xcss({ maxWidth: '720px' });
const pasteWidth = xcss({ width: '560px', maxWidth: '100%' });
const MAX_BYTES = 450 * 1024; // the platform refuses requests over 500 KB; leave room for the rest of the call
const GROUP_PAGE = 8;
const PREVIEW_NAMES = 12;
const EMPTY_ITEMS = [];
const bytes = (s) => {
  try { return new TextEncoder().encode(s).length; } catch (e) { return unescape(encodeURIComponent(s)).length; }
};
const payloadBytes = (text, accept = []) => bytes(JSON.stringify({ text, accept }));
const sizeLimit = MAX_BYTES / 1024;
const fileTooBig = `The file is too large. Use a map of ${sizeLimit} KB or less.`;
const fileNotText = 'The file is not readable UTF-8 text.';


function readableType(type) {
  const mime = type?.split(';')[0].trim().toLowerCase();
  return !mime || mime.startsWith('text/') || mime.endsWith('+json')
    || ['application/json', 'application/csv', 'application/vnd.ms-excel', 'application/octet-stream'].includes(mime);
}

function decodeBase64(data) {
  const encoded = data.replace(/\s/g, '');
  if (Math.floor(encoded.replace(/=+$/, '').length * 3 / 4) > MAX_BYTES) throw new Error(fileTooBig);
  try {
    const raw = atob(encoded);
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, (char) => char.charCodeAt(0)));
  } catch (e) { throw new Error(fileNotText); }
}

// FilePicker promises a string. Recognize data URLs and raw base64, and
// leave text as entered so every source goes through the same parser.
function fileText({ data, size, type }) {
  if (size > MAX_BYTES || (typeof data === 'string' && data.length > MAX_BYTES * 3 + 256)) throw new Error(fileTooBig);
  if (!readableType(type) || typeof data !== 'string') throw new Error(fileNotText);
  let text = data;
  if (/^data:/i.test(data)) {
    const comma = data.indexOf(',');
    if (comma < 0 || !readableType(data.slice(5, comma))) throw new Error(fileNotText);
    const body = data.slice(comma + 1);
    if (/;base64$/i.test(data.slice(0, comma))) text = decodeBase64(body);
    else {
      try { text = decodeURIComponent(body); } catch (e) { throw new Error(fileNotText); }
    }
  } else {
    const token = data.trim();
    // File size distinguishes an ambiguous plain token from encoded bytes.
    if (token && size !== bytes(data) && /^[A-Za-z0-9+/=\s]+$/.test(token)) text = decodeBase64(token);
  }
  text = text.replace(/^\uFEFF/, '');
  if (!text.trim()) throw new Error('The file is empty.');
  // Keep tabs and line breaks. Reject NUL and other binary control bytes.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(text)) throw new Error(fileNotText);
  if (payloadBytes(text) > MAX_BYTES) throw new Error(fileTooBig);
  return text;
}

function automaticUpdate({ at, added = [], removed = [], changed = 0 }, tz) {
  if (!at || (!added.length && !removed.length && !changed)) return null;
  const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: tz }).format(at);
  const count = (items) => items.length === 10 ? 'at least 10 items' : plural(items.length, 'item');
  const parts = [
    added.length && `${count(added)} added (${added.join(', ')})`,
    removed.length && `${added.length && removed.length < 10 ? removed.length : count(removed)} removed (${removed.join(', ')})`,
    changed && `${plural(changed, 'other map entry', 'other map entries')} changed`,
  ].filter(Boolean).join(', ');
  return `Updated automatically at ${time}: ${parts}. Verdicts were recalculated.`;
}
// All three inputs share one review step. Keep the exact preview payload,
// including its map revision, until the admin applies it or edits the draft.
export function MapImport({
  onReplaced, demoMap, locked, onBusy, onOpen, tz, topology, topologyVersion, assets, draftItems = EMPTY_ITEMS, onDraftItemsHandled,
  mapDrafts, onReloadDrafts, onDraftDiscarded,
}) {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [mode, setMode] = useState(assets || topology?.services.length ? 'summary' : 'csv');
  const [editorItems, setEditorItems] = useState(EMPTY_ITEMS);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [preview, setPreview] = useState(null);
  const [accept, setAccept] = useState([]);
  const [showNames, setShowNames] = useState(false);
  const [groupPage, setGroupPage] = useState(0);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const [orphansOk, setOrphansOk] = useState(false);
  const sending = useRef(false);
  const revision = useRef(0);
  const reviewedGroups = useRef(null);
  const disabled = !!(busy || locked);
  const clear = () => {
    revision.current++;
    reviewedGroups.current = null;
    setPreview(null); setAccept([]); setShowNames(false); setGroupPage(0); setOrphansOk(false); setErr(null); setFileError('');
  };
  // UI Kit may deliver queued control events after the write started.
  const edit = () => {
    if (sending.current || locked) return false;
    clear();
    return true;
  };
  const choose = (next) => {
    if (!edit()) return false;
    setConfirmDiscard(false);
    onOpen?.(next !== 'summary');
    setMode(next);
    return true;
  };
  // Keep the requested items pending until a connected Assets map has
  // been detached with confirmation. The map stays in Assets until then.
  const openedDraft = useRef(null);
  useEffect(() => {
    if (!draftItems.length || disabled || (openedDraft.current?.items === draftItems && openedDraft.current?.assets === !!assets)) return;
    openedDraft.current = { items: draftItems, assets: !!assets };
    setMode('editor');
    setConfirmDiscard(false);
    clear();
    onOpen?.(true);
    if (!assets) {
      setEditorItems(draftItems);
      onDraftItemsHandled?.();
    }
  }, [draftItems, assets, disabled, onOpen, onDraftItemsHandled]);
  const run = async (key, fn, refreshDraftsOnError = false) => {
    if (sending.current || locked) return;
    sending.current = true;
    setBusy(key); onBusy(true); setErr(null);
    try { await fn(); }
    catch (e) {
      setErr(e.message);
      if (refreshDraftsOnError) onReloadDrafts?.();
    }
    finally { sending.current = false; setBusy(null); onBusy(false); }
  };
  const sample = (kind) => run(kind, async () => {
    clear();
    const r = await call('sampleCsv', { kind });
    setText(r.text);
    setFileName('');
  });
  const tooBig = text && payloadBytes(text) > MAX_BYTES;
  const editing = ['assets', 'editor', 'disconnect'].includes(mode);
  const previewDraftId = preview?.payload?.draftId;
  const previewDraftGone = previewDraftId && mapDrafts && !mapDrafts.list.some(({ id }) => id === previewDraftId);
  const previewMap = async (payload, page = 0) => {
    if (assets && !payload.config) return;
    // The picker and Read again still hold the original settings. Reusing
    // either preview button must preserve the pending minimums. An edit
    // to the schema, bindings or references clears them via edit().
    if (payload.config && reviewedGroups.current) {
      payload = { config: { ...payload.config, overrides: reviewedGroups.current } };
    }
    clear();
    if (payload.text && payloadBytes(payload.text) > MAX_BYTES) {
      throw new Error(`The map is too large. Reduce it to ${sizeLimit} KB or less before previewing.`);
    }
    if (payload.config && bytes(JSON.stringify(payload)) > MAX_BYTES) {
      throw new Error('Too many Assets settings to send. Narrow the selection and preview again.');
    }
    const result = payload.draftId
      ? await call('mapDraftOpen', { id: payload.draftId })
      : await call(payload.config ? 'assetsPreview' : 'importPreview', payload);
    reviewedGroups.current = payload.config?.overrides || null;
    if (page && result.suggestions?.length > page * GROUP_PAGE) setGroupPage(page);
    setPreview({ ...result, payload, revision: revision.current });
  };
  const check = (payload, page) => run('preview', () => previewMap(payload, page));
  const reviewDraft = (id) => run(`review:${id}`, async () => {
    if (assets || editing) return;
    setMode('draft');
    onOpen?.(true);
    await previewMap({ draftId: id });
  }, true);
  const discardDraft = (id) => run(`discard:${id}`, async () => {
    await call('mapDraftDiscard', { id });
    if (previewDraftId === id) {
      clear();
      setMode('summary');
      onOpen?.(false);
    }
    onDraftDiscarded?.(id);
  }, true);
  const pickFile = (files) => {
    if (sending.current || locked || assets || mode !== 'csv' || !files?.length) return;
    setFileName(files.map(({ name }) => name).join(', '));
    let chosen;
    try {
      if (files.length > 1) throw new Error('Choose one file at a time.');
      chosen = fileText(files[0]);
    } catch (e) {
      clear();
      setFileError(e.message);
      return;
    }
    setText(chosen);
    return check({ text: chosen });
  };
  // Changing a minimum can change both the verdicts and the orphan set.
  // Invalidate the old button, including queued clicks. Review any number
  // of groups locally, then get one fresh, server-built preview for all.
  const groupChoices = preview?.format === 'assets' ? preview.suggestions || [] : [];
  const chooseMinimum = (id, k) => {
    if (sending.current || locked || preview?.revision !== revision.current) return;
    const suggestions = groupChoices.map((g) => g.id === id ? { ...g, k: k || null } : g);
    reviewedGroups.current = suggestions.filter((g) => g.k).map((g) => ({ id: g.id, k: g.k }));
    revision.current++;
    setOrphansOk(false);
    setPreview({ format: 'assets', groupsEdited: true, suggestions, payload: preview.payload, revision: revision.current });
  };
  const disconnect = () => run('disconnect', async () => {
    if (!assets || (mode !== 'disconnect' && !(mode === 'editor' && draftItems.length))) return;
    clear();
    await call('switchMapSource', { topologyVersion });
    await onReplaced('You can now edit this map in Last Path. Hourly reads from Assets have stopped.');
  });
  const replace = () => run('replace', async () => {
    if (!preview?.ok || previewDraftGone || preview.revision !== revision.current || (preview.orphans > 0 && !orphansOk)) return;
    const { payload, previewHash } = preview;
    if (assets && !payload.config) return;
    if (payload.text && payloadBytes(payload.text, accept) > MAX_BYTES) throw new Error('The map and selected groups are too large to save together.');
    const confirmation = { previewHash, force: preview.orphans > 0, tz };
    clear(); // A failure or stale schedule always requires a fresh preview.
    const r = payload.config
      ? await call('assetsApply', { config: payload.config, ...confirmation })
      : await call('importApply', { ...(payload.draftId ? { draftId: payload.draftId } : { text: payload.text }), accept, ...confirmation });
    const saved = payload.draftId ? 'Map draft added to the service map.'
      : `Service map replaced: ${plural(r.cis, 'configuration item')}, ${plural(r.groups, 'redundancy group')}, ${plural(r.services, 'business service')}.`;
    await onReplaced(`${saved}${r.rewired ? ` ${plural(r.rewired, 'service dependency', 'service dependencies')} now use the redundancy you confirmed.` : ''}${r.windowsAdded ? ' Added two night maintenance windows next weekend so Last Path has somewhere to re-slot changes.' : ''}${r.orphans ? ` Last Path marks ${plural(r.orphans, 'tracked change')} with missing or unmapped items as “Not checked”.` : ''}`, payload.draftId);
  }, !!previewDraftId);
  const hasMap = !!topology?.services.length;
  const date = assets?.readAt ? new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: tz,
  }).format(assets.readAt) : '';
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">{assets || hasMap ? 'Your service map' : 'Bring your service map'}</Heading>
        {assets ? (
          <Stack space="space.100">
            <Text>{`Map read from Assets schema ${assets.schemaName} on ${date} ${tz}, ${plural(topology.cis.length, 'item')}, ${plural(topology.groups.length, 'group')}, ${plural(topology.services.length, 'service')}.`}</Text>
            {assets.lastChange ? <Text>{automaticUpdate(assets.lastChange, tz)}</Text> : null}
            <Small>Edit it in Assets, then Read again</Small>
            {assets.error ? <SectionMessage appearance="warning" title="The last Assets read failed"><Text>{assets.error}</Text></SectionMessage> : null}
          </Stack>
        ) : hasMap ? <Box xcss={prose}><Stack space="space.050">
          <Text>{`${plural(topology.cis.length, 'item')}, ${plural(topology.groups.length, 'group')}, ${plural(topology.services.length, 'service')}.`}</Text>
          <Box><Text>Edit it here, or replace it from Assets or a CSV or JSON file. You see what changes before anything is saved.</Text></Box>
        </Stack></Box> : <Box xcss={prose}><Stack space="space.050">
          <Text>Read it from Assets, import a CSV or JSON file, or build it here. You see what changes before anything is saved.</Text>
          <Box><Text>Your team adds how many members of each group must stay up (for example, 2 of the 4 web servers). Allow about an hour to map your five most critical services.</Text></Box>
        </Stack></Box>}
        {mapDrafts ? <MapDrafts {...mapDrafts} onRetry={onReloadDrafts} tz={tz} assets={!!assets} editing={editing}
          locked={disabled} busy={busy} onReview={reviewDraft} onDiscard={discardDraft} /> : null}
        {mode === 'draft' ? (
          <Inline><Button appearance="subtle" isDisabled={disabled} onClick={() => choose('summary')}>Close review</Button></Inline>
        ) : mode === 'assets' ? (
          <AssetsPicker saved={assets?.config} locked={disabled} loading={busy === 'preview'} onEdit={edit}
            onPreview={check} onCancel={() => choose('summary')} />
        ) : mode === 'editor' ? (
          assets ? <Inline><Button appearance="subtle" isDisabled={disabled} onClick={() => {
            if (choose('summary')) onDraftItemsHandled?.();
          }}>Close map</Button></Inline>
            : confirmDiscard ? <SectionMessage appearance="warning" title="Discard your map edits?">
              <Inline space="space.100">
                <Button appearance="warning" isDisabled={disabled} onClick={() => {
                  if (choose('summary')) setEditorItems(EMPTY_ITEMS);
                }}>Discard edits</Button>
                <Button appearance="subtle" isDisabled={disabled} onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
              </Inline>
            </SectionMessage>
              : <Inline><Button appearance="subtle" isDisabled={disabled} onClick={() => setConfirmDiscard(true)}>Discard edits</Button></Inline>
        ) : mode === 'disconnect' ? (
          <SectionMessage appearance="warning" title="Edit this map in Last Path instead?">
            <Stack space="space.100">
              <Text>Keep this map and stop reading it from Assets. Changes you make here stay in Last Path.</Text>
              <Inline space="space.100">
                <LoadingButton appearance="warning" isDisabled={disabled} isLoading={busy === 'disconnect'} onClick={disconnect}>Stop reading from Assets</LoadingButton>
                <Button isDisabled={disabled} onClick={() => choose('summary')}>Cancel</Button>
              </Inline>
            </Stack>
          </SectionMessage>
        ) : assets ? (
          <Inline space="space.100" shouldWrap>
            <LoadingButton appearance="primary" isDisabled={disabled} isLoading={busy === 'preview'} onClick={() => check({ config: assets.config })}>Read again</LoadingButton>
            <Button isDisabled={disabled} onClick={() => choose('editor')}>View the map</Button>
            <Button isDisabled={disabled} onClick={() => choose('assets')}>Change Assets settings</Button>
            <Button isDisabled={disabled} onClick={() => choose('disconnect')}>Edit in Last Path instead</Button>
          </Inline>
        ) : (
          <Inline space="space.100" shouldWrap>
            <Button isDisabled={disabled} onClick={() => choose('editor')}>Edit the map</Button>
            <Button isDisabled={disabled} onClick={() => choose('assets')}>Read the map from Assets</Button>
            <Button isDisabled={disabled} onClick={() => choose(mode === 'csv' ? 'summary' : 'csv')}>{mode === 'csv' ? 'Close CSV or JSON' : 'Import CSV or JSON'}</Button>
          </Inline>
        )}
        {mode === 'editor' ? (
          <Stack space="space.150">
            {assets && draftItems.length ? (
              <SectionMessage appearance="warning" title="Edit this map in Last Path instead?">
                <Stack space="space.100">
                  <Text>Stop reading from Assets to link these draft items and save them in Last Path.</Text>
                  <Inline>
                    <LoadingButton appearance="warning" isDisabled={disabled} isLoading={busy === 'disconnect'}
                      onClick={disconnect}>Stop reading from Assets</LoadingButton>
                  </Inline>
                </Stack>
              </SectionMessage>
            ) : null}
            <MapEditor topology={topology} topologyVersion={topologyVersion} locked={disabled} readOnly={!!assets}
              draftItems={assets ? draftItems : editorItems} loading={busy === 'preview'} onEdit={edit} onPreview={check} />
          </Stack>
        ) : null}
        {!assets && mode === 'csv' ? (
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Small>CSV columns are type, id, name and extra.</Small>
              <LoadingButton appearance="subtle" isLoading={busy === 'tiny'} isDisabled={disabled} onClick={() => sample('tiny')}>Start from an example</LoadingButton>
            </Inline>
            <Inline space="space.200" shouldWrap>
              <Box xcss={prose}>
                <Stack space="space.050">
                  {!disabled ? <FilePicker label="Choose a CSV or JSON file" description={`UTF-8 text, up to ${sizeLimit} KB.`} onChange={pickFile} /> : null}
                  {fileName ? <Text>{`Selected file: ${fileName}`}</Text> : null}
                  {fileError ? <Text color="color.text.danger">{fileError}</Text> : null}
                </Stack>
              </Box>
              <Box xcss={pasteWidth}>
                <Stack space="space.050">
                  <Label labelFor="lp-map">or paste it</Label>
                  <TypedField isLong id="lp-map" minimumRows={6} resize="vertical" isMonospaced value={text} isDisabled={disabled} onChange={(e) => {
                    if (edit()) { setText(e.target.value); setFileName(''); }
                  }} placeholder="type,id,name,extra" />
                  {tooBig ? <Text size="small" color="color.text.danger">{`The map is too large. Use ${sizeLimit} KB or less.`}</Text> : null}
                  <Inline space="space.100" shouldWrap>
                    <LoadingButton isLoading={busy === 'preview'} isDisabled={disabled || !text.trim() || !!tooBig} onClick={() => check({ text })}>Preview</LoadingButton>
                    <LoadingButton appearance="subtle" isLoading={busy === 'current'} isDisabled={disabled} onClick={() => sample('current')}>Load the current map as CSV</LoadingButton>
                  </Inline>
                </Stack>
              </Box>
            </Inline>
          </Stack>
        ) : null}
        {busy === 'replace' ? <Loading text="Saving the service map…" /> : null}
        {err ? <Failure error={err} /> : null}
        {groupChoices.length ? (
          <Stack space="space.100">
            <Heading size="small">Suggested redundancy groups</Heading>
            <Text>{`These items link directly to the service and share the same Assets object type${groupChoices[0].itemType ? ' and Item type value' : ''}. Only group items that can cover for one another. Without confirmation the service needs all of them.`}</Text>
            <Box><Small>Choose a minimum, update the preview, then replace the map to confirm. Last Path keeps the choices for each read. Nothing is written to Assets.</Small></Box>
            {groupChoices.slice(groupPage * GROUP_PAGE, (groupPage + 1) * GROUP_PAGE).map((group) => {
              const n = group.items.length;
              const options = [{ label: 'Require all (no group)', value: 0 },
                ...group.items.map((_, i) => ({ label: `${i + 1} must stay up`, value: i + 1 }))];
              const label = `${group.name} (${group.service})`;
              const itemCount = `${n} ${group.typeLabel}${group.itemType ? ` (${group.itemType})` : ''}`;
              return (
                <Stack key={group.id} space="space.050">
                  <Text weight="bold">{`${group.serviceName} (${group.service})`}</Text>
                  <Small>{itemCount}</Small>
                  {n > 12 ? <TextArea aria-label={`Items for ${label}`} isReadOnly minimumRows={3} resize="vertical" value={group.items.join(', ')} />
                    : <Text>{group.items.join(', ')}</Text>}
                  <Label labelFor={group.id}>Minimum running</Label>
                  <Select id={group.id} aria-label={`Minimum running for ${label}`} isDisabled={disabled} isSearchable={n > 12}
                    options={options} value={options[group.k || 0]} onChange={(o) => chooseMinimum(group.id, o?.value)} />
                </Stack>
              );
            })}
            {groupChoices.length > GROUP_PAGE ? (
              <Inline space="space.100" alignBlock="center">
                <Button isDisabled={disabled || !groupPage} onClick={() => setGroupPage(groupPage - 1)}>Previous suggestions</Button>
                <Text>{`${groupPage * GROUP_PAGE + 1}–${Math.min((groupPage + 1) * GROUP_PAGE, groupChoices.length)} of ${groupChoices.length}`}</Text>
                <Button isDisabled={disabled || (groupPage + 1) * GROUP_PAGE >= groupChoices.length} onClick={() => setGroupPage(groupPage + 1)}>Next suggestions</Button>
              </Inline>
            ) : null}
            {preview.groupsEdited ? (
              <Inline><Button appearance="primary" isDisabled={disabled}
                onClick={() => preview.revision === revision.current && check(preview.payload, groupPage)}>Update preview</Button></Inline>
            ) : null}
          </Stack>
        ) : null}
        {previewDraftGone ? <Small>This draft is no longer waiting.</Small> : null}
        {preview?.report && !previewDraftGone ? (
          <MapPreview preview={preview} allowSuggestions={mode === 'csv' || mode === 'draft'} demoMap={demoMap} accept={accept} setAccept={setAccept}
            showNames={showNames} setShowNames={setShowNames} orphansOk={orphansOk} setOrphansOk={setOrphansOk}
            locked={disabled} saving={busy === 'replace'} onApply={replace} />
        ) : null}
      </Stack>
    </Box>
  );
}

const diffKinds = [['cis', 'Items'], ['groups', 'Groups'], ['services', 'Services']];
const diffColumns = [['added', 'Added', 'added'], ['removed', 'Removed', 'removed'], ['changed', 'Changed', 'default']];
const verdictMetrics = [
  ['collisions', 'Outages'], ['exposures', 'No spare left'], ['alone', 'Planned'],
  ['covered', 'Joint outages during planned downtime'], ['unchecked', 'Changes with missing or unmapped items'],
];

// Only more outages carry a color. Fewer is not good news here: the schedule is the same, only the map changed.
const outageColor = (key, before, after) => (key === 'collisions' && after[key] > before[key] ? 'color.text.danger' : 'color.text');

function VerdictComparison({ verdicts }) {
  if (verdicts.timedOut) return <Text>The schedule comparison timed out. Preview again to check the verdicts.</Text>;
  if (verdicts.empty) return <Text>No upcoming changes to compare with this map.</Text>;
  const { before, after, newlyDown = [], noLongerDown = [], noLongerChecked = [], moreServices } = verdicts;
  const equalCounts = verdictMetrics.every(([key]) => before[key] === after[key]);
  const named = newlyDown.length + noLongerDown.length + noLongerChecked.length > 0;
  // One line says how many outages there are and which ones would reach a new service.
  const summary = verdicts.outageSummary;
  return (
    <Stack space="space.100">
      {summary ? <Box><Text weight="medium">{summary}</Text></Box> : null}
      {newlyDown.filter((row) => !(summary && row.partOfExistingOutage)).map((row) => (
        <Box key={`${row.service} ${row.start}`}><Text weight="medium" color="color.text.danger">{`${row.text}.`}</Text></Box>
      ))}
      {newlyDown.length && equalCounts && !summary ? (
        <Small>The number of outages can stay the same, because one outage can reach several services.</Small>
      ) : null}
      <Box><Text weight="bold">Schedule verdicts before → after</Text></Box>
      <Inline space="space.400" shouldWrap>
        {verdictMetrics.slice(0, 3).filter(([key]) => !(summary && key === 'collisions')).map(([key, label]) => (
          <Stack key={key} space="space.025">
            <Small>{label}</Small>
            <Box><Text size="large" weight="bold" color={outageColor(key, before, after)}>{`${before[key]} → ${after[key]}`}</Text></Box>
          </Stack>
        ))}
      </Inline>
      {verdictMetrics.slice(3).filter(([key]) => before[key] || after[key]).map(([key, label]) => (
        <Small key={key}>{`${label}: ${before[key]} → ${after[key]}`}</Small>
      ))}
      {noLongerDown.length ? <Box><Text>{`No longer predicted to go down: ${noLongerDown.join(', ')}.`}</Text></Box> : null}
      {noLongerChecked.length ? <Box><Text>{`Not on this map, so their predicted downtime is no longer checked: ${noLongerChecked.join(', ')}.`}</Text></Box> : null}
      {moreServices ? <Small>{`And ${plural(moreServices, 'more service')}.`}</Small> : null}
      {after.collisions < before.collisions ? (
        <Text>The schedule is the same, so fewer outages come only from the new map. Check that each group it changes really has that spare.</Text>
      ) : null}
      {equalCounts && !named ? <Small>{verdicts.same ? 'Same findings as now.' : 'The counts stay the same. The findings change.'}</Small> : null}
      {verdicts.limited ? <Small>Some rolling work was checked with all items down.</Small> : null}
    </Stack>
  );
}

export function MapPreview({ preview, allowSuggestions, demoMap, accept, setAccept, showNames, setShowNames, orphansOk, setOrphansOk, locked, saving, onApply }) {
  const { report, diff, verdicts } = preview;
  const rows = diff && diffKinds.map(([key, label]) => ({
    key,
    cells: [
      { key: 'name', content: label },
      ...diffColumns.map(([column, , appearance]) => ({
        key: column, content: <Badge appearance={diff[key][column].length ? appearance : 'default'} max={false}>{diff[key][column].length}</Badge>,
      })),
    ],
  }));
  const hasNames = diff && diffKinds.some(([key]) => diffColumns.some(([column]) => diff[key][column].length));
  // A handful of edits reads better as plain lines than as a table of zeros behind a button.
  const edited = diff ? diffKinds.reduce((n, [key]) => n + diffColumns.reduce((m, [column]) => m + diff[key][column].length, 0), 0) : 0;
  const few = edited <= 8;
  const names = (showNames || few) && hasNames ? diffKinds.flatMap(([key, label]) => diffColumns
    .filter(([column]) => diff[key][column].length).map(([column, heading]) => {
      const list = diff[key][column];
      const visible = preview.format === 'assets' && list.length > PREVIEW_NAMES
        ? `${list.slice(0, PREVIEW_NAMES).join(', ')} and ${list.length - PREVIEW_NAMES} more` : list.join(', ');
      return `${label} ${heading.toLowerCase()}: ${visible}`;
    })).join('\n') : null;
  const linked = diff?.cis.linked;
  const detailsUpdated = diff?.cis.detailsUpdated;
  return (
    <Stack space="space.100">
      <Text>{`Read ${plural(report.cis, 'configuration item')}, ${plural(report.groups, 'redundancy group')} and ${plural(report.services, 'business service')}.`}</Text>
      {preview.notRead?.length ? (
        <Stack space="space.050">
          {preview.notRead.map((label) => <Small key={label}>{`Assets did not supply ${label.toLowerCase()}.`}</Small>)}
          <Small>Missing user counts and regular rates use zero. Missing off-hours rates use the regular rate.</Small>
        </Stack>
      ) : null}
      {report.errors.length ? <SectionMessage appearance="error" title="Fix these before importing"><Stack space="space.050">{report.errors.slice(0, 12).map((x, i) => <Text key={`e${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
      {report.warnings.length ? <SectionMessage appearance="warning" title="Review these warnings"><Stack space="space.050">{report.warnings.slice(0, 12).map((x, i) => <Text key={`w${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
      {report.errors.length > 12 ? <TextArea aria-label="More errors" isReadOnly minimumRows={3} resize="vertical" value={report.errors.slice(12).join('\n')} /> : null}
      {report.warnings.length > 12 ? <TextArea aria-label="More warnings" isReadOnly minimumRows={3} resize="vertical" value={report.warnings.slice(12).join('\n')} /> : null}
      {verdicts ? <VerdictComparison verdicts={verdicts} /> : null}
      {verdicts?.warning ? <Text color="color.text.warning">{verdicts.warning}</Text> : null}
      {rows ? (
        <Stack space="space.050">
          <Heading size="small">Changes to the saved map</Heading>
          {few ? (names ? names.split('\n').map((line) => <Box key={line}><Text>{line}</Text></Box>) : <Box><Text>No item, group or service changes.</Text></Box>) : (
            <Box xcss={prose}>
              <DynamicTable head={{ cells: [{ key: 'name', content: 'Map entries' },
                ...diffColumns.map(([key, content]) => ({ key, content }))] }} rows={rows} />
            </Box>
          )}
          {linked ? <Small>{`${plural(linked, 'item')} now linked to ${linked === 1 ? 'its Assets object' : 'their Assets objects'}.`}</Small> : null}
          {detailsUpdated ? <Small>{`${plural(detailsUpdated, 'item')} with updated Assets details.`}</Small> : null}
          {Object.entries(diff.cis.edits || {}).map(([reason, n]) => <Small key={reason}>{`${reason} for ${plural(n, 'item')}.`}</Small>)}
          {hasNames && !few ? <Inline><Button appearance="subtle" onClick={() => setShowNames(!showNames)}>{showNames ? 'Hide names' : 'Show names'}</Button></Inline> : null}
          {names && !few ? <TextArea aria-label="Changed map entries" isReadOnly minimumRows={3} resize="vertical" value={names} /> : null}
          {accept.length ? <Small>These counts are before adding the suggested groups you selected.</Small> : null}
        </Stack>
      ) : null}
      {preview.draftDetails?.lines.length ? (
        <Stack space="space.050">
          <Heading size="small">What the draft says</Heading>
          {preview.draftDetails.lines.map((line) => <Box key={line}><Text>{line}</Text></Box>)}
          {preview.draftDetails.more ? <Small>{`And ${plural(preview.draftDetails.more, 'more entry', 'more entries')}.`}</Small> : null}
        </Stack>
      ) : null}
      {allowSuggestions && preview.suggestions?.length ? (
        <Stack space="space.050">
          <Text weight="bold">Possible redundancy the map does not record</Text>
          <Text>Tick the groups whose items can cover for each other. Last Path uses the shown minimum to check those services.</Text>
          {preview.suggestions.map((g) => (
            <Checkbox key={g.id} label={`${g.name}. Keep ${g.k} running (${g.of.map((x) => String(x).replace(/^ci:/, '')).join(', ')}).`}
              isDisabled={locked} isChecked={accept.includes(g.id)}
              onChange={() => setAccept(accept.includes(g.id) ? accept.filter((x) => x !== g.id) : [...accept, g.id])} />
          ))}
        </Stack>
      ) : null}
      {report.unconfirmedGroups?.length ? (
        <SectionMessage appearance="warning" title="Minimum assumed">
          <Stack space="space.050">
            <Text>These groups do not say how many members must stay up, so Last Path assumes one is enough (the most forgiving reading) until you set it:</Text>
            <Text>{(report.unconfirmedNames || report.unconfirmedGroups).join(', ')}</Text>
          </Stack>
        </SectionMessage>
      ) : null}
      {preview.ok && demoMap ? <SectionMessage appearance="information"><Text>Replacing the demo map recalculates the verdicts. “Reset demo to its starting state” brings the demo map back.</Text></SectionMessage> : null}
      {preview.ok && preview.orphans ? (
        <SectionMessage appearance="warning" title={`${plural(preview.orphans, 'tracked change')} would not be checked`}>
          <Stack space="space.100">
            <Text>These changes have missing items in the preview. Last Path will mark them “Not checked”.</Text>
            <Checkbox label="Use the map even with these unchecked changes" isDisabled={locked} isChecked={orphansOk}
              onChange={() => setOrphansOk(!orphansOk)} />
          </Stack>
        </SectionMessage>
      ) : null}
      {preview.ok ? (
        <Inline space="space.100">
          <LoadingButton appearance={preview.orphans > 0 ? 'warning' : 'primary'} isLoading={saving}
            isDisabled={locked || (preview.orphans > 0 && !orphansOk)} onClick={onApply}>Use this map</LoadingButton>
        </Inline>
      ) : null}
    </Stack>
  );
}

// What the map says before any change is scheduled: single points of failure, what each item takes with it, and
// groups whose members share one fate (same data centre, same storage).
function titleCount(missing, named) {
  if (!named) return missing === 1 ? 'Its title does not name an item on the map.' : 'None of their titles names an item on the map.';
  if (missing === 1) return 'Its title names them.';
  if (named === missing) return 'Their titles name them.';
  return named === 1 ? 'The title of 1 names them.' : `The titles of ${named} name them.`;
}

function TitleItems({ candidates, locked, onRefresh }) {
  const [excluded, setExcluded] = useState([]);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const { missing, named, editable, rows, stamp } = candidates;
  const selected = rows.filter(({ id }) => !excluded.includes(id));
  const add = async () => {
    if (active.current || locked || !selected.length) return;
    active.current = true;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const receipt = await call('addTitleItems', { rows: selected.map(({ id, items, unclear }) => ({ id, items, unclear })), stamp });
      const keys = new Map(selected.map(({ id, key }) => [id, key]));
      setResult({ ...receipt, skipped: receipt.skipped.map((row) => ({ ...row, key: row.key || keys.get(row.id) })) });
      await onRefresh();
    } catch (e) { setError(e.message); }
    finally { active.current = false; setBusy(false); }
  };
  if (!missing && !result && !error) return null;
  return (
    <Stack space="space.075">
      {missing ? <Text>{`${missing} ${missing === 1 ? 'change does' : 'changes do'} not say which items ${missing === 1 ? 'it takes' : 'they take'} down. ${titleCount(missing, named)}`}</Text> : null}
      {missing && !editable ? <Text>Add the items in Jira.</Text> : null}
      {editable && named > rows.length ? <Small>{`Showing the first ${rows.length} changes whose titles name items.`}</Small> : null}
      {rows.map(({ id, key, title, items, unclear }) => (
        <Stack key={id} space="space.025">
          <Checkbox label={`${key} · ${title} · ${items.join(', ')}`} isChecked={!excluded.includes(id)} isDisabled={locked || busy}
            onChange={() => setExcluded((old) => old.includes(id) ? old.filter((value) => value !== id) : [...old, id])} />
          {unclear ? <Small>{unclearTitleRange}</Small> : null}
        </Stack>
      ))}
      {rows.length ? <Inline><LoadingButton isLoading={busy} isDisabled={locked || !selected.length} onClick={add}>
        {`Add the items to ${plural(selected.length, 'change')}`}
      </LoadingButton></Inline> : null}
      {result ? <SectionMessage appearance={result.skipped.length ? 'warning' : 'success'}>
        <Text>{`Added items to ${plural(result.written, 'change')}.`}</Text>
        {result.skipped.map(({ id, key, reason }) => <Text key={id}>{`${key} · ${reason}`}</Text>)}
      </SectionMessage> : null}
      {error ? <Failure error={error} /> : null}
    </Stack>
  );
}

export function MapHealth({ health, locked, onAddItems, onRefresh }) {
  if (!health || (health.empty && health.servicesOnlyCount === 0 && !health.titleItems && !health.unmapped?.length && !health.unmappedHiddenCount)) return null;
  const top = (health.blastRadius || []).slice(0, 8);
  const rows = top.map((b) => ({
    key: b.ci,
    cells: [
      { key: 'i', content: <Text weight="bold">{b.ci}</Text> },
      { key: 'd', content: b.down.length ? <Text color="color.text.danger">{b.down.join(', ')}</Text> : <Text color="color.text.subtle">nothing</Text> },
      { key: 'n', content: <Text>{b.noRedundancy.join(', ') || '—'}</Text> },
    ],
  }));
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center"><Icon glyph="shield" color="color.icon.brand" label="" /><Heading size="small">Map health</Heading></Inline>
        {health.servicesOnlyCount === null ? <Text>Jira could not verify which changes you can see. The count of changes with only affected services is unavailable.</Text>
          : health.servicesOnlyCount ? <SectionMessage appearance="warning">
            <Text weight="bold">{`${plural(health.servicesOnlyCount, 'change')} Last Path cannot check yet`}</Text>
            <Text>These visible changes name affected services only. Use the item field in Changes and windows to list what each change takes down.</Text>
          </SectionMessage> : null}
        {health.titleItems ? <TitleItems candidates={health.titleItems} locked={locked} onRefresh={onRefresh} /> : null}
        {health.unmapped?.length || health.unmappedHiddenCount ? (
          <SectionMessage appearance="warning" title="Items your changes take down that are not in the map">
            <Stack space="space.100">
              {health.unmapped?.length ? (
                <Stack space="space.050">
                  <Text>{`${health.unmapped.map(({ id, changes }) => `${id} (${plural(changes, 'change')})`).join(', ')}.`}</Text>
                  <Box><Text>Add them and link them to their services, or fix the names in Jira.</Text></Box>
                  <Inline><Button isDisabled={locked} onClick={() => onAddItems(health.unmapped.map(({ id }) => id))}>Add these items</Button></Inline>
                </Stack>
              ) : null}
              {health.unmappedHiddenCount ? <Text>{`${plural(health.unmappedHiddenCount, 'change')} you cannot see also ${health.unmappedHiddenCount === 1 ? 'names' : 'name'} unmapped items.`}</Text> : null}
            </Stack>
          </SectionMessage>
        ) : null}
        {health.shortened ? <SectionMessage appearance="warning"><Text>This map is large. Some health findings are omitted. Review the exported map for all dependencies.</Text></SectionMessage> : null}
        {health.empty ? null : health.singlePoints.length
          ? <SectionMessage appearance="warning" title="Single points of failure today">
            <Stack space="space.050">
              <Text>{health.singlePoints.map((x) => `${x.serviceName} (${x.cis.join(', ')})`).join(', ')}</Text>
              <Box><Text>Any change to these items takes the service down. Add a second item to a group, or plan these changes as downtime.</Text></Box>
            </Stack>
          </SectionMessage>
          : !health.shortened ? <Text>No business service depends on a single item.</Text> : null}
        {(health.sharedFate || []).map((f) => <Text key={f.groupId}>{`Shared fate: ${f.reason}`}</Text>)}
        {rows.length ? (
          <Stack space="space.050">
            <Text weight="bold">Biggest blast radius when one item goes down</Text>
            <DynamicTable head={{ cells: [{ key: 'i', content: 'Item', width: 16 }, { key: 'd', content: 'Takes down', width: 28 }, { key: 'n', content: 'Leaves with no spare' }] }} rows={rows} />
          </Stack>
        ) : null}
      </Stack>
    </Box>
  );
}
