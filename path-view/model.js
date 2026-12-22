// What the path view draws at one moment. Pure functions, no DOM: test/v4/path-model.test.mjs covers them.
// The engine's findings decide the status of a service. The lanes explain it.

const RANK = { down: 5, maybe: 4, planned: 3, spare: 2 };

export function nodeUp(node, down) {
  if (typeof node === 'string') return !down.has(node);
  if (node.all) return node.all.every((n) => nodeUp(n, down));
  return node.of.filter((n) => nodeUp(n, down)).length >= node.k;
}
export function leaves(node) {
  return typeof node === 'string' ? [node] : (node.all || node.of).flatMap(leaves);
}

const activeAt = (scenario, t) => scenario.changes.filter((c) => c.start <= t && t < c.until);

// Lanes of every gate at time t. A lane is closed when booked work holds one of its items (rollback time included).
// Work without an exact time, or done in batches, only may close it.
export function gatesAt(service, scenario, t) {
  const hard = new Map();
  const soft = new Map();
  for (const c of activeAt(scenario, t)) {
    for (const id of c.items) {
      const into = c.soft ? soft : hard;
      into.set(id, [...(into.get(id) || []), c]);
    }
  }
  return service.gates.map((gate) => {
    const lanes = gate.lanes.map((lane) => {
      const ids = leaves(lane.node);
      const by = (map) => [...new Set(ids.flatMap((id) => map.get(id) || []))];
      const closed = !nodeUp(lane.node, hard);
      const may = !closed && !nodeUp(lane.node, new Set([...hard.keys(), ...soft.keys()]));
      return { name: lane.name, state: closed ? 'closed' : may ? 'may' : 'open', by: closed ? by(hard) : may ? by(soft) : [] };
    });
    const count = (state) => lanes.filter((l) => l.state === state).length;
    const open = count('open');
    const usable = open + count('may');
    const state = usable < gate.k ? 'cut' : open < gate.k ? 'may' : open + count('may') === gate.k ? 'last' : 'free';
    return { ...gate, lanes, open, usable, state, touched: lanes.some((l) => l.state !== 'open') };
  });
}

export function findingAt(scenario, serviceId, t) {
  let best = null;
  for (const f of scenario.findings) {
    if (f.service !== serviceId || t < f.start || t >= f.end) continue;
    if (!best || RANK[f.kind] > RANK[best.kind]) best = f;
  }
  return best;
}

// down · maybe · planned · spare (a combination used up the spare) · single (no spare now, or never one) · double
export function statusAt(service, scenario, t) {
  const finding = findingAt(scenario, service.id, t);
  if (finding) return finding.kind;
  const gates = gatesAt(service, scenario, t);
  return gates.some((g) => g.state !== 'free') ? 'single' : 'double';
}

export function strip(service, scenario, window) {
  const cuts = new Set([window.start, window.end]);
  const add = (at) => { if (at > window.start && at < window.end) cuts.add(at); };
  const mine = new Set(service.gates.flatMap((g) => g.lanes.flatMap((l) => leaves(l.node))));
  for (const c of scenario.changes) if (c.items.some((id) => mine.has(id))) { add(c.start); add(c.until); }
  for (const f of scenario.findings) if (f.service === service.id) { add(f.start); add(f.end); }
  const times = [...cuts].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i + 1 < times.length; i++) {
    const status = statusAt(service, scenario, times[i]);
    const last = parts.at(-1);
    if (last && last.status === status) last.end = times[i + 1];
    else parts.push({ status, start: times[i], end: times[i + 1] });
  }
  return parts;
}

// The moments worth a look in a window, worst first in time order.
export function moments(view, scenario, window) {
  const known = new Map(view.services.map((s, i) => [s.id, i]));
  const seen = new Set();
  return scenario.findings
    .filter((f) => known.has(f.service) && f.start < window.end && f.end > window.start)
    .map((f) => ({ ...f, at: Math.max(f.start, window.start) }))
    .sort((a, b) => a.at - b.at || RANK[b.kind] - RANK[a.kind] || known.get(a.service) - known.get(b.service))
    .filter((f) => { const id = `${f.kind}|${f.at}|${f.changes.flat().join()}`; return !seen.has(id) && seen.add(id); });
}
export function firstMoment(view, scenario, window) {
  const list = moments(view, scenario, window);
  for (const kind of ['down', 'maybe', 'spare', 'planned']) {
    const hit = list.filter((m) => m.kind === kind);
    // Among outages lead with the one that breaks most lanes: it explains itself best.
    if (hit.length) return hit.sort((a, b) => (b.changes[0]?.length || 0) - (a.changes[0]?.length || 0) || a.at - b.at)[0];
  }
  return null;
}

