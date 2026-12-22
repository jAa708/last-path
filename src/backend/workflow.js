import { randomUUID, createHash } from 'node:crypto';
import { getAppContext } from '@forge/api';
import { kvs } from '@forge/kvs';
import * as jira from './jira.js';
import * as store from './store.js';
import * as source from './source.js';
import { assetField, ciMatcher, fieldIds, isPinned, parseIssue } from './fields.js';
import { completedAt, mirrorEvent, refreshPins, requireAdmin, scheduleWarning } from './service.js';
import { range, safeZone } from './time.js';
import * as engine from '../engine/index.js';
import { brokenDates } from './undated.js';
import { titleRow } from './titleItems.js';

// A demo has its own switch. Loading it must never opt a real change into
// automatic comments, even when existing rows are retained on the board.
const enabled = (s) => s.seeded ? s.demoComments !== false : s.workflowComments === true;

export async function saveWorkflow({ enabled: next, previous, demo }) {
  await requireAdmin();
  if (typeof next !== 'boolean') throw new Error('Choose whether Last Path should comment on changes.');
  await store.withWriter(async () => {
    const settings = await store.getSettings();
    if (demo !== !!settings.seeded || previous !== enabled(settings)) {
      throw new Error('The comment setting or demo changed. Reload Last Path setup.');
    }
    const field = settings.seeded ? 'demoComments' : 'workflowComments';
    await store.commitMap(undefined, { ...settings, [field]: next });
  });
  return { enabled: next };
}

// A product trigger has no user identity. Trust Jira for all current
// field values and the administrator's saved search for membership. An
// event supplies only an id and the names of fields that may have changed.
const WAIT = 1500;
const RETRY = store.WORKFLOW_RETRY;
const RECEIPT = store.WORKFLOW_COMMENT;
const AUDIENCE = 'workflow:audience';
const audienceFields = new Set(['security', 'security level', 'issue security level', 'project', 'key']);
const titleFields = new Set(['summary']);
const changedField = (event, watched) => event.changelog.items.some((part) =>
  [part.fieldId, part.field].some((f) => typeof f === 'string' && watched.has(f.toLowerCase())));
const latest = (id) => 'workflow:latest:' + id;
const day = { value: 1, unit: 'DAYS' };
const editing = (s) => s.pendingDemo || s.removal || s.resetting;
const paused = (s, id) => editing(s) || s.teamIds?.includes(id);
const eligible = (s, id) => enabled(s) && !paused(s, id) && (!s.seeded || s.demoIds?.includes(id));

function relevant(event, s, titlesOnly = false) {
  const log = event.changelog;
  if (event.selfGenerated || event.isSelfGenerated || event.comment ||
      (log?.historyMetadata || event.historyMetadata)?.type === jira.historyMetadata.type) return false;
  if (event.eventType === 'avi:jira:created:issue') return !titlesOnly;
  if (event.eventType !== 'avi:jira:updated:issue' || !Array.isArray(log?.items)) return false;
  if (titlesOnly) return changedField(event, titleFields);
  // Jira's standard field names can differ from their changelog ids.
  // Custom fields can arrive by id, display name or both.
  const watched = new Set(['labels', 'status', 'resolution', ...audienceFields]);
  for (const field of [s.startField, s.endField, s.ciField, s.affectedServicesField]) {
    if (!field) continue;
    watched.add(field.id.toLowerCase());
    if (field.name) watched.add(field.name.toLowerCase());
  }
  return changedField(event, watched);
}

function timeLeft(deadline) {
  if (Date.now() + 650 >= deadline) throw new Error('Workflow check deferred.');
}

