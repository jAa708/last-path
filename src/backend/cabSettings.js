// The CAB destination is a site preference. Keep it separate from schedule
// revisions, demo backups and plan locks. Only explicit "automatic" clears it.
import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import * as jira from './jira.js';
import { requireAdmin } from './service.js';
import { withClaim } from './store.js';

const KEY = 'cab:destination';
const read = async () => (await kvs.get(KEY)) ?? { automatic: true, version: '' };
const badType = 'The chosen CAB work type is unavailable. Choose a work type in Last Path setup.';

// A project key may be renamed or reused. Bind to the ID from Jira, and
// refuse a different key before sharing names or linking work items.
async function projectFor(projectId, deadline, expectedKey) {
  const project = (await jira.listProjects({ deadline })).find((p) => String(p.id) === projectId);
  if (!project?.key || (expectedKey && project.key !== expectedKey)) {
    throw new Error('The chosen CAB project is unavailable or you cannot create work items there. Check Last Path setup.');
  }
  const permission = await jira.myPermissions(['BROWSE_PROJECTS', 'CREATE_ISSUES', 'LINK_ISSUES'], {
    projectKey: project.key, deadline,
  });
  if (!permission.BROWSE_PROJECTS || !permission.CREATE_ISSUES) {
    throw new Error('You need permission to browse the chosen CAB project and create work items there.');
  }
  return { projectId, projectKey: project.key, linkPermission: permission.LINK_ISSUES };
}

// Creation runs as the app after checking the caller. Offer only types
// Jira lists for both, and check again for the actual creator of each pack.
async function options(projectKey, deadline) {
  const [user, app] = await Promise.all([true, false].map((asUserIdentity) =>
    jira.issueTypeCandidates(projectKey, { cab: true, asUserIdentity, deadline })));
  const allowed = new Set(app.map((t) => String(t.id)));
  const types = user.filter((t) => allowed.has(String(t.id)))
    .map((t) => ({ id: String(t.id), name: String(t.name || t.id) }));
  if (!types.length) throw new Error(badType);
  return types;
}

export async function cabDestination() {
  await requireAdmin();
  return read();
}

export async function cabTypes({ projectId }) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  const { projectKey } = await projectFor(projectId, deadline);
  return options(projectKey, deadline);
}

export async function saveCabDestination({ previous, automatic, projectId, typeId }) {
  const deadline = Date.now() + 20_000;
  await requireAdmin();
  const next = { automatic: automatic === true, version: randomUUID() };
  if (!next.automatic) {
    const { projectKey } = await projectFor(projectId, deadline);
    const type = (await options(projectKey, deadline)).find((t) => t.id === typeId);
    if (!type) throw new Error(badType);
    Object.assign(next, { projectId, projectKey, typeId, typeName: type.name });
  }
  return withClaim('cab:settings-save', async () => {
    if ((await read()).version !== previous) {
      throw new Error('The CAB destination changed. Reload Last Path setup before saving.');
    }
    await kvs.set(KEY, next);
    return next;
  });
}

// Invoked internally by both board and Rovo. No destination from their
// payloads can override the administrator's selection.
export async function configuredCab(deadline) {
  const choice = await read();
  if (choice.automatic === true) return null;
  try {
    const project = await projectFor(choice.projectId, deadline, choice.projectKey);
    const type = (await options(project.projectKey, deadline)).find((t) => t.id === choice.typeId);
    if (!type) throw new Error(badType);
    return { ...project, type };
  } catch (e) {
    throw new Error(`Could not use the configured CAB destination. ${e.message}`);
  }
}

// Remember a recent write across Jira's indexing delay. The version also
// invalidates deferred link jobs when a newer pack replaces their contents.
export const recentPack = (period) => kvs.get('cab:recent:' + period);
export const rememberPack = (period, data) => kvs.set('cab:recent:' + period, data, { ttl: { value: 1, unit: 'DAYS' } });

// A pack may be open after its recent-write record and link jobs expire.
export const generatedCabBlocks = (id) => kvs.get('cab:blocks:' + id);
export const rememberCabBlocks = (id, blocks) => kvs.set('cab:blocks:' + id, blocks);

// Earlier releases wrote the dates into the title, followed by a preparation
// timestamp. Search all open packs in this project, newest first. Use the app
// for discovery only. A hidden or uneditable match must not cause another
// creation or disclose its key. Recheck the actual issue as the caller.
export async function openCabPack(projectKey, projectId, heading, recent, deadline) {
  if (!/^[A-Z][A-Z0-9_]*$/i.test(projectKey)) throw new Error('Invalid CAB project key.');
  const jql = `project = "${projectKey}" AND labels = "last-path-cab-pack" AND statusCategory != Done ORDER BY created DESC, key DESC`;
  const prefix = heading + ' (prepared ';
  const matches = (f) => f.summary?.startsWith(prefix) && f.labels?.includes('last-path-cab-pack') &&
    /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} UTC(?:[+-]\d{2}:\d{2})?\)$/.test(f.summary.slice(prefix.length));
  const reconcileIssues = recent?.id ? [Number(recent.id)] : undefined;
  const readOpen = async (id) => {
    const issue = await jira.issueFields(id,
      ['project', 'summary', 'labels', 'status', 'issuetype', 'issuelinks'], deadline).catch(() => {
      throw new Error('Could not open the CAB pack for this period. Check your Jira access and try again.');
    });
    const f = issue.fields;
    if (f.project?.key !== projectKey || (projectId && String(f.project.id) !== projectId) || !matches(f)) {
      throw new Error('The CAB pack changed. Check Jira and try again.');
    }
    const status = f.status?.statusCategory?.key;
    if (status === 'done') return null;
    if (!['new', 'indeterminate'].includes(status)) throw new Error('Jira could not confirm whether the CAB pack is open.');
    return issue;
  };
  const seen = new Set();
  let checkedRecent = false;
  let token;
  do {
    const page = await jira.searchIssues(jql, ['summary', 'labels'], token, deadline, { reconcileIssues }).catch(() => {
      throw new Error('Jira could not check for an open CAB pack. Try again before creating one.');
    });
    for (const candidate of page.issues) {
      if (!Array.isArray(candidate.fields.labels) || typeof candidate.fields.summary !== 'string') {
        throw new Error('Jira returned incomplete CAB pack details.');
      }
      if (!matches(candidate.fields)) continue;
      if (candidate.id === recent?.id) checkedRecent = true;
      const issue = await readOpen(candidate.id);
      if (issue) return issue;
    }
    token = page.token;
    if (token && seen.has(token)) throw new Error('Jira could not finish looking up open CAB packs.');
    seen.add(token);
  } while (token);
  // A fresh creation may not yet appear in search. Confirm its current
  // identity and status directly before allowing a second creation.
  if (recent?.id && !checkedRecent) {
    const found = await jira.getIssueBasics(recent.id, { asUserIdentity: false, deadline }).catch((e) => {
      if (e.status === 404) return null;
      throw new Error('Could not verify the last CAB pack. Check Jira and try again.');
    });
    if (found && matches(found)) return readOpen(recent.id);
  }
  return null;
}
