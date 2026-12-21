// Thin wrappers over the Jira Cloud REST API. Reads that depend on who is looking and permission checks run as the
// user (asUser); writes the app makes on the user's behalf run as the app (asApp) only after a permission check.
import api, { route } from '@forge/api';
import { setTimeout as startTimer, clearTimeout as stopTimer } from 'node:timers';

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
// A missing transport receipt differs from a refusal or a request deferred before dispatch.
export const uncertainWrite = (e) => !!(e.ambiguous || (!e.status && !e.deferred) || e.status >= 500 || e.status === 408);
// Long-running callers share an absolute deadline across requests. Short calls get a
// small local retry allowance. Never shorten Jira's requested delay to fit either.
function checkDeadline(deadline) {
  if (Date.now() + 250 >= deadline) {
    throw Object.assign(new Error('Jira needs more time. Please try again later.'), { deferred: true });
  }
}
async function send(who, path, options = {}, deadline = Date.now() + 3500, expectedStatus) {
  // Bound both the request and the body read. A transport can ignore abort, and Jira can still
  // commit a write after our timeout. Only the caller can reconcile such an outcome. In particular,
  // keep retry decisions outside the race so that late responses never launch another request.
  const call = async () => {
    checkDeadline(deadline);
    const controller = new AbortController();
    const late = () => Object.assign(new Error('Jira did not confirm the request in time.'), { ambiguous: true });
    const read = async () => {
      const res = await who.requestJira(path, {
        ...options, signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
      if (controller.signal.aborted || Date.now() >= deadline) throw late();
      const text = await res.text();
      if (Date.now() >= deadline) throw late();
      return { res, text };
    };
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = startTimer(() => { reject(late()); controller.abort(); }, deadline - Date.now());
    });
    try { return await Promise.race([read(), timeout]); } finally { stopTimer(timer); }
  };
  let { res, text } = await call();
  if (res.status === 429) {
    const header = res.headers?.get?.('Retry-After');
    const seconds = String(header ?? '').trim();
    const delay = /^\d+(?:\.\d+)?$/.test(seconds) ? Math.ceil(Number(seconds) * 1000) : 1000;
    if (Date.now() + delay + 250 >= deadline) {
      throw Object.assign(new Error(`Jira rate limit reached. Try again in ${Math.ceil(delay / 1000)} s.`), { status: 429, deferred: true });
    }
    await sleep(delay);
    ({ res, text } = await call());
  }
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  if (!res.ok) {
    const err = new Error(readable(res.status, body));
    err.status = res.status;
    err.body = body;
    throw err;
  }
  if (expectedStatus != null && res.status !== expectedStatus) {
    throw Object.assign(new Error('Jira did not return the expected confirmation.'), { ambiguous: true });
  }
  return body;
}
const asApp = (path, options, deadline) => send(api.asApp(), path, options, deadline);
const asUser = (path, options, deadline) => send(api.asUser(), path, options, deadline);

// ---------- permissions (as the calling user) ----------
export async function myPermissions(keys, { issueId, projectKey, deadline } = {}) {
  const perms = keys.join(',');
  let path;
  if (issueId) path = route`/rest/api/3/mypermissions?permissions=${perms}&issueId=${issueId}`;
  else if (projectKey) path = route`/rest/api/3/mypermissions?permissions=${perms}&projectKey=${projectKey}`;
  else path = route`/rest/api/3/mypermissions?permissions=${perms}`;
  const body = await asUser(path, {}, deadline);
  if (!body?.permissions) throw new Error('Jira returned no permission details.');
  const out = {};
  for (const k of keys) out[k] = !!(body && body.permissions && body.permissions[k] && body.permissions[k].havePermission);
  return out;
}
// Omit accountId so Jira checks the logged-in user. Keep issue-level
// conditions and the previous maximum request size on larger schedules.
export async function editableIssueIds(ids) {
  const issues = [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!issues.length) return new Set();
  if (issues.length > 250) {
    const allowed = new Set();
    for (let i = 0; i < issues.length; i += 250) {
      for (const id of await editableIssueIds(issues.slice(i, i + 250))) allowed.add(id);
    }
    return allowed;
  }
  const body = await asUser(route`/rest/api/3/permissions/check`, {
    method: 'POST', body: JSON.stringify({ projectPermissions: [{ issues, permissions: ['EDIT_ISSUES'] }] }),
  });
  if (!Array.isArray(body?.projectPermissions)) throw new Error('Jira returned no issue permission details.');
  const grants = body.projectPermissions.filter((p) => p.permission === 'EDIT_ISSUES');
  return new Set(grants.flatMap((p) => p.issues || []).map(String));
}
export async function isJiraAdmin(deadline) {
  const p = await myPermissions(['ADMINISTER'], { deadline });
  return p.ADMINISTER;
}

