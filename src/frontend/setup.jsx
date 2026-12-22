import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, DynamicTable, Heading, Inline, Label, LinkButton, List, ListItem, LoadingButton, Lozenge,
  SectionMessage, Select, Stack, Tab, TabList, TabPanel, Tabs, Text, TextArea, xcss,
} from '@forge/react';
import { showFlag } from '@forge/bridge';
import { call, appLinks, goTo, money, plural, MODULES } from './api';
import { Failure, Loading, Small } from './parts';
import { BusinessHours } from './businessHours';
import { BufferSetting, ChangeSource, PlanningSettings } from './connect';
import { WindowsEditor } from './setup/windows';
import { WorkflowSetting } from './workflow';
import { CabDestination } from './cab';
import { initialZone, zoneOptions } from './forms';
import { AiAgents } from './setup/aiAgents';
import { LookBack } from './setup/lookBack';
import { MapImport, MapHealth } from './setup/serviceMap';
import { Steps } from './setup/steps';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const hero = xcss({
  padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised',
  borderLeftStyle: 'solid', borderLeftWidth: '4px', borderLeftColor: 'color.border.brand',
});
const prose = xcss({ maxWidth: '980px' });
const panel = xcss({ paddingBlockStart: 'space.200', width: '100%' });
const TYPE = { software: 'software', service_desk: 'service management', business: 'business' };
const keepDemoItems = 'If you keep the work items, Last Path removes last-path-downtime-40m from the demo SSO reboots with your edit permission. Other labels stay in Jira.';
const tabs = ['Start', 'Service map', 'Changes and windows', 'Costs and rules', 'CAB and AI agents'];

const Note = ({ m }) => (m ? <SectionMessage appearance={m.tone || 'success'}><Text>{m.text}</Text></SectionMessage> : null);

