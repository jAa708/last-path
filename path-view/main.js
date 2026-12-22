import { events, invoke, router, view as page } from '@forge/bridge';
import { blames, explain, findingAt, firstMoment, gatesAt, moments, servicesToShow, strip } from './model.js';

// ---------------------------------------------------------------- small helpers
const NS = 'http://www.w3.org/2000/svg';
function make(ns, tag, attrs, ...kids) {
  const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
const h = (tag, attrs, ...kids) => make(null, tag, attrs, ...kids);
const s = (tag, attrs, ...kids) => make(NS, tag, attrs, ...kids);
const pen = document.createElement('canvas').getContext('2d');
const FONT = '"Atlassian Sans", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const widthOf = (text, size = 12.5, weight = 600) => { pen.font = `${weight} ${size}px ${FONT}`; return pen.measureText(text).width; };
const clip = (text, room, size, weight) => {
  if (widthOf(text, size, weight) <= room) return text;
  let cut = text.length;
  while (cut > 1 && widthOf(`${text.slice(0, cut)}…`, size, weight) > room) cut--;
  return `${text.slice(0, cut).trimEnd()}…`;
};
const twoLines = (text, room, size, weight) => {
  const lines = [''];
  for (const word of text.split(' ')) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (widthOf(next, size, weight) <= room || !lines.at(-1)) lines[lines.length - 1] = next;
    else lines.push(word);
  }
  return lines.length <= 2 ? lines.map((l) => clip(l, room, size, weight)) : [clip(lines[0], room, size, weight), clip(lines.slice(1).join(' '), room, size, weight)];
};

