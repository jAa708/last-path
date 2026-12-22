// Stub of @forge/api with a fake Jira for the offline security harness.
// asApp sees everything. asUser sees only projects where J.user has BROWSE_PROJECTS.
// JQL `id in (...)`: strictNonexistent -> 400 if an id does not exist (reported by Jira users);
// strictHidden -> 400 if an id exists but the searcher cannot see it (inferred, not confirmed).
const J = {
  user: null,
  asUserFails: false,
  strictNonexistent: true,
  strictHidden: false,
  users: {},
  projects: {},
  issues: new Map(),
  nextId: 10000,
  counters: {},
  log: [],
};
globalThis.__jira = J;
export const getAppContext = () => ({ environmentAri: { environmentId: 'offline-env' } });

J.createIssue = (project, summary, labels = [], description = null) => {
  const id = String(J.nextId++);
  J.counters[project] = (J.counters[project] || 0) + 1;
  const issue = { id, key: `${project}-${J.counters[project]}`, project, summary, labels, description, props: {}, comments: [], links: [], fields: {} };
  J.issues.set(id, issue);
  return issue;
};
const find = (idOrKey) => J.issues.get(String(idOrKey)) || [...J.issues.values()].find((i) => i.key === idOrKey) || null;
const perms = (who, project) => (who === 'app' ? new Set(['BROWSE_PROJECTS', 'EDIT_ISSUES', 'CREATE_ISSUES', 'DELETE_ISSUES', 'LINK_ISSUES', 'ADD_COMMENTS']) : new Set(((J.users[who] || {}).perms || {})[project] || []));
// An issue with a security level is visible only to users listed in issue.securityUsers (and to the app).
const canSee = (who, issue) => perms(who, issue.project).has('BROWSE_PROJECTS') && (!issue.security || who === 'app' || (issue.securityUsers || []).includes(who));

const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body == null ? '' : JSON.stringify(body)) });
const err = (status, msg) => resp(status, { errorMessages: [msg] });
const issueData = (i, fields, expansions = []) => {
  const values = { ...i.fields, summary: i.summary, labels: i.labels, description: i.description };
  if (i.labels.includes('last-path-cab-pack')) {
    values.project = { key: i.project, id: J.projects[i.project]?.id };
    values.status ??= { name: 'Open', statusCategory: { key: 'new' } };
    values.issuelinks ??= [];
  }
  // Optional offline Assets catalogue, independent of the stored bare
  // references. Only return the properties requested for this field.
  if (i.assetCatalogue) for (const path of expansions) {
    const match = /^(customfield_\d+)\.cmdb\.(objectKey|label)$/.exec(path);
    if (!match || !Array.isArray(values[match[1]])) continue;
    const [, field, property] = match;
    values[field] = values[field].map((object) => {
      const value = i.assetCatalogue[object?.id]?.[property];
      return value == null ? object : { ...object, cmdb: { ...object.cmdb, [property]: value } };
    });
  }
  return { id: i.id, key: i.key, fields: Object.fromEntries(fields.map((f) => [f, values[f] ?? null])) };
};

// Deliberately small JQL subset for offline checks. Reject unsupported
// predicates rather than treating every query as a match.
function historyPredicate(text, matchClause) {
  const value = text.trim();
  const operators = [];
  let depth = 0;
  let close;
  for (const match of value.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()]|\b(?:AND|OR)\b/gi)) {
    if (match[0] === '(') depth++;
    else if (match[0] === ')') {
      depth--;
      if (depth === 0) close ??= match.index;
    } else if (depth === 0 && /^(and|or)$/i.test(match[0])) operators.push(match);
  }
  if (value.startsWith('(') && close === value.length - 1) return historyPredicate(value.slice(1, -1), matchClause);
  const join = operators.some(([op]) => op.toUpperCase() === 'OR') ? 'OR' : 'AND';
  const breaks = operators.filter(([op]) => op.toUpperCase() === join);
  if (!breaks.length) return matchClause(value);
  let offset = 0;
  const branches = [];
  for (const match of breaks) {
    branches.push(historyPredicate(value.slice(offset, match.index), matchClause));
    offset = match.index + match[0].length;
  }
  branches.push(historyPredicate(value.slice(offset), matchClause));
  if (branches.some((test) => !test)) return null;
  return join === 'OR' ? (i) => branches.some((test) => test(i)) : (i) => branches.every((test) => test(i));
}

