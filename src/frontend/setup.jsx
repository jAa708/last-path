import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, DynamicTable, Heading, Icon, Inline, Label, LinkButton, List, ListItem, LoadingButton, Lozenge,
  SectionMessage, Select, Stack, Text, TextArea, xcss,
} from '@forge/react';
import { showFlag } from '@forge/bridge';
import { call, appLinks, goTo, money, plural, MODULES } from './api';
import { Failure, Loading, Rich } from './parts';
import { BufferSetting, ChangeSource, Steps, WindowsEditor } from './connect';
import { initialZone, reloadEditors, zoneOptions } from './forms';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const hero = xcss({
  padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised',
  borderLeftStyle: 'solid', borderLeftWidth: '4px', borderLeftColor: 'color.border.brand',
});
const prose = xcss({ maxWidth: '980px' });
const TYPE = { software: 'software', service_desk: 'service management', business: 'business' };
const MAX_BYTES = 450 * 1024; // the platform refuses requests over 500 KB; leave room for the rest of the call
const bytes = (s) => {
  try { return new TextEncoder().encode(s).length; } catch (e) { return unescape(encodeURIComponent(s)).length; }
};

const Small = ({ children }) => <Text size="small" color="color.text.subtle">{children}</Text>;
const Note = ({ m }) => (m ? <SectionMessage appearance={m.tone || 'success'}><Text>{m.text}</Text></SectionMessage> : null);