// The rows worth drawing: services with something to look at in this window, on the current schedule. A calm window
// shows its first services instead, so the picture is never empty.
export function servicesToShow(view, window, selected, all = false) {
  if (all) return view.services;
  const busy = new Set(view.scenarios.now.findings.filter((f) => f.start < window.end && f.end > window.start).map((f) => f.service));
  const list = view.services.filter((s) => busy.has(s.id) || s.id === selected);
  return busy.size ? list : view.services.filter((s, i) => i < 8 || s.id === selected);
}

export const listText = (items, word = 'and') => (items.length < 2 ? items.join('')
  : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1)}`);
const nameOf = (c) => c.key || 'a change you cannot see';
const byNumber = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const keysOf = (lanes) => [...new Set(lanes.flatMap((l) => l.by.map(nameOf)))].sort(byNumber);

// The group where a finding happens: work from one of its combinations closes lanes there. Other groups may also be
// down to one lane at that hour, for reasons of their own.
export function blames(gate, finding) {
  if (!finding || !gate.touched || gate.state === 'free') return false;
  const keys = new Set(keysOf(gate.lanes));
  return finding.changes.some((set) => set.length && set.every((k) => keys.has(k)));
}

// One or two plain sentences: what happens to the service now, and which work causes it.
export function explain(service, scenario, t) {
  const finding = findingAt(scenario, service.id, t);
  const gates = gatesAt(service, scenario, t);
  const status = finding ? finding.kind : statusAt(service, scenario, t);
  const pick = (...states) => {
    const list = gates.filter((g) => states.includes(g.state) && g.touched);
    return list.find((g) => blames(g, finding)) || list[0];
  };
  const together = finding ? listText(finding.changes.map((set) => listText([...set].sort(byNumber))), 'or') : '';
  if (status === 'down') {
    const g = pick('cut');
    if (!g) return { status, title: `${service.name} would be down`, text: `${together} together take it down.` };
    const closed = g.lanes.filter((l) => l.state === 'closed');
    const left = g.lanes.filter((l) => l.state === 'open').map((l) => l.name);
    return { status, title: `${service.name} would be down`,
      text: `${g.name} needs ${g.k} of ${g.lanes.length} and ${left.length ? `only ${listText(left)} ${left.length > 1 ? 'are' : 'is'} left` : 'nothing is left'}. Taken down by ${listText(keysOf(closed))}.` };
  }
  if (status === 'maybe') {
    const g = pick('may', 'cut');
    const jobs = scenario.changes.filter((c) => c.soft === 'unfixed' && finding.changes.flat().includes(nameOf(c)));
    const minutes = [...new Set(jobs.map((c) => c.minutes))];
    return { status, title: `${service.name} can go down`,
      text: `${together} are booked for hours${minutes.length === 1 ? ` but need only ${minutes[0]} minutes each` : ' but need less'}. If they land together, nothing is left in ${g ? g.name : 'one of its groups'}. Exact times fix it.` };
  }
  if (status === 'planned') {
    const g = pick('cut');
    return { status, title: `${service.name} would be down on purpose`,
      text: `${together} ${finding.changes[0]?.length > 1 ? 'take' : 'takes'} ${g ? listText(g.lanes.filter((l) => l.state === 'closed').map((l) => l.name)) : 'it'} down, and there is no second one. Approve it as downtime.` };
  }
  const g = pick('last');
  const open = g ? g.lanes.filter((l) => l.state !== 'closed').map((l) => l.name) : [];
  const left = listText(open);
  if (status === 'spare') {
    return { status, title: `${service.name} has no spare left`,
      text: g ? `${together} used up the spare. If ${listText(open, 'or')} fails now, the service goes down.` : `${together} used up the spare.` };
  }
  if (status === 'single' && !g) {
    const alone = listText(gates.filter((x) => x.state !== 'free').map((x) => x.name));
    return { status, title: `${service.name} is up`, text: `It never has a spare for ${alone}. Any work there takes the service down.` };
  }
  if (status === 'single') {
    return { status, title: `${service.name} is up`,
      text: `No spare for now: ${left} ${open.length > 1 ? 'carry' : 'carries'} it while ${listText(keysOf(g.lanes))} ${keysOf(g.lanes).length > 1 ? 'finish' : 'finishes'}.` };
  }
  return { status: 'double', title: `${service.name} is up`, text: 'Every group it needs still has a spare.' };
}