// Probe only the changed id, with read-after-write reconciliation. Do this
// before loading up to 1,000 rows for an unrelated issue. The same Jira
// helper that confirms the pin predicate validates id, paging and token.
async function refresh(id, deadline, admitted) {
  const [settings, before] = await Promise.all([store.getSettings(), store.getChange(id)]);
  if (paused(settings, id)) return;
  const s = settings.source;
  const candidate = s.mode === 'jira' && (!settings.demoSource || settings.demoIds?.includes(id));
  // Never reuse the admission check after a source change or for a row
  // that another worker has since tracked. Those may require removal.
  const matched = candidate && ((!before && admitted && admitted.sourceVersion === settings.sourceVersion &&
    admitted.demoSource === settings.demoSource) || (await jira.pinMatches(jira.sourceJql(s), [id], deadline)).has(id));
  const indexed = candidate && source.isCoverageIssue(s.lastSync, id);
  if (!matched && !before && !indexed) return;
  timeLeft(deadline);
  async function snapshot() {
    const state = await store.readState();
    if (state.rolling || paused(state.settings, id) || settings.sourceVersion !== state.settings.sourceVersion ||
        settings.demoSource !== state.settings.demoSource || settings.seeded !== state.settings.seeded ||
        settings.topologyVersion !== state.settings.topologyVersion) {
      throw new Error('The change source is updating.');
    }
    return state;
  }
  const previous = await snapshot();
  const prior = previous.changes.find((c) => c.id === id);
  let state = previous;
  let pending = false;
  let draftItems;
  if (indexed && (!prior || prior.origin === 'jira')) {
    // Other open or undated work may name the same item. Only a complete search can
    // subtract it from the union. Keep the old warning on failed or partial
    // scans and give the direct read below the last word on this edit.
    await source.requestRecheck();
    const report = await source.refreshIfDue({ deadline: Math.min(deadline - 4000, Date.now() + 2500) });
    pending = !report || !!report.errors?.length || !!report.continuing;
    timeLeft(deadline);
    state = await snapshot();
  }
  if (matched) {
    const hit = await source.readCurrent(id, state, deadline, { asAppIdentity: true });
    if (brokenDates(hit.parsed)) draftItems = hit.parsed.cis;
    let pinsFailed = false;
    try { hit.parsed.searchPinned = (await jira.pinMatches(s.pinJql, [id], deadline)).has(id); }
    catch { pinsFailed = true; } // Preserve cached pins and still mirror the verdict.
    timeLeft(deadline);
    state = await source.refreshOne(id, state, hit);
    if (hit.hint === 'overCap') throw new Error('The schedule is full.');
    if (pinsFailed) {
      await source.requestRecheck();
      // Even if a later pin probe succeeds, the incomplete refresh cannot
      // certify a clearance. Leave that decision to a fresh schedule.
      state.settings.source.lastSync = { ...state.settings.source.lastSync, pinWarning: jira.pinWarning };
    }
  } else if (candidate && state.changes.some((c) => c.id === id && c.origin === 'jira')) {
    // A *complete*, reconciled negative result for this id is evidence
    // of removal. A timeout or a partial page never reaches this branch.
    state = await source.refreshOne(id, state, { parsed: { problem: 'not-in-jql' } });
  } else if (prior) {
    const info = await jira.getIssueBasics(id, { deadline });
    state = await refreshPins(state, { [id]: info }, true, { confirm: !!s.pinJql, deadline });
  }
  if (!pending && !prior && !draftItems && !state.changes.some((c) => c.id === id) && state.revision === previous.revision) return;
  timeLeft(deadline);
  const checked = await mirrorEvent(state, id, prior, deadline, { previous, draftItems });
  return { ...checked, prior, pending: pending || checked.pending };
}

const appId = 'beab026c-3b77-4029-bd1b-0fed859c32bd';
async function boardLink(deadline) {
  const { environmentAri, environmentId } = getAppContext();
  const env = environmentAri?.environmentId || environmentId || String(environmentAri || '').split('/').at(-1);
  const url = new URL(await jira.siteUrl(deadline));
  if (!/^[A-Za-z0-9-]+$/.test(env) || url.protocol !== 'https:') throw new Error('Could not locate the change board.');
  const href = `${url.origin}/jira/apps/${appId}/${env}`;
  return { type: 'text', text: 'Open the Last Path board', marks: [{ type: 'link', attrs: { href } }] };
}

function risksFor(id, { res, now }) {
  const risks = [];
  // Clip by participant and time, just like the sidebar. In particular
  // never merge two alternatives into one supposed cause, or attribute
  // the remainder of a hand-off to someone who has already finished.
  for (const kind of ['collisions', 'exposures']) {
    const events = kind === 'collisions' ? [...res.collisions, ...res.coveredCollisions] : res.exposures;
    for (const event of events) {
      if (!res.perChange[id][kind].includes(event.id)) continue;
      const mine = engine.clipEvent(event, [[event.start, event.end]], now, id);
      for (const service of mine?.services || []) {
        for (const part of service.slices) {
          risks.push({ outage: kind === 'collisions', service: service.name, part });
          if (risks.length > 20) return risks;
        }
      }
    }
  }
  return risks;
}

const overlaps = (a, b, buffer) => b && a.start < engine.changeEnd(b, buffer) && b.start < engine.changeEnd(a, buffer);

