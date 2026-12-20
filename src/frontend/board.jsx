import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, EmptyState, Heading, Inline, Link, LinkButton, LoadingButton, Lozenge, SectionMessage,
  Spinner, Stack, Strong, Text, xcss,
} from '@forge/react';
import { call, appLinks, money } from './api';

const card = xcss({ padding: 'space.200', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'border.radius.200' });
const stat = xcss({ padding: 'space.150', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'border.radius.200', minWidth: '150px' });

const STATUS = {
  red: { text: 'Outage', appearance: 'removed' },
  planned: { text: 'Planned outage', appearance: 'moved' },
  amber: { text: 'No redundancy', appearance: 'moved' },
  green: { text: 'Safe', appearance: 'success' },
};

const Key = ({ k }) => <Link href={`/browse/${k}`}>{k}</Link>;

function Stat({ value, label, appearance }) {
  return (
    <Box xcss={stat}>
      <Stack space="space.050">
        <Heading size="large">{String(value)}</Heading>
        <Inline space="space.050" alignBlock="center">{appearance ? <Lozenge appearance={appearance}>{label}</Lozenge> : <Text>{label}</Text>}</Inline>
      </Stack>
    </Box>
  );
}

function Collision({ ev }) {
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="removed" isBold>Outage</Lozenge>
          <Strong>{ev.services.map((s) => s.name).join(' + ')} goes down</Strong>
          <Text>{ev.when}</Text>
        </Inline>
        <Inline space="space.100" shouldWrap>
          {ev.changes.map((c, i) => (
            <Inline key={c.key} space="space.050" alignBlock="center">
              {i > 0 ? <Strong>+</Strong> : null}
              <Key k={c.key} />
              <Text>{c.summary}</Text>
            </Inline>
          ))}
        </Inline>
        <Text>Each change is safe on its own. Together they cut the last path: <Strong>{ev.lastPath.join(' + ')}</Strong>.</Text>
        <Text>
          {ev.services.map((s) => `${s.name}: ${s.minutes} min, ${s.users.toLocaleString('en-US')} users`).join(' · ')} · about <Strong>{money(ev.costAtRisk)}</Strong> at risk
        </Text>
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
          <Strong>{ev.services.map((s) => s.name).join(', ')}</Strong>
          <Text>{ev.when}</Text>
        </Inline>
        <Inline space="space.100" shouldWrap>
          {ev.changes.map((c, i) => (
            <Inline key={c.key} space="space.050" alignBlock="center">{i > 0 ? <Strong>+</Strong> : null}<Key k={c.key} /><Text>{c.summary}</Text></Inline>
          ))}
        </Inline>
        <Text>Still up, but on a single path: one more failure in this window is an outage.</Text>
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
        <Key k={c.key} />
        <Text>{c.summary} takes {ev.services.map((s) => s.name).join(', ')} down on its own ({ev.when}). Approve it as downtime.</Text>
      </Inline>
    </Box>
  );
}

