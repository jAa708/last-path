'use strict';
// Last Path engine extras, built on ./index.js: the data behind the cut-path diagram, the "facts to verify this week"
// (how sensitive the verdicts are to each redundancy k), map health, the service-map importer and exporter (JSON or
// CSV), the window timeline and what-if checks. No Forge imports or input mutations. The sensitivity scan is timed.
// Output shapes are covered by test/extras.test.js; the map formats are described in samples/README.md.

const E = require('./index.js');

const MINUTE = 60 * 1000;
const LIMITS = { cis: 2000, groups: 500, services: 100, lines: 50000, chars: 5000000, bytes: 200000, depth: 12,
  resolved: 20000, resolvedDepth: 64 };
const ROW_TYPES = ['service', 'ci', 'group', 'member', 'depends'];
const EXTRA_KEYS = {
  service: { users: 'users', costperhour: 'costPerHour', offhourscostperhour: 'offHoursCostPerHour' },
  ci: { type: 'type', dc: 'dc' },
  group: { k: 'k' },
};

const isCiRef = (n) => typeof n === 'string' && n.startsWith('ci:');
const isGrpRef = (n) => typeof n === 'string' && n.startsWith('grp:');
const isSeries = (n) => Boolean(n) && typeof n === 'object' && Array.isArray(n.all);
const isKofN = (n) => Boolean(n) && typeof n === 'object' && !Array.isArray(n) && Array.isArray(n.of);
const indexBy = (arr) => { const m = Object.create(null); for (const x of arr || []) if (x && x.id != null) m[x.id] = x; return m; };
const plural = (n, one, many) => (Math.abs(n) === 1 ? one : many);
const thousands = (n) => String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const money = (n) => `$${thousands(n)}`;
const short = (v) => { const s = JSON.stringify(v); return s === undefined ? String(v) : (s.length > 60 ? `${s.slice(0, 57)}...` : s); };
const preview = (ids) => (ids.length > 10 ? `${ids.slice(0, 10).join(', ')} and ${ids.length - 10} more` : ids.join(', '));

