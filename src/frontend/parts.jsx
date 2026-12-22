import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Button, Icon, Inline, Link, SectionMessage, SectionMessageAction, Spinner, Stack, Text, TextArea, Textfield, xcss,
} from '@forge/react';
import { rovo } from '@forge/bridge';
import { batchName } from './forms';
import { plural } from './api';
import { StatusLabel } from './statusLabel';

// ---------------------------------------------------------------- typing
// UI Kit sends every keystroke to the app and back. A field tied to that round trip drops letters when
// somebody types fast, so the browser keeps the text and the field is rebuilt only when the app itself
// changes the value (a reset, a loaded file, an example).
// DynamicTable calls a cell's component as a plain function, so the one used in cells must not use hooks.
// Jira puts a margin between two neighbouring paragraphs. In its own box each line keeps the Stack's spacing.
export const Small = ({ children }) => <Box><Text size="small" color="color.text.subtle">{children}</Text></Box>;

export function TypedField(props) {
  return <TypedInput {...props} />;
}

function TypedInput({ value, onChange, isLong = false, ...rest }) {
  const text = String(value ?? '');
  const field = useRef({ typed: text, start: text, version: 0 });
  if (field.current.typed !== text) field.current = { typed: text, start: text, version: field.current.version + 1 };
  const type = (e) => {
    field.current.typed = String(e.target.value ?? '');
    onChange(e);
  };
  return isLong
    ? <TextArea key={field.current.version} {...rest} defaultValue={field.current.start} onChange={type} />
    : <Textfield key={field.current.version} {...rest} defaultValue={field.current.start} onChange={type} />;
}

// ---------------------------------------------------------------- shared states
const loadingBox = xcss({ paddingBlock: 'space.600' });

export function Loading({ text }) {
  return (
    <Box xcss={loadingBox}>
      <Stack space="space.150" alignInline="center">
        <Spinner size="large" label={text} />
        <Text color="color.text.subtle">{text}</Text>
      </Stack>
    </Box>
  );
}

// An error with a way out: “Try again” repeats the call that failed.
export function Failure({ title, error, onRetry }) {
  const actions = onRetry ? [<SectionMessageAction key="retry" onClick={onRetry}>Try again</SectionMessageAction>] : undefined;
  return (
    <SectionMessage appearance="error" title={title} actions={actions}>
      <Text>{error}</Text>
    </SectionMessage>
  );
}

// A Text with a link or bold inside renders as a paragraph that carries a top margin unless it is the first child of
// its container; the Box makes it a first child, so rich lines space like plain ones.
export const Rich = ({ children, ...props }) => <Box><Text {...props}>{children}</Text></Box>;

// A work item key that opens the work item; a restricted one has no key.
export const Item = ({ c }) => (c && c.key ? <Link href={`/browse/${c.key}`}>{c.key}</Link> : 'a restricted change');

// One change per line, “KEY summary”, so keys never break across lines.
export function Changes({ list }) {
  return (
    <Stack space="space.050">
      {list.map((c, i) => (
        c.key
          ? <Rich key={`${c.key}-${i}`}>{i > 0 ? '+ ' : ''}<Item c={c} />{c.summary ? ` ${c.summary}` : ''}{batchName(c) ? ' · ' + batchName(c) : ''}{c.labelWarning ? <Text color="color.text.warning">{' · ' + c.labelWarning}</Text> : null}</Rich>
          : <Text key={`hidden-${i}`}>{`${i > 0 ? '+ ' : ''}${c.summary || 'a change you cannot see'}`}</Text>
      ))}
    </Stack>
  );
}