async function paragraphsFor(row, risks, { state, res }, deadline) {
  const { id } = row;
  const { settings } = state;
  const tz = safeZone(settings.tz);
  const note = [];
  const shared = { names: new Map() };
  const warning = [scheduleWarning(settings, res.rollingFallback, res.rollingTimedOut),
    ...(res.perChange[id].gaps || []), res.perChange[id].freeze && 'In a freeze. Check the dates before proceeding.'].filter(Boolean).join(' ');
  const unchecked = state.changes.some((c) => overlaps(row, c, settings.bufferMin) &&
    (res.perChange[c.id].unknownCis?.length || res.perChange[c.id].unlinkedCis?.length || res.perChange[c.id].rollingFallback));
  const review = !!(warning || settings.sourceCursor || settings.source.lastSync?.partial ||
    settings.source.lastSync?.pinWarning || unchecked || (settings.mapSource === 'assets' && settings.assets?.error));
  if (risks.length) {
    const ids = new Set([id]);
    for (const { part } of risks) for (const other of part.members) if (ids.size < 100) ids.add(other);
    const facts = await jira.visibleIssues([...ids], { asUserIdentity: false, deadline });
    const project = facts[id]?.projectKey;
    shared.project = project;
    shared.key = facts[id]?.key;
    // Comments have a wider audience than the reader of the board.
    // A missing security field, like a different project, is private.
    const name = (other) => {
      const fact = facts[other];
      if (!project || fact?.projectKey !== project || fact.restricted !== false || !fact.key) return 'another change';
      shared.names.set(other, fact.key);
      return fact.key;
    };
    for (const { service, outage, part } of risks.slice(0, 20)) {
      const when = range(part.start, part.end, tz) + (tz === 'UTC' ? ' UTC' : '');
      const effect = outage ? `takes ${service} down` : `leaves ${service} with no spare`;
      const sets = part.alternatives.map((a) => a.filter((k) => k !== id).map(name).join(' + '));
      const withWhom = [...new Set(sets)].join(' or ');
      const line = withWhom
        ? `${when} · Together with ${withWhom}, this change ${effect}.`
        : `${when} · Work that overlaps this change ${effect}. The exact combination is uncertain.`;
      if (Buffer.byteLength(JSON.stringify([...note, line])) > 21000) break;
      note.push(line);
    }
    if (note.length < risks.length) note.push('See the board for the remaining findings.');
    note.unshift('Last Path checked the planned times and rollback time.');
  } else {
    const verdict = res.perChange[id];
    if (review) {
      note.push('Last Path cannot confirm whether the previous risk has cleared. Check the board.');
    } else {
      note.push('The previous risk has cleared. No other scheduled change now combines with this one to cause an outage or leave a service with no spare.');
    }
    if (verdict.alone.length) note.push('This change still causes a planned outage on its own.');
  }
  if (warning) note.push(warning);
  note.push(await boardLink(deadline));
  return { paragraphs: note, review, shared };
}

// Check pins, status and timestamps again immediately before writing. A
// label can have been added while we were looking up the other changes.
async function mayWrite(row, state, shared, deadline) {
  const { settings, topology } = state;
  const s = settings.source;
  if (row.pinned || !eligible(settings, row.id) || completedAt(row, Date.now())) return false;
  if ((await jira.pinMatches(s.pinJql, [row.id], deadline)).has(row.id)) return false;
  const remote = row.origin === 'jira' && s.mode === 'jira';
  const fields = remote ? fieldIds(s) : ['labels', 'status', 'resolution'];
  const fresh = await jira.issueFields(row.id, fields, deadline, true, remote ? assetField(s) : undefined);
  if ((remote && fresh.key !== row.key) || (shared.key && fresh.key !== shared.key)) {
    throw new Error('The destination work item moved.');
  }
  const { labels, status, resolution } = fresh.fields;
  const category = status?.statusCategory;
  if (!Array.isArray(labels) || isPinned(labels) || !status || resolution ||
      category?.key === 'done' || category?.name === 'Done' || String(category?.id) === '3' ||
      /^(done|closed|resolved|complete[d]?|rejected|declined|cancell?ed)$/i.test(status.name || status)) return false;
  if (remote && row.jiraVersion && parseIssue(fresh, s, ciMatcher(topology), settings, row).version !== row.jiraVersion) {
    throw new Error('The work item changed during the check.');
  }
  // Jira can move an issue to another project without changing its id or
  // any mapped input. Re-read *both* sides of every shared key after all
  // preparation. A changed audience invalidates the whole prepared text.
  if (shared.names.size) {
    const facts = await jira.visibleIssues([row.id, ...shared.names.keys()], { asUserIdentity: false, deadline });
    const target = facts[row.id];
    if (!target || target.key !== fresh.key || target.projectKey !== shared.project ||
        [...shared.names].some(([other, key]) => facts[other]?.key !== key ||
          facts[other].projectKey !== shared.project || facts[other].restricted !== false)) {
      throw new Error('The work item audience changed during the check.');
    }
    if (!target.labelsKnown || isPinned(target.labels)) return false;
  }
  await store.checkRevision(state.revision);
  return !completedAt(row, Date.now());
}