function listNames(names) {
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------------------------
// explainService: the service's top-level series, left to right, with the state of every element and group member.

function explainService(topology, serviceId, downByCi = {}) {
  const svc = (topology.services || []).find((s) => s.id === serviceId);
  if (!svc) return null;
  const ciIndex = indexBy(topology.cis);
  const structure = E.resolveStructure(svc.structure, indexBy(topology.groups));
  const marks = downByCi || {};
  const down = new Set(Object.keys(marks).filter((ci) => marks[ci]));
  const label = (id) => (ciIndex[id] && ciIndex[id].name) || id;
  const keysOf = (cis) => [...new Set(cis.filter((c) => down.has(c)).flatMap((c) => [].concat(marks[c])))].filter((k) => k != null).sort();

  const flat = [];
  const flatten = (node) => { if (isSeries(node)) node.all.forEach(flatten); else flat.push(node); };
  flatten(structure);

  let inline = 0;
  const elements = flat.map((node) => {
    if (isCiRef(node)) {
      const id = node.slice(3);
      return { kind: 'ci', id, label: label(id), state: down.has(id) ? 'down' : 'up', by: keysOf([id]) };
    }
    // A k-of-n group. Paths and nested groups inside a member are summarised into that member.
    const members = node.of.map((m) => {
      const cis = [...E.leafCis(m)];
      return { label: cis.map(label).join(' + '), cis, state: E.isUp(m, down) ? 'up' : 'down',
        touched: cis.some((ci) => down.has(ci)), by: keysOf(cis) };
    });
    const upCount = members.filter((m) => m.state === 'up').length;
    const spare = upCount - node.k;
    if (!node.id) inline += 1;
    return {
      kind: 'group',
      id: node.id || `inline-${inline}`,
      name: node.name || `${node.k} of ${node.of.length}`,
      k: node.k,
      n: node.of.length,
      upCount,
      spare,
      state: spare < 0 ? 'down' : spare === 0 ? 'lastPath' : 'ok',
      members,
    };
  });
  return { id: svc.id, name: svc.name, up: E.isUp(structure, down), elements };
}

// ---------------------------------------------------------------------------------------------------------------
// sensitivity: which verdicts flip if a group's k is one stricter or one looser than recorded.

// Compare the affected services, including a change of timing or cause even when the number of events is unchanged.
function liveSummary(res, now, checkBudget) {
  const roles = new Map();
  const byService = (events) => {
    const entries = new Map();
    for (const ev of events) {
      checkBudget();
      if (ev.past) continue;
      for (const s of ev.services) {
        const live = s.slices.filter((part) => now == null || part.end > now);
        if (!live.length) continue;
        // A hand-off can leave both the event id and its intervals unchanged. Remember
        // who participates on this service *now*, even in a limited cause search.
        if (!roles.has(s.id)) roles.set(s.id, new Map());
        const members = roles.get(s.id);
        // One bit per kind: the same job can have several roles on a service.
        const role = ev.type === 'collision' ? 4 : ev.type === 'alone' ? 2 : 1;
        for (const part of live) {
          checkBudget();
          for (const key of part.members) members.set(key, (members.get(key) || 0) | role);
        }
        if (!entries.has(s.id)) entries.set(s.id, []);
        // For a covered cause the merged id can contain partners that left
        // hours ago. Compare only the remaining witnesses and their times.
        const signature = ev.coveredByPlanned ? live.map((p) => [p.start, p.end, p.members, p.alternatives])
          : [ev.id, s.intervals];
        entries.get(s.id).push(JSON.stringify(signature));
      }
    }
    for (const [id, items] of entries) entries.set(id, items.sort().join(' '));
    return entries;
  };
  return {
    totals: res.totals,
    priced: [...res.collisions, ...res.alone].filter((e) => !e.past).flatMap((e) => e.services),
    outages: byService([...res.collisions, ...res.alone]),
    exposures: byService(res.exposures),
    covered: byService(res.coveredCollisions),
    roles,
    verdicts: new Map(Object.values(res.perChange).map((c) => [c.key, c.status])),
  };
}

// Keep the counts in the sentence consistent with the net change. One outage from a single change can cover
// an entire joint outage. In that case the cause changes even though the number of outages stays the same.
function factSentence(fact, outages, exposures, changeInAlone, covered, flips) {
  const { groupName, k, n, variantK, delta } = fact;
  const requirement = variantK > k ? `must have ${variantK} of ${n} up` : `can work with ${variantK} of ${n}`;
  const count = (v, noun) => `${Math.abs(v)} ${v > 0 ? 'more' : 'fewer'} ${plural(v, noun, `${noun}s`)}`;
  const cost = delta.costAtRisk;
  const basis = fact.effect.costBasis;
  const tail = cost ? `, with about ${money(cost)} ${cost > 0 ? 'more' : 'less'} downtime cost${basis ? ` (${basis})` : ''}` : '';
  const parts = [];
  // "1 fewer outage and 1 more period with no redundancy left on Online store" when both counts concern the same
  // services; otherwise each part names its own services.
  if (!covered.length && outages.length && exposures.length && delta.outages && delta.exposures && listNames(outages) === listNames(exposures)) {
    return `If the group "${groupName}" ${requirement} (not ${k}): ${count(delta.outages, 'outage')} and ${count(delta.exposures, 'period')} with no redundancy left on ${listNames(outages)}${tail}.`;
  }
  if (outages.length) {
    const on = listNames(outages);
    if (delta.outages) parts.push(`${count(delta.outages, 'outage')} on ${on}`);
    else if (changeInAlone > 0) parts.push(`a single change on its own takes down ${on}`);
    else if (changeInAlone < 0) parts.push(`${on} goes down only when changes overlap`);
    else if (cost) parts.push(`${cost > 0 ? 'more' : 'less'} downtime on ${on}`);
    // At a hand-off, a change in membership alone can alter the event id.
    // Prefer the precise verdict count below when that is the only effect.
    else if (!flips || exposures.length || covered.length) parts.push(`other changes become the cause of the outages on ${on}`);
  }
  if (exposures.length) {
    const on = listNames(exposures);
    parts.push(delta.exposures ? `${count(delta.exposures, 'period')} with no redundancy left on ${on}` : `the times with no spare left on ${on} shift`);
  }
  if (covered.length) parts.push(`joint causes during planned downtime change on ${listNames(covered)}`);
  // Do not disclose issue identities in a fact shared with all board readers.
  if (flips && (covered.length || !parts.length)) {
    const where = parts.length ? '' : ` on ${listNames(fact.services)}`;
    parts.push(`${flips} ${plural(flips, 'change gets a different verdict', 'changes get different verdicts')}${where}`);
  }
  return `If the group "${groupName}" ${requirement} (not ${k}): ${parts.join('; ')}${tail}.`;
}

function sensitivity({ topology, changes = [], bufferMin = 30, now = null, budgetMs = 3000, rollingBudgetMs = budgetMs,
  businessHours, timeZone }) {
  const deadline = Date.now() + budgetMs;
  const monotonicDeadline = performance.now() + budgetMs;
  const exhausted = Symbol('sensitivity budget exhausted');
  const checkBudget = () => { if (Date.now() >= deadline || performance.now() >= monotonicDeadline) throw exhausted; };
  let remaining = 60; // Include the baseline and count even variants that produce no fact.
  const facts = [];
  let truncated = false;
  const summarize = (map) => {
    checkBudget();
    if (!remaining) throw exhausted;
    remaining -= 1;
    const res = E.analyze({ rollingBudgetMs, topology: map, changes, bufferMin, now, checkBudget, includeSlices: true,
      businessHours, timeZone });
    // Never attribute a change caused by the budget to a topology edit.
    if (res.rollingFallback) throw exhausted;
    checkBudget();
    return liveSummary(res, now, checkBudget);
  };
  try {
    const touched = new Set();
    changes = (changes || []).filter((c) => {
      checkBudget();
      if (!c || !Array.isArray(c.cis) || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start) return false;
      if (now != null && E.changeEnd(c, bufferMin) <= now) return false;
      for (const ci of c.cis) touched.add(ci);
      return true;
    });
    if (!touched.size) return { facts, truncated };
    const groups = topology.groups || [];
    const byId = indexBy(groups);
    let base;
    for (const g of groups) {
      checkBudget();
      const k = Number(g.k);
      const n = Array.isArray(g.of) ? g.of.length : 0;
      if (!Number.isInteger(k) || k < 1 || k > n || n < 2) continue;
      let cis;
      try { cis = E.leafCis(E.resolveStructure(`grp:${g.id}`, byId, new Set(), checkBudget)); }
      catch (e) { if (e === exhausted) throw e; continue; }
      if (![...cis].some((c) => touched.has(c))) continue;
      // A schedule with no group to vary needs no expensive baseline analysis.
      if (!base) base = summarize(topology);
      for (const [variantK, direction] of [[k + 1, 'stricter'], [k - 1, 'looser']]) {
        if (variantK < 1 || variantK > n) continue;
        const variant = { ...topology, groups: groups.map((x) => (x.id === g.id ? { ...x, k: variantK } : x)) };
        const res = summarize(variant);
        const outageChanged = (s) => base.outages.get(s.id) !== res.outages.get(s.id);
        const exposureChanged = (s) => base.exposures.get(s.id) !== res.exposures.get(s.id);
        const coveredChanged = (s) => base.covered.get(s.id) !== res.covered.get(s.id);
        const flips = [...base.verdicts.keys()].filter((key) => base.verdicts.get(key) !== res.verdicts.get(key));
        const verdictChanged = (s) => flips.some((key) => base.roles.get(s.id)?.get(key) !== res.roles.get(s.id)?.get(key));
        const changed = (topology.services || []).filter((s) => outageChanged(s) || exposureChanged(s) || coveredChanged(s) || verdictChanged(s));
        if (!changed.length) continue;
        const name = (s) => s.name || s.id;
        const changeInAlone = res.totals.alone - base.totals.alone;
        const delta = {
          outages: res.totals.collisions - base.totals.collisions + changeInAlone,
          exposures: res.totals.exposures - base.totals.exposures,
          // Keep the fact field name for callers. Price all downtime once per service, including planned outages.
          costAtRisk: res.totals.downtimeCost - base.totals.downtimeCost,
        };
        const fact = { groupId: g.id, groupName: g.name || g.id, k, n, variantK, direction, delta, services: changed.map(name) };
        // Only count new solo causes. A pre-existing planned outage can hide a new joint cause
        // without adding a minute of downtime. Keep both effects separate and issue keys private.
        const newSolo = (s) => [...(res.roles.get(s.id) || [])].some(([key, role]) =>
          (role & 2) && !(base.roles.get(s.id)?.get(key) & 2));
        fact.effect = {
          extraOutages: delta.outages, services: fact.services, extraCost: delta.costAtRisk,
          changedVerdicts: flips.length, aloneServices: changed.filter(newSolo).map(name),
          spareShift: changed.filter(exposureChanged).map(name),
          plannedDowntimeServices: changed.filter(coveredChanged).map(name),
        };
        if (delta.costAtRisk) {
          // Rolling jobs can start taking two services down together
          // without changing either service's event id or interval.
          // Keep both scenarios' hourly rates in the explanation too.
          const services = [...base.priced, ...res.priced].filter((s) =>
            outageChanged(s) || s.slices.some((p) => p.witnesses?.length));
          const basis = E.costBasis([{ services }]);
          if (basis) fact.effect.costBasis = basis;
        }
        fact.sentence = factSentence(fact, changed.filter(outageChanged).map(name), changed.filter(exposureChanged).map(name),
          changeInAlone, changed.filter(coveredChanged).map(name), flips.length);
        facts.push(fact);
      }
    }
  } catch (e) {
    if (e !== exhausted) throw e;
    truncated = true;
  }
  facts.sort((a, b) => Math.abs(b.delta.costAtRisk) - Math.abs(a.delta.costAtRisk)
    || Math.abs(b.delta.outages) - Math.abs(a.delta.outages)
    || Math.abs(b.delta.exposures) - Math.abs(a.delta.exposures));
  return { facts, truncated };
}

// ---------------------------------------------------------------------------------------------------------------
// mapHealth: single points of failure, what each CI takes with it, and groups whose redundancy shares one fate.

function mapHealth(topology) {
  checkExpansion(topology);
  const services = E.compileServices(topology);
  const singlePoints = services
    .filter((s) => s.baselineSpof.size)
    .map((s) => ({ serviceId: s.id, serviceName: s.name, cis: [...s.baselineSpof].sort() }));

  const ids = (topology.cis || []).map((c) => c.id);
  const known = new Set(ids);
  for (const s of services) for (const c of [...s.cis].sort()) if (!known.has(c)) { known.add(c); ids.push(c); }
  const blastRadius = [];
  for (const ci of ids) {
    const down = [];
    const noRedundancy = [];
    for (const s of services) {
      if (!s.cis.has(ci)) continue;
      const d = new Set([ci]);
      if (!E.isUp(s.structure, d)) { down.push(s.name); continue; }
      if (E.singlePoints(s.structure, [...s.cis], d).some((c) => !s.baselineSpof.has(c))) noRedundancy.push(s.name);
    }
    if (down.length || noRedundancy.length) blastRadius.push({ ci, down, noRedundancy });
  }
  blastRadius.sort((a, b) => b.down.length - a.down.length || b.noRedundancy.length - a.noRedundancy.length);

  const byId = indexBy(topology.groups);
  const ciIndex = indexBy(topology.cis);
  const sharedFate = [];
  for (const g of topology.groups || []) {
    let resolved;
    try { resolved = E.resolveStructure(`grp:${g.id}`, byId); } catch (e) { continue; }
    const n = resolved.of.length;
    if (n < 2) continue;
    const name = g.name || g.id;
    const reasons = [];
    const leaves = [...E.leafCis(resolved)];
    const dcs = new Set(leaves.map((c) => (ciIndex[c] && ciIndex[c].dc) || ''));
    if (dcs.size === 1 && !dcs.has('')) {
      reasons.push(`All ${n} members of ${name} sit in ${[...dcs][0]}, so losing that data centre takes the group down.`);
    }
    // A CI shared by two or more members whose failure alone takes the group down (e.g. both database paths on one
    // storage array).
    const memberCis = resolved.of.map((m) => E.leafCis(m));
    const shared = leaves.filter((c) => memberCis.filter((s) => s.has(c)).length >= 2 && !E.isUp(resolved, new Set([c]))).sort();
    if (shared.length) {
      const everyPath = shared.every((c) => memberCis.every((s) => s.has(c)));
      const who = everyPath ? (n === 2 ? 'Both paths' : `All ${n} paths`) : 'Several paths';
      reasons.push(`${who} of ${name} go through ${listNames(shared)}, so ${shared.length === 1 ? 'that one failure' : 'one failure there'} takes the whole group down.`);
    }
    if (reasons.length) sharedFate.push({ groupId: g.id, groupName: name, reason: reasons.join(' ') });
  }
  return { singlePoints, blastRadius, sharedFate };
}

// ---------------------------------------------------------------------------------------------------------------
// importMap / exportCsv: the Last Path JSON (a topology object) or the CSV described in samples/README.md.

function parseNumber(value, where, warnings) {
  if (value == null || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[$_\s,]/g, ''));
  if (!Number.isFinite(n) || n < 0) { warnings.push(`${where}: '${value}' is not a usable number, so 0 was used.`); return 0; }
  return n;
}

