import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Badge, Box, Button, Checkbox, Code, DynamicTable, EmptyState, Frame, Heading, Icon, Inline, Label, Link, LinkButton,
  List, ListItem, LoadingButton, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition,
  SectionMessage, SectionMessageAction, Select, Stack, Tab, TabList, TabPanel, Tabs, Text, xcss,
} from '@forge/react';
import { ago, batchName, bookingNote, handOverNote, impactMinutes, moveNotice, movedRows, noSpareNote, overlapHelp, planRisk, rateNote, riskAmount, riskEstimate, rollingMessage, syncLine, syncTone, unlinkedNote } from './forms';
import { call, appLinks, goTo, money, onPathViewReady, plural, tellPathView, verdictOf, MODULES } from './api';
import { Changes, Diagrams, Failure, Item, Loading, Rich, Small, StatusIcon, Timeline, useRovo, AskCabPrep } from './parts';
import { StatusLabel } from './statusLabel';

// ---------------------------------------------------------------- styles
const card = xcss({
  padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface',
  borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border',
});
const planCard = xcss({
  padding: 'space.250', borderRadius: 'radius.large', backgroundColor: 'elevation.surface',
  borderWidth: 'border.width.selected', borderStyle: 'solid', borderColor: 'color.border.brand',
});
const story = xcss({ width: '60%', minWidth: '320px' });
// The cost and actions beside it. Long lines wrap here, so the column stays at the right in a laptop-size window.
const aside = xcss({ width: '38%', minWidth: '312px', flexGrow: 1, textAlign: 'right' });
const why = xcss({ paddingBlockStart: 'space.150', borderTopWidth: 'border.width', borderTopStyle: 'solid', borderTopColor: 'color.border' });
const panel = xcss({ paddingBlockStart: 'space.200', width: '100%' });
const prose = xcss({ maxWidth: '860px' });
const RANK = { red: 0, amber: 1, planned: 2, unchecked: 3, freeze: 4, green: 5, done: 6 };
const SYNC_PASSES = 5;
const JQL = 'lastPathVerdict in (outage, "no-redundancy")';


// ---------------------------------------------------------------- the story in three numbers
function Step({ value, label, status }) {
  return (
    <Stack space="space.025">
      <Inline space="space.100" alignBlock="center">
        {status ? <StatusIcon status={status} /> : null}
        <Heading size="xxlarge" as="div">{String(value)}</Heading>
      </Inline>
      <Text color="color.text.subtle">{label}</Text>
    </Stack>
  );
}
const Arrow = () => <Icon glyph="arrow-right" color="color.icon.subtle" label="then" />;

function Fact({ status, children }) {
  return <Inline space="space.075" alignBlock="center"><StatusIcon status={status} /><Text>{children}</Text></Inline>;
}

// ---------------------------------------------------------------- findings
const serviceNames = (ev, sep) => ev.services.map((s) => s.name).join(sep);
const andList = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const goesDown = (ev) => {
  const names = ev.services.map((s) => s.name);
  if (ev.rollingAlternatives) return `${andList(names)} can go down in different rolling phases`;
  if (ev.unfixed) return `${andList(names)} can go down`;
  return `${andList(names)} ${names.length > 1 ? 'go' : 'goes'} down`;
};
const whenOf = (ev) => String(ev.when || '').replace(/^Possible overlap · /, '');
// "80 minutes, 120,000 users"; one figure when every service shares it.
function impactLine(ev) {
  const times = [...new Set(ev.services.map(impactMinutes))];
  const count = (s) => (s.users || 0).toLocaleString('en-US');
  if (ev.services.length === 1) return `${times[0]}, ${count(ev.services[0])} users`;
  if (times.length === 1) return `${times[0]} each. ${ev.services.map((s, i) => `${count(s)}${i ? '' : ' users'} on ${s.name}`).join(', ')}.`;
  return ev.services.map((s) => `${s.name} ${impactMinutes(s)}, ${(s.users || 0).toLocaleString('en-US')} users`).join('; ');
}
const RollingNote = ({ ev }) => ev.rollingFallback ? <Box><Text color="color.text.warning">{rollingMessage(ev)}</Text></Box> : null;
const alternativesText = (list) => list.map((a) => a.join(' + ')).join(', or ');
const DiagramsNote = ({ n }) => (n ? <Small>{`${plural(n, 'more service diagram')} did not fit here. Open the work items for the full picture.`}</Small> : null);
function showOnNight({ services, start }, quiet = false) {
  const first = services.find((s) => s.intervals?.some(([a, b]) => a <= start && start < b)) || services[0];
  if (first) tellPathView('focus', { service: first.id, start, ...(quiet && { quiet }) });
}

function CardTitle({ status, title, when, tag }) {
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <StatusIcon status={status} />
        <Text size="large" weight="bold">{title}</Text>
        {tag ? <StatusLabel appearance={tag.tone}>{tag.text}</StatusLabel> : null}
      </Inline>
      {when ? <Text color="color.text.subtle">{when}</Text> : null}
    </Stack>
  );
}

function Aside({ children }) {
  return <Box xcss={aside}><Stack space="space.075" alignInline="end">{children}</Stack></Box>;
}

function RowActions({ ev, open, onToggle, onShow = showOnNight, children }) {
  return (
    <Inline space="space.050" alignBlock="center" shouldWrap>
      {children}
      {ev.services.length && Number.isFinite(ev.start) ? <Button spacing="compact" onClick={() => onShow(ev)}>Show on the night</Button> : null}
      <Button spacing="compact" appearance="subtle" iconAfter={open ? 'chevron-up' : 'chevron-down'} onClick={onToggle}>{open ? 'Hide details' : 'Details'}</Button>
    </Inline>
  );
}

function Collision({ ev, rovo, repeated, onShow }) {
  const [open, setOpen] = useState(false);
  const perService = ev.services.filter((s) => s.alternatives && s.alternatives.length > 1);
  const unproven = ev.services.filter((s) => s.alternativesComplete === false && !(s.alternatives && s.alternatives.length));
  // Describe the service impact alone. A change can also overlap a freeze.
  const lead = ev.someMemberAlone || ev.allMembersChecked !== true || ev.rollingFallback
    ? 'Together these changes cut every working path. '
    : 'On its own, each change leaves a working path. Together they cut every working path. ';
  const missed = !ev.coveredByPlanned && (ev.plannedOverlap === undefined ? !ev.calendarFlags : ev.plannedOverlap === false);
  const tag = ev.unfixed ? { tone: 'moved', text: 'Exact times not set' } : missed ? { tone: 'inprogress', text: 'Missed by overlap checks' } : null;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace="space.150">
          <Box xcss={story}>
            <Stack space="space.100">
              <CardTitle status="red" title={ev.coveredByPlanned ? `During planned downtime: ${goesDown(ev)}` : goesDown(ev)} when={whenOf(ev)} tag={tag} />
              <Changes list={ev.changes} />
              {ev.downtimeText ? <Text>{ev.downtimeText}</Text> : null}
            </Stack>
          </Box>
          <Aside>
            {ev.coveredByPlanned ? <StatusLabel appearance="new">counted under the planned outage</StatusLabel>
              : <StatusLabel appearance="removed">{`${riskAmount(ev, money, 'about ')} at risk`}</StatusLabel>}
            <Small>{impactLine(ev)}</Small>
            <RowActions ev={ev} open={open} onToggle={() => setOpen(!open)} onShow={onShow}>
              <AskCabPrep enabled={rovo} appearance="subtle" text="Ask CAB Prep" prompt={`Explain the possible outages for ${serviceNames(ev, ', ')} ${whenOf(ev)} involving ${ev.changes.map((c) => c.key || 'a restricted change').join(', ')}. Which combinations are enough and what can we do about them?`} />
            </RowActions>
          </Aside>
        </Inline>
        {repeated ? <Small>This outage also appears in an earlier section. The board counts it once.</Small> : null}
        <RollingNote ev={ev} />
        {ev.allMembersChecked === false ? <Text color="color.text.warning">Some items are missing from the service map or have no service dependency. Those items were not checked.</Text> : null}
        {open ? (
          <Box xcss={why}>
            <Stack space="space.150">
              {ev.coveredByPlanned ? <Text>A single change can take this service down at this time. These changes can also take it down together. The minutes and cost are counted once, under the planned outage.</Text> : null}
              {ev.rollingCuts ? <Box><Text>{ev.rollingCuts}</Text></Box> : ev.lastPath && ev.lastPath.length
                ? <Rich>{lead}<Text as="strong">{ev.lastPath.join(' and ')}</Text>{' are down at the same time.'}</Rich>
                : <Text>These changes are active while the service is down. Last Path did not prove which combination is enough.</Text>}
              <Diagrams list={ev.diagrams} />
              <DiagramsNote n={ev.diagramsOmitted} />
              {missed ? <Text>A plain overlap check misses this one. The changes do not overlap in planned time, only within the rollback time.</Text> : null}
              {ev.runUps && ev.runUps.length ? <Text>{`No spare left around this outage · ${ev.runUps.map((r) => r.text).join('. ')}.`}</Text> : null}
              {perService.map((s) => <Text key={`alt-${s.id}`}>{`For ${s.name}, any one of these is enough: ${alternativesText(s.alternatives)}.`}</Text>)}
              {!ev.services.some((s) => s.alternatives && s.alternatives.length) && ev.alternatives && ev.alternatives.length > 1 ? <Text>{`Any one of these is enough: ${alternativesText(ev.alternatives)}.`}</Text> : null}
              {unproven.length ? <Text>{`For ${unproven.map((s) => s.name).join(', ')}, some of these changes may contribute. Not every combination was proven in the time available.`}</Text> : null}
              {ev.alternativesComplete === false ? <Text>Other combinations of these changes may also be enough.</Text> : null}
              {!ev.coveredByPlanned ? <Small>{`${riskEstimate(ev, money)}.${ev.unfixed ? ' The times inside the bookings are not fixed yet, so this counts the longest overlap they allow.' : ''}${ev.rollingAlternatives ? ' The cost reflects the worst single scenario.' : ''}`}</Small> : null}
            </Stack>
          </Box>
        ) : null}
      </Stack>
    </Box>
  );
}

