// Function handlers referenced from manifest.yml.
import Resolver from '@forge/resolver';
import * as svc from './backend/service.js';
import * as feat from './backend/features.js';
import * as assets from './backend/assetsSync.js';
import * as store from './backend/store.js';
import { issueKeyFrom } from './backend/jira.js';
import { pathView } from './backend/pathView.js';
import { lookBackText, toolAction } from './backend/toolReport.js';
import { draftServiceMap, mapDrafts, mapDraftOpen, mapDraftApply, mapDraftDiscard } from './backend/mapDrafts.js';
import { getLookBack, lookBack } from './backend/lookBack.js';
import { cabDestination, cabTypes, saveCabDestination } from './backend/cabSettings.js';
import { handleIssue, retryWorkflow, saveWorkflow } from './backend/workflow.js';

const wrap = (fn) => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    console.error('resolver error', e && e.message);
    return { ok: false, error: (e && e.message) || 'Unexpected error' };
  }
};

// Resolver context is provided by Forge and cannot be altered by the caller, so it is safe for authorization.
const ctxOf = (context) => ({
  accountId: context && context.accountId,
  issueId: context && context.extension && context.extension.issue && String(context.extension.issue.id),
  issueKey: context && context.extension && context.extension.issue && context.extension.issue.key,
});

// Resolver for the change board (global page) and the issue sidebar. Writes check the caller's Jira permissions.
const ui = new Resolver();
ui.define('board', wrap(({ context }) => svc.board({ accountId: ctxOf(context).accountId, persist: true, deferRolloverSync: true })));
ui.define('markSeen', wrap(({ payload, context }) => svc.markSeen(ctxOf(context), payload?.revision)));
ui.define('demoMaintenance', wrap(() => svc.demoMaintenance()));
ui.define('boardMaintenance', wrap(() => svc.boardMaintenance()));
ui.define('issueView', wrap(async ({ context }) => {
  const c = ctxOf(context);
  await svc.requireBrowse(c.issueId);
  return svc.issueView(c, { persist: true });
}));
ui.define('saveChange', wrap(({ payload, context }) => svc.saveChange(ctxOf(context), payload || {}, { editor: true })));
ui.define('safeStarts', wrap(async ({ context }) => (await import('./backend/panelActions.js')).safeStarts(ctxOf(context))));
ui.define('moveToSafeStart', wrap(async ({ payload, context }) => (await import('./backend/panelActions.js')).moveToSafeStart(ctxOf(context), payload || {})));
ui.define('whatIf', wrap(async ({ payload, context }) => (await import('./backend/panelActions.js')).whatIf(ctxOf(context), payload || {})));
ui.define('removeChange', wrap(({ context }) => svc.removeChange(ctxOf(context))));
ui.define('propose', wrap(({ context }) => svc.propose(ctxOf(context))));
ui.define('planChoice', wrap(({ payload, context }) => svc.planChoice(ctxOf(context), payload?.planId, payload?.moveIds)));
ui.define('confirmFact', wrap(({ payload }) => svc.confirmFact(payload || {})));
ui.define('apply', wrap(({ payload, context }) => svc.apply(ctxOf(context), payload?.planId, payload?.moveIds)));
ui.define('cabPack', wrap(({ payload, context }) => feat.cabPack(ctxOf(context), payload?.windowName,
  { deferLinks: true, force: payload?.force === true,
    newPackFor: typeof payload?.newPackFor === 'string' ? payload.newPackFor : undefined })));
ui.define('linkCabPack', wrap(({ payload, context }) => feat.linkCabPack(ctxOf(context), payload?.linkToken)));
ui.define('pathView', wrap(({ payload, context }) => pathView(ctxOf(context), payload || {})));
ui.define('realOutage', wrap(async () => (await import('./backend/realOutage.js')).realOutage()));
export const uiHandler = ui.getDefinitions();

// Only a Forge product event may start an app-identity check. Never accept
// an issue event (or the author of an event) from a browser resolver.
export const changeCheck = handleIssue;

// This entry point is only bound to the hourly trigger, never to a UI resolver.
export const hourlySync = async () => {
  const deadline = Date.now() + 50_000;
  await svc.scheduledMaintenance(deadline);
  await retryWorkflow(deadline);
};

