import assert from 'node:assert/strict';
import { site, item, jira, memory, store, map, config, from, to, minute, day, now, api } from '../v3/site.mjs';
const { kvs } = await import('@forge/kvs');
const { getLookBack, lookBack, startingSearch } = await import('../../src/backend/lookBack.js');

const prior = now - 10 * day;
const searches = () => jira.log.filter(({ path }) => path === '/rest/api/3/search/jql');
const setup = (source = {}, topology = map, bufferMin = 0) => store.commitMap(topology, { source: { ...config, ...source }, bufferMin, tz: 'UTC' });
const historyKeys = (result) => result.findings.flatMap((finding) => finding.changes.map((change) => change.key));

site('closed work is included in the suggestion, and the exact Jira search preserves OR and ORDER BY', async (t) => {
  const sourceJql = '(project = OPS OR project = TEST) AND statusCategory != Done ORDER BY created DESC';
  await setup({ jql: sourceJql });
  const closed = item('a', prior);
  closed.fields.statusCategory = 'Done';
  const expected = '(project = OPS OR project = TEST) ORDER BY created DESC';
  assert.equal((await getLookBack()).jql, expected);
  assert.equal((await store.getSettings()).source.jql, sourceJql);

  let query;
  const real = api.asUser.bind(api);
  t.mock.method(api, 'asUser', () => ({ requestJira: (path, options) => {
    if (String(path) === '/rest/api/3/search/jql') query = JSON.parse(options.body).jql;
    return real().requestJira(path, options);
  } }));
  const result = await lookBack();
  assert.equal(result.checked, 1);
  assert.equal(result.search, query);
  assert.match(query, /^\(\(project = OPS OR project = TEST\)\) AND /);
  assert.match(query, / ORDER BY created DESC$/);

  assert.equal(startingSearch('project = OPS AND statusCategory in ("To Do", "In Progress") AND resolution = Unresolved AND resolution IS EMPTY'), 'project = OPS');
  assert.equal(startingSearch('project = OPS AND statusCategory IN ("Done", "In Progress")'), 'project = OPS AND statusCategory IN ("Done", "In Progress")');
  assert.equal(startingSearch('summary ~ "statusCategory != Done ORDER BY resolution" AND resolution is EMPTY ORDER BY created ASC'),
    'summary ~ "statusCategory != Done ORDER BY resolution" ORDER BY created ASC');
  assert.equal(startingSearch('project = OPS OR statusCategory != Done AND project = OTHER'), 'project = OPS OR project = OTHER');
});

site('joint outage uses the same downtime verdict and leaves Jira and the schedule unchanged', async () => {
  await setup();
  const left = item('a', prior);
  const right = item('b', prior + 30 * minute);
  const before = structuredClone(memory);
  const issues = structuredClone(jira.issues);
  const result = await lookBack({ days: 30 });
  assert.deepEqual([result.read, result.checked, result.calendarWarnings, result.outages, result.outageMinutes, result.costAtRisk], [2, 2, 1, 1, 30, 300]);
  assert.equal(result.findings[0].services[0], 'Shop');
  assert.equal(result.findings[0].minutes, 30);
  assert.equal(result.findings[0].start, new Date(prior + 30 * minute).toISOString());
  assert.deepEqual(new Set(historyKeys(result)), new Set([left.key, right.key]));
  assert.equal(result.notes.at(-1), "Uses today's service map and the planned times in Jira. It cannot tell whether an outage really happened.");
  assert.deepEqual(jira.issues, issues);
  assert.deepEqual(new Map([...memory].filter(([key]) => key !== 'look-back')), before);
  assert.ok(searches().every(({ who }) => who === 'admin'));
  assert.ok(jira.log.every(({ method, path }) => method === 'GET' || ['/rest/api/3/search/jql', '/rest/api/3/issue/bulkfetch'].includes(path)));
  assert.deepEqual((await getLookBack()).result.findings, result.findings);
  assert.equal((await getLookBack()).days, 30);
});