function Exposure({ ev, onShow }) {
  const [open, setOpen] = useState(false);
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace="space.150">
          <Box xcss={story}>
            <Stack space="space.100">
              <CardTitle status="amber" title={`${andList(ev.services.map((s) => s.name))} ${ev.services.length > 1 ? 'have' : 'has'} no spare left`} when={ev.when} />
              <Changes list={ev.changes} />
              {ev.downtimeText ? <Text>{ev.downtimeText}</Text> : null}
              <Text>{ev.phaseText || `Still up, but everything depends on ${ev.singlePoints.join(', ')}. One more failure is an outage.`}</Text>
            </Stack>
          </Box>
          <Aside><RowActions ev={ev} open={open} onToggle={() => setOpen(!open)} onShow={onShow} /></Aside>
        </Inline>
        <RollingNote ev={ev} />
        {open ? (
          <Box xcss={why}>
            <Stack space="space.150">
              <Diagrams list={ev.diagrams} />
              <DiagramsNote n={ev.diagramsOmitted} />
              <Small>Using a group&apos;s spare during one change is normal maintenance. This warning covers changes that use up the spare together.</Small>
            </Stack>
          </Box>
        ) : null}
      </Stack>
    </Box>
  );
}

function Planned({ ev, onShow = showOnNight }) {
  const c = ev.changes[0] || {};
  const effect = ev.rollingAlternatives ? `can take down ${serviceNames(ev, ', ')} in different rolling phases` : `takes ${serviceNames(ev, ', ')} down on its own`;
  return (
    <Box xcss={card}>
      <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace="space.150">
        <Box xcss={story}>
          <Stack space="space.100">
            <CardTitle status="planned" title={`Planned outage of ${serviceNames(ev, ', ')}`} when={ev.when} />
            <RollingNote ev={ev} />
            {batchName(c) ? <Small>{batchName(c)}</Small> : null}
            {c.labelWarning ? <Text color="color.text.warning">{c.labelWarning}</Text> : null}
            {c.key
              ? <Rich><Item c={c} />{` ${c.summary || ''} ${effect}. Approve it as downtime.`}</Rich>
              : <Text>{`${c.summary || 'A change you cannot see'} ${effect}. Approve it as downtime.`}</Text>}
          </Stack>
        </Box>
        {Number.isFinite(ev.start) ? <Aside><Button spacing="compact" onClick={() => onShow(ev)}>Show on the night</Button></Aside> : null}
      </Inline>
    </Box>
  );
}

// ---------------------------------------------------------------- the plan
function Delta({ label, from, to, good }) {
  return (
    <Stack space="space.050">
      <Small>{label}</Small>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="medium" as="div">{String(from)}</Heading>
        <Icon glyph="arrow-right" color={good ? 'color.icon.success' : 'color.icon.subtle'} label="to" size="small" />
        <Heading size="medium" as="div">{String(to)}</Heading>
      </Inline>
    </Stack>
  );
}

function PlanNotes({ plan }) {
  const hasMoves = plan.moves && plan.moves.length > 0;
  return (
    <Stack space="space.050">
      {plan.warning ? <Box><Text color="color.text.warning">{plan.warning}</Text></Box> : null}
      {plan.newExposures && plan.newExposures.length ? <Box><Text>{`After the moves, ${plan.newExposures.map((e) => `${e.changes.join(' + ')} leave ${e.services.join(', ')} with no spare left`).join('. ')} (still up).${plan.newExposuresOmitted ? ` And ${plural(plan.newExposuresOmitted, 'more combination')} with no spare left.` : ''}`}</Text></Box> : null}
      {plan.truncated && !plan.rollingFallback ? <Box><Text>{hasMoves ? 'The search stopped at its time limit on this busy schedule. Apply these moves, then look again to continue.' : 'The search stopped at its time limit on this busy schedule. Try again later, or move some changes by hand first.'}</Text></Box> : null}
      {plan.searchLimited ? <Box><Text>{`${plural(plan.untried || 0, 'case')} could not be fully searched (too many candidate slots)${hasMoves ? '; look again after applying to keep going' : ''}.`}</Text></Box> : null}
      {plan.unsolved ? <Box><Text>{`${plural(plan.unsolved, 'outage')} ${plan.unsolved === 1 ? 'has' : 'have'} no allowed move inside the maintenance windows; ${plan.unsolved === 1 ? 'it needs' : 'they need'} a decision at the CAB.`}</Text></Box> : null}
      {plan.unsolvedExposures ? <Box><Text>{`${plural(plan.unsolvedExposures, 'combination')} with no spare left could not be fixed by a move.`}</Text></Box> : null}
      {plan.pinnedCount ? <Box><Text>{plan.pinnedCount === 1 ? '1 pinned change stays where it is.' : `${plan.pinnedCount} pinned changes stay where they are.`}</Text></Box> : null}
      {plan.lockedCount ? <Box><Small>{`${plural(plan.lockedCount, 'upcoming change')} ${plan.lockedCount === 1 ? 'counts' : 'count'} in the analysis but cannot be moved by you.`}</Small></Box> : null}
    </Stack>
  );
}

function Purpose({ m }) {
  const purpose = m.effect || m.kind;
  if (purpose === 'free') return <StatusLabel appearance="inprogress">Frees a slot</StatusLabel>;
  if (m.clearsInPlan) return <StatusLabel appearance="inprogress">Part of the fix</StatusLabel>;
  if (m.partial) return <StatusLabel appearance="moved">Partial improvement</StatusLabel>;
  return purpose === 'redundancy' ? <StatusLabel appearance="inprogress">Gives back a spare</StatusLabel> : <StatusLabel appearance="success">Removes an outage</StatusLabel>;
}

const wordList = (names) => new Intl.ListFormat('en').format(names);