// ---------- projects and issue types ----------
// Some Jira sites clamp maxResults below the requested size. Advance by what
// came back, not a fixed page size. Never present a partial list as complete.
async function pages(fetchPage, key) {
  const out = [];
  while (true) {
    const body = await fetchPage(out.length);
    const values = body?.[key] ?? body?.values;
    if (!Array.isArray(values) || (body.startAt != null && body.startAt !== out.length)) throw new Error('Jira returned an invalid page of results.');
    out.push(...values);
    if (body.isLast === true || (body.isLast == null && !body.nextPage && (body.total == null || out.length >= body.total))) return out;
    if (!values.length) throw new Error('Jira returned an incomplete page of results. Please retry.');
  }
}
export async function listProjects({ browse = false } = {}) {
  const deadline = Date.now() + 20_000;
  const action = browse ? 'browse' : 'create';
  const projects = await pages((startAt) => asUser(route`/rest/api/3/project/search?maxResults=50&startAt=${startAt}&orderBy=name&action=${action}`, {}, deadline), 'values');
  return projects.filter((p) => ['software', 'service_desk', 'business'].includes(p.projectTypeKey))
    .map((p) => ({ id: p.id, key: p.key, name: p.name, type: p.projectTypeKey }));
}

// Standard (non sub-task) issue types of the project, best first: a JSM "Change" type if the project has one,
// then Task, Story and the rest. Names are compared untranslated so a site in another language still matches.
export async function issueTypeCandidates(projectKey, { cab = false, deadline } = {}) {
  const all = await pages((startAt) => asApp(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=100&startAt=${startAt}`, {}, deadline), 'issueTypes');
  const types = all.filter((t) => !t.subtask && t.id);
  if (!types.length) throw new Error(`Project ${projectKey} has no issue type Last Path can use.`);
  const nameOf = (t) => String(t.untranslatedName || t.name || '');
  const prefer = cab ? ['Task', 'Story'] : ['Change', '[System] Change', 'Task', 'Story'];
  const ranked = [];
  for (const n of prefer) for (const t of types) if (nameOf(t) === n && !ranked.includes(t)) ranked.push(t);
  for (const t of types) if (!ranked.includes(t)) ranked.push(t);
  return ranked;
}

export async function createFields(projectKey, typeId, deadline) {
  return pages(async (startAt) => {
    const body = await asApp(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${typeId}?maxResults=100&startAt=${startAt}`, {}, deadline);
    // If field metadata is unavailable for an advertised type, let Jira
    // validate the actual create request and handle its field-specific errors.
    return body && !body.fields && !body.values ? { fields: [] } : body;
  }, 'fields');
}