site('overlapping changes on items in series give a calendar warning and planned outages', async () => {
  await setup({}, { ...map, groups: [{ ...map.groups[0], k: 2 }] });
  item('a', prior);
  item('b', prior + 30 * minute);
  const result = await lookBack();
  assert.deepEqual([result.calendarWarnings, result.outages, result.planned], [1, 0, 2]);
  assert.deepEqual(result.findings, []);
  assert.equal(result.costAtRisk, 0);
});

site('a rollback override is still used when the change is off the schedule', async () => {
  await setup();
  const left = item('a', prior);
  item('b', prior + 75 * minute);
  await store.preserveBuffers([{ id: left.id, bufferMin: 30 }], [left.id]);
  const result = await lookBack();
  assert.equal(result.calendarWarnings, 0);
  assert.equal(result.outages, 1);
  assert.equal(result.outageMinutes, 15);
});

site('a failed batch read checks individual rollback keys before using defaults', async (t) => {
  await setup();
  const left = item('a', prior);
  item('b', prior + 75 * minute);
  await store.preserveBuffers([{ id: left.id, bufferMin: 30 }], [left.id]);
  t.mock.method(kvs, 'batchGet', async (keys) => ({
    successfulKeys: [], failedKeys: keys.map(({ key }) => ({ key, error: { code: 'TEMPORARY_FAILURE' } })),
  }));
  const result = await lookBack();
  assert.equal(result.partial, false);
  assert.equal(result.outageMinutes, 15);
});

site('skips name missing or invalid dates, absent or unmapped items, declined work and period boundaries', async () => {
  await setup();
  const missing = item('a', prior);
  delete missing.fields[from];
  item('a', prior).fields[to] = 'unusable';
  item('', prior);
  item('unknown', prior);
  item('a', prior).fields.resolution = { name: 'Canceled' };
  item('b', now - 90 * day - 60 * minute);
  item('a', now - 30 * minute);
  const result = await lookBack();
  assert.deepEqual(result.skipped, { noDates: 1, badDates: 1, noItems: 1, unmappedItems: 1, outsidePeriod: 1, declined: 1 });
  assert.equal(result.read, 6);
  assert.equal(result.checked, 0);
  assert.equal(result.partial, false);
});

site('stored findings hold no summaries and are filtered again for a different administrator', async () => {
  await setup();
  item('a', prior);
  const hidden = item('b', prior);
  hidden.security = { name: 'Restricted' };
  hidden.securityUsers = ['admin'];
  hidden.summary = 'Private history summary';
  assert.equal((await lookBack()).outages, 1);
  assert.doesNotMatch(JSON.stringify(memory.get('look-back')), /Private history summary/);

  jira.users.second = { admin: true, perms: jira.users.admin.perms };
  jira.user = 'second';
  const saved = await getLookBack();
  assert.deepEqual(saved.result.findings, []);
  assert.ok(!JSON.stringify(saved).includes(hidden.key));
  assert.ok(!JSON.stringify(saved).includes(hidden.summary));
  const scoped = await lookBack({}, { useSaved: true });
  assert.equal(scoped.read, 1);
  assert.equal(scoped.outages, 0);
  assert.ok(!JSON.stringify(scoped).includes(hidden.key));
});

site('the saved editor search cannot reveal a key the current administrator cannot browse', async () => {
  await setup();
  const hidden = item('a', prior);
  hidden.security = { name: 'Restricted' };
  hidden.securityUsers = ['admin'];
  assert.ok(await lookBack({ jql: `key = ${hidden.key}` }));
  jira.users.second = { admin: true, perms: jira.users.admin.perms };
  jira.user = 'second';
  const saved = await getLookBack();
  assert.equal(saved.searchRestricted, true);
  assert.equal(saved.result.searchRestricted, true);
  assert.ok(!JSON.stringify(saved).includes(hidden.key));
  await assert.rejects(lookBack({ days: 30 }), /work items you cannot see/);
});