// Blank or omitted is a flat rate. Zero is an explicit rate and must
// survive every export. An unusable discount must not erase the cost.
function serviceSettings(source, where, warnings) {
  const settings = { users: parseNumber(source.users, where, warnings),
    costPerHour: parseNumber(source.costPerHour, where, warnings) };
  const raw = source.offHoursCostPerHour;
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return settings;
  const value = typeof raw === 'string' ? raw.replace(/[$_\s,]/g, '') : raw;
  const rate = typeof value === 'string' && value ? Number(value) : value;
  if (Number.isFinite(rate) && rate >= 0) settings.offHoursCostPerHour = rate;
  else warnings.push(`${where}: offHoursCostPerHour ${short(raw)} is invalid. The regular costPerHour applies all day.`);
  return settings;
}

// The original extra column is text. Keep literal quotes (type="Rack"
// includes the quotes) and do not split a quoted value at a semicolon.
// New exports with complex metadata use the explicit extra-json header.
function settingsPairs(text) {
  const pairs = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '=') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '"') {
        j++;
        while (j < text.length) {
          if (text[j] === '"' && text[j + 1] !== '"') break;
          j += text[j] === '\\' || text[j] === '"' ? 2 : 1;
        }
        if (j >= text.length) return text.split(';'); // unmatched quote is ordinary legacy text
        i = j;
      }
    } else if (text[i] === ';') {
      pairs.push(text.slice(start, i));
      start = i + 1;
    }
  }
  pairs.push(text.slice(start));
  return pairs;
}

function parseExtra(text, kind, at, warnings) {
  const out = {};
  const allowed = EXTRA_KEYS[kind] || {};
  for (const pair of settingsPairs(String(text || ''))) {
    if (!pair.trim()) continue;
    const eq = pair.indexOf('=');
    const key = (eq < 0 ? pair : pair.slice(0, eq)).trim();
    const canon = allowed[key.toLowerCase()];
    if (!canon) { warnings.push(`${at}: '${key}' is not a ${kind} setting and was ignored (use ${Object.values(allowed).join(', ')}).`); continue; }
    out[canon] = eq < 0 ? '' : pair.slice(eq + 1).trim();
  }
  return out;
}

// '+' separates the CIs of a path, even inside a quoted CSV field. Keep identifiers reversible across formats.
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9._-]+$/.test(id);
// Assets labels can contain Unicode and spaces. They travel in the structured
// format only. Keep separators used for comparing paths out of these ids.
const missingItem = /^\((?:no configuration items|unidentified Assets object|Assets object .*|Assets label and key disagree)\)$/i;
const assetLabel = (id) => typeof id === 'string' && !!id && id.trim() === id && !/[\p{Cc},|;]/u.test(id) && !missingItem.test(id);
const idError = (at, id) => `${at}: invalid id ${short(id)}. Use only letters A-Z or a-z, digits, '.', '_' and '-'.`;

// Keep the physical line number of each record. Inside quotes a line break (including CRLF) is data, and
// a continuation that looks like a comment or a new row belongs to the same field.
function* csvRows(text, errors) {
  const lines = text.split(/(\r\n|\n|\r)/);
  const count = (lines.length + 1) / 2;
  if (count > LIMITS.lines) { errors.push(`The file has ${thousands(count)} lines; the limit is ${thousands(LIMITS.lines)}.`); return; }
  for (let i = 0; i < lines.length; i += 2) {
    if (!lines[i].trim() || lines[i].trimStart().startsWith('#')) continue;
    const line = i / 2 + 1;
    const fields = [];
    let cur = '';
    let quoted = false;
    let inQuotes = false;
    let closed = false;
    for (;;) {
      const raw = lines[i];
      for (let j = 0; j < raw.length; j += 1) {
        const ch = raw[j];
        if (inQuotes) {
          if (ch !== '"') cur += ch;
          else if (raw[j + 1] === '"') { cur += '"'; j += 1; }
          else { inQuotes = false; closed = true; }
        } else if (ch === ',') {
          fields.push(closed ? cur : cur.trim());
          cur = '';
          closed = false;
        } else if (closed) {
          if (ch.trim()) { errors.push(`Line ${i / 2 + 1}: unexpected text after a closing quote.`); return; }
        } else if (ch === '"') {
          if (cur.trim()) { errors.push(`Line ${i / 2 + 1}: unexpected quote in an unquoted field.`); return; }
          cur = '';
          inQuotes = true;
          quoted = true;
        } else cur += ch;
      }
      if (!inQuotes) break;
      if (i + 1 >= lines.length) { errors.push(`Line ${line}: unclosed double quote.`); return; }
      cur += lines[i + 1];
      i += 2;
    }
    fields.push(closed ? cur : cur.trim());
    yield { fields, quoted, line };
  }
}