// ---------------------------------------------------------------- state
const root = document.getElementById('root');
const state = { view: null, own: null, windowId: null, scenario: 'now', service: null, t: 0, all: false, playing: false, error: null };
let clock = null;
let frame = 0;
const MINUTE = 60_000;
const STEP = 5 * MINUTE;
const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const scene = () => state.view.scenarios[state.scenario] || state.view.scenarios.now;
const span = () => state.view.windows.find((w) => w.id === state.windowId) || state.view.windows[0];
const chosen = () => state.view.services.find((x) => x.id === state.service) || state.view.services[0];
const at = (t) => clock.format(t);
const dayOf = (t) => new Intl.DateTimeFormat('en-US', { timeZone: state.view.zone, month: 'short', day: 'numeric' }).format(t);
const minutes = (a, b) => { const m = Math.round((b - a) / MINUTE); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const clampTime = (t) => { const w = span(); return Math.min(w.end - 1, Math.max(w.start, t)); };

function open(windowId) {
  state.windowId = windowId;
  const first = firstMoment(state.view, scene(), span());
  state.service = first ? first.service : state.view.services[0]?.id;
  state.t = first ? first.at : span().start;
}

// ---------------------------------------------------------------- the night
const LABEL = 196;
const ROW = 30;
const TOP = 30;

function nightChart(width) {
  const w = span();
  const services = servicesToShow(state.view, w, chosen().id, state.all);
  const right = width - 8;
  const x = (t) => LABEL + ((Math.min(w.end, Math.max(w.start, t)) - w.start) / (w.end - w.start)) * (right - LABEL);
  const height = TOP + services.length * ROW + 6;
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'group', 'aria-label': `${w.name}, one line per service` });

  const cx = x(state.t);
  const pill = Math.min(right - 22, Math.max(LABEL + 22, cx));
  const hours = [];
  for (let t = Math.ceil(w.start / (15 * MINUTE)) * 15 * MINUTE; t < w.end; t += 15 * MINUTE) if (at(t).endsWith(':00')) hours.push(t);
  const every = Math.ceil(hours.length / Math.max(1, Math.floor((right - LABEL) / 60)));
  hours.filter((_, i) => i % every === 0).forEach((t) => svg.append(
    s('line', { class: 'grid', x1: x(t), x2: x(t), y1: TOP - 6, y2: height - 6 }),
    // The dark clock replaces the hour it covers.
    ...(Math.abs(x(t) - pill) < 44 ? [] : [s('text', { class: 'hour', x: x(t), y: 16, 'text-anchor': t === w.start ? 'start' : 'middle' }, at(t))])));

  services.forEach((service, i) => {
    const y = TOP + i * ROW;
    const mid = y + ROW / 2;
    const on = service.id === chosen().id;
    const row = s('g', { class: `row${on ? ' on' : ''}`, onclick: () => { state.service = service.id; draw(); } },
      s('rect', { class: 'back', x: 0, y: y + 1, width, height: ROW - 2, rx: 6 }),
      s('text', { class: 'name', x: 10, y: mid + 4.5 }, clip(service.name, LABEL - 22, 13, on ? 600 : 400)));
    for (const part of strip(service, scene(), w)) {
      const a = x(part.start);
      const b = x(part.end);
      if (part.status === 'double') row.append(s('path', { class: 'rail', d: `M${a} ${mid - 2.5}H${b}M${a} ${mid + 2.5}H${b}` }));
      else if (part.status === 'single') row.append(s('path', { class: 'rail', d: `M${a} ${mid}H${b}` }));
      else if (part.status === 'spare' || part.status === 'maybe') row.append(s('path', { class: `rail ${part.status}`, d: `M${a} ${mid}H${b}` }));
      else {
        const text = `${part.status === 'planned' ? 'planned' : 'down'} ${minutes(part.start, part.end)}`;
        row.append(s('rect', { class: `gap ${part.status}`, x: a, y: mid - 9, width: Math.max(2, b - a), height: 18 }),
          s('path', { class: `stop ${part.status}`, d: `M${a} ${mid - 9}V${mid + 9}M${b} ${mid - 9}V${mid + 9}` }));
        if (widthOf(text, 11.5) + 14 < b - a) row.append(s('text', { class: `note ${part.status}`, x: (a + b) / 2, y: mid + 4, 'text-anchor': 'middle' }, text));
      }
    }
    svg.append(row);
  });

  // Drag anywhere over the lines to move the hour. The row under the pointer becomes the service below.
  const point = (e) => {
    const box = svg.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * width;
    const raw = w.start + ((px - LABEL) / (right - LABEL)) * (w.end - w.start);
    return { t: clampTime(Math.round(raw / STEP) * STEP), row: Math.floor(((e.clientY - box.top) / box.height * height - TOP) / ROW) };
  };
  const hit = s('rect', { class: 'hit', x: LABEL - 6, y: 0, width: right - LABEL + 12, height, fill: 'transparent' });
  hit.addEventListener('pointerdown', (e) => {
    pause();
    const p = point(e);
    if (services[p.row]) state.service = services[p.row].id;
    state.t = p.t;
    const move = (ev) => { state.t = point(ev).t; soon(); };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    draw();
  });
  svg.append(hit,
    s('line', { class: 'cursor', x1: cx, x2: cx, y1: 22, y2: height - 4, 'pointer-events': 'none' }),
    s('g', { 'pointer-events': 'none' }, s('rect', { class: 'pill', x: pill - 22, y: 2, width: 44, height: 20, rx: 5 }),
      s('text', { class: 'clock', x: pill, y: 16.5, 'text-anchor': 'middle' }, at(state.t))));
  return svg;
}

// ---------------------------------------------------------------- the track plan
function signText(lane) {
  const keys = lane.by.map((c) => c.key || 'hidden change');
  const extra = keys.length > 2 ? ` +${keys.length - 2}` : '';
  return `${lane.name} · ${keys.slice(0, 2).join(', ')}${extra}${lane.by.some((c) => c.moved) ? ' (new time)' : ''}`;
}

