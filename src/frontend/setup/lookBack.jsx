import React, { useEffect, useState } from 'react';
import { Box, Button, CodeBlock, Heading, Inline, Label, LoadingButton, Lozenge, SectionMessage, Select, Spinner, Stack, Text, xcss } from '@forge/react';
import { range } from '../../backend/time.js';
import { titleFindingNote, titleReadLine } from '../forms';
import { call, money, plural } from '../api';
import { Failure, Item, Rich, Small, TypedField } from '../parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const findingBox = xcss({ paddingBlockStart: 'space.100', borderTopWidth: 'border.width', borderTopStyle: 'solid', borderTopColor: 'color.border' });
const periods = [30, 90, 180].map((value) => ({ value, label: `Last ${value} days` }));
const limit = "Uses today's service map and the planned times in Jira. It cannot tell whether an outage really happened.";
const sampleLabel = 'Sample history (invented)';
const reasons = {
  noDates: 'without both planned dates',
  badDates: 'with invalid planned dates',
  noItems: 'without affected items',
  unmappedItems: 'with affected items missing from the service map',
  outsidePeriod: 'outside the period',
  declined: 'declined or cancelled',
};
const unavailable = {
  'no-map': 'Set up a service map in the Service map tab before looking back.',
  'demo-busy': 'Finish the demo operation on the Start tab before looking back.',
};

function resultLine({ checked, outages, period, partial }) {
  const when = `in the last ${period.days} days`;
  if (!checked) return `Last Path had no changes it could check ${when}.`;
  if (!outages) return `Last Path found no joint outage ${partial ? 'among the changes it checked ' : ''}${when}.`;
  const groups = plural(outages, 'pair or group', 'pairs or groups');
  return `In the last ${period.days} days, ${groups} of changes would have taken a service down together.`;
}

function Finding({ finding, sample, timeZone }) {
  const when = range(Date.parse(finding.start), Date.parse(finding.end), timeZone, { showUtc: true });
  // Each service with its own minutes, so that they match the hours beside them.
  const each = finding.serviceMinutes?.map((s, _, all) => `${s.unfixed ? 'up to ' : ''}${s.minutes} min${all.length > 1 ? ` on ${s.name}` : ''}`).join(', ');
  const minutes = each || (finding.services.length > 1 ? `on ${finding.services.length} services` : plural(finding.minutes, 'minute'));
  return (
    <Box xcss={findingBox}>
      <Stack space="space.050">
        <Rich weight="medium">{finding.services.join(', ')}</Rich>
        <Small>{`${when} (${minutes})`}</Small>
        {finding.changes.map((change) => (
          <Rich key={change.key}>{sample ? change.key : <Item c={change} />}{change.summary ? ` ${change.summary}` : ''}{change.itemsFromTitle ? ` · ${titleFindingNote}` : ''}</Rich>
        ))}
      </Stack>
    </Box>
  );
}

function LookBackResult({ result, timeZone }) {
  const [showSearch, setShowSearch] = useState(false);
  const notes = result.notes.filter((note) => note !== limit && note !== sampleLabel);
  const skipped = Object.entries(reasons).filter(([reason]) => result.skipped[reason]);
  return (
    <Stack space="space.100">
      <Rich weight="bold">{resultLine(result)}</Rich>
      {/* How much of the calendar this answer covers belongs beside the answer. */}
      <Text>{`Last Path checked ${plural(result.checked, 'change')} out of ${result.read} it read.`}</Text>
      {result.outages ? <Text>{`${plural(result.outageMinutes, 'minute')} of downtime across the affected services${result.costAtRisk ? `, up to ${money(result.costAtRisk)} (${result.costBasis})` : ''}.`}</Text> : null}
      {result.checked ? <Text>{`${plural(result.calendarWarnings, 'pair')} of changes overlapped on a service they share.`}</Text> : null}
      {result.findings.map((finding, index) => (
        <Finding key={`${finding.start}-${index}`} finding={finding} sample={result.sample} timeZone={result.timeZone || timeZone} />
      ))}
      {!result.sample && result.readFromTitle ? <Small>{titleReadLine(result.readFromTitle)}</Small> : null}
      {skipped.map(([reason, text]) => (
        <Small key={reason}>{`${plural(result.skipped[reason], 'change')} ${text}.`}</Small>
      ))}
      {result.partial ? (
        <SectionMessage title="Partial result" appearance="warning">
          <Text>The figures cover only the changes Last Path could check.</Text>
        </SectionMessage>
      ) : null}
      {notes.map((note) => <Small key={note}>{note}</Small>)}
      {result.searchRestricted ? <Small>Jira restricts part of the saved search for your account.</Small> : null}
      <Small>{limit}</Small>
      {result.search && !result.searchRestricted ? (
        <Inline><Button appearance="subtle" onClick={() => setShowSearch(!showSearch)}>{showSearch ? 'Hide the search Jira ran' : 'Show the search Jira ran'}</Button></Inline>
      ) : null}
      {showSearch && result.search && !result.searchRestricted ? <CodeBlock text={result.search} showLineNumbers={false} shouldWrapLongLines /> : null}
    </Stack>
  );
}