// In the extended format, each row is one entity. The JSON column
// preserves the original tree, including unnamed inline nodes. Dangerous
// spreadsheet prefixes get an apostrophe, including an actual leading
// apostrophe, so decoding never changes a name in a legacy CSV.
const objectHeader = 'type,id,name,extra-json';
const escapeCell = (s) => /^[\s\u0000-\u001f]*[=+@'＝＋－＠-]|^[\t\r\n]/u.test(s) ? "'" + s : s;
const readCell = (s) => s.startsWith("'") && escapeCell(s.slice(1)) === s ? s.slice(1) : s;

function entityDetails(extra) {
  if (!extra.startsWith('base64:')) return JSON.parse(extra);
  // A heavily quoted or multiline map can exceed the resolver's request
  // limit after CSV and transport quoting. Only such exports use this form.
  const encoded = extra.slice(7);
  const json = Buffer.from(encoded, 'base64url').toString('utf8');
  if (Buffer.from(json).toString('base64url') !== encoded) throw new Error('Invalid encoded row');
  return JSON.parse(json);
}

const equipmentHint = 'This looks like a list of equipment. Last Path also needs to know which items can replace each other. Start from the template with one service, or ask CAB Prep or your coding agent to draft the map from this list.';

function equipmentHeader(fields) {
  const columns = fields.length === 1 ? fields[0].split(/[;\t]/) : fields;
  const names = new Set(columns.map((c) => c.replace(/[\s_-]/g, '')));
  return ['name', 'ciid', 'class', 'type', 'location'].filter((c) => names.has(c)).length >= 2;
}

function fromCsv(text, report) {
  const { errors, warnings } = report;
  let cols = null;
  const rows = [];
  for (const { line, fields, quoted } of csvRows(text, errors)) {
    if (!cols) {
      const lower = fields.map((f) => f.toLowerCase());
      if (lower.length === 4 && lower.join(',') === objectHeader) {
        cols = { type: 0, id: 1, name: 2, extra: 3, objects: true };
        continue;
      }
      if (lower.includes('type') && lower.includes('id')) {
        cols = { type: lower.indexOf('type'), id: lower.indexOf('id'), name: lower.indexOf('name'), extra: lower.indexOf('extra') };
        cols.standard = cols.type === 0 && cols.id === 1 && cols.name === 2 && (cols.extra === 3 || cols.extra === -1);
        // Some inventories also have type and id columns. Give actual
        // map rows precedence, even if the columns have been reordered.
        cols.inventory = cols.extra < 0 && (!cols.standard || lower.length > 3) && equipmentHeader(lower);
        continue;
      }
      if (equipmentHeader(lower)) { errors.push(equipmentHint); return null; }
      errors.push(`Line ${line}: the first line must be the header type,id,name,extra.`);
      cols = { type: 0, id: 1, name: 2, extra: 3, standard: true };
    }
    if (cols.objects && fields.length !== 4) {
      errors.push(`Line ${line}: expected four columns including extra-json.`);
      continue;
    }
    if (fields.length > 4 && cols.standard && !quoted) {
      // An unquoted name with commas: keep the last column as the settings if it looks like them.
      const last = fields[fields.length - 1];
      const tail = last.includes('=') || last === '' ? 1 : 0;
      const name = fields.slice(2, fields.length - tail).join(', ');
      warnings.push(`Line ${line}: more than 4 columns, so '${name}' was read as the name (put names with commas in double quotes).`);
      fields.splice(2, fields.length - 2, name, tail ? last : '');
    } else if (fields.length > 4) warnings.push(`Line ${line}: columns after the fourth were ignored.`);
    rows.push({ line, fields });
  }
  if (errors.length) return null;
  if (!cols) { errors.push('The file has no header line (type,id,name,extra) and no rows.'); return null; }
  if (cols.inventory && !rows.some((r) => ROW_TYPES.includes(r.fields[cols.type]?.toLowerCase()))) {
    errors.push(equipmentHint);
    return null;
  }

  const kinds = new Map();
  const cis = [];
  const groups = [];
  const services = [];
  const memberRows = [];
  const dependRows = [];
  for (const r of rows) {
    const at = `Line ${r.line}`;
    const typeRaw = r.fields[cols.type] || '';
    const type = typeRaw.toLowerCase();
    const id = cols.objects ? readCell(r.fields[cols.id]) : r.fields[cols.id] || '';
    const name = cols.name >= 0 ? (r.fields[cols.name] || '') : '';
    const extra = cols.extra >= 0 ? (r.fields[cols.extra] || '') : '';
    if (!ROW_TYPES.includes(type)) { errors.push(`${at}: unknown row type '${typeRaw}' (use service, ci, group, member or depends).`); continue; }
    if (!id) { errors.push(`${at}: the id column is empty.`); continue; }
    if (!validId(id) && !(cols.objects && type === 'ci')) { errors.push(idError(at, id)); continue; }
    if (type !== 'member' && type !== 'depends') {
      if (kinds.has(id)) { errors.push(`${at}: duplicate id '${id}' (already used on ${kinds.get(id).at.toLowerCase()}).`); continue; }
      kinds.set(id, { kind: type, at });
    }
    if (cols.objects) {
      if (type === 'member' || type === 'depends') {
        errors.push(`${at}: put members and dependencies in the group's of or the service's structure in extra-json.`);
        continue;
      }
      let details;
      try { details = entityDetails(extra); } catch { /* same message for invalid encoded rows and JSON */ }
      if (!details || typeof details !== 'object' || Array.isArray(details) || Object.hasOwn(details, 'id')) {
        errors.push(`${at}: extra-json must contain a valid settings object. Keep the id in its own column.`);
        continue;
      }
      if (!validId(id) && !(details.assetKey && assetLabel(id))) { errors.push(idError(at, id)); continue; }
      const list = type === 'ci' ? cis : type === 'group' ? groups : services;
      list.push({ ...details, id, name: name ? readCell(name) : details.name });
      continue;
    }
    if (type === 'member' || type === 'depends') {
      if (!name) { errors.push(`${at}: the third column must name ${type === 'member' ? 'the member' : `what ${id} depends on`}.`); continue; }
      const refs = name.split('+').map((s) => s.trim());
      const bad = refs.find((s) => !validId(s));
      if (bad !== undefined) { errors.push(idError(at, bad)); continue; }
      (type === 'member' ? memberRows : dependRows).push({ owner: id, refs, at });
      continue;
    }
    const kv = parseExtra(extra, type, at, warnings);
    if (type === 'service') {
      services.push({ id, name: name || id, ...serviceSettings(kv, at, warnings), structure: null });
    } else if (type === 'ci') {
      cis.push({ id, name: name || id, type: kv.type || '', dc: kv.dc || '' });
    } else {
      const hasK = kv.k != null && kv.k !== '';
      if (!hasK) report.unconfirmedGroups.push(id);
      groups.push({ id, name: name || id, k: hasK ? Number(kv.k) : 1, ...(!hasK && { kAssumed: true }), of: [] });
    }
  }

  // Use the same normalisation, k handling, reference checks and limits
  // as a JSON import. Ids and duplicates were checked above on each row.
  if (cols.objects) return fromJson({ cis, groups, services }, report);

  const ref = (id, at, what) => {
    const k = kinds.get(id);
    if (!k) { errors.push(`${at}: unknown reference '${id}' (no ci or group has that id).`); return null; }
    if (k.kind === 'service') { errors.push(`${at}: '${id}' is a service; ${what} must be a ci or a group.`); return null; }
    return `${k.kind === 'ci' ? 'ci' : 'grp'}:${id}`;
  };
  const members = new Map(groups.map((g) => [g.id, []]));
  const deps = new Map([...services, ...groups].map((x) => [x.id, []]));
  for (const m of memberRows) {
    const owner = kinds.get(m.owner);
    if (!owner || owner.kind !== 'group') { errors.push(`${m.at}: member row for '${m.owner}', which is ${owner ? `a ${owner.kind}` : 'not defined'}; members belong to a group.`); continue; }
    const nodes = m.refs.map((r) => ref(r, m.at, 'a member'));
    if (nodes.some((x) => !x)) continue;
    const node = nodes.length === 1 ? nodes[0] : { all: nodes };
    // Check equivalent paths once all group dependencies have been applied, just as for JSON.
    members.get(m.owner).push(node);
  }
  for (const d of dependRows) {
    const owner = kinds.get(d.owner);
    if (!owner || owner.kind === 'ci') { errors.push(`${d.at}: '${d.owner}' is ${owner ? 'a ci' : 'not defined'}; only a service or a group can depend on something.`); continue; }
    const list = deps.get(d.owner);
    for (const r of d.refs) {
      const node = ref(r, d.at, 'a dependency');
      if (!node) continue;
      if (list.includes(node)) { warnings.push(`${d.at}: ${d.owner} already depends on ${r}; the repeat was ignored.`); continue; }
      list.push(node);
    }
  }
  // A group dependency applies to every path. Check how many bytes those copies would add before allocating
  // them. Appending a non-empty list to an existing path costs its JSON length minus the two brackets plus
  // one joining comma. The normalized map is checked again below, including the paths themselves.
  let extraBytes = 0;
  for (const g of groups) {
    const extraDeps = deps.get(g.id);
    g.of = members.get(g.id);
    if (!extraDeps.length) continue;
    g.of = g.of.map((m) => (isSeries(m) ? m : { all: [m] }));
    extraBytes += g.of.length * (Buffer.byteLength(JSON.stringify(extraDeps), 'utf8') - 1);
  }
  for (const s of services) { const list = deps.get(s.id); s.structure = list.length ? { all: list } : null; }
  const topo = { cis, groups, services };
  if (extraBytes > LIMITS.bytes) {
    const bytes = Buffer.byteLength(JSON.stringify(topo), 'utf8') + extraBytes;
    errors.push(`The expanded service map needs ${thousands(bytes)} UTF-8 bytes. The limit is ${thousands(LIMITS.bytes)} bytes.`);
    return null;
  }
  for (const g of groups) {
    const extraDeps = deps.get(g.id);
    if (extraDeps.length) for (const m of g.of) m.all.push(...extraDeps);
  }
  return topo;
}

function fromJson(input, report) {
  const { errors, warnings } = report;
  let obj = input;
  if (typeof input === 'string') {
    try { obj = JSON.parse(input); } catch (e) { errors.push(`The JSON could not be read: ${e.message}`); return null; }
  }
  if (obj && typeof obj === 'object' && obj.topology && !obj.cis) obj = obj.topology;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { errors.push('The JSON must be an object with cis, groups and services.'); return null; }
  const arr = (key) => {
    if (obj[key] == null) return [];
    if (!Array.isArray(obj[key])) { errors.push(`'${key}' must be a list.`); return []; }
    return obj[key];
  };
  const copy = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const withId = (kind) => (x, i) => {
    if (x && typeof x === 'object' && x.id != null) return true;
    errors.push(`${kind} number ${i + 1} has no id.`);
    return false;
  };
  const cis = arr('cis').filter(withId('CI')).map((c) => ({
    id: c.id, name: c.name == null || c.name === '' ? c.id : String(c.name),
    type: c.type == null ? '' : String(c.type), dc: c.dc == null ? '' : String(c.dc),
    ...(c.assetKey != null && { assetKey: c.assetKey }),
  }));
  const groups = arr('groups').filter(withId('Group')).map((g) => {
    const { id } = g;
    const hasK = g.k != null && g.k !== '';
    const k = !hasK ? 1 : (typeof g.k === 'string' ? Number(g.k) : g.k);
    const assumed = !hasK || (k === 1 && g.kAssumed === true);
    if (assumed) report.unconfirmedGroups.push(id);
    return { id, name: g.name == null || g.name === '' ? id : String(g.name), k,
      ...(assumed && { kAssumed: true }), of: Array.isArray(g.of) ? copy(g.of) : [] };
  });
  const services = arr('services').filter(withId('Service')).map((s) => {
    const { id } = s;
    return {
      id, name: s.name == null || s.name === '' ? id : String(s.name),
      ...serviceSettings(s, `Service '${id}'`, warnings),
      structure: copy(s.structure),
    };
  });
  return { cis, groups, services };
}

// JSON.parse has already checked the syntax. Only in the error path, locate id values and references in the
// original text, allowing escaped characters and line breaks between an "id" key and its value.
function jsonIdLines(source) {
  const lines = new Map();
  let line = 1;
  let last;
  let property;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|:|\r\n?|\n|[\w.+-]+/g)) {
    if (token[0] === '\r' || token === '\n') { line += 1; continue; }
    if (token === ':') { property = last; continue; }
    last = JSON.parse(token);
    const ref = !property || ['structure', 'of', 'all'].includes(property);
    if (property === 'id' || (ref && (isCiRef(last) || isGrpRef(last)))) {
      const key = property === 'id' ? `id:${last}` : last;
      if (!lines.has(key)) lines.set(key, []);
      lines.get(key).push(line);
    }
    property = null;
  }
  return lines;
}