const App = () => {
  const [setup, setSetup] = useState(null);
  const [tab, setTab] = useState(0);
  const [zoneDraft, setZoneDraft] = useState(null);
  const [lifecycleGeneration, setLifecycleGeneration] = useState(0);
  const [sourceGeneration, setSourceGeneration] = useState(0);
  const [projects, setProjects] = useState({ status: 'idle', list: [] });
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [confirmUntrack, setConfirmUntrack] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [msg, setMsg] = useState(null);
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [links, setLinks] = useState({});
  const [navigationError, setNavigationError] = useState(null);
  const [health, setHealth] = useState(null);
  const [importing, setImporting] = useState(false);
  const [openMap, setOpenMap] = useState(null);
  const [draftItems, setDraftItems] = useState([]);
  const [mapDrafts, setMapDrafts] = useState({ list: [], error: null });
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [lookFirst, setLookFirst] = useState(false);
  const [confirmPending, setConfirmPending] = useState(null); // 'recover' | 'cancel'
  const request = useRef(0);
  const draftRequest = useRef(0);

  const loadMapDrafts = async () => {
    const n = ++draftRequest.current;
    try {
      const list = await call('mapDrafts');
      if (n === draftRequest.current) setMapDrafts({ list: list || [], error: null });
    } catch (e) {
      if (n === draftRequest.current) setMapDrafts((current) => ({ ...current, error: e.message }));
    }
  };
  const removeMapDraft = (id) => {
    draftRequest.current++;
    setMapDrafts((current) => ({ ...current, list: current.list.filter((draft) => draft.id !== id) }));
  };
  const loadHealth = async () => {
    const n = request.current;
    const health = await call('mapHealth').catch(() => null);
    if (n === request.current) setHealth(health);
  };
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
      if (!keepDrafts || !setup || setup.settings.seeded !== s.settings.seeded) setLifecycleGeneration(n);
      setLoadError(null);
      loadHealth();
      loadMapDrafts();
      if (!s.settings.removal && !keepDrafts) loadProjects();
    } catch (e) { if (n === request.current) setLoadError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks); }, []);
  // Card saves refresh saved values without resetting other tab drafts.
  // Window and business-hours drafts keep their original revisions if the zone changes.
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
    setMsg({ where: 'demo', tone: r.warning ? 'warning' : 'success', text: `Demo reset: original service map, redundancy and planned times.${r.warning ? '' : ' Removed last-path-moved from demo work items.'}${r.untracked ? ` ${plural(r.untracked, 'change')} you added ${r.untracked === 1 ? 'was' : 'were'} taken off the schedule (their work items are untouched).` : ''}${r.missingDemo ? ` ${plural(r.missingDemo, 'demo work item')} no longer ${r.missingDemo === 1 ? 'has' : 'have'} a stored reference and ${r.missingDemo === 1 ? 'was' : 'were'} left out.` : ''}${r.warning ? ` ${r.warning}` : ''} Comments, links and CAB packs from earlier tries stay in Jira.` });
    loadHealth();
  }, true);
  const remove = (deleteIssues) => run(deleteIssues ? 'delete' : 'remove', 'demo', async () => {
    const r = await call('remove', { deleteIssues });
    const unfinished = r.done === false;
    const left = unfinished ? (r.remaining || 0) : 0;
    setConfirmRemove(false); setConfirmLeave(false);
    setMsg({
      where: 'demo',
      tone: unfinished || r.unconfirmed || r.labelFailures ? 'warning' : 'success',
      text: (unfinished
        ? `${plural(r.deleted || 0, 'demo work item')} deleted so far; ${left} left.${r.notDeleted ? ` ${plural(r.notDeleted, 'item')} could not be deleted this time (no permission, or Jira refused); Continue retries ${r.notDeleted === 1 ? 'it' : 'them'}, or leave ${r.notDeleted === 1 ? 'it' : 'them'} in Jira.` : ' Click Continue to keep going.'}`
        : deleteIssues
          ? `Demo removed: ${plural(r.deleted || 0, 'demo work item')} deleted and ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.notDeleted ? ` ${r.notDeleted} could not be deleted with your permissions; they keep the label last-path-demo.` : ''}${r.unconfirmed ? ` Jira did not confirm ${plural(r.unconfirmed, 'deletion')}; check the project for the label last-path-demo.` : ''}`
          : r.deleted
            ? `Demo removed from Last Path; deleting stopped. ${plural(r.deleted, 'demo work item')} ${r.deleted === 1 ? 'was' : 'were'} deleted.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''} Demo work items that were not deleted stay in Jira (label last-path-demo).`
            : `Demo removed from Last Path: ${plural(r.untracked || 0, 'change')} taken off the schedule.${r.unconfirmed ? ` For ${r.unconfirmed}, Jira did not confirm whether an earlier deletion happened; check the project.` : ''}${r.deleted || r.unconfirmed ? ' Demo work items that were not deleted stay in Jira (label last-path-demo).' : ' The demo work items stay in Jira (label last-path-demo).'}`)
        + (r.labelFailures ? ` Jira could not confirm removal of last-path-downtime-40m on ${plural(r.labelFailures, 'SSO work item')}. Check the labels in Jira.` : ''),
    });
    await load();
  }, true);
  const untrackMissing = () => run('untrack', 'maint', async () => {
    if (!confirmUntrack) return;
    setConfirmUntrack(false);
    const r = await call('untrackMissing');
    setMsg({ where: 'maint', text: r.untracked ? `${plural(r.untracked, 'unreadable change')} removed from the schedule.` : 'Every tracked work item can still be read. Nothing was untracked.' });
    await refreshSummary();
  });
  const setK = (group, k) => run(`k:${group.id}`, 'groups', async () => {
    await call('setGroupK', { groupId: group.id, k, topologyVersion: setup.settings.topologyVersion });
    await refreshSummary();
    const text = `${group.name} now needs ${plural(k, 'member')} up. Last Path recalculated the verdicts.`;
    setMsg({ where: 'groups', text });
    try { showFlag({ id: `k-${group.id}-${k}`, title: 'Redundancy updated', description: text, type: 'success', isAutoDismiss: true }); } catch (e) { /* the message below the table stays */ }
    loadHealth();
  });

  if (!setup && loadError) return <Failure title="Last Path setup could not load" error={loadError} onRetry={() => { setLoadError(null); load(); }} />;
  const staleBanner = setup && loadError ? <Failure title="Setup could not reload; what you see may be out of date" error={loadError} onRetry={() => { setLoadError(null); load(); }} /> : null;
  if (!setup) return <Loading text="Loading Last Path setup…" />;
  const s = setup.settings;
  const projectOptions = projects.list.map((p) => ({ label: `${p.name} (${p.key}), ${TYPE[p.type] || p.type}`, value: p.key }));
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
  const locked = !!busy || importing || !!removal || resetting || !!pending;
  const selectTab = (index) => {
    setLookFirst(false);
    setTab(index);
    if (index === 0 || index === 1) loadMapDrafts();
  };
  const openTab = (name) => selectTab(tabs.indexOf(name));
  const hasDomainHint = isDemoMap && setup.groups.some((g) => g.name === 'Domain controllers');
  const fromAssets = s.mapSource === 'assets';
  const mapKey = `map-${s.mapSource}-${s.topologyVersion}`;
  // Keep the demo's one-click experiment away from an open map draft.
  const quickDemoEdit = !fromAssets && openMap !== mapKey && (isDemoMap || !setup.topology);
  const mapSaved = async (text, draftId) => {
    if (draftId) removeMapDraft(draftId);
    await refreshSummary();
    setMsg({ where: 'map', text });
    // Saving closes a tall form, which can leave the message above the visible part of the page.
    try { showFlag({ id: `map-${Date.now()}`, title: 'Service map saved', description: text, type: 'success', isAutoDismiss: true }); } catch (e) { /* the message on the page stays */ }
  };
  // The Start button opens this card at the top of the tab. It sits below the search form otherwise.
  const lookBack = <LookBack key={`look-back-${lifecycleGeneration}-${sourceGeneration}`} locked={locked} />;
  const errAt = (where) => (error && error.where === where ? <Failure error={error.text} /> : null);
  const msgAt = (where) => (msg && msg.where === where ? <Note m={msg} /> : null);

  const groupRows = (openMap === mapKey ? [] : setup.groups).map((g) => {
    const opts = Array.from({ length: g.n }, (_, i) => ({ label: String(i + 1), value: i + 1 }));
    return {
      key: g.id,
      cells: [
        { key: 'n', content: <Inline space="space.050" alignBlock="center" shouldWrap><Text weight="bold">{g.name}</Text>{g.unconfirmed ? <Lozenge appearance="moved">Minimum assumed</Lozenge> : null}{g.unconfirmed && quickDemoEdit ? <Button appearance="subtle" isDisabled={locked} onClick={() => setK(g, g.k)}>{`Confirm minimum of ${g.k}`}</Button> : null}</Inline> },
        { key: 'm', content: <Text>{g.members.join(', ')}</Text> },
        { key: 'k', content: quickDemoEdit ? <Select aria-label={`Members that must stay up for ${g.name}`} isDisabled={locked} options={opts} value={opts.find((o) => o.value === g.k)} onChange={(o) => setK(g, o.value)} /> : <Text>{g.k}</Text> },
      ],
    };
  });
  const svcRows = setup.services.map((x) => ({ key: x.id, cells: [
    { key: 'n', content: <Text>{x.name}</Text> }, { key: 'u', content: <Text>{x.users.toLocaleString('en-US')}</Text> }, { key: 'c', content: <Text>{money(x.costPerHour)}</Text> },
  ] }));

  return (
    <Stack space="space.300">
      {staleBanner}
      <Tabs id="lp-setup" selected={tab} onChange={selectTab} shouldUnmountTabPanelOnChange={false}>
        <TabList>{tabs.map((name) => <Tab key={name}>{name}</Tab>)}</TabList>
        <TabPanel>
          <Box xcss={panel}><Stack space="space.250">
            <Box xcss={prose}>
              <Text size="large">Last Path checks scheduled Jira changes against your service map to find changes that are safe alone but take a service down together. It explains each risk and proposes safer times you can apply in Jira.</Text>
            </Box>
            {mapDrafts.list.length ? (
              <Inline><Button appearance="link" onClick={() => openTab('Service map')}>Review map drafts in Service map</Button></Inline>
            ) : null}
            <Box xcss={hero}>
              {resetting ? (
                <Stack space="space.150">
                  <Inline space="space.100" alignBlock="center"><Lozenge appearance="moved">Reset in progress</Lozenge><Text>The demo reset was interrupted.</Text></Inline>
                  <Inline><LoadingButton appearance="primary" isLoading={busy === 'reset'} isDisabled={!!busy} onClick={reset}>Continue reset</LoadingButton></Inline>
                  <Text>{keepDemoItems}</Text>
                  <Inline><Button isDisabled={!!busy} onClick={() => remove(false)}>Remove demo and keep the work items</Button></Inline>
                  {msgAt('demo')}
                  {errAt('demo')}
                </Stack>
              ) : removal ? (
                <Stack space="space.150">
                  <Inline space="space.100" alignBlock="center"><Lozenge appearance="moved">Removal in progress</Lozenge><Text>{`${removal.remaining || 0} left to process.`}</Text></Inline>
                  <Text>{`${plural(removal.deleted || 0, 'demo work item')} deleted. ${plural(removal.untracked || 0, 'change')} removed from the schedule.`}</Text>
                  {removal.unconfirmed ? <Text>{`Jira did not confirm ${plural(removal.unconfirmed, 'deletion')}.`}</Text> : null}
                  <Text>{removal.deleteIssues ? 'Continue removing the demo and deleting its work items. Deleted work items cannot be restored.' : 'Continue removing the demo. Its work items stay in Jira.'}</Text>
                  <Inline space="space.100" shouldWrap>
                    <LoadingButton appearance="primary" isLoading={busy === (removal.deleteIssues ? 'delete' : 'remove')} isDisabled={!!busy} onClick={() => remove(!!removal.deleteIssues)}>Continue</LoadingButton>
                    {removal.deleteIssues ? <Button isDisabled={!!busy} onClick={() => setConfirmLeave(true)}>Leave the remaining Jira items</Button> : null}
                  </Inline>
                  <Text>{keepDemoItems}</Text>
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
                  <Box xcss={prose}>
                    <Text>Loads a sample map with 45 configuration items, 19 redundancy groups and 8 business services. Creates 25 work items labelled last-path-demo in the project you choose, starting next weekend. You can remove the demo from this page.</Text>
                  </Box>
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
                      <Small>Your existing changes stay on the schedule. Last Path adds 25 demo changes. Changes with items missing from the demo map are marked “Not checked”.</Small>
                    </Stack>
                  ) : null}
                  <Inline space="space.100" alignBlock="center">
                    <LoadingButton appearance="primary" isLoading={busy === 'seed'} onClick={() => seed()} isDisabled={importing || (!project && !pending) || (!pending && setup.services.length > 0 && !confirmReplace) || (!!busy && busy !== 'seed')}>Load demo</LoadingButton>
                    {!project && !pending ? <Small>Choose a project first.</Small> : null}
                    {busy === 'seed' ? <Small>Creating 25 work items and the service map…</Small> : null}
                  </Inline>
                  {errAt('demo')}
                </Stack>
              ) : (
                <Stack space="space.150">
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Lozenge appearance="success">Demo loaded</Lozenge>
                    <Text>{`${plural(setup.changeCount, 'tracked change')} in project ${s.projectKey}.`}</Text>
                  </Inline>
                  <Small>{`${plural(setup.ciCount, 'configuration item')} in the map. Times in ${tzLabel}.`}</Small>
                  <List type="ordered">
                    <ListItem>Open the change board: it shows which demo changes take a service down together, and why.</ListItem>
                    <ListItem>Click Find safe times for 3 outages. Six new times take the board to 0. The two SSO reboots only need an exact time inside their booking.</ListItem>
                    <ListItem>Open any demo work item: its Outage check section in the right sidebar shows the verdict.</ListItem>
                    {hasDomainHint ? <ListItem>In Service map, set the Domain controllers minimum to 2 and open the board: 3 outages become 5. Then set it back to 1.</ListItem> : null}
                  </List>
                  <Inline space="space.100" shouldWrap>
                    {links.board ? <LinkButton appearance="primary" href={links.board}>Open the change board</LinkButton>
                      : <Button appearance="primary" onClick={() => goTo(MODULES.board, setNavigationError)}>Open the change board</Button>}
                    <LoadingButton isLoading={busy === 'reset'} isDisabled={importing || (!!busy && busy !== 'reset')} onClick={() => (resetLoses ? setConfirmReset(true) : reset())}>Reset demo to its starting state</LoadingButton>
                    <Button appearance="subtle" isDisabled={!!busy || importing} onClick={() => setConfirmRemove(!confirmRemove)}>Remove demo…</Button>
                  </Inline>
                  {navigationError ? <Text>{navigationError}</Text> : null}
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
                          ? 'Restore the team map, search, windows, business hours and rollback time. Changes added during the demo leave the schedule.'
                          : 'There is no saved team setup to restore. Removing this demo takes all changes off the schedule and removes the demo map.'}</Text>
                        <Box><Text>{keepDemoItems}</Text></Box>
                        <Box><Text>{`You can also permanently delete the demo work items in ${s.projectKey}.`}</Text></Box>
                        <Inline space="space.100" shouldWrap>
                          <LoadingButton isLoading={busy === 'remove'} isDisabled={!!busy && busy !== 'remove'} onClick={() => remove(false)}>Remove demo and keep work items</LoadingButton>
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
            <Steps hasMap={setup.ciCount > 0} demo={s.seeded} mapSource={s.mapSource} source={s.source}
              rules={s.windowRules} defaultWindows={s.defaultWindows} tz={tzLabel} alerts={s.workflowComments} onOpen={openTab} />
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Button onClick={() => { openTab('Changes and windows'); setLookFirst(true); }}>Look back at your past changes</Button>
              <Small>See what Last Path would have caught last quarter.</Small>
            </Inline>
          </Stack></Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}><Stack space="space.250">
            {msgAt('map')}
            <MapImport key={mapKey} tz={initialTz} onReplaced={mapSaved} demoMap={isDemoMap}
              onOpen={(opened) => { setOpenMap(opened ? mapKey : null); setMsg((m) => m?.where === 'map' ? null : m); }}
              draftItems={draftItems} onDraftItemsHandled={() => setDraftItems([])}
              mapDrafts={mapDrafts} onReloadDrafts={loadMapDrafts}
              onDraftDiscarded={(id) => { removeMapDraft(id); loadMapDrafts(); }}
              topology={setup.topology} topologyVersion={s.topologyVersion} assets={fromAssets ? s.assets : null}
              locked={!!busy || !!removal || resetting || !!pending} onBusy={setImporting} />

            {groupRows.length ? (
              <Stack space="space.100">
                <Heading size="medium">Redundancy groups</Heading>
                <Text>A service stays up while each of its groups keeps its minimum. A member written a + b is one path that needs both.</Text>
                <DynamicTable head={{ cells: [{ key: 'g', content: 'Group', width: 30 }, { key: 'm', content: 'Members (paths)' }, { key: 'k', content: 'Minimum up', width: 16 }] }} rows={groupRows} rowsPerPage={8} />
                {msgAt('groups')}
                {errAt('groups')}
              </Stack>
            ) : null}
            <MapHealth health={health} onAddItems={setDraftItems} onRefresh={loadHealth} locked={locked} />
            {!health && setup.spof && (setup.spof.length || setup.spofOmitted) ? (
              <Stack space="space.100">
                <Heading size="small">Single points of failure</Heading>
                <List>{setup.spof.map((x) => <ListItem key={x.id || x.name}>{`${x.name}: ${x.singlePoints.join(', ')}`}</ListItem>)}</List>
                <Small>Any change to these items takes the service down. Add a second item to a group, or plan these changes as downtime.</Small>
                {setup.spofOmitted ? <Text>{`Single points of failure for ${plural(setup.spofOmitted, 'more service')} omitted. Review the exported map for all dependencies.`}</Text> : null}
              </Stack>
            ) : null}
            {setup.services.length ? (
              <Stack space="space.100">
                <Heading size="medium">Business services</Heading>
                <DynamicTable head={{ cells: ['Service', 'Users', 'Cost of downtime per hour'].map((h) => ({ key: h, content: h })) }} rows={svcRows} rowsPerPage={8} />
              </Stack>
            ) : null}
            {setup.mapCsv ? (
              <Stack space="space.100">
                <Inline><Button appearance="subtle" iconAfter={showExport ? 'chevron-up' : 'chevron-down'} onClick={() => setShowExport(!showExport)}>{showExport ? 'Hide the map CSV' : 'Copy the map as CSV'}</Button></Inline>
                {showExport ? (
                  <Stack space="space.050">
                    <Label labelFor="lp-export">Current service map (CSV)</Label>
                    <Small>Copy this CSV for backup or import. Last Path escapes names that spreadsheets could read as formulas.</Small>
                    {setup.mapCsv.includes('\ntype,id,name,extra-json\n') ? <Small>Keep the extra-json column. It preserves nested dependencies and settings.</Small> : null}
                    <TextArea id="lp-export" key={s.topologyVersion} minimumRows={6} resize="vertical" isReadOnly isMonospaced value={setup.mapCsv} />
                  </Stack>
                ) : null}
              </Stack>
            ) : null}
          </Stack></Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}><Stack space="space.250">
            {lookFirst ? lookBack : null}
            <ChangeSource key={`source-${lifecycleGeneration}`} demo={s.seeded} tz={s.tz} locked={locked} onChanged={refreshSummary}
              onMappingChanged={() => setSourceGeneration((n) => n + 1)} />
            {lookFirst ? null : lookBack}
            {!s.seeded ? <Box xcss={card}>
              <Stack space="space.100">
                <Label labelFor="lp-zone">Time zone</Label>
                <Select id="lp-zone" isSearchable options={zones} value={zones.find((z) => z.value === selectedZone)}
                  onChange={(z) => setZoneDraft(z.value)} isDisabled={zoneLocked} />
                {!s.tzSet ? <Small>{`Until you save a time zone, the demo and first map import use your browser zone (${initialTz}).`}</Small> : null}
                <Small>Maintenance windows keep their local hours. Change and freeze dates keep the same instant. Save window and freeze edits before changing the time zone.</Small>
                <Inline><LoadingButton isLoading={busy === 'zone'} isDisabled={zoneLocked || (!!s.tzSet && selectedZone === s.tz)}
                  onClick={saveZone}>Save time zone</LoadingButton></Inline>
                {msgAt('zone')}
                {errAt('zone')}
              </Stack>
            </Box> : null}
            <WindowsEditor key={`windows-${lifecycleGeneration}`} tz={s.tz} demo={s.seeded} locked={locked} onSaved={refreshSummary} />
            <WorkflowSetting key={`workflow-${lifecycleGeneration}`} enabled={s.workflowComments} demo={s.seeded} locked={locked} onSaved={refreshSummary} />
          </Stack></Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}><Stack space="space.250">
            <BusinessHours key={`hours-${lifecycleGeneration}`} services={setup.services} tz={s.tz} locked={locked} onSaved={refreshSummary} />
            <BufferSetting key={`buffer-${lifecycleGeneration}`} value={s.bufferMin} locked={locked} onSaved={refreshSummary} />
            <PlanningSettings key={`planning-${lifecycleGeneration}`} preferExact={s.preferExact} projectAdminsOnly={s.projectAdminsOnly}
              locked={locked} onSaved={refreshSummary} />
          </Stack></Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}><Stack space="space.250">
            <Box xcss={card}>
              <CabDestination key={`cab-${lifecycleGeneration}`} projects={projects} reloadProjects={loadProjects} locked={locked} />
            </Box>
            <AiAgents />
            <Box xcss={card}>
              <Stack space="space.150">
                <Heading size="small">Housekeeping</Heading>
                <Text>Work items deleted in Jira stay on the schedule until Last Path untracks them.</Text>
                <Inline><LoadingButton appearance="subtle" isLoading={busy === 'untrack'} isDisabled={locked} onClick={() => setConfirmUntrack(true)}>Review unreadable work items</LoadingButton></Inline>
                {confirmUntrack ? (
                  <SectionMessage appearance="warning" title="Untrack work items Last Path cannot read?">
                    <Stack space="space.100">
                      <Text>They stop counting in every verdict, including work items only hidden from the app. Nothing changes in Jira.</Text>
                      <Inline space="space.100">
                        <LoadingButton appearance="warning" isDisabled={locked} onClick={untrackMissing}>Untrack them</LoadingButton>
                        <Button appearance="subtle" onClick={() => setConfirmUntrack(false)}>Cancel</Button>
                      </Inline>
                    </Stack>
                  </SectionMessage>
                ) : null}
                {msgAt('maint')}
                {errAt('maint')}
              </Stack>
            </Box>
          </Stack></Box>
        </TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