export function LookBack({ locked }) {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [runError, setRunError] = useState(null);
  const [jql, setJql] = useState('');
  const [days, setDays] = useState(90);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setStatusError(null);
    try {
      const saved = await call('lookBackStatus');
      setStatus(saved);
      setJql(saved.jql || '');
      setDays(saved.days || 90);
    } catch (e) { setStatusError(e.message); }
  };
  useEffect(() => { load(); }, []);

  const restricted = status?.searchRestricted && jql === status.jql;
  const blockedSearch = !status?.sample && (!jql.trim() || restricted);
  const run = async () => {
    if (busy || locked || blockedSearch || !status?.available) return;
    setBusy(true);
    setRunError(null);
    try {
      const result = await call('lookBack', status.sample ? { days } : { days, jql });
      if (!result) {
        await load();
        return;
      }
      setStatus({ ...status, jql, days, result, searchRestricted: false });
      setEditing(false);
    } catch (e) { setRunError(e.message); }
    finally { setBusy(false); }
  };

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Heading size="medium">Look back at your past changes</Heading>
          {status?.sample || status?.result?.sample ? <Lozenge appearance="new">{sampleLabel}</Lozenge> : null}
        </Inline>
        <Rich>See what Last Path would have flagged if it had checked your changes at their planned times.</Rich>
        {statusError ? <Failure title="Could not load look-back settings" error={statusError} onRetry={load} /> : null}
        {!status && !statusError ? <Inline space="space.100" alignBlock="center"><Spinner label="Loading look-back settings" /><Text>Loading look-back settings</Text></Inline> : null}
        {status && !status.available ? <Small>{unavailable[status.availabilityReason] || 'Connect a Jira change search above to look back at your past changes.'}</Small> : null}
        {status?.available ? (
          <Stack space="space.100">
            {!status.sample ? (
              <Stack space="space.050">
                <Inline><Button appearance="subtle" onClick={() => setEditing(!editing)}>{editing ? 'Hide the search' : 'Change the search'}</Button></Inline>
                {editing ? (
                  <Stack space="space.050">
                    <Label labelFor="lp-look-back-jql">Search for past changes (JQL)</Label>
                    <TypedField id="lp-look-back-jql" isLong isDisabled={busy || locked} value={jql} onChange={(e) => setJql(e.target.value)} />
                    <Small>The selected period also applies.</Small>
                    <Small>Last Path remembers this search when you run it.</Small>
                  </Stack>
                ) : null}
                {blockedSearch ? <Small>Enter a search for the work items you want to check.</Small> : null}
              </Stack>
            ) : null}
            <Inline space="space.100" alignBlock="end" shouldWrap>
              <Stack space="space.050">
                <Label labelFor="lp-look-back-period">Period</Label>
                <Select id="lp-look-back-period" options={periods} value={periods.find((p) => p.value === days)}
                  onChange={(p) => setDays(p.value)} isDisabled={busy || locked} isSearchable={false} />
              </Stack>
              <LoadingButton appearance="primary" isLoading={busy} isDisabled={busy || locked || blockedSearch} onClick={run}>Look back</LoadingButton>
            </Inline>
            {busy ? <Small>Checking past changes</Small> : null}
            {runError ? <Failure title="Could not look back" error={runError} /> : null}
            {!busy && !runError && status.result ? <LookBackResult result={status.result} timeZone={status.timeZone} /> : null}
          </Stack>
        ) : null}
      </Stack>
    </Box>
  );
}
