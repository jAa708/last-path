import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Checkbox, Code, DynamicTable, EmptyState, Heading, Icon, Inline, Link, LinkButton, LoadingButton,
  SectionMessage, SectionMessageAction, Stack, Text, xcss,
} from '@forge/react';
import { batchName, bookingNote, impactMinutes, rateNote, riskAmount, moveNotice, rollingMessage, syncLine, syncTone } from './forms';
import { call, appLinks, goTo, money, plural, verdictOf, MODULES, SETUP_PATH } from './api';
import { Changes, Diagrams, Failure, Item, Loading, Rich, StatusIcon, Timeline, useRovo, AskCabPrep } from './parts';
import { StatusLabel } from './statusLabel';

// ---------------------------------------------------------------- styles
const edge = (color) => xcss({
  padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised',
  boxShadow: 'elevation.shadow.raised', borderLeftStyle: 'solid', borderLeftWidth: '4px', borderLeftColor: color,
});
const CARD = {
  red: edge('color.border.danger'), amber: edge('color.border.warning'), planned: edge('color.border.discovery'),
  plain: xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' }),
};
const tile = (color, sunken) => xcss({
  paddingBlock: 'space.150', paddingInline: 'space.200', minWidth: '150px', borderRadius: 'radius.large',
  backgroundColor: sunken ? 'elevation.surface.sunken' : 'elevation.surface.raised',
  ...(sunken ? {} : { boxShadow: 'elevation.shadow.raised' }),
  borderLeftStyle: 'solid', borderLeftWidth: '4px', borderLeftColor: color,
});
const TILE = {
  calendar: tile('color.border', true), red: tile('color.border.danger'), amber: tile('color.border.warning'),
  planned: tile('color.border.discovery'), green: tile('color.border.success'), unchecked: tile('color.border.bold'),
};
const prose = xcss({ maxWidth: '980px' });
const SYNC_PASSES = 5; // continue the Jira mirror at most this many times per load, a few seconds apart
const RANK = { red: 0, amber: 1, planned: 2, unchecked: 3, green: 4, done: 5 };

// ---------------------------------------------------------------- pieces
function Stat({ value, label, tone }) {
  return (
    <Box xcss={TILE[tone]}>
      <Stack space="space.050">
        <Heading size="large" as="div">{String(value)}</Heading>
        <Text size="small" color="color.text.subtle">{label}</Text>
      </Stack>
    </Box>
  );
}

const Small = ({ children }) => <Text size="small" color="color.text.subtle">{children}</Text>;

function CardTitle({ status, title, when }) {
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <StatusIcon status={status} />
        <Text size="large" weight="bold">{title}</Text>
      </Inline>
      {when ? <Text color="color.text.subtle">{when}</Text> : null}
    </Stack>
  );
}

const serviceNames = (ev, sep) => ev.services.map((s) => s.name).join(sep);
const goesDown = (ev) => ev.rollingAlternatives
  ? `${serviceNames(ev, ', ')} can go down in different rolling phases`
  : `${serviceNames(ev, ' + ')} ${ev.services.length > 1 ? 'go' : 'goes'} down`;
const RollingNote = ({ ev }) => ev.rollingFallback ? <Box><Text color="color.text.warning">{rollingMessage(ev)}</Text></Box> : null;
const alternativesText = (list) => list.map((a) => a.join(' + ')).join(', or ');
const DiagramsNote = ({ n }) => (n ? <Small>{`${plural(n, 'more service diagram')} did not fit here; open the work items for the full picture.`}</Small> : null);

function Collision({ ev, rovo, repeated }) {
  const perService = ev.services.filter((s) => s.alternatives && s.alternatives.length > 1);
  const unproven = ev.services.filter((s) => s.alternativesComplete === false && !(s.alternatives && s.alternatives.length));
  // “Each change is safe on its own” only when every member was fully checked and none is a planned outage alone.
  const lead = ev.someMemberAlone || ev.allMembersChecked !== true || ev.rollingFallback
    ? 'Together these changes cut every working path: '
    : 'Each change is safe on its own. Together they cut every working path: ';
  return (
    <Box xcss={CARD.red}>
      <Stack space="space.150">
        <CardTitle status="red" title={ev.coveredByPlanned ? `During planned downtime: ${goesDown(ev)}` : goesDown(ev)} when={ev.when} />
        {repeated ? <Small>This outage also appears in an earlier section. The board counts it once.</Small> : null}
        <RollingNote ev={ev} />
        {ev.coveredByPlanned ? <Small>A single change can take this service down at this time. These changes can also take it down together. The minutes and cost are counted once, under the planned outage.</Small> : null}
        {ev.rollingAlternatives ? <Small>Minutes and users are shown per service. The cost reflects the worst single scenario.</Small> : null}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>{ev.services.map((s) => `${s.name} · ${s.users.toLocaleString('en-US')} users · ${impactMinutes(s)}`).join(' · ')}</Text>
          {ev.coveredByPlanned ? <StatusLabel appearance="new">counted under the planned outage</StatusLabel> : <StatusLabel appearance="removed">{`${riskAmount(ev, money, 'about ')} at risk`}</StatusLabel>}
        </Inline>
        {ev.costBasis && !ev.coveredByPlanned ? <Small>{ev.costBasis}</Small> : null}
        <Changes list={ev.changes} />
        {ev.downtimeText ? <Text>{ev.downtimeText}</Text> : null}
        {ev.rollingCuts ? <Box><Text>{ev.rollingCuts}</Text></Box> : ev.lastPath && ev.lastPath.length
          ? <Rich>{lead}<Text as="strong">{ev.lastPath.join(' and ')}</Text>{' are down at the same time.'}</Rich>
          : <Text>These changes are active while the service is down; Last Path did not prove which combination is enough.</Text>}
        {unproven.length ? <Small>{`For ${unproven.map((s) => s.name).join(', ')}, some of these changes may contribute; not every combination was proven in the time available.`}</Small> : null}
        {ev.allMembersChecked === false ? <Small>Some of these changes also take down items outside the service map; those parts are not checked.</Small> : null}
        <Diagrams list={ev.diagrams} />
        <DiagramsNote n={ev.diagramsOmitted} />
        {perService.map((s) => <Small key={`alt-${s.id}`}>{`For ${s.name}, any one of these is enough: ${alternativesText(s.alternatives)}.`}</Small>)}
        {!ev.services.some((s) => s.alternatives && s.alternatives.length) && ev.alternatives && ev.alternatives.length > 1 ? <Small>{`Any one of these is enough: ${alternativesText(ev.alternatives)}.`}</Small> : null}
        {ev.alternativesComplete === false ? <Small>Other combinations of these changes may also be enough.</Small> : null}
        {ev.runUps && ev.runUps.length ? <Small>{`No redundancy left around this outage · ${ev.runUps.map((r) => r.text).join('. ')}.`}</Small> : null}
        {(ev.plannedOverlap === undefined ? !ev.calendarFlags : ev.plannedOverlap === false) ? <Small>A plain overlap check misses this one: the changes do not overlap in planned time, only within the rollback buffer.</Small> : null}
        <Inline><AskCabPrep enabled={rovo} text="Ask CAB Prep about this" prompt={`Explain the possible outages for ${serviceNames(ev, ', ')} ${ev.when} involving ${ev.changes.map((c) => c.key || 'a restricted change').join(', ')}. Which combinations are enough and what can we do about them?`} /></Inline>
      </Stack>
    </Box>
  );
}

