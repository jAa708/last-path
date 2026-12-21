import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, EmptyState, Heading, Inline, Link, LinkButton, LoadingButton, Lozenge, SectionMessage,
  Spinner, Stack, Strong, Text, xcss,
} from '@forge/react';
import { call, appLinks, money, SETUP_PATH } from './api';
import { Diagrams, Timeline, useRovo, AskCabPrep } from './parts';

const card = xcss({ padding: 'space.200', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium' });
const stat = xcss({ padding: 'space.150', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium', minWidth: '150px' });

const STATUS = {
  red: { text: 'Outage', appearance: 'removed' },
  planned: { text: 'Planned outage', appearance: 'default' },
  amber: { text: 'No redundancy left', appearance: 'moved' },
  green: { text: 'Safe', appearance: 'success' },
};

const Item = ({ c }) => (c.key ? <Link href={`/browse/${c.key}`}>{c.key}</Link> : <Text>restricted</Text>);

function Changes({ list }) {
  return (
    <Inline space="space.100" shouldWrap>
      {list.map((c, i) => (
        <Inline key={`${c.key}-${i}`} space="space.050" alignBlock="center">
          {i > 0 ? <Text>+</Text> : null}
          <Item c={c} />
          <Text>{c.summary}</Text>
        </Inline>
      ))}
    </Inline>
  );
}

function Stat({ value, label, appearance }) {
  return (
    <Box xcss={stat}>
      <Stack space="space.050">
        <Heading size="large">{String(value)}</Heading>
        {appearance ? <Lozenge appearance={appearance}>{label}</Lozenge> : <Text>{label}</Text>}
      </Stack>
    </Box>
  );
}

function Collision({ ev, rovo }) {
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="removed" isBold>Outage</Lozenge>
          <Text><Strong>{`${ev.services.map((s) => s.name).join(' + ')} goes down`}</Strong></Text>
          <Text>{ev.when}</Text>
        </Inline>
        <Changes list={ev.changes} />
        <Text>
          {ev.someMemberAlone ? 'Together these changes cut every working path: ' : 'Each change is safe on its own. Together they cut every working path: '}
          <Strong>{ev.lastPath.join(' and ')}</Strong>{' are down at the same time.'}
        </Text>
        {!ev.calendarFlags ? <Text>A change calendar does not warn about this one: the changes do not overlap in planned time, only within the rollback buffer.</Text> : null}
        {ev.services.filter((s) => s.alternatives && s.alternatives.length > 1).map((s) => <Text key={`alt-${s.id}`}>{`For ${s.name}, any of these is enough: ${s.alternatives.map((a) => a.join(' + ')).join(' · ')}.`}</Text>)}
        {!ev.services.some((s) => s.alternatives && s.alternatives.length) && ev.alternatives.length > 1 ? <Text>{`Any of these combinations is enough: ${ev.alternatives.map((a) => a.join(' + ')).join(' · ')}.`}</Text> : null}
        {ev.alternativesComplete === false ? <Text>Other combinations of these changes may also be enough.</Text> : null}
        <Text>
          {ev.services.map((s) => `${s.name}: ${s.minutes} min, ${s.users.toLocaleString('en-US')} users`).join(' · ')} · about <Strong>{money(ev.costAtRisk)}</Strong> at risk
        </Text>
        {ev.runUps && ev.runUps.length ? <Text>{`Just before and after the outage: ${ev.runUps.map((r) => `${r.changes.join(' + ')} leave ${r.services.map((s) => `${s.name} with no spare for ${s.minutes} min`).join(', ')}`).join('; ')}.`}</Text> : null}
        <Diagrams list={ev.diagrams} />
        <Inline><AskCabPrep enabled={rovo} text="Ask CAB Prep about this" prompt={`Explain why ${ev.changes.map((c) => c.key || 'a restricted change').join(' + ')} take ${ev.services.map((s) => s.name).join(', ')} down ${ev.when}, and what we can do about it.`} /></Inline>
      </Stack>
    </Box>
  );
}

function Exposure({ ev }) {
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="moved" isBold>No redundancy left</Lozenge>
          <Text><Strong>{ev.services.map((s) => s.name).join(', ')}</Strong></Text>
          <Text>{ev.when}</Text>
        </Inline>
        <Changes list={ev.changes} />
        <Text>{`Still up, but with no spare: everything now depends on ${ev.singlePoints.join(', ')}. One more failure in this window is an outage.`}</Text>
        <Diagrams list={ev.diagrams} />
      </Stack>
    </Box>
  );
}

function Planned({ ev }) {
  const c = ev.changes[0];
  return (
    <Box xcss={card}>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance="default">Planned outage</Lozenge>
        <Item c={c} />
        <Text>{`${c.summary} takes ${ev.services.map((s) => s.name).join(', ')} down on its own (${ev.when}). Approve it as downtime.`}</Text>
      </Inline>
    </Box>
  );
}

function Plan({ plan, onApply, onDiscard, applying }) {
  if (!plan.moves.length) {
    return (
      <SectionMessage appearance="information" title="No re-slot found">
        <Text>{`${plan.before && plan.before.collisions ? 'No move inside the allowed maintenance windows (and outside freezes) removes these outages without creating another.' : 'No move inside the allowed maintenance windows (and outside freezes) restores this redundancy without creating an outage.'} Changes that have already started, and work items you cannot see, are never moved.${plan.truncated ? ' The search stopped at its time limit before trying every slot; try again later or move some changes first.' : ''}${plan.searchLimited ? ` ${plan.untried} case(s) were not fully searched.` : ''}`}</Text>
      </SectionMessage>
    );
  }
  const rows = plan.moves.map((m) => ({
    key: m.id,
    cells: [
      { key: 'why', content: m.kind === 'redundancy' ? <Lozenge appearance="moved">Restores redundancy</Lozenge> : <Lozenge appearance="removed">Removes an outage</Lozenge> },
      { key: 'k', content: <Item c={m} /> },
      { key: 's', content: <Text>{m.summary}</Text> },
      { key: 'f', content: <Text>{m.fromLabel}</Text> },
      { key: 't', content: <Text><Strong>{m.toLabel}</Strong></Text> },
      { key: 'w', content: <Text>{m.window}</Text> },
    ],
  }));
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">{`Proposed re-slot: ${plan.moves.length} move(s)`}</Heading>
        <Text>
          {`Outages ${plan.before.collisions} → ${plan.after.collisions} · money at risk ${money(plan.before.costAtRisk)} → ${money(plan.after.costAtRisk)} · no redundancy left ${plan.before.exposures} → ${plan.after.exposures}. Every move stays inside a maintenance window and outside freezes. Times ${plan.zone}.`}
        </Text>
        {plan.newExposures.length ? (
          <Text>{`After the moves, ${plan.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no spare`).join('; ')} (still up).`}</Text>
        ) : null}
        {plan.truncated ? <Text>The search stopped at its time limit on this busy schedule. Apply these moves, then plan again to continue.</Text> : null}
        {plan.searchLimited ? <Text>{`${plan.untried} case(s) were not fully searched (too many candidate slots); plan again after applying to keep going.`}</Text> : null}
        {plan.unsolved ? <Text>{`${plan.unsolved} outage(s) have no allowed move inside the maintenance windows; they need a decision at the CAB.`}</Text> : null}
        <DynamicTable head={{ cells: ['Purpose', 'Change', 'Summary', 'From', 'To', 'Window'].map((h) => ({ key: h, content: h })) }} rows={rows} />
        <Inline space="space.100">
          <LoadingButton appearance="primary" isLoading={applying} onClick={onApply}>Apply all moves</LoadingButton>
          <Button appearance="subtle" onClick={onDiscard}>Discard</Button>
        </Inline>
        <Text>Applying updates each planned window in Last Path and adds a comment with the reason to each moved work item (an internal note in Jira Service Management projects). Only you can apply this plan, once, within an hour, and only if the schedule has not changed since.</Text>
      </Stack>
    </Box>
  );
}

const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [links, setLinks] = useState({});
  const [pack, setPack] = useState(null);
  const [packing, setPacking] = useState(false);
  const rovo = useRovo();

  const load = async () => {
    try { setData(await call('board')); } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks); }, []);

  const propose = async () => {
    setBusy(true); setNotice(null); setError(null);
    try { setPlan(await call('propose')); } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const apply = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const r = await call('apply', { planId: plan.id });
      const failed = r.applied.filter((a) => !a.commented).map((a) => a.key || 'a restricted item');
      setNotice(`Moved ${r.applied.map((a) => `${a.key || 'a restricted item'} to ${a.toLabel}`).join('; ')} (${r.zone}).${failed.length ? ` The comment could not be added on ${failed.join(', ')}.` : ' Each moved work item has a comment explaining why.'}`);
      setPlan(null);
      await load();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const makePack = async () => {
    if (packing) return;
    setPacking(true); setError(null); setPack(null);
    try { setPack(await call('cabPack', {})); } catch (e) { setError(e.message); }
    setPacking(false);
  };
  const refresh = async () => { setError(null); setNotice(null); setPlan(null); setData(null); await load(); };

  if (error && !data) return <SectionMessage appearance="error" title="Last Path could not load"><Text>{error}</Text></SectionMessage>;
  if (!data) return <Spinner label="Loading the change schedule" />;
  if (data.empty) {
    return (
      <EmptyState
        header="No changes are tracked yet"
        description={`A Jira administrator can load a ready-made demo in one click (45 configuration items, 8 business services, 25 planned changes): ${SETUP_PATH}. You can also add any work item to the schedule from the Last Path section in its right sidebar.`}
        primaryAction={links.setup ? <LinkButton appearance="primary" href={links.setup}>Open Last Path setup</LinkButton> : null}
      />
    );
  }

  const t = data.totals;
  const rows = data.changes.map((c) => ({
    key: c.id,
    cells: [
      { key: 'k', content: <Item c={c} /> },
      { key: 's', content: <Text>{c.summary}</Text> },
      { key: 'w', content: <Text>{c.when}</Text> },
      { key: 'c', content: <Text>{`${c.cis.join(', ')}${c.unknownCis && c.unknownCis.length ? ` (not in the map, not checked: ${c.unknownCis.join(', ')})` : ''}`}</Text> },
      { key: 'st', content: <Lozenge appearance={STATUS[c.status].appearance}>{STATUS[c.status].text}</Lozenge> },
      { key: 'p', content: <Text>{c.partners.join(', ')}</Text> },
    ],
  }));

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>{`Two changes that are each safe can take a service down together. Last Path reads every service's redundancy and shows only the combinations of changes that cut every working path of a service. Times are ${data.zone}. Verdicts include a ${data.bufferMin}-minute rollback buffer after each change; calendar warnings use planned times only.`}</Text>
        <Text>{`Open any work item: the Last Path section in its right sidebar shows its verdict, or adds it to the schedule. Search with JQL: lastPathVerdict = outage.${data.freezes.length ? ` Freezes: ${data.freezes.map((f) => `${f.name} (${f.when})`).join('; ')}.` : ''}`}</Text>
      </Stack>
      <Inline space="space.200" shouldWrap>
        <Stat value={t.naive} label="calendar overlap warnings" />
        <Stat value={t.collisions} label="real outages" appearance="removed" />
        <Stat value={t.exposures} label="no redundancy left" appearance="moved" />
        <Stat value={t.alone} label="planned outage" appearance="default" />
        <Stat value={t.safe} label="safe changes" appearance="success" />
      </Inline>
      <Inline space="space.100" shouldWrap>
        <Button appearance="subtle" onClick={refresh}>Refresh</Button>
        <LoadingButton appearance="subtle" isLoading={packing} onClick={makePack}>Create CAB pack</LoadingButton>
        <AskCabPrep enabled={rovo} text="Prepare the CAB with Rovo" prompt="Prepare this week's CAB" />
      </Inline>
      {pack ? <SectionMessage appearance="success" title="CAB pack created"><Text>Created <Link href={`/browse/${pack.key}`}>{pack.key}</Link>{` with the outages, the cases with no spare left, the planned outages and the facts to verify${pack.shortened ? ' (long tables shortened; the board has the rest)' : ''}, linked to ${pack.links} change(s).${pack.linkPermission === false ? ' It is not linked to the changes because you cannot link work items in that project.' : ''}`}</Text></SectionMessage> : null}
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      {data.visibilityFailed ? <SectionMessage appearance="warning" title="Work items are not named"><Text>Jira could not confirm which work items you can see, so Last Path shows the findings without naming any work item. Try Refresh in a moment.</Text></SectionMessage> : null}
      {notice ? <SectionMessage appearance="success" title="Re-slot applied"><Text>{notice}</Text></SectionMessage> : null}
      {t.collisions > 0 && !plan ? (
        <SectionMessage appearance="warning" title={`${t.collisions} combination(s) of changes take a service down · about ${money(t.costAtRisk)} at risk`}>
          <Stack space="space.100">
            <Text>{`A change calendar shows ${t.naive} overlap warnings between changes on the same service. These combinations are the ones that cut every working path of a service.`}</Text>
            <Inline><LoadingButton appearance="primary" isLoading={busy} onClick={propose}>Plan re-slot</LoadingButton></Inline>
          </Stack>
        </SectionMessage>
      ) : null}
      {t.collisions === 0 ? (
        <SectionMessage appearance="success" title="No combination of upcoming changes takes a service down">
          <Stack space="space.100">
            <Text>{`${t.changes} upcoming changes checked against every service's redundancy.${t.exposures ? ` ${t.exposures} still leave a service with no spare (amber below).` : ''}`}</Text>
            {t.exposures && !plan ? <Inline><LoadingButton isLoading={busy} onClick={propose}>Plan re-slot to restore redundancy</LoadingButton></Inline> : null}
          </Stack>
        </SectionMessage>
      ) : null}
      {plan ? <Plan plan={plan} onApply={apply} onDiscard={() => setPlan(null)} applying={busy} /> : null}
      {data.facts && data.facts.length ? (
        <Box xcss={card}>
          <Stack space="space.100">
            <Heading size="small">Facts to verify before the CAB</Heading>
            <Text>These verdicts rest on the redundancy recorded in the service map. If one of these numbers is wrong, the verdicts change:</Text>
            {data.facts.map((f, i) => <Text key={`${f.groupId}-${f.variantK}-${i}`}>{`• ${f.sentence}`}</Text>)}
            {data.factsTruncated ? <Text>Only part of the map was tested in the time available; other groups may matter too.</Text> : null}
          </Stack>
        </Box>
      ) : null}
      {data.windows.map((w) => (
        <Stack key={w.id} space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Heading size="small">{w.label}</Heading>
            <Text>{`${w.changes} changes · ${w.naive} calendar overlap warnings`}</Text>
          </Inline>
          <Timeline t={w.timeline} />
          {w.collisions.map((ev) => <Collision key={ev.id} ev={ev} rovo={rovo} />)}
          {w.exposures.map((ev) => <Exposure key={ev.id} ev={ev} />)}
          {w.alone.map((ev) => <Planned key={ev.id} ev={ev} />)}
          {!w.collisions.length && !w.exposures.length && !w.alone.length ? <Text>Every change in this window is safe as scheduled.</Text> : null}
        </Stack>
      ))}
      <Stack space="space.100">
        <Heading size="small">Upcoming tracked changes</Heading>
        {data.hiddenCount ? <Text>{`${data.hiddenCount} tracked change(s) are work items you cannot see; they count in the verdicts but are not listed or named.`}</Text> : null}
        {data.missingCount ? <Text>{`${data.missingCount} tracked change(s) could not be read by Last Path at its last check (deleted in Jira, or hidden from the app). They still count in the verdicts; a Jira administrator can untrack them in Last Path setup.`}</Text> : null}
        {data.pastCount ? <Text>{`${data.pastCount} finding(s) about changes that already happened are not shown.`}</Text> : null}
        <DynamicTable
          head={{ cells: ['Key', 'Summary', 'Planned', 'Configuration items', 'Verdict', 'Combines with'].map((h) => ({ key: h, content: h })) }}
          rows={rows}
          rowsPerPage={30}
        />
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