// Resolver for the admin page. Every operation re-checks that the caller is a Jira administrator.
const admin = new Resolver();
admin.define('demoMaintenance', wrap(() => svc.demoMaintenance()));
admin.define('setup', wrap(() => svc.setup()));
admin.define('saveWorkflow', wrap(({ payload }) => saveWorkflow(payload || {})));
admin.define('savePlanning', wrap(({ payload }) => svc.savePlanning(payload || {})));
admin.define('projects', wrap(() => svc.projects()));
admin.define('cabDestination', wrap(() => cabDestination()));
admin.define('cabTypes', wrap(({ payload }) => cabTypes(payload || {})));
admin.define('saveCabDestination', wrap(({ payload }) => saveCabDestination(payload || {})));
admin.define('sourceOptions', wrap(() => svc.sourceOptions()));
admin.define('sourcePreview', wrap(({ payload }) => svc.sourcePreview(payload || {})));
admin.define('sourceSave', wrap(({ payload }) => svc.sourceSave(payload || {})));
admin.define('lookBackStatus', wrap(() => getLookBack()));
admin.define('lookBack', wrap(({ payload }) => lookBack({ jql: payload?.jql, days: payload?.days })));
admin.define('syncNow', wrap(() => svc.syncNow()));
admin.define('setTimeZone', wrap(({ payload }) => svc.setTimeZone(payload || {})));
admin.define('setBuffer', wrap(({ payload }) => svc.setBuffer(payload || {})));
admin.define('businessHoursGet', wrap(() => svc.businessHoursGet()));
admin.define('businessHoursSave', wrap(({ payload }) => svc.businessHoursSave(payload || {})));
admin.define('windowsGet', wrap(() => svc.windowsGet()));
admin.define('windowsSave', wrap(({ payload }) => svc.windowsSave(payload || {})));
admin.define('seed', wrap(({ payload }) => svc.seed(payload || {})));
admin.define('reset', wrap(({ payload }) => svc.resetDemo(payload || {})));
admin.define('remove', wrap(({ payload }) => svc.removeDemo(payload || {})));
admin.define('setGroupK', wrap(({ payload }) => svc.setGroupK(payload?.groupId, payload?.k, payload?.topologyVersion ?? null)));
admin.define('mapHealth', wrap(() => feat.mapHealth()));
admin.define('addTitleItems', wrap(({ payload }) => feat.addTitleItems(payload || {})));
admin.define('untrackMissing', wrap(() => svc.untrackMissing()));
admin.define('sampleCsv', wrap(({ payload }) => feat.sampleCsv(payload && payload.kind)));
admin.define('assetsSchemas', wrap(() => assets.assetsSchemas()));
admin.define('assetsOptions', wrap(({ payload }) => assets.assetsOptions(payload?.schemaId)));
admin.define('assetsPreview', wrap(({ payload }) => assets.assetsPreview(payload || {})));
admin.define('assetsApply', wrap(({ payload }) => assets.assetsApply(payload || {})));
admin.define('switchMapSource', wrap(({ payload }) => assets.switchMapSource(payload?.topologyVersion)));
admin.define('importPreview', wrap(({ payload }) => feat.importPreview(payload?.text, payload?.topologyVersion)));
admin.define('importApply', wrap(({ payload }) => payload?.draftId !== undefined ? mapDraftApply(payload)
  : feat.importApply(payload?.text, payload?.accept, payload?.force, payload?.tz, payload?.previewHash || '')));
admin.define('mapDrafts', wrap(() => mapDrafts()));
admin.define('mapDraftOpen', wrap(({ payload }) => mapDraftOpen(payload?.id)));
admin.define('mapDraftDiscard', wrap(({ payload }) => mapDraftDiscard(payload?.id)));
export const adminHandler = admin.getDefinitions();

// Sidebar lozenge for jira:issueContext (dynamic properties). Never throws: no status is better than an error.
export const issueContextStatus = async (payload) => {
  try {
    const issue = payload && payload.extension && payload.extension.issue;
    return await feat.issueStatus(issue && issue.id);
  } catch (e) {
    console.warn('status failed', e && e.message);
    return {};
  }
};

// Rovo agent actions (some also exposed as MCP tools). Inputs are extracted by the model and may be missing or
// invented, so they are validated and never used for authorization; identity comes from the invocation context.
const optionalInput = (value) => value === null || (typeof value === 'string' && !value.trim()) ? undefined : value;
function optionalFlag(raw) {
  const value = optionalInput(raw);
  if (typeof value !== 'string') return value;
  const answer = value.trim().toLowerCase();
  if (answer === 'yes' || answer === 'true') return true;
  if (answer === 'no' || answer === 'false') return false;
  return value;
}
function acceptedOutageInput(raw) {
  const value = optionalFlag(raw);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return value;
}
// Rovo says which work item is open beside the chat. A question that names no work is about that one.
const openItem = (payload) => payload.context?.jira?.issueKey;
const workKey = (payload) => optionalInput(payload.issueKey)
  ?? (optionalInput(payload.configurationItems) === undefined ? openItem(payload) : undefined);