export async function cabFieldBlockers(projectKey, typeId, deadline) {
  const fields = await createFields(projectKey, typeId, deadline);
  if (!fields.length) return [];
  const provided = ['project', 'issuetype', 'summary', 'description', 'labels'];
  const idOf = (f) => f.fieldId || f.key;
  const writable = (f) => !Array.isArray(f.operations) || f.operations.includes('set');
  const absent = ['summary', 'description', 'labels'].filter((id) => !fields.some((f) => idOf(f) === id && writable(f)));
  const required = fields.filter((f) => f.required && !f.hasDefaultValue && !provided.includes(idOf(f)));
  return [...absent.map((id) => `${id} unavailable`), ...required.map((f) => `${f.name || idOf(f)} (${idOf(f)}) required`)];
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
export async function createIssues(projectKey, issueTypeId, items, { withLabels = true, operationId, deadline } = {}) {
  const body = await asApp(route`/rest/api/3/issue/bulk`, {
    method: 'POST',
    body: JSON.stringify({
      issueUpdates: items.map((it) => ({
        ...(operationId ? { properties: [{ key: 'last-path', value: { operationId, ref: it.ref } }] } : {}),
        fields: {
          project: { key: projectKey },
          issuetype: { id: issueTypeId },
          summary: it.summary,
          ...(withLabels ? { description: adfDoc(it.description), labels: ['last-path-demo'] } : {}),
          ...it.mappedFields,
        },
      })),
    }),
  }, deadline).catch((e) => {
    // Some responses describe individual positions even on a validation error. Inspect them before
    // assuming every input was refused and trying another issue type.
    if ([400, 422].includes(e.status) && (Array.isArray(e.body?.issues) || Array.isArray(e.body?.errors))) return e.body;
    throw e;
  });
  const incomplete = () => Object.assign(new Error('Jira returned an incomplete bulk creation result. Check the demo before retrying.'), { ambiguous: true });
  if (!Array.isArray(body?.issues ?? []) || !Array.isArray(body?.errors ?? [])) throw incomplete();
  const created = (body?.issues || []).map((i) => ({ id: String(i?.id), key: i?.key }));
  const errors = body?.errors || [];
  const failed = new Set(errors.map((e) => e?.failedElementNumber));
  if (failed.size !== errors.length || [...failed].some((n) => !Number.isInteger(n) || n < 0 || n >= items.length) ||
    created.some((i) => !/^\d+$/.test(i.id) || !i.key) || new Set(created.map((i) => i.id)).size !== created.length ||
    created.length + failed.size !== items.length) {
    throw incomplete();
  }
  if (errors.length) {
    // Jira returns the successful issues compacted. Match them to the original
    // submitted positions, skipping every failed element, including index zero.
    const positions = items.map((_, i) => i).filter((i) => !failed.has(i));
    throw Object.assign(new Error(readable(400, body)), {
      status: 400, created: created.map((item, i) => ({ ...item, index: positions[i] })),
    });
  }
  return created;
}

// Recovery for an interrupted seed, including a lost successful Jira response.
// A shared label alone cannot identify this operation or the original demo slot.
export async function findSeeded(projectKey, operationId, deadline = Date.now() + 12_000) {
  if (!operationId || !/^[A-Z][A-Z0-9_]{1,19}$/.test(projectKey)) throw new Error('Invalid demo lookup.');
  const jql = `project = "${projectKey}" AND labels = last-path-demo`;
  const out = [];
  const pagesSeen = new Set();
  let nextPageToken;
  do {
    const body = await asApp(route`/rest/api/3/search/jql`, {
      method: 'POST',
      body: JSON.stringify({ jql, fields: ['summary', 'labels'], properties: ['last-path'], maxResults: 100, nextPageToken }),
    }, deadline);
    if (!Array.isArray(body?.issues)) throw new Error('Jira returned an invalid demo search result.');
    for (const i of body.issues) {
      const marker = i.properties?.['last-path'];
      if (marker?.operationId === operationId && marker.ref) out.push({ ref: marker.ref, id: String(i.id), key: i.key, summary: i.fields?.summary });
    }
    if (body.isLast) break;
    if (!body.nextPageToken || pagesSeen.has(body.nextPageToken)) throw new Error('Jira could not finish looking up demo work items.');
    pagesSeen.add(body.nextPageToken);
    nextPageToken = body.nextPageToken;
  } while (nextPageToken);
  return out;
}

// The subset of issue ids the current user can see, with key, summary, project and whether an issue security level
// restricts it. Bulk fetch returns the visible ones and lists the others as errors, so one deleted or hidden work
// item never makes the whole check fail (a JQL `id in (...)` query would).
export async function visibleIssues(ids, { asUserIdentity = true, deadline, idsOnly = false } = {}) {
  const map = {};
  const clean = [...new Set(ids.map(String).filter((x) => /^(?:[A-Z][A-Z0-9_]*-)?\d+$/i.test(x)))];
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    // eslint-disable-next-line no-await-in-loop
    const body = await send(asUserIdentity ? api.asUser() : api.asApp(), route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      body: JSON.stringify({ issueIdsOrKeys: chunk, fields: idsOnly ? ['id'] : ['summary', 'project', 'security', 'labels'] }),
    }, deadline);
    if (!Array.isArray(body?.issues)) throw new Error('Jira could not confirm which work items are visible.');
    for (const it of body.issues) {
      const f = it.fields || {};
      // Only an explicit null confirms that names and links can appear in a shared artifact.
      map[String(it.id)] = { id: String(it.id), key: it.key, summary: f.summary, projectKey: f.project && f.project.key,
        restricted: f.security !== null, labels: f.labels || [], labelsKnown: Array.isArray(f.labels) };
    }
  }
  return map;
}