function trackPlan(width) {
  const service = chosen();
  const told = explain(service, scene(), state.t);
  const off = told.status === 'down' || told.status === 'planned';
  const gates = gatesAt(service, scene(), state.t);
  const HEAD = 74;
  const endName = twoLines(service.name, 112, 13, 600);
  const TAIL = 34 + 18 + Math.max(...endName.map((l) => widthOf(l, 13))) + 6;
  const finding = findingAt(scene(), service.id, state.t);
  const LANE = 36;
  const calm = gates.filter((g) => !g.touched);
  const hot = gates.filter((g) => g.touched);
  const need = (g) => Math.max(widthOf(g.name) + 24, ...g.lanes.map((l) => widthOf(l.state === 'open' ? l.name : signText(l), 12) + 92), 168);
  const room = width - HEAD - TAIL;
  // Groups nobody touches fold into short stretches so the closed ones get the space.
  const small = Math.max(84, Math.min(150, calm.length ? (room - hot.reduce((n, g) => n + need(g), 0)) / calm.length : 0));
  const wide = hot.length ? Math.max(0, (room - small * calm.length - hot.reduce((n, g) => n + need(g), 0)) / hot.length) : 0;
  const sizes = gates.map((g) => (g.touched ? need(g) + Math.min(wide, 160) : small));
  const total = Math.max(width, HEAD + TAIL + sizes.reduce((a, b) => a + b, 0));
  const lanes = Math.max(3, ...hot.map((g) => g.lanes.length));
  const CAP = 46;
  const height = CAP + lanes * LANE + 18;
  const cy = CAP + (lanes * LANE) / 2;
  const svg = s('svg', { width: total, height, viewBox: `0 0 ${total} ${height}`, role: 'img', 'aria-label': `${told.title} at ${at(state.t)}. ${told.text}` });
  const ways = s('g');
  const marks = s('g');
  svg.append(ways, marks);

  let live = true;
  let route = '';
  const line = (d, kind) => ways.append(s('path', { class: `way ${live ? kind : 'idle'}`, d }));
  const knot = (x) => marks.append(s('circle', { class: `knot${live ? '' : ' idle'}`, cx: x, cy, r: 4 }));

  marks.append(s('text', { class: 'end', x: 0, y: cy - 10 }, service.users ? service.users.toLocaleString('en-US') : 'Users'),
    s('text', { class: 'need', x: 0, y: cy + 20 }, service.users ? 'users' : ''));
  line(`M0 ${cy}H${HEAD - 8}`, '');
  route = `M0 ${cy}H${HEAD - 8}`;
  let x = HEAD - 8;
  gates.forEach((g, i) => {
    const w = sizes[i];
    const x1 = x + w;
    const n = g.lanes.length;
    const gap = g.touched ? LANE : Math.min(11, 30 / n);
    const guilty = blames(g, finding);
    const label = s('g', { class: g.state === 'cut' ? (told.status === 'planned' ? 'plangate' : 'cut') : g.state === 'may' ? 'maygate' : guilty ? 'last' : '' });
    const names = twoLines(g.name, w - 14, 12.5, 600);
    const wants = g.single ? 'no second one' : g.state === 'cut' ? `needs ${g.k}, has ${g.open}` : g.state === 'may' ? `needs ${g.k}, could have ${g.open}` : g.touched ? `needs ${g.k}, has ${g.open}` : `needs ${g.k} of ${n}`;
    names.forEach((text, k) => label.append(s('text', { class: 'gate', x: x + w / 2, y: 12 + k * 15, 'text-anchor': 'middle' }, text)));
    label.append(s('text', { class: 'need', x: x + w / 2, y: 13 + names.length * 15, 'text-anchor': 'middle' }, wants));
    marks.append(label);
    knot(x);
    const bend = g.touched ? 34 : 20;
    const cutHere = live && g.state === 'cut';
    g.lanes.forEach((lane, k) => {
      const y = cy + (k - (n - 1) / 2) * gap;
      const curve = `C${x + bend * 0.6} ${cy} ${x + bend * 0.4} ${y} ${x + bend} ${y}H${x1 - bend}C${x1 - bend * 0.4} ${y} ${x1 - bend * 0.6} ${cy} ${x1} ${cy}`;
      const full = `M${x} ${cy}${curve}`;
      if (live && !cutHere && k === g.lanes.findIndex((l) => l.state === 'open' || (g.open === 0 && l.state === 'may'))) route += curve;
      if (lane.state === 'open') {
        line(full, guilty && g.state === 'last' ? 'last' : '');
        if (g.touched) marks.append(s('text', { x: (x + x1) / 2, y: y - 8, 'text-anchor': 'middle' }, lane.name));
      } else {
        line(full, lane.state === 'may' ? 'may' : 'closed');
        const text = signText(lane);
        const size = widthOf(text, 12) + 18;
        const one = !state.view.replay && lane.by.length === 1 && lane.by[0].key;
        const words = s('text', { x: (x + x1) / 2, y: y + 4.5, 'text-anchor': 'middle' }, text);
        marks.append(s('g', { class: `sign ${lane.state === 'may' ? 'may' : told.status === 'planned' && g.state === 'cut' ? 'planned' : guilty || g.state === 'cut' ? 'hot' : ''}` },
          s('title', {}, lane.by.map((c) => `${c.key || 'Hidden change'}: ${c.summary}. ${at(c.start)} to ${at(c.until)}, rollback time included.`).join('\n')),
          s('rect', { x: (x + x1 - size) / 2, y: y - 12, width: size, height: 24, rx: 4 }),
          one ? s('a', { href: `/browse/${one}`, 'aria-label': `Open ${one}`, onclick: (e) => { e.preventDefault(); router.open(`/browse/${one}`); } }, words) : words));
      }
    });
    if (cutHere) { live = false; route += `H${x + 26}`; }
    x = x1;
  });
  if (off) live = false;
  knot(x);
  const end = x + 34;
  line(`M${x} ${cy}H${end - 11}`, '');
  if (live) route += `H${end - 11}`;
  // People on their way to the service. They stop where the last path is cut.
  if (!still) {
    const long = 1.4 + (x / 1000) * 3.2;
    for (let i = 0; i < 4; i++) {
      const begin = `${((-long * i) / 4).toFixed(2)}s`;
      const dot = s('circle', { class: `dot${live ? '' : ' lost'}`, r: 4 },
        s('animateMotion', { dur: `${long.toFixed(2)}s`, begin, repeatCount: 'indefinite', path: route }),
        s('animate', { attributeName: 'opacity', values: live ? '0;1;1;0' : '0;1;1;0', keyTimes: '0;0.06;0.94;1', dur: `${long.toFixed(2)}s`, begin, repeatCount: 'indefinite' }));
      ways.append(dot);
    }
  }
  const planned = told.status === 'planned' ? ' planned' : '';
  marks.append(s('circle', { class: `station${off ? ` off${planned}` : told.status === 'maybe' ? ' off maybe' : told.status === 'spare' ? ' warn' : ''}`, cx: end, cy, r: 11 }));
  if (off) marks.append(s('path', { class: `cross${planned}`, d: `M${end - 4} ${cy - 4}L${end + 4} ${cy + 4}M${end + 4} ${cy - 4}L${end - 4} ${cy + 4}` }));
  endName.forEach((text, k, all) => marks.append(
    s('text', { class: 'end', x: end + 18, y: cy + 4.5 + (k - (all.length - 1) / 2) * 16 }, text)));
  return { svg, told };
}

