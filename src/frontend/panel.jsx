import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DatePicker, Inline, Label, LinkButton, LoadingButton, Lozenge, SectionMessage, SectionMessageAction, Select, Stack, Text,
  Textfield, TimePicker, xcss,
} from '@forge/react';
import { call, appLinks, goTo, verdictOf, MODULES, SETUP_PATH } from './api';
import { Changes, Diagrams, Failure, Loading, Rich, useRovo, AskCabPrep } from './parts';

const card = xcss({ padding: 'space.150', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const BASE_DURATIONS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720];
const CUSTOM = 'custom';
const durLabel = (m) => (m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);
// Every quarter hour of the day: maintenance windows are at night, and the picker's default list is office hours.
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const clock = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

function Editor({ view, onSaved, onCancel }) {
  const d = view.defaults || { date: '', time: '01:00', durationMin: 60 };
  const [date, setDate] = useState(d.date);
  const [time, setTime] = useState(d.time);
  const [dur, setDur] = useState(d.durationMin);
  const [useCustom, setUseCustom] = useState(!BASE_DURATIONS.includes(d.durationMin));
  // The minutes box is uncontrolled (its typed text is only read on save), so fast typing never loses keys.
  const custom = useRef(String(d.durationMin));
  const [cis, setCis] = useState(view.change ? view.change.cis : []);
  const [err, setErr] = useState(null);
  const [offsets, setOffsets] = useState([]);
  const [saving, setSaving] = useState(false);
  const known = new Set(view.cis.map((c) => c.id));
  const unknown = cis.filter((id) => !known.has(id));
  // Items that are no longer in the map stay visible, marked, so they can be removed or replaced on purpose.
  const options = [
    ...view.cis.map((c) => ({ label: c.label, value: c.id })),
    ...unknown.map((id) => ({ label: `${id} · not in the map (remove it)`, value: id })),
  ];
  const durations = [...BASE_DURATIONS.map((m) => ({ label: durLabel(m), value: m })), { label: 'Other…', value: CUSTOM }];

  const save = async (chosenOffset) => {
    setErr(null); setOffsets([]);
    if (!date || !time) { setErr('Pick a date and a start time.'); return; }
    const minutes = useCustom ? Number(custom.current) : dur;
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080) { setErr('The duration must be a whole number of minutes from 5 to 10,080 (7 days).'); return; }
    if (!cis.length) { setErr('Pick at least one configuration item.'); return; }
    if (unknown.length) { setErr(`Remove or replace the items that are not in the map: ${unknown.join(', ')}.`); return; }
    setSaving(true);
    // The saved offset only applies while the date and time are unchanged; a repeated local time needs a chosen one.
    const keep = d.offset && date === d.date && time === d.time ? d.offset : null;
    const offset = chosenOffset || keep;
    try {
      onSaved(await call('saveChange', { date, time, durationMin: minutes, cis, ...(offset ? { offset } : {}) }));
    } catch (e) {
      setErr(e.message);
      const found = /happens twice|occurs twice/.test(e.message) ? (e.message.match(/[+-]\d{2}:\d{2}/g) || []) : [];
      setOffsets([...new Set(found)]);
    }
    setSaving(false);
  };

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        {d.hint ? <Text>{d.hint}</Text> : null}
        {unknown.length ? <SectionMessage appearance="warning"><Text>{`Not in the current service map: ${unknown.join(', ')}. Remove ${unknown.length === 1 ? 'it' : 'them'} below and pick the right items before saving.`}</Text></SectionMessage> : null}
        <Stack space="space.050"><Label labelFor="lp-date">{`Date (${view.tz || view.zone})`}</Label><DatePicker id="lp-date" value={date} onChange={setDate} /></Stack>
        <Stack space="space.050"><Label labelFor="lp-time">Start</Label><TimePicker id="lp-time" value={time} onChange={setTime} times={TIMES} timeIsEditable /></Stack>
        <Stack space="space.050">
          <Label labelFor="lp-dur">Duration</Label>
          <Select
            id="lp-dur"
            options={durations}
            value={useCustom ? durations[durations.length - 1] : durations.find((x) => x.value === dur)}
            onChange={(o) => { if (o.value === CUSTOM) { custom.current = String(dur); setUseCustom(true); } else { setUseCustom(false); setDur(o.value); } }}
          />
        </Stack>
        {useCustom ? (
          <Stack space="space.050">
            <Label labelFor="lp-min">Minutes (5 to 10,080)</Label>
            <Textfield id="lp-min" type="number" min={5} max={10080} defaultValue={custom.current} onChange={(e) => { custom.current = e.target.value; }} />
          </Stack>
        ) : null}
        <Stack space="space.050">
          <Label labelFor="lp-cis">Configuration items this change takes down</Label>
          <Select id="lp-cis" isMulti options={options} value={options.filter((o) => cis.includes(o.value))} onChange={(v) => setCis((v || []).map((o) => o.value))} placeholder="For example san-b" />
        </Stack>
        {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
        {offsets.length ? (
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text size="small">That clock time happens twice. Which one?</Text>
            {offsets.map((o) => <Button key={o} onClick={() => save(o)}>{`UTC${o}`}</Button>)}
          </Inline>
        ) : null}
        <Inline space="space.100">
          <LoadingButton appearance="primary" isLoading={saving} onClick={() => save()}>Save and check</LoadingButton>
          {onCancel ? <Button appearance="subtle" isDisabled={saving} onClick={onCancel}>Cancel</Button> : null}
        </Inline>
      </Stack>
    </Box>
  );
}

