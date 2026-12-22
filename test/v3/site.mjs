import test from 'node:test';
import assert from 'node:assert/strict';
import '../backend/register.mjs';

export const store = await import('../../src/backend/store.js');
export const svc = await import('../../src/backend/service.js');
export const handlers = await import('../../src/index.js');
export const features = await import('../../src/backend/features.js');
const { membersOf } = await import('../../src/backend/confirmedFacts.js');
export const { default: api } = await import('@forge/api');
export const { __jira: jira, __kvs: memory } = globalThis;
export const minute = 60000;
export const day = 1440 * minute;
export const now = Date.UTC(2027, 0, 4, 12);
export const start = Date.UTC(2027, 0, 5, 2);
export const time = (ms) => new Date(ms).toISOString();
export const context = { accountId: 'admin' };
export const destinations = (moves) => moves.map((m) => `${m.key} → ${m.toLabel}`).join('; ');
// Replay the CAB Prep evaluation week with the Jira date fields enabled by default.
export async function evaluationDemo(advance, native = true) {
  advance(Date.UTC(2026, 11, 21, 12) - Date.now());
  jira.projects.ITC = { ...jira.projects.OPS, key: 'ITC', id: '2' };
  jira.users.admin.perms.ITC = [...jira.users.admin.perms.OPS];
  if (native) jira.createFields = fields.map((field) => ({ ...field, fieldId: field.id }));
  await svc.seed({ projectKey: 'ITC', tz: 'America/Bogota', confirmReplace: true });
  const settings = await store.getSettings();
  assert.equal(settings.demoSource, native);
  return jira.issues.get(settings.demoRefs.D05);
}
export const subject = (i) => ({ ...context, issueId: i.id, issueKey: i.key });
export const from = 'customfield_101';
export const to = 'customfield_102';
export const ci = 'customfield_103';
export const schema = (kind, type) => ({ type, custom: 'com.atlassian.jira.plugin.system.customfieldtypes:' + kind });
export const fields = [
  { id: from, name: 'Planned start', schema: schema('datetime', 'datetime') },
  { id: to, name: 'Planned end', schema: schema('datetime', 'datetime') },
  { id: ci, name: 'Affected hardware', schema: schema('textfield', 'string') },
  { id: 'labels', name: 'Labels', schema: { type: 'array', items: 'string' } },
  { id: 'components', name: 'Components', schema: { type: 'array', items: 'component' } },
  { id: 'customfield_104', name: 'Nodes', schema: schema('multiselect', 'array') },
  { id: 'customfield_105', name: 'Node', schema: schema('select', 'option') },
];
export const config = {
  mode: 'jira', jql: 'labels = last-path ORDER BY created DESC',
  startField: { id: from, name: 'Planned start' }, endField: { id: to, name: 'Planned end' },
  ciField: { id: ci, name: 'Affected hardware', kind: 'text' }, ciPrefix: '',
};
export const map = {
  cis: [{ id: 'a', name: 'East server' }, { id: 'b', name: 'West server' }, { id: 'c', name: 'Backup' }],
  groups: [{ id: 'pair', name: 'Pair', k: 1, of: ['ci:a', 'ci:b'] }],
  services: [{ id: 'shop', name: 'Shop', structure: 'grp:pair', costPerHour: 600 }],
};
export const payload = { date: '2027-01-05', time: '04:00', durationMin: 45, cis: ['b'] };
export const searches = () => jira.log.filter((r) => r.path === '/rest/api/3/search/jql');
export const edits = () => jira.log.filter((r) => r.method === 'PUT' && /\/issue\/\d+$/.test(r.path));
export const stored = (i) => memory.get('chg:' + i.id);
export function item(value = 'a', at = start, length = 60) {
  const i = jira.createIssue('OPS', 'Change ' + jira.nextId, ['last-path']);
  i.fields = { [ci]: value, [from]: time(at), [to]: time(at + length * minute),
    status: { name: 'Peer review / change manager approval' }, issuetype: { name: 'Change' } };
  return i;
}
export async function enable(options = config) {
  const r = await svc.sourceSave(options);
  assert.ok(r.ok, r.error);
  return r.sync;
}
export async function confirmGroup(groupId, k, n) {
  const group = (await store.getTopology()).groups.find((g) => g.id === groupId);
  assert.ok(group);
  return svc.confirmFact({ groupId, k, n, members: membersOf(group), confirmed: true });
}
export function site(name, fn) {
  test(name, async (t) => {
    memory.clear();
    jira.issues.clear();
    Object.assign(jira, {
      counters: {}, user: 'admin', asUserFails: false, bulkFails: false, log: [],
      users: { admin: { admin: true, perms: { OPS: ['CREATE_ISSUES', 'BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADD_COMMENTS', 'DELETE_ISSUES'] } } },
      projects: { OPS: { key: 'OPS', id: '1', name: 'Operations', projectTypeKey: 'service_desk' } },
      fields: structuredClone(fields), types: [{ name: 'Change', id: '7' }],
    });
    t.after(() => {
      for (const k of ['fields', 'types', 'createFields', 'pageSize', 'searchError']) delete jira[k];
    });
    let clock = now;
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'setTimeout', (f, delay, ...args) => setImmediate(f, ...args));
    await store.commitMap(map, { tz: 'UTC' }, [{ id: 'night', name: 'Night', type: 'maintenance',
      start: start - 120 * minute, end: start + 300 * minute }]);
    await fn(t, (delta) => { clock += delta; });
  });
}