// ---------------------------------------------------------------- cut-path diagram
const chipBase = { paddingInline: 'space.100', paddingBlock: 'space.050', borderRadius: 'radius.small', borderWidth: 'border.width', borderStyle: 'solid' };
const chipDown = xcss({ ...chipBase, backgroundColor: 'color.background.danger', borderColor: 'color.border.danger' });
const chipUp = xcss({ ...chipBase, backgroundColor: 'color.background.success', borderColor: 'color.border.success' });
const chipLast = xcss({ ...chipBase, backgroundColor: 'color.background.warning', borderColor: 'color.border.warning' });
const groupBase = { padding: 'space.100', borderRadius: 'radius.medium', borderWidth: 'border.width', borderStyle: 'solid' };
const groupDown = xcss({ ...groupBase, borderColor: 'color.border.danger' });
const groupLast = xcss({ ...groupBase, borderColor: 'color.border.warning' });
const groupOk = xcss({ ...groupBase, borderColor: 'color.border' });

const hits = (m) => m.touched === true || (Array.isArray(m.by) && m.by.length > 0);
// A group is drawn when something in it is down or a change touches it (even if its path still works).
const touched = (el) => (el.kind === 'ci'
  ? el.state === 'down'
  : el.state !== 'ok' || el.members.some((m) => m.state === 'down' || hits(m)));

const touchText = (m) => (m.by && m.by.length
  ? `${m.by.join(', ')} ${m.by.length > 1 ? 'touch' : 'touches'} part of it`
  : 'a change touches part of it');

function Member({ m, needed, k }) {
  const down = m.state === 'down';
  const style = down ? chipDown : needed ? chipLast : chipUp;
  let text;
  if (down) text = `${m.label} · down (${(m.by || []).join(', ')})`;
  else if (needed) text = `${m.label} · ${k > 1 ? 'up, required' : 'last one up'}${hits(m) ? ` (${touchText(m)})` : ''}`;
  else if (hits(m)) text = `${m.label} · still works (${touchText(m)})`;
  else text = `${m.label} · up`;
  return <Box xcss={style}><Text>{text}</Text></Box>;
}

function Element({ el }) {
  if (el.kind === 'ci') return <Member m={{ label: el.label, state: el.state, by: el.by }} needed={false} k={1} />;
  const style = el.state === 'down' ? groupDown : el.state === 'lastPath' ? groupLast : groupOk;
  const upLeft = Math.max(0, el.upCount);
  const verdict = el.state === 'down'
    ? (upLeft === 0 ? 'none up: the group fails' : `only ${upLeft} up: the group fails`)
    : el.state === 'lastPath' ? `${upLeft} up: no spare left` : `${upLeft} up`;
  // `by` names the changes that take a member down; hidden ones read "a hidden change".
  return (
    <Box xcss={style}>
      <Stack space="space.075">
        <Rich><Text as="strong">{el.name}</Text>{` · needs ${el.k} of ${el.n} · ${verdict}`}</Rich>
        <Inline space="space.050" shouldWrap>
          {el.members.map((m, i) => (
            <Member key={`${m.label}-${i}`} m={m} k={el.k} needed={el.state !== 'down' && el.spare === 0 && m.state === 'up'} />
          ))}
        </Inline>
      </Stack>
    </Box>
  );
}

// One service as a reliability block diagram: only the parts touched by the changes are drawn; healthy dependencies
// are listed in one line (left out in compact mode).
function drawnElements(d, compact) {
  // The group that fails is the answer, so it comes first.
  const rank = { down: 0, lastPath: 1 };
  const hot = d.elements.filter(touched).sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2));
  // A narrow card shows only what fails. The board draws the whole path.
  const failing = hot.filter((e) => e.state === 'down');
  return compact && !d.up && failing.length > 0 ? failing : hot;
}

// In a narrow card, services that go down for the same reason share one drawing.
export function sharedDiagrams(list) {
  const shared = new Map();
  for (const d of list) {
    const key = JSON.stringify([!!d.up, d.at, drawnElements(d, true)]);
    if (shared.has(key)) shared.get(key).names.push(d.name);
    else shared.set(key, { ...d, names: [d.name] });
  }
  return [...shared.values()].map(({ names, ...d }) => ({
    ...d, many: names.length > 1, name: names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0],
  }));
}