// Measure exactly the topology that will be saved, including defaults and expanded CSV dependencies. Count
// containers (the root object is level one). Check depth iteratively before walking any imported structure.
function fitsStorage(topo, errors) {
  const bytes = Buffer.byteLength(JSON.stringify(topo), 'utf8');
  let depth = 0;
  let level = [topo];
  while (level.length) {
    depth += 1;
    const next = [];
    for (const item of level) {
      for (const child of Object.values(item)) if (child && typeof child === 'object') next.push(child);
    }
    level = next;
  }
  if (bytes <= LIMITS.bytes && depth <= LIMITS.depth) return true;
  errors.push(`The service map needs ${thousands(bytes)} UTF-8 bytes and ${depth} levels of nesting. The limits are ${thousands(LIMITS.bytes)} bytes and ${LIMITS.depth} levels.`);
  return false;
}

// The stored DAG can expand exponentially. Count each copy of a group's leaves without
// building its tree, including every independent group root that mapHealth resolves.
function checkExpansion(topo) {
  const groups = indexBy(topo.groups);
  const memo = new Map();
  const charge = (size) => {
    if (size > LIMITS.resolved) {
      throw new RangeError(`This map expands beyond ${thousands(LIMITS.resolved)} item references across services and groups. Put shared dependencies in series instead of copying them into every member.`);
    }
    return size;
  };
  const visit = (node, depth = 0) => {
    if (depth > LIMITS.resolvedDepth) throw new RangeError(`Resolved paths may have at most ${LIMITS.resolvedDepth} levels.`);
    if (isCiRef(node)) return { size: 1, height: 0 };
    if (isGrpRef(node)) {
      const id = node.slice(4);
      if (!memo.has(id)) memo.set(id, visit(groups[id], depth + 1));
      const counts = memo.get(id);
      if (depth + 1 + counts.height > LIMITS.resolvedDepth) throw new RangeError(`Resolved paths may have at most ${LIMITS.resolvedDepth} levels.`);
      return { size: counts.size, height: counts.height + 1 };
    }
    let size = 0;
    let height = 0;
    for (const child of node.all || node.of) {
      const part = visit(child, depth + 1);
      size = charge(size + part.size);
      height = Math.max(height, part.height + 1);
    }
    return { size, height };
  };
  let total = 0;
  for (const g of topo.groups || []) total = charge(total + visit(`grp:${g.id}`).size);
  for (const s of topo.services || []) total = charge(total + visit(s.structure).size);
}

// Check votes after reference and cycle validation. A series has the same meaning in any order, with or
// without nested series, repeated requirements or a one-element wrapper. A k-of-n group with k < n is a
// distinct requirement. Give each such expression a compact key so aliases compare equal without repeatedly
// expanding shared subgroups. Two paths can share a CI without being the same path.
function checkMembers(topo, errors) {
  const groups = indexBy(topo.groups);
  const resolved = new Map();
  const expressions = new Map();
  const oneOf = new Map();
  const series = (paths) => [...new Set(paths.flat())].sort();
  const path = (node, where) => {
    if (isCiRef(node)) return [node];
    if (isGrpRef(node)) {
      const id = node.slice(4);
      if (!resolved.has(id)) resolved.set(id, path(groups[id], `Group '${id}'`));
      return resolved.get(id);
    }
    if (isSeries(node)) return series(node.all.map((item) => path(item, where)));
    const paths = node.of.map((item) => path(item, where));
    const keys = paths.map((p) => p.join(','));
    if (new Set(keys).size !== keys.length) errors.push(`${where}: duplicate member. Each path can count only once in a group.`);
    if (node.k === paths.length) return series(paths);
    // As with series, the grouping of alternatives does not matter when a single path is enough.
    // Only unwrap a whole member. A choice in series with a second requirement must keep that requirement.
    const options = node.k === 1
      ? [...new Set(paths.flatMap((p, i) => p.length === 1 && oneOf.has(p[0]) ? oneOf.get(p[0]) : [keys[i]]))]
      : keys;
    const key = `${node.k}|${options.sort().join('|')}`;
    if (!expressions.has(key)) {
      const id = expressions.size;
      expressions.set(key, id);
      if (node.k === 1) oneOf.set(id, options);
    }
    return [expressions.get(key)];
  };
  for (const g of topo.groups) path(`grp:${g.id}`);
  for (const s of topo.services) path(s.structure, `Service '${s.id}'`);
}

