// Thin wrappers over the Jira Cloud REST API, called as the app.
import api, { route } from '@forge/api';

async function call(path, options = {}) {
  const res = await api.asApp().requestJira(path, {
    ...options,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  if (!res.ok) {
    const msg = body && body.errorMessages ? body.errorMessages.join('; ') : JSON.stringify(body);
    throw new Error(`Jira ${res.status}: ${msg}`.slice(0, 500));
  }
  return body;
}

export async function listProjects() {
  const body = await call(route`/rest/api/3/project/search?maxResults=50&orderBy=name`);
  return (body.values || []).map((p) => ({ key: p.key, name: p.name, type: p.projectTypeKey }));
}

// Standard (non sub-task) issue types of the project, best first: a JSM "Change" type if the project has one,
// then Task, Story and the rest. Names are compared untranslated so a site in another language still matches.
export async function issueTypeCandidates(projectKey) {
  const body = await call(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  const types = (body.issueTypes || body.values || []).filter((t) => !t.subtask);
  if (!types.length) throw new Error(`No usable issue type in project ${projectKey}`);
  const nameOf = (t) => String(t.untranslatedName || t.name || '');
  const prefer = ['Change', '[System] Change', 'Task', 'Story'];
  const ranked = [];
  for (const n of prefer) for (const t of types) if (nameOf(t) === n && !ranked.includes(t)) ranked.push(t);
  for (const t of types) if (!ranked.includes(t)) ranked.push(t);
  return ranked;
}

const adfText = (paragraphs) => ({
  type: 'doc',
  version: 1,
  content: paragraphs.map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })),
});

// Bulk-create issues (max 50 per call). Returns the created keys in input order.
export async function createIssues(projectKey, issueTypeId, items) {
  const body = await call(route`/rest/api/3/issue/bulk`, {
    method: 'POST',
    body: JSON.stringify({
      issueUpdates: items.map((it) => ({
        fields: {
          project: { key: projectKey },
          issuetype: { id: issueTypeId },
          summary: it.summary,
          description: adfText(it.description),
          labels: ['last-path-demo'],
        },
      })),
    }),
  });
  const keys = (body.issues || []).map((i) => i.key);
  if (body.errors && body.errors.length) {
    const err = new Error(`Bulk create errors: ${JSON.stringify(body.errors).slice(0, 400)}`);
    err.created = keys;
    throw err;
  }
  return keys;
}

export async function getIssueSummary(key) {
  const body = await call(route`/rest/api/3/issue/${key}?fields=summary`);
  return body && body.fields ? body.fields.summary : key;
}

export async function addComment(key, paragraphs) {
  await call(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: JSON.stringify({ body: adfText(paragraphs) }) });
}

// Mirror the planned window on the issue itself, so it travels with the work item (visible to other tools).
export async function setPlannedProperty(key, value) {
  await call(route`/rest/api/3/issue/${key}/properties/last-path`, { method: 'PUT', body: JSON.stringify(value) });
}
