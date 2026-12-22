import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { api, context, day, edits, enable, features, from, handlers, item, jira, memory, minute, searches,
  site, start, store, stored, svc, time, to } from './site.mjs';

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const manifest = read('manifest.yml');
const tick = () => handlers.hourlySync({}, {});
const property = (i) => i.props['last-path'];
const publications = () => jira.log.filter((r) => r.method === 'PUT' && r.path.endsWith('/properties/last-path'));
const appOnly = () => {
  assert.ok(jira.log.length > 0);
  assert.ok(jira.log.every((r) => r.who === 'app' && !r.path.includes('permissions')));
  assert.equal(edits().length, 0);
};

// 4. Invoke the exported trigger, without a user or a board load.
test('CAB 4 · hourly trigger keeps its own function and adds only the five Assets read scopes', () => {
  assert.match(manifest, /scheduledTrigger:\s+- key: last-path-hourly\s+function: hourly-sync\s+interval: hour\s/);
  assert.match(manifest, /- key: hourly-sync\s+handler: index\.hourlySync/);
  assert.equal(typeof handlers.hourlySync, 'function');
  assert.equal(handlers.uiHandler.hourlySync, undefined);
  assert.equal(handlers.adminHandler.hourlySync, undefined);
  assert.deepEqual(manifest.split('  scopes:')[1].split('\napp:')[0].trim().split(/\s*- /).filter(Boolean),
    ['read:jira-work', 'write:jira-work', 'storage:app', 'read:servicedesk-request',
      'read:cmdb-object:jira', 'read:cmdb-schema:jira', 'read:cmdb-type:jira', 'read:cmdb-attribute:jira']);
});

site('CAB 4 · manual rows without a demo get only a daily risk point and no Jira requests', async () => {
  const i = item();
  await store.putChange({ id: i.id, key: i.key, cis: ['a'], start, end: start + minute });
  const expected = structuredClone(memory);
  expected.get('schedule-index').trend = [{ day: '2027-01-04', outages: 0, noSpare: 0, costAtRisk: 0 }];
  await tick();
  assert.deepEqual(memory, expected);
  assert.deepEqual(jira.log, []);
});

site('CAB 4 · without a board, the app reads additions, re-evaluates both issues and removes a stale verdict', async () => {
  const a = item();
  await enable();
  jira.asUserFails = true;
  jira.log = [];
  const b = item('b');
  b.labels.push('LAST-PATH-PINNED');
  await tick();
  assert.equal(searches().length, 1);
  assert.equal(stored(b).pinned, true);
  assert.equal(property(a).verdict, 'outage');
  assert.equal(property(b).verdict, 'outage');
  assert.equal((await store.getVerdict(b.id)).verdict, 'outage');
  b.fields[from] = time(start + day);
  b.fields[to] = time(start + day + 60 * minute);
  await tick();
  assert.equal(property(a).verdict, 'safe');
  assert.equal(property(b).start, start + day);
  assert.equal(publications().length, 4);
  await tick();
  assert.equal(publications().length, 4, 'identical receipts do not require another PUT');
  b.labels = [];
  await tick();
  assert.equal(property(b), undefined);
  assert.equal(await store.getVerdict(b.id), undefined);
  assert.equal(await store.getChange(b.id), undefined);
  appOnly();
});

site('CAB 4 · either board or scheduled maintenance can drain the same bounded source cursor and mirror', async (t, advance) => {
  await enable();
  const jobs = Array.from({ length: 105 }, (_, i) => item('c', start + i * 90 * minute));
  jira.log = [];
  // Leave enough of the maintenance budget for the mirror but not
  // enough to start a second hourly batch. A fast tick drains both.
  const client = api.asApp();
  const slow = t.mock.method(api, 'asApp', () => ({ requestJira: (path, options) => {
    if (path.endsWith('/search/jql')) advance(12600);
    return client.requestJira(path, options);
  } }));
  await tick();
  slow.mock.restore();
  assert.equal(searches().length, 1);
  assert.equal((await store.listChanges()).length, 100);
  assert.equal((await store.getSettings()).sourceCursor.token, '100');
  assert.equal(publications().length, 40);
  appOnly();
  await svc.boardMaintenance();
  assert.equal((await store.listChanges()).length, jobs.length);
  assert.equal((await store.getSettings()).sourceCursor, undefined);
  assert.equal(publications().length, 80);
  await tick();
  assert.equal(publications().length, jobs.length);
  assert.ok(jobs.every((i) => property(i)?.start === Date.parse(i.fields[from])));
});

