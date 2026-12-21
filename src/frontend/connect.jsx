import React, { useEffect, useState } from 'react';
import {
  Box, Button, DatePicker, DynamicTable, Heading, Inline, Label, LoadingButton, Lozenge, SectionMessage, Select, Stack,
  Text, Textfield, TimePicker, xcss,
} from '@forge/react';
import { newRule, newFreeze, previewLine, syncLine, syncTone } from './forms';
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
const KIND = { text: 'text field', labels: 'labels', components: 'components', options: 'options' };

const fieldOption = (f) => (f ? { label: f.name, value: f.id } : null);
const findField = (list, id) => (list || []).find((f) => f.id === id) || null;

export function when(ms, tz, withDay = true) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC', hour12: false, hour: '2-digit', minute: '2-digit',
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

  const load = async () => {
    try {
      const o = await call('sourceOptions');
      setOpts(o); setError(null);
      const cur = o.current && o.current.mode === 'jira' ? o.current : null;
      const base = cur || o.suggested || {};
      setForm({
        jql: base.jql || '',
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
  const payload = () => ({
    jql: form.jql.trim(),
    startField: findField(opts.datetimeFields, form.startField),
    endField: findField(opts.datetimeFields, form.endField),
    ciField,
    ciPrefix: ciField && ciField.kind === 'labels' ? form.ciPrefix.trim() : '',
  });
  const ready = form.jql.trim() && form.startField && form.endField && form.ciField && !form.jql.includes('[restricted]') && ciField && (ciField.kind !== 'labels' || form.ciPrefix.trim());
  const set = (k, v) => { setForm({ ...form, [k]: v }); setPreview(null); };

  const act = async (key, fn) => {
    if (busy || locked) return;
    setBusy(key); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(null);
  };
  const runPreview = () => act('preview', async () => setPreview(await call('sourcePreview', payload())));
  const save = (mode) => act(mode === 'jira' ? 'save' : 'stop', async () => {
    const r = await call('sourceSave', { mode, ...payload() });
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
      { key: 'w', content: r.start ? `${when(r.start, tz)} – ${when(r.end, tz, false)}` : '—' },
      { key: 'c', content: <Stack space="space.0"><Text>{(r.cis || []).join(', ') || '—'}</Text>{r.unknown && r.unknown.length ? <Box><Text size="small" color="color.text.danger">{`Not in the map: ${r.unknown.join(', ')}`}</Text></Box> : null}</Stack> },
      { key: 'p', content: r.problem ? <Text color="color.text.warning">{r.problem}</Text> : <Lozenge appearance="success">ready</Lozenge> },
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
        {form.jql.includes('[restricted]') ? <Small>Some work items are hidden. Enter a new search to replace this one.</Small> : null}
        <Stack space="space.050">
          <Label labelFor="lp-jql">Which work items are changes (JQL)</Label>
          <Textfield id="lp-jql" value={form.jql} onChange={(e) => set('jql', e.target.value)} />
          <Small>For example: issuetype = Change AND statusCategory != Done. Declined and cancelled changes are left out on their own.</Small>
        </Stack>
        <Inline space="space.200" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="lp-start">Planned start field</Label>
            <Select id="lp-start" options={dateOptions} value={dateOptions.find((o) => o.value === form.startField) || null} onChange={(o) => set('startField', o.value)} placeholder="Choose a date-time field" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="lp-end">Planned end field</Label>
            <Select id="lp-end" options={dateOptions} value={dateOptions.find((o) => o.value === form.endField) || null} onChange={(o) => set('endField', o.value)} placeholder="Choose a date-time field" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="lp-ci">Items the change takes down</Label>
            <Select id="lp-ci" options={ciOptions} value={ciOptions.find((o) => o.value === form.ciField) || null} onChange={(o) => set('ciField', o.value)} placeholder="Choose a field" />
            <Small>The Assets field “Impacted Configuration Items” is not supported yet. Use Affected hardware or labels.</Small>
          </Stack>
          {ciField && ciField.kind === 'labels' ? (
            <Stack space="space.050">
              <Label labelFor="lp-prefix">Label prefix</Label>
              <Textfield id="lp-prefix" value={form.ciPrefix} onChange={(e) => set('ciPrefix', e.target.value)} />
              <Small>Use a separator, for example ci:</Small>
            </Stack>
          ) : null}
        </Inline>
        <Small>Items are matched to the service map by ID or name, ignoring case; separate several with commas.</Small>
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

// Step 3: weekly maintenance windows and dated freezes.
function localParts(ms, tz) {
  if (!ms) return { date: '', time: '00:00' };
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
  } catch (e) { return { date: '', time: '00:00' }; }
}

export function WindowsEditor({ tz, demo, locked, onSaved }) {
  const [data, setData] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [rules, setRules] = useState([]);
  const [freezes, setFreezes] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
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
        return { id: f.id, name: f.name, startDate: a.date, startTime: a.time, endDate: b.date, endTime: b.time };
      }));
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);

  if (error) return <Failure title="Could not read the maintenance windows" error={error} onRetry={load} />;
  if (!data) return <Loading text="Reading the maintenance windows" />;

  const editRule = (i, k, v) => setRules(rules.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const editFreeze = (i, k, v) => setFreezes(freezes.map((f, j) => (j === i ? { ...f, [k]: v } : f)));
  const save = async () => {
    if (busy || locked) return;
    setBusy(true); setMsg(null);
    try {
      const r = await call('windowsSave', { rules, freezes, revision: data.revision });
      if (r && r.ok === false) setMsg({ tone: 'error', text: (r.errors || []).join(' ') || 'Last Path could not save these windows.' });
      else { setMsg({ tone: 'success', text: 'Saved. Every verdict and the re-slot now use these windows.' }); await load(); if (onSaved) onSaved(); }
    } catch (e) { setMsg({ tone: 'error', text: e.message }); }
    setBusy(false);
  };

  const ruleRows = rules.map((r, i) => ({
    key: r.id || `rule-${i}`,
    cells: [
      { key: 'n', content: <Textfield aria-label="Window name" value={r.name} onChange={(e) => editRule(i, 'name', e.target.value)} /> },
      { key: 'd', content: <Select aria-label="Day" options={DAY_OPTIONS} value={DAY_OPTIONS[r.weekday] || null} onChange={(o) => editRule(i, 'weekday', o.value)} /> },
      { key: 's', content: <TimePicker timeFormat="HH:mm" placeholder="HH:MM" aria-label="Start" value={r.start} onChange={(v) => editRule(i, 'start', v)} times={TIMES} timeIsEditable /> },
      { key: 'e', content: <TimePicker timeFormat="HH:mm" placeholder="HH:MM" aria-label="End" value={r.end} onChange={(v) => editRule(i, 'end', v)} times={TIMES} timeIsEditable /> },
      { key: 'x', content: <Button appearance="subtle" onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove</Button> },
    ],
  }));
  const freezeRows = freezes.map((f, i) => ({
    key: f.id || `freeze-${i}`,
    cells: [
      { key: 'n', content: <Textfield aria-label="Freeze name" value={f.name} onChange={(e) => editFreeze(i, 'name', e.target.value)} /> },
      { key: 's', content: <Inline space="space.050"><DatePicker placeholder="Choose a date" aria-label="Start date" value={f.startDate} onChange={(v) => editFreeze(i, 'startDate', v)} /><TimePicker timeFormat="HH:mm" placeholder="HH:MM" aria-label="Start time" value={f.startTime} onChange={(v) => editFreeze(i, 'startTime', v)} times={TIMES} timeIsEditable /></Inline> },
      { key: 'e', content: <Inline space="space.050"><DatePicker placeholder="Choose a date" aria-label="End date" value={f.endDate} onChange={(v) => editFreeze(i, 'endDate', v)} /><TimePicker timeFormat="HH:mm" placeholder="HH:MM" aria-label="End time" value={f.endTime} onChange={(v) => editFreeze(i, 'endTime', v)} times={TIMES} timeIsEditable /></Inline> },
      { key: 'x', content: <Button appearance="subtle" onClick={() => setFreezes(freezes.filter((_, j) => j !== i))}>Remove</Button> },
    ],
  }));
  const upcoming = data.upcoming || [];

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">Maintenance windows and freezes</Heading>
        <Box xcss={prose}><Text>{demo
          ? 'The demo uses its own four windows and a change freeze. Remove the demo to set your team’s weekly windows.'
          : `When changes may run, every week, and the dates when nothing may change. Verdicts and re-slots use them. Times in ${tz}; a window whose end is earlier than its start ends the next day.`}</Text></Box>
        {!demo ? (
          <Stack space="space.100">
            <Heading size="small">Weekly windows</Heading>
            {ruleRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 'd', content: 'Day', width: 18 }, { key: 's', content: 'Start', width: 14 }, { key: 'e', content: 'End', width: 14 }, { key: 'x', content: '', width: 10 }] }} rows={ruleRows} /> : <Small>No weekly window yet: the re-slot has nowhere to move changes.</Small>}
            <Inline><Button isDisabled={rules.length >= 14} onClick={() => { setRules([...rules, newRule(rows)]); }}>Add a weekly window</Button></Inline>
            <Heading size="small">Change freezes</Heading>
            {freezeRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 's', content: 'From' }, { key: 'e', content: 'To' }, { key: 'x', content: '', width: 10 }] }} rows={freezeRows} /> : <Small>No freeze.</Small>}
            <Inline><Button isDisabled={freezes.length >= 20} onClick={() => { setFreezes([...freezes, newFreeze(rows)]); }}>Add a freeze</Button></Inline>
            <Inline><LoadingButton appearance="primary" isLoading={busy} isDisabled={locked} onClick={save}>Save windows and freezes</LoadingButton></Inline>
          </Stack>
        ) : null}
        {upcoming.length ? (
          <Stack space="space.050">
            <Rich weight="medium">Coming up</Rich>
            {(showAll ? upcoming : upcoming.slice(0, 12)).map((w) => (
              <Box key={`${w.id}-${w.start}`}>
                <Text>{`${w.type === 'freeze' ? 'Freeze · ' : ''}${w.name} · ${when(w.start, tz)} – ${when(w.end, tz, when(w.start, tz).slice(0, 11) !== when(w.end, tz).slice(0, 11))}`}</Text>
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
  const save = async () => {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 0 || m > 480) { setMsg({ tone: 'error', text: 'Use whole minutes from 0 to 480.' }); return; }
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
          <Stack space="space.050"><Label labelFor="lp-buffer">Minutes after each change</Label><Textfield id="lp-buffer" type="number" min={0} max={480} value={minutes} onChange={(e) => setMinutes(e.target.value)} /></Stack>
          <LoadingButton isLoading={busy} isDisabled={locked} onClick={save}>Save</LoadingButton>
        </Inline>
        {msg ? <SectionMessage appearance={msg.tone}><Text>{msg.text}</Text></SectionMessage> : null}
      </Stack>
    </Box>
  );
}

// The three steps at the top of setup, each with where it stands.
export function Steps({ hasMap, demo, source, rules, tz }) {
  const connected = source && source.mode === 'jira';
  const items = [
    [hasMap, 'Service map', hasMap ? (demo ? 'Demo map loaded.' : 'Imported.') : 'Load the demo, or import your own map below.'],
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