// Bring your own service map: paste a CSV or JSON export, preview what was read, accept suggested redundancy groups,
// then replace the map. Every verdict is recomputed.
function MapImport({ onReplaced, demoMap, locked, onBusy, tz }) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(null);
  const [previewText, setPreviewText] = useState(null);
  const [accept, setAccept] = useState([]);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);
  const [orphansOk, setOrphansOk] = useState(false);
  const run = async (key, fn) => {
    if (busy || locked) return;
    setBusy(key); onBusy(true); setErr(null);
    try { await fn(); } catch (e) { setErr(e.message); }
    setBusy(null); onBusy(false);
  };
  const sample = (kind) => run(kind, async () => { const r = await call('sampleCsv', { kind }); setText(r.text); setPreview(null); setDone(null); });
  const payloadBytes = (t) => bytes(JSON.stringify({ text: t, accept }));
  const tooBig = text && payloadBytes(text) > MAX_BYTES;
  const check = () => run('preview', async () => {
    if (tooBig) throw new Error(`This text is ${Math.round(payloadBytes(text) / 1024)} KB; the most Last Path can receive at once is ${Math.round(MAX_BYTES / 1024)} KB. Remove comment lines and unused columns. Each import replaces the whole map, so it has to fit in one.`);
    const sent = text;
    const r = await call('importPreview', { text: sent });
    setPreview(r); setPreviewText(sent); setAccept([]); setDone(null); setOrphansOk(false);
  });
  const replace = (force) => run('replace', async () => {
    let r;
    try {
      r = await call('importApply', { text: previewText, previewHash: preview.previewHash, accept, force: !!force, tz });
    } catch (e) {
      setPreview(null); setPreviewText(null); // the schedule or the map changed since the preview: review it again
      throw e;
    }
    setDone(`Service map replaced: ${plural(r.cis, 'configuration item')}, ${plural(r.groups, 'redundancy group')}, ${plural(r.services, 'business service')}.${r.rewired ? ` ${plural(r.rewired, 'service dependency', 'service dependencies')} now use the redundancy you confirmed.` : ''}${r.windowsAdded ? ' Added two night maintenance windows next weekend so Last Path has somewhere to re-slot changes.' : ''}${r.orphans ? ` ${plural(r.orphans, 'tracked change')} take down items that are not in the new map: Last Path marks them “Not checked” until you fix them.` : ''}`);
    setPreview(null); setPreviewText(null);
    onReplaced();
  });
  // A preview belongs to the exact text it read; editing the text hides it.
  const current = preview && previewText === text;
  const rep = current && preview.report;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">Your own service map</Heading>
        <Box xcss={prose}><Text>The pieces usually exist in a CMDB, Assets or a spreadsheet. Your team usually adds the redundancy rules (k of n, how many paths must stay up). Allow about an hour to map your five most critical services.</Text></Box>
        <Box xcss={prose}><Text>Use CSV columns type,id,name,extra and rows of type service, ci, group, member and depends. Paste the map here and preview it. Nothing changes until you click Replace.</Text></Box>
        <Inline space="space.100" shouldWrap>
          <LoadingButton appearance="subtle" isLoading={busy === 'tiny'} isDisabled={locked || (!!busy && busy !== 'tiny')} onClick={() => sample('tiny')}>Load a tiny example</LoadingButton>
          <LoadingButton appearance="subtle" isLoading={busy === 'current'} isDisabled={locked || (!!busy && busy !== 'current')} onClick={() => sample('current')}>Load the current map as CSV</LoadingButton>
        </Inline>
        <Label labelFor="lp-map">Service map (CSV or JSON)</Label>
        <TextArea id="lp-map" minimumRows={10} resize="vertical" isMonospaced value={text} isDisabled={busy === 'preview' || busy === 'replace'} onChange={(e) => { setText(e.target.value); setDone(null); }} placeholder="type,id,name,extra" />
        {tooBig ? <Text size="small" color="color.text.danger">{`${Math.round(payloadBytes(text) / 1024)} KB: too large to send at once (limit ${Math.round(MAX_BYTES / 1024)} KB). Remove comment lines and unused columns; each import replaces the whole map.`}</Text> : null}
        <Inline space="space.100"><LoadingButton isLoading={busy === 'preview'} isDisabled={locked || !text.trim() || !!tooBig || (!!busy && busy !== 'preview')} onClick={check}>Preview</LoadingButton></Inline>
        {err ? <Failure error={err} /> : null}
        {done ? <SectionMessage appearance="success"><Text>{done}</Text></SectionMessage> : null}
        {rep ? (
          <Stack space="space.100">
            <Text>{`Read ${plural(rep.cis, 'configuration item')}, ${plural(rep.groups, 'redundancy group')} and ${plural(rep.services, 'business service')} (${preview.format.toUpperCase()}).`}</Text>
            {rep.errors.length ? <SectionMessage appearance="error" title="Fix these before importing"><Stack space="space.050">{rep.errors.slice(0, 12).map((x, i) => <Text key={`e${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
            {rep.warnings.length ? <SectionMessage appearance="warning" title="Worth a look"><Stack space="space.050">{rep.warnings.slice(0, 12).map((x, i) => <Text key={`w${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
            {preview.suggestions && preview.suggestions.length ? (
              <Stack space="space.050">
                <Rich><Text as="strong">Possible redundancy the map does not record.</Text> These items look like copies of each other by name. Tick the ones that really back each other up; services that need all of them will then need only k of them:</Rich>
                {preview.suggestions.map((g) => (
                  <Checkbox key={g.id} label={`${g.name}: ${g.k} of ${g.of.length} (${g.of.map((x) => String(x).replace(/^ci:/, '')).join(', ')})`} isChecked={accept.includes(g.id)} onChange={() => setAccept(accept.includes(g.id) ? accept.filter((x) => x !== g.id) : [...accept, g.id])} />
                ))}
              </Stack>
            ) : null}
            {rep.unconfirmedGroups && rep.unconfirmedGroups.length ? <SectionMessage appearance="warning" title="Redundancy assumed"><Text>{`These groups have no k in the map, so Last Path assumes 1 of n (the most forgiving reading) and marks them “k assumed” until you set k: ${rep.unconfirmedGroups.join(', ')}.`}</Text></SectionMessage> : null}
            {preview.ok && demoMap ? <SectionMessage appearance="information"><Text>The demo map is loaded now. Replacing it changes every demo verdict; “Reset demo to its starting state” brings the demo map back.</Text></SectionMessage> : null}
            {preview.ok && preview.orphans ? (
              <SectionMessage appearance="warning" title={`${plural(preview.orphans, 'tracked change')} would not be checked`}>
                <Stack space="space.100">
                  <Text>{`${preview.orphans === 1 ? 'It takes' : 'They take'} down items that are not in this map, so Last Path would mark ${preview.orphans === 1 ? 'it' : 'them'} “Not checked” until the changes are fixed.`}</Text>
                  <Checkbox label="I understand: replace the map anyway" isChecked={orphansOk} onChange={() => setOrphansOk(!orphansOk)} />
                </Stack>
              </SectionMessage>
            ) : null}
            {preview.ok ? (
              <Inline space="space.100">
                <LoadingButton appearance="warning" isLoading={busy === 'replace'} isDisabled={locked || (!!busy && busy !== 'replace') || (preview.orphans > 0 && !orphansOk)} onClick={() => replace(preview.orphans > 0)}>{preview.orphans > 0 ? 'Replace anyway' : 'Replace the service map'}</LoadingButton>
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
  if (!health || health.empty) return null;
  const top = health.blastRadius.slice(0, 8);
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
        {health.shortened ? <SectionMessage appearance="warning"><Text>This map is large. Some health findings are omitted. Review the exported map for all dependencies.</Text></SectionMessage> : null}
        {health.singlePoints.length
          ? <SectionMessage appearance="warning" title="Single points of failure today"><Text>{health.singlePoints.map((x) => `${x.serviceName} (${x.cis.join(', ')})`).join(' · ')}</Text></SectionMessage>
          : !health.shortened ? <Text>No business service depends on a single item.</Text> : null}
        {health.sharedFate.map((f) => <Text key={f.groupId}>{`Shared fate: ${f.reason}`}</Text>)}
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
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmPending, setConfirmPending] = useState(null); // 'recover' | 'cancel'
  const request = useRef(0);

  const loadHealth = () => call('mapHealth').then(setHealth).catch(() => setHealth(null));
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
      if (!s.settings.seeded && !s.settings.removal) loadProjects();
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
    setMsg({ where: 'demo', tone: r.warning ? 'warning' : 'success', text: `Demo reset: original service map, redundancy and planned times.${r.untracked ? ` ${plural(r.untracked, 'change')} you added ${r.untracked === 1 ? 'was' : 'were'} taken off the schedule (their work items are untouched).` : ''}${r.missingDemo ? ` ${plural(r.missingDemo, 'demo work item')} no longer ${r.missingDemo === 1 ? 'has' : 'have'} a stored reference and ${r.missingDemo === 1 ? 'was' : 'were'} left out.` : ''}${r.warning ? ` ${r.warning}` : ''} Comments, links and CAB packs from earlier tries stay in Jira.` });
    loadHealth();
  }, true);
  const remove = (deleteIssues) => run(deleteIssues ? 'delete' : 'remove', 'demo', async () => {
    const r = await call('remove', { deleteIssues });
    const unfinished = r.done === false;
    const left = unfinished ? (r.remaining || 0) : 0;
    setConfirmRemove(false); setConfirmLeave(false);
    setMsg({
      where: 'demo',
      tone: unfinished || r.unconfirmed ? 'warning' : 'success',
      text: unfinished
        ? `${plural(r.deleted || 0, 'demo work item')} deleted so far; ${left} left.${r.notDeleted ? ` ${plural(r.notDeleted, 'item')} could not be deleted this time (no permission, or Jira refused); Continue retries ${r.notDeleted === 1 ? 'it' : 'them'}, or leave ${r.notDeleted === 1 ? 'it' : 'them'} in Jira.` : ' Click Continue to keep going.'}`
        : deleteIssues
          ? `Demo removed: ${plural(r.deleted || 0, 'demo work item')} deleted and ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.notDeleted ? ` ${r.notDeleted} could not be deleted with your permissions; they keep the label last-path-demo.` : ''}${r.unconfirmed ? ` Jira did not confirm ${plural(r.unconfirmed, 'deletion')}; check the project for the label last-path-demo.` : ''}`
          : r.deleted
            ? `Demo removed from Last Path; deleting stopped. ${plural(r.deleted, 'demo work item')} ${r.deleted === 1 ? 'was' : 'were'} deleted.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''} Demo work items that were not deleted stay in Jira (label last-path-demo).`
            : `Demo removed from Last Path: ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''}${r.deleted || r.unconfirmed ? ' Demo work items that were not deleted stay in Jira (label last-path-demo).' : ' The demo work items stay in Jira (label last-path-demo).'}`,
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
  const errAt = (where) => (error && error.where === where ? <Failure error={error.text} /> : null);
  const msgAt = (where) => (msg && msg.where === where ? <Note m={msg} /> : null);

  const groupRows = setup.groups.map((g) => {
    const opts = Array.from({ length: g.n }, (_, i) => ({ label: `${i + 1} of ${g.n}`, value: i + 1 }));
    return {
      key: g.id,
      cells: [
        { key: 'n', content: <Inline space="space.050" alignBlock="center" shouldWrap><Text weight="bold">{g.name}</Text>{g.unconfirmed ? <Lozenge appearance="moved">k assumed</Lozenge> : null}{g.unconfirmed ? <Button appearance="subtle" isDisabled={!!busy || !!setup.settings.resetting} onClick={() => setK(g, g.k)}>{`Confirm ${g.k} of ${g.n}`}</Button> : null}</Inline> },
        { key: 'm', content: <Text>{g.members.join(' | ')}</Text> },
        { key: 'k', content: <Select isDisabled={!!busy || !!setup.settings.resetting} options={opts} value={opts.find((o) => o.value === g.k)} onChange={(o) => setK(g, o.value)} /> },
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
                    ? 'Restore the team map, search, windows and rollback time. Changes added during the demo leave the schedule.'
                    : 'There is no saved team setup to restore. Removing this demo takes all changes off the schedule and removes the demo map.'}</Text>
                  <Box><Text>{`You can also permanently delete the demo work items in ${s.projectKey}.`}</Text></Box>
                  <Inline space="space.100" shouldWrap>
                    <LoadingButton isLoading={busy === 'remove'} isDisabled={!!busy && busy !== 'remove'} onClick={() => remove(false)}>Remove from Last Path only</LoadingButton>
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
      <Steps hasMap={setup.ciCount > 0} demo={s.seeded} source={s.source} rules={s.windowRules} tz={tzLabel} />

      {setup.groups.length ? (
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
      {setup.services.length ? (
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
          <TextArea id="lp-export" key={generation} minimumRows={6} resize="vertical" isReadOnly isMonospaced value={setup.mapCsv} />
        </Stack>
      ) : null}
      <MapImport tz={initialTz} onReplaced={load} demoMap={isDemoMap} locked={!!busy || !!removal || resetting} onBusy={setImporting} />
      <ChangeSource key={`source-${generation}`} demo={s.seeded} tz={s.tz} locked={!!busy || importing || !!removal || resetting} onChanged={refreshSummary} />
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
      <BufferSetting key={`buffer-${generation}`} value={s.bufferMin} locked={!!busy || importing || !!removal || resetting} onSaved={refreshSummary} />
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
