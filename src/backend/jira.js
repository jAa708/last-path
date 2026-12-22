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
export async function send(who, path, options = {}, deadline = Date.now() + 3500, expectedStatus) {
  // Bound both the request and the body read. A transport can ignore abort, and Jira can still
  // commit a write after our timeout. Only the caller can reconcile such an outcome. In particular,
  // keep retry decisions outside the race so that late responses never launch another request.
  const call = async () => {
    checkDeadline(deadline);
    const controller = new AbortController();
    const late = () => Object.assign(new Error('Jira did not confirm the request in time.'), { ambiguous: true });
    const read = async () => {
      const { replayOn429, ...sent } = options;
      const res = await who.requestJira(path, {
        ...sent, signal: controller.signal,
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
    // A delayed issue edit would reuse stale preflight fields and pins.
    // Give the caller a definite refusal instead of replaying that PUT.
    if (options.replayOn429 === false || (expectedStatus != null && options.method === 'PUT' && !options.replayOn429) || Date.now() + delay + 250 >= deadline) {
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
  for (const k of keys) out[k] = body.permissions[k]?.havePermission === true;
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
export async function listProjects({ browse = false, deadline = Date.now() + 20_000 } = {}) {
  const action = browse ? 'browse' : 'create';
  const projects = await pages((startAt) => asUser(route`/rest/api/3/project/search?maxResults=50&startAt=${startAt}&orderBy=name&action=${action}`, {}, deadline), 'values');
  return projects.filter((p) => ['software', 'service_desk', 'business'].includes(p.projectTypeKey))
    .map((p) => ({ id: p.id, key: p.key, name: p.name, type: p.projectTypeKey }));
}

// Setup may connect a query that spans several projects. Ask Jira for
// their workflows as the administrator viewing the form. On a large site
// use Jira's visible workflow status catalogue to avoid a request per project.
export async function workflowStatuses(projects, deadline = Date.now() + 3500) {
  if (projects.length > 5) return asUser(route`/rest/api/3/status`, {}, deadline);
  const workflows = await Promise.all(projects.map(({ key }) => asUser(route`/rest/api/3/project/${key}/statuses`, {}, deadline)));
  return workflows.flatMap((types) => types.flatMap((type) => type.statuses));
}

// Standard (non sub-task) issue types of the project, best first: a JSM "Change" type if the project has one,
// then Task, Story and the rest. Names are compared untranslated so a site in another language still matches.
export async function issueTypeCandidates(projectKey, { cab = false, deadline, asUserIdentity = false } = {}) {
  const read = asUserIdentity ? asUser : asApp;
  const all = await pages((startAt) => read(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=100&startAt=${startAt}`, {}, deadline), 'issueTypes');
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
    nextPageToken = searchToken(body);
    if (nextPageToken && pagesSeen.has(nextPageToken)) throw new Error('Jira could not finish looking up demo work items.');
    pagesSeen.add(nextPageToken);
  } while (nextPageToken);
  return out;
}

// A workflow can use a localised status name. Prefer the stable category
// key, then its id. A partial read must not erase an earlier observation.
export function openStatus(status) {
  const category = status?.statusCategory;
  if (category?.key) return !/^done$/i.test(category.key);
  if (category?.id != null) return String(category.id) !== '3';
  if (category?.name) return !/^done$/i.test(category.name);
  const name = status?.name || status;
  if (/^implementing$/i.test(name)) return true;
  if (/^done$/i.test(name)) return false;
}

// The subset of issue ids the current user can see, with key, summary, project and whether an issue security level
// restricts it. Bulk fetch returns the visible ones and lists the others as errors, so one deleted or hidden work
// item never makes the whole check fail (a JQL `id in (...)` query would).
export async function visibleIssues(ids, { asUserIdentity = true, deadline, idsOnly = false, owners = false, itemField, workOnly = false } = {}) {
  const map = {};
  const fields = idsOnly ? ['id'] : workOnly ? ['labels', 'status'] : ['summary', 'project', 'security', 'labels', 'updated', 'status'];
  if (itemField) fields.push(...['summary', itemField].filter((field) => !fields.includes(field)));
  // Only the caller's read of the moved issues needs these two fields.
  if (owners && asUserIdentity) fields.push('assignee', 'reporter');
  const clean = [...new Set(ids.map(String).filter((x) => /^(?:[A-Z][A-Z0-9_]*-)?\d+$/i.test(x)))];
  for (let i = 0; i < clean.length; i += 100) {
    const chunk = clean.slice(i, i + 100);
    // eslint-disable-next-line no-await-in-loop
    const body = await send(asUserIdentity ? api.asUser() : api.asApp(), route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      body: JSON.stringify({ issueIdsOrKeys: chunk, fields }),
    }, deadline);
    if (!Array.isArray(body?.issues)) throw new Error('Jira could not confirm which work items are visible.');
    for (const it of body.issues) {
      const f = it.fields || {};
      // Only an explicit null confirms that names and links can appear in a shared artifact.
      map[String(it.id)] = { id: String(it.id), key: it.key, summary: f.summary, projectKey: f.project && f.project.key,
        ...(!idsOnly && { jiraOpen: openStatus(f.status) }),
        ...(owners && asUserIdentity ? { ownerIds: [f.assignee?.accountId, f.reporter?.accountId] } : {}),
        ...(itemField && { itemFieldValue: f[itemField] }),
        restricted: f.security !== null, labels: f.labels || [], labelsKnown: Array.isArray(f.labels), updated: f.updated };
    }
  }
  return map;
}

export function issueKeyFrom(raw) {
  if (typeof raw !== 'string') return null;
  const input = raw.trim();
  const key = /^[A-Z][A-Z0-9_]*-\d+$/i;
  if (key.test(input)) return input.toUpperCase();
  try {
    const url = new URL(input);
    const linked = url.pathname.match(/^\/browse\/([^/]+)\/?$/i)?.[1];
    return /^https?:$/.test(url.protocol) && linked && key.test(linked) ? linked.toUpperCase() : null;
  } catch {
    return null;
  }
}

export async function getIssueBasics(idOrKey, { asUserIdentity = false, deadline } = {}) {
  const body = await (asUserIdentity ? asUser : asApp)(route`/rest/api/3/issue/${idOrKey}?fields=summary,labels,updated,status`, {}, deadline);
  return { id: String(body.id), key: body.key, summary: body.fields?.summary || body.key,
    jiraOpen: openStatus(body.fields?.status),
    labels: body.fields?.labels || [], labelsKnown: Array.isArray(body.fields?.labels), updated: body.fields?.updated };
}

// JQL is administrator-supplied and sent in a JSON body. The source and
// keep-in-place searches are site rules, always evaluated as the app.
// Only recorded demo items can use app edits.
export const allFields = (deadline) => asApp(route`/rest/api/3/field`, {}, deadline);
export const allIssueTypes = () => asApp(route`/rest/api/3/issuetype`);
const assetExpand = (id) => [id + '.cmdb.label', id + '.cmdb.objectKey'];

// Jira may return properties in the object, nested under cmdb, or flat.
// Treat a missing property as unknown, even when the wrapper is present.
export function assetAttributes(obj, field) {
  let conflict = false;
  const attr = (key) => {
    const values = [obj?.[key], obj?.cmdb?.[key], obj?.['cmdb.' + key], obj?.[field + '.cmdb.' + key]]
      .map((v) => String(v ?? '').trim()).filter(Boolean);
    if (values.some((value) => value !== values[0])) conflict = true;
    return values[0] || '';
  };
  const label = attr('label');
  const key = attr('objectKey');
  const number = attr('objectId');
  const identity = number && assetIdentity(obj, number);
  return { label, key, number, identity, conflict: conflict || !!(number && !identity) };
}

// Never replace issue membership, dates or a different object. The two
// representations can differ (a workspace-qualified id may be omitted).
// Conflicting workspaces, ids or duplicate matches give no evidence.
function assetIdentity(obj, number) {
  const id = String(obj.id ?? '');
  const qualified = id.endsWith(':' + number) ? id.slice(0, -number.length - 1) : '';
  if (id && !qualified && id !== number) return;
  if (qualified && obj.workspaceId && String(obj.workspaceId) !== qualified) return;
  return JSON.stringify([String(obj.workspaceId || qualified), number]);
}

async function expandAssets(issues, field, read, deadline) {
  if (!field) return;
  const incomplete = (obj) => {
    const { number, label, key, conflict } = assetAttributes(obj, field);
    return !conflict && number && (!label || !key);
  };
  const needs = issues.filter((i) => [].concat(i.fields[field] ?? []).some(incomplete));
  if (!needs.length) return;
  const page = await read(route`/rest/api/3/issue/bulkfetch`, { method: 'POST', body: JSON.stringify({
    issueIdsOrKeys: needs.map((i) => String(i.id)), fields: [field], expand: assetExpand(field),
  }) }, deadline).catch((e) => {
    // A bulk error may quote issue fields. It is not a JQL diagnostic.
    throw Object.assign(new Error('Jira could not read the Assets field. Try again.'), {
      deferred: e.deferred, ambiguous: e.ambiguous,
    });
  });
  for (const issue of needs) {
    const rows = Array.isArray(page?.issues) ? page.issues.filter((i) => String(i?.id) === String(issue.id)) : [];
    const values = rows.length === 1 ? [].concat(rows[0].fields?.[field] ?? []) : [];
    // Index once per issue. A fleet patch can name hundreds of objects.
    const matches = new Map();
    for (const obj of values) {
      const attrs = assetAttributes(obj, field);
      if (attrs.identity) matches.set(attrs.identity, matches.has(attrs.identity) ? null : attrs);
    }
    issue.fields[field] = [].concat(issue.fields[field]).map((obj) => {
      if (!incomplete(obj)) return obj;
      const a = assetAttributes(obj, field);
      const b = matches.get(a.identity);
      // A partial 200 must not silently authorize a suffix match.
      if (!b || b.conflict || (a.label && b.label && a.label !== b.label) || (a.key && b.key && a.key !== b.key)) {
        return { ...obj, unverifiedAsset: true };
      }
      return { ...obj, label: a.label || b.label, objectKey: a.key || b.key };
    });
  }
}

// Only an explicit boolean true without a continuation proves that a
// search is complete. In particular the string "false" is truthy in JS.
function searchToken({ isLast, nextPageToken }) {
  if (isLast === true && nextPageToken == null) return null;
  if ((isLast === false || isLast === undefined) && typeof nextPageToken === 'string' &&
      nextPageToken.trim() && nextPageToken.length <= 16000) return nextPageToken;
  throw new Error('Jira returned an incomplete search page. Try syncing again.');
}

export async function searchIssues(jql, fields, nextPageToken, deadline, { asUserIdentity = false, asset, reconcileIssues } = {}) {
  const page = await (asUserIdentity ? asUser : asApp)(route`/rest/api/3/search/jql`, {
    method: 'POST', body: JSON.stringify({ jql, fields, maxResults: 100, nextPageToken, reconcileIssues,
      ...(asset ? { expand: assetExpand(asset).join(',') } : {}) }),
  }, deadline);
  if (!Array.isArray(page?.issues) ||
      page.issues.some((i) => !/^\d+$/.test(i?.id) || !i.key || !i.fields)) {
    throw new Error('Jira returned an incomplete search page. Try syncing again.');
  }
  const token = searchToken(page);
  await expandAssets(page.issues, asset, asUserIdentity ? asUser : asApp, deadline);
  return { issues: page.issues, token };
}

// Ignore only an unquoted ORDER BY when wrapping a saved predicate.
export function predicateOf(jql) {
  const order = /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|\border\s+by\b/gi;
  for (const match of jql.matchAll(order)) {
    if (/^order/i.test(match[0])) return jql.slice(0, match.index).trim();
  }
  return jql;
}

// Leave the administrator's editable JQL intact. Apply issue security
// to the entire predicate, including all branches of an OR.
export function sourceJql({ jql, excludeRestricted }) {
  if (!excludeRestricted) return jql;
  const query = jql.trim();
  const predicate = predicateOf(query);
  if (!predicate) throw new Error('Enter a change search before ORDER BY.');
  const sort = query.slice(predicate.length).trim();
  return '(' + predicate + ') AND level IS EMPTY' + (sort ? ' ' + sort : '');
}

export const pinWarning = 'The keep-in-place search failed. Showing the last saved pins.';
export const pinFailure = 'Jira could not confirm the keep-in-place search. Ask a Jira administrator to check Last Path setup.';

// Restrict the optional search to known ids. A partial page or transport
// error is never evidence that the caller may move an issue. The site
// administrator's rule cannot vary with a caller's filters or permissions.
export async function pinMatches(jql, ids, deadline) {
  const found = new Set();
  if (!jql) return found;
  const predicate = predicateOf(jql);
  if (!predicate.trim() || ids.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new Error(pinFailure);
  // The keep-in-place predicate can depend on any Jira field, including
  // fields absent from our local rows. Ask enhanced search to reconcile
  // these issues against recent writes on every page, including manual
  // rows. Never fall back to an ordinary index read on rejection.
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const reconcileIssues = chunk.map(Number);
    const selector = chunk.length === 1 ? 'id = ' + chunk[0] : 'id in (' + chunk.join(',') + ')';
    const query = `${selector} AND (${predicate})`;
    const seen = new Set();
    let token;
    do {
      const page = await searchIssues(query, ['summary'], token, deadline, { reconcileIssues })
        .catch((e) => { throw Object.assign(new Error(pinFailure), { deferred: e.deferred, ambiguous: e.ambiguous }); });
      for (const issue of page.issues) {
        if (!chunk.includes(String(issue.id))) throw new Error(pinFailure);
        found.add(String(issue.id));
      }
      token = page.token;
      if (token && (typeof token !== 'string' || seen.has(token) || seen.size >= chunk.length)) throw new Error(pinFailure);
      seen.add(token);
    } while (token);
  }
  return found;
}

export async function issueFields(id, fields, deadline, asAppIdentity = false, asset) {
  const path = asset ? route`/rest/api/3/issue/${id}?fields=${fields.join(',')}&expand=${assetExpand(asset).join(',')}`
    : route`/rest/api/3/issue/${id}?fields=${fields.join(',')}`;
  const issue = await (asAppIdentity ? asApp : asUser)(path, {}, deadline);
  if (String(issue?.id) !== String(id) || !issue.key || !issue.fields) throw new Error('Jira did not return the requested work item.');
  await expandAssets([issue], asset, asAppIdentity ? asApp : asUser, deadline);
  return issue;
}

// Query the issues themselves, not JQL. A large schedule needs up to ten
// bulk requests rather than a separate request for every work item.
// Only the internal Apply guard consumes these app-wide field values.
export async function trackedIssues(ids, fields, deadline, asset) {
  if (ids.length <= 5) return Promise.all(ids.map((id) => issueFields(id, fields, deadline, true, asset)));
  const body = await asApp(route`/rest/api/3/issue/bulkfetch`, {
    method: 'POST', body: JSON.stringify({ issueIdsOrKeys: ids, fields, ...(asset ? { expand: assetExpand(asset) } : {}) }),
  }, deadline);
  const missing = new Set(ids);
  if (!Array.isArray(body?.issues) || body.issues.some((i) => !i?.fields || !i.key || !missing.delete(String(i.id))) ||
      missing.size || body.issueErrors?.length) throw new Error('Jira could not confirm all tracked changes.');
  await expandAssets(body.issues, asset, asApp, deadline);
  return body.issues;
}
export const editFields = (id, deadline) => asUser(route`/rest/api/3/issue/${id}/editmeta`, {}, deadline);
// Jira's add operation preserves labels that someone else just added.
// On a Jira-sourced move it travels in the same guarded PUT as the dates.
export const MOVED = 'last-path-moved';
const moveLabel = { labels: [{ add: MOVED }] };
// The event filter recognises app writes. Also mark edits made as the
// caller, where Jira may otherwise present only the user's account.
export const historyMetadata = { type: 'last-path:edit' };
export async function updateFields(id, fields, deadline, demo = false, labels = []) {
  const body = JSON.stringify({ fields, historyMetadata, ...(labels.length ? { update: { labels } } : {}) });
  await send(demo ? api.asApp() : api.asUser(), route`/rest/api/3/issue/${id}`, { method: 'PUT', body, replayOn429: demo }, deadline, 204);
}

// A manual window only exists in KVS. After its transaction commits, ask
// Jira for the updated issue in the label response and check that receipt.
export async function markManualMove(id, deadline) {
  const permission = await myPermissions(['BROWSE_PROJECTS', 'EDIT_ISSUES'], { issueId: id, deadline });
  if (!permission.BROWSE_PROJECTS || !permission.EDIT_ISSUES) return false;
  try {
    const issue = await send(api.asUser(), route`/rest/api/3/issue/${id}?returnIssue=true`, {
      method: 'PUT', body: JSON.stringify({ update: moveLabel, historyMetadata }),
    }, deadline, 200);
    if (String(issue?.id) === id && Array.isArray(issue.fields?.labels)) return issue.fields.labels.includes(MOVED);
  } catch (e) {
    if (!uncertainWrite(e)) return false;
  }
  // A missing response can hide a successful edit. Check once as the same
  // user. Neither an unreadable issue nor a timeout authorizes a second PUT.
  const fresh = await getIssueBasics(id, { asUserIdentity: true, deadline });
  return fresh.id === id && fresh.labelsKnown && fresh.labels.includes(MOVED);
}

// Comments are internal in Jira Service Management (never sent to customers); the property is ignored elsewhere.
export async function addComment(idOrKey, paragraphs, deadline) {
  await asApp(route`/rest/api/3/issue/${idOrKey}/comment`, {
    method: 'POST',
    body: JSON.stringify({ body: adfDoc(paragraphs), properties: [{ key: 'sd.public.comment', value: { internal: true } }] }),
  }, deadline);
}

// Resolve the site's canonical base URL inside Jira. Neither user text nor
// a work item field can supply the destination of a shared comment link.
export const siteUrl = async (deadline) => (await asApp(route`/rest/api/3/serverInfo`, {}, deadline))?.baseUrl;

// Use an unguessable receipt to recover the id of a POST whose response
// was lost. A miss could also mean the comment is not visible yet. Never
// infer from that miss that it is safe to post a second comment.
const workflowKey = 'last-path-check';
export async function findWorkflowComment(id, token, deadline) {
  for (let start = 0; start < 1000;) {
    const page = await asApp(route`/rest/api/3/issue/${id}/comment?expand=properties&orderBy=-created&startAt=${start}&maxResults=100`, {}, deadline);
    const rows = page?.comments;
    if (!rows?.length) return;
    const found = rows.find((c) => c.properties?.some((p) => p.key === workflowKey && p.value?.token === token));
    if (found) return found.id;
    start += rows.length;
    if (start >= page.total) return;
  }
}

export async function putWorkflowComment(id, commentId, paragraphs, token, deadline) {
  const path = commentId ? route`/rest/api/3/issue/${id}/comment/${commentId}` : route`/rest/api/3/issue/${id}/comment`;
  const body = JSON.stringify({ body: adfDoc(paragraphs), properties: [
    { key: 'sd.public.comment', value: { internal: true } }, { key: workflowKey, value: { token } },
  ] });
  const saved = await asApp(path, { method: commentId ? 'PUT' : 'POST', body, replayOn429: false }, deadline);
  if (!/^\d+$/.test(saved?.id) || (commentId && String(saved.id) !== String(commentId))) {
    throw Object.assign(new Error('Missing Jira comment receipt.'), { ambiguous: true });
  }
  return String(saved.id);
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
export async function createIssueAdf(projectKey, issueTypeId, summary, adf, deadline, projectId) {
  const body = await asApp(route`/rest/api/3/issue`, {
    method: 'POST',
    body: JSON.stringify({ fields: { project: projectId ? { id: projectId } : { key: projectKey }, issuetype: { id: issueTypeId }, summary, description: adf, labels: ['last-path-cab-pack'] } }),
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

// The caller must still be able to see and unlink both endpoints.
export async function unlinkCabChange(linkId, deadline) {
  await send(api.asUser(), route`/rest/api/3/issueLink/${linkId}`, { method: 'DELETE', replayOn429: false }, deadline, 204);
}

// Deleting runs as the user: Jira then applies the user's own delete permission and issue security.
export async function deleteIssue(idOrKey, deadline) {
  // Accepted or partial responses do not establish that this particular issue is gone.
  await send(api.asUser(), route`/rest/api/3/issue/${idOrKey}`, { method: 'DELETE' }, deadline, 204);
}