function search(who, body) {
  const failure = typeof J.searchError === 'function' ? J.searchError(body.jql) : J.searchError;
  if (failure) return err(400, failure);
  let predicate = body.jql.replace(/\s+ORDER BY .*$/i, '').trim();
  const one = predicate.match(/^id = (\d+) AND \((.*)\)$/s);
  const many = predicate.match(/^id in \(([\d,]+)\) AND \((.*)\)$/s);
  if (many) predicate = many[2];
  if (one) predicate = one[2];
  const unclassified = predicate.match(/^\((.*)\) AND level IS EMPTY$/is);
  if (unclassified) predicate = unclassified[1];
  const history = predicate.match(/^\(([\s\S]*)\) AND \(\(cf\[(\d+)\] >= "-(\d+)d" AND cf\[(\d+)\] <= now\(\)\) OR cf\[\2\] IS EMPTY OR cf\[\4\] IS EMPTY\)$/i);
  if (history) predicate = history[1];
  // The workflow suggestion is a single list of double-quoted Jira names.
  const list = predicate.match(/^status in \((.*)\)$/i);
  let statuses;
  if (list) {
    try { statuses = JSON.parse('[' + list[1] + ']'); } catch { return err(400, 'Invalid JQL'); }
    if (!statuses.length || statuses.some((s) => typeof s !== 'string')) return err(400, 'Invalid JQL');
  }
  const clause = (s) => s.trim().match(/^(project|labels|issuetype|statusCategory|status|key|id)\s*(!?=)\s*"?([\w: -]+)"?$/i);
  const matches = (i, [, key, op, value]) => {
    const actual = i[key] ?? i.fields[key]?.name ?? i.fields[key];
    return [].concat(actual).includes(value) === (op === '=');
  };
  const branches = statuses || history ? [] : predicate.split(/\s+OR\s+/i).map((branch) => branch.split(/\s+AND\s+/i).map(clause));
  const testHistory = history && historyPredicate(predicate, (text) => {
    const match = clause(text);
    return match && ((i) => matches(i, match));
  });
  if ((history && !testHistory) || branches.some((conditions) => !conditions.length || conditions.some((m) => !m))) return err(400, 'Invalid JQL');
  const dates = (i) => {
    const start = i.fields[`customfield_${history[2]}`];
    const end = i.fields[`customfield_${history[4]}`];
    // Return invalid nonempty dates so the application can count them.
    return !start || !end || !(Date.parse(start) < Date.now() - Number(history[3]) * 86_400_000 || Date.parse(end) > Date.now());
  };
  const hits = [...J.issues.values()].filter((i) => (!one || i.id === one[1]) && (!many || many[1].split(',').includes(i.id)) && canSee(who, i) &&
    (!unclassified || !i.security) && (history ? testHistory(i) && dates(i) : statuses ? statuses.includes(i.fields.status?.name)
      : branches.some((conditions) => conditions.every((condition) => matches(i, condition)))));
  if (/created DESC/i.test(body.jql)) hits.reverse();
  const offset = Number(body.nextPageToken || 0);
  const end = offset + Math.min(J.pageSize || 100, body.maxResults);
  const expand = typeof body.expand === 'string' ? body.expand.split(',') : [];
  return resp(200, { issues: hits.slice(offset, end).map((i) => issueData(i, body.fields, expand)),
    isLast: end >= hits.length, ...(end < hits.length ? { nextPageToken: String(end) } : {}) });
}