function Plan({ plan, onApply, onDiscard, onReplan, onChoice, applying, boardExposures }) {
  // The parent keys this card by plan id. Each new proposal starts fully selected.
  const [moveIds, setMoveIds] = useState(() => plan.moves.map((m) => m.id));
  const [asking, setAsking] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [open, setOpen] = useState(false);
  // Re-selecting the first move keeps it first. The plan order is the
  // sequence whose intermediate schedules were checked by Last Path.
  const toggle = (id) => setMoveIds((ids) => plan.moves.map((m) => m.id).filter((x) => x === id ? !ids.includes(x) : ids.includes(x)));
  // The totals follow the ticked moves. Wait for the last tick, and drop an answer to an earlier one.
  // The plan already knows what leaving out one move does.
  const [asked, setAsked] = useState(null);
  const missing = plan.moves.filter((m) => !moveIds.includes(m.id));
  const known = missing.length === 1 ? plan.without?.[missing[0].id] : null;
  const choice = known || asked;
  const every = moveIds.length === plan.moves.length;
  const touched = useRef(false);
  useEffect(() => {
    if (every && !touched.current) return undefined;
    touched.current = true;
    setAsked(null);
    if (every) { onChoice?.(null, moveIds); return undefined; }
    if (!moveIds.length) { onChoice?.({ after: plan.before, down: [] }, moveIds); return undefined; }
    if (known) { onChoice?.(known, moveIds); return undefined; }
    let live = true;
    const wait = setTimeout(() => {
      call('planChoice', { planId: plan.id, moveIds }).then((r) => {
        if (!live) return;
        setAsked(r.after ? r : { failed: true });
        onChoice?.(r.after ? r : null, moveIds);
      }).catch(() => { if (live) { setAsked({ failed: true }); onChoice?.(null, moveIds); } });
    }, 350);
    return () => { live = false; clearTimeout(wait); };
  }, [moveIds.join()]);
  if (!plan.moves.length) {
    const actions = [
      <SectionMessageAction key="again" onClick={onReplan}>Look again</SectionMessageAction>,
      <SectionMessageAction key="dismiss" onClick={onDiscard}>Dismiss</SectionMessageAction>,
    ];
    const limited = plan.truncated || plan.searchLimited;
    return (
      <SectionMessage appearance="information" title={limited ? 'No move found within the search limits' : 'No new times found'} actions={actions}>
        <Stack space="space.050">
          {!limited ? <Text>{plan.before && plan.before.collisions
            ? 'No move inside the allowed maintenance windows (and outside freezes) removes these outages without creating another.'
            : 'No move inside the allowed maintenance windows (and outside freezes) gives this spare back without creating an outage.'}</Text> : null}
          <Box><Text>Changes that have already started, start within 30 minutes, or that you cannot see or edit are never moved.</Text></Box>
          <PlanNotes plan={plan} />
        </Stack>
      </SectionMessage>
    );
  }
  // The server labels both endpoints when a range crosses a clock change.
  // Share an offset in the heading only when all the labels use that offset.
  const offsets = new Set(plan.moves.flatMap(({ fromLabel, toLabel }) =>
    [fromLabel, toLabel].flatMap((label) => label?.match(/\bUTC[+-]\d{2}:\d{2}\b/g) || [])));
  const offset = offsets.size === 1 ? [...offsets][0] : '';
  const timeCell = (label) => offset && label?.endsWith(` ${offset}`) ? label.slice(0, -offset.length - 1) : label;
  const windows = [...new Set(plan.moves.map((m) => m.window).filter(Boolean))];
  const shorter = ({ from, to }) => from && to && to.end - to.start < from.end - from.start ? Math.round((to.end - to.start) / 60000) : 0;
  const rows = plan.moves.map((m) => ({
    key: m.id,
    cells: [
      { key: 'k', content: <Checkbox label={m.key} isChecked={moveIds.includes(m.id)} isDisabled={applying} onChange={() => toggle(m.id)} /> },
      { key: 's', content: <Stack space="space.025"><Link href={`/browse/${m.key}`}>{m.summary}</Link>{batchName(m) ? <Small>{batchName(m)}</Small> : null}{m.labelWarning ? <Text color="color.text.warning">{m.labelWarning}</Text> : null}{m.reason ? <Box><Small>{m.reason}</Small></Box> : null}{m.coverage ? <Box><Text color="color.text.warning">{m.coverage}</Text></Box> : null}{m.sameItem?.length ? <Box><Text color="color.text.warning">{m.sameItem.join(' ')}</Text></Box> : null}</Stack> },
      { key: 'f', content: <Text as="strike" color="color.text.subtle">{timeCell(m.fromLabel)}</Text> },
      { key: 't', content: <Stack space="space.025"><Text weight="bold">{timeCell(m.toLabel)}</Text>{windows.length > 1 ? <Small>{m.window}</Small> : null}{m.startsAsEnds ? <Small>{handOverNote(m.startsAsEnds, m.to.start)}</Small> : null}</Stack> },
      { key: 'why', content: m.kind === 'exact'
        ? <Stack space="space.050"><Purpose m={m} /><Small>{shorter(m) ? `Set an exact time: the booking becomes these ${shorter(m)} minutes` : 'Set an exact time'}</Small></Stack> : <Purpose m={m} /> },
    ],
  }));
  const n = plan.moves.length;
  const after = every ? plan.after : !moveIds.length ? plan.before : choice?.after;
  const counting = !after && !choice?.failed;
  const shown = after || plan.after;
  const spareNote = noSpareNote(shown.noSpareServices);
  const selected = moveIds.length;
  const writesJira = plan.moves.some((m) => moveIds.includes(m.id) && m.writesJira);
  const head = [['Move', 9], ['Change', 37], ['Now', 18], ['New time', 18], ['Why', 18]].map(([h, w]) => ({ key: h, content: h, width: w }));
  const keys = plan.moves.filter((m) => moveIds.includes(m.id)).map((m) => m.key || 'a restricted change');
  const confirm = () => { setAsking(false); onApply(moveIds); };
  return (
    <Box xcss={planCard}>
      <Stack space="space.200">
        <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace="space.150">
          <Stack space="space.050">
            <Heading size="medium">{`${plural(n, 'new time')} to clear it`}</Heading>
            <Text color="color.text.subtle">{`Nothing changes until you apply.${windows.length === 1 ? ` Every move stays inside one window: ${windows[0]}.` : ' Every move stays inside a maintenance window.'}`}</Text>
          </Stack>
          <Inline space="space.100" alignBlock="center">
            <Button appearance="subtle" isDisabled={applying} onClick={onDiscard}>Discard</Button>
            {/* Not disabled while applying: the closing dialog gives the focus back here, and a disabled button would send it, and the page, further down. */}
            <LoadingButton appearance="primary" isLoading={applying} isDisabled={!selected} onClick={() => { if (applying) return; setAgreed(false); setAsking(true); }}>{`Apply ${plural(selected, 'move')}`}</LoadingButton>
          </Inline>
        </Inline>
        <Inline space="space.400" alignBlock="start" shouldWrap>
          <Delta label="Outages" from={plan.before.collisions} to={counting ? '…' : shown.collisions} good={!counting && shown.collisions < plan.before.collisions} />
          <Delta label="At risk" from={riskAmount(plan.before, money)} to={counting ? '…' : riskAmount(shown, money)} good={!counting && shown.costAtRisk < plan.before.costAtRisk} />
          <Delta label="Combinations with no spare left" from={plan.before.exposures} to={counting ? '…' : shown.exposures} good={!counting && shown.exposures < plan.before.exposures} />
        </Inline>
        {spareNote ? <Rich>{spareNote}</Rich> : null}
        {applying ? <Small>{`Moving ${plural(selected, 'change')} and adding a comment to each…`}</Small> : null}
        {every || !selected ? null : choice?.failed ? <Box><Text>These totals are for all the moves. Last Path checks the moves you ticked again when you apply them.</Text></Box>
          : choice?.down.length ? <Box><Text weight="medium" color="color.text.danger">{`With only the ticked moves, ${wordList(choice.down)} would still go down.`}</Text></Box>
          : choice ? <Box><Text weight="medium">{`The ticked ${selected === 1 ? 'move is' : 'moves are'} enough: nothing goes down.`}</Text></Box>
          : <Box><Text color="color.text.subtle">Checking the ticked moves…</Text></Box>}
        <PlanNotes plan={plan} />
        <DynamicTable label="Proposed new times" head={{ cells: head }} rows={rows} />
        <Inline><Button spacing="compact" appearance="subtle" iconAfter={open ? 'chevron-up' : 'chevron-down'} onClick={() => setOpen(!open)}>How this plan was made</Button></Inline>
        {open ? (
          <Box xcss={prose}>
            <Stack space="space.075">
              <Text>{`Moves stay inside maintenance windows and outside freezes. Times are in ${plan.zone}${offset ? ` (${offset})` : ''}.`}</Text>
              {[['Before', plan.before], ['After', plan.after]].filter(([, x]) => x.unfixed || (x.costAtRisk && x.costBasis)).map(([phase, x]) => <Text key={phase}>{planRisk(phase, x, money)}</Text>)}
              {boardExposures !== undefined && plan.before.exposures !== boardExposures ? <Text>{`A period with no spare that leads straight into an outage counts as part of that outage here, so the plan starts from ${plan.before.exposures} where the board shows ${boardExposures}.`}</Text> : null}
              <Text>To keep a change in place, add the Jira label last-path-pinned or match the keep-in-place search in setup. Then look for new times again.</Text>
              <Text>Only you can apply this plan, once, within an hour, if the schedule is unchanged.</Text>
            </Stack>
          </Box>
        ) : null}
      </Stack>
      <ModalTransition>
        {asking ? (
          <Modal onClose={() => setAsking(false)}>
            <ModalHeader><ModalTitle>{`Move ${plural(selected, 'change')}${writesJira ? ' in Jira' : ''}?`}</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.200">
                <Text>{`${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ` and ${keys.length - 8} more` : ''} will get the new planned times.`}</Text>
                <List type="unordered">
                  <ListItem>Each one gets the label last-path-moved and a comment with the reason, internal in Jira Service Management.</ListItem>
                  <ListItem>The assignee and the reporter are asked to re-approve if your process needs it. Moving an approved change does not re-run its approval.</ListItem>
                </List>
                <Checkbox label="The owners of these changes agreed" isChecked={agreed} onChange={() => setAgreed(!agreed)} />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setAsking(false)}>Cancel</Button>
              <Button appearance="primary" isDisabled={!agreed} onClick={confirm}>{`Move ${plural(selected, 'change')}`}</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Box>
  );
}

// ---------------------------------------------------------------- facts to confirm
// “If the group "X" must have 2 of 2 up (not 1): consequence” → the group is in the first column, so the second
// column keeps only the assumption and its consequence.
const factConsequence = (f) => {
  const at = f.sentence.indexOf('): ');
  if (at < 0 || !f.variantK || !f.n) return f.sentence;
  return `If ${f.variantK} of ${f.n} must be up: ${f.sentence.slice(at + 3)}`;
};
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// "2 more outages on Online store and Payments API. One change alone would be enough."
const factEffect = (f) => {
  const e = f && f.effect;
  if (!e || e.extraOutages < 0 || e.extraCost < 0) return null;
  // Long service lists read as noise: name three, count the rest.
  const names = (list) => (list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : andList(list));
  const services = e.services || [];
  const alone = e.aloneServices || [];
  const parts = [];
  if (e.extraOutages) parts.push(`${plural(e.extraOutages, 'more outage')}${services.length ? ` on ${names(services)}` : ''}`);
  if (alone.length) parts.push(e.extraOutages && alone.join() === services.join() ? 'one change alone would be enough' : `one change alone takes down ${names(alone)}`);
  if (!parts.length) {
    if (e.changedVerdicts) parts.push(`${plural(e.changedVerdicts, 'change')} ${e.changedVerdicts === 1 ? 'gets' : 'get'} a different verdict`);
    if (e.spareShift && e.spareShift.length) parts.push(`the times with no spare left move on ${names(e.spareShift)}`);
    if (e.plannedDowntimeServices && e.plannedDowntimeServices.length) parts.push(`more overlap inside planned downtime on ${names(e.plannedDowntimeServices)}`);
  }
  if (!parts.length && !e.extraCost) return null;
  return parts.length ? `${parts.map(upper).join('. ')}.` : 'More time at risk.';
};

function Facts({ facts, confirmed = [], canConfirm, truncated, pending, failed, onRetry, onChanged }) {
  const [saving, setSaving] = useState('');
  const [problem, setProblem] = useState('');
  const mark = async (f, value) => {
    if (saving) return;
    setSaving(f.groupId); setProblem('');
    try { await call('confirmFact', { groupId: f.groupId, k: f.k, n: f.n, members: f.members, confirmed: value }); await onChanged(); }
    catch (e) { setProblem(e.message); }
    setSaving('');
  };
  const nothing = !facts.length && !truncated && !pending && !failed;
  const rows = facts.map((f, i) => {
    const cost = f.effect && f.effect.extraCost > 0 ? f.effect.extraCost : 0;
    return {
      key: `${f.groupId}-${f.variantK}-${i}`,
      cells: [
        { key: `g-${i}`, content: <Text weight="bold">{f.groupName || f.groupId}</Text> },
        { key: `k-${i}`, content: <Text>{f.k && f.n ? `${f.k} of ${f.n} is enough` : ''}</Text> },
        { key: `v-${i}`, content: <Text>{f.variantK && f.n ? `${f.variantK} of ${f.n}` : ''}</Text> },
        { key: `s-${i}`, content: <Text>{factEffect(f) || factConsequence(f)}</Text> },
        { key: cost, content: <Text>{cost ? `about ${money(cost)} more` : ''}</Text> },
        ...(canConfirm ? [{ key: `c-${i}`, content: <LoadingButton spacing="compact" isLoading={saving === f.groupId} isDisabled={!!saving && saving !== f.groupId} onClick={() => mark(f, true)}>{`Yes, ${f.k} of ${f.n}`}</LoadingButton> }] : []),
      ],
    };
  });
  const head = (canConfirm
    ? [['Group', 18], ['The map says', 13], ['If it really needs', 13], ['Then', 31], ['At risk', 12], ['Owner confirmed?', 13]]
    : [['Group', 20], ['The map says', 14], ['If it really needs', 14], ['Then', 37], ['At risk', 15]]).map(([h, w]) => ({ key: h, content: h, width: w }));
  return (
    <Stack space="space.150">
      <Box xcss={prose}><Text>The verdicts trust the numbers in your service map. Confirm these with their owners before the CAB, because a wrong one changes a verdict.{canConfirm ? ' Once an owner says yes, mark it here and Last Path stops asking for 90 days, or until the group changes.' : ''}</Text></Box>
      {problem ? <SectionMessage appearance="error" title="Not saved"><Text>{problem}</Text></SectionMessage> : null}
      {rows.length ? <DynamicTable label="Facts to confirm" head={{ cells: head }} rows={rows} /> : null}
      {rows.length ? <Small>{`Extra cost at illustrative rates${rateNote(facts.find((f) => f.effect && f.effect.costBasis)?.effect)}.`}</Small> : null}
      {pending && !failed ? <Small>Testing each redundancy group one step stricter and one step looser…</Small> : null}
      {nothing || (!pending && !failed && !rows.length && !truncated) ? <Text>{confirmed.length ? 'No other redundancy number changes a verdict.' : 'No single redundancy number changes a verdict.'}</Text> : null}
      {confirmed.length ? (
        <Stack space="space.050">
          <Heading size="xsmall">Confirmed with their owners</Heading>
          {confirmed.map((f) => (
            <Inline key={f.groupId} space="space.100" alignBlock="center" shouldWrap>
              <Text>{`${f.groupName}: ${f.k} of ${f.n} is enough. Marked on ${f.on}.`}</Text>
              {canConfirm ? <Button spacing="compact" appearance="subtle" isDisabled={!!saving} onClick={() => mark(f, false)}>Ask again</Button> : null}
            </Inline>
          ))}
        </Stack>
      ) : null}
      {truncated && !failed ? <Small>Facts scan partial: more groups may matter.</Small> : null}
      {failed ? <Inline space="space.100" alignBlock="center"><Small>The facts could not be calculated.</Small><Button appearance="subtle" onClick={onRetry}>Try again</Button></Inline> : null}
    </Stack>
  );
}

// Where the changes on this board come from, and how fresh they are.
function SourceLine({ source, isAdmin, expanded = true }) {
  if (!source) return null;
  if (source.mode === 'jira') {
    const f = source.fields || {};
    const r = source.lastSync;
    const warn = ['warning', 'error'].includes(syncTone(r));
    // A stale schedule or pin warning always stays above the timeline.
    if (!expanded && !warn) return null;
    const line = syncLine(r, { includeDateCounts: false });
    return (
      <Stack space="space.050">
        {expanded ? <Box><Text>{`Changes come from Jira${isAdmin && source.jql ? ` (${source.jql})` : ''}.${f.start ? ` Times come from ${f.start} and ${f.end}.` : ''}${f.ci ? ` Items come from ${f.ci}.` : ''}`}</Text></Box> : null}
        <Box>{warn ? <Text color="color.text.warning">{line}</Text> : <Text>{line}</Text>}</Box>
      </Stack>
    );
  }
  if (!expanded) return null;
  return <Text>{`Planned times are kept in Last Path. Edit them from each work item's sidebar.${isAdmin ? ' To read them from Jira instead, connect your change fields in Setup.' : ''}`}</Text>;
}

// ---------------------------------------------------------------- windows
function WindowHeader({ w }) {
  const tot = w.totals || { changes: w.changes, naive: w.naive };
  return (
    <Inline space="space.150" alignBlock="center" shouldWrap>
      <Heading size="small">{w.label}</Heading>
      {tot.collisions ? <StatusLabel appearance="removed">{plural(tot.collisions, 'outage')}</StatusLabel> : null}
      {tot.exposures ? <StatusLabel appearance="moved">{`${plural(tot.exposures, 'combination')} with no spare left`}</StatusLabel> : null}
      {tot.alone ? <StatusLabel appearance="new">{plural(tot.alone, 'planned outage')}</StatusLabel> : null}
      {tot.unchecked ? <StatusLabel appearance="default">{`${tot.unchecked} not checked`}</StatusLabel> : null}
      {tot.freeze ? <StatusLabel appearance="moved">{`${plural(tot.freeze, 'change')} in a freeze`}</StatusLabel> : null}
      {tot.coveredCollisions ? <StatusLabel appearance="new">{`${tot.coveredCollisions} during planned downtime`}</StatusLabel> : null}
    </Inline>
  );
}
const cardsIn = (w) => w.collisions.length + w.exposures.length + w.alone.length + (w.coveredCollisions || []).length;
const omittedIn = (w) => Object.values(w.omitted || {}).reduce((a, b) => a + b, 0);
const atRisk = (w) => cardsIn(w) > 0 || omittedIn(w) > 0 || !!(w.totals?.freeze || w.totals?.unchecked);
const orderedWindows = (windows = []) => [...windows].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));

