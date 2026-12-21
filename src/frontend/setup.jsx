import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, DynamicTable, Heading, Inline, Label, LinkButton, LoadingButton, Lozenge, SectionMessage, Select, Spinner,
  Stack, Strong, Text, TextArea, xcss,
} from '@forge/react';
import { call, appLinks, money } from './api';

const card = xcss({ padding: 'space.200', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium' });
const TYPE = { software: 'software', service_desk: 'service management', business: 'business' };

// Bring your own service map: paste a CSV or JSON export, preview what was read, accept suggested redundancy groups,
// then replace the map. Every verdict is recomputed.
function MapImport({ onReplaced }) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(null);
  const [accept, setAccept] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);
  const run = async (fn) => { if (busy) return; setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e.message); } setBusy(false); };
  const sample = (kind) => run(async () => { const r = await call('sampleCsv', { kind }); setText(r.text); setPreview(null); setDone(null); });
  const check = () => run(async () => { const r = await call('importPreview', { text }); setPreview(r); setAccept([]); setDone(null); });
  const replace = (force) => run(async () => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const r = await call('importApply', { text, accept, force: !!force, tz });
    setDone(`Service map replaced: ${r.cis} configuration items, ${r.groups} redundancy groups, ${r.services} business services.${r.rewired ? ` ${r.rewired} service dependency(ies) now use the redundancy you confirmed.` : ''}${r.windowsAdded ? ' Added two night maintenance windows next weekend so Last Path has somewhere to re-slot changes.' : ''}${r.orphans ? ` ${r.orphans} tracked change(s) take down items that are not in the new map: Last Path cannot check those items until you fix the changes.` : ''}`);
    setPreview(null);
    onReplaced();
  });
  const rep = preview && preview.report;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">Your own service map</Heading>
        <Text>Most teams already have this map: a CMDB or Assets export, a monitoring tool, or a spreadsheet of what runs on what. Export it as CSV with the columns type,id,name,extra (rows of type service, ci, group, member and depends), paste it here and preview it. Nothing changes until you click Replace.</Text>
        <Inline space="space.100" shouldWrap>
          <Button appearance="subtle" isDisabled={busy} onClick={() => sample('tiny')}>Load a tiny example</Button>
          <Button appearance="subtle" isDisabled={busy} onClick={() => sample('current')}>Load the current map as CSV</Button>
        </Inline>
        <Label labelFor="lp-map">Service map (CSV or JSON)</Label>
        <TextArea id="lp-map" value={text} onChange={(e) => { setText(e.target.value); setPreview(null); }} placeholder="type,id,name,extra" />
        <Inline space="space.100"><LoadingButton isLoading={busy} isDisabled={!text.trim()} onClick={check}>Preview</LoadingButton></Inline>
        {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
        {done ? <SectionMessage appearance="success"><Text>{done}</Text></SectionMessage> : null}
        {rep ? (
          <Stack space="space.100">
            <Text>{`Read ${rep.cis} configuration items, ${rep.groups} redundancy groups and ${rep.services} business services (${preview.format.toUpperCase()}).`}</Text>
            {rep.errors.length ? <SectionMessage appearance="error" title="Fix these before importing"><Stack space="space.050">{rep.errors.slice(0, 12).map((x, i) => <Text key={`e${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
            {rep.warnings.length ? <SectionMessage appearance="warning" title="Worth a look"><Stack space="space.050">{rep.warnings.slice(0, 12).map((x, i) => <Text key={`w${i}`}>{x}</Text>)}</Stack></SectionMessage> : null}
            {preview.suggestions && preview.suggestions.length ? (
              <Stack space="space.050">
                <Text><Strong>Possible redundancy the map does not record.</Strong> These items look like copies of each other by name. Tick the ones that really back each other up; services that need all of them will then need only k of them:</Text>
                {preview.suggestions.map((g) => (
                  <Checkbox key={g.id} label={`${g.name}: ${g.k} of ${g.of.length} (${g.of.map((x) => String(x).replace(/^ci:/, '')).join(', ')})`} isChecked={accept.includes(g.id)} onChange={() => setAccept(accept.includes(g.id) ? accept.filter((x) => x !== g.id) : [...accept, g.id])} />
                ))}
              </Stack>
            ) : null}
            {rep.unconfirmedGroups && rep.unconfirmedGroups.length ? <SectionMessage appearance="warning" title="Redundancy assumed"><Text>{`These groups have no k in the map, so Last Path assumes 1 of n (the most forgiving reading): ${rep.unconfirmedGroups.join(', ')}. Check them after importing.`}</Text></SectionMessage> : null}
            {preview.ok && preview.orphans ? <SectionMessage appearance="warning"><Text>{`${preview.orphans} tracked change(s) take down items that are not in this map. Last Path cannot check those items until the changes are fixed.`}</Text></SectionMessage> : null}
            {preview.ok ? (
              <Inline space="space.100">
                {preview.orphans
                  ? <LoadingButton appearance="warning" isLoading={busy} onClick={() => replace(true)}>Replace anyway</LoadingButton>
                  : <LoadingButton appearance="warning" isLoading={busy} onClick={() => replace(false)}>Replace the service map</LoadingButton>}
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
  const top = health.blastRadius.slice(0, 6);
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Map health</Heading>
        {health.singlePoints.length ? <Text>{`Single points of failure today: ${health.singlePoints.map((x) => `${x.serviceName} (${x.cis.join(', ')})`).join(' · ')}.`}</Text> : <Text>No business service depends on a single item.</Text>}
        {health.sharedFate.map((f) => <Text key={f.groupId}>{`Shared fate: ${f.reason}`}</Text>)}
        {top.length ? <Text><Strong>Biggest blast radius when one item goes down:</Strong></Text> : null}
        {top.map((b) => <Text key={b.ci}>{`${b.ci}: ${b.down.length ? `takes down ${b.down.join(', ')}` : ''}${b.down.length && b.noRedundancy.length ? '; ' : ''}${b.noRedundancy.length ? `leaves ${b.noRedundancy.join(', ')} with no spare` : ''}.`}</Text>)}
      </Stack>
    </Box>
  );
}

const App = () => {
  const [setup, setSetup] = useState(null);
  const [projects, setProjects] = useState(null);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [msg, setMsg] = useState(null);
  const [error, setError] = useState(null);
  const [links, setLinks] = useState({});
  const [health, setHealth] = useState(null);

  const load = async () => {
    try {
      const s = await call('setup');
      setSetup(s);
      call('mapHealth').then(setHealth).catch(() => setHealth(null));
      if (!s.settings.seeded) setProjects(await call('projects'));
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks); }, []);

  const run = async (fn) => {
    if (busy) return;
    setBusy(true); setError(null); setMsg(null);
    try { await fn(); } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const seed = () => run(async () => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const r = await call('seed', { projectKey: project, tz, confirmReplace });
    const created = r.count - (r.adopted || 0);
    const parts = [];
    if (created) parts.push(`created ${created} demo change work items${r.issueType ? ` (type ${r.issueType})` : ''}`);
    if (r.adopted) parts.push(`reused ${r.adopted} demo work items already there`);
    setMsg(r.alreadySeeded ? `The demo was already loaded in ${r.projectKey}.` : `Demo loaded in ${r.projectKey}: ${parts.join(' and ')}, plus the service map.`);
    setProjects(null);
    setSetup(await call('setup'));
  });
  const reset = () => run(async () => {
    const r = await call('reset');
    setSetup(r);
    setMsg(`Demo reset: original redundancy and planned times.${r.untracked ? ` ${r.untracked} change(s) you added were taken off the schedule (their work items are untouched).` : ''}${r.missingDemo ? ` ${r.missingDemo} demo work item(s) no longer exist in Jira and were left out.` : ''}`);
    call('mapHealth').then(setHealth).catch(() => setHealth(null));
  });
  const remove = (deleteIssues) => run(async () => {
    const r = await call('remove', { deleteIssues });
    setConfirmRemove(false);
    setMsg(deleteIssues ? `Demo removed: ${r.deleted} demo work items deleted and ${r.untracked} change(s) taken off the schedule.${r.notDeleted ? ` ${r.notDeleted} could not be deleted with your permissions; they keep the label last-path-demo.` : ''}` : `Demo removed from Last Path: ${r.untracked} change(s) taken off the schedule. The demo work items are still in Jira (label last-path-demo).`);
    await load();
  });
  const untrackMissing = () => run(async () => {
    const r = await call('untrackMissing');
    setMsg(r.untracked ? `${r.untracked} change(s) whose work item Last Path can no longer read were taken off the schedule.` : 'Every tracked work item can still be read; nothing was untracked.');
    await load();
  });
  const setK = (groupId, k) => run(async () => {
    setSetup(await call('setGroupK', { groupId, k }));
    setMsg('Redundancy updated. Every verdict on the change board is recomputed.');
    call('mapHealth').then(setHealth).catch(() => setHealth(null));
  });

  if (error && !setup) return <SectionMessage appearance="error" title="Last Path setup could not load"><Text>{error}</Text></SectionMessage>;
  if (!setup) return <Spinner label="Loading setup" />;
  const s = setup.settings;
  const projectOptions = (projects || []).map((p) => ({ label: `${p.name} (${p.key}) · ${TYPE[p.type] || p.type}`, value: p.key }));

  const groupRows = setup.groups.map((g) => {
    const opts = Array.from({ length: g.n }, (_, i) => ({ label: `${i + 1} of ${g.n}`, value: i + 1 }));
    return {
      key: g.id,
      cells: [
        { key: 'n', content: <Inline space="space.050" alignBlock="center"><Text><Strong>{g.name}</Strong></Text>{g.unconfirmed ? <Lozenge appearance="moved">k assumed</Lozenge> : null}</Inline> },
        { key: 'm', content: <Text>{g.members.join(' | ')}</Text> },
        { key: 'k', content: <Select isDisabled={busy} options={opts} value={opts.find((o) => o.value === g.k)} onChange={(o) => setK(g.id, o.value)} /> },
      ],
    };
  });
  const svcRows = setup.services.map((x) => ({ key: x.id, cells: [
    { key: 'n', content: <Text>{x.name}</Text> }, { key: 'u', content: <Text>{x.users.toLocaleString('en-US')}</Text> }, { key: 'c', content: <Text>{money(x.costPerHour)}</Text> },
  ] }));

  return (
    <Stack space="space.300">
      <Text>Last Path needs two things: each business service&apos;s dependency map with its redundancy, and the planned window of each change. Load the demo to see it work in a minute.</Text>
      {msg ? <SectionMessage appearance="success"><Text>{msg}</Text></SectionMessage> : null}
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      <Box xcss={card}>
        {!s.seeded ? (
          <Stack space="space.150">
            <Heading size="small">Load the demo</Heading>
            <Text>Creates 25 change work items, labelled last-path-demo, in the project you choose, for next weekend onward. Also loads a fictional two-data-centre company: 45 configuration items, 19 redundancy groups and 8 business services. You can remove it all later from this page.</Text>
            {projects && !projects.length ? <SectionMessage appearance="warning"><Text>There is no project where you can create work items. Create a Jira project first (a team-managed software or service project works well), then come back.</Text></SectionMessage> : null}
            {projects && projects.length ? (
              <Stack space="space.050">
                <Label labelFor="lp-project">Project for the demo changes</Label>
                <Select id="lp-project" placeholder="Choose a project" options={projectOptions} value={projectOptions.find((o) => o.value === project) || null} onChange={(o) => setProject(o.value)} />
              </Stack>
            ) : null}
            {!projects ? <Spinner label="Loading projects" /> : null}
            {setup.services.length ? <Checkbox label="This site already has a service map. Replace it with the demo map." isChecked={confirmReplace} onChange={() => setConfirmReplace(!confirmReplace)} /> : null}
            <Inline><LoadingButton appearance="primary" isLoading={busy} onClick={seed} isDisabled={!project || (setup.services.length > 0 && !confirmReplace)}>Load demo</LoadingButton></Inline>
          </Stack>
        ) : (
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance="success">Demo loaded</Lozenge>
              <Text>{`${setup.changeCount} tracked changes · project ${s.projectKey} · ${setup.ciCount} configuration items · times shown in ${s.tz} (${s.zone})`}</Text>
            </Inline>
            <Inline space="space.100" shouldWrap>
              {links.board ? <LinkButton appearance="primary" href={links.board}>Open the change board</LinkButton> : null}
              <LoadingButton isLoading={busy} onClick={reset}>Reset demo to its starting state</LoadingButton>
              <Button appearance="subtle" onClick={() => setConfirmRemove(!confirmRemove)}>Remove demo…</Button>
            </Inline>
            {confirmRemove ? (
              <SectionMessage appearance="warning" title="Remove the demo">
                <Stack space="space.100">
                  <Text>{`Take every change off the Last Path schedule and clear the service map. You can also permanently delete the 25 demo work items in ${s.projectKey}; deleted work items cannot be restored.`}</Text>
                  <Inline space="space.100" shouldWrap>
                    <Button isDisabled={busy} onClick={() => remove(false)}>Remove from Last Path only</Button>
                    <Button appearance="danger" isDisabled={busy} onClick={() => remove(true)}>Remove and delete demo work items</Button>
                    <Button appearance="subtle" onClick={() => setConfirmRemove(false)}>Cancel</Button>
                  </Inline>
                </Stack>
              </SectionMessage>
            ) : null}
          </Stack>
        )}
      </Box>
      {setup.groups.length ? (
        <Stack space="space.100">
          <Heading size="small">Redundancy groups</Heading>
          <Text>How many members must be up for the group to work. Change one and every verdict is recomputed. Try Domain controllers from 1 of 3 to 2 of 3: the amber pair on Saturday becomes an outage.</Text>
          <DynamicTable head={{ cells: ['Group', 'Members (paths)', 'Needs up'].map((h) => ({ key: h, content: h })) }} rows={groupRows} />
        </Stack>
      ) : null}
      <MapHealth health={health} />
      {setup.changeCount ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>If work items were deleted in Jira, their changes stay in the schedule until you untrack them.</Text>
          <LoadingButton appearance="subtle" isLoading={busy} onClick={untrackMissing}>Untrack work items Last Path cannot find</LoadingButton>
        </Inline>
      ) : null}
      {!health && setup.spof && setup.spof.length ? (
        <Stack space="space.100">
          <Heading size="small">Single points of failure</Heading>
          <Text>{setup.spof.map((x) => `${x.name}: ${x.singlePoints.join(', ')}`).join(' · ')}</Text>
        </Stack>
      ) : null}
      {setup.services.length ? (
        <Stack space="space.100">
          <Heading size="small">Business services</Heading>
          <DynamicTable head={{ cells: ['Service', 'Users', 'Cost of downtime per hour'].map((h) => ({ key: h, content: h })) }} rows={svcRows} />
        </Stack>
      ) : null}
      <MapImport onReplaced={load} />
      {setup.windows && setup.windows.length ? (
        <Stack space="space.100">
          <Heading size="small">Maintenance windows and freezes</Heading>
          <Text>{setup.windows.map((w) => `${w.name}: ${w.when}`).join(' · ')}</Text>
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