site('CAB 4 · a busy schedule writer defers a new row and the property lock defers its verdict', async () => {
  await enable();
  const i = item();
  jira.log = [];
  await store.withWriter(tick);
  assert.equal(await store.getChange(i.id), undefined);
  assert.equal(property(i), undefined);
  await store.withClaim('property-mirror', tick);
  assert.ok(await store.getChange(i.id));
  assert.equal(property(i), undefined);
  await tick();
  assert.equal(property(i).verdict, 'safe');
  appOnly();
});

site('CAB 4 · a failed hourly search retains the last schedule and retries without exposing the search report', async () => {
  const a = item();
  await enable();
  jira.log = [];
  jira.searchError = 'Search incomplete';
  assert.equal(await tick(), undefined);
  assert.ok((await store.getSettings()).source.lastSync.errors.length);
  assert.equal(stored(a).start, start);
  delete jira.searchError;
  const b = item('b');
  await tick();
  assert.equal(property(b).verdict, 'outage');
  assert.equal((await store.getSettings()).source.lastSync.errors.length, 0);
  appOnly();
});

site('CAB 4 · a manual demo still publishes pending verdicts, without a JQL search or demo edits', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const [row] = await store.listChanges();
  const i = jira.issues.get(row.id);
  await store.deleteVerdict(i.id);
  delete i.props['last-path'];
  jira.log = [];
  await tick();
  assert.equal(searches().length, 0);
  assert.ok(property(i).verdict);
  appOnly();
});

site('CAB 4 · the hourly mirror stops at the same deadline and retries the unconfirmed property next time', async (t, advance) => {
  const i = item();
  await enable();
  jira.log = [];
  const client = api.asApp();
  const slow = t.mock.method(api, 'asApp', () => ({
    async requestJira(path, options) {
      const result = await client.requestJira(path, options);
      if (options.method === 'PUT') advance(18001);
      return result;
    },
  }));
  await tick();
  assert.equal(await store.getVerdict(i.id), undefined);
  slow.mock.restore();
  await tick();
  assert.equal((await store.getVerdict(i.id)).verdict, 'safe');
  appOnly();
});

// 5. Check the words the agent actually receives, including redaction and
// alternative causes. The real model is not part of the offline harness.
test('CAB 5 · the prompt preserves full change lists, four check-window points, explicit consent and selected keys', () => {
  const prompt = manifest.split('prompt: |')[1].split('conversationStarters:')[0].replace(/\s+/g, ' ');
  assert.match(prompt, /quote every change exactly as the action lists it.*ITC-1 \+ ITC-2.*never ITC-2 alone/);
  assert.match(prompt, /all four points.*fits the window.*collisions.*schedule already has.*exact change lists.*planned outage/);
  assert.match(prompt, /confirm explicitly.*moveIds.*whole plan/);
  assert.match(manifest, /moveIds:\s+title: Selected moves\s+type: string\s+required: true/);
  assert.match(prompt, /pass "all" in moveIds.*whole plan/i);
  assert.match(prompt, /all four points in order, including empty results/);
  assert.match(prompt, /including hidden placeholders.*Separate alternatives with "or". Never merge them/);
  assert.match(manifest, /rovo:mcp:[^]*?tools:\s+- list-collisions\s+- explain-change\s+- check-window\s+- what-if-move\s+- suggest-safe-start\s+- map-health\s+- propose-reslot\s+- deployment-gate\s+- find-items\s+- draft-service-map\s+- look-back\s+function:/);
});

test('CAB Prep separates a requested time from a re-slot and explains the confirmation card', () => {
  const prompt = manifest.split('prompt: |')[1].split('conversationStarters:')[0].replace(/\s+/g, ' ');
  assert.match(prompt, /specific time.*what-if-move first.*safe.*set-change-window.*exact key and both resolved ISO instants/);
  assert.match(prompt, /warns of a same-item booking, offer a free start first/i);
  assert.match(prompt, /each move exactly as returned \(key, title, from, to\).*Never describe a move outside the plan/);
  assert.match(prompt, /confirmedMoves.*each selected confirmation line.*even for "all".*confirm again/);
  assert.match(prompt, /After apply-reslot or set-change-window.*refresh the Last Path board/);
  assert.match(prompt, /only in sentences, lists and tables\. Never write a code block, JSON or a download\./);
});