function Plan({ plan, onApply, onDiscard, applying }) {
  if (!plan.moves.length) {
    return <SectionMessage appearance="information" title="No re-slot found"><Text>No move inside the allowed maintenance windows removes these collisions.</Text></SectionMessage>;
  }
  const rows = plan.moves.map((m) => ({
    key: m.key,
    cells: [
      { key: 'k', content: <Key k={m.key} /> },
      { key: 's', content: <Text>{m.summary}</Text> },
      { key: 'f', content: <Text>{m.fromLabel}</Text> },
      { key: 't', content: <Strong>{m.toLabel}</Strong> },
      { key: 'w', content: <Text>{m.window}</Text> },
    ],
  }));
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">{`Proposed re-slot: ${plan.moves.length} move(s)`}</Heading>
        <Text>
          Outages {plan.before.collisions} → <Strong>{String(plan.after.collisions)}</Strong> · money at risk {money(plan.before.costAtRisk)} → <Strong>{money(plan.after.costAtRisk)}</Strong>. Every move stays inside a maintenance window and outside freezes.
        </Text>
        <DynamicTable head={{ cells: ['Change', 'Summary', 'From', 'To', 'Window'].map((h) => ({ key: h, content: h })) }} rows={rows} />
        <Inline space="space.100">
          <LoadingButton appearance="primary" isLoading={applying} onClick={onApply}>Apply all moves</LoadingButton>
          <Button appearance="subtle" onClick={onDiscard}>Discard</Button>
        </Inline>
        <Text>Applying updates the planned window and adds a comment with the reason to each moved work item.</Text>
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

  const load = async () => {
    try { setData(await call('board')); setError(null); } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); appLinks().then(setLinks).catch(() => null); }, []);

  const propose = async () => {
    setBusy(true); setNotice(null);
    try { setPlan(await call('propose')); } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const apply = async () => {
    setBusy(true);
    try {
      const r = await call('apply', { planId: plan.id });
      setNotice(`Moved ${r.applied.map((a) => `${a.key} to ${a.toLabel}`).join('; ')}. Each work item has a comment explaining why.`);
      setPlan(null);
      await load();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };

  if (error && !data) return <SectionMessage appearance="error" title="Last Path could not load"><Text>{error}</Text></SectionMessage>;
  if (!data) return <Spinner label="Loading the change schedule" />;
  if (data.empty) {
    return (
      <EmptyState
        header="No changes are tracked yet"
        description="A Jira admin can load a ready-made demo (45 configuration items, 8 business services, 25 planned changes) in one click on the Last Path setup page."
        primaryAction={links.setup ? <LinkButton appearance="primary" href={links.setup}>Open Last Path setup</LinkButton> : null}
      />
    );
  }

  const t = data.totals;
  const safe = data.changes.filter((c) => c.status === 'green').length;
  const rows = data.changes.map((c) => ({
    key: c.key,
    cells: [
      { key: 'k', content: <Key k={c.key} /> },
      { key: 's', content: <Text>{c.summary}</Text> },
      { key: 'w', content: <Text>{c.when}</Text> },
      { key: 'c', content: <Text>{c.cis.join(', ')}</Text> },
      { key: 'st', content: <Lozenge appearance={STATUS[c.status].appearance}>{STATUS[c.status].text}</Lozenge> },
      { key: 'p', content: <Text>{c.partners.join(', ')}</Text> },
    ],
  }));

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>Two changes that are each safe can take a service down together. Last Path reads every service&apos;s redundancy and shows only the overlaps that cut its last working path. Times include a 30-minute rollback buffer after each change.</Text>
      </Stack>
      <Inline space="space.200" shouldWrap>
        <Stat value={t.naive} label="calendar overlap warnings" />
        <Stat value={t.collisions} label="real outages" appearance="removed" />
        <Stat value={t.exposures} label="no redundancy left" appearance="moved" />
        <Stat value={t.alone} label="planned outage" appearance="default" />
        <Stat value={safe} label="safe changes" appearance="success" />
      </Inline>
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      {notice ? <SectionMessage appearance="success" title="Re-slot applied"><Text>{notice}</Text></SectionMessage> : null}
      {t.collisions > 0 && !plan ? (
        <SectionMessage appearance="warning" title={`${t.collisions} combination(s) of changes take a service down · about ${money(t.costAtRisk)} at risk`}>
          <Stack space="space.100">
            <Text>Of {t.naive} overlap warnings a change calendar would show, these are the ones that matter.</Text>
            <Inline><LoadingButton appearance="primary" isLoading={busy} onClick={propose}>Plan re-slot</LoadingButton></Inline>
          </Stack>
        </SectionMessage>
      ) : null}
      {t.collisions === 0 ? <SectionMessage appearance="success" title="No change combination takes a service down"><Text>{`${t.changes} tracked changes checked against every service's redundancy.`}</Text></SectionMessage> : null}
      {plan ? <Plan plan={plan} onApply={apply} onDiscard={() => setPlan(null)} applying={busy} /> : null}
      {data.windows.map((w) => (
        <Stack key={w.id} space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Heading size="small">{w.label}</Heading>
            <Text>{`${w.changes.length} changes · ${w.naive} calendar overlap warnings`}</Text>
          </Inline>
          {w.collisions.map((ev) => <Collision key={ev.id} ev={ev} />)}
          {w.exposures.map((ev) => <Exposure key={ev.id} ev={ev} />)}
          {w.alone.map((ev) => <Planned key={ev.id} ev={ev} />)}
          {!w.collisions.length && !w.exposures.length && !w.alone.length ? <Text>Every change in this window is safe as scheduled.</Text> : null}
        </Stack>
      ))}
      <Stack space="space.100">
        <Heading size="small">All tracked changes</Heading>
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
