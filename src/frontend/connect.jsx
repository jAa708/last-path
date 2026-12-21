import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Checkbox, DatePicker, DynamicTable, Heading, Inline, Label, LoadingButton, Lozenge, SectionMessage, Select, Stack,
  Text, Textfield, TimePicker, xcss,
} from '@forge/react';
import { batchName, newRule, newFreeze, previewLine, sourceProblem, syncLine, syncTone } from './forms';
import { offsetLabel, parseTime, range, zoneLabel } from '../backend/time.js';
import { call, plural } from './api';
import { Failure, Loading, Rich } from './parts';

// Setup pieces that connect Last Path to the team's own Jira data: which work items are changes and where their
// planned times and affected items live, the weekly maintenance windows and freezes, and the rollback time.

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const prose = xcss({ maxWidth: '980px' });
const Small = ({ children }) => <Text size="small" color="color.text.subtle">{children}</Text>;
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_OPTIONS = DAYS.map((d, i) => ({ label: d, value: i }));
const KIND = { assets: 'Assets objects', text: 'text field', labels: 'labels', components: 'components', options: 'options' };

const fieldOption = (f) => (f ? { label: f.name, value: f.id } : null);
const findField = (list, id) => (list || []).find((f) => f.id === id) || null;

export function when(ms, tz, withDay = true) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
      ...(withDay ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
    }).format(new Date(ms));
  } catch (e) { return new Date(ms).toISOString().slice(0, 16).replace('T', ' '); }
}