function Exposure({ ev }) {
  return (
    <Box xcss={CARD.amber}>
      <Stack space="space.150">
        <CardTitle status="amber" title={`No redundancy left · ${serviceNames(ev, ', ')}`} when={ev.when} />
        <RollingNote ev={ev} />
        <Changes list={ev.changes} />
        {ev.downtimeText ? <Text>{ev.downtimeText}</Text> : null}
        <Text>{ev.phaseText || `Still up, but with no spare: everything now depends on ${ev.singlePoints.join(', ')}. One more failure in this window is an outage.`}</Text>
        <Diagrams list={ev.diagrams} />
        <DiagramsNote n={ev.diagramsOmitted} />
        <Small>A single change that uses a group&apos;s own spare is normal maintenance and stays Safe; only combinations are flagged.</Small>
      </Stack>
    </Box>
  );
}

function Planned({ ev }) {
  const c = ev.changes[0] || {};
  const effect = ev.rollingAlternatives ? `can take down ${serviceNames(ev, ', ')} in different rolling phases` : `takes ${serviceNames(ev, ', ')} down on its own`;
  return (
    <Box xcss={CARD.planned}>
      <Stack space="space.100">
        <CardTitle status="planned" title={`Planned outage · ${serviceNames(ev, ', ')}`} when={ev.when} />
        <RollingNote ev={ev} />
        {batchName(c) ? <Small>{batchName(c)}</Small> : null}
        {c.labelWarning ? <Text color="color.text.warning">{c.labelWarning}</Text> : null}
        {c.key
          ? <Rich><Item c={c} />{` ${c.summary || ''} ${effect}. Approve it as downtime.`}</Rich>
          : <Text>{`${c.summary || 'A change you cannot see'} ${effect}. Approve it as downtime.`}</Text>}
      </Stack>
    </Box>
  );
}

function Delta({ label, from, to, good }) {
  return (
    <Inline space="space.075" alignBlock="center" shouldWrap>
      <Text size="small" color="color.text.subtle">{label}</Text>
      <Inline space="space.075" alignBlock="center">
        <StatusLabel appearance={good ? 'removed' : 'default'}>{String(from)}</StatusLabel>
        <Icon glyph="arrow-right" label="to" size="small" />
        <StatusLabel appearance={good ? 'success' : 'default'}>{String(to)}</StatusLabel>
      </Inline>
    </Inline>
  );
}

