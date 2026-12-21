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