// Step 2: the changes come from Jira itself.
export function ChangeSource({ tz, locked, demo, onChanged }) {
  const [opts, setOpts] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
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
    setMsg({ tone: mode === 'jira' ? syncTone(r.sync) : 'success', text: mode === 'jira' ? `Connected. ${syncLine(r && r.sync)}` : 'Stopped syncing. The changes already on the schedule stay, and you can edit them by hand from each work item.' });
    await load();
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
      { key: 'c', content: <Stack space="space.0"><Text>{batchName(r) ? batchName(r) + ' · ' : ''}{(r.cis || []).join(', ') || '—'}</Text>{r.labelWarning ? <Text color="color.text.warning">{r.labelWarning}</Text> : null}{r.downtimeMin ? <Small>{`Declared downtime · ${r.downtimeMin} min`}</Small> : null}{r.unknown && r.unknown.length ? <Box><Text size="small" color="color.text.danger">{`Not in the map: ${r.unknown.join(', ')}`}</Text></Box> : null}</Stack> },
      { key: 'p', content: <Stack space="space.050">
        {r.problem ? <Text color="color.text.warning">{r.problem}</Text> : !r.servicesOnly && <Lozenge appearance="success">ready</Lozenge>}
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
          {connected ? <Lozenge appearance={syncTone(cur.lastSync) === 'success' ? 'success' : 'moved'}>Connected</Lozenge> : <Lozenge>By hand</Lozenge>}
        </Inline>
        {demo ? <Small>{connected ? `The demo reads its changes from Jira like a team would: ${cur.jql}, times from ${cur.startField ? cur.startField.name : 'Planned start'} and ${cur.endField ? cur.endField.name : 'Planned end'}, items from ${cur.ciField ? cur.ciField.name : 'labels'}. Remove the demo to connect your team's own search.` : "Remove the demo to connect your team's changes."}</Small> : (
        <Stack space="space.150">
        <Box xcss={prose}>
          <Text>{connected
            ? 'Last Path reads each change’s planned start, planned end and the items it takes down straight from your work items. When you apply a re-slot, it writes the new times back into the same fields.'
            : 'Point Last Path at the work items that are changes. It then reads their planned times and the items they take down from Jira itself, keeps them in sync, and writes re-slotted times back. Nothing to enter twice.'}</Text>
        </Box>
        {opts.prefixWarning ? <SectionMessage appearance="warning"><Text>{opts.prefixWarning}</Text></SectionMessage> : null}
        <Stack space="space.050">
          <Label labelFor="lp-jql">Which work items are changes (JQL)</Label>
          <Textfield id="lp-jql" isDisabled={saving} value={form.jql} onChange={(e) => set('jql', e.target.value)} />
          {hiddenMain ? <Box><Small>The change search names work items you cannot see. Enter a new change search.</Small></Box> : null}
          <Small>For example: issuetype = Change AND statusCategory != Done. Declined and cancelled changes are left out on their own.</Small>
          <Checkbox label="Leave out work items that have an issue security level" isDisabled={saving} isChecked={form.excludeRestricted} onChange={() => set('excludeRestricted', !form.excludeRestricted)} />
        </Stack>
        <Stack space="space.050">
          <Checkbox label="Keep matching changes in place" isDisabled={saving} isChecked={form.usePins} onChange={() => set('usePins', !form.usePins)} />
          <Label labelFor="lp-pin-jql">Keep-in-place search (JQL, optional)</Label>
          <Textfield id="lp-pin-jql" isDisabled={saving || (!form.usePins && !!form.pinJql.trim())} value={form.pinJql} placeholder={'status = "Awaiting implementation"'} onChange={(e) => set('pinJql', e.target.value)} />
          {hiddenPins ? <Box><Small>The keep-in-place search names work items you cannot see. Enter a new keep-in-place search.</Small></Box> : null}
          {!connected && opts.suggested?.pinJql ? <Small>Suggested from approved or scheduled statuses in your visible project workflows. Review the list before connecting.</Small> : null}
          {opts.pinHint ? <Box><Text size="small" color="color.text.warning">{opts.pinHint}</Text></Box> : null}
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
            <Small>Use last-path-rolling for one item at a time, last-path-batch-2 for two or last-path-batch-25pct for a quarter, rounded up.</Small>
            <Small>Use last-path-downtime-20m or last-path-downtime-1h30m to let the planner set an exact time inside the booking. Until then, the full booking is checked for overlap. Joint outage estimates use the declared downtime plus rollback as a limit.</Small>
          </Stack>
          {ciField && ciField.kind === 'labels' ? (
            <Stack space="space.050">
              <Label labelFor="lp-prefix">Label prefix</Label>
              <Textfield id="lp-prefix" isDisabled={saving} value={form.ciPrefix} onChange={(e) => set('ciPrefix', e.target.value)} />
              <Small>Use a separator, for example ci:</Small>
            </Stack>
          ) : null}
        </Inline>
        <Small>Items are matched to the service map by ID or name, ignoring case; separate several with commas.</Small>
        {problem ? <Text color="color.text.danger">{problem}</Text> : null}
        </Stack>
        )}
        {connected ? <Small>{syncLine(cur.lastSync)}</Small> : null}
        <Inline space="space.100" shouldWrap>
          {!demo ? <LoadingButton isLoading={busy === 'preview'} isDisabled={!ready || locked || (!!busy && busy !== 'preview')} onClick={runPreview}>Preview</LoadingButton> : null}
          {!demo ? <LoadingButton appearance="primary" isLoading={busy === 'save'} isDisabled={!ready || locked || (!!busy && busy !== 'save')} onClick={() => save('jira')}>{connected ? 'Save and sync' : 'Connect and sync'}</LoadingButton> : null}
          {connected ? <LoadingButton isLoading={busy === 'sync'} isDisabled={locked || (!!busy && busy !== 'sync')} onClick={syncNow}>Sync now</LoadingButton> : null}
          {connected && !demo ? <LoadingButton appearance="subtle" isLoading={busy === 'stop'} isDisabled={locked || (!!busy && busy !== 'stop')} onClick={() => save('manual')}>Stop syncing</LoadingButton> : null}
        </Inline>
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
  const [exact, setExact] = useState(preferExact);
  const [admins, setAdmins] = useState(projectAdminsOnly);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const unchanged = exact === preferExact && admins === projectAdminsOnly;
  const save = async () => {
    if (locked || busy || unchanged) return;
    setBusy(true);
    setError(null);
    try {
      await call('savePlanning', { preferExact: exact, projectAdminsOnly: admins, previous: { preferExact, projectAdminsOnly } });
      await onSaved();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Re-slot settings</Heading>
        <Checkbox label="Prefer exact times inside a booking" isChecked={exact}
          onChange={() => setExact(!exact)} isDisabled={locked || busy} />
        <Box><Small>For changes with declared downtime, try to keep the same booking when this clears the risk.</Small></Box>
        <Checkbox label="Only project administrators can apply plans" isChecked={admins}
          onChange={() => setAdmins(!admins)} isDisabled={locked || busy} />
        <Box><Small>When enabled, Jira checks Administer Projects for every selected change in addition to edit permission. Both settings apply across this site, including the demo. Saving invalidates pending plans.</Small></Box>
        <Inline><LoadingButton isLoading={busy} isDisabled={locked || busy || unchanged} onClick={save}>Save re-slot settings</LoadingButton></Inline>
        {error ? <Failure error={error} /> : null}
      </Stack>
    </Box>
  );
}

// Step 3: weekly maintenance windows and dated freezes.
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
  if (!date || !time) return { problem: 'needs a date and time.' };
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
      setData(d); setError(null);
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

  if (error) return <Failure title="Could not read the maintenance windows" error={error} onRetry={load} />;
  if (!data) return <Loading text="Reading the maintenance windows" />;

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
  const endpoints = freezes.map((f) => ({ start: freezeEndpoint(f, 'start', tz), end: freezeEndpoint(f, 'end', tz) }));
  const invalidRule = rules.findIndex((r) => r.start && r.start === r.end);
  const freezeProblems = endpoints.flatMap((pair, i) => ['start', 'end'].filter((side) => pair[side].problem)
    .map((side) => `Freeze ${i + 1} ${side} ${pair[side].problem}`));
  const problem = invalidRule >= 0 ? `Weekly window ${invalidRule + 1} needs different start and end times.` : freezeProblems[0];
  const save = async () => {
    if (saving.current || disabled || problem) return;
    saving.current = true;
    setBusy(true); setMsg(null);
    try {
      const r = await call('windowsSave', { rules, freezes, revision: data.revision, tz });
      if (r && r.ok === false) setMsg({ tone: 'error', text: (r.errors || []).join(' ') || 'Last Path could not save these windows.' });
      else { setMsg({ tone: 'success', text: 'Saved. Every verdict and the re-slot now use these windows.' }); await load(); if (onSaved) onSaved(); }
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    saving.current = false;
    setBusy(false);
  };

  const ruleRows = rules.map((r, i) => ({
    key: r.id || `rule-${i}`,
    cells: [
      { key: 'n', content: <Textfield isDisabled={disabled} aria-label="Window name" value={r.name} onChange={(e) => editRule(i, 'name', e.target.value)} /> },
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
      { key: 'n', content: <Textfield isDisabled={disabled} aria-label="Freeze name" value={f.name} onChange={(e) => editFreeze(i, 'name', e.target.value)} /> },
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
        <Box xcss={prose}><Text>{demo
          ? 'The demo uses its own four windows and a change freeze. Remove the demo to set your team’s weekly windows.'
          : `Times in ${tz}. An earlier end means the next day. Start and end times must differ. Weekly windows skip nonexistent clock times and include both occurrences of repeated times. For a freeze, choose the UTC offset when a time repeats.`}</Text></Box>
        {!demo ? (
          <Stack space="space.100">
            <Heading size="small">Weekly windows</Heading>
            {ruleRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 'd', content: 'Day', width: 18 }, { key: 's', content: 'Start', width: 14 }, { key: 'e', content: 'End', width: 14 }, { key: 'x', content: '', width: 10 }] }} rows={ruleRows} /> : <Small>No weekly window yet: the re-slot has nowhere to move changes.</Small>}
            <Inline><Button isDisabled={disabled || rules.length >= 14} onClick={() => updateRules([...rules, newRule(rows)])}>Add a weekly window</Button></Inline>
            <Heading size="small">Change freezes</Heading>
            {freezeRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 's', content: 'From' }, { key: 'e', content: 'To' }, { key: 'x', content: '', width: 10 }] }} rows={freezeRows} /> : <Small>No freeze.</Small>}
            <Inline><Button isDisabled={disabled || freezes.length >= 20} onClick={() => updateFreezes([...freezes, newFreeze(rows)])}>Add a freeze</Button></Inline>
            {problem ? <Text color="color.text.danger">{problem}</Text> : null}
            <Inline><LoadingButton appearance="primary" isLoading={busy} isDisabled={disabled || !!problem} onClick={save}>Save windows and freezes</LoadingButton></Inline>
          </Stack>
        ) : null}
        {upcoming.length ? (
          <Stack space="space.050">
            <Rich weight="medium">Coming up</Rich>
            {(showAll ? upcoming : upcoming.slice(0, 12)).map((w) => (
              <Box key={`${w.id}-${w.start}`}>
                <Text>{`${w.type === 'freeze' ? 'Freeze · ' : ''}${w.name} · ${when(w.start, tz)} ${zoneLabel(tz, w.start)} – ${when(w.end, tz, when(w.start, tz).slice(0, 11) !== when(w.end, tz).slice(0, 11))} ${zoneLabel(tz, w.end)}`}</Text>
              </Box>
            ))}
            {upcoming.length > 12 ? <Inline><Button appearance="subtle" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show all ${upcoming.length}`}
            </Button></Inline> : null}
          </Stack>
        ) : null}
        {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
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
        <Box xcss={prose}><Text>Minutes kept free after each change in case it has to be undone. A change that needs more (a database rollback, say) can set its own in its sidebar.</Text></Box>
        <Inline space="space.100" alignBlock="end">
          <Stack space="space.050"><Label labelFor="lp-buffer">Minutes after each change</Label><Textfield id="lp-buffer" isDisabled={busy || locked} type="number" min={0} max={480} value={minutes} onChange={(e) => { setMinutes(e.target.value); setMsg(null); }} /></Stack>
          <LoadingButton isLoading={busy} isDisabled={busy || locked || !valid} onClick={save}>Save</LoadingButton>
        </Inline>
        {!valid ? <Text color="color.text.danger">Use whole minutes from 0 to 480.</Text> : null}
        {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
      </Stack>
    </Box>
  );
}

// The three steps at the top of setup, each with where it stands.
export function Steps({ hasMap, demo, mapSource, source, rules, tz }) {
  const connected = source && source.mode === 'jira';
  const mapLabel = mapSource === 'assets' ? 'Read from Assets.' : mapSource === 'demo' ? 'Demo map loaded.' : 'Edited in Last Path.';
  const items = [
    [hasMap, 'Service map', hasMap ? mapLabel : 'Load the demo, build a map or import one below.'],
    [connected && syncTone(source.lastSync) === 'success', 'Changes from Jira', demo ? (connected ? 'The demo reads its changes from Jira. Your own search comes after removing the demo.' : 'Connect your search after removing the demo.') : connected ? syncLine(source.lastSync) : 'Not connected: changes are added by hand from each work item’s sidebar.'],
    [(rules && rules.length > 0), 'Maintenance windows', demo ? 'The demo has its own windows and freeze.' : rules && rules.length ? `${plural(rules.length, 'weekly window')}, times in ${tz}.` : 'Set your weekly windows below.'],
  ];
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Three steps to use it with your own changes</Heading>
        {demo ? <Text>Steps 2 and 3 apply after you remove the demo.</Text> : null}
        {items.map(([done, title, text], i) => (
          <Inline key={title} space="space.100" alignBlock="start">
            <Lozenge appearance={!demo && done ? 'success' : 'default'}>{demo ? 'Demo' : done ? 'Done' : `Step ${i + 1}`}</Lozenge>
            <Stack space="space.0"><Rich weight="medium">{title}</Rich><Box><Small>{text}</Small></Box></Stack>
          </Inline>
        ))}
      </Stack>
    </Box>
  );
}