const others = (ev, key) => ev.changes.filter((x) => x.key !== key);
const names = (list) => list.map((x) => x.key || 'a work item you cannot see').join(' + ');
// “with B1, or with B2” when either partner alone is enough; “with B1 + B2” when both are needed.
const alternativeCount = (c) => Math.max(0, ...c.services.map((s) => (Array.isArray(s.alternatives) ? s.alternatives.length : 0)));
const withCause = (c) => c.services.filter((s) => Array.isArray(s.alternatives) && s.alternatives.length);
const perServiceDiffers = (c) => new Set(withCause(c).map((s) => JSON.stringify(s.alternatives))).size > 1;
const partnersTitle = (c, key) => {
  const sets = Array.isArray(c.partnerSets) ? c.partnerSets.filter((s) => s.length) : [];
  if (perServiceDiffers(c)) return 'with other changes (the cause for each service is below)';
  if (sets.length > 1 && sets.length >= alternativeCount(c)) return `with ${sets.map((s) => s.join(' + ')).join(', or with ')}`;
  if (sets.length > 1 || alternativeCount(c) > 1) return 'with one of several other changes';
  return `with ${names(others(c, key))}`;
};
const goesDown = (c) => `${c.services.map((s) => s.name).join(' + ')} ${c.services.length > 1 ? 'go' : 'goes'} down`;
// Per service, the combinations that are enough (anonymous participants stay anonymous).
const AltLines = ({ c }) => withCause(c).filter((s) => s.alternatives.length > 1 || perServiceDiffers(c)).map((s) => (
  <Text key={`alt-${s.id || s.name}`} size="small" color="color.text.subtle">{s.alternatives.length > 1
    ? `For ${s.name}, any one of these is enough: ${s.alternatives.map((a) => a.join(' + ')).join(', or ')}.`
    : `For ${s.name}: ${s.alternatives[0].join(' + ')}.`}</Text>
));

const BoardLink = ({ links, children }) => (links.board
  ? <LinkButton appearance="default" href={links.board}>{children}</LinkButton>
  : <Button onClick={() => goTo(MODULES.board)}>{children}</Button>);

