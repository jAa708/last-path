import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Checkbox, DatePicker, DynamicTable, Heading, Inline, Label, LoadingButton, Lozenge, SectionMessage, Select, Stack,
  Text, TimePicker, xcss,
} from '@forge/react';
import { batchName, newRule, newFreeze, previewLine, sourceProblem, syncLine, syncTone } from './forms';
import { offsetLabel, parseTime, range } from '../backend/time.js';
import { call } from './api';
import { Failure, Loading, Rich, Small, TypedField } from './parts';

// Setup pieces that connect Last Path to the team's own Jira data: which work items are changes and where their
// planned times and affected items live, the weekly maintenance windows and freezes, and the rollback time.

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const prose = xcss({ maxWidth: '980px' });
const nextPart = xcss({ paddingBlockStart: 'space.150' });
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_OPTIONS = DAYS.map((d, i) => ({ label: d, value: i }));
const KIND = { assets: 'Assets objects', text: 'text field', labels: 'labels', components: 'components', options: 'options' };
const shortcuts = [
  ['last-path-rolling', 'Work on one item at a time.'],
  ['last-path-batch-2 / last-path-batch-25pct', 'Work on two items at a time or a quarter of the items, rounded up.'],
  ['last-path-downtime-20m / last-path-downtime-1h30m', 'Let Last Path suggest an exact time inside the booking. Until the time is set, Last Path checks the full booking for overlaps. It uses the declared downtime plus rollback time to limit outage estimates.'],
  ['last-path-pinned', 'Keep this change at its booked time when planning moves.'],
];

const fieldOption = (f) => (f ? { label: f.name, value: f.id } : null);
const findField = (list, id) => (list || []).find((f) => f.id === id) || null;



