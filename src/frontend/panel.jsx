import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DatePicker, Inline, Label, Link, LoadingButton, Lozenge, SectionMessage, Select, Spinner, Stack, Strong, Text,
  TimePicker, xcss,
} from '@forge/react';
import { call, SETUP_PATH } from './api';
import { Diagrams, useRovo, AskCabPrep } from './parts';

const card = xcss({ padding: 'space.150', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium' });
const STATUS = {
  red: { text: 'Outage with other changes', appearance: 'removed' },
  planned: { text: 'Planned outage', appearance: 'default' },
  amber: { text: 'Leaves a service without redundancy', appearance: 'moved' },
  green: { text: 'Safe as scheduled', appearance: 'success' },
};
const BASE_DURATIONS = [15, 20, 30, 40, 45, 50, 60, 90, 120, 180, 240, 360, 480];
const label = (m) => (m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);

function Editor({ view, onSaved, onCancel }) {
  const d = view.defaults || { date: '', time: '01:00', durationMin: 60 };
  const [date, setDate] = useState(d.date);
  const [time, setTime] = useState(d.time);
  const [dur, setDur] = useState(d.durationMin);
  const [cis, setCis] = useState(view.change ? view.change.cis : []);
  const [err, setErr] = useState(null);
  const [saving, setSaving] = useState(false);
  const options = view.cis.map((c) => ({ label: c.label, value: c.id }));
  const durations = [...new Set([...BASE_DURATIONS, d.durationMin])].sort((a, b) => a - b).map((m) => ({ label: label(m), value: m }));

  const save = async () => {
    setErr(null);
    if (!date || !time) { setErr('Pick a date and a start time.'); return; }
    if (!cis.length) { setErr('Pick at least one configuration item.'); return; }
    setSaving(true);
    try { onSaved(await call('saveChange', { date, time, durationMin: dur, cis })); } catch (e) { setErr(e.message); }
    setSaving(false);
  };

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        {d.hint ? <Text>{d.hint}</Text> : null}
        <Inline space="space.200" shouldWrap>
          <Stack space="space.050"><Label labelFor="lp-date">{`Date (${view.zone})`}</Label><DatePicker id="lp-date" value={date} onChange={setDate} /></Stack>
          <Stack space="space.050"><Label labelFor="lp-time">Start</Label><TimePicker id="lp-time" value={time} onChange={setTime} /></Stack>
          <Stack space="space.050">
            <Label labelFor="lp-dur">Duration</Label>
            <Select id="lp-dur" options={durations} value={durations.find((x) => x.value === dur)} onChange={(o) => setDur(o.value)} />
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

const others = (ev, key) => ev.changes.filter((x) => x.key !== key);

function Verdict({ view, rovo }) {
  const ch = view.change;
  const st = STATUS[view.status];
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={st.appearance} isBold>{st.text}</Lozenge>
        <Text>{`${ch.when} (${view.zone})${ch.past ? ' · already happened' : ''}`}</Text>
      </Inline>
      <Text>Takes down <Strong>{ch.cis.join(', ')}</Strong>{` · services depending on it: ${view.servicesTouched.join(', ') || 'none'}`}</Text>
      {ch.unknownCis && ch.unknownCis.length ? <Text>{`Not in the current service map, so not checked: ${ch.unknownCis.join(', ')}.`}</Text> : null}
      {view.visibilityFailed ? <Text>Jira could not confirm which other work items you can see, so they are not named.</Text> : null}
      {view.aloneVerdict.safe
        ? <Text>On its own: <Strong>safe</Strong>. Every affected service keeps a working path.</Text>
        : <Text>On its own: <Strong>{`takes ${view.aloneVerdict.services.join(', ')} down`}</Strong> (a planned outage).</Text>}
      {view.collisions.map((c) => (
        <SectionMessage key={c.id} appearance="error" title={`Together with ${others(c, view.key).map((x) => x.key || 'a work item you cannot see').join(' + ')}: ${c.services.map((s) => s.name).join(' + ')} goes down`}>
          <Stack space="space.050">
            {others(c, view.key).map((x, i) => (
              <Inline key={`${x.key}-${i}`} space="space.050">{x.key ? <Link href={`/browse/${x.key}`}>{x.key}</Link> : null}<Text>{x.summary}</Text></Inline>
            ))}
            <Text>{`${c.when}. Every working path is cut: ${c.lastPath.join(' and ')} are down at the same time.`}</Text>
            <Diagrams list={c.diagrams} />
          </Stack>
        </SectionMessage>
      ))}
      {view.exposures.map((e) => (
        <SectionMessage key={e.id} appearance="warning" title={`Together with ${others(e, view.key).map((x) => x.key || 'a work item you cannot see').join(' + ')}: ${e.services.map((s) => s.name).join(', ')} left with no spare`}>
          <Stack space="space.050">
            <Text>{`${e.when}. Still up, but everything depends on ${e.singlePoints.join(', ')}.`}</Text>
            <Diagrams list={e.diagrams} />
          </Stack>
        </SectionMessage>
      ))}
      {view.collisions.length || view.exposures.length ? (
        <Inline><AskCabPrep enabled={rovo} text="Find a safe time with Rovo" prompt={`${view.key} collides with other changes. Try it at a few other start times inside the maintenance windows and tell me which one is safe.`} /></Inline>
      ) : null}
    </Stack>
  );
}

const App = () => {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const rovo = useRovo();

  const load = async () => { try { setView(await call('issueView')); setError(null); } catch (e) { setError(e.message); } };
  useEffect(() => { load(); }, []);
  const remove = async () => {
    setBusy(true); setError(null);
    try { setView(await call('removeChange')); } catch (e) { setError(e.message); }
    setBusy(false);
  };

  if (!view && error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!view) return <Spinner label="Checking this change" />;

  if (!view.tracked) {
    if (!view.cis.length) return <Text>{`Last Path has no service map yet. A Jira administrator can load the demo in ${SETUP_PATH}.`}</Text>;
    return (
      <Stack space="space.150">
        <Text>This work item is not in the change schedule. Add its planned window and the configuration items it takes down, and Last Path checks it against every other change and every service&apos;s redundancy.</Text>
        {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
        {editing ? <Editor view={view} onSaved={(v) => { setView(v); setEditing(false); }} onCancel={() => setEditing(false)} />
          : <Inline><Button appearance="primary" onClick={() => setEditing(true)}>Add to change schedule</Button></Inline>}
      </Stack>
    );
  }

  return (
    <Stack space="space.200">
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      {editing ? <Editor view={view} onSaved={(v) => { setView(v); setEditing(false); }} onCancel={() => setEditing(false)} /> : <Verdict view={view} rovo={rovo} />}
      {!editing ? (
        <Inline space="space.100">
          <Button onClick={() => setEditing(true)}>Edit window</Button>
          <LoadingButton appearance="subtle" isLoading={busy} onClick={remove}>Remove from schedule</LoadingButton>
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
