'use strict';

// All times below are local to the company. The caller chooses the Saturday
// and time zone when converting them to the engine's epoch milliseconds.
const SERVICES = [
  ['orders', 'Order entry'], ['billing', 'Billing'], ['shop', 'Online store'],
  ['dispatch', 'Dispatch'], ['payroll', 'Payroll'], ['support', 'Customer support'],
  ['stock', 'Stock control'], ['payments', 'Payments'], ['hr', 'HR portal'],
  ['reports', 'Reporting'],
];
const UNITS = ['Retail', 'Wholesale', 'Enterprise', 'International'];
const INFRA = [
  ['core', 'Core switch'], ['fw', 'Firewall'], ['dns', 'DNS server'], ['lb', 'Load balancer'],
];
const SHAPES = ['pair', 'trio', 'farm', 'paths'];
const BUFFER = 30;

// Mulberry32 advances a private 32-bit state. Integer seeds differing by
// a multiple of 2^32 give the same sequence. No process-wide random state.
function mulberry32(seed) {
  if (!Number.isSafeInteger(seed)) throw new TypeError('Expected an integer seed');
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function draws(seed) {
  const next = mulberry32(seed);
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (items) => items[int(0, items.length - 1)];
  // Shuffle a copy so an earlier call can never affect a later seed.
  function shuffle(items) {
    const result = items.slice();
    for (let i = result.length - 1; i > 0; i -= 1) {
      const j = int(0, i);
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }
  return { int, pick, shuffle };
}

function addUnit(topology, unit, { int, pick, shuffle }) {
  const prefix = unit ? unit.toLowerCase() + '-' : '';
  const title = unit ? unit + ' ' : '';
  const count = unit ? 8 : int(6, 10);
  const extra = unit ? 5 : int(2, 7);
  const ci = (id, type, site) => {
    topology.cis.push({ id, name: id, type, dc: 'DC' + site });
    return id;
  };

  // Keep the member-to-CI mapping for planting. To disable a database path
  // it suffices to stop either its server or its local storage array.
  function group(code, label, shape, type = 'Application server') {
    const stem = prefix + code;
    const id = 'g-' + stem;
    const k = shape === 'trio' || shape === 'farm' ? 2 : 1;
    const size = { pair: 2, trio: 3, farm: 4, paths: 2 }[shape];
    const members = Array.from({ length: size }, (_, i) => {
      const site = (i % 2) + 1;
      if (shape === 'paths') {
        return [ci(stem + '-db-' + site, 'Database', site), ci(stem + '-san-' + site, 'Storage array', site)];
      }
      return [ci(stem + '-' + (i + 1), type, site)];
    });
    const of = members.map((member) => member.length === 1
      ? 'ci:' + member[0]
      : { all: member.map((item) => 'ci:' + item) });
    const name = title + label + (shape === 'paths' ? ' database paths' : ' pool');
    topology.groups.push({ id, name, k, of });
    return { ref: 'grp:' + id, members, losses: size - k + 1 };
  }

  const [core, ...others] = INFRA.map(([code, label]) => group(code, label, 'pair', label));
  const shared = shuffle(others);
  const roles = shuffle(SERVICES).slice(0, count);
  // Reserve every shape and a second four-node farm for an independent
  // exposure. Even with the smallest service count, every shape fits.
  const shapes = [...SHAPES, 'farm'];
  while (shapes.length < count + extra) shapes.push(pick(SHAPES));
  const local = shuffle(shapes).map((shape, i) => {
    if (i < count) return group(roles[i][0], roles[i][1], shape);
    const n = i - count + 1;
    return group('data-' + n, 'Data platform ' + n, shape, 'Data processing node');
  });
  const services = roles.map(([code, name], i) => {
    // Rotate a mandatory pair across services so no infrastructure is orphaned.
    const primary = shared[i % shared.length];
    const optional = shuffle(shared.filter((g) => g !== primary)).slice(0, int(0, 2));
    const all = [core, primary, ...optional, local[i]].map((g) => g.ref);
    return {
      id: prefix + code, name: title + name, users: 100 * int(3, 1200),
      costPerHour: 100 * int(15, 650), structure: { all },
    };
  });
  for (const extraGroup of local.slice(count)) {
    for (const svc of shuffle(services).slice(0, int(1, 2))) svc.structure.all.push(extraGroup.ref);
  }
  const owner = pick(services);
  const standalone = ci(owner.id + '-batch-1', 'Batch server', int(1, 2));
  owner.structure.all.push('ci:' + standalone);
  topology.services.push(...services);
  return { local, core, shared, standalone };
}

function maintenanceWindows() {
  return [[0, 'Saturday'], [1, 'Sunday'], [3, 'Tuesday'], [4, 'Wednesday'], [5, 'Thursday']]
    .map(([day, name]) => ({
      id: 'w-' + day, name: name + ' maintenance', type: 'maintenance', day,
      startHour: day < 2 ? 0 : 20, durationMin: day < 2 ? 360 : 240,
    }));
}

// Defaults make one ordinary company. For timing, { scaled: true } makes
// four independent business units sharing the two physical sites.
function generateCompany(seed, { scaled = false, changeCount } = {}) {
  const random = draws(seed);
  const { int, pick, shuffle } = random;
  const topology = { cis: [], groups: [], services: [] };
  const units = (scaled ? UNITS : ['']).map((name) => addUnit(topology, name, random));
  const count = changeCount === undefined ? (scaled ? 250 : int(20, 40)) : changeCount;
  const [min, max] = scaled ? [25, 250] : [20, 40];
  if (!Number.isInteger(count) || count < min || count > max) {
    throw new RangeError('changeCount must be an integer from ' + min + ' to ' + max);
  }
  const windows = maintenanceWindows();
  const changes = [];
  const planted = { collisions: [], exposures: [] };
  function schedule(ci, window, offset, durationMin) {
    const ref = 'C' + String(changes.length + 1).padStart(3, '0');
    const summary = pick(['Patch ', 'Restart ', 'Upgrade ', 'Run diagnostics on ']) + ci;
    const startHour = window.startHour + offset / 60;
    changes.push({ ref, summary, cis: [ci], day: window.day, startHour, durationMin });
    return ref;
  }

  const local = units.flatMap((unit) => unit.local);
  const amber = pick(local.filter((g) => g.members.length === 4));
  const targets = shuffle(local.filter((g) => g !== amber)).slice(0, int(2, 4));
  targets.forEach((group, i) => {
    const window = windows[Math.floor(i / 2)];
    const block = (i % 2) * 180;
    // An hour between starts leaves zero planned overlap for a pair, but
    // 30 minutes of simultaneous unavailability after allowing rollback.
    const offsets = group.losses === 2 ? [0, pick([30, 60])] : [0, 30, 60];
    const members = shuffle(group.members).slice(0, group.losses);
    planted.collisions.push(members.map((member, j) => schedule(pick(member), window, block + offsets[j], 60)));
  });

  // Tuesday is separate from background work. Two farm members leave
  // exactly two live. Later jobs touch different pairs on a shared service
  // and leave it available. Finally a single batch host stops one service.
  const tuesday = windows[2];
  planted.exposures.push(shuffle(amber.members).slice(0, 2).map((member) => schedule(member[0], tuesday, 0, 60)));
  const unit = pick(units);
  for (const group of [unit.core, pick(unit.shared)]) schedule(pick(group.members)[0], tuesday, 90, 60);
  schedule(unit.standalone, tuesday, 180, 30);

  const isolated = new Set(units.map((u) => u.standalone));
  const pool = topology.cis.map((item) => item.id).filter((id) => !isolated.has(id));
  const step = scaled ? 30 : 15;
  const work = windows.filter((w) => w !== tuesday);
  while (changes.length < count) {
    // The window cap guarantees a free CI without any random retry loop.
    // Four windows times the smallest pool exceeds either change budget.
    const window = pick(work.filter((w) => changes.filter((c) => c.day === w.day).length < pool.length));
    const duration = step * int(1, 180 / step);
    const offset = step * int(0, (window.durationMin - duration - BUFFER) / step);
    const start = window.startHour * 60 + offset;
    const busy = new Set(changes.filter((c) => c.day === window.day
      && c.startHour * 60 < start + duration + BUFFER
      && start < c.startHour * 60 + c.durationMin + BUFFER).map((c) => c.cis[0]));
    schedule(pick(pool.filter((id) => !busy.has(id))), window, offset, duration);
  }
  return { topology, changes, windows, planted };
}

module.exports = { generateCompany, mulberry32 };