function handle(who, path, options = {}) {
  J.log.push({ who, method: options.method || 'GET', path });
  if (who !== 'app' && J.asUserFails) return err(401, 'User consent required');
  const url = new URL(path, 'http://jira.local');
  const p = url.pathname;
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body ? JSON.parse(options.body) : null;
  let m;

  if (p === '/rest/api/3/serverInfo') return resp(200, { baseUrl: 'https://example.atlassian.net' });
  if (p === '/rest/api/3/field') return resp(200, J.fields || [{ id: 'labels', name: 'Labels' }]);
  if (p === '/rest/api/3/issuetype') return resp(200, J.types || [{ id: '3', name: 'Task' }]);

  if (p === '/rest/api/3/mypermissions') {
    const keys = (url.searchParams.get('permissions') || '').split(',');
    const user = J.users[who] || {};
    let set = new Set();
    if (url.searchParams.get('issueId')) {
      const issue = find(url.searchParams.get('issueId'));
      if (!issue) return err(404, 'Issue does not exist or you do not have permission to see it.');
      set = canSee(who, issue) ? perms(who, issue.project) : new Set();
    } else if (url.searchParams.get('projectKey')) {
      set = perms(who, url.searchParams.get('projectKey'));
    } else if (user.admin) set = new Set(['ADMINISTER']);
    const out = {};
    for (const k of keys) out[k] = { key: k, havePermission: set.has(k) };
    return resp(200, { permissions: out });
  }
  if (p === '/rest/api/3/permissions/check' && method === 'POST') {
    const projectPermissions = body.projectPermissions.flatMap(({ issues, permissions }) => permissions.map((permission) => ({
      permission,
      issues: issues.filter((id) => {
        const issue = find(id);
        return issue && canSee(who, issue) && perms(who, issue.project).has(permission);
      }),
    })));
    return resp(200, { projectPermissions });
  }
  if (p === '/rest/api/3/project/search') {
    const permission = url.searchParams.get('action') === 'browse' ? 'BROWSE_PROJECTS' : 'CREATE_ISSUES';
    const values = Object.values(J.projects).filter((pr) => perms(who, pr.key).has(permission)).map((pr) => ({ id: pr.id, key: pr.key, name: pr.name, projectTypeKey: pr.projectTypeKey }));
    return resp(200, { values, isLast: true });
  }
  if ((m = p.match(/^\/rest\/api\/3\/project\/([^/]+)\/statuses$/))) {
    const project = J.projects[m[1]];
    if (!project || !perms(who, m[1]).has('BROWSE_PROJECTS')) return err(404, 'Unknown project');
    return resp(200, [{ name: 'Change', statuses: project.statuses || [] }]);
  }
  if (p === '/rest/api/3/status') {
    return resp(200, Object.values(J.projects).filter((pr) => perms(who, pr.key).has('BROWSE_PROJECTS'))
      .flatMap((pr) => pr.statuses || []));
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/))) {
    return resp(200, { issueTypes: J.types || [{ id: '3', name: 'Task', untranslatedName: 'Task', subtask: false }] });
  }
  if (/^\/rest\/api\/3\/issue\/createmeta\/[^/]+\/issuetypes\/[^/]+$/.test(p)) {
    if (J.createFields) return resp(200, { fields: J.createFields, total: J.createFields.length });
    return resp(200, { fields: [{ fieldId: 'summary', required: true }, { fieldId: 'description' }, { fieldId: 'labels' }], total: 3 });
  }
  if (p === '/rest/api/3/issue/bulk' && method === 'POST') {
    const issues = body.issueUpdates.map((u) => {
      const i = J.createIssue(u.fields.project.key, u.fields.summary, u.fields.labels || [], u.fields.description || null);
      i.fields = { ...u.fields };
      for (const prop of u.properties || []) i.props[prop.key] = prop.value;
      return { id: i.id, key: i.key };
    });
    return resp(201, { issues, errors: [] });
  }
  if (p === '/rest/api/3/issue' && method === 'POST') {
    const key = body.fields.project.key || Object.values(J.projects).find((pr) => String(pr.id) === body.fields.project.id)?.key;
    if (!key) return err(400, 'Unknown project');
    const i = J.createIssue(key, body.fields.summary, body.fields.labels || [], body.fields.description || null);
    i.fields.issuetype = body.fields.issuetype;
    return resp(201, { id: i.id, key: i.key });
  }
  if (p === '/rest/api/3/issue/bulkfetch' && method === 'POST') {
    if (J.bulkFails) return err(500, 'bulk fetch failed');
    const issues = [];
    const issueErrors = [];
    for (const id of body.issueIdsOrKeys) {
      const issue = find(id);
      if (issue && canSee(who, issue)) {
        const data = issueData(issue, body.fields, Array.isArray(body.expand) ? body.expand : []);
        if (body.fields.includes('project')) data.fields.project = { key: issue.project };
        if (body.fields.includes('security')) data.fields.security = issue.security ? { id: '1', name: 'Confidential' } : null;
        issues.push(data);
      }
      else issueErrors.push({ id, error: 'not found' });
    }
    return resp(200, { issues, issueErrors });
  }
  if (p === '/rest/api/3/issueLink' && method === 'POST') {
    const a = find(body.inwardIssue.key);
    const b = find(body.outwardIssue.key);
    if (a && b) {
      a.links.push(b.key);
      J.nextLinkId = (J.nextLinkId || 0) + 1;
      (a.fields.issuelinks ??= []).push({ id: String(J.nextLinkId),
        type: body.type, outwardIssue: { id: b.id, key: b.key } });
    }
    return resp(201, null);
  }
  if ((m = p.match(/^\/rest\/api\/3\/issueLink\/(\d+)$/)) && method === 'DELETE') {
    for (const a of J.issues.values()) {
      const links = a.fields.issuelinks || [];
      const link = links.find((l) => l.id === m[1]);
      if (!link || !canSee(who, a)) continue;
      if (!perms(who, a.project).has('LINK_ISSUES')) return err(403, 'Permission denied');
      a.links = a.links.filter((k) => k !== link.outwardIssue.key);
      a.fields.issuelinks = links.filter((l) => l !== link);
      return resp(204, null);
    }
    return err(404, 'Unknown link');
  }
  if (p === '/rest/api/3/search/jql' && method === 'POST') {
    const jql = body.jql;
    if ((m = jql.match(/^id in \(([\d,]+)\)$/))) {
      const ids = m[1].split(',');
      for (const id of ids) {
        const issue = J.issues.get(id);
        if ((!issue && J.strictNonexistent) || (issue && !canSee(who, issue) && J.strictHidden)) return err(400, `A value with ID '${id}' does not exist for the field 'id'.`);
      }
      const found = ids.map((id) => J.issues.get(id)).filter((i) => i && canSee(who, i));
      return resp(200, { issues: found.map((i) => ({ id: i.id, key: i.key, fields: { summary: i.summary, labels: i.labels } })), isLast: true });
    }
    if ((m = jql.match(/^project = "([^"]+)" AND labels = "?last-path-demo/))) {
      const found = [...J.issues.values()].filter((i) => i.project === m[1] && i.labels.includes('last-path-demo') && canSee(who, i));
      return resp(200, { issues: found.map((i) => ({ id: i.id, key: i.key, fields: { summary: i.summary, labels: i.labels }, properties: Object.fromEntries((body.properties || []).map((key) => [key, i.props[key]])) })), isLast: true });
    }
    return search(who, body);
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment\/(\d+)$/)) && method === 'PUT') {
    const issue = find(m[1]);
    if (!issue?.comments[m[2] - 1]) return err(404, 'no comment');
    issue.comments[m[2] - 1] = body;
    return resp(200, { id: m[2] });
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment$/)) && method === 'GET') {
    const issue = find(m[1]);
    if (!issue) return err(404, 'no issue');
    return resp(200, { total: issue.comments.length, comments: issue.comments.map((c, i) => ({ ...c, id: String(i + 1) })) });
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment$/)) && method === 'POST') {
    const issue = find(decodeURIComponent(m[1]));
    if (!issue) return err(404, 'no issue');
    issue.comments.push(body);
    return resp(201, { id: String(issue.comments.length) });
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/]+)$/))) {
    const issue = find(decodeURIComponent(m[1]));
    if (!issue || !canSee(who, issue)) return err(404, 'no issue');
    const k = decodeURIComponent(m[2]);
    if (method === 'PUT') { issue.props[k] = body; return resp(200, null); }
    if (method === 'DELETE') { if (!(k in issue.props)) return err(404, 'no property'); delete issue.props[k]; return resp(204, null); }
    if (!(k in issue.props)) return err(404, 'no property');
    return resp(200, { key: k, value: issue.props[k] });
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/editmeta$/))) {
    const issue = find(m[1]);
    if (!issue || !canSee(who, issue)) return err(404, 'no issue');
    return resp(200, { fields: issue.editFields || {} });
  }
  if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)$/))) {
    const issue = find(decodeURIComponent(m[1]));
    if (!issue || !canSee(who, issue)) return err(404, 'Issue does not exist or you do not have permission to see it.');
    if (method === 'DELETE') {
      if (!perms(who, issue.project).has('DELETE_ISSUES')) return err(403, 'You do not have permission to delete issues in this project.');
      J.issues.delete(issue.id); return resp(204, null);
    }
    if (method === 'PUT') {
      if (!perms(who, issue.project).has('EDIT_ISSUES')) return err(403, 'Cannot edit this issue');
      const absent = [...Object.keys(body.fields || {}), ...Object.keys(body.update || {})].find((f) => issue.blocked?.includes(f));
      if (absent) return resp(400, { errors: { [absent]: 'Field cannot be set. It is not on the appropriate screen.' } });
      for (const [id, value] of Object.entries(body.fields || {})) {
        if (issue.ignoreField === id) continue;
        const option = (v) => issue.editFields?.[id]?.allowedValues?.find((o) => o.id === v?.id) || v;
        if (id === 'labels') issue.labels = value;
        if (id === 'summary') issue.summary = value;
        if (id === 'description') issue.description = value;
        issue.fields[id] = Array.isArray(value) ? value.map(option) : option(value);
      }
      for (const { add, remove } of body.update?.labels || []) {
        if (add && !issue.labels.includes(add) && issue.ignoreField !== 'labels') issue.labels.push(add);
        if (remove && issue.ignoreField !== 'labels') issue.labels = issue.labels.filter((label) => label !== remove);
      }
      if (url.searchParams.get('returnIssue') === 'true') return resp(200, issueData(issue, ['labels']));
      return resp(204, null);
    }
    return resp(200, issueData(issue, (url.searchParams.get('fields') || 'summary,labels').split(','),
      (url.searchParams.get('expand') || '').split(',')));
  }
  return err(400, `fake jira: unsupported ${method} ${p}`);
}

export const route = (strings, ...vals) => strings.reduce((a, s, i) => a + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ''), '');
const api = {
  asUser: () => ({ requestJira: async (path, options) => handle(J.user, path, options) }),
  asApp: () => ({ requestJira: async (path, options) => handle('app', path, options) }),
};
export default api;