function cardsFor(w) {
  // Outages first, the ones with a known start before the ones that can move, each group in the order of the night.
  // Then what is left with no spare, then downtime somebody planned.
  const rank = ({ kind, ev }) => (kind === 'collisions' ? Number(!!ev.unfixed) : { coveredCollisions: 2, exposures: 3, alone: 4 }[kind]);
  return ['collisions', 'exposures', 'alone', 'coveredCollisions']
    .flatMap((kind) => (w[kind] || []).map((ev) => ({ kind, ev })))
    .sort((a, b) => rank(a) - rank(b) || a.ev.start - b.ev.start);
}

function WindowSection({ w, rovo, firstWindow, onShow }) {
  const omitted = w.omitted || {};
  const omittedCount = omittedIn(w);
  return (
    <Stack space="space.150">
      <WindowHeader w={w} />
      {cardsFor(w).map(({ kind, ev }) => {
        const key = `${w.id}-${kind}-${ev.id}`;
        if (kind === 'exposures') return <Exposure key={key} ev={ev} onShow={onShow} />;
        if (kind === 'alone') return <Planned key={key} ev={ev} onShow={onShow} />;
        const repeated = kind === 'collisions' && firstWindow?.has(ev.id) && firstWindow.get(ev.id) !== w.id;
        return <Collision key={key} ev={ev} rovo={rovo} repeated={repeated} onShow={onShow} />;
      })}
      {omittedCount ? <Small>{`${plural(omittedCount, 'more finding')} in this window did not fit on the page (${[omitted.collisions ? plural(omitted.collisions, 'outage') : null, omitted.exposures ? `${plural(omitted.exposures, 'combination')} with no spare left` : null, omitted.alone ? plural(omitted.alone, 'planned outage') : null, omitted.coveredCollisions ? `${omitted.coveredCollisions} during planned downtime` : null].filter(Boolean).join(', ')}). The totals above include them.`}</Small> : null}
    </Stack>
  );
}