site('the site issue-security exclusion also applies to an edited history search', async () => {
  await setup({ excludeRestricted: true });
  const hidden = item('b', prior);
  hidden.security = { name: 'Restricted' };
  hidden.securityUsers = ['admin'];
  item('a', prior);
  const result = await lookBack({ jql: 'project = OPS OR project = OTHER ORDER BY created DESC' });
  assert.equal(result.read, 1);
  assert.equal(result.outages, 0);
  assert.match(result.search, /^\(\(project = OPS OR project = OTHER\) AND .*\) AND level IS EMPTY ORDER BY created DESC$/);
});

site('more than 1,000 hits returns coverage for the first 1,000', async () => {
  await setup();
  for (let i = 0; i < 1001; i++) item('a', prior - i * 75 * minute);
  const result = await lookBack();
  assert.equal(result.partial, true);
  assert.equal(result.read, 1000);
  assert.equal(result.checked, 1000);
  assert.equal(searches().length, 10);
  assert.match(result.notes.join(' '), /first 1,000 matching changes in Jira search order/);
});

site('a slow next page returns a partial result for the part already checked', async (t, advance) => {
  await setup({ jql: 'labels = last-path ORDER BY created ASC' });
  const first = item('a', prior);
  const second = item('b', prior);
  item('c', prior);
  jira.pageSize = 2;
  const asUser = api.asUser.bind(api);
  t.mock.method(api, 'asUser', () => ({ requestJira: (path, options) => {
    if (String(path) === '/rest/api/3/search/jql' && JSON.parse(options.body).nextPageToken) advance(17_100);
    return asUser().requestJira(path, options);
  } }));
  const result = await lookBack();
  assert.equal(result.partial, true);
  assert.equal(result.read, 2);
  assert.equal(result.checked, 2);
  assert.equal(result.outages, 1);
  assert.deepEqual(new Set(historyKeys(result)), new Set([first.key, second.key]));
  assert.match(result.notes.join(' '), /time limit ended the Jira read after 2 matching changes/i);
});

site('a non-admin cannot set the search or overwrite the saved result', async () => {
  await setup();
  item('a', prior);
  await lookBack({ jql: 'project = OPS', days: 180 });
  const saved = structuredClone(memory.get('look-back'));
  jira.users.admin.admin = false;
  await assert.rejects(lookBack({ jql: 'project = OTHER' }), /administrators/);
  await assert.rejects(getLookBack(), /administrators/);
  const result = await lookBack({ jql: 'project = OTHER' }, { useSaved: true });
  assert.equal(result.period.days, 90);
  assert.equal(result.read, 1);
  assert.match(result.search, /^\(project = OPS\)/);
  assert.deepEqual(memory.get('look-back'), saved);
});

site('a read that crosses the reset commit cannot restore deleted history', async (t) => {
  await setup();
  item('a', prior);
  await lookBack();
  assert.ok(memory.has('look-back'));

  const queryStarted = Promise.withResolvers();
  const allowJira = Promise.withResolvers();
  const asUser = api.asUser.bind(api);
  t.mock.method(api, 'asUser', () => ({ requestJira: async (path, options) => {
    if (String(path) === '/rest/api/3/search/jql') {
      queryStarted.resolve();
      await allowJira.promise;
    }
    return asUser().requestJira(path, options);
  } }));
  const pending = lookBack();
  await queryStarted.promise;
  try {
    const settings = await store.getSettings();
    await store.withClaim('demo-operation', () => store.withWriter(() => store.publish([], [], settings,
      { topology: map, windows: [], missing: [] })));
  } finally { allowJira.resolve(); }
  assert.match((await pending).notes.join(' '), /setup is changing/i);
  assert.equal(memory.has('look-back'), false);
});