// Checks shared by both formats: references, k ranges, empty services, cycles, duplicate ids (JSON) and size limits.
function validateTopology(topo, report, jsonSource) {
  const { errors, warnings } = report;
  const tooMany = (label, n, max) => { if (n > max) errors.push(`Too many ${label}: ${thousands(n)} (the limit is ${thousands(max)}).`); };
  tooMany('items', topo.cis.length, LIMITS.cis);
  tooMany('groups', topo.groups.length, LIMITS.groups);
  tooMany('services', topo.services.length, LIMITS.services);
  if (!topo.services.length) errors.push('The map must contain at least one service.');
  if (!topo.cis.length) errors.push('The map must contain at least one configuration item.');
  if (!fitsStorage(topo, errors)) return;
  const assetIds = new Set();
  const aliases = new Map(topo.cis.map((ci) => [String(ci.id).toLowerCase(), ci.id]));
  for (const ci of topo.cis) {
    if (ci.assetKey == null) continue;
    if (!validId(ci.assetKey)) { errors.push(idError('Assets key', ci.assetKey)); continue; }
    const key = ci.assetKey.toLowerCase();
    if (aliases.has(key) && aliases.get(key) !== ci.id) errors.push(`Assets key '${ci.assetKey}' identifies more than one item.`);
    aliases.set(key, ci.id);
    if (assetLabel(ci.id)) assetIds.add(ci.id);
  }
  let lines;
  const checkId = (id, where, token = `id:${id}`) => {
    if (validId(id) || (assetIds.has(id) && (where === 'CI' || token.startsWith('ci:')))) return;
    if (!lines && typeof jsonSource === 'string') lines = jsonIdLines(jsonSource);
    const line = lines?.get(token)?.shift();
    errors.push(idError(line ? `Line ${line}` : where, id));
  };
  if (jsonSource) {
    const seen = new Map();
    for (const [kind, list] of [['CI', topo.cis], ['group', topo.groups], ['service', topo.services]]) {
      for (const x of list) {
        checkId(x.id, kind);
        if (seen.has(x.id)) errors.push(`Duplicate id '${x.id}' (used by a ${seen.get(x.id)} and a ${kind}).`);
        else seen.set(x.id, kind);
      }
    }
  }
  const ciIds = new Set(topo.cis.map((c) => c.id));
  const grpIds = new Set(topo.groups.map((g) => g.id));
  const edges = Object.create(null);
  const checkK = (k, n, where) => {
    if (!n) errors.push(`${where}: the group has no members.`);
    else if (!Number.isInteger(k) || k < 1 || k > n) errors.push(`${where}: k must be a whole number from 1 to ${n}, not ${short(k)}.`);
  };
  const check = (node, where, owner) => {
    if (node && node.id != null) checkId(node.id, where);
    if (isCiRef(node) || isGrpRef(node)) checkId(node.slice(node.indexOf(':') + 1), where, node);
    if (isCiRef(node)) { if (!ciIds.has(node.slice(3))) errors.push(`${where}: unknown reference '${node.slice(3)}' (no item has that id).`); return; }
    if (isGrpRef(node)) {
      const id = node.slice(4);
      if (!grpIds.has(id)) errors.push(`${where}: unknown reference '${id}' (no group has that id).`);
      else if (owner) (edges[owner] = edges[owner] || []).push(id);
      return;
    }
    if (isSeries(node)) {
      if (!node.all.length) errors.push(`${where}: an empty series.`);
      node.all.forEach((ch) => check(ch, where, owner));
      return;
    }
    if (isKofN(node)) { checkK(node.k, node.of.length, where); node.of.forEach((ch) => check(ch, where, owner)); return; }
    errors.push(`${where}: not a valid structure node (${short(node)}).`);
  };
  for (const g of topo.groups) { checkK(g.k, g.of.length, `Group '${g.id}'`); g.of.forEach((m) => check(m, `Group '${g.id}'`, g.id)); }
  for (const s of topo.services) {
    if (s.structure == null || (isSeries(s.structure) && !s.structure.all.length)) { errors.push(`Service '${s.id}' has no dependencies (add depends rows).`); continue; }
    check(s.structure, `Service '${s.id}'`, null);
  }

  // Groups that refer to each other in a loop.
  const state = Object.create(null);
  const reported = new Set();
  const visit = (id, stack) => {
    if (state[id] === 2) return;
    if (state[id] === 1) {
      const loop = [...stack.slice(stack.indexOf(id)), id];
      const key = [...new Set(loop)].sort().join('|');
      if (!reported.has(key)) { reported.add(key); errors.push(`Groups refer to each other in a loop: ${loop.join(' -> ')}.`); }
      return;
    }
    state[id] = 1;
    stack.push(id);
    for (const next of edges[id] || []) visit(next, stack);
    stack.pop();
    state[id] = 2;
  };
  for (const g of topo.groups) visit(g.id, []);

  if (!errors.length) {
    checkExpansion(topo);
    checkMembers(topo, errors);
  }
  if (errors.length) return;
  try {
    const compiled = E.compileServices(topo);
    const used = new Set(compiled.flatMap((s) => [...s.cis]));
    const unused = topo.cis.filter((c) => !used.has(c.id)).map((c) => c.id);
    if (unused.length) warnings.push(`${unused.length} ${plural(unused.length, 'item is', 'items are')} not used by any service: ${preview(unused)}.`);
    const byId = indexBy(topo.groups);
    const usedGroups = new Set();
    const walk = (node) => {
      if (isGrpRef(node)) { const id = node.slice(4); if (!usedGroups.has(id)) { usedGroups.add(id); byId[id].of.forEach(walk); } } else if (isSeries(node)) node.all.forEach(walk); else if (isKofN(node)) node.of.forEach(walk);
    };
    topo.services.forEach((s) => walk(s.structure));
    const idle = topo.groups.filter((g) => !usedGroups.has(g.id)).map((g) => g.id);
    if (idle.length) warnings.push(`${idle.length} ${plural(idle.length, 'group is', 'groups are')} not used by any service: ${preview(idle)}.`);
  } catch (e) {
    errors.push(`The map could not be resolved: ${e.message}`);
  }
}

function suggestionsFor(topo) {
  const taken = new Set([...topo.cis, ...topo.groups, ...topo.services].map((x) => x.id));
  const inGroup = new Set();
  for (const g of topo.groups) for (const m of g.of) E.leafCis(m, inGroup);
  const loose = topo.cis.filter((c) => !inGroup.has(c.id));
  return E.suggestGroups(loose, topo.groups).map((g) => {
    let id = g.id;
    while (taken.has(id)) id = `${id}-suggested`;
    taken.add(id);
    return { ...g, id };
  });
}

function importMap(text) {
  const report = { cis: 0, groups: 0, services: 0, unconfirmedGroups: [], warnings: [], errors: [] };
  let format = 'csv';
  let topology = null;
  let suggestions = [];
  try {
    let built = null;
    if (text && typeof text === 'object') {
      format = 'json';
      built = fromJson(text, report);
    } else if (typeof text !== 'string' || !text.trim()) {
      report.errors.push('Nothing to import: paste a Last Path CSV or JSON service map.');
    } else if (text.length > LIMITS.chars) {
      report.errors.push(`The text is too long (${thousands(text.length)} characters; the limit is ${thousands(LIMITS.chars)}).`);
    } else {
      const clean = text.replace(/^﻿/, '');
      const head = clean.trimStart()[0];
      format = head === '{' || head === '[' ? 'json' : 'csv';
      built = format === 'json' ? fromJson(clean, report) : fromCsv(clean, report);
    }
    if (built) {
      report.cis = built.cis.length;
      report.groups = built.groups.length;
      report.services = built.services.length;
      validateTopology(built, report, format === 'json' ? text : null);
      if (!report.errors.length) suggestions = suggestionsFor(built);
      topology = built;
    }
  } catch (e) {
    report.errors.push(`The map could not be read: ${e && e.message ? e.message : String(e)}`);
  }
  const ok = report.errors.length === 0;
  return { ok, format, topology: ok ? topology : null, report, suggestions };
}