const check = (items, t = time(start)) => handlers.actCheckWindow({ configurationItems: items, start: t, durationMinutes: 60 });
const points = (answer) => {
  const parts = answer.split(/^[1-4]\. /m).slice(1);
  assert.equal(parts.length, 4, answer);
  return parts;
};

site('CAB 5 · the Saturday answer gives the actual Payroll pair separately from the hypothetical SAN collision', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const [fit, risk, existing, planned] = points(await check('san-b', 'Saturday 01:30'));
  assert.match(fit, /fits inside the Saturday window, rollback time included/);
  assert.match(risk, /Online store, Payments API, Warehouse scanning.*This work \+ OPS-2/);
  assert.match(existing, /Payroll · OPS-1 \+ OPS-2 ·/);
  assert.doesNotMatch(existing, /Payroll · OPS-2 ·|This work \+|OPS-5/);
  assert.match(planned, /Reporting down on its own/);
  assert.match(await handlers.actListCollisions({}), /OPS-1 \+ OPS-2 together take down Payroll/);
  assert.match(await handlers.actExplainChange({ issueKey: 'OPS-2' }), /Exact changes for Payroll · OPS-1 \+ OPS-2/);
  assert.match(await handlers.actProposeReslot({}, { principal: context }), /OPS-1 \+ OPS-2 together take down Payroll/);
});

site('CAB 5 · a clear time outside windows still reports four points, including explicit empty results', async () => {
  item('a'); await enable();
  const [fit, risk, existing, planned] = points(await check('a', time(start + day)));
  assert.match(fit, /not inside any maintenance window/);
  assert.match(risk, /does not combine/);
  assert.match(existing, /None found/);
  assert.match(planned, /On its own: safe/);
});

site('CAB 5 · even unrelated work gets the actual concurrent combinations, including alternatives but no invented triple', async () => {
  item('a'); item('b'); item('b');
  await enable();
  const [, risk, existing] = points(await check('c'));
  assert.match(risk, /does not combine/);
  assert.match(existing, /OPS-1 \+ OPS-2 or OPS-1 \+ OPS-3/);
  assert.doesNotMatch(existing, /OPS-2 \+ OPS-3/);
  const list = await handlers.actListCollisions({});
  assert.match(list, /For Shop, OPS-1 \+ OPS-2 or OPS-1 \+ OPS-3 suffices/);
});

site('CAB 5 · hidden participants remain placeholders in existing and hypothetical combinations', async () => {
  item('a');
  item('b').security = true;
  await enable();
  const answer = await check('a');
  assert.doesNotMatch(answer, /OPS-2/);
  const [, risk, existing] = points(answer);
  assert.match(risk, /This work \+ a work item you cannot see/);
  assert.match(existing, /OPS-1 \+ a work item you cannot see/);
  jira.bulkFails = true;
  const denied = await check('a');
  assert.match(denied, /could not confirm visibility/);
  assert.doesNotMatch(denied, /OPS-/);
});

site('CAB 5 · a hand-off outside the buffered check interval contributes no extra key', async () => {
  item('a', start, 180);
  item('b', start, 60);
  item('b', start + 90 * minute, 60);
  await enable();
  const [, , existing] = points(await check('b'));
  assert.match(existing, /Shop · OPS-1 \+ OPS-2/);
  assert.doesNotMatch(existing, /OPS-3/);
});

// 6. Assert the rendered strings and the document actually sent to Jira.
test('CAB 6 · setup explains the map work and the board labels the estimate', () => {
  const setup = read('src/frontend/setup/serviceMap.jsx');
  assert.match(setup, /Read it from Assets, import a CSV or JSON file, or build it here[\s\S]*team adds how many members of each group must stay up[\s\S]*about an hour.*five most critical services/);
  assert.doesNotMatch(setup, /Most teams already have this map/);
  assert.match(read('src/frontend/board.jsx'), /at risk, rollback time included, at the illustrative rates in your map/);
});

site('CAB 6 · the created CAB pack states the basis of the cost estimate', async () => {
  item('a'); item('b');
  await enable();
  const result = await features.cabPack(context);
  const pack = [...jira.issues.values()].find((i) => i.key === result.key);
  // Shop at 600 per hour for 60 minutes plus 30 minutes rollback.
  assert.match(JSON.stringify(pack.description), /\$900 at risk \(estimated, from the map's cost per hour\)/);
});