function PlanNotes({ plan }) {
  const hasMoves = plan.moves && plan.moves.length > 0;
  return (
    <Stack space="space.050">
      {plan.warning ? <Box><Text color="color.text.warning">{plan.warning}</Text></Box> : null}
      {plan.newExposures && plan.newExposures.length ? <Box><Text>{`After the moves, ${plan.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no redundancy left`).join('. ')} (still up).${plan.newExposuresOmitted ? ` And ${plural(plan.newExposuresOmitted, 'more combination')} with no redundancy left.` : ''}`}</Text></Box> : null}
      {plan.truncated && !plan.rollingFallback ? <Box><Text>{hasMoves ? 'The search stopped at its time limit on this busy schedule. Apply these moves, then plan again to continue.' : 'The search stopped at its time limit on this busy schedule. Try again later, or move some changes by hand first.'}</Text></Box> : null}
      {plan.searchLimited ? <Box><Text>{`${plural(plan.untried || 0, 'case')} could not be fully searched (too many candidate slots)${hasMoves ? '; plan again after applying to keep going' : ''}.`}</Text></Box> : null}
      {plan.unsolved ? <Box><Text>{`${plural(plan.unsolved, 'outage')} ${plan.unsolved === 1 ? 'has' : 'have'} no allowed move inside the maintenance windows; ${plan.unsolved === 1 ? 'it needs' : 'they need'} a decision at the CAB.`}</Text></Box> : null}
      {plan.unsolvedExposures ? <Box><Text>{`${plural(plan.unsolvedExposures, 'combination')} with no redundancy left could not be fixed by a move.`}</Text></Box> : null}
      {plan.pinnedCount ? <Box><Text>{plan.pinnedCount === 1 ? '1 pinned change stays where it is.' : `${plan.pinnedCount} pinned changes stay where they are.`}</Text></Box> : null}
      {plan.lockedCount ? <Box><Small>{`${plural(plan.lockedCount, 'upcoming change')} ${plan.lockedCount === 1 ? 'counts' : 'count'} in the analysis but cannot be moved by you.`}</Small></Box> : null}
    </Stack>
  );
}

function Purpose({ m }) {
  const purpose = m.effect || m.kind;
  if (purpose === 'free') return <StatusLabel appearance="inprogress">Frees a slot</StatusLabel>;
  if (m.partial) return <StatusLabel appearance="moved">Partial improvement</StatusLabel>;
  return purpose === 'redundancy' ? <StatusLabel appearance="inprogress">Restores redundancy</StatusLabel> : <StatusLabel appearance="success">Removes an outage</StatusLabel>;
}

function Plan({ plan, onApply, onDiscard, onReplan, applying, boardExposures }) {
  // The parent keys this card by plan id. Each new proposal starts fully selected.
  const [moveIds, setMoveIds] = useState(() => plan.moves.map((m) => m.id));
  // Re-selecting the first move keeps it first. The plan order is the
  // sequence whose intermediate schedules were checked by Last Path.
  const toggle = (id) => setMoveIds((ids) => plan.moves.map((m) => m.id).filter((x) => x === id ? !ids.includes(x) : ids.includes(x)));
  if (!plan.moves.length) {
    const actions = [
      <SectionMessageAction key="again" onClick={onReplan}>Plan again</SectionMessageAction>,
      <SectionMessageAction key="dismiss" onClick={onDiscard}>Dismiss</SectionMessageAction>,
    ];
    const limited = plan.truncated || plan.searchLimited;
    return (
      <SectionMessage appearance="information" title={limited ? 'No move found within the search limits' : 'No re-slot found'} actions={actions}>
        <Stack space="space.050">
          {!limited ? <Text>{plan.before && plan.before.collisions
            ? 'No move inside the allowed maintenance windows (and outside freezes) removes these outages without creating another.'
            : 'No move inside the allowed maintenance windows (and outside freezes) restores this redundancy without creating an outage.'}</Text> : null}
          <Box><Text>Changes that have already started, start within 30 minutes, or that you cannot see or edit are never moved.</Text></Box>
          <PlanNotes plan={plan} />
        </Stack>
      </SectionMessage>
    );
  }
  const rows = plan.moves.map((m) => ({
    key: m.id,
    cells: [
      { key: 'k', content: <Stack space="space.050">{m.kind === 'exact' ? <Text weight="bold">Set an exact time</Text> : null}<Checkbox label={m.key} isChecked={moveIds.includes(m.id)} isDisabled={applying} onChange={() => toggle(m.id)} /></Stack> },
      { key: 'why', content: <Purpose m={m} /> },
      { key: 's', content: <Stack space="space.025"><Link href={`/browse/${m.key}`}>{m.summary}</Link>{batchName(m) ? <Small>{batchName(m)}</Small> : null}{m.labelWarning ? <Text color="color.text.warning">{m.labelWarning}</Text> : null}{m.reason ? <Box><Small>{m.reason}</Small></Box> : null}{m.coverage ? <Box><Text color="color.text.warning">{m.coverage}</Text></Box> : null}</Stack> },
      { key: 'f', content: <Text as="strike" color="color.text.subtle">{m.fromLabel}</Text> },
      { key: 't', content: <Text weight="bold">{m.toLabel}</Text> },
      { key: 'w', content: <Text>{m.window}</Text> },
    ],
  }));
  const n = plan.moves.length;
  const selected = moveIds.length;
  const writesJira = plan.moves.some((m) => moveIds.includes(m.id) && m.writesJira);
  const head = [['Owners agreed', 16], ['Purpose', 14], ['Summary', 22], ['From', 17], ['To', 17], ['Window', 14]].map(([h, w]) => ({ key: h, content: h, width: w }));
  return (
    <Box xcss={CARD.plain}>
      <Stack space="space.200">
        <Inline space="space.100" alignBlock="center">
          <Icon glyph="calendar" color="color.icon.brand" label="" />
          <Heading size="small">{`Proposed re-slot: ${plural(n, 'move')}`}</Heading>
        </Inline>
        {selected !== n ? <Box><Text>These estimates cover the full plan. Last Path will recalculate the outcome for the moves you apply.</Text></Box> : null}
        <Inline space="space.300" alignBlock="center" shouldWrap>
          <Delta label="Outages" from={plan.before.collisions} to={plan.after.collisions} good={plan.after.collisions < plan.before.collisions} />
          <Delta label="At risk" from={riskAmount(plan.before, money)} to={riskAmount(plan.after, money)} good={plan.after.costAtRisk < plan.before.costAtRisk} />
          <Delta label="Combinations with no redundancy left" from={plan.before.exposures} to={plan.after.exposures} good={plan.after.exposures < plan.before.exposures} />
        </Inline>
        {plan.before.unfixed ? <Small>{`Before · ${bookingNote(plan.before)}`}</Small> : null}
        {plan.after.unfixed ? <Small>{`After · ${bookingNote(plan.after)}`}</Small> : null}
        {plan.before.costBasis || plan.after.costBasis ? <Small>{[
          'Estimated from illustrative service rates.', plan.before.costBasis && 'Before · ' + plan.before.costBasis,
          plan.after.costBasis && 'After · ' + plan.after.costBasis,
        ].filter(Boolean).join(' ')}</Small> : null}
        <Box><Small>{`Moves stay inside maintenance windows and outside freezes. Times ${plan.zone}. To keep a change in place, add the Jira label last-path-pinned or match the keep-in-place search in setup, then plan again.`}</Small></Box>
        {boardExposures !== undefined && plan.before.exposures !== boardExposures ? <Box><Small>{`The plan counts a period with no spare that leads straight into an outage as part of that outage, so it starts from ${plan.before.exposures} where the board shows ${boardExposures}.`}</Small></Box> : null}
        <PlanNotes plan={plan} />
        <DynamicTable head={{ cells: head }} rows={rows} />
        <Box><Text>Apply when the owners of these changes agree. Moving an approved change in Jira does not re-run its approval.</Text></Box>
        <Box><Small>Applying checked moves records your confirmation, adds the last-path-moved label and mentions the assignee and reporter (except you) to re-approve if needed.</Small></Box>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <LoadingButton appearance="primary" isLoading={applying} isDisabled={!selected || applying} onClick={() => onApply(moveIds)}>{`Apply ${plural(selected, 'move')}`}</LoadingButton>
          <Button appearance="subtle" isDisabled={applying} onClick={onDiscard}>Discard</Button>
          {applying ? <Small>{`Moving ${plural(selected, 'change')} and adding a comment to each…`}</Small> : null}
        </Inline>
        <Box><Small>{`${writesJira ? 'Jira-sourced moves update planned dates in Jira. ' : ''}Each moved work item gets a comment with the reason (an internal note in Jira Service Management). Only you can apply this plan, once, within an hour, if the schedule is unchanged. Plan again for any remaining moves.`}</Small></Box>
      </Stack>
    </Box>
  );
}

// “If the group "X" must have 2 of 2 up (not 1): consequence” → the group is in the first column, so the second
// column keeps only the assumption and its consequence.
const factConsequence = (f) => {
  const at = f.sentence.indexOf('): ');
  if (at < 0 || !f.variantK || !f.n) return f.sentence;
  return `If ${f.variantK} of ${f.n} must be up: ${f.sentence.slice(at + 3)}`;
};

function Facts({ facts, truncated, pending, failed, onRetry }) {
  if (!facts.length && !truncated && !pending && !failed) return null;
  const rows = facts.map((f, i) => ({
    key: `${f.groupId}-${f.variantK}-${i}`,
    cells: [
      { key: 'g', content: <Stack space="space.025"><Text weight="bold">{f.groupName || f.groupId}</Text>{f.k && f.n ? <Box><Small>{`map says ${f.k} of ${f.n}`}</Small></Box> : null}</Stack> },
      { key: 's', content: <Text>{factEffect(f) || factConsequence(f)}</Text> },
    ],
  }));
  return (
    <Box xcss={CARD.plain}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center">
          <Icon glyph="lightbulb" color="color.icon.discovery" label="" />
          <Heading size="small">Facts to verify before the CAB</Heading>
        </Inline>
        <Small>These verdicts rest on the redundancy recorded in the service map. If one of these numbers is wrong, the verdicts change. They cover the whole schedule.</Small>
        {rows.length ? <DynamicTable head={{ cells: [{ key: 'g', content: 'Group', width: 28 }, { key: 's', content: 'If the recorded redundancy is wrong' }] }} rows={rows} /> : null}
        {pending && !failed ? <Small>Testing each redundancy group one step stricter and one step looser…</Small> : null}
        {!pending && !failed && !rows.length && !truncated ? <Small>No single redundancy assumption changes a verdict.</Small> : null}
        {truncated && !failed ? <Small>Facts scan partial: more groups may matter.</Small> : null}
        {failed ? <Inline space="space.100" alignBlock="center"><Small>The facts could not be calculated.</Small><Button appearance="subtle" onClick={onRetry}>Try again</Button></Inline> : null}
      </Stack>
    </Box>
  );
}

// "+2 outages · Online store, Payments API · about +$243,000": the effect of a wrong redundancy number, short.
const factEffect = (f) => {
  const e = f && f.effect;
  if (!e || e.extraOutages < 0 || e.extraCost < 0) return null;
  const head = f.variantK && f.n ? `If ${f.variantK} of ${f.n} must be up: ` : '';
  // Long service lists read as noise: name three, count the rest.
  const names = (list) => (list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.join(', '));
  const services = e.services || [];
  const alone = e.aloneServices || [];
  const parts = [];
  if (e.extraOutages) parts.push(`+${plural(e.extraOutages, 'outage')}${services.length ? ` on ${names(services)}` : ''}`);
  if (alone.length) parts.push(e.extraOutages && alone.join() === services.join() ? 'a single change would be enough' : `a single change takes down ${names(alone)}`);
  if (e.extraCost) parts.push(`about +${money(e.extraCost)} at risk${rateNote(e)}`);
  if (!parts.length) {
    if (e.changedVerdicts) parts.push(`${plural(e.changedVerdicts, 'change')} ${e.changedVerdicts === 1 ? 'gets' : 'get'} a different verdict`);
    if (e.spareShift && e.spareShift.length) parts.push(`the times with no spare left move on ${names(e.spareShift)}`);
    if (e.plannedDowntimeServices && e.plannedDowntimeServices.length) parts.push(`more overlap inside planned downtime on ${names(e.plannedDowntimeServices)}`);
  }
  return parts.length ? `${head}${parts.join(' · ')}.` : null;
};

// Where the changes on this board come from, and how fresh they are.
function SourceLine({ source, isAdmin, expanded = true }) {
  if (!source) return null;
  if (source.mode === 'jira') {
    const f = source.fields || {};
    const r = source.lastSync;
    const warn = ['warning', 'error'].includes(syncTone(r));
    // A stale schedule or pin warning always stays above the timeline.
    if (!expanded && !warn) return null;
    return (
      <Stack space="space.050">
        {expanded ? <Box><Small>{`Changes come from Jira${isAdmin && source.jql ? ` · ${source.jql}` : ''}${f.start ? ` · times from ${f.start} and ${f.end}` : ''}${f.ci ? ` · items from ${f.ci}` : ''}.`}</Small></Box> : null}
        <Box>{warn ? <Text color="color.text.warning">{syncLine(r)}</Text> : <Small>{syncLine(r)}</Small>}</Box>
      </Stack>
    );
  }
  if (!expanded) return null;
  return <Small>{`Changes are added by hand from each work item's sidebar.${isAdmin ? ' To read them from Jira instead, connect your change fields in Setup.' : ''}`}</Small>;
}

function WindowSection({ w, names, moved, rovo, searchWarning, firstWindow }) {
  const tot = w.totals || { changes: w.changes, naive: w.naive };
  const covered = w.coveredCollisions || [];
  const cards = w.collisions.length + w.exposures.length + w.alone.length + covered.length;
  const omitted = w.omitted || {};
  const omittedCount = (omitted.collisions || 0) + (omitted.exposures || 0) + (omitted.alone || 0) + (omitted.coveredCollisions || 0);
  const partlyUnchecked = tot.notFullyChecked !== undefined ? tot.notFullyChecked : tot.unchecked;
  const allSafe = tot.changes > 0 && !cards && !omittedCount && (tot.safe === undefined ? !tot.unchecked : tot.safe === tot.changes);
  return (
    <Stack space="space.150">
      <Inline space="space.150" alignBlock="center" shouldWrap>
        <Heading size="medium">{w.label}</Heading>
        <Small>{`${plural(tot.changes || 0, 'change')}  ·  ${plural(tot.naive || 0, 'calendar overlap warning')}`}</Small>
        {tot.collisions ? <StatusLabel appearance="removed">{plural(tot.collisions, 'outage')}</StatusLabel> : null}
        {tot.exposures ? <StatusLabel appearance="moved">{`${plural(tot.exposures, 'combination')} with no redundancy left`}</StatusLabel> : null}
        {tot.alone ? <StatusLabel appearance="new">{plural(tot.alone, 'planned outage')}</StatusLabel> : null}
        {tot.unchecked ? <StatusLabel appearance="default">{`${tot.unchecked} not checked`}</StatusLabel> : null}
        {tot.coveredCollisions ? <StatusLabel appearance="new">{`${tot.coveredCollisions} during planned downtime`}</StatusLabel> : null}
      </Inline>
      {!tot.changes && !cards && !searchWarning ? <Small>No upcoming changes in this window.</Small> : null}
      {allSafe && !searchWarning ? (
        <Inline space="space.100" alignBlock="center"><Icon glyph="status-success" color="color.icon.success" label="Safe" /><Text>{tot.changes === 1 ? 'The change in this window is safe as scheduled.' : 'Every change in this window is safe as scheduled.'}</Text></Inline>
      ) : null}
      {partlyUnchecked ? <Small>{`${plural(partlyUnchecked, 'change')} in this window ${partlyUnchecked === 1 ? 'takes' : 'take'} down items outside the service map; those items are not checked.`}</Small> : null}
      {w.timelineOmitted ? <Small>{`The timeline for this window is too large to draw here.${omittedCount ? ' The counts above are complete; the cards below are the first ones.' : ' The findings below are complete.'}`}</Small> : <Timeline t={w.timeline} names={names} highlight={moved} />}
      {w.collisions.map((ev) => <Collision key={`${w.id}-${ev.id}`} ev={ev} rovo={rovo} repeated={firstWindow?.has(ev.id) && firstWindow.get(ev.id) !== w.id} />)}
      {w.exposures.map((ev) => <Exposure key={`${w.id}-${ev.id}`} ev={ev} />)}
      {w.alone.map((ev) => <Planned key={`${w.id}-${ev.id}`} ev={ev} />)}
      {covered.map((ev) => <Collision key={`${w.id}-c-${ev.id}`} ev={ev} rovo={rovo} />)}
      {omittedCount ? <Small>{`${plural(omittedCount, 'more finding')} in this window did not fit on the page (${[omitted.collisions ? plural(omitted.collisions, 'outage') : null, omitted.exposures ? `${plural(omitted.exposures, 'combination')} with no redundancy left` : null, omitted.alone ? plural(omitted.alone, 'planned outage') : null, omitted.coveredCollisions ? `${omitted.coveredCollisions} during planned downtime` : null].filter(Boolean).join(', ')}). The totals above include them.`}</Small> : null}
    </Stack>
  );
}

function PackMessage({ pack }) {
  const failed = Number(pack.linksFailed || 0);
  const skipped = Number(pack.linksSkipped || 0);
  const pending = Number(pack.linksPending || 0);
  const actions = pack.key ? [<SectionMessageAction key="open" href={`/browse/${pack.key}`}>{`Open ${pack.key}`}</SectionMessageAction>] : undefined;
  const lines = [];
  lines.push(`${pack.updated ? 'Updated the open pack' : 'Created'} ${pack.key}${pack.issueType ? ` (${pack.issueType})` : ''}${pack.windows ? ` for ${plural(pack.windows, 'maintenance window')}` : ''}, with the outages, the combinations with no redundancy left, the planned outages and the facts to verify${pack.shortened ? ' (long tables shortened; the board has the rest)' : ''}.`);
  if (pack.linkPermission === false) lines.push('Links were not changed because you cannot link work items in that project.');
  else if (pack.linkToken && pack.updated) lines.push('Updating links to the changes…');
  else if (pending) lines.push(`Linking it to ${plural(pending, 'change')}…`);
  else if (pack.linkError) lines.push('The links to the changes could not be confirmed; check the work item.');
  else lines.push(`Linked to ${plural(pack.links || 0, 'change')}.${failed ? ` ${plural(failed, 'link')} failed.` : ''}${skipped ? ` ${plural(skipped, 'change')} ${skipped === 1 ? 'was' : 'were'} not linked (over the limit or not available).` : ''}${pack.linksUnconfirmed ? ` ${plural(pack.linksUnconfirmed, 'link')} could not be confirmed; check the work item before linking again.` : ''}`);
  const outdated = !pack.linkToken && pack.linksOutdated;
  if (outdated) lines.push('Some previous links may remain. Check the pack in Jira.');
  if (pack.typeWarnings && pack.typeWarnings.length) lines.push(`Other work types were refused: ${pack.typeWarnings.join(' ')}`);
  return (
    <SectionMessage appearance={failed || outdated || pack.linkError ? 'warning' : 'success'} title={pack.updated ? 'CAB pack updated' : 'CAB pack created'} actions={actions}>
      <Stack space="space.050">{lines.map((l, i) => <Box key={i}><Text>{l}</Text></Box>)}</Stack>
    </SectionMessage>
  );
}

const SetupLink = ({ links, appearance, children }) => (links.setup
  ? <LinkButton appearance={appearance} href={links.setup}>{children}</LinkButton>
  : <Button appearance={appearance} onClick={() => goTo(MODULES.setup)}>{children}</Button>);

// Jira search (JQL) mirror state, on the empty and the populated board alike.
function SyncNote({ data, maint, syncing, onContinue }) {
  if (maint.failed) return <Inline space="space.100" alignBlock="center" shouldWrap><Small>The follow-up work (facts and Jira search update) could not finish.</Small><Button appearance="subtle" isDisabled={syncing} onClick={onContinue}>Try again</Button></Inline>;
  if (!data.syncPending && !data.syncFailed) return null;
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Small>{data.syncFailed ? 'Jira refused part of the search (JQL) update; searches may be out of date.' : `Jira search (JQL) is still being updated${data.syncRemaining ? `: ${data.syncRemaining} left` : ''}.`}</Small>
      <Button appearance="subtle" isDisabled={syncing} onClick={onContinue}>{syncing ? 'Syncing…' : 'Continue sync'}</Button>
    </Inline>
  );
}