// Preserve the published four-column sample byte for byte. Select a
// structured CSV only when classic member/depends rows would change the
// topology, require escaping, or grow too large to paste into Setup.
function exportCsv(topology) {
  const { services = [], cis = [], groups = [] } = topology || {};
  const field = (value) => {
    const s = String(value ?? '');
    return /[",\r\n]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const row = (...cells) => cells.map(field).join(',');
  const fits = (csv) => Buffer.byteLength(JSON.stringify(csv)) <= 400 * 1024
    && (csv.match(/\r\n?|\n/g) || []).length < LIMITS.lines;
  const plainSeries = (node) => isSeries(node) && Object.keys(node).length === 1
    && node.all.every((n) => isCiRef(n) || isGrpRef(n));
  const simple = () => {
    if (cis.some((c) => c.assetKey)) return false;
    for (const { id, name } of [...services, ...cis, ...groups]) {
      if (escapeCell(id) !== id || escapeCell(name) !== name || /[\r\n]/.test(name)) return false;
    }
    if (cis.some((c) => [c.type, c.dc].some((v) => /[;"\r\n]|^\s|\s$/.test(v)))) return false;
    // Avoid allocating a copy of a long owner id for every member or
    // dependency before the final serialized length check.
    let repeated = 0;
    for (const s of services) {
      if (!plainSeries(s.structure) || new Set(s.structure.all).size !== s.structure.all.length) return false;
      repeated += s.id.length * s.structure.all.length;
    }
    for (const g of groups) {
      if (!g.of.every((m) => isCiRef(m) || isGrpRef(m) || (plainSeries(m) && m.all.length > 1))) return false;
      repeated += g.id.length * g.of.length;
    }
    return repeated <= LIMITS.bytes;
  };

  if (simple()) {
    const ref = (node) => node.slice(node.indexOf(':') + 1);
    const settings = (pairs) => pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => k + '=' + v).join(';');
    const csv = [
      '# Last Path service map. Lines that start with # are comments. In a member row, a+b is one path (both needed).',
      'type,id,name,extra',
      '# Services (users, cost per hour of downtime, optional off-hours cost per hour)',
      ...services.map((s) => row('service', s.id, s.name, settings([['users', s.users || 0], ['costPerHour', s.costPerHour || 0],
        ['offHoursCostPerHour', s.offHoursCostPerHour]]))),
      '# Configuration items (type, data centre)',
      ...cis.map((c) => row('ci', c.id, c.name, settings([['type', c.type], ['dc', c.dc]]))),
      '# Redundancy groups (k = how many members must stay up) and their members',
      ...groups.flatMap((g) => [
        row('group', g.id, g.name || g.id, g.kAssumed ? '' : settings([['k', g.k]])),
        ...g.of.map((m) => row('member', g.id, isSeries(m) ? m.all.map(ref).join('+') : ref(m))),
      ]),
      '# What each service needs, in series',
      ...services.flatMap((s) => s.structure.all.map((n) => row('depends', s.id, ref(n)))),
    ].join('\n') + '\n';
    if (fits(csv)) return csv;
  }

  const structured = (packed) => {
    const lines = [
      packed ? '# Last Path service map. Names and settings are encoded in extra-json to fit the import limit.'
        : '# Last Path service map. Each extra-json cell holds the settings and dependencies of its row.',
      objectHeader,
    ];
    for (const [type, items] of [['service', services], ['ci', cis], ['group', groups]]) {
      for (const { id, name, ...details } of items) {
        // Keep CR/LF inside JSON strings so a clipboard conversion of the
        // file's line endings cannot change a multi-line name.
        const embedded = packed || /[\r\n]/.test(name);
        const json = JSON.stringify(embedded ? { name, ...details } : details);
        const extra = packed ? 'base64:' + Buffer.from(json).toString('base64url') : json;
        lines.push(row(type, escapeCell(id), embedded ? '' : escapeCell(name), extra));
      }
    }
    return lines.join('\n') + '\n';
  };
  const csv = structured(false);
  // At most 2,600 rows; packing only name + settings expands the 200 KB
  // stored map by at most 4/3 plus fixed per-row overhead.
  return fits(csv) ? csv : structured(true);
}

// ---------------------------------------------------------------------------------------------------------------
// timeline: positions on the window, in percent (0..100, rounded to 0.1).

function timeline({ window: win, changes = [], events = [], bufferMin = 30, freezes = [] } = {}) {
  const out = { rows: [], bands: [] };
  if (!win || !Number.isFinite(win.start) || !Number.isFinite(win.end) || win.end <= win.start) return out;
  const span = win.end - win.start;
  const r = (x) => Math.round(x * 10) / 10;
  const pos = (t) => r(Math.min(100, Math.max(0, ((t - win.start) / span) * 100)));
  const timed = (x) => x && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end >= x.start;
  const overlaps = (a, b) => a < win.end && b > win.start;

  out.rows = (changes || [])
    .filter((c) => timed(c) && overlaps(c.start, E.changeEnd(c, bufferMin)))
    .sort((a, b) => a.start - b.start || String(a.key).localeCompare(String(b.key)))
    .map((c) => {
      const left = pos(c.start);
      const end = pos(c.end);
      return { key: c.key, leftPct: left, widthPct: r(end - left), bufferPct: r(pos(E.changeEnd(c, bufferMin)) - end),
        status: c.status == null ? null : c.status, ...(E.unfixedBooking(c) && { unfixed: true }) };
    });

  // An event's outer bounds may contain gaps. Clip each real interval and merge on the time axis, before rounding
  // to percentages. Keep separate lanes for different verdicts, even if their intervals coincide.
  const spans = [];
  const add = (type, start, end, labels) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || !overlaps(start, end)) return;
    spans.push({ type, start: Math.max(start, win.start), end: Math.min(end, win.end), labels });
  };
  for (const f of freezes || []) if (f) add('freeze', f.start, f.end, [f.name || 'Change freeze']);
  for (const e of events || []) {
    if (!e) continue;
    if (e.services?.length && e.services.every((s) => Array.isArray(s?.intervals))) {
      for (const s of e.services) {
        // A fixed alternative can take over part of an unfixed outage.
        // The clipped board retains the sweep slices for that hand-off.
        if (s.unfixed && s.slices) {
          for (const p of s.slices) add(p.unfixed ? 'booked' : e.type, p.start, p.end, [s.name || s.id]);
        } else for (const [from, to] of s.intervals) add(s.unfixed ? 'booked' : e.type, from, to, [s.name || s.id]);
      }
      continue;
    }
    const names = (e.services || []).map((s) => (typeof s === 'string' ? s : s && s.name)).filter(Boolean);
    const labels = names.length ? names : [String(e.type || 'event')];
    const intervals = Array.isArray(e.intervals) ? e.intervals : [[e.start, e.end]];
    for (const pair of intervals) if (Array.isArray(pair)) add(e.type, pair[0], pair[1], labels);
  }
  // As before, freezes come first, then the events in chronological order.
  spans.sort((a, b) => (b.type === 'freeze') - (a.type === 'freeze') || a.start - b.start);
  const lastByType = new Map();
  const merged = [];
  for (const { type, start, end, labels } of spans) {
    const last = lastByType.get(type);
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end);
      for (const label of labels) last.labels.add(label);
    } else {
      const next = { type, start, end, labels: new Set(labels) };
      merged.push(next);
      lastByType.set(type, next);
    }
  }
  out.bands = merged.map(({ type, start, end, labels }) => {
    const leftPct = pos(start);
    return { type, leftPct, widthPct: r(pos(end) - leftPct), label: [...labels].join(', ') };
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// whatIf: check one candidate change against the plan without saving anything. A candidate whose key matches a
// planned change replaces it (so "what if D05 moved to 03:00" works too).

function whatIf({ topology, changes = [], candidate, bufferMin = 30, now = null, includeExisting = false, rollingBudgetMs = 1200,
  businessHours, timeZone }) {
  const result = { aloneSafe: true, aloneServices: [], collisions: [], exposures: [], servicesTouched: [] };
  if (!candidate || !Array.isArray(candidate.cis) || !candidate.cis.length || !Number.isFinite(candidate.start)
    || !Number.isFinite(candidate.end) || candidate.end <= candidate.start) {
    return { ...result, aloneSafe: false, error: 'The what-if change needs at least one configuration item and an end after its start.' };
  }
  if (now != null && E.changeEnd(candidate, bufferMin) <= now) {
    return { ...result, aloneSafe: false, error: 'That work and its rollback time have already ended. Choose a later time.' };
  }
  const key = candidate.key || 'WHAT-IF';
  const cand = { key, rolling: candidate.rolling == null ? undefined : candidate.rolling === true,
    batchSize: candidate.batchSize, downtimeMin: candidate.downtimeMin, summary: candidate.summary || 'What-if change',
    cis: [...candidate.cis], start: candidate.start, end: candidate.end, bufferMin: candidate.bufferMin };
  const others = (changes || []).filter((c) => c && c.key !== key);
  const list = [...others, cand];
  const services = E.compileServices(topology);
  const order = new Map(services.map((s, i) => [s.name, i]));
  const analyzePlan = (jobs) => {
    const analysis = E.analyze({ rollingBudgetMs, topology, changes: jobs, bufferMin, now, services, includeSlices: true,
      businessHours, timeZone });
    if (analysis.rollingFallback) result.rollingFallback = true;
    if (analysis.rollingTimedOut) result.rollingTimedOut = true;
    return analysis;
  };
  const res = analyzePlan(list);
  if (res.perChange[key]?.rollingFallback) result.rollingUnchecked = true;
  const mine = (arr) => arr.filter((e) => !e.past && e.changes.includes(key));
  const svcNames = (ev) => ev.services.map((s) => s.name);
  result.aloneServices = [...new Set(mine(res.alone).flatMap(svcNames))].sort((a, b) => order.get(a) - order.get(b));
  result.lastPaths = res.perChange[key]?.lastPaths || [];
  const unknown = res.perChange[key]?.unknownCis;
  if (unknown) result.unknownCis = unknown;
  const unlinked = res.perChange[key]?.unlinkedCis;
  if (unlinked) result.unlinkedCis = unlinked;
  result.aloneSafe = result.aloneServices.length ? false : unknown || unlinked ? null : true;
  result.servicesTouched = services.filter((s) => cand.cis.some((c) => s.cis.has(c))).map((s) => s.name);
  const collisions = mine([...res.collisions, ...res.coveredCollisions]);
  const exposures = mine([...res.exposures, ...res.runUps]);
  if (!includeExisting && !collisions.length && !exposures.length) return result;

  // Removing the candidate can only remove time boundaries. Each slice with it therefore lies entirely
  // inside or outside an old slice. Compare the same service and (for exposures) the same indispensable CI.
  const before = analyzePlan(others);
  const candidateSpan = [[Math.max(cand.start, now ?? cand.start), E.changeEnd(cand, bufferMin)]];
  // Only the unmodified schedule can establish an existing cause. The
  // candidate's partners may be a completely different set of changes.
  if (includeExisting) {
    result.existingOutages = [...before.collisions, ...before.coveredCollisions, ...before.alone]
      .filter((ev) => ev.end > candidateSpan[0][0] && ev.start < candidateSpan[0][1])
      .map((ev) => E.clipEvent(ev, candidateSpan, now)).filter(Boolean);
  }
  if (!collisions.length && !exposures.length) return result;
  const byKey = new Map(list.map((c) => [c.key, c]));
  const byId = new Map(services.map((s) => [s.id, s]));
  const newOutages = [];
  const findings = (events, baseline) => {
    const prior = new Map();
    for (const ev of baseline) {
      if (ev.past) continue;
      for (const s of ev.services) {
        if (!prior.has(s.id)) prior.set(s.id, []);
        prior.get(s.id).push(...s.slices);
      }
    }
    const rows = new Map();
    for (const ev of events) {
      const newServices = [];
      for (const s of ev.services) {
        const existing = prior.get(s.id) || [];
        const parts = new Map();
        const added = [];
        for (const slice of s.slices) {
          if (!slice.members.includes(key)) continue;
          const causes = slice.alternatives.filter((alt) => alt.includes(key));
          const { start, end } = slice;
          const already = existing.some((old) => old.start <= start && old.end >= end
            && slice.singlePoints.every((ci) => old.singlePoints.includes(ci)));
          // Price each newly lost service slice once, before formatting
          // its alternative causes. Preserve the rolling scenario index.
          if (!already && ev.type === 'collision' && !ev.coveredByPlanned) added.push(slice);
          // Several CIs can become indispensable together. Separate new points from ones already exposed.
          const conservative = !causes.length;
          // Even identical partners may expose two different points in
          // mutually exclusive rolling phases. Keep each witness attached
          // to its own row, including through subsequent service grouping.
          for (const alt of causes.length ? causes : [null]) {
            const index = slice.alternatives.indexOf(alt);
            const witness = slice.singlePoints.length && slice.witnesses?.[index];
            const choices = witness && Object.keys(witness).length ? witness : undefined;
            const id = JSON.stringify([start, end, already, conservative, !!slice.rollingFallback, !!slice.rollingTimedOut, choices]);
            if (!parts.has(id)) parts.set(id, { start, end, already, conservative, choices,
              fallback: slice.rollingFallback, timedOut: slice.rollingTimedOut, complete: true, causes: new Map() });
            const part = parts.get(id);
            if (!slice.complete) part.complete = false;
            if (!alt) continue;
            const partners = alt.filter((k) => k !== key);
            const signature = JSON.stringify(partners);
            if (!part.causes.has(signature)) part.causes.set(signature, { partners, cut: slice.cuts?.[index], points: new Set() });
            for (const ci of slice.singlePoints) part.causes.get(signature).points.add(ci);
          }
        }
        if (added.length) newServices.push({ ...s, slices: added });
        // Coalesce adjacent slices split only by unrelated activity, then group services with the same explanation.
        const spans = [];
        const latest = new Map();
        for (const { start, end, already, conservative, choices, fallback, timedOut, complete, causes } of parts.values()) {
          const alternatives = [...causes.values()].map((cause) => cause.partners);
          const info = { with: alternatives[0] || [], already };
          if (choices) info.choices = choices;
          if (fallback) info.rollingFallback = true;
          if (timedOut) info.rollingTimedOut = true;
          if (!complete) info.alternativesComplete = false;
          // An unproven participant gets a warning without an invented list of partners.
          if (conservative) info.conservative = true;
          if (alternatives.length > 1) info.alternatives = alternatives;
          if (ev.type === 'collision') {
            const svc = byId.get(s.id);
            const cuts = [...causes.values()].map(({ partners, cut }) => cut ??
              E.serviceCut(svc, [key, ...partners].map((k) => byKey.get(k)), undefined,
                { rollingFallback: fallback, covered: ev.coveredByPlanned }));
            info.lastPath = cuts[0] || [];
            if (cuts.length > 1) info.alternativeCuts = cuts;
          } else {
            const points = [...causes.values()].map((cause) => [...cause.points].sort());
            info.singlePoints = [...new Set(points.flat())].sort();
            if (points.length > 1) info.alternativePoints = points;
          }
          const signature = JSON.stringify(info);
          const previous = latest.get(signature);
          if (previous && previous.end === start) previous.end = end;
          else {
            const span = { start, end, ...info };
            spans.push(span);
            latest.set(signature, span);
          }
        }
        for (const span of spans) {
          if (now != null && span.end <= now) continue;
          // An unrelated fixed cause may cover the service throughout
          // this span. The candidate's own causes can still be unfixed.
          const flexible = (keys) => keys.some((k) => E.unfixedBooking(byKey.get(k)));
          if (ev.type === 'collision' && (s.unfixed || E.unfixedBooking(cand) ||
            (span.alternatives || [span.with]).some(flexible))) {
            const start = Math.max(span.start, candidateSpan[0][0]);
            const focus = E.clipEvent({ ...ev, services: [s] }, [[start, span.end]], now, key);
            if (focus?.unfixed) Object.assign(span, E.unfixedSummary([focus]));
          }
          const id = JSON.stringify(span);
          if (!rows.has(id)) rows.set(id, { ...span, services: [] });
          rows.get(id).services.push(s.name);
        }
      }
      if (newServices.length) {
        const clipped = E.clipEvent({ ...ev, services: newServices }, candidateSpan, now, key);
        if (clipped) newOutages.push(clipped);
      }
    }
    return [...rows.values()];
  };
  result.collisions = findings(collisions, [...before.collisions, ...before.alone]);
  result.exposures = findings(exposures, [...before.exposures, ...before.runUps]);
  if (newOutages.length) {
    result.costAtRisk = E.collisionCost(newOutages);
    Object.assign(result, E.unfixedSummary(newOutages));
    const basis = E.costBasis(newOutages);
    if (basis) result.costBasis = basis;
  }
  return result;
}

module.exports = { explainService, sensitivity, mapHealth, importMap, exportCsv, timeline, whatIf, LIMITS, assetLabel };