async function updateNote(row, check, deadline, current, existingOnly = false) {
  const { id } = row;
  const key = RECEIPT + id;
  if (row.pinned || completedAt(row, Date.now()) || !eligible(check.state.settings, id)) return;
  const risks = risksFor(id, check);
  await store.withClaim('workflow:writing:' + id, async () => {
    const old = await kvs.get(key);
    if (!old && (existingOnly || !risks.length)) return;
    const revision = check.state.revision;
    const audience = await kvs.get(AUDIENCE) || '';
    const token = old?.token || randomUUID();
    const { paragraphs, review, shared } = await paragraphsFor(row, risks, check, deadline);
    const sig = createHash('sha256').update(JSON.stringify(paragraphs), 'utf8').digest('hex');
    // A full Jira search may resolve a partial scan without changing any
    // rows (and therefore without advancing the schedule revision).
    const receipt = { token, sig, revision, review, audience, at: Date.now(),
      generation: check.state.settings.syncGeneration || 0 };
    if (sig === old?.sig) {
      if (old.revision !== revision || old.generation !== receipt.generation || old.review !== review || old.audience !== audience) {
        await kvs.set(key, { ...receipt, commentId: old.commentId });
      }
      return;
    }
    let commentId = old?.commentId;
    if (old && !commentId) {
      commentId = await jira.findWorkflowComment(id, token, deadline);
      if (!commentId) throw new Error('Jira did not confirm the previous comment.');
    }
    if (!await mayWrite(row, check.state, shared, deadline)) {
      // Keep the actual old signature. A suppressed note must not occupy
      // the first review slot again on every hourly pass.
      if (old) await kvs.set(key, { ...old, at: Date.now() });
      return;
    }
    if (!await current() || (await kvs.get(AUDIENCE) || '') !== audience) throw new Error('Newer workflow check.');
    timeLeft(deadline);
    // Store the recovery token *before* POST. After a lost receipt a retry
    // must recover the id by token, even if KVS failed after Jira committed.
    if (!commentId) await kvs.set(key, { token });
    try { commentId = await jira.putWorkflowComment(id, commentId, paragraphs, token, deadline); }
    catch (error) {
      if (!commentId && !jira.uncertainWrite(error)) await kvs.delete(key);
      throw error;
    }
    await kvs.set(key, { ...receipt, commentId });
  });
}

async function checkIssue(id, deadline, current, existingOnly = false, admitted) {
  let checked;
  try {
    checked = await store.withClaim('edit:' + id, () => refresh(id, deadline - 1400, admitted));
  } catch {
    // The existing source flag makes even the next immediate board load
    // refresh Jira. The retry key also covers a manual row or a busy writer.
    await source.requestRecheck().catch(() => {});
    throw new Error('Workflow check deferred.');
  }
  if (!checked || !eligible(checked.state.settings, id) || !await current()) return checked?.pending;
  const { prior, state } = checked;
  const changed = state.changes.find((c) => c.id === id);
  if (changed) await updateNote(changed, checked, deadline, current, existingOnly);
  if (existingOnly) return checked.pending;
  // When B moves out of A's window, A may already have a warning. Update
  // it too without starting conversations on unrelated neighbours. A busy
  // site gets the rest of the existing notes checked by hourly maintenance.
  const peers = state.changes.filter((row) => row.id !== id &&
    (checked.coveragePeers.has(row.id) || overlaps(row, changed, state.settings.bufferMin) || overlaps(row, prior, state.settings.bufferMin)));
  if (peers.length > 4) {
    const notes = await store.workflowRows(RECEIPT, deadline - 1000);
    const known = new Set(notes.map(({ key }) => key.slice(RECEIPT.length)));
    peers.sort((a, b) => Number(known.has(b.id)) - Number(known.has(a.id)));
  }
  for (const row of peers.slice(0, 4)) {
    if (Date.now() + 1000 >= deadline) break;
    if (await kvs.get(RECEIPT + row.id)) await updateNote(row, checked, deadline, current, true);
  }
  return checked.pending;
}

