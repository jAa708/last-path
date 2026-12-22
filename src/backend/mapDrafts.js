import { randomUUID } from 'node:crypto';
import { mergeMap } from '../engine/mergeMap.js';
import { previewMap, replaceMap } from './features.js';
import { compareMapVerdicts, requireAdmin, visibility } from './service.js';
import { prepareMapRefresh } from './source.js';
import * as store from './store.js';
import { iso, mapDraftReviewLine } from './toolReport.js';

const kinds = { services: 'service', groups: 'group', cis: 'item' };
const assetsInstruction = 'To add this draft, choose “Edit in Last Path instead” in Service map.';
const count = (n, label) => `${n} ${label}${n === 1 ? '' : 's'}`;
const countsFor = (rows) => Object.fromEntries(Object.keys(kinds).map((key) => [key, rows[key].length]));
const errorLabel = ({ line, path }) => line ? `Line ${line}` : path;

// Names and diagnostics are prose data, even when a draft contains markup,
// newlines or control characters. Keep their original values in the JSON.
function plain(value, limit = 140) {
  const clean = String(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
  const chars = Array.from(clean);
  const text = chars.length > limit ? chars.slice(0, limit).join('') + '…' : clean;
  return text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
    .replace(/[\\`*_{}\[\]()#!|~$]/g, '\\$&').replaceAll('"', '”');
}

function refuse(report, code, field, retryable, detail, extra = {}) {
  report({ ok: false, error: { code, field, retryable }, warnings: [detail], ...extra });
  return detail;
}

function changesText(verb, rows, counts) {
  const byKind = Object.keys(kinds).filter((key) => counts[key] > 0);
  if (!byKind.length) return `${verb} no entries.`;
  return `${verb} ${byKind.map((key) => `${count(counts[key], kinds[key])} (${rows[key].map((row) => `“${plain(row.name)}”`).join(', ')})`).join(', ')}.`;
}

function groupText(group) {
  return `“${plain(group.name)}”: ${group.minimum} of ${group.members} must stay up. ${group.assumed
    ? 'Assumed, confirm with its owner.' : 'Minimum specified.'}`;
}

function verdictText(verdicts) {
  if (verdicts.timedOut) return ['The schedule comparison ran out of time. The draft was saved.'];
  if (verdicts.unavailable) return ['Last Path could not check the schedule with this draft. Try the preview in setup.'];
  if (verdicts.empty) return ['No upcoming changes to compare with this map.'];
  const metrics = { collisions: 'Joint outages', exposures: 'No spare left', alone: 'Planned outages',
    covered: 'Joint outages during planned outages', unchecked: 'Upcoming changes not checked' };
  const lines = Object.entries(metrics).map(([key, label]) => `${label}: ${verdicts.before[key]} → ${verdicts.after[key]}.`);
  for (const row of verdicts.newlyDown ?? []) lines.push(`${plain(row.text, 260)}.`);
  if (verdicts.noLongerDown?.length) lines.push(`No longer predicted to go down: ${verdicts.noLongerDown.map((name) => plain(name)).join(', ')}.`);
  if (verdicts.noLongerChecked?.length) lines.push(`Not on this map, so their predicted downtime is no longer checked: ${verdicts.noLongerChecked.map((name) => plain(name)).join(', ')}.`);
  if (verdicts.after.collisions < verdicts.before.collisions) {
    lines.push('With this draft Last Path predicts fewer joint outages. Check that each group it changes really has that spare.');
  }
  if (verdicts.same) lines.push('The findings stay the same.');
  else if (Object.keys(metrics).every((key) => verdicts.before[key] === verdicts.after[key])) lines.push('The findings change even though the counts match.');
  if (verdicts.limited) lines.push('Some rolling work was checked with all items down.');
  return lines;
}

async function inspectSchedule(merged, version, deadline) {
  const refreshDeadline = deadline - 4000;
  if (Date.now() >= refreshDeadline) return { verdicts: { timedOut: true } };
  let prepared;
  try {
    prepared = await prepareMapRefresh(merged.topology, refreshDeadline);
  } catch {
    return { verdicts: Date.now() >= refreshDeadline ? { timedOut: true } : { unavailable: true } };
  }
  if ((prepared.settings.topologyVersion || 0) !== version) return { verdicts: { unavailable: true } };
  const before = new Set(prepared.currentTopology.cis.map((row) => row.id));
  const after = new Set(merged.topology.cis.map((row) => row.id));
  const previouslyChecked = new Set(prepared.currentChanges.filter((row) => row.cis.every((id) => before.has(id))).map((row) => row.id));
  const unchecked = prepared.changes.filter((row) => previouslyChecked.has(row.id) && row.cis.some((id) => !after.has(id)));
  const [verdicts, vis] = await Promise.all([
    compareMapVerdicts(prepared, merged.topology, deadline).catch(() => ({ unavailable: true })),
    unchecked.length ? visibility(unchecked, { deadline: Math.min(deadline, Date.now() + 2500) }) : null,
  ]);
  const uncheckedChanges = unchecked.flatMap(({ id }) => vis?.map[id]?.key ? [{ key: vis.map[id].key }] : []);
  return { verdicts, uncheckedChanges, uncheckedCount: unchecked.length };
}

export async function draftServiceMap(accountId, { map, source }, report) {
  const deadline = Date.now() + 14_000;
  if (typeof accountId !== 'string' || !accountId.trim()) {
    return refuse(report, 'no-account', null, false, 'Sign in with a Jira account to save a map draft.');
  }
  if (typeof map !== 'string' || !map.trim()) {
    return refuse(report, 'invalid-map', 'map', false, 'Provide a service map in Last Path CSV or JSON.');
  }
  const tooLarge = () => refuse(report, 'draft-too-large', 'map', false, 'The draft must fit in 100 KB including its source text.');
  if (Buffer.byteLength(map, 'utf8') > store.MAP_DRAFT_BYTES) return tooLarge();
  if (source !== undefined && (typeof source !== 'string' || source.length > 400 || Array.from(source).length > 200)) {
    return refuse(report, 'invalid-source', 'source', false, 'Use up to 200 characters of text for the draft source.');
  }
  const { topology, settings } = await store.readState();
  const version = settings.topologyVersion || 0;
  const merged = mergeMap(topology, map);
  if (!merged.ok) {
    const detail = `Last Path found ${count(merged.errors.length, 'map error')}. No draft was saved.`;
    refuse(report, 'invalid-map', 'map', false, detail, { errors: merged.errors, errorCount: merged.errors.length });
    return [detail, ...merged.errors.map((error) => `${plain(errorLabel(error) || 'Map')}: ${plain(error.message, 300)}`)].join('\n');
  }
  const { added, changed } = merged;
  const counts = { added: countsFor(added), changed: countsFor(changed) };
  const id = randomUUID();
  const saved = await store.withWriter(async () => {
    if (((await store.getSettings()).topologyVersion || 0) !== version) return { stale: true };
    return store.putMapDraft({ id, accountId, map, source: source || '', counts });
  });
  if (saved.tooLarge) return tooLarge();
  if (saved.stale) return refuse(report, 'map-changed', 'map', true, 'The service map changed while checking the draft. Submit it again.');
  if (saved.full) return refuse(report, 'draft-limit', null, false, 'Five map drafts are already waiting. A Jira administrator can review or discard one.');

  const { verdicts, uncheckedChanges = [], uncheckedCount = null } = await inspectSchedule(merged, version, deadline);
  // The rest of the map is not part of this proposal. Listing its minimums would bury the new ones.
  const drafted = new Set([...added.groups, ...changed.groups].map((group) => group.id));
  const groups = merged.topology.groups.filter((group) => drafted.has(group.id)).map((group) => ({ id: group.id, name: group.name, minimum: group.k,
    members: group.of.length, assumed: group.kAssumed === true }));
  const suggestions = merged.suggestions.map((group) => ({ id: group.id, name: group.name, minimum: group.k, members: group.of }));
  const needsLocalMap = settings.mapSource === 'assets';
  const warnings = [
    ...merged.doubts,
    needsLocalMap && assetsInstruction,
    verdicts.warning,
    (verdicts.timedOut || verdicts.unavailable) && verdictText(verdicts)[0],
    uncheckedCount > uncheckedChanges.length && 'Some work item keys could not be shown with your Jira access.',
  ].filter(Boolean);
  report({ draftId: id, expires: iso(saved.record.expiresAt), counts, needsLocalMap, groups, suggestions,
    addedServices: added.services, addedGroups: added.groups, addedItems: added.cis,
    changedServices: changed.services, changedGroups: changed.groups, changedItems: changed.cis,
    reusedGroups: merged.reused.map(({ id: group, savedName, name }) => ({ id: group, name: savedName, draftedAs: name })),
    keptGroups: merged.kept,
    uncheckedCount, uncheckedChanges, schedule: verdicts, warnings });

  const prose = ['Map draft saved for review.', changesText('Adds', added, counts.added), changesText('Changes', changed, counts.changed)];
  for (const group of merged.kept) prose.push(`Keeps the members of “${plain(group.name)}” as they are on the map, which has more detail than the draft.`);
  for (const group of merged.reused) prose.push(`Uses “${plain(group.savedName)}”, already on the map with ${group.detailed ? 'more detail' : 'the same members'}, instead of adding “${plain(group.name)}”.`);
  prose.push(...merged.doubts.map((note) => plain(note, 400)));
  if (groups.length) prose.push('Group minimums', ...groups.map(groupText));
  prose.push(suggestions.length ? 'Groups Last Path suggests' : 'Last Path suggests no additional groups.');
  for (const group of suggestions) prose.push(`“${plain(group.name)}”: keep ${group.minimum} of ${group.members.length} running (${group.members.map((member) => plain(member.replace(/^ci:/, ''))).join(', ')}).`);
  if (uncheckedCount === null) prose.push('Last Path could not check which tracked changes would lose their check.');
  else {
    prose.push(`${count(uncheckedCount, 'tracked change')} would no longer be checked.`);
    if (uncheckedChanges.length) prose.push(`Visible work items: ${uncheckedChanges.map(({ key }) => plain(key)).join(', ')}.`);
  }
  if (verdicts.before) prose.push('Schedule verdicts before → after');
  prose.push(...verdictText(verdicts));
  if (verdicts.warning) prose.push(verdicts.warning);
  if (needsLocalMap) prose.push(assetsInstruction);
  prose.push(mapDraftReviewLine);
  return prose.join('\n');
}

export async function mapDrafts() {
  await requireAdmin();
  const drafts = await store.listMapDrafts();
  return drafts.sort((a, b) => b.createdAt - a.createdAt).map(({ id, accountId, source, createdAt, counts }) => ({ id, accountId, source, createdAt, counts }));
}

async function findDraft(id) {
  const draft = (await store.listMapDrafts()).find((row) => row.id === id);
  if (!draft) throw new Error('This draft is no longer waiting.');
  return draft;
}

async function mergeForReview(id) {
  const draft = await findDraft(id);
  const { topology, settings } = await store.readState();
  if (settings.mapSource === 'assets') throw new Error(assetsInstruction);
  return { draft, merged: mergeMap(topology, draft.map), version: settings.topologyVersion || 0 };
}

const DRAFT_LINES = 40;

// The names alone do not let an administrator judge a draft. Spell out what
// each proposed group needs and what each proposed service depends on.
function draftDetails({ topology, added, changed }) {
  const groups = new Map(topology.groups.map((group) => [group.id, group]));
  const drafted = (kind) => {
    const ids = new Set([...added[kind], ...changed[kind]].map((row) => row.id));
    return topology[kind].filter((row) => ids.has(row.id));
  };
  const part = (node) => {
    if (typeof node === 'string') {
      const group = node.startsWith('grp:') ? groups.get(node.slice(4)) : null;
      return group ? `${group.name || group.id} (${group.k} of ${group.of.length})` : node.replace(/^(ci|grp):/, '');
    }
    return node.all ? node.all.map(part).join(' + ') : `${node.k} of (${node.of.map(part).join(', ')})`;
  };
  const lines = [
    ...drafted('groups').map((group) => `${group.name || group.id}: ${group.k} of ${group.of.length} must stay up (${group.of.map(part).join(', ')}).`),
    ...drafted('services').map((service) => {
      const needs = service.structure.all || [service.structure];
      return `${service.name || service.id} needs ${needs.map(part).join(', ')}.`;
    }),
  ];
  return { lines: lines.slice(0, DRAFT_LINES), more: Math.max(0, lines.length - DRAFT_LINES) };
}

export async function mapDraftOpen(id) {
  await requireAdmin();
  const { merged, version } = await mergeForReview(id);
  if (!merged.ok) return { ok: false, format: merged.format, report: merged.report };
  const preview = await previewMap(JSON.stringify(merged.topology), { topologyVersion: version, deadline: Date.now() + 15_000 });
  preview.report.warnings = [...new Set([...merged.report.warnings, ...preview.report.warnings])];
  return { ...preview, draftDetails: draftDetails(merged) };
}

export async function mapDraftApply({ draftId, accept, force, tz, previewHash }) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  const { draft, merged } = await mergeForReview(draftId);
  if (!merged.ok) throw new Error('This draft has errors with the current service map. Review it again.');
  const options = { acceptIds: accept, force, browserTz: tz, previewHash: previewHash || '', deadline };
  return store.withMapDraftReview(draft, () => replaceMap(JSON.stringify(merged.topology), options));
}

export async function mapDraftDiscard(id) {
  await requireAdmin();
  return store.withWriter(async () => {
    const draft = await findDraft(id);
    await store.deleteMapDraft(draft.key);
    return {};
  });
}
