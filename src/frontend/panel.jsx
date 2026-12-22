import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, DatePicker, Inline, Label, LinkButton, List, ListItem, LoadingButton, SectionMessage, SectionMessageAction, Select, Stack, Text,
  Textfield, TimePicker, xcss,
} from '@forge/react';
import { batchName, handOverNote, rateNote, riskAmount, riskEstimate, serviceImpacts, acceptSave, replacementEnd, rollingMessage, unclearTitleRange } from './forms';
import { money, call, appLinks, goTo, verdictOf, MODULES, SETUP_PATH } from './api';
import { Changes, Diagrams, Failure, Loading, Rich, Small, useRovo, AskCabPrep } from './parts';
import { StatusLabel } from './statusLabel';
import { range } from '../backend/time.js';

const card = xcss({ padding: 'space.150', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const findingInset = xcss({ backgroundColor: 'elevation.surface', padding: 'space.100', borderRadius: 'radius.medium' });
const smallField = xcss({ maxWidth: '6rem' });
const BASE_DURATIONS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720];
const CUSTOM = 'custom';
const BUFFERS = [0, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480];
const DEFAULT_BUFFER = 'default';
const WORK_MODES = [
  { label: 'All items at once', value: 'all', help: 'All listed items are down together.' },
  { label: 'One item at a time', value: 'rolling', help: 'Each item comes back up before the next one goes down.' },
  { label: 'In batches', value: 'batch', help: 'Each batch comes back up before the next one goes down.' },
];
const BATCH_UNITS = [{ label: 'items', value: 'items' }, { label: '%', value: 'percent' }];
const INTERRUPTION = [
  { label: 'The whole planned time', value: 'whole', help: 'Use the planned start and end as the interruption.' },
  { label: 'Only … minutes', value: 'short', help: 'The interruption can happen at any point in the planned time.' },
];
const fromJira = (view) => view.origin === 'jira' && view.fromFields;
const durLabel = (m) => (m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);
// Every quarter hour of the day: maintenance windows are at night, and the picker's default list is office hours.
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);
const clock = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// One sentence per service repeats the same dates. Several needs in the same hours share one lead.
function spareNotes(paths) {
  const groups = [];
  for (const p of paths) {
    const last = groups.at(-1);
    if (p.lead && last?.[0].lead === p.lead) last.push(p);
    else groups.push([p]);
  }
  return groups.map((rows, i) => rows.length === 1 ? <Box key={i}><Text>{rows[0].text}</Text></Box> : (
    <Stack key={i} space="space.050">
      <Box><Text>{`${rows[0].lead}, these services have no spare:`}</Text></Box>
      <List type="unordered">{rows.map((p) => <ListItem key={p.need}>{`${p.need}.`}</ListItem>)}</List>
    </Stack>
  ));
}

// Affected services describe intent. Keep them separate from the services
// the engine can prove depend on the listed items.
function affectedDetails(view) {
  const services = view.affectedServices || [];
  if (!services.length && !view.affectedServicesOmitted && !view.servicesOnly) return null;
  return (
    <Stack space="space.050">
      {services.length || view.affectedServicesOmitted ? <Text weight="bold">Affected services in Jira</Text> : null}
      {services.map((s, i) => {
        const name = s.name || s.id || 'Unidentified service';
        const match = s.mapId ? `matched to ${s.mapName} (${s.mapId})` : 'no unique match in the service map';
        return <Text key={i}>{name === s.mapName ? `${name} (${s.mapId}) is in the map.` : `${name} (${match}).`}</Text>;
      })}
      {view.affectedServicesOmitted ? <Text size="small">{`See Jira for the remaining affected services (${view.affectedServicesOmitted}).`}</Text> : null}
      {view.servicesOnly && !view.titleHint?.items.length ? <SectionMessage appearance="warning">
        <Text>{view.servicesOnlyWarning}</Text>
        <Text>{view.servicesOnlyFix}</Text>
      </SectionMessage> : null}
    </Stack>
  );
}

const PREVIEW_LABELS = {
  safe: 'Safe', outage: 'Outage', 'no-spare': 'No spare left', freeze: 'In a freeze',
  'planned-outage': 'Planned outage', 'not-checked': 'Not checked', done: 'Done',
};

function previewLine(result) {
  const finding = result.findings?.[0];
  const services = finding?.services?.join(', ');
  const partners = finding?.partners?.join(' + ');
  const verdict = result.verdict === 'outage' && finding?.unfixed ? 'Possible outage' : PREVIEW_LABELS[result.verdict] || 'Not checked';
  const label = result.verdict === 'freeze' ? 'At this time' : 'Service verdict';
  return `${label}: ${verdict}${partners ? ` with ${partners}` : ''}${services ? ` (${services})` : ''}`;
}

function titlePrompt(view, disabled, onUse) {
  const hint = view.titleHint;
  if (!hint) return null;
  const { items, unclear } = hint;
  const canUse = view.canEdit && !view.assets && (!view.sourceHint || (view.sourceHint === 'missing-dates' && !view.pinned));
  const names = items.length < 2 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
  return (
    <SectionMessage appearance="warning">
      <Stack space="space.075">
        {items.length ? <Text>{`The title names ${names}, but the change does not list any item, so Last Path has not checked it.`}</Text> : null}
        {unclear ? <Text>{unclearTitleRange}</Text> : null}
        {items.length && canUse ? <Inline><Button isDisabled={disabled} onClick={onUse}>{items.length === 1 ? `Use ${items[0]}` : `Use these ${items.length} items`}</Button></Inline> : null}
        {items.length && view.assets ? <Text>Add the items in Jira.</Text> : null}
      </Stack>
    </SectionMessage>
  );
}

