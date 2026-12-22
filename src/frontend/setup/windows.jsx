import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, DatePicker, DynamicTable, Heading, Inline, Label, List, ListItem, LoadingButton, Lozenge,
  SectionMessage, Select, Stack, Text, TimePicker, xcss,
} from '@forge/react';
import { newRule, newFreeze } from '../forms';
import { offsetLabel, parseTime, range } from '../../backend/time.js';
import { previewWindows, windowRepeats, windowRuleProblem } from '../../backend/windows.js';
import { call } from '../api';
import { Failure, Loading, Small, TypedField } from '../parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const previewCard = xcss({ padding: 'space.150', borderRadius: 'radius.large', backgroundColor: 'color.background.neutral' });
const titleSpace = xcss({ paddingBlockStart: 'space.150' });
const nameWidth = xcss({ width: '180px' });
const repeatWidth = xcss({ width: '112px' });
const dayWidth = xcss({ width: '132px' });
const clockWidth = xcss({ width: '76px' });
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayOptions = DAYS.map((label, value) => ({ label, value }));
const example = { name: 'Tuesday patching', repeat: 'second', weekday: 2, start: '22:00', end: '04:00' };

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
  const [newRuleId, setNewRuleId] = useState(null);
  const [removeCount, setRemoveCount] = useState(0);
  const [rules, setRules] = useState([]);
  const [freezes, setFreezes] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  // Guard events already queued by UI Kit before the disabled props arrive.
  // Keep both the rows and the add/remove controls locked through the reload.
  const saving = useRef(false);
  const [msg, setMsg] = useState(null);
  // Retire removed ids for the life of the draft, so a queued edit cannot
  // change a new row after another row is removed.
  const usedRuleIds = useRef(new Set());

  const load = async () => {
    try {
      const d = await call('windowsGet');
      setData({ ...d, tz }); setError(null);
      for (const r of d.rules || []) usedRuleIds.current.add(r.id);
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
  const editRule = (id, field, value) => {
    if (saving.current || locked) return;
    setRules((all) => all.map((r) => r.id === id ? { ...r, [field]: value } : r));
  };
  const addRule = (template) => {
    if (saving.current || locked || rules.length >= 14) return;
    const ids = [...usedRuleIds.current].map((id) => ({ id }));
    const rule = { ...newRule([...rules, ...freezes, ...(data.freezes || []), ...ids]), ...template };
    usedRuleIds.current.add(rule.id);
    setRules((all) => all.length < 14 ? [...all, rule] : all);
    setNewRuleId(rule.id);
  };
  const removeRule = (id) => {
    if (saving.current || locked) return;
    setRules((all) => all.filter((r) => r.id !== id));
    // Mount the Add button with focus. Keep surviving inputs mounted.
    setRemoveCount((count) => count + 1);
  };
  const updateFreezes = (update) => { if (!saving.current && !locked) setFreezes(update); };
  const editFreeze = (i, k, v) => updateFreezes((all) => all.map((f, j) => {
    if (j !== i || v === f[k]) return f;
    const next = { ...f, [k]: v };
    if (k === 'startDate' || k === 'startTime') delete next.startOffset;
    if (k === 'endDate' || k === 'endTime') delete next.endOffset;
    return next;
  }));
  const endpoints = freezes.map((f) => ({ start: freezeEndpoint(f, 'start', draftZone), end: freezeEndpoint(f, 'end', draftZone) }));
  const ruleProblems = rules.map(windowRuleProblem);
  const freezeProblems = endpoints.flatMap((pair, i) => ['start', 'end'].filter((side) => pair[side].problem && !pair[side].open)
    .map((side) => `Freeze ${i + 1} ${side} ${pair[side].problem}`));
  const unfinished = endpoints.some((pair) => pair.start.open || pair.end.open);
  const mistake = freezeProblems[0];
  const problem = ruleProblems.some(Boolean) || mistake || unfinished;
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

  const dates = demo ? new Map() : previewWindows(rules, draftZone);
  const ruleRows = rules.map((r, i) => {
    const input = `lp-window-${r.id}-`;
    const clock = (key, label) => (
      <Box xcss={clockWidth}>
        <Label labelFor={input + key}>{label}</Label>
        <TypedField id={input + key} isDisabled={disabled} placeholder="HH:MM" value={r[key]}
          onChange={(e) => editRule(r.id, key, e.target.value)} />
      </Box>
    );
    return (
      <Stack key={r.id} space="space.050">
        <Inline space="space.100" alignBlock="end" shouldWrap>
          <Box xcss={nameWidth}>
            <Label labelFor={input + 'name'}>Name</Label>
            <TypedField id={input + 'name'} isDisabled={disabled} value={r.name}
              onChange={(e) => editRule(r.id, 'name', e.target.value)} />
          </Box>
          <Box xcss={repeatWidth}>
            <Label labelFor={input + 'repeat'}>Repeat</Label>
            <Select id={input + 'repeat'} autoFocus={newRuleId === r.id} isDisabled={disabled} isSearchable={false}
              options={windowRepeats} value={windowRepeats.find((o) => o.value === (r.repeat ?? 'weekly')) || null}
              onChange={(o) => editRule(r.id, 'repeat', o?.value)} />
          </Box>
          <Box xcss={dayWidth}>
            <Label labelFor={input + 'day'}>Day</Label>
            <Select id={input + 'day'} isDisabled={disabled} isSearchable={false} options={dayOptions}
              value={dayOptions[r.weekday] || null} onChange={(o) => editRule(r.id, 'weekday', o?.value)} />
          </Box>
          {clock('start', 'From')}
          {clock('end', 'To')}
          <Button isDisabled={disabled} appearance="subtle" aria-label={`Remove window ${i + 1}`}
            onClick={() => removeRule(r.id)}>Remove</Button>
        </Inline>
        {ruleProblems[i] ? <Text color="color.text.danger">{`Window ${i + 1} ${ruleProblems[i]}`}</Text> : null}
      </Stack>
    );
  });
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
      { key: 'x', content: <Button isDisabled={disabled} appearance="subtle" onClick={() => updateFreezes((all) => all.filter((row) => row.id !== f.id))}>Remove</Button> },
    ],
  }));
  const upcoming = (data.upcoming || []).filter((w) => demo || w.type === 'freeze');

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">Maintenance windows and freezes</Heading>
        {demo ? <Text>The demo uses its own windows and a change freeze. Remove the demo to set windows for your team.</Text> : (
          <Stack space="space.050">
            <Text>{`Times in ${draftZone}. An earlier end means the next day.`}</Text>
            {clocksChange(draftZone) ? <Small>When clocks go forward, windows skip missing times. When clocks go back, windows can open twice during the repeated hour. For a freeze, you choose which time to use.</Small> : null}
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
            <Heading size="small">Maintenance windows</Heading>
            {ruleRows.length ? ruleRows : <Small>No maintenance windows yet.</Small>}
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Button key={removeCount} autoFocus={removeCount > 0} isDisabled={disabled || rules.length >= 14}
                onClick={() => addRule()}>Add a window</Button>
              <Button appearance="subtle" isDisabled={disabled || rules.length >= 14}
                onClick={() => addRule(example)}>Add the example</Button>
              <Small>Second Tuesday, 22:00 to 04:00</Small>
            </Inline>
            {rules.length ? (
              <Box xcss={previewCard}>
                <Stack space="space.100">
                  <Heading size="small">{`Next three dates in ${draftZone}`}</Heading>
                  <Small>Dates update as you edit.</Small>
                  {rules.map((r, i) => {
                    const next = dates.get(r.id);
                    return (
                      <Stack space="space.050" key={r.id}>
                        <Text weight="bold">{r.name?.trim() || `Window ${i + 1}`}</Text>
                        {next?.length ? <List>{next.map((runs) => (
                          <ListItem key={runs[0].start}>{runs.map(({ start, end }) =>
                            range(start, end, draftZone, { showUtc: true })).join(' and ')}</ListItem>
                        ))}</List> : <Small>{next ? 'No opening found.' : 'Choose how often, a day and valid times to see dates.'}</Small>}
                      </Stack>
                    );
                  })}
                </Stack>
              </Box>
            ) : null}
            <Box xcss={titleSpace}><Heading size="small">Change freezes</Heading></Box>
            {freezeRows.length ? <DynamicTable head={{ cells: [{ key: 'n', content: 'Name' }, { key: 's', content: 'From' }, { key: 'e', content: 'To' }, { key: 'x', content: '', width: 10 }] }} rows={freezeRows} /> : <Small>No freeze.</Small>}
            <Inline><Button isDisabled={disabled || freezes.length >= 20} onClick={() => updateFreezes((all) => all.length < 20 ? [...all, newFreeze([...rules, ...(data.rules || []), ...all, ...(data.freezes || [])])] : all)}>Add a freeze</Button></Inline>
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
                  { key: 'when', content: range(w.start, w.end, draftZone, { exact: true, showUtc: true }) },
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