export async function getIssueBasics(idOrKey, { asUserIdentity = false, deadline } = {}) {
  const body = await (asUserIdentity ? asUser : asApp)(route`/rest/api/3/issue/${idOrKey}?fields=summary,labels`, {}, deadline);
  return { id: String(body.id), key: body.key, summary: body.fields?.summary || body.key,
    labels: body.fields?.labels || [], labelsKnown: Array.isArray(body.fields?.labels) };
}

// JQL is administrator-supplied and sent in a JSON body. Only the source
// reader and discovery use the app identity. Only recorded demo items can use app edits.
export const allFields = () => asApp(route`/rest/api/3/field`);
export const allIssueTypes = () => asApp(route`/rest/api/3/issuetype`);
export async function searchIssues(jql, fields, nextPageToken, deadline) {
  const page = await asApp(route`/rest/api/3/search/jql`, {
    method: 'POST', body: JSON.stringify({ jql, fields, maxResults: 100, nextPageToken }),
  }, deadline);
  if (!Array.isArray(page?.issues) || (page.isLast !== true && !page.nextPageToken) ||
      page.issues.some((i) => !/^\d+$/.test(i?.id) || !i.key || !i.fields)) {
    throw new Error('Jira returned an incomplete search page. Try syncing again.');
  }
  return { issues: page.issues, token: page.isLast ? null : page.nextPageToken };
}

export async function issueFields(id, fields, deadline, demo = false) {
  const issue = await (demo ? asApp : asUser)(route`/rest/api/3/issue/${id}?fields=${fields.join(',')}`, {}, deadline);
  if (String(issue?.id) !== String(id) || !issue.key || !issue.fields) throw new Error('Jira did not return the requested work item.');
  return issue;
}
export const editFields = (id, deadline) => asUser(route`/rest/api/3/issue/${id}/editmeta`, {}, deadline);
export async function updateFields(id, fields, deadline, demo = false) {
  await send(demo ? api.asApp() : api.asUser(), route`/rest/api/3/issue/${id}`, { method: 'PUT', body: JSON.stringify({ fields }) }, deadline, 204);
}

// Comments are internal in Jira Service Management (never sent to customers); the property is ignored elsewhere.
export async function addComment(idOrKey, paragraphs, deadline) {
  await asApp(route`/rest/api/3/issue/${idOrKey}/comment`, {
    method: 'POST',
    body: JSON.stringify({ body: adfDoc(paragraphs), properties: [{ key: 'sd.public.comment', value: { internal: true } }] }),
  }, deadline);
}

// Mirror the planned window on the issue itself, so it travels with the work item (visible to other tools).
export async function setPlannedProperty(idOrKey, value, deadline) {
  await asApp(route`/rest/api/3/issue/${idOrKey}/properties/last-path`, { method: 'PUT', body: JSON.stringify(value) }, deadline);
}
export async function deletePlannedProperty(idOrKey, deadline) {
  try { await asApp(route`/rest/api/3/issue/${idOrKey}/properties/last-path`, { method: 'DELETE' }, deadline); } catch (e) {
    // Jira also returns 404 for hidden issues. Only a readable issue confirms
    // the property itself was absent, allowing its cleanup marker to go away.
    if (e.status !== 404) throw e;
    await asApp(route`/rest/api/3/issue/${idOrKey}?fields=summary`, {}, deadline);
  }
}

// Create one work item with a rich (ADF) description. Returns { id, key }.
export async function createIssueAdf(projectKey, issueTypeId, summary, adf, deadline) {
  const body = await asApp(route`/rest/api/3/issue`, {
    method: 'POST',
    body: JSON.stringify({ fields: { project: { key: projectKey }, issuetype: { id: issueTypeId }, summary, description: adf, labels: ['last-path-cab-pack'] } }),
  }, deadline);
  if (!body?.id || !body?.key) throw new Error('Jira did not return a work item key. Check the project before trying again.');
  return { id: String(body.id), key: body.key };
}

export async function linkIssues(fromKey, toKey, deadline) {
  await asApp(route`/rest/api/3/issueLink`, {
    method: 'POST',
    body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { key: fromKey }, outwardIssue: { key: toKey } }),
  }, deadline);
}

// Deleting runs as the user: Jira then applies the user's own delete permission and issue security.
export async function deleteIssue(idOrKey, deadline) {
  // Accepted or partial responses do not establish that this particular issue is gone.
  await send(api.asUser(), route`/rest/api/3/issue/${idOrKey}`, { method: 'DELETE' }, deadline, 204);
}