const freezeText = (f) => (/freeze/i.test(f.name) ? `${f.name}, ${f.when}` : `Freeze: ${f.name}, ${f.when}`);

// ---------------------------------------------------------------- page
const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [maint, setMaint] = useState({ failed: false, stale: false });
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [proposing, setProposing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState(null);
  const [moved, setMoved] = useState([]);
  const [links, setLinks] = useState({});
  const [pack, setPack] = useState(null);
  const [packing, setPacking] = useState(false);
  const request = useRef(0);
  const passes = useRef({ load: 0, running: false, timer: null, queued: null });
  const rovo = useRovo();

  // The board shows first; the slower work (facts, the Jira mirror, cleanup) runs after it. While the mirror still
  // has work, it continues a few times, a few seconds apart. A late answer for an older load or another schedule
  // revision never overwrites what is on screen.
  const maintain = async (n, revision, pass = 1) => {
    const p = passes.current;
    if (n !== request.current) return;
    if (p.running) { if (p.load !== n) p.queued = { n, revision }; return; } // a newer load runs right after
    p.running = true; p.load = n; p.queued = null;
    setMaint({ failed: false, stale: false });
    try {
      const m = await call('boardMaintenance');
      if (n !== request.current) return;
      if (m.revision !== revision) { setMaint({ failed: false, stale: true }); return; }
      setData((d) => (d && d.revision === revision ? {
        ...d,
        ...(m.sourceSync ? { source: { ...d.source, lastSync: m.sourceSync }, searchWarning: m.searchWarning,
          warning: [m.searchWarning, d.warning?.replace(d.source?.lastSync?.pinWarning || '', '').replace(d.searchWarning || '', '').trim()].filter(Boolean).join(' ') } : {}),
        ...(m.facts ? { facts: m.facts } : {}),
        factsPending: !!m.factsPending,
        factsTruncated: !!m.factsTruncated,
        factsFailed: !!m.factsFailed,
        syncPending: !!m.syncPending,
        syncRemaining: m.syncRemaining || 0,
        syncFailed: !!m.syncFailed,
      } : d));
      if ((m.syncPending || (m.sourceSync && m.sourceSync.continuing)) && pass < SYNC_PASSES) p.timer = setTimeout(() => { p.timer = null; maintain(n, revision, pass + 1); }, 3000);
    } catch (e) {
      if (n === request.current) setMaint({ failed: true, stale: false });
    } finally {
      p.running = false;
      const q = p.queued;
      p.queued = null;
      if (q && q.n === request.current) maintain(q.n, q.revision);
    }
  };

  const load = async () => {
    const n = ++request.current;
    if (passes.current.timer) { clearTimeout(passes.current.timer); passes.current.timer = null; }
    setRefreshing(true);
    try {
      let d = await call('board');
      if (d.demoWaiting && d.isAdmin && n === request.current) {
        try {
          await call('demoMaintenance');
          d = await call('board');
        } catch (e) { /* Keep the board and its waiting message available. */ }
      }
      if (n !== request.current) return true;
      setData(d); setLoadError(null);
      if (d.maintenancePending) maintain(n, d.revision);
      return true;
    } catch (e) {
      if (n === request.current) setLoadError(e.message);
      return false;
    } finally {
      if (n === request.current) setRefreshing(false);
    }
  };
  useEffect(() => { load(); appLinks().then(setLinks); }, []);

  const propose = async () => {
    if (busy) return;
    setBusy(true); setProposing(true); setNotice(null); setError(null); setMoved([]);
    try { setPlan(await call('propose')); } catch (e) { setError(e.message); }
    setBusy(false); setProposing(false);
  };
  const apply = async (moveIds) => {
    if (busy || !moveIds.length) return;
    setBusy(true); setError(null);
    try {
      const r = await call('apply', { planId: plan.id, moveIds });
      const text = moveNotice(r, data.source && data.source.fields);
      if (!r.planRetained) setPlan(null);
      const fresh = await load();
      setMoved(r.applied.map((a) => a.key).filter(Boolean));
      setNotice({ text, partial: !!(r.warning || (r.failed && r.failed.length)) });
      if (!fresh) setError('The board could not reload. Click Refresh to see the new schedule.');
    } catch (e) {
      setError(e.message);
      setPlan(null);
      await load();
    }
    setBusy(false);
  };
  const makePack = async () => {
    if (packing) return;
    setPacking(true); setError(null); setPack(null);
    try {
      const created = await call('cabPack', {});
      setPack(created);
      if (created.linkToken) {
        try {
          const l = await call('linkCabPack', { linkToken: created.linkToken });
          setPack({ ...created, ...l, linkToken: null });
        } catch (e) {
          setPack({ ...created, linkToken: null, linksPending: 0, linkError: true });
        }
      }
    } catch (e) { setError(e.message); }
    setPacking(false);
  };
  const refresh = async () => { setError(null); setNotice(null); setPlan(null); setMoved([]); await load(); };
  const continueSync = async () => {
    if (syncing || passes.current.running) return;
    if (passes.current.timer) { clearTimeout(passes.current.timer); passes.current.timer = null; }
    setSyncing(true); await maintain(request.current, data.revision, SYNC_PASSES); setSyncing(false);
  };

  if (!data && loadError) return <Failure title="Last Path could not load the change board" error={loadError} onRetry={refresh} />;
  if (!data) return <Loading text="Reading the change schedule and every service's redundancy…" />;
  const isAdmin = data.isAdmin === true;
  // SourceLine shows the most recent sync's pin warning. Keep the other
  // warnings visible even when background maintenance updates that sync.
  const warning = data.warning?.replace(data.source?.lastSync?.pinWarning || '', '').trim();
  if (data.empty) {
    return (
      <Stack space="space.200">
        {loadError ? <Failure title="Last Path could not check again" error={loadError} onRetry={refresh} /> : null}
        {error ? <Failure error={error} /> : null}
        {notice ? <SectionMessage appearance={notice.partial ? 'warning' : 'success'}><Text>{notice.text}</Text></SectionMessage> : null}
        <SyncNote data={data} maint={maint} syncing={syncing} onContinue={continueSync} />
        {warning ? <SectionMessage appearance="warning"><Text>{warning}</Text></SectionMessage> : null}
        {data.mapWarning ? <SectionMessage appearance="warning" title="Map health"><Text>{data.mapWarning}</Text></SectionMessage> : null}
        {data.source && data.source.mode === 'jira' ? <SourceLine source={data.source} isAdmin={isAdmin} /> : null}
        <EmptyState
          header="No changes are tracked yet"
          description={data.source && data.source.mode === 'jira'
            ? (isAdmin ? 'Check the search and planned dates in Last Path setup.' : 'Ask a Jira administrator to check the change search.') : isAdmin
            ? `Load a ready-made demo in one click (45 configuration items, 8 business services, 25 planned changes) from ${SETUP_PATH}, or add any work item to the schedule from the Outage check section in its right sidebar.`
            : 'Ask a Jira administrator to load the demo from Last Path setup. You can also add any work item to the schedule from the Outage check section in its right sidebar.'}
          primaryAction={isAdmin ? <SetupLink links={links} appearance="primary">Open Last Path setup</SetupLink> : null}
          secondaryAction={<Button isDisabled={refreshing} onClick={refresh}>{refreshing ? 'Checking…' : 'Check again'}</Button>}
        />
      </Stack>
    );
  }

  const t = data.totals;
  const canPlan = !data.editCheckFailed;
  const partial = t.notFullyChecked !== undefined ? t.notFullyChecked : t.unchecked;
  const incomplete = partial || t.rollingUnchecked || data.searchWarning;
  const covered = t.coveredCollisions || 0;
  // A rollback can carry a finding past a window boundary. The same opaque
  // event reference links the visible portions, even when issue keys are hidden.
  const firstWindow = new Map();
  for (const w of data.windows) {
    for (const ev of w.collisions || []) {
      if (ev.id && !firstWindow.has(ev.id)) firstWindow.set(ev.id, w.id);
    }
  }
  const names = {};
  for (const c of data.changes) if (c.key) names[c.key] = c.summary;
  const more = (n) => (n ? ` (+${n} more)` : '');
  const finished = data.changes.filter((c) => c.status === 'done');
  const listed = [...data.changes.filter((c) => c.status !== 'done'), ...(showDone ? finished : [])];
  const rows = listed.map((c) => {
    const v = verdictOf(c.status);
    return {
      key: c.id,
      isHighlighted: ['red', 'amber', 'planned', 'unchecked'].includes(c.status),
      cells: [
        { key: `k-${c.id}`, content: <Rich><Item c={c} /></Rich> },
        { key: `s-${c.id}`, content: <Text>{c.summary}</Text> },
        { key: Number(c.start) || 0, content: <Text>{c.pinned ? `${c.when} · Pinned` : c.when}</Text> },
        { key: `c-${c.id}`, content: c.servicesOnly
          ? <Stack space="space.050"><Text color="color.text.warning">{c.servicesOnlyWarning}</Text><Small>{c.servicesOnlyFix}</Small></Stack>
          : <Rich>{batchName(c) ? batchName(c) + ' · ' : ''}{`${c.cis.join(', ')}${more(c.cisOmitted)}`}{c.downtimeMin ? ` · Declared downtime ${c.downtimeMin} min` : ''}{c.labelWarning ? <Text color="color.text.warning">{' · ' + c.labelWarning}</Text> : null}{c.unknownCis && c.unknownCis.length ? <Text size="small" color="color.text.warning">{` · not in the map: ${c.unknownCis.join(', ')}${more(c.unknownCisOmitted)}`}</Text> : null}</Rich> },
        { key: RANK[c.status] === undefined ? 9 : RANK[c.status], content: <StatusLabel appearance={v.appearance}>{v.text}</StatusLabel> },
        { key: `p-${c.id}`, content: <Text>{`${c.partners.join(', ')}${more(c.partnersOmitted)}`}</Text> },
      ],
    };
  });
  const tableHead = [
    { key: 'Key', content: 'Key', width: 8 }, { key: 'Summary', content: 'Summary' }, { key: 'Planned', content: 'Planned', isSortable: true },
    { key: 'Items', content: 'Configuration items' }, { key: 'Verdict', content: 'Verdict', isSortable: true, width: 12 }, { key: 'With', content: 'Combines with' },
  ];

  return (
    <Stack space="space.300">
      {/* The headline and timeline lead. Keep warnings visible even with Details closed. */}
      <Stack space="space.150">
        <Box xcss={prose}>
          <Text size="large">
            {`A plain overlap check (two changes on the same service at the same time) raises ${plural(t.naive, 'warning')}. `}
            <Text as="strong">{t.collisions ? `By your service map, ${plural(t.collisions, 'combination')} of changes ${t.collisions === 1 ? 'takes' : 'take'} a service down${covered ? ` (and ${covered} more inside planned downtime)` : ''}.` : covered ? (incomplete ? 'None of the checked combinations takes a service down outside planned downtime.' : 'None takes a service down outside planned downtime.') : incomplete ? 'None of the checked combinations takes a service down.' : 'None of them takes a service down.'}</Text>
          </Text>
        </Box>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button appearance="subtle" onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'Details'}</Button>
          <Small>{`Times ${data.zone}`}</Small>
        </Inline>
        <SourceLine source={data.source} isAdmin={data.isAdmin} expanded={details} />
        {warning ? <SectionMessage appearance="warning"><Text>{warning}</Text></SectionMessage> : null}
        {data.mapWarning ? <SectionMessage appearance="warning" title="Map health"><Text>{data.mapWarning}</Text></SectionMessage> : null}
        {data.demoWaiting ? <Box><Text color="color.text.warning">The demo week will advance when a Jira administrator opens the board.</Text></Box> : null}
        {details ? (
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Small>{[`${data.bufferMin}-minute rollback time after each change unless it sets its own`, ...data.freezes.map(freezeText), 'Search with JQL'].join('  ·  ')}</Small>
              <Code>lastPathVerdict = outage</Code>
            </Inline>
            <Inline space="space.200" shouldWrap>
              <Stat tone="calendar" value={t.naive} label="calendar overlap warnings" />
              <Stat tone="red" value={t.collisions} label={t.collisions === 1 ? 'predicted outage' : 'predicted outages'} />
              <Stat tone="red" value={riskAmount(t, money)} label="estimated cost at risk" />
              <Stat tone="amber" value={t.exposures} label={t.exposures === 1 ? 'combination with no redundancy left' : 'combinations with no redundancy left'} />
              <Stat tone="planned" value={t.alone} label={t.alone === 1 ? 'planned outage' : 'planned outages'} />
              <Stat tone={data.searchWarning ? 'unchecked' : 'green'} value={t.safe} label={data.searchWarning ? 'safe in the available schedule' : 'safe changes'} />
              {t.unchecked ? <Stat tone="unchecked" value={t.unchecked} label="not checked" /> : null}
            </Inline>
            {t.unfixed ? <Small>{bookingNote(t)}</Small> : null}
            <Small>{`Estimated from the illustrative service rates in your map${rateNote(t)}.`}</Small>
          </Stack>
        ) : null}
      </Stack>

      {/* Actions: one primary, the rest secondary; housekeeping on the right. */}
      <Inline spread="space-between" alignBlock="center" shouldWrap>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {canPlan && t.collisions > 0 && !plan ? <LoadingButton appearance="primary" isLoading={busy} onClick={propose}>Plan re-slot</LoadingButton> : null}
          {canPlan && t.collisions === 0 && t.exposures && !plan ? <LoadingButton appearance="primary" isLoading={busy} onClick={propose}>Plan re-slot to restore redundancy</LoadingButton> : null}
          <LoadingButton isLoading={packing} onClick={makePack}>Create CAB pack</LoadingButton>
          <AskCabPrep enabled={rovo} appearance="default" text="Prepare the CAB with Rovo" prompt="Prepare this week's CAB" />
          {proposing ? <Small>Looking for safe slots inside the maintenance windows…</Small> : null}
          {packing ? <Small>Writing the CAB pack work item…</Small> : null}
        </Inline>
        <Inline space="space.100" alignBlock="center">
          {isAdmin ? <SetupLink links={links} appearance="subtle">Setup</SetupLink> : null}
          <Button appearance="subtle" iconBefore="refresh" isDisabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
        </Inline>
      </Inline>

      {pack ? <PackMessage pack={pack} /> : null}
      {error ? <Failure error={error} /> : null}
      {loadError ? <Failure title="The board could not reload" error={loadError} onRetry={refresh} /> : null}
      {maint.stale ? <SectionMessage appearance="information" actions={[<SectionMessageAction key="r" onClick={refresh}>Refresh</SectionMessageAction>]}><Text>The schedule changed while this page was open.</Text></SectionMessage> : null}
      {data.visibilityFailed ? <SectionMessage appearance="warning" title="Work items are not named"><Text>{`Jira could not confirm which work items you can see, so Last Path shows the findings without naming ${data.unverifiedCount ? plural(data.unverifiedCount, 'work item') : 'any work item'}. Try Refresh in a moment.`}</Text></SectionMessage> : null}
      {data.editCheckFailed ? <SectionMessage appearance="warning"><Text>Jira could not check edit permissions, so moves are not offered until a successful Refresh.</Text></SectionMessage> : null}
      {notice ? <SectionMessage appearance={notice.partial ? 'warning' : 'success'} title={notice.partial ? 'Check the re-slot results' : 'Re-slot applied'}><Text>{notice.text}</Text></SectionMessage> : null}
      {t.collisions === 0 && !notice && !t.rollingUnchecked && !data.searchWarning ? (
        <SectionMessage appearance={partial || covered ? 'warning' : 'success'} title={partial ? (covered ? 'No checked combination takes a service down outside planned downtime' : 'No checked combination takes a service down') : covered ? 'No combination takes a service down outside planned downtime' : 'No combination of upcoming changes takes a service down'}>
          <Text>{`${plural(t.changes, 'upcoming change')} compared with every service's redundancy.${covered ? ` ${covered === 1 ? 'One combination would' : `${covered} combinations would`} also take a service down during a planned outage (shown in the windows below).` : ''}${t.exposures ? ` See ${plural(t.exposures, 'combination')} with no redundancy left in amber below.` : ''}${partial ? ` ${plural(partial, 'change')} also ${partial === 1 ? 'takes' : 'take'} down items outside the service map; those items are not checked.` : ''}`}</Text>
        </SectionMessage>
      ) : null}
      {plan ? <Plan key={plan.id} plan={plan} onApply={apply} onDiscard={() => setPlan(null)} onReplan={propose} applying={busy} boardExposures={t.exposures} /> : null}

      {/* Each window: the picture first, then the findings. */}
      {data.windows.map((w) => <WindowSection key={w.id} w={w} names={names} moved={moved} rovo={rovo} searchWarning={data.searchWarning} firstWindow={firstWindow} />)}

      <Facts
        facts={data.facts || []}
        truncated={!!data.factsTruncated}
        pending={!!data.factsPending && !maint.failed}
        failed={!!data.factsFailed}
        onRetry={() => maintain(request.current, data.revision)}
      />

      <Stack space="space.100">
        <Heading size="medium">Upcoming tracked changes</Heading>
        {data.hiddenCount ? <Small>{`${plural(data.hiddenCount, 'tracked change')} ${data.hiddenCount === 1 ? 'is a work item' : 'are work items'} you cannot see; ${data.hiddenCount === 1 ? 'it counts' : 'they count'} in the verdicts but ${data.hiddenCount === 1 ? 'is' : 'are'} not listed or named.`}</Small> : null}
        {data.missingCount ? <Small>{`${plural(data.missingCount, 'tracked change')} could not be read by Last Path at its last check (deleted in Jira, or hidden from the app). They still count in the verdicts.${isAdmin ? ' You can untrack them in Last Path setup.' : ''}`}</Small> : null}
        {data.pastCount ? <Small>{`${plural(data.pastCount, 'finding')} about changes that already happened ${data.pastCount === 1 ? 'is' : 'are'} not shown.`}</Small> : null}
        <SyncNote data={data} maint={maint} syncing={syncing} onContinue={continueSync} />
        <DynamicTable key={`changes-${data.revision}-${showDone ? 'all' : 'upcoming'}`} head={{ cells: tableHead }} rows={rows} rowsPerPage={30} />
        {finished.length ? <Inline><Button appearance="subtle" onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide finished changes' : `Show ${plural(finished.length, 'finished change')}`}</Button></Inline> : null}
        <Small>Open any work item: the Outage check section in its right sidebar shows its verdict, or adds it to the schedule.</Small>
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
