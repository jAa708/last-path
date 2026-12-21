import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, DynamicTable, Heading, Icon, Inline, Label, LinkButton, List, ListItem, LoadingButton, Lozenge,
  SectionMessage, Select, Stack, Text, TextArea, xcss,
} from '@forge/react';
import { showFlag } from '@forge/bridge';
import { call, appLinks, goTo, money, plural, MODULES } from './api';
import { Failure, Loading, Rich } from './parts';
import { BusinessHours } from './businessHours';
import { BufferSetting, ChangeSource, PlanningSettings, Steps, WindowsEditor } from './connect';
import { AssetsPicker } from './assetsPicker';
import { MapEditor } from './mapEditor';
import { WorkflowSetting } from './workflow';
import { CabDestination } from './cab';
import { initialZone, reloadEditors, zoneOptions } from './forms';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const hero = xcss({
  padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised',
  borderLeftStyle: 'solid', borderLeftWidth: '4px', borderLeftColor: 'color.border.brand',
});
const prose = xcss({ maxWidth: '980px' });
const TYPE = { software: 'software', service_desk: 'service management', business: 'business' };
const keepDemoItems = 'If you keep the work items, Last Path removes last-path-downtime-40m from the demo SSO reboots with your edit permission. Other labels stay in Jira.';
const MAX_BYTES = 450 * 1024; // the platform refuses requests over 500 KB; leave room for the rest of the call
const GROUP_PAGE = 8;
const bytes = (s) => {
  try { return new TextEncoder().encode(s).length; } catch (e) { return unescape(encodeURIComponent(s)).length; }
};

const Small = ({ children }) => <Text size="small" color="color.text.subtle">{children}</Text>;
const Note = ({ m }) => (m ? <SectionMessage appearance={m.tone || 'success'}><Text>{m.text}</Text></SectionMessage> : null);

function verdictLine({ before, after, same, limited, timedOut, empty }) {
  if (timedOut) return 'The schedule comparison timed out. Preview again to check the verdicts.';
  if (empty) return 'No upcoming changes to compare with this map.';
  const counts = (t) => [
    plural(t.collisions, 'outage'), `${plural(t.exposures, 'combination')} with no redundancy left`,
    plural(t.alone, 'planned outage'),
    t.covered && `${plural(t.covered, 'joint outage')} during planned downtime`,
    t.unchecked && `${plural(t.unchecked, 'change')} with missing or unmapped items`,
  ].filter(Boolean).join(', ');
  const current = counts(before);
  const next = counts(after);
  const comparison = current !== next ? `now: ${current}`
    : same ? 'same as now' : 'same counts, different findings';
  return `With this map: ${next} — ${comparison}.${limited ? ' Some rolling work was checked with all items down.' : ''}`;
}