function Verdict({ view, rovo, links }) {
  const ch = view.change;
  const v = verdictOf(view.status);
  const risky = view.collisions.length || view.exposures.length;
  const om = view.omitted || {};
  const omittedN = (om.collisions || 0) + (om.exposures || 0) + (om.alone || 0);
  const alone = view.aloneVerdict || {};
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={v.appearance}>{v.text}</Lozenge>
        <Text>{`${ch.when}${ch.past ? ' · already happened' : ''}`}</Text>
      </Inline>
      <Rich>Takes down <Text as="strong">{ch.cis.join(', ')}</Text>{` · services depending on it: ${view.servicesTouched.join(', ') || 'none'}`}</Rich>
      {ch.unknownCis && ch.unknownCis.length ? (
        <SectionMessage appearance="warning" title="Not checked">
          <Text>{`Not in the current service map, so Last Path cannot check ${ch.unknownCis.length === 1 ? 'it' : 'them'}: ${ch.unknownCis.join(', ')}.`}</Text>
        </SectionMessage>
      ) : null}
      {view.visibilityFailed ? <Text size="small" color="color.text.subtle">Jira could not confirm which other work items you can see, so they are not named.</Text> : null}
      {alone.completed ? <Text>On its own: this change has already happened (its rollback time has passed).</Text> : null}
      {!alone.completed && alone.safe ? <Rich>On its own: <Text as="strong">safe</Text>. Every affected service keeps a working path.</Rich> : null}
      {!alone.completed && alone.services && alone.services.length ? <Rich>On its own: <Text as="strong">{`takes ${alone.services.join(', ')} down`}</Text> (a planned outage).</Rich> : null}
      {!alone.completed && !alone.safe && alone.unchecked && !(alone.services && alone.services.length) ? <Rich>On its own: <Text as="strong">not checked</Text>, because part of it is outside the service map.</Rich> : null}
      {view.collisions.map((c) => (
        <SectionMessage key={c.id} appearance={c.coveredByPlanned ? 'warning' : 'error'} title={`${c.coveredByPlanned ? 'During planned downtime, together' : 'Together'} ${partnersTitle(c, view.key)}: ${goesDown(c)}`}>
          <Stack space="space.100">
            <Changes list={others(c, view.key)} />
            <AltLines c={c} />
            <Text>{c.lastPath && c.lastPath.length
              ? `${c.when}. Every working path is cut: ${c.lastPath.join(' and ')} are down at the same time.`
              : `${c.when}. This change is active while the service is down and may contribute; Last Path did not prove which combination is enough.`}</Text>
            <Diagrams list={c.diagrams} compact />
          </Stack>
        </SectionMessage>
      ))}
      {view.exposures.map((e) => (
        <SectionMessage key={e.id} appearance="warning" title={`Together ${partnersTitle(e, view.key)}: ${e.services.map((s) => s.name).join(', ')} left with no spare`}>
          <Stack space="space.100">
            <Text>{`${e.when}. Still up, but everything depends on ${e.singlePoints.join(', ')}.`}</Text>
            <Diagrams list={e.diagrams} compact />
          </Stack>
        </SectionMessage>
      ))}
      {omittedN ? <Text size="small" color="color.text.subtle">{`${omittedN} more ${omittedN === 1 ? 'finding' : 'findings'} for this change did not fit here; the change board lists them all.`}</Text> : null}
      {risky ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <BoardLink links={links}>Open the board to plan a re-slot</BoardLink>
          <AskCabPrep enabled={rovo} text="Find a safe time with Rovo" prompt={`${view.key} collides with other changes. Try it at a few other start times inside the maintenance windows and tell me which one is safe.`} />
        </Inline>
      ) : null}
    </Stack>
  );
}

