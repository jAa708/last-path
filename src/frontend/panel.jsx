import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DatePicker, Inline, Label, Link, LoadingButton, Lozenge, SectionMessage, Select, Spinner, Stack, Strong, Text,
  TimePicker, xcss,
} from '@forge/react';
import { call } from './api';

const card = xcss({ padding: 'space.150', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'border.radius.200' });
const STATUS = {
  red: { text: 'Outage with other changes', appearance: 'removed' },
  planned: { text: 'Planned outage', appearance: 'moved' },
  amber: { text: 'Leaves a service without redundancy', appearance: 'moved' },
  green: { text: 'Safe as scheduled', appearance: 'success' },
};
const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240].map((m) => ({ label: m < 60 ? `${m} min` : `${m / 60} h`, value: m }));

const pad = (n) => String(n).padStart(2, '0');
const toDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const toTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function Editor({ view, onSaved, onCancel }) {
  const ch = view.change;
  const [date, setDate] = useState(ch ? toDate(ch.start) : '');
  const [time, setTime] = useState(ch ? toTime(ch.start) : '01:00');
  const [dur, setDur] = useState(ch ? Math.round((ch.end - ch.start) / 60000) : 60);
  const [cis, setCis] = useState(ch ? ch.cis : []);
  const [err, setErr] = useState(null);
  const [saving, setSaving] = useState(false);
  const options = view.cis.map((c) => ({ label: c.label, value: c.id }));

  const save = async () => {
    setErr(null);
    if (!date || !time) { setErr('Pick a date and a start time.'); return; }
    const start = new Date(`${date}T${time}:00`).getTime();
    if (!Number.isFinite(start)) { setErr('That date or time is not valid.'); return; }
    setSaving(true);
    try { onSaved(await call('saveChange', { start, end: start + dur * 60000, cis })); } catch (e) { setErr(e.message); }
    setSaving(false);
  };

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.200" shouldWrap>
          <Stack space="space.050"><Label labelFor="lp-date">Date</Label><DatePicker id="lp-date" value={date} onChange={setDate} /></Stack>
          <Stack space="space.050"><Label labelFor="lp-time">Start</Label><TimePicker id="lp-time" value={time} onChange={setTime} /></Stack>
          <Stack space="space.050">
            <Label labelFor="lp-dur">Duration</Label>
            <Select id="lp-dur" options={DURATIONS} value={DURATIONS.find((d) => d.value === dur)} onChange={(o) => setDur(o.value)} />
          </Stack>
        </Inline>
        <Stack space="space.050">
          <Label labelFor="lp-cis">Configuration items this change takes down</Label>
          <Select id="lp-cis" isMulti options={options} value={options.filter((o) => cis.includes(o.value))} onChange={(v) => setCis((v || []).map((o) => o.value))} placeholder="For example san-b" />
        </Stack>
        {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
        <Inline space="space.100">
          <LoadingButton appearance="primary" isLoading={saving} onClick={save}>Save and check</LoadingButton>
          {onCancel ? <Button appearance="subtle" onClick={onCancel}>Cancel</Button> : null}
        </Inline>
      </Stack>
    </Box>
  );
}

function Verdict({ view }) {
  const ch = view.change;
  const st = STATUS[view.status];
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={st.appearance} isBold>{st.text}</Lozenge>
        <Text>{ch.when}</Text>
      </Inline>
      <Text>Takes down <Strong>{ch.cis.join(', ')}</Strong> · services depending on it: {view.servicesTouched.join(', ') || 'none'}</Text>
      {view.aloneVerdict.safe
        ? <Text>On its own: <Strong>safe</Strong>. Every affected service keeps a working path.</Text>
        : <Text>On its own: <Strong>takes {view.aloneVerdict.services.join(', ')} down</Strong> (a planned outage).</Text>}
      {view.collisions.map((c) => (
        <SectionMessage key={c.id} appearance="error" title={`Together with ${c.changes.filter((x) => x.key !== view.key).map((x) => x.key).join(' + ')}: ${c.services.map((s) => s.name).join(' + ')} goes down`}>
          <Stack space="space.050">
            {c.changes.filter((x) => x.key !== view.key).map((x) => (
              <Inline key={x.key} space="space.050"><Link href={`/browse/${x.key}`}>{x.key}</Link><Text>{x.summary}</Text></Inline>
            ))}
            <Text>{`${c.when}. Last path cut: ${c.lastPath.join(' + ')}.`}</Text>
          </Stack>
        </SectionMessage>
      ))}
      {view.exposures.map((e) => (
        <SectionMessage key={e.id} appearance="warning" title={`Together with ${e.changes.filter((x) => x.key !== view.key).map((x) => x.key).join(' + ')}: ${e.services.map((s) => s.name).join(', ')} left without redundancy`}>
          <Text>{`${e.when}. Still up on a single path.`}</Text>
        </SectionMessage>
      ))}
    </Stack>
  );
}

const App = () => {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);

  const load = async () => { try { setView(await call('issueView')); setError(null); } catch (e) { setError(e.message); } };
  useEffect(() => { load(); }, []);

  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!view) return <Spinner label="Checking this change" />;

  if (!view.tracked) {
    if (!view.cis.length) return <Text>Last Path has no service map yet. A Jira admin can load the demo on the Last Path setup page.</Text>;
    return (
      <Stack space="space.150">
        <Text>This work item is not in the change schedule. Add its window and the configuration items it takes down, and Last Path checks it against every other change.</Text>
        {editing ? <Editor view={view} onSaved={(v) => { setView(v); setEditing(false); }} onCancel={() => setEditing(false)} />
          : <Inline><Button appearance="primary" onClick={() => setEditing(true)}>Add to change schedule</Button></Inline>}
      </Stack>
    );
  }

  return (
    <Stack space="space.200">
      {editing ? <Editor view={view} onSaved={(v) => { setView(v); setEditing(false); }} onCancel={() => setEditing(false)} /> : <Verdict view={view} />}
      {!editing ? (
        <Inline space="space.100">
          <Button onClick={() => setEditing(true)}>Edit window</Button>
          <Button appearance="subtle" onClick={async () => { try { setView(await call('removeChange')); } catch (e) { setError(e.message); } }}>Remove from schedule</Button>
          <Button appearance="subtle" onClick={load}>Re-check</Button>
        </Inline>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