// ---------------------------------------------------------------- legend
const sample = (...parts) => s('svg', { viewBox: '0 0 26 12', 'aria-hidden': true }, ...parts);
// It explains only the marks that are in this window.
const legend = () => { const w = span(); const shows = (kind) => scene().findings.some((f) => f.kind === kind && f.start < w.end && f.end > w.start); return h('div', { class: 'key' },
  h('span', {}, sample(s('path', { class: 'rail', d: 'M0 3.5H26M0 8.5H26' })), 'Has a spare'),
  h('span', {}, sample(s('path', { class: 'rail', d: 'M0 6H26' })), 'No spare for now'),
  shows('spare') ? h('span', {}, sample(s('path', { class: 'rail spare', d: 'M0 6H26' })), 'No spare left') : null,
  shows('maybe') ? h('span', {}, sample(s('path', { class: 'rail maybe', d: 'M0 6H26' })), 'Can go down: exact times not set') : null,
  !shows('down') ? null : h('span', {}, sample(s('rect', { class: 'gap', x: 2, y: 0, width: 22, height: 12 }), s('path', { class: 'stop', d: 'M2 1V11M24 1V11' })), 'Down'),
  shows('planned') ? h('span', {}, sample(s('rect', { class: 'gap planned', x: 2, y: 0, width: 22, height: 12 }), s('path', { class: 'stop planned', d: 'M2 1V11M24 1V11' })), 'Planned downtime') : null); };

// ---------------------------------------------------------------- play
let timer = null;
function pause() { state.playing = false; if (timer) { clearInterval(timer); timer = null; } }
function play() {
  if (state.playing) { pause(); draw(); return; }
  const w = span();
  if (state.t >= w.end - STEP) state.t = w.start;
  state.playing = true;
  let hold = 0;
  let last = null;
  timer = setInterval(() => {
    // Wait a moment on every new problem so there is time to read it.
    if (hold > 0) { hold--; return; }
    const next = state.t + STEP;
    if (next >= span().end) { pause(); draw(); return; }
    state.t = next;
    const hit = moments(state.view, scene(), span()).filter((m) => m.at <= next && next < m.end && m.kind !== 'maybe')
      .sort((a, b) => b.at - a.at)[0];
    if (hit && hit !== last && `${hit.service}${hit.at}` !== last) { last = `${hit.service}${hit.at}`; state.service = hit.service; hold = still ? 8 : 12; }
    draw();
  }, still ? 500 : 140);
  draw();
}
function nextProblem() {
  pause();
  const list = moments(state.view, scene(), span());
  if (!list.length) return;
  const now = list.findIndex((m) => m.service === state.service && state.t >= m.at && state.t < m.end);
  const to = now >= 0 ? list[(now + 1) % list.length] : list.find((m) => m.at > state.t) || list[0];
  state.service = to.service;
  state.t = clampTime(to.at);
  draw();
}

