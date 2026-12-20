// Function handlers referenced from manifest.yml.
import Resolver from '@forge/resolver';
import * as svc from './backend/service.js';
import { listProjects } from './backend/jira.js';

const wrap = (fn) => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    console.error('resolver error', e && e.message);
    return { ok: false, error: (e && e.message) || 'Unexpected error' };
  }
};

const issueKeyOf = (context) => context && context.extension && context.extension.issue && context.extension.issue.key;

// Resolver for the change board (global page) and the issue panel: read, plan and apply. No setup operations here.
const ui = new Resolver();
ui.define('board', wrap(() => svc.board()));
ui.define('issueView', wrap(({ context }) => svc.issueView(issueKeyOf(context))));
ui.define('saveChange', wrap(({ payload, context }) => svc.saveChange(issueKeyOf(context), payload)));
ui.define('removeChange', wrap(({ context }) => svc.removeChange(issueKeyOf(context))));
ui.define('propose', wrap(() => svc.propose()));
ui.define('apply', wrap(({ payload, context }) => svc.apply(payload.planId, context.accountId)));
export const uiHandler = ui.getDefinitions();

// Resolver for the admin page only (Jira shows admin pages to Jira admins only).
const admin = new Resolver();
admin.define('setup', wrap(() => svc.setup()));
admin.define('projects', wrap(() => listProjects()));
admin.define('seed', wrap(({ payload }) => svc.seed(payload)));
admin.define('reset', wrap(() => svc.resetDemo()));
admin.define('setGroupK', wrap(({ payload }) => svc.setGroupK(payload.groupId, payload.k)));
export const adminHandler = admin.getDefinitions();

// Rovo agent actions. Inputs may be missing or invented by the model, so each one validates what it gets.
const issueKeyFrom = (payload) => {
  const raw = (payload && (payload.issueKey || (payload.context && payload.context.jira && payload.context.jira.issueKey))) || '';
  const m = String(raw).toUpperCase().match(/[A-Z][A-Z0-9_]+-\d+/);
  return m ? m[0] : null;
};
const actionText = (fn) => async (payload) => {
  try { return await fn(payload); } catch (e) { console.error('action error', e && e.message); return `Last Path could not do that: ${(e && e.message) || 'unexpected error'}`; }
};
export const actListCollisions = actionText(() => svc.collisionsText());
export const actExplainChange = actionText((payload) => {
  const key = issueKeyFrom(payload);
  if (!key) return 'Tell me which work item (for example KAN-12) you want explained.';
  return svc.changeText(key);
});
export const actProposeReslot = actionText(() => svc.proposeText());
export const actApplyReslot = actionText((payload) => {
  const planId = payload && String(payload.planId || '').trim();
  if (!planId || !planId.startsWith('plan-')) return 'I need the plan id from propose-reslot (it starts with "plan-"), and the user must confirm first.';
  return svc.applyText(planId, payload.context && payload.context.accountId);
});