function Editor({ view: opened, useTitle, onSaved, onCancel }) {
  // A late refresh must not attach a newer Jira or schedule revision (or
  // another time zone) to values typed into the original draft.
  const view = useRef(opened).current;
  const d = view.defaults || { date: '', time: '01:00', durationMin: 60 };
  const [date, setDate] = useState(d.date);
  const [time, setTime] = useState(d.time);
  const [dur, setDur] = useState(d.durationMin);
  const [replaceEnd, setReplaceEnd] = useState(false);
  const keepEnd = view.fixedEnd && !replaceEnd;
  const [useCustom, setUseCustom] = useState(!BASE_DURATIONS.includes(d.durationMin));
  // Read the minutes directly from the field when checking or saving, so fast typing cannot drop keys.
  const custom = useRef(String(d.durationMin));
  const [previewMinutes, setPreviewMinutes] = useState(d.durationMin);
  const newEnd = replaceEnd && replacementEnd(date, time, useCustom ? previewMinutes : dur, view.tz);
  const jira = fromJira(view);
  const fixedWindow = view.pinned && view.tracked;
  const known = new Set(view.cis.map((c) => c.id));
  const initial = view.servicesOnly ? [] : (view.change && view.change.cis) || view.initialCis || [];
  const [cis, setCis] = useState(useTitle ? view.titleHint.items : jira ? initial.filter((id) => known.has(id)) : initial);
  const [rolling, setRolling] = useState(view.manualRolling ?? !!view.rolling);
  const labels = jira && view.workLabels;
  const [mode, setMode] = useState(labels?.mode || 'all');
  const batchSize = useRef(String(labels?.batchSize ?? 2));
  const [batchUnit, setBatchUnit] = useState(labels?.batchUnit || 'items');
  const [interruption, setInterruption] = useState(labels?.downtimeMin ? 'short' : 'whole');
  const downtime = useRef(String(labels?.downtimeMin ?? ''));
  const [pinned, setPinned] = useState(!!labels?.pinned);
  const [buffer, setBuffer] = useState(view.bufferOverride == null ? DEFAULT_BUFFER : view.bufferOverride);
  const [err, setErr] = useState(null);
  const [offsets, setOffsets] = useState([]);
  const [pickedOffset, setPickedOffset] = useState(null);
  const [pending, setPending] = useState(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [preview, setPreview] = useState(null);
  const active = useRef(null);
  const draftRevision = useRef(0);
  const saving = pending === 'save';
  const unknown = (jira ? initial : cis).filter((id) => !known.has(id));
  const options = [
    ...view.cis.map((c) => ({ label: (c.label || c.id).replace(/ · (.*)$/, ' ($1)'), value: c.id })),
    ...(jira ? [] : unknown).map((id) => ({ label: `${id} (remove it)`, value: id })),
  ];
  const durations = [...BASE_DURATIONS.map((m) => ({ label: durLabel(m), value: m })), { label: 'Other…', value: CUSTOM }];
  const siteBuffer = view.defaultBufferMin == null ? 30 : view.defaultBufferMin;
  const buffers = [{ label: `Site default (${siteBuffer} min)`, value: DEFAULT_BUFFER }, ...[...new Set([...BUFFERS, siteBuffer, view.bufferOverride])].filter(Number.isInteger).sort((a, b) => a - b).map((m) => ({ label: m ? durLabel(m) : 'None', value: m }))];

  const selectedMode = WORK_MODES.find((o) => o.value === mode);
  const selectedInterruption = INTERRUPTION.find((o) => o.value === interruption);
  const changeDraft = (update) => {
    draftRevision.current += 1;
    setPreview(null);
    setErr(null);
    setOffsets((previous) => previous.length ? [] : previous);
    update();
  };

  const draft = (chosenOffset) => {
    const minutes = useCustom ? Number(custom.current) : dur;
    if (!date || !time) throw new Error('Pick a date and a start time.');
    if (!keepEnd && !(view.tracked && minutes === d.durationMin) && (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)) {
      throw new Error('The duration must be a whole number of minutes from 5 to 10,080 (7 days).');
    }
    if (!cis.length && !(jira && !initial.some((id) => known.has(id)))) throw new Error('Pick at least one configuration item.');
    if (!jira && unknown.length) throw new Error(`Remove or replace the items that are not in the map: ${unknown.join(', ')}.`);
    const batch = Number(batchSize.current);
    const realMinutes = Number(downtime.current);
    if (labels && mode === 'batch' && (!Number.isSafeInteger(batch) || batch < 1 || (batchUnit === 'percent' && batch > 100))) {
      throw new Error(batchUnit === 'percent' ? 'Enter a whole percentage from 1 to 100.' : 'Enter a positive whole number of items.');
    }
    if (labels && interruption === 'short' && (!Number.isSafeInteger(realMinutes) || realMinutes < 1)) {
      throw new Error('Enter the interruption as a positive whole number of minutes.');
    }
    // The saved offset only applies while the date and time are unchanged; a repeated local time needs a chosen one.
    const keep = d.offset && date === d.date && time === d.time ? d.offset : null;
    const offset = chosenOffset || pickedOffset || keep;
    return {
      date, time, durationMin: minutes, replaceEnd, cis, rolling, jiraVersion: view.jiraVersion,
      tz: view.tz, changeVersion: view.changeVersion,
      bufferMin: buffer === DEFAULT_BUFFER ? null : buffer, ...(offset ? { offset } : {}),
      ...(labels ? { workLabels: {
        mode, ...(mode === 'batch' ? { batchSize: batch, batchUnit } : {}),
        downtimeMin: interruption === 'short' ? realMinutes : null,
        ...(view.searchPinned ? {} : { pinned }),
      } } : {}),
    };
  };

  const submit = async (action, chosenOffset) => {
    if (active.current || unconfirmed) return;
    setErr(null);
    setOffsets([]);
    if (action === 'check') setPreview(null);
    if (chosenOffset) setPickedOffset(chosenOffset);
    const revision = draftRevision.current;
    try {
      const payload = draft(chosenOffset);
      active.current = action;
      setPending(action);
      if (action === 'check') {
        const result = await call('whatIf', payload);
        if (draftRevision.current === revision) setPreview(result);
      } else {
        const result = await call('saveChange', payload);
        if (result.unconfirmed) setUnconfirmed(true);
        acceptSave(result, onSaved, setErr);
      }
    } catch (e) {
      if (action === 'check' && draftRevision.current !== revision) return;
      setErr(e.message);
      const found = /happens twice|occurs twice/.test(e.message) ? (e.message.match(/[+-]\d{2}:\d{2}/g) || []) : [];
      setOffsets([...new Set(found)].map((offset) => ({ offset, action })));
    } finally {
      active.current = null;
      setPending(null);
    }
  };

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        {jira ? <Small>{`From Jira: ${[jira.start, jira.end, jira.ci].filter(Boolean).join(', ')}. Rollback time stays in Last Path.`}</Small> : null}
        {d.hint ? <Text>{d.hint}</Text> : null}
        {unknown.length ? <SectionMessage appearance="warning"><Text>{jira ? `Items outside the map stay in Jira (${unknown.join(', ')}).` : `Not in the current service map: ${unknown.join(', ')}. Remove ${unknown.length === 1 ? 'it' : 'them'} below and pick the right items before saving.`}</Text></SectionMessage> : null}
        {fixedWindow ? <Box><Text>{view.change.when}</Text></Box> : (
          <Stack space="space.150">
            <Stack space="space.050">
              <Label labelFor="lp-date">{`Date (${view.tz || view.zone})`}</Label>
              <DatePicker placeholder="Choose a date" id="lp-date" value={date} isDisabled={saving} onChange={(v) => changeDraft(() => { setPickedOffset(null); setDate(v); })} />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="lp-time">Start</Label>
              <TimePicker timeFormat="HH:mm" placeholder="HH:MM" id="lp-time" value={time} isDisabled={saving} onChange={(v) => changeDraft(() => { setPickedOffset(null); setTime(v); })} times={TIMES} timeIsEditable />
            </Stack>
          </Stack>
        )}
        {view.fixedEnd ? (
          <Stack space="space.050">
            <Text>{`Planned end in Jira: ${view.fixedEnd}`}</Text>
            <Checkbox label="Replace the planned end" isChecked={replaceEnd} isDisabled={saving} onChange={() => changeDraft(() => setReplaceEnd(!replaceEnd))} />
          </Stack>
        ) : null}
        {!fixedWindow && !keepEnd ? (
          <Stack space="space.050">
            <Label labelFor="lp-dur">Duration</Label>
            <Select
              id="lp-dur"
              options={durations}
              isDisabled={saving}
              value={useCustom ? durations[durations.length - 1] : durations.find((x) => x.value === dur)}
              onChange={(o) => changeDraft(() => {
                if (o.value === CUSTOM) { custom.current = String(dur); setPreviewMinutes(dur); setUseCustom(true); }
                else { setUseCustom(false); setDur(o.value); }
              })}
            />
          </Stack>
        ) : null}
        {!fixedWindow && !keepEnd && useCustom ? (
          <Stack space="space.050">
            <Label labelFor="lp-min">{view.tracked && d.durationMin < 5 ? 'Minutes (keep the exact time or enter 5 to 10,080)' : 'Minutes (5 to 10,080)'}</Label>
            <Textfield id="lp-min" type="number" min={view.tracked ? Math.min(5, d.durationMin) : 5} max={10080} defaultValue={custom.current} isDisabled={saving} onChange={(e) => changeDraft(() => {
              custom.current = e.target.value;
              if (replaceEnd) setPreviewMinutes(Number(custom.current));
            })} />
          </Stack>
        ) : null}
        {newEnd ? <Text>{`New planned end: ${newEnd}`}</Text> : null}
        <Stack space="space.050">
          {view.assets ? (
            <Box><Text>Items come from the Assets field. Edit them in Jira.</Text>{initial.length ? <Text>{initial.join(', ')}</Text> : null}</Box>
          ) : (
            <Stack space="space.050">
              <Label labelFor="lp-cis">Configuration items this change takes down</Label>
              <Select id="lp-cis" isMulti options={options} value={options.filter((o) => cis.includes(o.value))} isDisabled={saving}
                onChange={(v) => changeDraft(() => setCis((v || []).map((o) => o.value)))} placeholder="Choose items" />
            </Stack>
          )}
        </Stack>
        {labels ? (
          <Stack space="space.150">
            <Stack space="space.050">
              <Label labelFor="lp-work-mode">How is the work done?</Label>
              <Select id="lp-work-mode" options={WORK_MODES} value={selectedMode} isDisabled={saving} onChange={(o) => changeDraft(() => setMode(o.value))} />
              {mode === 'batch' ? (
                <Inline space="space.100" alignBlock="end" shouldWrap>
                  <Box xcss={smallField}>
                    <Label labelFor="lp-batch-size">Batch size</Label>
                    <Textfield id="lp-batch-size" type="number" min={1} max={batchUnit === 'percent' ? 100 : undefined} defaultValue={batchSize.current} isDisabled={saving}
                      onChange={(e) => changeDraft(() => { batchSize.current = e.target.value; })} />
                  </Box>
                  <Box>
                    <Label labelFor="lp-batch-unit">Items or %</Label>
                    <Select id="lp-batch-unit" options={BATCH_UNITS} value={BATCH_UNITS.find((o) => o.value === batchUnit)} isDisabled={saving}
                      onChange={(o) => changeDraft(() => setBatchUnit(o.value))} />
                  </Box>
                </Inline>
              ) : null}
              <Small>{selectedMode.help}</Small>
            </Stack>
            <Stack space="space.050">
              <Label labelFor="lp-downtime-mode">Real interruption</Label>
              <Select id="lp-downtime-mode" options={INTERRUPTION} value={selectedInterruption} isDisabled={saving}
                onChange={(o) => changeDraft(() => setInterruption(o.value))} />
              {interruption === 'short' ? (
                <Box xcss={smallField}>
                  <Label labelFor="lp-downtime-min">Minutes</Label>
                  <Textfield id="lp-downtime-min" type="number" min={1} defaultValue={downtime.current} isDisabled={saving}
                    onChange={(e) => changeDraft(() => { downtime.current = e.target.value; })} />
                </Box>
              ) : null}
              <Small>{selectedInterruption.help}</Small>
            </Stack>
            <Stack space="space.050">
              {view.searchPinned ? <Text size="small">This change matches the keep-in-place search.</Text> : (
                <Stack space="space.050">
                  <Checkbox label="Keep this change in place" isChecked={pinned} isDisabled={saving} onChange={() => changeDraft(() => setPinned(!pinned))} />
                  <Small>Last Path will keep the planned time when it looks for moves.</Small>
                </Stack>
              )}
            </Stack>
          </Stack>
        ) : jira ? <Small>Re-check to load the Jira work settings.</Small>
          : view.batchSize ? <Text>{batchName(view).split(' · Using ')[0]}</Text>
            : <Checkbox label="Rolling: one item at a time" isChecked={rolling} isDisabled={saving} onChange={() => changeDraft(() => setRolling(!rolling))} />}
        <Stack space="space.050">
          <Label labelFor="lp-buffer">Rollback time after the work</Label>
          <Select id="lp-buffer" options={buffers} value={buffers.find((o) => o.value === buffer) || buffers[0]} isDisabled={saving}
            onChange={(o) => changeDraft(() => setBuffer(o.value))} />
          <Small>The items can stay down during this time if you need to undo the change.</Small>
        </Stack>
        {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
        {offsets.length ? (
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text size="small">That clock time happens twice. Which one?</Text>
            {offsets.map(({ offset, action }) => <Button key={offset} onClick={() => submit(action, offset)}>{`UTC${offset}`}</Button>)}
          </Inline>
        ) : null}
        {preview ? (
          <SectionMessage appearance={preview.verdict === 'safe' && !preview.warnings?.length ? 'success' : 'warning'}>
            <Stack space="space.050">
              <Rich weight="bold">{previewLine(preview)}</Rich>
              {preview.outsideWindow ? <Rich weight="bold">Outside your maintenance windows</Rich> : null}
              {(preview.warnings || []).map((message) => <Rich key={message}>{message}</Rich>)}
            </Stack>
          </SectionMessage>
        ) : null}
        <Inline space="space.100" shouldWrap>
          <LoadingButton isLoading={pending === 'check'} isDisabled={!!pending || unconfirmed} onClick={() => submit('check')}>Check first</LoadingButton>
          <LoadingButton appearance="primary" isLoading={saving} isDisabled={!!pending || unconfirmed} onClick={() => submit('save')}>Save</LoadingButton>
          {onCancel ? <Button appearance="subtle" isDisabled={saving} onClick={onCancel}>Cancel</Button> : null}
        </Inline>
      </Stack>
    </Box>
  );
}

const others = (ev, key) => ev.changes.filter((x) => x.key !== key);
const names = (list) => list.map((x) => x.key || x.summary || 'a work item you cannot see').join(' + ');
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
const goesDown = (c) => c.unfixed
  ? `${c.services.map((s) => s.name).join(' + ')} can go down`
  : c.rollingAlternatives
  ? `${c.services.map((s) => s.name).join(', ')} can go down in different rolling phases`
  : `${c.services.map((s) => s.name).join(' + ')} ${c.services.length > 1 ? 'go' : 'goes'} down`;
// Per service, the combinations that are enough (anonymous participants stay anonymous).
const AltLines = ({ c }) => withCause(c).filter((s) => s.alternatives.length > 1 || perServiceDiffers(c)).map((s) => (
  <Text key={`alt-${s.id || s.name}`} size="small" color="color.text.subtle">{s.alternatives.length > 1
    ? `For ${s.name}, any one of these is enough: ${s.alternatives.map((a) => a.join(' + ')).join(', or ')}.`
    : `For ${s.name}: ${s.alternatives[0].join(' + ')}.`}</Text>
));

function BoardLink({ links, children }) {
  const [error, setError] = useState(null);
  if (links?.board) return <LinkButton appearance="subtle" href={links.board}>{children}</LinkButton>;
  return (
    <Stack space="space.050">
      <Button appearance="subtle" onClick={() => goTo(MODULES.board, setError)}>{children}</Button>
      {error ? <Small>{error}</Small> : null}
    </Stack>
  );
}

const eventTime = (event) => (event.when || '').replace(/^Possible overlap\s*·\s*/i, '');
const batchSummary = (change) => batchName(change).split(' · Using ')[0];
const partnersForDisplay = (event, key) => others(event, key).map((change) => ({
  ...change, batchText: batchSummary(change),
  labelWarning: change.labelWarning ? 'Check how this change is done in Jira.' : undefined,
}));
const slotLabel = (slot, tz) => {
  const instants = [Date.parse(slot.start), Date.parse(slot.end)];
  const [from, to] = range(...instants, tz).split(' – ').map((label, i) => {
    // A neighbour may release its path between minutes. Show the same exact instant that Move it sends.
    const seconds = new Date(instants[i]).toISOString().slice(16, -1).replace(/\.000$/, '');
    return seconds === ':00' ? label : label.replace(/\d{2}:\d{2}/, (clock) => clock + seconds);
  });
  return `${from} – ${from.includes(' UTC') ? to : to.replace(/ UTC[+-]\d{2}:\d{2}$/, '')}`;
};
const diagramsForFinding = ({ diagrams, unfixed }) => unfixed
  ? diagrams.map((diagram) => ({ ...diagram, scenario: true, at: undefined })) : diagrams;

const warningFor = (view) => view.warning ? <SectionMessage appearance="warning"><Text>{view.warning}</Text></SectionMessage> : null;

function Verdict({ view, rovo, links, canMove = view.canMove, disabled = false, actions, contextNotes, onMoved }) {
  const ch = view.change || { cis: [] };
  const v = verdictOf(view.status);
  const collisions = view.collisions || [];
  const exposures = view.exposures || [];
  const planned = view.alone || [];
  const om = view.omitted || {};
  const omittedN = (om.collisions || 0) + (om.exposures || 0) + (om.alone || 0);
  const risky = !!(collisions.length || exposures.length || om.collisions || om.exposures || ['red', 'amber', 'freeze'].includes(view.status));
  const alone = view.aloneVerdict || {};
  const [suggestions, setSuggestions] = useState(null);
  const [selected, setSelected] = useState(null);
  const [pending, setPending] = useState(null);
  const [problem, setProblem] = useState(null);
  const active = useRef(false);
  const offerMove = canMove && risky && !view.pinned && !ch.past && !ch.started && view.status !== 'done';
  const report = suggestions?.view === view ? suggestions.result : null;
  const choice = offerMove && report ? selected : null;
  const busy = disabled || !!pending;

  const find = async () => {
    if (!offerMove || disabled || active.current) return;
    active.current = true;
    setPending('find');
    setSuggestions(null);
    setSelected(null);
    setProblem(null);
    try { setSuggestions({ view, result: await call('safeStarts') }); }
    catch (e) { setProblem({ view, message: e.message }); }
    finally { active.current = false; setPending(null); }
  };
  const move = async () => {
    if (!choice || disabled || active.current) return;
    active.current = true;
    setPending('move');
    setProblem(null);
    try {
      const receipt = await call('moveToSafeStart', { start: choice.start, end: choice.end });
      setSelected(null);
      setSuggestions(null);
      onMoved(receipt);
    } catch (e) {
      setSelected(null);
      setSuggestions(null);
      setProblem({ view, message: e.message });
    } finally { active.current = false; setPending(null); }
  };

  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="baseline" shouldWrap>
        <StatusLabel appearance={v.appearance}>{v.text}</StatusLabel>
        <Text>{`${ch.when || ''}${ch.past ? ' (already happened)' : ''}`}</Text>
      </Inline>
      {contextNotes}
      {warningFor(view)}
      {collisions.some((c) => !c.coveredByPlanned && c.costAtRisk > 0)
        ? <Small>Cost estimates include any overlapping rollback time.</Small> : null}
      {collisions.map((c) => (
        <SectionMessage key={c.id} appearance={c.coveredByPlanned ? 'warning' : 'error'} title={`${c.coveredByPlanned ? 'During planned downtime, together' : 'Together'} ${partnersTitle(c, view.key)}: ${goesDown(c)}`}>
          <Stack space="space.100">
            {c.unfixed ? <StatusLabel appearance="moved">Exact times not set</StatusLabel> : null}
            <Changes list={partnersForDisplay(c, view.key)} />
            <AltLines c={c} />
            {eventTime(c) ? <Box><Text>{eventTime(c)}</Text></Box> : null}
            {c.unfixed ? <Box><Text>{serviceImpacts(c.services).replaceAll(' · ', '. ')}</Text></Box> : null}
            {!c.coveredByPlanned && c.costAtRisk != null ? <Box><Text>{`${c.unfixed
              ? riskEstimate(c, money) : `${riskAmount(c, money, 'About ')} at risk${rateNote(c)}, using illustrative service rates`}.`}</Text></Box> : null}
            {c.downtimeText ? <Box><Text>{c.downtimeText}</Text></Box> : null}
            {c.rollingFallback ? <Box><Text color="color.text.warning">{rollingMessage(c)}</Text></Box> : null}
            {!c.unfixed ? <Text>{c.rollingCuts || (c.lastPath?.length
              ? `Too little is left running while ${new Intl.ListFormat('en').format(c.lastPath)} ${c.lastPath.length === 1 ? 'is' : 'are'} down.`
              : 'This change may contribute to the outage. Last Path could not confirm which combination is enough.')}</Text> : null}
            {c.diagrams?.length ? <Box xcss={findingInset}><Diagrams list={diagramsForFinding(c)} compact /></Box> : null}
          </Stack>
        </SectionMessage>
      ))}
      {exposures.map((e) => (
        <SectionMessage key={e.id} appearance="warning" title={`Together ${partnersTitle(e, view.key)}: ${e.services.map((s) => s.name).join(', ')} ${e.unfixed ? 'can lose all spare paths' : 'left with no spare'}`}>
          <Stack space="space.100">
            {e.unfixed ? <StatusLabel appearance="moved">Exact times not set</StatusLabel> : null}
            <Changes list={partnersForDisplay(e, view.key)} />
            {eventTime(e) ? <Text>{eventTime(e)}</Text> : null}
            {e.downtimeText ? <Text>{e.downtimeText}</Text> : null}
            {e.rollingFallback ? <Box><Text color="color.text.warning">{rollingMessage(e)}</Text></Box> : null}
            {e.unfixed ? <Text>The service can go down if its last working path fails.</Text> : null}
            {!e.unfixed && (e.phaseText || e.singlePoints?.length) ? <Text>{e.phaseText || `The service depends on ${e.singlePoints.join(', ')} to stay up.`}</Text> : null}
            {e.diagrams?.length ? <Box xcss={findingInset}><Diagrams list={diagramsForFinding(e)} compact /></Box> : null}
          </Stack>
        </SectionMessage>
      ))}
      {planned.map((p) => (
        <SectionMessage key={p.id} appearance="information" title={`Planned outage: ${goesDown(p)}`}>
          <Stack space="space.100">
            {p.unfixed ? <StatusLabel appearance="moved">Exact times not set</StatusLabel> : null}
            {eventTime(p) ? <Text>{eventTime(p)}</Text> : null}
            {p.diagrams?.length ? <Box xcss={findingInset}><Diagrams list={diagramsForFinding(p)} compact /></Box> : null}
          </Stack>
        </SectionMessage>
      ))}
      {omittedN ? <Small>{`See the change board for ${omittedN} more ${omittedN === 1 ? 'finding' : 'findings'}.`}</Small> : null}
      {offerMove && !choice ? (
        <Inline><LoadingButton appearance="primary" isLoading={pending === 'find'} isDisabled={busy} onClick={find}>Find a safe time</LoadingButton></Inline>
      ) : null}
      {report && offerMove && !choice ? (
        <Stack space="space.100">
          {report.starts.slice(0, 3).map((slot) => (
            <Box key={slot.start} xcss={findingInset}>
              <Inline alignBlock="center" space="space.100" spread="space-between" shouldWrap>
                <Stack space="space.025">
                  <Text>{`${slotLabel(slot, report.tz)} · ${slot.window}`}</Text>
                  {slot.startsAsEnds ? <Small>{handOverNote(slot.startsAsEnds, slot.start)}</Small> : null}
                  {slot.sameItem ? <Small>Another change already works on the same item then. Agree it with its owner.</Small> : null}
                </Stack>
                <Button isDisabled={busy} onClick={() => setSelected(slot)}>Use this time</Button>
              </Inline>
            </Box>
          ))}
          {!report.starts.length && !report.warning ? <Text>No safe time found in the upcoming maintenance windows.</Text> : null}
          {report.warning ? <Text size="small">{report.warning}</Text> : null}
        </Stack>
      ) : null}
      {choice ? (
        <SectionMessage appearance="information">
          <Stack space="space.100">
            <Text>{`Move ${view.key} to ${slotLabel(choice, report.tz)}? ${view.origin === 'manual' ? 'Its planned time changes in Last Path, and the work item gets a comment.' : 'Planned start and end change in Jira.'}`}</Text>
            <Inline space="space.100">
              <LoadingButton appearance="primary" isLoading={pending === 'move'} isDisabled={busy} onClick={move}>Move it</LoadingButton>
              <Button appearance="subtle" isDisabled={busy} onClick={() => setSelected(null)}>Cancel</Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : null}
      {problem?.view === view ? <SectionMessage appearance="error"><Text>{problem.message}</Text></SectionMessage> : null}
      {risky ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <BoardLink links={links}>See the whole night on the board</BoardLink>
          <AskCabPrep enabled={rovo && !busy && !choice} appearance="default" prompt={`Explain the risks for ${view.key} and check other times inside its maintenance windows.`} />
        </Inline>
      ) : null}
      {actions?.(busy || !!choice)}
      {alone.completed ? <Rich>On its own: this change has already happened and its rollback time has passed.</Rich> : null}
      {!alone.completed && alone.safe ? view.warning || view.status === 'freeze'
        ? <Rich>On its own, this change leaves every affected service with a working path.</Rich>
        : <Rich>On its own: <Text as="strong">safe</Text>. Every affected service keeps a working path.</Rich> : null}
      {!alone.completed && alone.services?.length ? <Rich>On its own: <Text as="strong">{view.rolling && alone.services.length > 1
        ? `can take down ${alone.services.join(', ')} depending on the batch`
        : `takes ${alone.services.join(', ')} down`}</Text> (a planned outage).</Rich> : null}
      {!view.servicesOnly && !view.titleHint?.items.length && !ch.unlinkedCis?.length && !alone.completed && !alone.safe && alone.unchecked && !alone.services?.length ? <Rich>On its own: <Text as="strong">not checked</Text>, because part of it is outside the service map. Search again in “Configuration items this change takes down.”</Rich> : null}
      {(view.sameItem || []).map((line) => <Rich key={line}>{line}</Rich>)}
      {spareNotes(view.lastPaths || [])}
      {(view.toConfirm || []).map((line) => <Rich key={line}>{line}</Rich>)}
      {view.lastPathsOmitted ? <Text size="small">{`See the change board for ${view.lastPathsOmitted} more no-spare ${view.lastPathsOmitted === 1 ? 'note' : 'notes'}.`}</Text> : null}
      {!view.servicesOnly && !view.titleHint?.items.length ? (
        <Stack space="space.050">
          <Rich>{ch.cis.length ? 'Takes down ' : ''}<Text as="strong">{ch.cis.join(', ') || 'No items listed'}</Text>{ch.cis.length ? '.' : ''}</Rich>
          {view.servicesTouched?.length ? <Rich>{`Services that depend on these items: ${view.servicesTouched.join(', ')}.`}</Rich> : null}
          {batchSummary(view) ? <Rich>{batchSummary(view)}</Rich> : null}
        </Stack>
      ) : null}
      {view.downtimeMin ? <Rich>{`The interruption lasts ${view.downtimeMin} minutes. It can happen at any point in the planned time.`}</Rich> : null}
      {view.bufferMin != null ? <Rich>{`Rollback time: ${view.bufferMin ? durLabel(view.bufferMin) : 'none'}.`}</Rich> : null}
      {!view.servicesOnly && !view.titleHint?.items.length && ch.unknownCis?.length ? (
        <SectionMessage appearance="warning" title="Not checked">
          <Text>{`Not in the current service map, so Last Path cannot check ${ch.unknownCis.length === 1 ? 'it' : 'them'}: ${ch.unknownCis.join(', ')}.`}</Text>
        </SectionMessage>
      ) : null}
      {view.labelWarning ? <Text color="color.text.warning">Check how this change is done and how long it interrupts the service.</Text> : null}
      {view.visibilityFailed ? <Small>Jira could not confirm which other work items you can see, so they are not named.</Small> : null}
      {affectedDetails(view)}
      {view.assets && !view.titleHint?.items.length ? <Text>Items come from the Assets field. Edit them in Jira.</Text> : null}
      {fromJira(view) ? <Small>{`From Jira: ${[view.fromFields.start, view.fromFields.end, view.fromFields.ci].filter(Boolean).join(', ')}.`}</Small> : null}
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
  const afterWrite = (r, done, extra) => {
    const message = [done, extra].filter(Boolean).join(' ');
    if (r && r.viewError) {
      setNotice(`${message} Re-check to see the latest verdict.`);
      setStale(true);
    } else {
      setNotice(message); setStale(false);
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
  const saved = (r) => {
    request.current += 1;
    afterWrite(r, r.jiraDatesUpdated ? 'Saved. Planned start and end updated in Jira.' : r.jiraUpdated ? 'Saved. Jira updated.' : 'Saved.');
    setEditing(false);
  };
  const moved = (r) => {
    request.current += 1;
    afterWrite(r.viewError ? r : r.view, r.jiraUpdated === false ? 'Moved. The board now uses the new time.' : 'Moved. Jira updated.', r.warning);
  };
  const cancelEdit = () => { setEditing(false); load(true); };

  if (!view && error) return <Failure error={error} onRetry={() => { setError(null); load(true); }} />;
  if (!view) return <Loading text="Checking this change…" />;
  const pin = view.pinned ? <Box><Text weight="bold">{view.searchPinned ? 'This change matches the keep-in-place search.' : 'This change is kept in place.'}</Text></Box> : null;
  const sourceWarning = view.sourceWarning ? <SectionMessage appearance="warning"><Text>{view.sourceWarning}</Text></SectionMessage> : null;
  const titleHelp = editing ? null : titlePrompt(view, !!busy || stale, () => setEditing('title'));

  if (view.isCabPack) {
    return (
      <Stack space="space.150">
        <Text>This is a CAB pack prepared by Last Path: the agenda for the change advisory board, linked to the changes it covers.</Text>
        <Inline><BoardLink links={links}>Open the change board</BoardLink></Inline>
      </Stack>
    );
  }

  if (!view.tracked) {
    if (!view.cis.length) return <Stack space="space.100">{affectedDetails(view)}<Text>{`Last Path has no service map yet. A Jira administrator can load the demo in ${SETUP_PATH}.`}</Text></Stack>;
    return (
      <Stack space="space.150">
        {pin}
        {warningFor(view)}
        {affectedDetails(view)}
        {sourceWarning}
        {titleHelp}
        {view.sourceHint === 'missing-dates' ? <SectionMessage appearance="information"><Text>{view.pinned
          ? 'Complete the missing planned dates in Jira to include this change.'
          : view.fixedEnd
          ? `Add the missing start. The planned end in Jira is ${view.fixedEnd}.`
          : 'This change matches the Jira search. Save here to fill in the missing dates in Jira.'}</Text></SectionMessage> : null}
        {view.sourceHint === 'declined' ? <Text>This change was cancelled or turned down.</Text> : null}
        {view.sourceHint === 'badDates' ? <Text>Check the planned dates in Jira. The end must follow the start.</Text> : null}
        {view.sourceHint === 'past' ? <Text>This change ended more than 14 days ago.</Text> : null}
        {view.sourceHint === 'overCap' ? <Text>The schedule is full. Ask an administrator to narrow the search.</Text> : null}
        {view.sourceHint === 'not-in-jql' ? <Small>Last Path reads changes from a Jira search set in setup, and this work item is not in it. You can still add it by hand.</Small> : null}
        {!view.sourceHint && !view.sourceWarning ? <Text>This work item is not in the change schedule. Add its planned window and the configuration items it takes down, and Last Path checks it against every other change and every service&apos;s redundancy.</Text> : null}
        {error ? <Failure error={error} /> : null}
        {notice ? <SectionMessage appearance="information" actions={[<SectionMessageAction key="recheck" onClick={() => load(true)}>Re-check</SectionMessageAction>]}><Text>{notice}</Text></SectionMessage> : null}
        {view.canEdit === false ? <Small>You cannot edit this work item, so you cannot add it to the schedule.</Small> : null}
        {editing ? <Editor view={view} useTitle={editing === 'title'} onSaved={saved} onCancel={cancelEdit} />
          : view.canEdit === false || stale || (view.pinned && view.sourceHint === 'missing-dates') || (view.sourceHint && !['not-in-jql', 'missing-dates'].includes(view.sourceHint)) ? null : <Inline><Button appearance="primary" isDisabled={!!busy} onClick={() => setEditing(true)}>Add to change schedule</Button></Inline>}
        {!editing ? <Inline><LoadingButton isLoading={busy === 'check'} onClick={() => load(true)}>Re-check</LoadingButton></Inline> : null}
      </Stack>
    );
  }

  const mayEdit = view.canEdit !== false;
  const canEdit = mayEdit && !stale;
  const contextNotes = pin || sourceWarning || titleHelp || !mayEdit ? (
    <Stack space="space.075">
      {pin}
      {sourceWarning}
      {titleHelp}
      {!mayEdit ? <Text size="small" color="color.text.subtle">{view.teamPaused
        ? 'Editing your team’s changes resumes when the demo is removed.'
        : 'You can see this change but not edit it.'}</Text> : null}
    </Stack>
  ) : null;
  const actions = (disabled) => (
    <Stack space="space.100">
      {error ? <Failure error={error} /> : null}
      {notice ? <SectionMessage appearance={stale ? 'information' : 'success'}><Text>{notice}</Text></SectionMessage> : null}
      {confirmRemove ? (
        <SectionMessage appearance="warning" title="Take this change off the schedule?">
          <Stack space="space.100">
            <Text>Last Path stops checking it. The work item itself is not changed.</Text>
            <Inline space="space.100">
              <LoadingButton appearance="warning" isLoading={busy === 'remove'} onClick={remove}>Remove from schedule</LoadingButton>
              <Button appearance="subtle" isDisabled={busy === 'remove'} onClick={() => setConfirmRemove(false)}>Cancel</Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {canEdit ? <Button isDisabled={disabled} onClick={() => setEditing(true)}>{view.pinned && view.assets
            ? view.workLabels ? 'Edit work settings and rollback time' : 'Edit rollback time'
            : view.pinned ? 'Edit items and rollback time' : 'Edit planned time'}</Button> : null}
          {canEdit && !fromJira(view) ? <Button appearance="subtle" isDisabled={disabled} onClick={() => setConfirmRemove(true)}>Remove from schedule</Button> : null}
          <LoadingButton appearance="subtle" isLoading={busy === 'check'} isDisabled={disabled} onClick={() => load(true)}>Re-check</LoadingButton>
          {checkedAt ? <Small>{`Checked at ${checkedAt}`}</Small> : null}
        </Inline>
      )}
    </Stack>
  );
  if (!editing) return <Verdict view={view} rovo={rovo} links={links} canMove={canEdit && !!view.canMove && !confirmRemove} disabled={!!busy} actions={actions} contextNotes={contextNotes} onMoved={moved} />;
  return (
    <Stack space="space.150">
      {contextNotes}
      {warningFor(view)}
      <Editor view={view} useTitle={editing === 'title'} onSaved={saved} onCancel={cancelEdit} />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