const workInputs = (payload) => ({
  cis: optionalInput(payload.configurationItems), durationMinutes: payload.durationMinutes,
  rolling: optionalFlag(payload.rolling), batchSize: optionalInput(payload.batchSize),
});
// Identity comes only from the invocation context Forge provides, never from the payload the model filled in.
const accountOf = (payload, context) => (context && context.principal && context.principal.accountId) || null;
const actionText = (fn) => async (payload, context) => {
  try { return svc.boundedText(await fn(payload || {}, context)); }
  catch (e) {
    console.error('action error', e && e.message);
    return svc.boundedText(`Last Path could not do that: ${(e && e.message) || 'unexpected error'}`.replace(/[\r\n]+/g, ' '));
  }
};
export const actListCollisions = toolAction('list-collisions', (payload, _, report) => svc.collisionsText(optionalInput(payload.scope), report,
  { includeNotes: optionalFlag(payload.includeNotes) === true }));
export const actExplainChange = toolAction('explain-change', (payload, _, report) => {
  const key = issueKeyFrom(payload.issueKey || openItem(payload));
  if (!key) return 'Tell me which work item (for example KAN-12) you want explained.';
  return svc.changeText(key, report);
});
export const actProposeReslot = toolAction('propose-reslot', (payload, context, report) =>
  svc.proposeText({ accountId: accountOf(payload, context) }, report, optionalInput(payload.scope)));
export const actApplyReslot = actionText(async (payload, context) => {
  const accountId = accountOf(payload, context);
  const planId = String(optionalInput(payload.planId) || await store.latestPlanId(accountId) || '').trim();
  if (!/^plan-[a-z0-9]+$/.test(planId)) return 'There is no recent plan of yours to apply. Propose safe times first, then confirm the moves.';
  return svc.applyText({ accountId }, planId, payload.moveIds, payload.confirmedMoves);
});
export const actSetChangeWindow = actionText((payload, context) => {
  const key = typeof payload.key === 'string' && issueKeyFrom(payload.key);
  if (!key) return 'Give one Jira work item key, for example ITC-5.';
  return feat.setChangeWindowText({ accountId: accountOf(payload, context) }, { key, start: payload.start,
    end: optionalInput(payload.end), confirmedWindow: optionalInput(payload.confirmedWindow) });
});
function windowInputs(payload) {
  const rawKey = workKey(payload);
  return { ...workInputs(payload), issueKey: rawKey === undefined ? undefined : issueKeyFrom(rawKey), start: optionalInput(payload.start) };
}
export const actCheckWindow = toolAction('check-window', (payload, _, report) => {
  const input = windowInputs(payload);
  return input.issueKey === null ? 'Give one visible Jira work item key, for example ITC-1.' : feat.checkWindowText(input, report);
});
export const actDeploymentGate = toolAction('deployment-gate', (payload, _, report) => {
  const input = windowInputs(payload);
  return input.issueKey === null ? 'Give one visible Jira work item key, for example ITC-1.'
    : feat.deploymentGateText({ ...input, acceptPlannedOutage: acceptedOutageInput(payload.acceptPlannedOutage) }, report);
});
export const actFindItems = toolAction('find-items', (payload, _, report) => feat.findItemsText(optionalInput(payload.query), report));
export const actDraftServiceMap = toolAction('draft-service-map', (payload, context, report) =>
  draftServiceMap(accountOf(payload, context), { map: payload.map, source: optionalInput(payload.source) }, report));
export const actLookBack = toolAction('look-back', async (payload, _, report) =>
  lookBackText(await lookBack({ days: optionalInput(payload.days) }, { useSaved: true }), report));
export const actSuggestSafeStart = toolAction('suggest-safe-start', (payload, _, report) => {
  const rawKey = workKey(payload);
  const issueKey = typeof rawKey === 'string' && issueKeyFrom(rawKey);
  if (rawKey !== undefined && !issueKey) return 'Give one visible Jira work item key, for example ITC-1.';
  return feat.suggestSafeStartText({ ...workInputs(payload), issueKey, start: optionalInput(payload.earliestStart),
    acceptPlannedOutage: acceptedOutageInput(payload.acceptPlannedOutage) }, report);
});
export const actMapHealth = toolAction('map-health', (payload, _, report) => feat.mapHealthText(optionalInput(payload.service), report));
export const actWhatIfMove = toolAction('what-if-move', (payload, _, report) => {
  const key = issueKeyFrom(payload.issueKey || openItem(payload));
  if (!key) return 'Tell me which work item (for example KAN-12) to try at another time, and the new start.';
  return feat.whatIfMoveText({ issueKey: key, newStart: payload.newStart }, report);
});
export const actCabPack = actionText((payload, context) =>
  feat.cabPackText({ accountId: accountOf(payload, context) }, optionalInput(payload.window)));
