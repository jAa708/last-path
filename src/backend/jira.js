// Thin wrappers over the Jira Cloud REST API. Reads that depend on who is looking and permission checks run as the
// user (asUser); writes the app makes on the user's behalf run as the app (asApp) only after a permission check.
import api, { route } from '@forge/api';

// Turn any Jira error body into one readable sentence.
function readable(status, body) {
  if (!body || typeof body !== 'object') return `Jira answered ${status}${body ? `: ${String(body).slice(0, 200)}` : ''}`;
  const parts = [];
  if (Array.isArray(body.errorMessages)) parts.push(...body.errorMessages);
  if (body.errors && !Array.isArray(body.errors)) parts.push(...Object.entries(body.errors).map(([f, m]) => `${f}: ${m}`));
  if (Array.isArray(body.errors)) {
    for (const e of body.errors.slice(0, 3)) {
      const el = e.elementErrors || {};
      if (Array.isArray(el.errorMessages)) parts.push(...el.errorMessages);
      if (el.errors) parts.push(...Object.entries(el.errors).map(([f, m]) => `${f}: ${m}`));
    }
  }
  const uniq = [...new Set(parts.filter(Boolean))];
  return uniq.length ? uniq.join('; ').slice(0, 400) : `Jira answered ${status}`;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function send(who, path, options = {}) {
  const call = () => who.requestJira(path, {
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  let res = await call();
  if (res.status === 429) {
    // Rate limited: wait as asked (at most 2 seconds, to stay inside the invocation time) and try once more.
    const after = Number(res.headers && res.headers.get ? res.headers.get('Retry-After') : NaN);
    await sleep(Math.min(2000, Number.isFinite(after) ? after * 1000 : 1000));
    res = await call();
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  if (!res.ok) {
    const err = new Error(readable(res.status, body));
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}
const asApp = (path, options) => send(api.asApp(), path, options);
const asUser = (path, options) => send(api.asUser(), path, options);

// ---------- permissions (as the calling user) ----------
export async function myPermissions(keys, { issueId, projectKey } = {}) {
  const perms = keys.join(',');
  let path;
  if (issueId) path = route`/rest/api/3/mypermissions?permissions=${perms}&issueId=${issueId}`;
  else if (projectKey) path = route`/rest/api/3/mypermissions?permissions=${perms}&projectKey=${projectKey}`;
  else path = route`/rest/api/3/mypermissions?permissions=${perms}`;
  const body = await asUser(path);
  const out = {};
  for (const k of keys) out[k] = !!(body && body.permissions && body.permissions[k] && body.permissions[k].havePermission);
  return out;
}
export async function isJiraAdmin() {
  const p = await myPermissions(['ADMINISTER']);
  return p.ADMINISTER;
}

// ---------- projects and issue types ----------
export async function listProjects() {
  const out = [];
  for (let startAt = 0; startAt < 500; startAt += 50) {
    // eslint-disable-next-line no-await-in-loop
    const body = await asUser(route`/rest/api/3/project/search?maxResults=50&startAt=${startAt}&orderBy=name&action=create`);
    for (const p of body.values || []) {
      if (['software', 'service_desk', 'business'].includes(p.projectTypeKey)) out.push({ id: p.id, key: p.key, name: p.name, type: p.projectTypeKey });
    }
    if (body.isLast || !(body.values || []).length) break;
  }
  return out;
}

// Standard (non sub-task) issue types of the project, best first: a JSM "Change" type if the project has one,
// then Task, Story and the rest. Names are compared untranslated so a site in another language still matches.
export async function issueTypeCandidates(projectKey) {
  const body = await asApp(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=200`);
  const types = (body.issueTypes || body.values || []).filter((t) => !t.subtask);
  if (!types.length) throw new Error(`Project ${projectKey} has no issue type the demo can use.`);
  const nameOf = (t) => String(t.untranslatedName || t.name || '');
  const prefer = ['Change', '[System] Change', 'Task', 'Story'];
  const ranked = [];
  for (const n of prefer) for (const t of types) if (nameOf(t) === n && !ranked.includes(t)) ranked.push(t);
  for (const t of types) if (!ranked.includes(t)) ranked.push(t);
  return ranked;
}

const adfDoc = (paragraphs) => ({
  type: 'doc',
  version: 1,
  content: paragraphs.map((p) => ({
    type: 'paragraph',
    content: (Array.isArray(p) ? p : [p]).map((part) => (typeof part === 'string' ? { type: 'text', text: part } : part)),
  })),
});
export const mention = (accountId) => ({ type: 'mention', attrs: { id: accountId } });

// Bulk-create issues (max 50 per call). Returns [{ id, key }] in input order.
export async function createIssues(projectKey, issueTypeId, items, { withLabels = true } = {}) {
  const body = await asApp(route`/rest/api/3/issue/bulk`, {
    method: 'POST',
    body: JSON.stringify({
      issueUpdates: items.map((it) => ({
        fields: {
          project: { key: projectKey },
          issuetype: { id: issueTypeId },
          summary: it.summary,
          ...(withLabels ? { description: adfDoc(it.description), labels: ['last-path-demo'] } : {}),
        },
      })),
    }),
  });
  const created = (body.issues || []).map((i) => ({ id: String(i.id), key: i.key }));
  if (body.errors && body.errors.length) {
    const err = new Error(readable(400, body));
    err.created = created;
    throw err;
  }
  return created;
}

async function searchJql(who, jql, fields = ['summary', 'labels']) {
  const out = [];
  let nextPageToken;
  for (let page = 0; page < 10; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const body = await send(who, route`/rest/api/3/search/jql`, {
      method: 'POST',
      body: JSON.stringify({ jql, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) }),
    });
    for (const i of body.issues || []) out.push({ id: String(i.id), key: i.key, summary: i.fields && i.fields.summary, labels: (i.fields && i.fields.labels) || [] });
    nextPageToken = body.nextPageToken;
    if (!nextPageToken || body.isLast) break;
  }
  return out;
}

// The subset of issue ids the current user can see, with key, summary, project and whether an issue security level
// restricts it. Bulk fetch returns the visible ones and lists the others as errors, so one deleted or hidden work
// item never makes the whole check fail (a JQL `id in (...)` query would).
export async function visibleIssues(ids, { asUserIdentity = true } = {}) {
  const map = {};
  const clean = [...new Set(ids.map(String).filter((x) => /^\d+$/.test(x)))];
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    // eslint-disable-next-line no-await-in-loop
    const body = await send(asUserIdentity ? api.asUser() : api.asApp(), route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      body: JSON.stringify({ issueIdsOrKeys: chunk, fields: ['summary', 'project', 'security'] }),
    });
    for (const it of (body && body.issues) || []) {
      const f = it.fields || {};
      map[String(it.id)] = { id: String(it.id), key: it.key, summary: f.summary, projectKey: f.project && f.project.key, restricted: Boolean(f.security) };
    }
  }
  return map;
}

export async function getIssueBasics(idOrKey, { asUserIdentity = false } = {}) {
  const body = await (asUserIdentity ? asUser : asApp)(route`/rest/api/3/issue/${idOrKey}?fields=summary`);
  return { id: String(body.id), key: body.key, summary: body.fields ? body.fields.summary : body.key };
}

// Comments are internal in Jira Service Management (never sent to customers); the property is ignored elsewhere.
export async function addComment(idOrKey, paragraphs) {
  await asApp(route`/rest/api/3/issue/${idOrKey}/comment`, {
    method: 'POST',
    body: JSON.stringify({ body: adfDoc(paragraphs), properties: [{ key: 'sd.public.comment', value: { internal: true } }] }),
  });
}

// Mirror the planned window on the issue itself, so it travels with the work item (visible to other tools).
export async function setPlannedProperty(idOrKey, value) {
  await asApp(route`/rest/api/3/issue/${idOrKey}/properties/last-path`, { method: 'PUT', body: JSON.stringify(value) });
}
export async function deletePlannedProperty(idOrKey) {
  try { await asApp(route`/rest/api/3/issue/${idOrKey}/properties/last-path`, { method: 'DELETE' }); } catch (e) { if (e.status !== 404) throw e; }
}

// Create one work item with a rich (ADF) description. Returns { id, key }.
export async function createIssueAdf(projectKey, issueTypeId, summary, adf) {
  const body = await asApp(route`/rest/api/3/issue`, {
    method: 'POST',
    body: JSON.stringify({ fields: { project: { key: projectKey }, issuetype: { id: issueTypeId }, summary, description: adf, labels: ['last-path-cab-pack'] } }),
  });
  return { id: String(body.id), key: body.key };
}

export async function linkIssues(fromKey, toKey) {
  await asApp(route`/rest/api/3/issueLink`, {
    method: 'POST',
    body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { key: fromKey }, outwardIssue: { key: toKey } }),
  });
}

// Deleting runs as the user: Jira then applies the user's own delete permission and issue security.
export async function deleteIssue(idOrKey) {
  try { await asUser(route`/rest/api/3/issue/${idOrKey}`, { method: 'DELETE' }); } catch (e) { if (e.status !== 404) throw e; }
}
