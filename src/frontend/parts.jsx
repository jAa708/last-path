import React, { useEffect, useState } from 'react';
import { Box, Button, Inline, Stack, Strong, Text, xcss } from '@forge/react';
import { rovo } from '@forge/bridge';

// ---------------------------------------------------------------- cut-path diagram
const chipBase = { paddingInline: 'space.100', paddingBlock: 'space.050', borderRadius: 'radius.small', borderWidth: 'border.width', borderStyle: 'solid' };
const chipDown = xcss({ ...chipBase, backgroundColor: 'color.background.danger', borderColor: 'color.border.danger' });
const chipUp = xcss({ ...chipBase, backgroundColor: 'color.background.success', borderColor: 'color.border.success' });
const chipLast = xcss({ ...chipBase, backgroundColor: 'color.background.warning', borderColor: 'color.border.warning' });
const groupBase = { padding: 'space.100', borderRadius: 'radius.medium', borderWidth: 'border.width', borderStyle: 'solid' };
const groupDown = xcss({ ...groupBase, borderColor: 'color.border.danger' });
const groupLast = xcss({ ...groupBase, borderColor: 'color.border.warning' });
const groupOk = xcss({ ...groupBase, borderColor: 'color.border' });

const touched = (el) => (el.kind === 'ci' ? el.state === 'down' : el.state !== 'ok' || el.members.some((m) => m.state === 'down'));

function Member({ m, lastStanding }) {
  const style = m.state === 'down' ? chipDown : lastStanding ? chipLast : chipUp;
  return (
    <Box xcss={style}>
      <Text>{m.state === 'down' ? `${m.label} · down (${m.by.join(', ')})` : lastStanding ? `${m.label} · last one up` : `${m.label} · up`}</Text>
    </Box>
  );
}

function Element({ el }) {
  if (el.kind === 'ci') return <Member m={{ label: el.label, state: el.state, by: el.by }} lastStanding={false} />;
  const style = el.state === 'down' ? groupDown : el.state === 'lastPath' ? groupLast : groupOk;
  const upLeft = Math.max(0, el.upCount);
  const verdict = el.state === 'down' ? `only ${upLeft} up: the group fails` : el.state === 'lastPath' ? `${upLeft} up: no spare left` : `${upLeft} up`;
  // `by` names the changes that take a member down; hidden ones read "a hidden change".
  return (
    <Box xcss={style}>
      <Stack space="space.075">
        <Text><Strong>{el.name}</Strong>{` · needs ${el.k} of ${el.n} · ${verdict}`}</Text>
        <Inline space="space.050" shouldWrap>
          {el.members.map((m, i) => <Member key={`${m.label}-${i}`} m={m} lastStanding={el.state !== 'down' && el.spare === 0 && m.state === 'up'} />)}
        </Inline>
      </Stack>
    </Box>
  );
}

// One service as a reliability block diagram: only the parts touched by the changes are drawn; healthy dependencies
// are listed in one line.
export function ServiceDiagram({ d }) {
  const hot = d.elements.filter(touched);
  const calm = d.elements.filter((e) => !touched(e));
  return (
    <Stack space="space.100">
      <Text><Strong>{d.name}</Strong>{`${d.up ? ' stays up' : ' goes down'}${d.at ? ` (as of ${d.at})` : ''}. It needs every one of these:`}</Text>
      <Stack space="space.075">
        {hot.map((el, i) => <Element key={`${el.id}-${i}`} el={el} />)}
      </Stack>
      {calm.length ? <Text>{`Also needs, all up at that moment: ${calm.map((e) => (e.kind === 'ci' ? e.label : `${e.name} (${Math.max(0, e.upCount)}/${e.n})`)).join(', ')}.`}</Text> : null}
    </Stack>
  );
}

export function Diagrams({ list }) {
  if (!list || !list.length) return null;
  return (
    <Stack space="space.150">
      {list.map((d) => <ServiceDiagram key={d.id} d={d} />)}
    </Stack>
  );
}