function WindowSchedule({ w, names, moved, searchWarning }) {
  const tot = w.totals || { changes: w.changes, naive: w.naive };
  const partlyUnchecked = tot.notFullyChecked !== undefined ? tot.notFullyChecked : tot.unchecked;
  const allSafe = tot.changes > 0 && !atRisk(w) && (tot.safe === undefined ? !tot.unchecked : tot.safe === tot.changes);
  return (
    <Stack space="space.150">
      <WindowHeader w={w} />
      <Text color="color.text.subtle">{tot.changes ? `${plural(tot.changes, 'change')}, ${plural(tot.naive || 0, 'overlap warning')}.${allSafe && !searchWarning ? ' Every change in this window is safe as scheduled.' : ''}` : 'No upcoming changes in this window.'}</Text>
      {partlyUnchecked ? <Small>{`Last Path could not check every item for ${plural(partlyUnchecked, 'change')} in this window. Check the items and their service dependencies.`}</Small> : null}
      {w.timelineOmitted ? <Small>The timeline for this window is too large to draw here. The counts above are complete.</Small> : <Timeline t={w.timeline} names={names} highlight={moved} />}
    </Stack>
  );
}

// ---------------------------------------------------------------- CAB pack
function PackMessage({ pack, onForce, onNew }) {
  if (pack.descriptionProblem) {
    return (
      <SectionMessage appearance="warning" title="Could not update the CAB pack"
        actions={[<SectionMessageAction key="new" onClick={onNew}>Create a new CAB pack</SectionMessageAction>]}>
        <Text>{pack.descriptionProblem}</Text>
      </SectionMessage>
    );
  }
  if (pack.decisionsMarked) {
    return (
      <SectionMessage appearance="warning" title={`${pack.key} already has ${plural(pack.decisionsMarked, 'decision')} marked as done`}
        actions={[<SectionMessageAction key="open" href={`/browse/${pack.key}`}>{`Open ${pack.key}`}</SectionMessageAction>, <SectionMessageAction key="force" onClick={onForce}>Rewrite it anyway</SectionMessageAction>]}>
        <Text>Rewriting the decisions clears the marks in that list. Your team notes stay.</Text>
      </SectionMessage>
    );
  }
  const failed = Number(pack.linksFailed || 0);
  const skipped = Number(pack.linksSkipped || 0);
  const pending = Number(pack.linksPending || 0);
  const older = pack.olderPacks || [];
  const actions = pack.key ? [<SectionMessageAction key="open" href={`/browse/${pack.key}`}>{`Open ${pack.key}`}</SectionMessageAction>] : undefined;
  const lines = [];
  lines.push(`${pack.updated ? 'Updated the open pack' : 'Created'} ${pack.key}${pack.issueType ? ` (${pack.issueType})` : ''}${pack.scopeLabel ? ` for ${pack.scopeLabel.replace(/^All /, 'all ')}` : pack.windows ? ` for ${plural(pack.windows, 'maintenance window')}` : ''}. It lists the decisions the CAB needs to take, the outages and the facts to verify${pack.shortened ? ' (long tables shortened; the board has the rest)' : ''}.`);
  if (pack.linkPermission === false) lines.push('Links were not changed because you cannot link work items in that project.');
  else if (pack.linkToken && pack.updated) lines.push('Updating links to the changes…');
  else if (pending) lines.push(`Linking it to ${plural(pending, 'change')}…`);
  else if (pack.linkError) lines.push('The links to the changes could not be confirmed; check the work item.');
  else lines.push(`Linked to ${plural(pack.links || 0, 'change')}.${failed ? ` ${plural(failed, 'link')} failed.` : ''}${skipped ? ` ${plural(skipped, 'change')} ${skipped === 1 ? 'was' : 'were'} not linked (over the limit or not available).` : ''}${pack.linksUnconfirmed ? ` ${plural(pack.linksUnconfirmed, 'link')} could not be confirmed; check the work item before linking again.` : ''}`);
  const outdated = !pack.linkToken && pack.linksOutdated;
  if (outdated) lines.push('Some previous links may remain. Check the pack in Jira.');
  if (older.length) lines.push(older.length === 1 ? `${older[0]} is an older open pack for the same period. Close it in Jira.` : `Older open packs for the same period: ${older.join(', ')}. Close them in Jira.`);
  if (pack.typeWarnings && pack.typeWarnings.length) lines.push(`Other work types were refused: ${pack.typeWarnings.join(' ')}`);
  return (
    <SectionMessage appearance={failed || outdated || pack.linkError ? 'warning' : 'success'} title={pack.updated ? 'CAB pack updated' : 'CAB pack created'} actions={actions}>
      <Stack space="space.050">{lines.map((l, i) => <Box key={i}><Text>{l}</Text></Box>)}</Stack>
    </SectionMessage>
  );
}