export function ServiceDiagram({ d, compact }) {
  const drawn = drawnElements(d, compact);
  const calm = d.elements.filter((e) => !touched(e));
  const brief = compact && !d.up && drawn.every((e) => e.state === 'down') && drawn.length > 0;
  const verb = d.up ? (d.many ? ' stay up' : ' stays up') : d.many ? ' go down' : ' goes down';
  return (
    <Stack space="space.100">
      <Rich>{d.scenario ? 'In this scenario, ' : ''}<Text as="strong">{d.name}</Text>{`${verb}${d.at ? ` (as of ${d.at})` : ''}. ${brief ? (drawn.length === 1 ? 'This is what fails:' : 'These fail:') : `${d.many ? 'They need' : 'It needs'} every one of these:`}`}</Rich>
      <Stack space="space.075">
        {drawn.map((el, i) => <Element key={`${el.id}-${i}`} el={el} />)}
      </Stack>
      {calm.length && !compact ? (
        <Text size="small" color="color.text.subtle">{`Also needs, all up at that moment: ${calm.map((e) => (e.kind === 'ci' ? e.label : `${e.name} (${Math.max(0, e.upCount)} of ${e.n} up)`)).join(', ')}.`}</Text>
      ) : null}
    </Stack>
  );
}

export function Diagrams({ list, compact }) {
  if (!list || !list.length) return null;
  return (
    <Stack space="space.150">
      {(compact ? sharedDiagrams(list) : list).map((d) => <ServiceDiagram key={d.id} d={d} compact={compact} />)}
    </Stack>
  );
}

// ---------------------------------------------------------------- window timeline
const track = xcss({ width: '100%', backgroundColor: 'color.background.neutral', borderRadius: 'radius.small' });
export const BAR = {
  red: 'color.background.danger.bold',
  booked: 'color.background.accent.blue.subtler',
  amber: 'color.background.warning.bold',
  planned: 'color.background.discovery.bold',
  freeze: 'color.background.information.bold',
  green: 'color.background.success.bold',
  unchecked: 'color.background.accent.gray.subtle',
  done: 'color.background.accent.gray.subtler',
};
const BUFFER = 'color.background.neutral.hovered';
const BAND = { collision: BAR.red, booked: BAR.booked, exposure: BAR.amber, alone: BAR.planned, freeze: 'color.background.neutral.bold' };
const seg = (pct, bg) => xcss({ width: `${Math.max(0, Math.min(100, pct))}%`, height: '12px', ...(bg ? { backgroundColor: bg } : {}) });
const label = xcss({ width: '24%' });
const lane = xcss({ width: '72%' });
const swatch = (bg) => xcss({ width: '12px', height: '12px', borderRadius: 'radius.small', backgroundColor: bg });
const SWATCH = {
  red: swatch(BAR.red), booked: swatch(BAR.booked), amber: swatch(BAR.amber), planned: swatch(BAR.planned), green: swatch(BAR.green),
  buffer: swatch(BUFFER), freeze: swatch(BAR.freeze), freezeBand: swatch(BAND.freeze), unchecked: swatch(BAR.unchecked), done: swatch(BAR.done),
};

function Lane({ name, parts, strong, link, frozen }) {
  return (
    <Inline space="space.100" alignBlock="center">
      <Box xcss={label}>
        <Text size="small" maxLines={1} weight={strong ? 'bold' : undefined}>{link ? <Link href={`/browse/${link}`}>{link}</Link> : null}{link ? name.slice(link.length) : name}</Text>
        {frozen ? <StatusLabel appearance="moved">In a freeze</StatusLabel> : null}
      </Box>
      <Box xcss={lane}>
        <Box xcss={track}>
          <Inline space="space.0">
            {parts.map((p, i) => <Box key={i} xcss={seg(p.pct, p.bg)} />)}
          </Inline>
        </Box>
      </Box>
    </Inline>
  );
}