// ---------------------------------------------------------------- page
const soon = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); }); };

function draw() {
  if (state.error) { root.replaceChildren(h('div', { class: 'view' }, h('div', { class: 'empty' }, state.error))); return; }
  const { view } = state;
  if (!view) return;
  if (!view.windows.length || !view.services.length) { root.replaceChildren(); return; }
  const focus = document.activeElement?.dataset?.id;
  const width = Math.max(640, root.clientWidth - 34);
  const w = span();
  const list = moments(view, scene(), w);
  const worst = (win) => { const m = firstMoment(view, scene(), win); return m ? m.kind : null; };
  const { svg, told } = trackPlan(width);
  const said = view.replay && state.scenario === 'now' ? told.title.replace('would be down', 'was down') : told.title;
  const hidden = view.services.length - servicesToShow(view, w, chosen().id).length;
  const icon = (d) => s('svg', { viewBox: '0 0 12 12', 'aria-hidden': true }, s('path', { d }));

  const slider = h('input', { class: 'scrub', type: 'range', 'data-id': 'time', min: 0, max: Math.round((w.end - w.start) / STEP) - 1, value: Math.round((state.t - w.start) / STEP),
    'aria-label': 'Time', 'aria-valuetext': `${at(state.t)}. ${told.title}. ${told.text}`,
    oninput: (e) => { pause(); state.t = w.start + Number(e.target.value) * STEP; soon(); } });

  const { replay } = view;
  const names = replay?.scenarios || { now: 'As scheduled', plan: 'With the new times' };
  root.replaceChildren(h('div', { class: 'view' },
    replay ? h('div', { class: 'story' },
      h('div', { class: 'told' }, h('h3', {}, replay.title), h('p', {}, replay.text)),
      state.own ? h('button', { class: 'act', 'data-id': 'back', onclick: leaveReplay }, 'Back to your changes') : null) : null,
    h('div', { class: 'bar' },
      h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Maintenance window' }, view.windows.map((win) => h('button', {
        class: 'tab', role: 'tab', 'data-id': `w-${win.id}`, 'aria-selected': String(win.id === w.id), title: win.label,
        onclick: () => { pause(); open(win.id); draw(); },
      }, win.name.replace(/ window$/i, ''), h('span', { class: 'day' }, dayOf(win.start)), worst(win) ? h('i', { class: worst(win), title: 'Has something to look at' }) : null))),
      h('div', { class: 'tools' },
        view.scenarios.plan ? h('div', { class: 'choice', role: 'tablist', 'aria-label': 'Schedule' },
          [['now', names.now], ['plan', names.plan]].map(([id, name]) => h('button', {
            class: 'tab', role: 'tab', 'data-id': `s-${id}`, 'aria-selected': String(state.scenario === id), onclick: () => { pause(); state.scenario = id; draw(); },
          }, name))) : null,
        list.length && replay ? null : list.length ? h('button', { class: 'act', 'data-id': 'next', onclick: nextProblem }, 'Next problem', icon('M4 1l5 5-5 5z'))
          : h('span', { class: 'calm' }, icon('M1.5 6.5l3 3 6-7'), 'Nothing goes down'),
        h('button', { class: 'act', 'data-id': 'play', onclick: play }, state.playing ? icon('M2 1h3v10H2zM7 1h3v10H7z') : icon('M2 1l9 5-9 5z'), state.playing ? 'Pause' : replay ? 'Play the hours' : 'Play the night'))),
    h('div', { class: 'night' }, slider, nightChart(width)),
    h('div', { class: 'foot' }, legend(), hidden > 0 || state.all ? h('button', { class: 'more', 'data-id': 'all', onclick: () => { state.all = !state.all; draw(); } },
      state.all ? 'Show only services at risk' : `Show ${hidden} calm ${hidden === 1 ? 'service' : 'services'}`) : null),
    h('div', { class: 'plan' },
      h('div', { class: `say ${told.status}` }, h('h3', {}, said), h('span', { class: 'when' }, `at ${at(state.t)}`)),
      h('p', { class: 'why' }, replay && state.scenario === 'plan' ? `${told.text} ${replay.offer}` : told.text),
      h('div', { class: 'track' }, svg)),
    replay ? h('p', { class: 'facts' }, `${replay.facts} `, h('a', { href: replay.source.url, onclick: (e) => { e.preventDefault(); router.open(replay.source.url); } }, replay.source.label))
      : h('p', { class: 'facts own' }, h('button', { class: 'more', 'data-id': 'replay', onclick: showRealOutage }, 'Replay a real outage: two maintenances, 72 minutes down'))));
  if (focus) root.querySelector(`[data-id="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

// A published outage, drawn with the same engine and the same picture. The reader's own view waits behind it.
async function showRealOutage() {
  pause();
  try {
    const res = await invoke('realOutage', {});
    if (!res?.ok) throw new Error(res?.error || 'It could not load.');
    if (!state.view?.replay) state.own = state.view?.windows.length ? { view: state.view, windowId: state.windowId, scenario: state.scenario, service: state.service, t: state.t } : null;
    use(res.data);
    Object.assign(state, { scenario: 'now', error: null });
    open(res.data.windows[0].id);
  } catch (e) { if (!state.view) state.error = `The real outage could not load. ${e.message}`; }
  draw();
  root.querySelector('[data-id="back"]')?.focus({ preventScroll: true });
}
function leaveReplay() {
  pause();
  const { view, ...rest } = state.own;
  use(view);
  Object.assign(state, rest, { own: null });
  draw();
  root.querySelector('[data-id="replay"]')?.focus({ preventScroll: true });
}
function use(view) {
  state.view = view;
  clock = new Intl.DateTimeFormat('en-GB', { timeZone: view.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

async function load(planId, moveIds) {
  try {
    const res = await invoke('pathView', planId ? { planId, moveIds } : {});
    if (!res?.ok) throw new Error(res?.error || 'The path view could not load.');
    const fresh = res.data;
    // An empty board opens on the real outage. Keep it when there is still nothing of the reader's own to draw.
    if (state.view?.replay && !state.own && !fresh.windows.length) return;
    // Otherwise a reload shows the reader's own changes again.
    if (state.own) Object.assign(state, state.own, { own: null });
    const before = state.view?.replay ? null : state.view;
    use(fresh);
    state.error = null;
    if (state.scenario === 'plan' && !fresh.scenarios.plan) state.scenario = 'now';
    if (planId && fresh.scenarios.plan) state.scenario = 'plan';
    if (!before || !fresh.windows.some((x) => x.id === state.windowId) || !fresh.services.some((x) => x.id === state.service)) {
      if (fresh.windows.length) open((fresh.windows.find((x) => firstMoment(fresh, scene(), x)) || fresh.windows[0]).id);
    }
    if (fresh.windows.length) state.t = clampTime(state.t);
  } catch (e) {
    if (!state.view) state.error = `The path view could not load. ${e.message}`;
  }
  draw();
}

// The board tells this view what to show: a finding the reader picked, a plan they asked for, or fresh data.
let wanted = null;
function focusOn({ service, start, quiet } = {}) {
  if (!state.view) { wanted = { service, start, quiet }; return; }
  const win = state.view.windows.find((x) => start >= x.start && start < x.end);
  if (!win || !state.view.services.some((x) => x.id === service)) return;
  pause();
  Object.assign(state, { windowId: win.id, service, scenario: 'now' });
  state.t = clampTime(start);
  draw();
  // The reader pressed a button further down the page. Bring the picture to them.
  // The first finding opens by itself, so the page stays where it is.
  if (!quiet) root.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
}
events.on('last-path:focus', focusOn);
events.on('last-path:reload', ({ planId, moveIds } = {}) => load(planId, moveIds));
events.on('last-path:replay', () => { if (!state.view?.replay) showRealOutage(); });

page.theme?.enable?.().catch(() => {});
new ResizeObserver(() => { if (Math.abs((draw.width || 0) - root.clientWidth) > 1) { draw.width = root.clientWidth; draw(); } }).observe(root);
load().then(() => {
  if (wanted) { focusOn(wanted); wanted = null; }
  events.emit('last-path:ready', {});
});