async function run(id, deadline, current, existingOnly = false, admitted) {
  try {
    if (!await current()) return;
    const pending = await checkIssue(id, deadline, current, existingOnly, admitted);
    if (pending) throw new Error('Workflow publication deferred.');
    if (await current()) await kvs.delete(RETRY + id);
  } catch {
    // Store neither a user's event payload nor a Jira response. Retry from
    // live data using a stable issue id. Nothing here logs a restricted key.
    if (await current()) await kvs.set(RETRY + id, { at: Date.now(), existingOnly }, { ttl: day });
    console.warn('Workflow check deferred to maintenance.');
  }
}

export async function handleIssue(event) {
  const deadline = Date.now() + 20_000;
  const id = String(event?.issue?.id || '');
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return;
  const settings = await store.getSettings();
  if (paused(settings, id)) return;
  const usual = relevant(event, settings.source);
  if (!usual && (settings.source.mode !== 'jira' || settings.seeded || !relevant(event, settings.source, true))) return;
  const tracked = await store.getChange(id);
  if (!usual && (!tracked || !titleRow(tracked))) return;
  const known = tracked || source.isCoverageIssue(settings.source.lastSync, id);
  if (!known) {
    if (settings.source.mode !== 'jira' || settings.demoSource && !settings.demoIds?.includes(id)) return;
    // Most site events are unrelated. Let Jira evaluate the full predicate
    // (including OR, project aliases and security) for just this id before
    // any debounce, claim, schedule scan or analysis. A failed probe is
    // inconclusive: defer it, never treat it as evidence of removal.
    try {
      if (!(await jira.pinMatches(jira.sourceJql(settings.source), [id], deadline)).has(id)) return;
    } catch {
      await source.requestRecheck().catch(() => {});
      await kvs.set(RETRY + id, { at: Date.now(), existingOnly: false }, { ttl: day });
      return;
    }
  }
  // Security can change without changing any mapped field, so no schedule
  // revision is guaranteed. Invalidate existing notes before coalescing
  // this delivery with a later edit. The hourly sweep covers any neighbour
  // we cannot revisit within the event budget.
  if (tracked && Array.isArray(event.changelog?.items) && changedField(event, audienceFields)) {
    await kvs.set(AUDIENCE, randomUUID());
  }
  // The last delivery in a burst owns the check, even across separate
  // Forge workers. Out-of-order deliveries are harmless: read Jira now.
  const token = randomUUID();
  await kvs.set(latest(id), token, { ttl: { value: 1, unit: 'MINUTES' } });
  if (known) await new Promise((resolve) => { setTimeout(resolve, WAIT); });
  await run(id, deadline, async () => await kvs.get(latest(id)) === token, false, known ? undefined : settings);
}

// Retry only deferred events or existing notes after schedule changes.
// In particular a re-slot or a map edit can clear a risk without a new
// user event. Never use the hourly sweep to create unsolicited comments.
export async function retryWorkflow(deadline) {
  if (Date.now() + 2000 >= deadline) return;
  const settings = await store.getSettings();
  if (editing(settings)) return;
  const revision = await store.getRevision();
  const audience = await kvs.get(AUDIENCE) || '';
  const retries = (await store.workflowRows(RETRY, deadline - 1800))
    .map(({ key, value }) => ({ id: key.slice(RETRY.length), existingOnly: value.existingOnly }))
    .filter(({ id }) => !paused(settings, id));
  const deferred = new Set(retries.map(({ id }) => id));
  const notes = enabled(settings) ? (await store.workflowRows(RECEIPT, deadline - 1800))
    .filter(({ value }) => value.revision !== revision || value.audience !== audience ||
      (value.review && value.generation !== (settings.syncGeneration || 0)))
    .map(({ key }) => ({ id: key.slice(RECEIPT.length), existingOnly: true }))
    .filter(({ id }) => eligible(settings, id) && !deferred.has(id)) : [];
  // Alternate queues and rotate the first slot hourly. A stream of five
  // denied or slow retries must not monopolise the budget for clearances.
  const queues = Math.floor(Date.now() / 3600000) % 2 ? [retries, notes] : [notes, retries];
  let attempts = 0;
  while (retries.length || notes.length) {
    for (const queue of queues) {
      while (queue.length) {
        if (Date.now() + 2000 >= deadline || attempts >= 5) return;
        const { id, existingOnly } = queue.shift();
        if (queue === notes) {
          const row = await store.getChange(id);
          if (!row || row.pinned || completedAt(row, Date.now(), settings.bufferMin)) continue;
        }
        attempts++;
        const prior = await kvs.get(latest(id));
        await run(id, deadline, async () => await kvs.get(latest(id)) === prior, existingOnly);
        break;
      }
    }
  }
}