function Axis({ ticks }) {
  if (!ticks || !ticks.length) return null;
  const parts = [];
  if (ticks[0].leftPct > 0) parts.push({ pct: ticks[0].leftPct, label: '' });
  ticks.forEach((tk, i) => parts.push({ pct: (i + 1 < ticks.length ? ticks[i + 1].leftPct : 100) - tk.leftPct, label: tk.label }));
  return (
    <Inline space="space.100" alignBlock="center">
      <Box xcss={label}><Text size="small" color="color.text.subtle">Time</Text></Box>
      <Box xcss={lane}>
        <Inline space="space.0">
          {parts.map((p, i) => <Box key={i} xcss={xcss({ width: `${Math.max(0, p.pct)}%` })}><Text size="small" color="color.text.subtle">{p.label}</Text></Box>)}
        </Inline>
      </Box>
    </Inline>
  );
}

function Legend({ bands, statuses = [], buffer, unchecked, done, booked }) {
  // Name only what this window draws.
  const items = [['red', 'Outage'], ['amber', 'No redundancy left'], ['planned', 'Planned outage'], ['freeze', 'In a freeze'], ['green', 'Safe']].filter(([k]) => statuses.includes(k));
  if (booked || bands.booked) items.push(['booked', 'Exact time not set']);
  if (buffer) items.push(['buffer', 'Rollback time']);
  if (unchecked) items.push(['unchecked', 'Not checked']);
  if (done) items.push(['done', 'Done']);
  if (bands.freeze) items.push(['freezeBand', 'Freeze']);
  return (
    <Inline space="space.200" alignBlock="center" shouldWrap>
      {items.map(([k, n]) => (
        <Inline key={k} space="space.050" alignBlock="center"><Box xcss={SWATCH[k]} /><Text size="small">{n}</Text></Inline>
      ))}
    </Inline>
  );
}

// “hidden” = a work item you cannot see; “unnamed” = Jira could not confirm what you can see.
const rowName = (r, names) => {
  if (!r.key || r.key === 'hidden') return 'a change you cannot see';
  if (r.key === 'unnamed') return 'a change (not named)';
  return `${r.key}${names[r.key] ? ` · ${names[r.key]}` : ''}`;
};