// All three inputs share one review step. Keep the exact preview payload,
// including its map revision, until the admin applies it or edits the draft.
function MapImport({ onReplaced, demoMap, locked, onBusy, onOpen, tz, topology, topologyVersion, assets }) {
  const [text, setText] = useState('');
  const [mode, setMode] = useState(assets || topology?.services.length ? 'summary' : 'csv');
  const [preview, setPreview] = useState(null);
  const [accept, setAccept] = useState([]);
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
    setPreview(null); setAccept([]); setGroupPage(0); setOrphansOk(false); setErr(null);
  };
  // UI Kit may deliver queued control events after the write started.
  const edit = () => {
    if (sending.current || locked) return false;
    clear();
    return true;
  };
  const choose = (next) => {
    if (!edit()) return;
    onOpen?.(next !== 'summary');
    setMode(next);
  };
  const run = async (key, fn) => {
    if (sending.current || locked) return;
    sending.current = true;
    setBusy(key); onBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr(e.message); }
    finally { sending.current = false; setBusy(null); onBusy(false); }
  };
  const sample = (kind) => run(kind, async () => {
    clear();
    const r = await call('sampleCsv', { kind });
    setText(r.text);
  });
  const payloadBytes = (t) => bytes(JSON.stringify({ text: t, accept }));
  const tooBig = text && payloadBytes(text) > MAX_BYTES;
  const check = (payload, page = 0) => run('preview', async () => {
    if (assets && !payload.config) return;
    // The picker and Read again still hold the original settings. Reusing
    // either preview button must preserve the pending minimums. An edit
    // to the schema, bindings or references clears them via edit().
    if (payload.config && reviewedGroups.current) {
      payload = { config: { ...payload.config, overrides: reviewedGroups.current } };
    }
    clear();
    if (payload.text && payloadBytes(payload.text) > MAX_BYTES) {
      throw new Error(`This map is ${Math.round(payloadBytes(payload.text) / 1024)} KB. Reduce it to ${Math.round(MAX_BYTES / 1024)} KB or less before previewing.`);
    }
    if (payload.config && bytes(JSON.stringify(payload)) > MAX_BYTES) {
      throw new Error('Too many Assets settings to send. Narrow the selection and preview again.');
    }
    const result = await call(payload.config ? 'assetsPreview' : 'importPreview', payload);
    reviewedGroups.current = payload.config?.overrides || null;
    if (page && result.suggestions?.length > page * GROUP_PAGE) setGroupPage(page);
    setPreview({ ...result, payload, revision: revision.current });
  });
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
    if (!assets || mode !== 'disconnect') return;
    clear();
    await call('switchMapSource', { topologyVersion });
    await onReplaced('You can now edit this map in Last Path. Hourly reads from Assets have stopped.');
  });
  const replace = () => run('replace', async () => {
    if (!preview?.ok || preview.revision !== revision.current || (preview.orphans > 0 && !orphansOk)) return;
    const { payload, previewHash } = preview;
    if (assets && !payload.config) return;
    const confirmation = { previewHash, force: preview.orphans > 0, tz };
    clear(); // A failure or stale schedule always requires a fresh preview.
    const r = payload.config
      ? await call('assetsApply', { config: payload.config, ...confirmation })
      : await call('importApply', { text: payload.text, accept, ...confirmation });
    await onReplaced(`Service map replaced: ${plural(r.cis, 'configuration item')}, ${plural(r.groups, 'redundancy group')}, ${plural(r.services, 'business service')}.${r.rewired ? ` ${plural(r.rewired, 'service dependency', 'service dependencies')} now use the redundancy you confirmed.` : ''}${r.windowsAdded ? ' Added two night maintenance windows next weekend so Last Path has somewhere to re-slot changes.' : ''}${r.orphans ? ` Last Path marks ${plural(r.orphans, 'tracked change')} with missing or unmapped items as “Not checked”.` : ''}`);
  });
  const rep = preview?.report;
  const diff = preview?.diff && [['cis', 'Items'], ['groups', 'Groups'], ['services', 'Services']]
    .map(([key, name]) => ({ name, ...preview.diff[key] }));
  const names = diff?.flatMap((row) => ['added', 'removed', 'changed'].filter((key) => row[key].length)
    .map((key) => `${row.name} ${key} · ${row[key].join(', ')}`)).join('\n');
  const date = assets?.readAt ? new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: tz,
  }).format(assets.readAt) : '';
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">Your own service map</Heading>
        {assets ? (
          <Stack space="space.100">
            <Text>{`Map read from Assets schema ${assets.schemaName} on ${date} ${tz}, ${plural(topology.cis.length, 'item')}, ${plural(topology.groups.length, 'group')}, ${plural(topology.services.length, 'service')}.`}</Text>
            <Box><Text size="small" color="color.text.subtle">Edit it in Assets, then Read again</Text></Box>
            {assets.error ? <SectionMessage appearance="warning" title="The last Assets read failed"><Text>{assets.error}</Text></SectionMessage> : null}
          </Stack>
        ) : <Box xcss={prose}><Text>The pieces usually exist in a CMDB, Assets or a spreadsheet. Your team usually adds the redundancy rules (k of n, how many paths must stay up). Allow about an hour to map your five most critical services.</Text></Box>}
        {mode === 'assets' ? (
          <AssetsPicker saved={assets?.config} locked={disabled} loading={busy === 'preview'} onEdit={edit}
            onPreview={check} onCancel={() => choose('summary')} />
        ) : mode === 'editor' ? (
          <Inline><Button appearance="subtle" isDisabled={disabled} onClick={() => choose('summary')}>
            {assets ? 'Close map' : 'Discard edits'}
          </Button></Inline>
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
        {mode === 'editor' ? <MapEditor topology={topology} topologyVersion={topologyVersion} locked={disabled} readOnly={!!assets}
          loading={busy === 'preview'} onEdit={edit} onPreview={check} /> : null}
        {!assets && mode === 'csv' ? (
          <Stack space="space.100">
            <Box xcss={prose}><Text>Use CSV columns type,id,name,extra and rows of type service, ci, group, member and depends. For an off-hours rate, add offHoursCostPerHour to the service’s extra column. Paste the map here and preview it. Nothing changes until you click Replace.</Text></Box>
            <Inline space="space.100" shouldWrap>
              <LoadingButton appearance="subtle" isLoading={busy === 'tiny'} isDisabled={disabled} onClick={() => sample('tiny')}>Load a tiny example</LoadingButton>
              <LoadingButton appearance="subtle" isLoading={busy === 'current'} isDisabled={disabled} onClick={() => sample('current')}>Load the current map as CSV</LoadingButton>
            </Inline>
            <Label labelFor="lp-map">Service map (CSV or JSON)</Label>
            <TextArea id="lp-map" minimumRows={10} resize="vertical" isMonospaced value={text} isDisabled={disabled} onChange={(e) => { if (edit()) setText(e.target.value); }} placeholder="type,id,name,extra" />
            {tooBig ? <Text size="small" color="color.text.danger">{`${Math.round(payloadBytes(text) / 1024)} KB: too large to send at once (limit ${Math.round(MAX_BYTES / 1024)} KB). Remove comment lines and unused columns; each import replaces the whole map.`}</Text> : null}
            <Inline space="space.100"><LoadingButton isLoading={busy === 'preview'} isDisabled={disabled || !text.trim() || !!tooBig} onClick={() => check({ text })}>Preview</LoadingButton></Inline>
          </Stack>
        ) : null}
        {busy === 'replace' ? <Loading text="Saving the service map…" /> : null}
        {err ? <Failure error={err} /> : null}
        {groupChoices.length ? (
          <Stack space="space.100">
            <Heading size="small">Suggested redundancy groups</Heading>
            <Text>These items have the same Assets object type and link directly to the service. Only group items that can cover for one another. Without confirmation the service needs all of them.</Text>
            <Box><Small>Choose a minimum, update the preview, then replace the map to confirm. Last Path keeps the choices for each read. Nothing is written to Assets.</Small></Box>
            {groupChoices.slice(groupPage * GROUP_PAGE, (groupPage + 1) * GROUP_PAGE).map((group) => {
              const n = group.items.length;
              const options = [{ label: 'Require all (no group)', value: 0 },
                ...group.items.map((_, i) => ({ label: `${i + 1} of ${n}`, value: i + 1 }))];
              const label = `${group.name} (${group.service})`;
              return (
                <Stack key={group.id} space="space.050">
                  <Text weight="bold">{`${group.serviceName} (${group.service})${n > 12 ? ` · ${n} ${group.typeLabel}` : ''}`}</Text>
                  {n > 12 ? <TextArea aria-label={`Items for ${label}`} isReadOnly minimumRows={3} resize="vertical" value={group.items.join(', ')} />
                    : <Text>{`${group.items.join(', ')} · ${n} ${group.typeLabel}`}</Text>}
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
        {rep ? (
          <Stack space="space.100">
            <Text>{`Read ${plural(rep.cis, 'configuration item')}, ${plural(rep.groups, 'redundancy group')} and ${plural(rep.services, 'business service')}.`}</Text>
            {preview.notRead?.length ? (
              <Stack space="space.050">
                {preview.notRead.map((label) => <Box key={label}><Small>{`${label} · not read from Assets`}</Small></Box>)}
                <Box><Small>Unmapped fields do not carry over. Item text stays blank, missing user counts and regular rates use zero, and missing off-hours rates use the regular rate.</Small></Box>
              </Stack>
            ) : null}
            {rep.errors.length ? <SectionMessage appearance="error" title="Fix these before importing"><Stack space="space.050">{rep.errors.slice(0, 12).map((x, i) => <Box key={`e${i}`}><Text>{x}</Text></Box>)}</Stack></SectionMessage> : null}
            {rep.warnings.length ? <SectionMessage appearance="warning" title="Worth a look"><Stack space="space.050">{rep.warnings.slice(0, 12).map((x, i) => <Box key={`w${i}`}><Text>{x}</Text></Box>)}</Stack></SectionMessage> : null}
            {rep.errors.length > 12 ? <TextArea aria-label="More errors" isReadOnly minimumRows={3} resize="vertical" value={rep.errors.slice(12).join('\n')} /> : null}
            {rep.warnings.length > 12 ? <TextArea aria-label="More warnings" isReadOnly minimumRows={3} resize="vertical" value={rep.warnings.slice(12).join('\n')} /> : null}
            {diff ? (
              <Stack space="space.050">
                <Heading size="small">Changes to the saved map</Heading>
                {preview.verdicts ? <Box><Text weight="bold">{verdictLine(preview.verdicts)}</Text></Box> : null}
                {preview.verdicts?.warning ? <Text color="color.text.warning">{preview.verdicts.warning}</Text> : null}
                {diff.map((r) => <Box key={r.name}><Text>{`${r.name} · ${r.added.length} added · ${r.removed.length} removed · ${r.changed.length} changed`}</Text></Box>)}
                {Object.entries(preview.diff.cis.edits || {}).map(([reason, n]) =>
                  <Box key={reason}><Small>{`${reason} · ${plural(n, 'item')}`}</Small></Box>)}
                {names ? <TextArea aria-label="Changed map entries" isReadOnly minimumRows={3} resize="vertical" value={names} /> : null}
                {accept.length ? <Box><Small>These counts are before adding the suggested groups you selected.</Small></Box> : null}
              </Stack>
            ) : null}
            {mode === 'csv' && preview.suggestions && preview.suggestions.length ? (
              <Stack space="space.050">
                <Rich><Text as="strong">Possible redundancy the map does not record.</Text> These items look like copies of each other by name. Tick the ones that really back each other up; services that need all of them will then need only k of them:</Rich>
                {preview.suggestions.map((g) => (
                  <Checkbox key={g.id} label={`${g.name}: ${g.k} of ${g.of.length} (${g.of.map((x) => String(x).replace(/^ci:/, '')).join(', ')})`} isDisabled={disabled} isChecked={accept.includes(g.id)} onChange={() => setAccept(accept.includes(g.id) ? accept.filter((x) => x !== g.id) : [...accept, g.id])} />
                ))}
              </Stack>
            ) : null}
            {rep.unconfirmedGroups && rep.unconfirmedGroups.length ? <SectionMessage appearance="warning" title="Redundancy assumed"><Text>{`These groups have no k in the map, so Last Path assumes 1 of n (the most forgiving reading) and marks them “k assumed” until you set k: ${rep.unconfirmedGroups.join(', ')}.`}</Text></SectionMessage> : null}
            {preview.ok && demoMap ? <SectionMessage appearance="information"><Text>Replacing the demo map recalculates the verdicts. “Reset demo to its starting state” brings the demo map back.</Text></SectionMessage> : null}
            {preview.ok && preview.orphans ? (
              <SectionMessage appearance="warning" title={`${plural(preview.orphans, 'tracked change')} would not be checked`}>
                <Stack space="space.100">
                  <Text>Last Path marks changes with missing or unmapped items as “Not checked”. Add the items each change takes down and check that they appear in this map.</Text>
                  <Checkbox label="I understand: replace the map anyway" isDisabled={disabled} isChecked={orphansOk} onChange={() => setOrphansOk(!orphansOk)} />
                </Stack>
              </SectionMessage>
            ) : null}
            {preview.ok ? (
              <Inline space="space.100">
                <LoadingButton appearance="warning" isLoading={busy === 'replace'} isDisabled={disabled || (preview.orphans > 0 && !orphansOk)} onClick={replace}>{preview.orphans > 0 ? 'Replace anyway' : 'Replace the service map'}</LoadingButton>
              </Inline>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Box>
  );
}

// What the map says before any change is scheduled: single points of failure, what each item takes with it, and
// groups whose members share one fate (same data centre, same storage).
function MapHealth({ health }) {
  if (!health || (health.empty && health.servicesOnlyCount === 0)) return null;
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
            <Text>These visible changes name affected services only. List the items each change takes down in the item field set below.</Text>
          </SectionMessage> : null}
        {health.shortened ? <SectionMessage appearance="warning"><Text>This map is large. Some health findings are omitted. Review the exported map for all dependencies.</Text></SectionMessage> : null}
        {health.empty ? null : health.singlePoints.length
          ? <SectionMessage appearance="warning" title="Single points of failure today"><Text>{health.singlePoints.map((x) => `${x.serviceName} (${x.cis.join(', ')})`).join(' · ')}</Text></SectionMessage>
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

const App = () => {
  const [setup, setSetup] = useState(null);
  const [zoneDraft, setZoneDraft] = useState(null);
  const [generation, setGeneration] = useState(0);
  const [projects, setProjects] = useState({ status: 'idle', list: [] });
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [msg, setMsg] = useState(null); // { where: 'demo' | 'groups' | 'maint', text, tone }
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [links, setLinks] = useState({});
  const [health, setHealth] = useState(null);
  const [importing, setImporting] = useState(false);
  const [openMap, setOpenMap] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmPending, setConfirmPending] = useState(null); // 'recover' | 'cancel'
  const request = useRef(0);

  const loadHealth = async () => {
    const n = request.current;
    const health = await call('mapHealth').catch(() => null);
    if (n === request.current) setHealth(health);
  };
  const loadProjects = async () => {
    setProjects({ status: 'loading', list: [] });
    try { setProjects({ status: 'ok', list: await call('projects') }); } catch (e) { setProjects({ status: 'failed', list: [], error: e.message }); }
  };
  // A late answer from an older load never replaces a newer setup view.
  const load = async (keepDrafts = false) => {
    const n = ++request.current;
    try {
      let s = await call('setup');
      if (s.settings.demoWaiting && n === request.current) {
        try {
          await call('demoMaintenance');
          s = await call('setup');
        } catch (e) { /* Reset and Remove must remain available. */ }
      }
      if (n !== request.current) return;
      setSetup(s);
      if (!keepDrafts || !setup || setup.settings.tz !== s.settings.tz || setup.settings.tzSet !== s.settings.tzSet) setZoneDraft(null);
      if (reloadEditors(setup && setup.settings, s.settings, keepDrafts)) setGeneration(n);
      setLoadError(null);
      loadHealth();
      if (!s.settings.removal) loadProjects();
    } catch (e) { if (n === request.current) setLoadError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks); }, []);
  // Card saves refresh the summary only. A full reload (including demo
  // load, reset and removal) still reloads all three editors together.
  const refreshSummary = () => load(true);

  const run = async (key, where, fn, reloadOnError) => {
    if (busy || importing) return;
    setBusy(key); setError(null); setMsg(null);
    try { await fn(); } catch (e) { setError({ where, text: e.message }); if (reloadOnError) await load(); }
    setBusy(null);
  };
  const seed = (extra = {}) => run(extra.cancelPending ? 'cancel' : extra.recoverMissing ? 'recover' : 'seed', 'demo', async () => {
    const tz = initialZone(setup.settings);
    const pend = setup && setup.settings.pendingDemo;
    setConfirmPending(null);
    const r = await call('seed', { projectKey: pend ? pend.projectKey : project, tz, confirmReplace, ...extra });
    if (r.cancelled) {
      setMsg({ where: 'demo', tone: 'warning', text: `Demo load cancelled. ${r.created ? `${plural(r.created, 'work item')} it created ${r.created === 1 ? 'stays' : 'stay'} in Jira.` : 'It had not created any work item yet.'}${r.unconfirmed ? ` ${r.unconfirmed} more may exist if Jira created them late (label last-path-demo).` : ''} The previous map and schedule are kept.` });
      await load();
      return;
    }
    const created = r.count - (r.adopted || 0);
    const parts = [];
    if (created) parts.push(`created ${plural(created, 'demo change work item')}${r.issueType ? ` (type ${r.issueType})` : ''}`);
    if (r.adopted) parts.push(`reused ${plural(r.adopted, 'demo work item')} already there`);
    setMsg({ where: 'demo', text: r.alreadySeeded ? `The demo was already loaded in ${r.projectKey}.` : `Demo loaded in ${r.projectKey}: ${parts.join(' and ')}, plus the service map.` });
    setProjects({ status: 'idle', list: [] });
    await load();
  }, true);
  const reset = () => run('reset', 'demo', async () => {
    setConfirmReset(false);
    const r = await call('reset', { confirmDrops: (setup && setup.settings.resetDrops) || 0 });
    await load();
    setMsg({ where: 'demo', tone: r.warning ? 'warning' : 'success', text: `Demo reset: original service map, redundancy and planned times.${r.warning ? '' : ' Removed last-path-moved from demo work items.'}${r.untracked ? ` ${plural(r.untracked, 'change')} you added ${r.untracked === 1 ? 'was' : 'were'} taken off the schedule (their work items are untouched).` : ''}${r.missingDemo ? ` ${plural(r.missingDemo, 'demo work item')} no longer ${r.missingDemo === 1 ? 'has' : 'have'} a stored reference and ${r.missingDemo === 1 ? 'was' : 'were'} left out.` : ''}${r.warning ? ` ${r.warning}` : ''} Comments, links and CAB packs from earlier tries stay in Jira.` });
    loadHealth();
  }, true);
  const remove = (deleteIssues) => run(deleteIssues ? 'delete' : 'remove', 'demo', async () => {
    const r = await call('remove', { deleteIssues });
    const unfinished = r.done === false;
    const left = unfinished ? (r.remaining || 0) : 0;
    setConfirmRemove(false); setConfirmLeave(false);
    setMsg({
      where: 'demo',
      tone: unfinished || r.unconfirmed || r.labelFailures ? 'warning' : 'success',
      text: (unfinished
        ? `${plural(r.deleted || 0, 'demo work item')} deleted so far; ${left} left.${r.notDeleted ? ` ${plural(r.notDeleted, 'item')} could not be deleted this time (no permission, or Jira refused); Continue retries ${r.notDeleted === 1 ? 'it' : 'them'}, or leave ${r.notDeleted === 1 ? 'it' : 'them'} in Jira.` : ' Click Continue to keep going.'}`
        : deleteIssues
          ? `Demo removed: ${plural(r.deleted || 0, 'demo work item')} deleted and ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.notDeleted ? ` ${r.notDeleted} could not be deleted with your permissions; they keep the label last-path-demo.` : ''}${r.unconfirmed ? ` Jira did not confirm ${plural(r.unconfirmed, 'deletion')}; check the project for the label last-path-demo.` : ''}`
          : r.deleted
            ? `Demo removed from Last Path; deleting stopped. ${plural(r.deleted, 'demo work item')} ${r.deleted === 1 ? 'was' : 'were'} deleted.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''} Demo work items that were not deleted stay in Jira (label last-path-demo).`
            : `Demo removed from Last Path: ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''}${r.deleted || r.unconfirmed ? ' Demo work items that were not deleted stay in Jira (label last-path-demo).' : ' The demo work items stay in Jira (label last-path-demo).'}`)
        + (r.labelFailures ? ` Jira could not confirm removal of last-path-downtime-40m on ${plural(r.labelFailures, 'SSO work item')}. Check the labels in Jira.` : ''),
    });
    await load();
  }, true);
  const untrackMissing = () => run('untrack', 'maint', async () => {
    const r = await call('untrackMissing');
    setMsg({ where: 'maint', text: r.untracked ? `${plural(r.untracked, 'change')} that Last Path could not read ${r.untracked === 1 ? 'was' : 'were'} taken off the schedule. This does not mean Jira deleted ${r.untracked === 1 ? 'it' : 'them'}.` : 'Every tracked work item can still be read; nothing was untracked.' });
    await refreshSummary();
  });
  const setK = (group, k) => run(`k:${group.id}`, 'groups', async () => {
    await call('setGroupK', { groupId: group.id, k, topologyVersion: setup.settings.topologyVersion });
    await refreshSummary();
    const text = `${group.name} now needs ${k} of ${group.n}. Every verdict on the change board is recomputed.`;
    setMsg({ where: 'groups', text });
    try { showFlag({ id: `k-${group.id}-${k}`, title: 'Redundancy updated', description: text, type: 'success', isAutoDismiss: true }); } catch (e) { /* the message below the table stays */ }
    loadHealth();
  });

  if (!setup && loadError) return <Failure title="Last Path setup could not load" error={loadError} onRetry={() => { setLoadError(null); load(); }} />;
  const staleBanner = setup && loadError ? <Failure title="Setup could not reload; what you see may be out of date" error={loadError} onRetry={() => { setLoadError(null); load(); }} /> : null;
  if (!setup) return <Loading text="Loading Last Path setup…" />;
  const s = setup.settings;
  const projectOptions = projects.list.map((p) => ({ label: `${p.name} (${p.key}) · ${TYPE[p.type] || p.type}`, value: p.key }));
  const isDemoMap = s.mapSource === 'demo';
  const drops = s.resetDrops || 0;
  const resetLoses = !isDemoMap || drops > 0;
  const initialTz = initialZone(s);
  const selectedZone = zoneDraft || initialTz;
  const zones = zoneOptions(initialTz);
  const zoneLocked = !!busy || importing || !!s.seeded || !!s.removal || !!s.resetting || !!s.pendingDemo;
  const saveZone = () => run('zone', 'zone', async () => {
    if (zoneLocked) return;
    const result = await call('setTimeZone', { tz: selectedZone, previous: s.tz, previousSet: s.tzSet });
    await refreshSummary();
    setMsg({ where: 'zone', text: `Times now use ${result.tz}.` });
  });
  const tzLabel = s.zone && s.zone !== s.tz ? `${s.tz} (${s.zone})` : s.tz;
  const removal = s.removal || null;
  const resetting = !!s.resetting;
  const pending = s.pendingDemo || null;
  const hasDomainHint = isDemoMap && setup.groups.some((g) => g.name === 'Domain controllers');
  const fromAssets = s.mapSource === 'assets';
  const mapKey = `map-${s.mapSource}-${s.topologyVersion}`;
  // Keep the demo's one-click experiment away from an open map draft.
  const quickDemoEdit = !fromAssets && openMap !== mapKey && (isDemoMap || !setup.topology);
  const mapSaved = async (text) => {
    await refreshSummary();
    setMsg({ where: 'map', text });
  };
  const errAt = (where) => (error && error.where === where ? <Failure error={error.text} /> : null);
  const msgAt = (where) => (msg && msg.where === where ? <Note m={msg} /> : null);

  const groupRows = (quickDemoEdit ? setup.groups : []).map((g) => {
    const opts = Array.from({ length: g.n }, (_, i) => ({ label: `${i + 1} of ${g.n}`, value: i + 1 }));
    return {
      key: g.id,
      cells: [
        { key: 'n', content: <Inline space="space.050" alignBlock="center" shouldWrap><Text weight="bold">{g.name}</Text>{g.unconfirmed ? <Lozenge appearance="moved">k assumed</Lozenge> : null}{g.unconfirmed ? <Button appearance="subtle" isDisabled={!!busy || importing || resetting} onClick={() => setK(g, g.k)}>{`Confirm ${g.k} of ${g.n}`}</Button> : null}</Inline> },
        { key: 'm', content: <Text>{g.members.join(' | ')}</Text> },
        { key: 'k', content: <Select isDisabled={!!busy || importing || resetting} options={opts} value={opts.find((o) => o.value === g.k)} onChange={(o) => setK(g, o.value)} /> },
      ],
    };
  });
  const svcRows = setup.services.map((x) => ({ key: x.id, cells: [
    { key: 'n', content: <Text>{x.name}</Text> }, { key: 'u', content: <Text>{x.users.toLocaleString('en-US')}</Text> }, { key: 'c', content: <Text>{money(x.costPerHour)}</Text> },
  ] }));

  return (
    <Stack space="space.300">
      {staleBanner}
      <Box xcss={prose}><Text size="large">Last Path needs two things: how each business service is built, with its redundancy, and your changes from Jira. Try the demo first. Remove it when you are ready to use your own changes.</Text></Box>
      <Box xcss={hero}>
        {resetting ? (
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center"><Lozenge appearance="moved">Reset in progress</Lozenge><Text>The demo reset was interrupted.</Text></Inline>
            <Inline><LoadingButton appearance="primary" isLoading={busy === 'reset'} isDisabled={!!busy} onClick={reset}>Continue reset</LoadingButton></Inline>
            <Text>{keepDemoItems}</Text>
            <Inline><Button isDisabled={!!busy} onClick={() => remove(false)}>Remove demo and keep the work items</Button></Inline>
            {msgAt('demo')}
            {errAt('demo')}
          </Stack>
        ) : removal ? (
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center"><Lozenge appearance="moved">Removal in progress</Lozenge><Text>{`${removal.remaining || 0} left · ${plural(removal.deleted || 0, 'demo work item')} deleted${removal.unconfirmed ? ` · ${removal.unconfirmed} not confirmed` : ''} · ${plural(removal.untracked || 0, 'change')} taken off the schedule`}</Text></Inline>
            <Text>{removal.deleteIssues ? 'Removing the demo and deleting its work items was interrupted. Continue to finish; deleted work items cannot be restored.' : 'Removing the demo from Last Path was interrupted. Continue to finish; the work items stay in Jira.'}</Text>
            <Inline space="space.100" shouldWrap>
              <LoadingButton appearance="primary" isLoading={busy === (removal.deleteIssues ? 'delete' : 'remove')} isDisabled={!!busy} onClick={() => remove(!!removal.deleteIssues)}>Continue</LoadingButton>
              {removal.deleteIssues ? <Button isDisabled={!!busy} onClick={() => setConfirmLeave(true)}>Leave the remaining Jira items</Button> : null}
            </Inline>
            <Text>{keepDemoItems}</Text>
            {confirmLeave ? (
              <SectionMessage appearance="warning" title="Stop deleting?">
                <Stack space="space.100">
                  <Text>{`Last Path stops deleting and finishes the removal. Demo work items not deleted yet stay in Jira with the label last-path-demo.${removal.unconfirmed ? ` For ${removal.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''}`}</Text>
                  <Inline space="space.100">
                    <LoadingButton isLoading={busy === 'remove'} isDisabled={!!busy} onClick={() => remove(false)}>Stop and leave them</LoadingButton>
                    <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmLeave(false)}>Cancel</Button>
                  </Inline>
                </Stack>
              </SectionMessage>
            ) : null}
            {msgAt('demo')}
            {errAt('demo')}
          </Stack>
        ) : !s.seeded ? (
          <Stack space="space.150">
            <Heading size="small">{pending ? `Finish loading the demo in ${pending.projectKey}` : 'Load the demo'}</Heading>
            {pending ? (
              <SectionMessage appearance="warning">
                <Stack space="space.100">
                  <Text>{`Loading the demo into ${pending.projectKey} did not finish${pending.recovered || pending.unconfirmed ? ` (${pending.recovered || 0} work items confirmed, ${pending.unconfirmed || 0} not confirmed yet)` : ''}. Click Load demo again first: Last Path reuses the work items Jira already created.`}</Text>
                  {pending.unconfirmed ? (
                    <Inline space="space.100" shouldWrap>
                      <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmPending('recover')}>Recreate the missing items…</Button>
                      <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmPending('cancel')}>Cancel this load…</Button>
                    </Inline>
                  ) : <Inline><Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmPending('cancel')}>Cancel this load…</Button></Inline>}
                  {confirmPending === 'recover' ? (
                    <Stack space="space.050">
                      <Text>Only after waiting a minute for Jira to index and checking the project: Last Path searches again and creates only the items still missing. Doing it too early can create duplicates.</Text>
                      <Inline space="space.100"><LoadingButton appearance="warning" isLoading={busy === 'recover'} onClick={() => seed({ recoverMissing: true })}>Recreate missing items</LoadingButton><Button appearance="subtle" onClick={() => setConfirmPending(null)}>Cancel</Button></Inline>
                    </Stack>
                  ) : null}
                  {confirmPending === 'cancel' ? (
                    <Stack space="space.050">
                      <Text>Stop this load: the previous map and schedule stay, the demo rows are discarded, and work items already created stay in Jira.</Text>
                      <Inline space="space.100"><LoadingButton appearance="warning" isLoading={busy === 'cancel'} onClick={() => seed({ cancelPending: true })}>Cancel the load</LoadingButton><Button appearance="subtle" onClick={() => setConfirmPending(null)}>Keep it</Button></Inline>
                    </Stack>
                  ) : null}
                </Stack>
              </SectionMessage>
            ) : null}
            <Box xcss={prose}><Text>Creates 25 change work items, labelled last-path-demo, in the project you choose, for next weekend onward. Also loads a fictional two-data-centre company: 45 configuration items, 19 redundancy groups and 8 business services. Use a project you do not mind filling; you can remove it all later from this page.</Text></Box>
            {projects.status === 'loading' ? <Inline space="space.100" alignBlock="center"><Small>Looking for projects where you can create work items…</Small></Inline> : null}
            {projects.status === 'failed' ? <Failure title="Could not list your projects" error={projects.error} onRetry={loadProjects} /> : null}
            {projects.status === 'ok' && !projects.list.length ? (
              <SectionMessage appearance="warning" title="No project to put the demo in yet">
                <Stack space="space.100">
                  <List type="ordered">
                    <ListItem>In Jira, open Projects (or Spaces) and create any project: a team-managed software or service project works well.</ListItem>
                    <ListItem>Come back here and click Check again.</ListItem>
                  </List>
                  <Inline><Button onClick={loadProjects}>Check again</Button></Inline>
                </Stack>
              </SectionMessage>
            ) : null}
            {projects.status === 'ok' && projects.list.length && !pending ? (
              <Stack space="space.050">
                <Label labelFor="lp-project">Project for the demo changes</Label>
                <Select id="lp-project" placeholder="Choose a project" options={projectOptions} value={projectOptions.find((o) => o.value === project) || null} onChange={(o) => setProject(o.value)} />
              </Stack>
            ) : null}
            {setup.services.length && !pending ? (
              <Stack space="space.050">
                <Checkbox label="Use the demo map until I remove the demo." isChecked={confirmReplace} onChange={() => setConfirmReplace(!confirmReplace)} />
                <Small>Changes already tracked stay tracked; 25 demo changes are added; items they take down that are not in the demo map become “Not checked”.</Small>
              </Stack>
            ) : null}
            <Inline space="space.100" alignBlock="center">
              <LoadingButton appearance="primary" isLoading={busy === 'seed'} onClick={() => seed()} isDisabled={importing || (!project && !pending) || (!pending && setup.services.length > 0 && !confirmReplace) || (!!busy && busy !== 'seed')}>Load demo</LoadingButton>
              {busy === 'seed' ? <Small>Creating 25 work items and the service map; this takes a few seconds…</Small> : null}
            </Inline>
            {errAt('demo')}
          </Stack>
        ) : (
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance="success">Demo loaded</Lozenge>
              <Text>{`${plural(setup.changeCount, 'tracked change')} · project ${s.projectKey} · ${plural(setup.ciCount, 'configuration item')} · times shown in ${tzLabel}`}</Text>
            </Inline>
            <List type="ordered">
              <ListItem>Open the change board: calendar warnings on one side, the outages your service map predicts on the other.</ListItem>
              <ListItem>In Plan re-slot, look for “Set an exact time” on the two SSO reboots. Each needs 40 minutes inside the Saturday booking.</ListItem>
              <ListItem>Open any demo work item: its Outage check section in the right sidebar shows the verdict.</ListItem>
              {hasDomainHint ? <ListItem>Below, try Domain controllers from 1 of 3 to 2 of 3, then set it back.</ListItem> : null}
            </List>
            <Inline space="space.100" shouldWrap>
              {links.board ? <LinkButton appearance="primary" href={links.board}>Open the change board</LinkButton> : <Button appearance="primary" onClick={() => goTo(MODULES.board)}>Open the change board</Button>}
              <LoadingButton isLoading={busy === 'reset'} isDisabled={importing || (!!busy && busy !== 'reset')} onClick={() => (resetLoses ? setConfirmReset(true) : reset())}>Reset demo to its starting state</LoadingButton>
              <Button appearance="subtle" isDisabled={!!busy || importing} onClick={() => setConfirmRemove(!confirmRemove)}>Remove demo…</Button>
            </Inline>
            {confirmReset ? (
              <SectionMessage appearance="warning" title="Reset the demo?">
                <Stack space="space.100">
                  <Text>{`This puts back the demo service map and the demo times${!isDemoMap ? ', replacing the map you imported' : ''}${drops ? `, and takes the ${plural(drops, 'change')} you added off the schedule (their work items are not changed)` : ''}.`}</Text>
                  <Inline space="space.100">
                    <LoadingButton appearance="warning" isLoading={busy === 'reset'} isDisabled={!!busy && busy !== 'reset'} onClick={reset}>Reset the demo</LoadingButton>
                    <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmReset(false)}>Cancel</Button>
                  </Inline>
                </Stack>
              </SectionMessage>
            ) : null}
            {confirmRemove ? (
              <SectionMessage appearance="warning" title="Remove the demo">
                <Stack space="space.100">
                  <Text>{s.canRestoreTeam
                    ? 'Restore the team map, search, windows, business hours and rollback time. Changes added during the demo leave the schedule.'
                    : 'There is no saved team setup to restore. Removing this demo takes all changes off the schedule and removes the demo map.'}</Text>
                  <Text>{keepDemoItems}</Text>
                  <Box><Text>{`You can also permanently delete the demo work items in ${s.projectKey}.`}</Text></Box>
                  <Inline space="space.100" shouldWrap>
                    <LoadingButton isLoading={busy === 'remove'} isDisabled={!!busy && busy !== 'remove'} onClick={() => remove(false)}>Remove demo and keep work items</LoadingButton>
                    <LoadingButton appearance="danger" isLoading={busy === 'delete'} isDisabled={!!busy && busy !== 'delete'} onClick={() => remove(true)}>Remove and delete demo work items</LoadingButton>
                    <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmRemove(false)}>Cancel</Button>
                  </Inline>
                </Stack>
              </SectionMessage>
            ) : null}
            {msgAt('demo')}
            {errAt('demo')}
          </Stack>
        )}
      </Box>
      {!s.seeded && !removal ? msgAt('demo') : null}
      {s.demoWaiting && !s.demoWarning ? <SectionMessage appearance="warning"><Text>The new demo week is pending. Reset the demo to try again.</Text></SectionMessage> : null}
      {s.demoWarning ? <SectionMessage appearance="warning"><Text>{s.demoWarning}</Text></SectionMessage> : null}
      <Steps hasMap={setup.ciCount > 0} demo={s.seeded} mapSource={s.mapSource} source={s.source} rules={s.windowRules} tz={tzLabel} />
      {msgAt('map')}
      <MapImport key={mapKey} tz={initialTz} onReplaced={mapSaved} demoMap={isDemoMap}
        onOpen={(opened) => { setOpenMap(opened ? mapKey : null); setMsg((m) => m?.where === 'map' ? null : m); }}
        topology={setup.topology} topologyVersion={s.topologyVersion} assets={fromAssets ? s.assets : null}
        locked={!!busy || !!removal || resetting || !!pending} onBusy={setImporting} />

      {groupRows.length ? (
        <Stack space="space.100">
          <Heading size="medium">Redundancy groups</Heading>
          <Box xcss={prose}><Text>{`How many members must be up for the group to work. Change one and every verdict is recomputed.${hasDomainHint ? ' Try Domain controllers from 1 of 3 to 2 of 3: the amber pair on Saturday becomes an outage.' : ''}`}</Text></Box>
          <Small>In the members column, “a | b” means either path is enough; “a + b” means one path that needs both.</Small>
          <DynamicTable head={{ cells: [{ key: 'g', content: 'Group', width: 30 }, { key: 'm', content: 'Members (paths)' }, { key: 'k', content: 'Needs up', width: 16 }] }} rows={groupRows} />
          {msgAt('groups')}
          {errAt('groups')}
        </Stack>
      ) : null}
      <MapHealth health={health} />
      {!health && setup.spof && (setup.spof.length || setup.spofOmitted) ? (
        <Stack space="space.100">
          <Heading size="small">Single points of failure</Heading>
          <Text>{setup.spof.map((x) => `${x.name}: ${x.singlePoints.join(', ')}`).join(' · ')}</Text>
          {setup.spofOmitted ? <Text>{`Single points of failure for ${plural(setup.spofOmitted, 'more service')} omitted. Review the exported map for all dependencies.`}</Text> : null}
        </Stack>
      ) : null}
      {quickDemoEdit && setup.services.length ? (
        <Stack space="space.100">
          <Heading size="medium">Business services</Heading>
          <DynamicTable head={{ cells: ['Service', 'Users', 'Cost of downtime per hour'].map((h) => ({ key: h, content: h })) }} rows={svcRows} />
        </Stack>
      ) : null}
      {setup.mapCsv ? (
        <Stack space="space.100">
          <Label labelFor="lp-export">Current service map (CSV)</Label>
          <Small>Copy this CSV to keep a backup or edit a copy for import. Last Path escapes names that spreadsheets could read as formulas.</Small>
          {setup.mapCsv.includes('\ntype,id,name,extra-json\n') ? <Box><Small>Keep the extra-json column. It preserves nested dependencies and settings when you import the copy.</Small></Box> : null}
          <TextArea id="lp-export" key={s.topologyVersion} minimumRows={6} resize="vertical" isReadOnly isMonospaced value={setup.mapCsv} />
        </Stack>
      ) : null}
      <ChangeSource key={`source-${generation}`} demo={s.seeded} tz={s.tz} locked={!!busy || importing || !!removal || resetting} onChanged={refreshSummary} />
      <PlanningSettings key={`planning-${generation}-${s.preferExact}-${s.projectAdminsOnly}`} preferExact={s.preferExact} projectAdminsOnly={s.projectAdminsOnly}
        locked={!!busy || importing || !!removal || resetting || !!pending} onSaved={refreshSummary} />
      <WorkflowSetting key={`workflow-${generation}-${s.workflowComments}`} enabled={s.workflowComments} demo={s.seeded}
        locked={!!busy || importing || !!removal || resetting || !!pending} onSaved={refreshSummary} />
      <Box xcss={card}>
        <Stack space="space.100">
          <Label labelFor="lp-zone">Time zone</Label>
          <Select id="lp-zone" isSearchable options={zones} value={zones.find((z) => z.value === selectedZone)}
            onChange={(z) => setZoneDraft(z.value)} isDisabled={zoneLocked} />
          {s.seeded ? <Small>Remove the demo before changing the time zone.</Small> : (
            <Stack space="space.050">
              {!s.tzSet ? <Box><Small>{`Until you save a time zone, the demo and first map import use your browser zone (${initialTz}).`}</Small></Box> : null}
              <Small>Weekly windows keep their local hours. Change and freeze dates keep the same instant. Save other edits before changing the time zone.</Small>
            </Stack>
          )}
          <Inline><LoadingButton isLoading={busy === 'zone'} isDisabled={zoneLocked || (!!s.tzSet && selectedZone === s.tz)}
            onClick={saveZone}>Save time zone</LoadingButton></Inline>
          {msgAt('zone')}
          {errAt('zone')}
        </Stack>
      </Box>
      <WindowsEditor key={`windows-${generation}`} tz={s.tz} demo={s.seeded} locked={!!busy || importing || !!removal || resetting} onSaved={refreshSummary} />
      <BusinessHours key={`hours-${generation}`} services={setup.services} locked={!!busy || importing || !!removal || resetting} onSaved={refreshSummary} />
      <BufferSetting key={`buffer-${generation}`} value={s.bufferMin} locked={!!busy || importing || !!removal || resetting} onSaved={refreshSummary} />
      <Box xcss={card}>
        <CabDestination projects={projects} reloadProjects={loadProjects} locked={!!busy || importing || !!removal || resetting} />
      </Box>
      {setup.changeCount ? (
        <Stack space="space.150">
          <Heading size="small">Housekeeping</Heading>
          {setup.changeCount ? (
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text>If work items were deleted in Jira, their changes stay in the schedule until you untrack them.</Text>
              <LoadingButton appearance="subtle" isLoading={busy === 'untrack'} isDisabled={importing || resetting || (!!busy && busy !== 'untrack')} onClick={untrackMissing}>Untrack work items Last Path cannot find</LoadingButton>
            </Inline>
          ) : null}
          {msgAt('maint')}
          {errAt('maint')}
        </Stack>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
