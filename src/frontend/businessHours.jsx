import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Checkbox, DynamicTable, Heading, Inline, LoadingButton, SectionMessage, Stack, Text, TimePicker, xcss } from '@forge/react';
import { call } from './api';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const rate = (value) => '$' + value.toLocaleString('en-US', { maximumFractionDigits: 20 });
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const times = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String(i % 4 * 15).padStart(2, '0')}`);

// Keep the draft and its original revision together. Saving a different
// Setup card should neither discard this draft nor refresh its revision.
export function BusinessHours({ services = [], tz, locked, onSaved }) {
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const active = useRef(false);
  const load = async () => {
    if (active.current) return;
    active.current = true;
    setError(''); setSaved(false); setBusy(true);
    try { setView(await call('businessHoursGet')); }
    catch (e) { setError(e.message); }
    finally { active.current = false; setBusy(false); }
  };
  useEffect(() => { load(); }, []);
  const disabled = locked || busy;
  const hours = view?.hours;
  const zoneChanged = !!(hours && tz && tz !== view.tz);
  const valid = hours && hours.days.length > 0 && hours.from && hours.to && hours.from !== hours.to;
  const edit = (field, value) => {
    if (locked || active.current) return;
    setSaved(false);
    setView((old) => ({ ...old, hours: { ...old.hours, [field]: value } }));
  };
  const save = async () => {
    if (locked || active.current || !valid || zoneChanged) return;
    active.current = true;
    setError(''); setSaved(false); setBusy(true);
    try {
      setView(await call('businessHoursSave', { hours, revision: view.revision }));
      setSaved(true);
      if (onSaved) onSaved();
    } catch (e) { setError(e.message); }
    finally { active.current = false; setBusy(false); }
  };
  const rows = services.filter((s) => s.offHoursCostPerHour != null && s.offHoursCostPerHour !== s.costPerHour)
    .map((s) => ({ key: s.id, cells: [s.name, rate(s.costPerHour), rate(s.offHoursCostPerHour)]
      .map((content, index) => ({ key: String(index), content })) }));
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">Business hours (for cost estimates)</Heading>
        {hours ? (
          <Stack space="space.100">
            <Text>Changes outside these hours use each service&apos;s off-hours rate. Tick the days business hours start.</Text>
            <Box><Text size="small">{`Times in ${view.tz}. An earlier end means the next day.`}</Text></Box>
            {zoneChanged ? <Stack space="space.050">
              <Text color="color.text.warning">{`The site time zone changed to ${tz}. Reload business hours to use it. Reloading clears any unsaved edits here.`}</Text>
              <Inline><Button onClick={load} isDisabled={disabled}>Reload business hours</Button></Inline>
            </Stack> : null}
            <Inline space="space.150" shouldWrap>
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <Checkbox key={d} label={days[d]} isDisabled={disabled} isChecked={hours.days.includes(d)}
                  onChange={() => edit('days', hours.days.includes(d) ? hours.days.filter((x) => x !== d) : [...hours.days, d])} />
              ))}
            </Inline>
            <Inline space="space.150" alignBlock="center" shouldWrap>
              <Box><Text>From</Text></Box>
              <TimePicker aria-label="Business hours from" isDisabled={disabled} value={hours.from} timeFormat="HH:mm" times={times} timeIsEditable onChange={(v) => edit('from', v)} />
              <Box><Text>To</Text></Box>
              <TimePicker aria-label="Business hours to" isDisabled={disabled} value={hours.to} timeFormat="HH:mm" times={times} timeIsEditable onChange={(v) => edit('to', v)} />
              <LoadingButton isDisabled={disabled || !valid || zoneChanged} isLoading={busy} onClick={save}>Save business hours</LoadingButton>
            </Inline>
            {!valid ? <Text color="color.text.danger">Choose at least one day and two different times in HH:mm.</Text> : null}
            {saved ? <SectionMessage appearance="success"><Text>Business hours saved.</Text></SectionMessage> : null}
            <Text size="small">Estimates use the rates in your service map. The same rate applies all week for services without an off-hours rate.</Text>
            {rows.length ? <DynamicTable head={{ cells: ['Service', 'Business hours / h', 'Off-hours / h'].map((content, i) => ({ key: String(i), content })) }} rows={rows} /> : null}
          </Stack>
        ) : busy ? <Text>Loading business hours…</Text> : null}
        {error ? <Stack space="space.050"><Text color="color.text.danger">{error}</Text>
          {!zoneChanged ? <Inline><Button onClick={load} isDisabled={disabled}>Reload business hours</Button></Inline> : null}</Stack> : null}
      </Stack>
    </Box>
  );
}