// Bars per change (rollback buffer lighter), with outage / no-spare / freeze bands on top. Percentages come from the
// backend already normalised to the window. `names` maps a key to its summary; `highlight` lists keys to draw even
// when safe (the changes just moved by a re-slot).
export function Timeline({ t, names = {}, highlight = [] }) {
  const [choice, setChoice] = useState(null);
  if (!t || !t.rows || !t.rows.length) return null;
  const risky = (r) => r.status && r.status !== 'green' && r.status !== 'done';
  const keep = (r) => risky(r) || (r.key && highlight.includes(r.key));
  // A window where nothing is at risk draws its safe changes, also right after new times were applied: that is the
  // picture people came to see. The reader's own choice wins.
  const all = choice ?? (t.rows.length <= 30 && !t.rows.some(risky) && t.rows.some((r) => r.status === 'green'));
  const shown = (all ? t.rows : t.rows.filter(keep)).slice().sort((a, b) => a.leftPct - b.leftPct);
  const hidden = t.rows.length - shown.length;
  const toggle = hidden > 0 || all
    ? <Button appearance="subtle" onClick={() => setChoice(!all)}>{all ? 'Show only changes at risk' : `Show all changes (${hidden} hidden)`}</Button>
    : null;
  // A window with nothing at risk: no empty axis, one line and the toggle.
  if (!shown.length) return toggle ? <Inline>{toggle}</Inline> : null;

  const bandLanes = {};
  for (const b of t.bands || []) (bandLanes[b.type] = bandLanes[b.type] || []).push(b);
  // Overlapping bands of one lane are drawn once, from the start of the first to the end of the last.
  const toParts = (items, bg) => {
    const parts = [];
    let cursor = 0;
    for (const it of [...items].sort((a, b) => a.leftPct - b.leftPct)) {
      const start = Math.max(cursor, it.leftPct);
      const end = Math.min(100, Math.max(it.leftPct + Math.max(it.widthPct, 0.5), start));
      if (end <= start) continue;
      if (start > cursor) parts.push({ pct: start - cursor });
      parts.push({ pct: end - start, bg: bg || BAND[it.type] });
      cursor = end;
    }
    return parts;
  };
  const NAMES = { collision: 'Outage', booked: 'Exact time not set', exposure: 'No redundancy left', alone: 'Planned outage', freeze: 'Freeze' };
  const booked = (r) => r.unfixed && r.status !== 'done' && r.status !== 'unchecked';
  return (
    <Stack space="space.075">
      <Axis ticks={t.ticks} />
      {['collision', 'booked', 'exposure', 'alone', 'freeze'].filter((k) => bandLanes[k]).map((k) => (
        <Lane key={k} name={NAMES[k]} strong parts={toParts(bandLanes[k])} />
      ))}
      {shown.map((r, i) => (
        <Lane
          key={`${r.key}-${r.leftPct}-${i}`}
          name={rowName(r, names)}
          frozen={r.status === 'freeze'}
          link={r.key && !['hidden', 'unnamed'].includes(r.key) ? r.key : null}
          parts={[{ pct: r.leftPct }, { pct: r.widthPct, bg: booked(r) ? BAR.booked : BAR[r.status] || BAR.unchecked }, ...(r.bufferPct ? [{ pct: r.bufferPct, bg: BUFFER }] : [])]}
        />
      ))}
      <Inline space="space.200" alignBlock="center" spread="space-between" shouldWrap>
        <Legend bands={bandLanes} statuses={[...new Set([...shown.filter((r) => !booked(r)).map((r) => r.status), ...(bandLanes.collision ? ['red'] : []), ...(bandLanes.exposure ? ['amber'] : []), ...(bandLanes.alone ? ['planned'] : [])])]} buffer={shown.some((r) => r.bufferPct)} booked={shown.some(booked)} unchecked={shown.some((r) => r.status === 'unchecked')} done={shown.some((r) => r.status === 'done')} />
        {toggle}
      </Inline>
    </Stack>
  );
}

// ---------------------------------------------------------------- ask the Rovo agent
export function useRovo() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => { rovo.isEnabled().then(setEnabled).catch(() => setEnabled(false)); }, []);
  return enabled;
}

export function AskCabPrep({ enabled, prompt, text = 'Ask CAB Prep', appearance = 'subtle' }) {
  const [failed, setFailed] = useState(false);
  if (!enabled) return null;
  const open = async () => {
    setFailed(false);
    try { await rovo.open({ type: 'forge', agentKey: 'cab-prep', agentName: 'CAB Prep (Last Path)', prompt }); } catch (e) { setFailed(true); }
  };
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Button appearance={appearance} onClick={open}>{text}</Button>
      {failed ? <Text size="small" color="color.text.danger">Rovo did not open. Try again, or open Rovo from the top bar and pick CAB Prep.</Text> : null}
    </Inline>
  );
}

// A small round icon with its colour, for card titles.
export const StatusIcon = ({ status }) => {
  const map = {
    red: ['status-error', 'color.icon.danger', 'Outage'],
    amber: ['status-warning', 'color.icon.warning', 'No redundancy left'],
    planned: ['calendar', 'color.icon.discovery', 'Planned outage'],
    freeze: ['calendar', 'color.icon.warning', 'In a freeze'],
    green: ['status-success', 'color.icon.success', 'Safe'],
    unchecked: ['question-circle', 'color.icon.subtle', 'Not checked'],
  };
  const [glyph, color, labelText] = map[status] || map.unchecked;
  return <Icon glyph={glyph} color={color} label={labelText} />;
};