// ---------------------------------------------------------------- window timeline
const track = xcss({ width: '100%', backgroundColor: 'color.background.neutral', borderRadius: 'radius.small' });
const BAR = {
  red: 'color.background.danger.bold',
  amber: 'color.background.warning.bold',
  planned: 'color.background.discovery.bold',
  green: 'color.background.success.bold',
};
const BAND = { collision: 'color.background.danger.bold', exposure: 'color.background.warning.bold', alone: 'color.background.discovery.bold', freeze: 'color.background.neutral.bold' };
const seg = (pct, bg) => xcss({ width: `${Math.max(0, Math.min(100, pct))}%`, height: '12px', ...(bg ? { backgroundColor: bg } : {}) });
const label = xcss({ width: '18%' });
const lane = xcss({ width: '78%' });

function Lane({ name, parts }) {
  return (
    <Inline space="space.100" alignBlock="center">
      <Box xcss={label}><Text>{name}</Text></Box>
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

// Bars per change (rollback buffer lighter), with outage / no-spare / freeze bands on top. Percentages come from
// the backend already normalised to the window.
function Axis({ ticks }) {
  if (!ticks || !ticks.length) return null;
  const parts = [];
  if (ticks[0].leftPct > 0) parts.push({ pct: ticks[0].leftPct, label: '' });
  ticks.forEach((tk, i) => parts.push({ pct: (i + 1 < ticks.length ? ticks[i + 1].leftPct : 100) - tk.leftPct, label: tk.label }));
  return (
    <Inline space="space.100" alignBlock="center">
      <Box xcss={label}><Text>Time</Text></Box>
      <Box xcss={lane}>
        <Inline space="space.0">
          {parts.map((p, i) => <Box key={i} xcss={xcss({ width: `${Math.max(0, p.pct)}%` })}><Text size="small">{p.label}</Text></Box>)}
        </Inline>
      </Box>
    </Inline>
  );
}

export function Timeline({ t }) {
  const [all, setAll] = useState(false);
  if (!t || !t.rows || !t.rows.length) return null;
  const risky = t.rows.filter((r) => r.status && r.status !== 'green');
  const shown = all ? t.rows : risky;
  const hidden = t.rows.length - shown.length;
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
  const NAMES = { collision: 'Outage', exposure: 'No spare left', alone: 'Planned outage', freeze: 'Freeze' };
  return (
    <Stack space="space.050">
      <Axis ticks={t.ticks} />
      {['collision', 'exposure', 'alone', 'freeze'].filter((k) => bandLanes[k]).map((k) => <Lane key={k} name={NAMES[k]} parts={toParts(bandLanes[k])} />)}
      {shown.map((r, i) => (
        <Lane
          key={`${r.key}-${r.leftPct}-${i}`}
          name={r.key}
          parts={[{ pct: r.leftPct }, { pct: r.widthPct, bg: BAR[r.status] || BAR.green }, ...(r.bufferPct ? [{ pct: r.bufferPct, bg: 'color.background.neutral.hovered' }] : [])]}
        />
      ))}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Text>{`Colour = verdict of each change; the lighter grey after a bar is its rollback buffer.${!all && hidden > 0 ? ` ${hidden} safe change(s) are not drawn.` : ''}`}</Text>
        {hidden > 0 || all ? <Button appearance="subtle" onClick={() => setAll(!all)}>{all ? 'Show only changes at risk' : 'Show all changes'}</Button> : null}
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
export function AskCabPrep({ enabled, prompt, text = 'Ask CAB Prep' }) {
  if (!enabled) return null;
  return <Button appearance="subtle" onClick={() => rovo.open({ type: 'forge', agentKey: 'cab-prep', agentName: 'CAB Prep (Last Path)', prompt })}>{text}</Button>;
}