const App = () => {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [stale, setStale] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [checkedAt, setCheckedAt] = useState(null);
  const [links, setLinks] = useState({});
  const request = useRef(0);
  const rovo = useRovo();

  // Every read or write gets a number; an answer for an older request never replaces a newer view or message.
  const current = (n) => n === request.current;
  const load = async (manual) => {
    const n = ++request.current;
    if (manual) setBusy('check');
    try {
      const v = await call('issueView');
      if (current(n)) { setView(v); setError(null); setNotice(null); setStale(false); if (manual) setCheckedAt(clock()); }
    } catch (e) { if (current(n)) setError(e.message); }
    if (manual && current(n)) setBusy(null);
  };
  useEffect(() => { load(false); appLinks().then(setLinks); }, []);

  // A write that committed but whose fresh view could not be read says so instead of reporting a failure.
  const afterWrite = (r, done) => {
    if (r && r.viewError) {
      setNotice(`${done} The sidebar could not reload (${r.viewError}); what you see may be out of date.`);
      setStale(true);
    } else {
      setNotice(null); setStale(false);
      setView(r);
    }
  };
  const remove = async () => {
    const n = ++request.current;
    setBusy('remove'); setError(null);
    try {
      const r = await call('removeChange');
      if (current(n)) { afterWrite(r, 'Taken off the schedule.'); setConfirmRemove(false); }
    } catch (e) { if (current(n)) setError(e.message); }
    setBusy(null);
  };
  const saved = (r) => { request.current += 1; afterWrite(r, 'Saved.'); setEditing(false); };

  if (!view && error) return <Failure error={error} onRetry={() => { setError(null); load(true); }} />;
  if (!view) return <Loading text="Checking this change…" />;

  if (view.isCabPack) {
    return (
      <Stack space="space.150">
        <Text>This is a CAB pack prepared by Last Path: the agenda for the change advisory board, linked to the changes it covers.</Text>
        <Inline><BoardLink links={links}>Open the change board</BoardLink></Inline>
      </Stack>
    );
  }

  if (!view.tracked) {
    if (!view.cis.length) return <Text>{`Last Path has no service map yet. A Jira administrator can load the demo in ${SETUP_PATH}.`}</Text>;
    return (
      <Stack space="space.150">
        <Text>This work item is not in the change schedule. Add its planned window and the configuration items it takes down, and Last Path checks it against every other change and every service&apos;s redundancy.</Text>
        {error ? <Failure error={error} /> : null}
        {notice ? <SectionMessage appearance="information" actions={[<SectionMessageAction key="recheck" onClick={() => load(true)}>Re-check</SectionMessageAction>]}><Text>{notice}</Text></SectionMessage> : null}
        {view.canEdit === false ? <Text size="small" color="color.text.subtle">You cannot edit this work item, so you cannot add it to the schedule.</Text> : null}
        {editing ? <Editor view={view} onSaved={saved} onCancel={() => setEditing(false)} />
          : view.canEdit === false || stale ? null : <Inline><Button appearance="primary" onClick={() => setEditing(true)}>Add to change schedule</Button></Inline>}
      </Stack>
    );
  }

  const mayEdit = view.canEdit !== false;
  const canEdit = mayEdit && !stale;
  return (
    <Stack space="space.200">
      {error ? <Failure error={error} /> : null}
      {notice ? <SectionMessage appearance="information" actions={[<SectionMessageAction key="recheck" onClick={() => load(true)}>Re-check</SectionMessageAction>]}><Text>{notice}</Text></SectionMessage> : null}
      {editing ? <Editor view={view} onSaved={saved} onCancel={() => setEditing(false)} /> : <Verdict view={view} rovo={rovo} links={links} />}
      {!editing && confirmRemove ? (
        <SectionMessage appearance="warning" title="Take this change off the schedule?">
          <Stack space="space.100">
            <Text>Last Path stops checking it. The work item itself is not changed.</Text>
            <Inline space="space.100">
              <LoadingButton appearance="warning" isLoading={busy === 'remove'} onClick={remove}>Remove from schedule</LoadingButton>
              <Button appearance="subtle" isDisabled={busy === 'remove'} onClick={() => setConfirmRemove(false)}>Cancel</Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : null}
      {!editing && !confirmRemove ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {canEdit ? <Button isDisabled={!!busy} onClick={() => setEditing(true)}>Edit window</Button> : null}
          {canEdit ? <Button appearance="subtle" isDisabled={!!busy} onClick={() => setConfirmRemove(true)}>Remove from schedule</Button> : null}
          <LoadingButton appearance="subtle" isLoading={busy === 'check'} onClick={() => load(true)}>Re-check</LoadingButton>
          {checkedAt ? <Text size="small" color="color.text.subtle">{`Checked at ${checkedAt}`}</Text> : null}
        </Inline>
      ) : null}
      {!mayEdit ? <Text size="small" color="color.text.subtle">You can see this change but not edit it.</Text> : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