const EVERY_WINDOW = { label: 'All upcoming windows', value: '' };
function PackDialog({ windows, packing, onClose, onCreate }) {
  const [scope, setScope] = useState(EVERY_WINDOW);
  const options = [EVERY_WINDOW, ...windows.filter((w) => w.id !== 'other' && (w.totals ? w.totals.changes : w.changes)).map((w) => ({ label: w.label, value: w.id }))];
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Write the CAB pack</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <Text>Last Path writes one Jira work item for the meeting: the decisions to take, each outage with its changes and cost, and the facts to verify. It links the changes. When it updates an open pack for the same period, it keeps your team notes.</Text>
          <Stack space="space.050">
            <Label labelFor="lp-pack-scope">Period</Label>
            <Select inputId="lp-pack-scope" options={options} value={scope} onChange={(v) => setScope(v || EVERY_WINDOW)} />
          </Stack>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <LoadingButton appearance="primary" isLoading={packing} onClick={() => onCreate(scope.value)}>Write the pack</LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

// ---------------------------------------------------------------- what changed
const NEWS = { 'new-outage': 'red', 'cleared-outage': 'green', 'new-no-spare': 'amber', 'cleared-no-spare': 'green', 'new-planned': 'planned' };
function Since({ since, onSeen }) {
  if (!since || !since.items || !since.items.length) return null;
  const bad = since.items.some((i) => i.type === 'new-outage');
  return (
    <SectionMessage appearance={bad ? 'warning' : 'information'} title={`Since you last looked${since.label ? ` (${since.label})` : ''}`}
      actions={[<SectionMessageAction key="seen" onClick={onSeen}>Got it</SectionMessageAction>]}>
      <Stack space="space.050">
        {since.items.map((i, k) => (
          <Inline key={k} space="space.075" alignBlock="center">
            {NEWS[i.type] ? <StatusIcon status={NEWS[i.type]} /> : <Icon glyph="info" color="color.icon.subtle" label="" />}
            <Text>{i.text}</Text>
          </Inline>
        ))}
      </Stack>
    </SectionMessage>
  );
}
const mapNews = (m) => {
  if (!m) return null;
  const part = (list, word) => (list && list.length ? `${plural(list.length, 'item')} ${word} (${list.slice(0, 4).join(', ')}${list.length > 4 ? '…' : ''})` : null);
  const parts = [part(m.added, 'added'), part(m.removed, 'removed'), m.changed ? `${plural(m.changed, 'item')} changed` : null].filter(Boolean);
  return parts.length ? `The service map was updated from Assets ${ago(m.at)}: ${parts.join(', ')}. Verdicts were recalculated.` : null;
};
const trendLine = (trend) => {
  if (!trend || trend.length < 2) return null;
  const last = trend[trend.length - 1];
  const before = trend[trend.length - 2];
  if (last.outages === before.outages) return null;
  return `${last.outages < before.outages ? 'Down' : 'Up'} from ${plural(before.outages, 'outage')} on ${before.day}.`;
};

// EmptyState sends its actions to Jira as they are, so it needs the button itself: call this there, do not nest it.
const SetupLink = ({ links, appearance, children, onNavigate }) => (links.setup
  ? <LinkButton appearance={appearance} href={links.setup}>{children}</LinkButton>
  : <Button appearance={appearance} onClick={onNavigate}>{children}</Button>);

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
  const [picked, setPicked] = useState(null);
  const [busy, setBusy] = useState(false);
  const [proposing, setProposing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState(null);
  const [moved, setMoved] = useState([]);
  const [links, setLinks] = useState({});
  const [navigationError, setNavigationError] = useState(null);
  const [pack, setPack] = useState(null);
  const [packing, setPacking] = useState(false);
  const [askPack, setAskPack] = useState(false);
  const request = useRef(0);
  const passes = useRef({ load: 0, running: false, timer: null, queued: null });
  const initialFocus = useRef(true);
  const [pathReady, setPathReady] = useState(false);
  const rovo = useRovo();
  const openSetup = () => goTo(MODULES.setup, setNavigationError);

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
        ...(m.facts ? { facts: m.facts, confirmedFacts: m.confirmedFacts || [] } : {}),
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
      if (n > 1) tellPathView('reload', {});
      if (d.maintenancePending) maintain(n, d.revision);
      return true;
    } catch (e) {
      if (n === request.current) setLoadError(e.message);
      return false;
    } finally {
      if (n === request.current) setRefreshing(false);
    }
  };
  // Open on the same finding as the first card. A late ready event or
  // maintenance update must never undo a choice the reader has made.
  useEffect(() => onPathViewReady(() => setPathReady(true)), []);
  useEffect(() => {
    if (!pathReady || !data || !initialFocus.current) return;
    if (data.empty) { tellPathView('replay', {}); return; } // Nothing of their own yet: open on a real outage.
    initialFocus.current = false;
    for (const w of orderedWindows(data.windows)) {
      if (w.id === 'other') continue; // The frame only draws maintenance windows.
      const first = cardsFor(w).find(({ ev }) => ev.services?.length && Number.isFinite(ev.start));
      if (first) { showOnNight(first.ev, true); break; }
    }
  }, [pathReady, data]);
  useEffect(() => { load(); appLinks().then(setLinks); }, []);
  const chooseCard = (ev) => { initialFocus.current = false; showOnNight(ev); };

  const propose = async () => {
    if (busy) return;
    initialFocus.current = false;
    setBusy(true); setProposing(true); setNotice(null); setError(null); setMoved([]);
    try {
      const found = await call('propose');
      setPlan(found);
      if (found.moves && found.moves.length) tellPathView('reload', { planId: found.id });
    } catch (e) { setError(e.message); }
    setBusy(false); setProposing(false);
  };
  const discard = () => { setPlan(null); tellPathView('reload', {}); };
  // The big number and the drawing follow the ticked moves too.
  const choose = (result, moveIds) => {
    setPicked({ planId: plan.id, after: result?.after, count: moveIds.length });
    tellPathView('reload', moveIds.length ? { planId: plan.id, moveIds } : {});
  };
  const apply = async (moveIds) => {
    if (busy || !moveIds.length) return;
    setBusy(true); setError(null);
    try {
      const r = await call('apply', { planId: plan.id, moveIds });
      const moves = movedRows(r, plan);
      const text = moveNotice(r, data.source && data.source.fields, { listed: true });
      if (!r.planRetained) setPlan(null);
      const fresh = await load();
      setMoved(r.applied.map((a) => a.key).filter(Boolean));
      setNotice({ text, moves, partial: !!(r.warning || (r.failed && r.failed.length)) });
      if (!fresh) setError('The board could not reload. Click Refresh to see the new schedule.');
    } catch (e) {
      setError(e.message);
      setPlan(null);
      await load();
    }
    setBusy(false);
  };
  const makePack = async (windowName, force, newPackFor) => {
    if (packing) return;
    setPacking(true); setError(null); setPack(null);
    try {
      const created = await call('cabPack', { ...(windowName ? { windowName } : {}), ...(force ? { force: true } : {}),
        ...(newPackFor ? { newPackFor } : {}) });
      setPack({ ...created, windowName });
      if (!created.descriptionProblem) setNotice((n) => (n ? { ...n, packed: true } : n)); // This pack already has the new times.
      if (created.linkToken) {
        try {
          const l = await call('linkCabPack', { linkToken: created.linkToken });
          setPack({ ...created, ...l, windowName, linkToken: null });
        } catch (e) {
          setPack({ ...created, windowName, linkToken: null, linksPending: 0, linkError: true });
        }
      }
    } catch (e) { setError(e.message); }
    setPacking(false); setAskPack(false);
  };
  const refresh = async () => {
    if (data && !data.empty) initialFocus.current = false;
    setError(null); setNotice(null); setPlan(null); setMoved([]); await load();
  };
  const continueSync = async () => {
    if (syncing || passes.current.running) return;
    if (passes.current.timer) { clearTimeout(passes.current.timer); passes.current.timer = null; }
    setSyncing(true); await maintain(request.current, data.revision, SYNC_PASSES); setSyncing(false);
  };
  const seen = async () => {
    const { revision } = data;
    setData((d) => ({ ...d, since: null }));
    try { await call('markSeen', { revision }); } catch (e) { /* It shows again on the next visit. */ }
  };

  if (!data && loadError) return <Failure title="Last Path could not load the change board" error={loadError} onRetry={refresh} />;
  if (!data) return <Loading text="Reading the change schedule and every service's redundancy…" />;
  const isAdmin = data.isAdmin === true;
  // SourceLine shows the most recent sync's pin warning. Keep the other
  // warnings visible even when background maintenance updates that sync.
  const warning = data.warning?.replace(data.source?.lastSync?.pinWarning || '', '').trim();
  if (data.empty) {
    const fromJira = data.source && data.source.mode === 'jira';
    return (
      <Stack space="space.200">
        {loadError ? <Failure title="Last Path could not check again" error={loadError} onRetry={refresh} /> : null}
        {error ? <Failure error={error} /> : null}
        {notice ? <SectionMessage appearance={notice.partial ? 'warning' : 'success'}><Text>{notice.text}</Text></SectionMessage> : null}
        <SyncNote data={data} maint={maint} syncing={syncing} onContinue={continueSync} />
        {warning ? <SectionMessage appearance="warning"><Text>{warning}</Text></SectionMessage> : null}
        {data.mapWarning ? <SectionMessage appearance="warning" title="Map health"><Text>{data.mapWarning}</Text></SectionMessage> : null}
        {fromJira ? <SourceLine source={data.source} isAdmin={isAdmin} /> : null}
        <EmptyState
          header={fromJira ? 'No upcoming changes found' : 'See which changes take a service down together'}
          description={fromJira
            ? (isAdmin ? 'Check the search and planned dates in Last Path setup.' : 'Ask a Jira administrator to check the change search.')
            : `Last Path compares your scheduled changes with the redundancy behind each service. It finds the ones that are safe alone but take a service down together, and proposes safe times. ${isAdmin ? 'Try it with 25 sample changes, or connect your own map and changes.' : 'Ask a Jira administrator to load the demo or connect your changes.'}`}
          primaryAction={isAdmin ? SetupLink({ links, appearance: 'primary', children: fromJira ? 'Open setup' : 'Get started', onNavigate: openSetup }) : null}
          secondaryAction={<Button isDisabled={refreshing} onClick={refresh}>{refreshing ? 'Checking…' : 'Check again'}</Button>}
        />
        {navigationError ? <Text>{navigationError}</Text> : null}
        {fromJira ? null : <Frame resource="path-view" />}
      </Stack>
    );
  }

  const t = data.totals;
  const canPlan = !data.editCheckFailed;
  const partial = t.notFullyChecked !== undefined ? t.notFullyChecked : t.unchecked;
  const incomplete = partial || t.rollingUnchecked || t.scheduleUnchecked || data.searchWarning;
  const covered = t.coveredCollisions || 0;
  // A rollback can carry a finding past a window boundary. The same opaque
  // event reference links the visible portions, even when issue keys are hidden.
  const firstWindow = new Map();
  const windows = orderedWindows(data.windows);
  for (const w of windows) {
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
      cells: [
        { key: `k-${c.id}`, content: <Rich><Item c={c} /></Rich> },
        { key: `s-${c.id}`, content: c.overdueWarning || c.dateWarning ? <Stack space="space.050">
          <Rich>{c.summary}</Rich>
          {[c.overdueWarning, c.dateWarning].filter(Boolean).map((why) => <Rich key={why} size="small" color="color.text.warning">{why}</Rich>)}
        </Stack> : <Text>{c.summary}</Text> },
        { key: Number(c.start) || 0, content: <Text>{`${String(c.when || '').replace(/ UTC[+-][\d:]+$/, '')}${c.pinned ? ' (Pinned)' : ''}`}</Text> },
        { key: `c-${c.id}`, content: c.servicesOnly
          ? <Stack space="space.050"><Text color="color.text.warning">{c.servicesOnlyWarning}</Text><Small>{c.servicesOnlyFix}</Small></Stack>
          : <Stack space="space.050">
            <Rich>{`${c.cis.join(', ')}${more(c.cisOmitted)}`}</Rich>
            {batchName(c) ? <Small>{batchName(c)}</Small> : null}
            {c.downtimeMin ? <Small>{`Declared downtime ${c.downtimeMin} min`}</Small> : null}
            {c.labelWarning ? <Rich color="color.text.warning">{c.labelWarning}</Rich> : null}
            {c.unknownCis?.length ? <Rich size="small" color="color.text.warning">{`Not in the map: ${c.unknownCis.join(', ')}${more(c.unknownCisOmitted)}`}</Rich> : null}
            {c.unlinkedCis?.length ? <Rich size="small" color="color.text.warning">{unlinkedNote(c.unlinkedCis)}</Rich> : null}
            {c.unlinkedCisOmitted ? <Small>{`${plural(c.unlinkedCisOmitted, 'more item')} without a service dependency.`}</Small> : null}
          </Stack> },
        { key: RANK[c.status] === undefined ? 9 : RANK[c.status], content: <Stack space="space.050" alignInline="start">
          <StatusLabel appearance={v.appearance}>{v.text}</StatusLabel>
          {c.freeze && c.status !== 'freeze' && c.status !== 'done' ? <Rich size="small" color="color.text.warning">{`Also in a freeze (${c.freeze}).`}</Rich> : null}
        </Stack> },
        { key: `p-${c.id}`, content: <Inline space="space.075" shouldWrap>{c.partners.map((p) => (/^[A-Z][A-Z0-9_]+-\d+$/.test(p) ? <Link key={p} href={`/browse/${p}`}>{p}</Link> : <Text key={p}>{p}</Text>))}{c.partnersOmitted ? <Text>{more(c.partnersOmitted)}</Text> : null}</Inline> },
      ],
    };
  });
  const tableHead = [
    { key: 'Key', content: 'Key', width: 8 }, { key: 'Summary', content: 'Summary' }, { key: 'Planned', content: 'Planned', isSortable: true },
    { key: 'Items', content: 'Takes down' }, { key: 'Verdict', content: 'Verdict', isSortable: true, width: 14 }, { key: 'With', content: 'Together with' },
  ];
  const risky = windows.filter(atRisk);
  const calm = windows.filter((w) => !atRisk(w) && (w.totals ? w.totals.changes : w.changes));
  const riskCount = t.collisions + (t.exposures || 0) + (t.alone || 0) + covered + (t.freeze || 0) + (t.unchecked || 0);
  const lastSync = data.source && data.source.mode === 'jira' && data.source.lastSync;
  const fixing = plan && plan.moves && plan.moves.length > 0;
  const chosen = fixing && picked?.planId === plan.id && picked.after ? picked : null;
  const planAfter = chosen ? chosen.after : plan?.after;
  const planMoves = chosen ? chosen.count : plan?.moves?.length;
  const news = mapNews(data.mapChange);

  return (
    <Stack space="space.250">
      <Inline spread="space-between" alignBlock="start" shouldWrap rowSpace="space.200">
        <Inline space="space.300" alignBlock="center" shouldWrap>
          <Step value={t.naive} label={t.naive === 1 ? 'overlap warning' : 'overlap warnings'} />
          <Arrow />
          <Step value={t.collisions} status={t.collisions ? 'red' : incomplete ? 'unchecked' : t.freeze ? undefined : 'green'} label={t.collisions === 1 ? 'combination takes a service down' : t.collisions ? 'combinations take a service down' : covered ? 'combinations take a service down outside planned downtime' : incomplete ? 'checked combinations take a service down' : 'combinations take a service down'} />
          {fixing ? <Arrow /> : null}
          {fixing ? <Step value={planAfter.collisions} status={planAfter.collisions ? 'red' : 'green'} label={`with ${plural(planMoves, 'new time')}`} /> : null}
          {canPlan && !plan && (t.collisions || t.exposures) ? <LoadingButton appearance="primary" isLoading={busy} onClick={propose}>{t.collisions ? `Find safe times for ${plural(t.collisions, 'outage')}` : 'Find safe times to give spares back'}</LoadingButton> : null}
        </Inline>
        <Stack space="space.050" alignInline="start">
          <Inline space="space.050" alignBlock="center">
            <LoadingButton isLoading={packing} isDisabled={busy} onClick={() => setAskPack(true)}>{pack && pack.key ? `Update CAB pack ${pack.key}` : 'Create CAB pack'}</LoadingButton>
            <AskCabPrep enabled={rovo} appearance="default" text="Prepare the CAB with Rovo" prompt="Prepare this week's CAB" />
            <Button appearance="subtle" iconBefore="refresh" isDisabled={refreshing || busy} onClick={refresh}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
            {isAdmin ? <SetupLink links={links} appearance="subtle" onNavigate={openSetup}>Setup</SetupLink> : null}
          </Inline>
          <Small>{`Times in ${data.zone}.${lastSync && lastSync.at ? ` Read from Jira ${ago(lastSync.at)}.` : ''} Checked on every edit.`}</Small>
        </Stack>
      </Inline>

      <Inline space="space.250" alignBlock="center" shouldWrap rowSpace="space.100">
        {t.costAtRisk ? <Fact status="red">{`${riskAmount(t, money, 'about ')} at risk, rollback time included, at the illustrative rates in your map`}</Fact> : null}
        {t.exposures ? <Fact status="amber">{`${plural(t.exposures, 'combination')} with no spare left`}</Fact> : null}
        {t.alone ? <Fact status="planned">{`${plural(t.alone, 'planned outage')} to approve`}</Fact> : null}
        {t.unchecked ? <Fact status="unchecked">{`${plural(t.unchecked, 'change')} not checked`}</Fact> : null}
        {t.freeze ? <Fact status="freeze">{`${plural(t.freeze, 'change')} in a freeze`}</Fact> : null}
        {t.safe ? <Fact status={data.searchWarning ? 'unchecked' : 'green'}>{`${plural(t.safe, 'change')} safe${data.searchWarning ? ' in the available schedule' : ''}`}</Fact> : null}
        {trendLine(data.trend) ? <Text color="color.text.subtle">{trendLine(data.trend)}</Text> : null}
        <Button spacing="compact" appearance="subtle" iconAfter={details ? 'chevron-up' : 'chevron-down'} onClick={() => setDetails(!details)}>How this was checked</Button>
      </Inline>
      <SourceLine source={data.source} isAdmin={isAdmin} expanded={details} />
      {details ? (
        <Box xcss={prose}>
          <Stack space="space.075">
            <Text>{overlapHelp} Last Path compares every combination of overlapping changes with the redundancy in your service map, minute by minute.</Text>
            <Box><Text>{`It keeps ${data.bufferMin} minutes of rollback time after each change unless the change sets its own.${data.freezes.length ? ` ${data.freezes.map(freezeText).join('. ')}.` : ''}`}</Text></Box>
            <Box><Text>A change with no planned dates yet is not on this board. Last Path checks it as soon as Jira has them.</Text></Box>
            {t.unfixed ? <Box><Text>{bookingNote(t)}</Text></Box> : null}
            <Box><Text>{`Costs use the illustrative rates in your map${rateNote(t)}.`}</Text></Box>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Code>{JQL}</Code>
              <LinkButton spacing="compact" appearance="subtle" href={`/issues/?jql=${encodeURIComponent(JQL)}`}>Open in Jira search</LinkButton>
              <Small>Save it as a filter and subscribe to get it by email.</Small>
            </Inline>
          </Stack>
        </Box>
      ) : null}

      <Since since={data.since} onSeen={seen} />
      {news ? <SectionMessage appearance="information"><Text>{news}</Text></SectionMessage> : null}
      {warning ? <SectionMessage appearance="warning"><Text>{warning}</Text></SectionMessage> : null}
      {data.mapWarning ? <SectionMessage appearance="warning" title="Map health"><Text>{data.mapWarning}</Text></SectionMessage> : null}
      {data.demoWaiting ? <Box><Text color="color.text.warning">The demo week will advance when a Jira administrator opens the board.</Text></Box> : null}
      {proposing ? <Small>Looking for safe slots inside the maintenance windows…</Small> : null}
      {pack ? <PackMessage pack={pack} onForce={() => makePack(pack.windowName, true)}
        onNew={() => makePack(pack.windowName, false, pack.key)} /> : null}
      {navigationError ? <Text>{navigationError}</Text> : null}
      {error ? <Failure error={error} /> : null}
      {loadError ? <Failure title="The board could not reload" error={loadError} onRetry={refresh} /> : null}
      {maint.stale ? <SectionMessage appearance="information" actions={[<SectionMessageAction key="r" onClick={refresh}>Refresh</SectionMessageAction>]}><Text>The schedule changed while this page was open.</Text></SectionMessage> : null}
      {data.visibilityFailed ? <SectionMessage appearance="warning" title="Work items are not named"><Text>{`Jira could not confirm which work items you can see, so Last Path shows the findings without naming ${data.unverifiedCount ? plural(data.unverifiedCount, 'work item') : 'any work item'}. Try Refresh in a moment.`}</Text></SectionMessage> : null}
      {data.editCheckFailed ? <SectionMessage appearance="warning"><Text>Jira could not check edit permissions, so moves are not offered until a successful Refresh.</Text></SectionMessage> : null}
      {notice ? (
        <SectionMessage appearance={notice.partial ? 'warning' : 'success'} title={notice.partial ? 'Check the results' : 'New times applied'}
          actions={[
            ...(pack && pack.key && !notice.packed ? [<SectionMessageAction key="pack" onClick={() => makePack(pack.windowName)}>{`Update CAB pack ${pack.key}`}</SectionMessageAction>] : []),
            <SectionMessageAction key="hide" onClick={() => setNotice(null)}>Hide</SectionMessageAction>,
          ]}>
          <Stack space="space.100">
            <Text>{notice.text}</Text>
            {notice.moves && notice.moves.length ? <List type="unordered">{notice.moves.map((m) => <ListItem key={m.key}>{`${m.key}: ${m.from ? `${m.from} → ` : ''}${m.to}`}</ListItem>)}</List> : null}
          </Stack>
        </SectionMessage>
      ) : null}
      {t.collisions === 0 && !notice && !t.rollingUnchecked && !t.scheduleUnchecked && !t.freeze && !data.searchWarning ? (
        <SectionMessage appearance={partial || covered ? 'warning' : 'success'} title={partial ? (covered ? 'No checked combination takes a service down outside planned downtime' : 'No checked combination takes a service down') : covered ? 'No combination takes a service down outside planned downtime' : 'No combination of upcoming changes takes a service down'}>
          <Text>{`${plural(t.changes, 'upcoming change')} compared with every service's redundancy.${covered ? ` ${covered === 1 ? 'One combination would' : `${covered} combinations would`} also take a service down during a planned outage.` : ''}${partial ? ` Last Path could not check every item for ${plural(partial, 'change')}. Check the items and their service dependencies.` : ''}`}</Text>
        </SectionMessage>
      ) : null}
      {plan ? <Plan key={plan.id} plan={plan} onApply={apply} onDiscard={discard} onReplan={propose} onChoice={choose} applying={busy} boardExposures={t.exposures} /> : null}

      <Tabs id="lp-board">
        <TabList>
          <Tab>{`The night${riskCount ? ` (${riskCount} to look at)` : ''}`}</Tab>
          <Tab>Schedule</Tab>
          <Tab>{`Facts to confirm${(data.facts || []).length ? ` (${data.facts.length})` : ''}`}</Tab>
          <Tab>{`All changes (${listed.length})`}</Tab>
        </TabList>
        <TabPanel>
          <Box xcss={panel}>
            <Stack space="space.300">
              <Frame resource="path-view" />
              {risky.map((w) => <WindowSection key={w.id} w={w} rovo={rovo} firstWindow={firstWindow} onShow={chooseCard} />)}
              {calm.length ? <Inline space="space.075" alignBlock="center"><StatusIcon status={data.searchWarning ? 'unchecked' : 'green'} /><Text>{`Nothing to look at in ${andList(calm.map((w) => `${w.name.toLowerCase().startsWith('outside') ? 'the time outside maintenance windows' : w.name} (${plural(w.totals ? w.totals.changes : w.changes, 'change')})`))}.`}</Text></Inline> : null}
            </Stack>
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}>
            <Stack space="space.400">
              {windows.map((w) => <WindowSchedule key={w.id} w={w} names={names} moved={moved} searchWarning={data.searchWarning} />)}
            </Stack>
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}>
            <Facts
              facts={data.facts || []}
              confirmed={data.confirmedFacts || []}
              canConfirm={isAdmin}
              onChanged={load}
              truncated={!!data.factsTruncated}
              pending={!!data.factsPending && !maint.failed}
              failed={!!data.factsFailed}
              onRetry={() => maintain(request.current, data.revision)}
            />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={panel}>
            <Stack space="space.100">
              {data.hiddenCount ? <Small>{`${plural(data.hiddenCount, 'tracked change')} ${data.hiddenCount === 1 ? 'is a work item' : 'are work items'} you cannot see; ${data.hiddenCount === 1 ? 'it counts' : 'they count'} in the verdicts but ${data.hiddenCount === 1 ? 'is' : 'are'} not listed or named.`}</Small> : null}
              {data.missingCount ? <Small>{`${plural(data.missingCount, 'tracked change')} could not be read by Last Path at its last check (deleted in Jira, or hidden from the app). They still count in the verdicts.${isAdmin ? ' You can untrack them in Last Path setup.' : ''}`}</Small> : null}
              {data.pastCount ? <Small>{`${plural(data.pastCount, 'finding')} about changes that already happened ${data.pastCount === 1 ? 'is' : 'are'} not shown.`}</Small> : null}
              <DynamicTable key={`changes-${data.revision}-${showDone ? 'all' : 'upcoming'}`} label="Upcoming changes" head={{ cells: tableHead }} rows={rows} rowsPerPage={30} defaultSortKey="Verdict" defaultSortOrder="ASC" />
              {finished.length ? <Inline><Button appearance="subtle" onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide finished changes' : `Show ${plural(finished.length, 'finished change')}`}</Button></Inline> : null}
              <Small>Open any work item to see its verdict in the Outage check section of its sidebar.</Small>
            </Stack>
          </Box>
        </TabPanel>
      </Tabs>
      <SyncNote data={data} maint={maint} syncing={syncing} onContinue={continueSync} />
      <ModalTransition>{askPack ? <PackDialog windows={data.windows} packing={packing} onClose={() => setAskPack(false)} onCreate={makePack} /> : null}</ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