// Step 2: the changes come from Jira itself.
export function ChangeSource({ tz, locked, demo, onChanged, onMappingChanged }) {
  const [opts, setOpts] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const draft = useRef(0);

  const load = async () => {
    try {
      const o = await call('sourceOptions');
      draft.current += 1;
      setOpts(o); setError(null); setPreview(null);
      const cur = o.current && o.current.mode === 'jira' ? o.current : null;
      const base = cur || o.suggested || {};
      setForm({
        jql: base.jql || '', pinJql: base.pinJql || '',
        usePins: !!base.pinJql,
        excludeRestricted: !!base.excludeRestricted,
        startField: base.startField ? base.startField.id : null,
        endField: base.endField ? base.endField.id : null,
        ciField: base.ciField ? base.ciField.id : null,
        ciPrefix: base.ciPrefix || 'ci:',
      });
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);

  if (error) return <Failure title="Could not read your Jira fields" error={error} onRetry={load} />;
  if (!opts || !form) return <Loading text="Reading your Jira fields" />;

  const cur = opts.current || {};
  const connected = cur.mode === 'jira';
  const ciField = findField(opts.ciFields, form.ciField);
  const payload = {
    sourceVersion: opts.sourceVersion,
    jql: form.jql.trim(), pinJql: form.usePins ? form.pinJql.trim() : '',
    excludeRestricted: form.excludeRestricted,
    startField: findField(opts.datetimeFields, form.startField),
    endField: findField(opts.datetimeFields, form.endField),
    ciField,
    ciPrefix: ciField && ciField.kind === 'labels' ? form.ciPrefix : '',
  };
  const problem = form.usePins && !payload.pinJql ? 'Enter a keep-in-place search or turn it off.' :
    sourceProblem(form.usePins ? form : { ...form, pinJql: '' }, payload);
  const hiddenMain = form.jql.includes('[restricted]');
  const hiddenPins = form.usePins && form.pinJql.includes('[restricted]');
  const ready = !problem && !hiddenMain && !hiddenPins && payload.jql && payload.startField && payload.endField && ciField;
  const saving = busy === 'save' || busy === 'stop';
  const set = (k, v) => {
    draft.current += 1;
    setForm((previous) => ({ ...previous, [k]: v, ...(k === 'pinJql' ? { usePins: !!v.trim() } : {}) }));
    setPreview(null); setMsg(null);
  };

  const act = async (key, fn) => {
    if (busy || locked) return;
    setBusy(key); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(null);
  };
  // Typing is allowed while Jira searches. A late success or error belongs
  // only to the draft that was sent, including its field and checkbox values.
  const runPreview = () => act('preview', async () => {
    if (!ready) return;
    const sent = draft.current;
    setPreview(null);
    try {
      const result = await call('sourcePreview', payload);
      if (sent === draft.current) setPreview(result);
    } catch (e) {
      if (sent === draft.current) throw e;
    }
  });
  const save = (mode) => act(mode === 'jira' ? 'save' : 'stop', async () => {
    if (mode === 'jira' && !ready) return;
    const r = await call('sourceSave', mode === 'jira' ? { mode, ...payload } : { mode, sourceVersion: opts.sourceVersion });
    if (r && r.ok === false) { setMsg({ tone: 'error', text: r.error || 'Last Path could not save this.' }); return; }
    setConfirmStop(false);
    setMsg({ tone: mode === 'jira' ? syncTone(r.sync) : 'success', text: mode === 'jira' ? `Connected. ${syncLine(r && r.sync)}` : 'Stopped syncing. Changes on the schedule stay. You can edit them from the work item.' });
    await load();
    onMappingChanged?.();
    if (onChanged) onChanged();
  });
  const syncNow = () => act('sync', async () => {
    const r = await call('syncNow');
    setMsg({ tone: r.ok === false ? 'error' : syncTone(r.sync), text: syncLine(r.sync) });
    setOpts({ ...opts, current: { ...cur, lastSync: r.sync } });
    if (onChanged) onChanged();
  });

  const dateOptions = (opts.datetimeFields || []).map(fieldOption);
  const ciOptions = (opts.ciFields || []).map((f) => ({ label: `${f.name} (${KIND[f.kind] || f.kind})`, value: f.id }));
  const sampleRows = preview && preview.sample ? preview.sample.map((r) => ({
    key: r.key,
    cells: [
      { key: 'k', content: r.key },
      { key: 's', content: r.summary || '' },
      { key: 'w', content: r.start && r.end ? range(r.start, r.end, tz) : '—' },
      { key: 'c', content: <Stack space="space.0"><Text>{(r.cis || []).join(', ') || '—'}</Text>{batchName(r) ? <Small>{batchName(r)}</Small> : null}{r.labelWarning ? <Text color="color.text.warning">{r.labelWarning}</Text> : null}{r.downtimeMin ? <Small>{`Declared downtime is ${r.downtimeMin} min.`}</Small> : null}{r.unknown && r.unknown.length ? <Box><Text size="small" color="color.text.danger">{`Not in the map: ${r.unknown.join(', ')}`}</Text></Box> : null}</Stack> },
      { key: 'p', content: <Stack space="space.050" alignInline="start">
        {r.problem ? <Text color="color.text.warning">{r.problem}</Text> : null}
        {!r.cis?.length && !r.unknown?.length ? <Lozenge appearance="moved">Missing configuration items</Lozenge>
          : !r.problem && !r.servicesOnly && (r.unknown?.length ? <Lozenge appearance="moved">add to the map</Lozenge> : <Lozenge appearance="success">ready</Lozenge>)}
        {r.servicesOnly ? <Stack space="space.050"><Text color="color.text.warning">{r.servicesOnlyWarning}</Text><Small>{r.servicesOnlyFix}</Small></Stack> : null}
        {r.searchPinned ? <Box><Small>Pinned by the keep-in-place search</Small></Box> : null}
        {r.labelPinned || (r.pinned && !r.searchPinned) ? <Box><Small>Pinned by label</Small></Box> : null}
      </Stack> },
    ],
  })) : [];

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Heading size="medium">Changes from Jira</Heading>
          {connected ? <Lozenge appearance={{ success: 'success', pending: 'inprogress' }[syncTone(cur.lastSync)] || 'moved'}>Connected</Lozenge> : <Lozenge>By hand</Lozenge>}
        </Inline>
        {demo ? (
          <Stack space="space.050">
            {connected ? <Small>{`The demo reads changes from this Jira search: ${cur.jql}.`}</Small> : null}
            {connected ? <Small>{`It reads times from ${cur.startField?.name || 'Planned start'} and ${cur.endField?.name || 'Planned end'}. It reads items from ${cur.ciField?.name || 'labels'}.`}</Small> : null}
            <Small>Remove the demo to connect your team&apos;s own search.</Small>
          </Stack>
        ) : (
        <Stack space="space.150">
        <Box xcss={prose}>
          <Stack space="space.050">
            <Text>{`${connected ? '' : 'Choose which Jira work items are changes. '}Last Path reads each change’s planned times and the items it takes down, and keeps its schedule in sync with Jira. When you apply new times, it writes them back to the same Jira fields.`}</Text>
          </Stack>
        </Box>
        {opts.prefixWarning ? <SectionMessage appearance="warning"><Text>{opts.prefixWarning}</Text></SectionMessage> : null}
        <Stack space="space.050">
          <Label labelFor="lp-jql">Which work items are changes (JQL)</Label>
          <TypedField id="lp-jql" isDisabled={saving} value={form.jql} onChange={(e) => set('jql', e.target.value)} />
          {hiddenMain ? <Box><Small>The change search names work items you cannot see. Enter a new change search.</Small></Box> : null}
          <Small>For example: issuetype = Change AND statusCategory != Done. Declined and cancelled changes are left out on their own.</Small>
          <Checkbox label="Leave out work items that have an issue security level" isDisabled={saving} isChecked={form.excludeRestricted} onChange={() => set('excludeRestricted', !form.excludeRestricted)} />
        </Stack>
        <Stack space="space.050">
          <Checkbox label="Keep matching changes in place" isDisabled={saving} isChecked={form.usePins} onChange={() => set('usePins', !form.usePins)} />
          <Label labelFor="lp-pin-jql">Keep-in-place search (JQL, optional)</Label>
          <TypedField id="lp-pin-jql" isDisabled={saving || (!form.usePins && !!form.pinJql.trim())} value={form.pinJql} placeholder={'status = "Awaiting implementation"'} onChange={(e) => set('pinJql', e.target.value)} />
          {hiddenPins ? <Box><Small>The keep-in-place search names work items you cannot see. Enter a new keep-in-place search.</Small></Box> : null}
          {!connected && opts.suggested?.pinJql ? <Small>Suggested from approved or scheduled statuses in your visible project workflows. Review the list before connecting.</Small> : null}
          {opts.pinHint ? <Small>{opts.pinHint}</Small> : null}
          <Small>When enabled, Last Path pins matching changes and will not move them. Jira runs this search as the app.</Small>
        </Stack>
        <Inline space="space.200" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="lp-start">Planned start field</Label>
            <Select id="lp-start" isDisabled={saving} options={dateOptions} value={dateOptions.find((o) => o.value === form.startField) || null} onChange={(o) => set('startField', o.value)} placeholder="Choose a date-time field" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="lp-end">Planned end field</Label>
            <Select id="lp-end" isDisabled={saving} options={dateOptions} value={dateOptions.find((o) => o.value === form.endField) || null} onChange={(o) => set('endField', o.value)} placeholder="Choose a date-time field" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="lp-ci">Items the change takes down</Label>
            <Select id="lp-ci" isDisabled={saving} options={ciOptions} value={ciOptions.find((o) => o.value === form.ciField) || null} onChange={(o) => set('ciField', o.value)} placeholder="Choose a field" />
            <Box><Small>Choose the field listing the items. It can be an Assets field such as “Impacted Configuration Items”, components, options, Affected hardware or labels. Last Path never edits an Assets field.</Small></Box>
            {opts.affectedServicesField ? <Small>Last Path reads Affected services separately for context. List the actual items here for a verdict.</Small> : null}
          </Stack>
          {ciField && ciField.kind === 'labels' ? (
            <Stack space="space.050">
              <Label labelFor="lp-prefix">Label prefix</Label>
              <TypedField id="lp-prefix" isDisabled={saving} value={form.ciPrefix} onChange={(e) => set('ciPrefix', e.target.value)} />
              <Small>Use a separator, for example ci:</Small>
            </Stack>
          ) : null}
        </Inline>
        <Small>Last Path matches items to the service map by ID or name, ignoring case. Separate several items with commas.</Small>
        <Inline><Button appearance="subtle" onClick={() => setShowShortcuts(!showShortcuts)}>{showShortcuts ? 'Hide label shortcuts' : 'Label shortcuts'}</Button></Inline>
        {showShortcuts ? <DynamicTable
          head={{ cells: [{ key: 'label', content: 'Jira label' }, { key: 'meaning', content: 'What it does' }] }}
          rows={shortcuts.map(([label, meaning]) => ({ key: label, cells: [{ key: 'label', content: label }, { key: 'meaning', content: meaning }] }))} /> : null}
        {problem ? <Text color="color.text.danger">{problem}</Text> : null}
        </Stack>
        )}
        {connected && !(msg && msg.text.includes(syncLine(cur.lastSync))) ? <Small>{syncLine(cur.lastSync)}</Small> : null}
        <Inline space="space.100" shouldWrap>
          {!demo ? <LoadingButton isLoading={busy === 'preview'} isDisabled={!ready || locked || (!!busy && busy !== 'preview')} onClick={runPreview}>Preview</LoadingButton> : null}
          {!demo ? <LoadingButton appearance="primary" isLoading={busy === 'save'} isDisabled={!ready || locked || (!!busy && busy !== 'save')} onClick={() => save('jira')}>{connected ? 'Save and sync' : 'Connect and sync'}</LoadingButton> : null}
          {connected ? <LoadingButton isLoading={busy === 'sync'} isDisabled={locked || (!!busy && busy !== 'sync')} onClick={syncNow}>Sync now</LoadingButton> : null}
          {connected && !demo && !confirmStop ? <Button appearance="subtle" isDisabled={locked || !!busy} onClick={() => setConfirmStop(true)}>Stop syncing</Button> : null}
        </Inline>
        {connected && !demo && confirmStop ? <SectionMessage appearance="warning" title="Stop reading changes from Jira?">
          <Stack space="space.100">
            <Text>Changes on the schedule stay but no longer update.</Text>
            <Inline space="space.100" shouldWrap>
              <LoadingButton appearance="warning" isLoading={busy === 'stop'} isDisabled={locked || !!busy} onClick={() => save('manual')}>Stop reading changes</LoadingButton>
              <Button appearance="subtle" isDisabled={busy === 'stop'} onClick={() => setConfirmStop(false)}>Cancel</Button>
            </Inline>
          </Stack>
        </SectionMessage> : null}
        {preview ? (preview.ok === false ? <SectionMessage appearance="error" title="This search does not work"><Text>{preview.error || 'Jira refused the search.'}</Text></SectionMessage> : (
          <Stack space="space.100">
            <Rich weight="medium">{previewLine(preview)}</Rich>
            {sampleRows.length ? <DynamicTable head={{ cells: [{ key: 'k', content: 'Key', width: 10 }, { key: 's', content: 'Summary' }, { key: 'w', content: 'Planned' }, { key: 'c', content: 'Items taken down' }, { key: 'p', content: '', width: 18 }] }} rows={sampleRows} /> : null}
          </Stack>
        )) : null}
        {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
      </Stack>
    </Box>
  );
}

// Site policy is independent of the active source. Admins can also review
// and change both switches while they are trying a plan in the demo.
export function PlanningSettings({ preferExact = true, projectAdminsOnly = false, locked, onSaved }) {
  const [previous, setPrevious] = useState({ preferExact, projectAdminsOnly });
  const [exact, setExact] = useState(preferExact);
  const [admins, setAdmins] = useState(projectAdminsOnly);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const unchanged = exact === previous.preferExact && admins === previous.projectAdminsOnly;
  const save = async () => {
    if (locked || busy || unchanged) return;
    setBusy(true);
    setError(null);
    try {
      const settings = await call('savePlanning', { preferExact: exact, projectAdminsOnly: admins, previous });
      setPrevious(settings);
      setSaved(true);
      if (onSaved) await onSaved();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Rules for safe times</Heading>
        <Checkbox label="Prefer exact times inside a booking" isChecked={exact}
          onChange={() => { setExact(!exact); setSaved(false); }} isDisabled={locked || busy} />
        <Box><Small>For changes with declared downtime, try to keep the same booking when this clears the risk.</Small></Box>
        <Checkbox label="Only project administrators can apply plans" isChecked={admins}
          onChange={() => { setAdmins(!admins); setSaved(false); }} isDisabled={locked || busy} />
        <Small>When enabled, Jira requires Administer Projects and permission to edit every selected change.</Small>
        <Small>Both settings apply across this site, including the demo. Saving discards pending plans.</Small>
        <Inline><LoadingButton isLoading={busy} isDisabled={locked || busy || unchanged} onClick={save}>Save rules for safe times</LoadingButton></Inline>
        {saved ? <SectionMessage appearance="success"><Text>Rules saved. Plans proposed earlier were discarded.</Text></SectionMessage> : null}
        {error ? <Failure error={error} /> : null}
      </Stack>
    </Box>
  );
}

// Step 3: weekly maintenance windows and dated freezes.
// Only teams whose clocks change need the note about missing and repeated hours.
function clocksChange(tz) {
  const year = new Date().getUTCFullYear();
  return new Set(Array.from({ length: 12 }, (_, month) => offsetLabel(Date.UTC(year, month, 15), tz))).size > 1;
}

function localParts(ms, tz) {
  if (!ms) return { date: '', time: '00:00' };
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
  } catch (e) { return { date: '', time: '00:00' }; }
}

// Only an ambiguous local time needs an offset picker. Preserve the
// existing occurrence on reload and require a fresh choice after an edit.
function freezeEndpoint(freeze, side, tz) {
  const date = freeze[side + 'Date'];
  const time = freeze[side + 'Time'];
  if (!date || !time) return { problem: 'needs a date and time.', open: true }; // a new row, not a mistake
  const parsed = parseTime(`${date} ${time}`, { tz });
  if (Number.isFinite(parsed.ms)) return {};
  if (!parsed.offsets || parsed.offsets.length < 2) return { problem: `does not exist in ${tz}. Choose a different date or time.` };
  const options = parsed.offsets.map((value) => ({ label: `UTC${value}`, value }));
  const value = options.find((o) => o.value === freeze[side + 'Offset']) || null;
  return { options, value, problem: value ? null : `occurs twice in ${tz}. Choose its UTC offset.` };
}

export function WindowsEditor({ tz, demo, locked, onSaved }) {
  const [data, setData] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [rules, setRules] = useState([]);
  const [freezes, setFreezes] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  // Guard events already queued by UI Kit before the disabled props arrive.
  // Keep both the rows and the add/remove controls locked through the reload.
  const saving = useRef(false);
  const [msg, setMsg] = useState(null);
  const rows = [...rules, ...freezes, ...((data && data.rules) || []), ...((data && data.freezes) || [])];

  const load = async () => {
    try {
      const d = await call('windowsGet');
      setData({ ...d, tz }); setError(null);
      setRules((d.rules || []).map((r) => ({ ...r })));
      setFreezes((d.freezes || []).map((f) => {
        const a = localParts(f.start, tz);
        const b = localParts(f.end, tz);
        const row = { id: f.id, name: f.name, startDate: a.date, startTime: a.time, endDate: b.date, endTime: b.time };
        for (const side of ['start', 'end']) {
          if (freezeEndpoint(row, side, tz).options) row[side + 'Offset'] = offsetLabel(f[side], tz);
        }
        return row;
      }));
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);

  const reload = async () => {
    if (saving.current || locked) return;
    saving.current = true;
    setBusy(true); setMsg(null);
    await load();
    saving.current = false;
    setBusy(false);
  };
  if (!data && error) return <Failure title="Could not read the maintenance windows" error={error} onRetry={reload} />;
  if (!data) return <Loading text="Reading the maintenance windows" />;

  // Keep the zone used to format the draft's freeze dates with its revision.
  const draftZone = data.tz;
  const zoneChanged = draftZone !== tz;
  const disabled = busy || !!locked;
  const updateRules = (update) => { if (!saving.current && !locked) setRules(update); };
  const updateFreezes = (update) => { if (!saving.current && !locked) setFreezes(update); };
  const editRule = (i, k, v) => updateRules((all) => all.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const editFreeze = (i, k, v) => updateFreezes((all) => all.map((f, j) => {
    if (j !== i || v === f[k]) return f;
    const next = { ...f, [k]: v };
    if (k === 'startDate' || k === 'startTime') delete next.startOffset;
    if (k === 'endDate' || k === 'endTime') delete next.endOffset;
    return next;
  }));
  const endpoints = freezes.map((f) => ({ start: freezeEndpoint(f, 'start', draftZone), end: freezeEndpoint(f, 'end', draftZone) }));
  const invalidRule = rules.findIndex((r) => r.start && r.start === r.end);
  const freezeProblems = endpoints.flatMap((pair, i) => ['start', 'end'].filter((side) => pair[side].problem && !pair[side].open)
    .map((side) => `Freeze ${i + 1} ${side} ${pair[side].problem}`));
  const unfinished = endpoints.some((pair) => pair.start.open || pair.end.open);
  const mistake = invalidRule >= 0 ? `Weekly window ${invalidRule + 1} needs different start and end times.` : freezeProblems[0];
  const problem = mistake || unfinished;
  const save = async () => {
    if (saving.current || disabled || problem || zoneChanged) return;
    saving.current = true;
    setBusy(true); setMsg(null);
    try {
      const r = await call('windowsSave', { rules, freezes, revision: data.revision, tz: draftZone });
      if (r && r.ok === false) setMsg({ tone: 'error', text: (r.errors || []).join(' ') || 'Last Path could not save these windows.' });
      else { setMsg({ tone: 'success', text: 'Saved. Every verdict and every safe time now use these windows.' }); await load(); if (onSaved) onSaved(); }
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    saving.current = false;
    setBusy(false);
  };

  const ruleRows = rules.map((r, i) => ({
    key: r.id || `rule-${i}`,
    cells: [
      { key: 'n', content: <TypedField isDisabled={disabled} aria-label="Window name" value={r.name} onChange={(e) => editRule(i, 'name', e.target.value)} /> },
      { key: 'd', content: <Select isDisabled={disabled} aria-label="Day" options={DAY_OPTIONS} value={DAY_OPTIONS[r.weekday] || null} onChange={(o) => editRule(i, 'weekday', o.value)} /> },
      { key: 's', content: <TimePicker isDisabled={disabled} timeFormat="HH:mm" placeholder="HH:MM" aria-label="Start" value={r.start} onChange={(v) => editRule(i, 'start', v)} times={TIMES} timeIsEditable /> },
      { key: 'e', content: <TimePicker isDisabled={disabled} timeFormat="HH:mm" placeholder="HH:MM" aria-label="End" value={r.end} onChange={(v) => editRule(i, 'end', v)} times={TIMES} timeIsEditable /> },
      { key: 'x', content: <Button isDisabled={disabled} appearance="subtle" onClick={() => updateRules(rules.filter((_, j) => j !== i))}>Remove</Button> },
    ],
  }));
  const endpointControls = (f, i, side, label) => {
    const endpoint = endpoints[i][side];
    return (
      <Stack space="space.050">
        <Inline space="space.050" shouldWrap>
          <DatePicker isDisabled={disabled} placeholder="Choose a date" aria-label={`${label} date`} value={f[side + 'Date']} onChange={(v) => editFreeze(i, side + 'Date', v)} />
          <TimePicker isDisabled={disabled} timeFormat="HH:mm" placeholder="HH:MM" aria-label={`${label} time`} value={f[side + 'Time']} onChange={(v) => editFreeze(i, side + 'Time', v)} times={TIMES} timeIsEditable />
        </Inline>
        {endpoint.options ? <Select isDisabled={disabled} aria-label={`${label} UTC offset`} placeholder="Choose UTC offset" options={endpoint.options}
          value={endpoint.value} onChange={(o) => editFreeze(i, side + 'Offset', o.value)} /> : null}
      </Stack>
    );
  };
  const freezeRows = freezes.map((f, i) => ({
    key: f.id || `freeze-${i}`,
    cells: [
      { key: 'n', content: <TypedField isDisabled={disabled} aria-label="Freeze name" value={f.name} onChange={(e) => editFreeze(i, 'name', e.target.value)} /> },
      { key: 's', content: endpointControls(f, i, 'start', 'Start') },
      { key: 'e', content: endpointControls(f, i, 'end', 'End') },
      { key: 'x', content: <Button isDisabled={disabled} appearance="subtle" onClick={() => updateFreezes(freezes.filter((_, j) => j !== i))}>Remove</Button> },
    ],
  }));
  const upcoming = data.upcoming || [];

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">Maintenance windows and freezes</Heading>
        {demo ? <Text>The demo uses its own four windows and a change freeze. Remove the demo to set your team’s weekly windows.</Text> : (
          <Stack space="space.050">
            <Text>{`Times in ${draftZone}. An earlier end means the next day. Start and end times must differ.`}</Text>
            {clocksChange(draftZone) ? <Small>When clocks go forward, a window skips the missing hour. When they go back, it includes the repeated hour. For a freeze, you choose which one.</Small> : null}
          </Stack>
        )}
        {zoneChanged ? <SectionMessage appearance="warning" title={`The site time zone changed to ${tz}`}>
          <Stack space="space.100">
            <Text>{`This form still uses ${draftZone}. Reload to use the new zone. Reloading clears any unsaved edits here.`}</Text>
            <Inline><LoadingButton isDisabled={disabled} isLoading={busy} onClick={reload}>Reload windows and freezes</LoadingButton></Inline>
          </Stack>
        </SectionMessage> : null}
        {!demo ? (
          <Stack space="space.100">
            <Heading size="small">Weekly windows</Heading>
            {ruleRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 'd', content: 'Day', width: 18 }, { key: 's', content: 'Start', width: 14 }, { key: 'e', content: 'End', width: 14 }, { key: 'x', content: '', width: 10 }] }} rows={ruleRows} /> : <Small>No weekly window yet: the re-slot has nowhere to move changes.</Small>}
            <Inline><Button isDisabled={disabled || rules.length >= 14} onClick={() => updateRules([...rules, newRule(rows)])}>Add a weekly window</Button></Inline>
            <Box xcss={nextPart}><Heading size="small">Change freezes</Heading></Box>
            {freezeRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 's', content: 'From' }, { key: 'e', content: 'To' }, { key: 'x', content: '', width: 10 }] }} rows={freezeRows} /> : <Small>No freeze.</Small>}
            <Inline><Button isDisabled={disabled || freezes.length >= 20} onClick={() => updateFreezes([...freezes, newFreeze(rows)])}>Add a freeze</Button></Inline>
            {mistake ? <Text color="color.text.danger">{mistake}</Text> : unfinished ? <Small>Choose the start and end of each freeze, then save.</Small> : null}
            <Inline><LoadingButton appearance="primary" isLoading={busy} isDisabled={disabled || !!problem || zoneChanged} onClick={save}>Save windows and freezes</LoadingButton></Inline>
            {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
          </Stack>
        ) : null}
        {upcoming.length ? (
          <Stack space="space.050">
            <Heading size="small">Coming up</Heading>
            <DynamicTable
              head={{ cells: [{ key: 'name', content: 'Name' }, { key: 'type', content: 'Type' }, { key: 'when', content: 'When' }] }}
              rows={(showAll ? upcoming : upcoming.slice(0, 12)).map((w) => ({
                key: `${w.id}-${w.start}`,
                cells: [
                  { key: 'name', content: w.name },
                  { key: 'type', content: <Lozenge appearance={w.type === 'freeze' ? 'removed' : 'default'}>{w.type === 'freeze' ? 'Freeze' : 'Window'}</Lozenge> },
                  { key: 'when', content: range(w.start, w.end, draftZone, { showUtc: true }) },
                ],
              }))} />
            {upcoming.length > 12 ? <Inline><Button appearance="subtle" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show all ${upcoming.length}`}
            </Button></Inline> : null}
          </Stack>
        ) : null}
        {error ? <Failure title="Could not read the maintenance windows" error={error} onRetry={zoneChanged ? undefined : reload} /> : null}
      </Stack>
    </Box>
  );
}

// Rollback time kept free after every change (site default; one change can set its own from its sidebar).
export function BufferSetting({ value, locked, onSaved }) {
  const [minutes, setMinutes] = useState(String(value == null ? 30 : value));
  // Keep the revision this draft was based on, even if another card
  // reloads the summary after a different administrator saved a value.
  const [previous, setPrevious] = useState(value);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  // Number('') is zero. A deliberate zero is the only way to turn rollback off.
  const m = /^\d+$/.test(minutes) ? Number(minutes) : NaN;
  const valid = Number.isInteger(m) && m >= 0 && m <= 480;
  const save = async () => {
    if (busy || locked || !valid) return;
    setBusy(true); setMsg(null);
    try {
      const r = await call('setBuffer', { minutes: m, previous });
      if (r && r.ok === false) setMsg({ tone: 'error', text: r.error || 'Not saved.' });
      else {
        setPrevious(m);
        setMsg({ tone: 'success', text: `Saved ${m} minutes after each change, unless the change sets its own.` });
        if (onSaved) onSaved();
      }
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">Rollback time</Heading>
        <Text>Minutes kept free after each change in case it has to be undone. A change can set its own in its Jira sidebar.</Text>
        <Inline space="space.100" alignBlock="end">
          <Stack space="space.050"><Label labelFor="lp-buffer">Minutes after each change</Label><TypedField id="lp-buffer" isDisabled={busy || locked} type="number" min={0} max={480} value={minutes} onChange={(e) => { setMinutes(e.target.value); setMsg(null); }} /></Stack>
          <LoadingButton isLoading={busy} isDisabled={busy || locked || !valid} onClick={save}>Save</LoadingButton>
        </Inline>
        {!valid ? <Text color="color.text.danger">Use whole minutes from 0 to 480.</Text> : null}
        {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
      </Stack>
    </Box>
  );
}
