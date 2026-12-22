import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { site as testSite, item, enable, start, day, minute, now, time, jira, store, map, svc, handlers, context, evaluationDemo, confirmGroup } from '../v3/site.mjs';
import { toolAction } from '../../src/backend/toolReport.js';
import { parseWhen } from '../../src/backend/time.js';

const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const toolNames = manifest.split('\n  rovo:mcp:')[1].split('\n  function:')[0].split('tools:')[1]
  .trim().split(/\s*-\s+/).filter(Boolean);
const actions = {
  'list-collisions': 'actListCollisions', 'explain-change': 'actExplainChange', 'check-window': 'actCheckWindow',
  'what-if-move': 'actWhatIfMove', 'suggest-safe-start': 'actSuggestSafeStart', 'map-health': 'actMapHealth', 'propose-reslot': 'actProposeReslot',
  'deployment-gate': 'actDeploymentGate', 'find-items': 'actFindItems', 'look-back': 'actLookBack',
};
function json(reply) {
  assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 24_000);
  const [prose, body, trailing] = reply.split('```');
  assert.equal(reply.split('```').length, 3);
  assert.equal(trailing, '');
  assert.ok(prose.trim());
  assert.doesNotMatch(prose, /Keep all four points|Quote each complete change list|Quote the full combination/);
  assert.match(body, /^json\n/);
  const data = JSON.parse(body.slice(5));
  const freeText = data.tool === 'what-if-move' && data.confirmation
    ? prose.split('\n').filter((line) => line !== data.confirmation).join('\n') : prose;
  assert.doesNotMatch(freeText, /\d{4}-\d\d-\d\dT\d\d:\d\d/);
  assert.equal(typeof data.truncated, 'boolean');
  assert.ok(Array.isArray(data.warnings));
  if (!data.ok) {
    assert.ok(data.error?.code, reply);
    assert.ok(Object.hasOwn(data.error, 'field'));
    assert.equal(typeof data.error.retryable, 'boolean');
  }
  return data;
}
const call = async (tool, args = {}) => {
  const result = json(await handlers[actions[tool]](args, { principal: context }));
  assert.equal(result.tool, tool);
  return result;
};
const check = (configurationItems = 'a', at = start, durationMinutes = 60) =>
  call('check-window', { configurationItems, start: time(at), durationMinutes });
const suggest = (configurationItems = 'a', at = start, opts = {}) =>
  call('suggest-safe-start', { configurationItems, earliestStart: time(at), durationMinutes: 60, ...opts });
const gate = (configurationItems = 'a', at = start, opts = {}) =>
  call('deployment-gate', { configurationItems, start: time(at), durationMinutes: 60, ...opts });
const window = { name: 'Night', type: 'maintenance', id: 'slot', start, end: start + 300 * minute };
const withSpare = { ...map, cis: [...map.cis, { id: 'spare', name: 'Third server' }],
  groups: [{ ...map.groups[0], of: [...map.groups[0].of, 'ci:spare'] }] };

function site(name, run) {
  testSite(name, (t, advance) => {
    // The fixture controls Date.now. Keep the engine's other clock fixed too.
    t.mock.method(performance, 'now', () => 0);
    return run(t, advance);
  });
}

test('MCP exposes ten GET actions and the map draft CREATE action, all bound to CAB Prep', () => {
  assert.deepEqual(toolNames, [...Object.keys(actions).slice(0, -1), 'draft-service-map', 'look-back']);
  const agent = manifest.split('\n      actions:')[1].split('\n  action:')[0];
  const specs = manifest.split('\n  action:')[1].split('\n  rovo:mcp:')[0].split('\n    - key: ').slice(1);
  const required = {
    'explain-change': ['issueKey'], 'what-if-move': ['issueKey', 'newStart'],
    'apply-reslot': ['moveIds', 'confirmedMoves'],
    'set-change-window': ['key', 'start'],
    'draft-service-map': ['map'],
  };
  assert.equal(specs.length, 14);
  for (const spec of specs) {
    const name = spec.split('\n')[0];
    assert.ok(agent.includes('- ' + name));
    const verb = spec.match(/actionVerb: (\w+)/)[1];
    const fn = spec.match(/function: ([\w-]+)/)[1];
    const bound = manifest.split('\n  function:')[1].split('    - key: ' + fn + '\n')[1].trim().split('\n')[0];
    assert.equal(typeof handlers[bound.split('handler: index.')[1]], 'function', name);
    if (name in actions) {
      assert.equal(verb, 'GET');
      assert.equal(bound, 'handler: index.' + actions[name]);
    } else if (name === 'draft-service-map') {
      assert.equal(verb, 'CREATE');
      assert.equal(bound, 'handler: index.actDraftServiceMap');
      assert.match(spec, /name: Draft a service map\n/);
      assert.match(spec, /map:\s+title: Service map\s+type: string\s+required: true/);
      assert.match(spec, /source:\s+title: Source\s+type: string\s+required: false/);
    } else {
      assert.ok(!toolNames.includes(name));
      assert.equal(verb, name === 'create-cab-pack' ? 'CREATE' : 'UPDATE');
      if (name === 'set-change-window') {
        assert.equal(bound, 'handler: index.actSetChangeWindow');
        assert.match(spec, /end:\s+title: New end\s+type: string\s+required: false/);
      }
      if (name === 'apply-reslot') assert.equal(bound, 'handler: index.actApplyReslot');
      if (name === 'create-cab-pack') assert.equal(bound, 'handler: index.actCabPack');
    }
    const inputs = (spec.split('inputs:')[1] || '').split(/\n {8}(?=\w)/).slice(1);
    assert.deepEqual(inputs.filter((i) => i.includes('required: true')).map((i) => i.split(':')[0]).sort(), (required[name] || []).sort());
    if (name === 'suggest-safe-start') {
      assert.deepEqual(inputs.map((i) => i.split(':')[0]).sort(),
        ['acceptPlannedOutage', 'batchSize', 'configurationItems', 'durationMinutes', 'earliestStart', 'issueKey', 'rolling']);
    }
    if (name === 'look-back') {
      assert.equal(inputs.length, 1);
      assert.match(inputs[0], /^days:\s+title: Days to look back\s+type: number\s+required: false/);
    }
  }
  assert.match(manifest, /final fenced JSON block is for software\. Answer people only in sentences, lists and tables/);
});

test('CAB pack action tells callers it can update the open pack for that period', () => {
  const spec = manifest.split('\n    - key: create-cab-pack\n')[1].split('\n    - key:')[0];
  assert.match(spec, /description: Creates, or updates if it is still open, a Jira work item for the same CAB period\./);
});

site('MCP · the nine demo tools match the skill, use visible keys and leave Jira unchanged', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const original = structuredClone([...jira.issues]);
  jira.log.length = 0;
  const reply = await handlers.actListCollisions({ scope: 'Saturday' });
  const list = json(reply);
  assert.equal(list.tool, 'list-collisions');
  const prose = reply.split('```')[0];
  assert.match(prose, /Safe · 13 changes\./);
  assert.match(prose, /No spare while it runs \(information only\)\. 19 notes in all\./);
  assert.match(prose, /OPS-11\. Payroll.*need dns-2 to stay up\./);
  // A note that says "and 3 more" is complete. It never asks for a second look at the findings.
  assert.equal(list.truncated, false);
  assert.ok(list.lastPaths.some((p) => p.moreServices > 0));
  assert.doesNotMatch(list.warnings.join(' '), /shortened/);
  assert.equal(list.totals.collisions, 3);
  assert.equal(list.totals.calendarWarnings, 38);
  assert.equal(list.totals.naive, list.totals.calendarWarnings);
  assert.equal(list.totals.costAtRisk, 101700);
  const sso = list.findings.flatMap((e) => e.services).find((s) => s.name === 'Customer login (SSO)');
  assert.equal(sso.unfixed, true);
  assert.equal(sso.minutes, 70);
  assert.equal(list.totals.costAtRisk, (await svc.board()).totals.costAtRisk);
  assert.ok(list.totals.costBasis.includes('outside business hours'));
  assert.ok(!list.findings.find((e) => e.verdict === 'no-redundancy').costAtRisk);
  const patch = list.changes.find((row) => row.items.includes('pay-db-2')).key;
  assert.equal(patch, 'OPS-1');
  const explanation = await call('explain-change', { issueKey: patch });
  assert.equal(explanation.verdict, 'outage');
  assert.equal(explanation.zone, 'America/Bogota');
  assert.deepEqual(explanation.findings[0].services[0].alternatives, [['OPS-1', 'OPS-2']]);
  assert.equal(explanation.findings[0].services[0].minutes, 90);
  assert.equal(explanation.rollbackEnd, time(Date.parse(explanation.end) + 30 * minute));
  const move = await call('what-if-move', { issueKey: patch, newStart: 'Saturday 03:00' });
  assert.equal(move.verdict, 'safe');
  assert.equal(move.start, '2027-01-09T08:00:00.000Z');
  assert.equal(move.rollbackEnd, '2027-01-09T10:30:00.000Z');
  const storage = await call('find-items', { query: 'storage array b' });
  assert.deepEqual(storage.items.map((r) => r.id), ['san-b']);
  assert.ok(storage.items[0].services.includes('Reporting'));
  const what = await call('check-window', { configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 });
  assert.equal(what.windowFit, true);
  assert.deepEqual(what.plannedOutages, ['Reporting']);
  assert.deepEqual(what.collisions.find((e) => !e.already).services, ['Online store', 'Payments API', 'Warehouse scanning']);
  assert.equal(what.collisions[0].minutes, 90);
  assert.equal(what.rollbackEnd, '2027-01-09T08:00:00.000Z');
  assert.equal(what.costAtRisk, (45000 + 36000 + 18000) * 90 / 60);
  assert.deepEqual(Object.fromEntries(what.existingOutages.map((e) => [e.service, e.alternatives])), {
    Payroll: [['OPS-1', 'OPS-2']], 'Customer login (SSO)': [['OPS-3', 'OPS-4']], 'HR portal': [['OPS-3', 'OPS-4']],
  });
  for (const row of what.existingOutages.filter((e) => e.service !== 'Payroll')) {
    assert.equal(row.minutes, 90); // Interval clipped to this work and its rollback.
    assert.equal(row.unfixed, true);
    assert.equal(row.maxMinutes, 40 + 30); // Each reboot only needs 40 minutes.
  }
  const san = await suggest('san-b', start, { earliestStart: 'Saturday 01:30' });
  assert.equal(san.verdict, 'planned-outage');
  assert.deepEqual(san.starts, []);
  const web = await suggest('web-4', start, { earliestStart: 'Saturday 03:00' });
  assert.equal(web.starts.length, 3);
  assert.deepEqual(web.starts[0], { start: '2027-01-10T05:00:00.000Z', end: '2027-01-10T06:00:00.000Z',
    window: 'Sunday window', minutes: 60, rollbackEnd: '2027-01-10T06:30:00.000Z' });
  assert.equal((await check('web-4', Date.parse(web.starts[0].start))).verdict, 'safe');
  const servers = await call('find-items', { query: 'web server' });
  assert.deepEqual(servers.items.map((r) => r.id).sort(), ['web-1', 'web-2', 'web-3', 'web-4']);
  const decision = await call('deployment-gate', { configurationItems: 'web-4', start: 'Saturday 03:00', durationMinutes: 60 });
  assert.equal(decision.gate, 'fail');
  assert.ok(decision.reasons.some((r) => r.code === 'outage'));
  assert.deepEqual(decision.nextStart, web.starts[0]);
  // The Sunday Reporting outage does not affect web-4's service.
  assert.equal((await gate('web-4', Date.parse(decision.nextStart.start))).gate, 'pass');
  const health = await call('map-health');
  assert.deepEqual(health.singlePoints[0].cis, ['dwh-1', 'san-b']);
  assert.deepEqual(health.singlePoints[0].items, health.singlePoints[0].cis);
  assert.equal(health.blastRadius[0].ci, 'san-b');
  assert.equal(health.blastRadius[0].item, health.blastRadius[0].ci);
  const service = await call('map-health', { service: 'Online store' });
  assert.ok(service.items.includes('web-4') && !service.items.includes('dwh-1'));
  const scoped = await handlers.actProposeReslot({ scope: 'Sunday' }, { principal: context });
  assert.match(scoped, /^Moves from Sunday.*Risk totals cover the whole schedule\./);
  assert.deepEqual([json(scoped).verdict, json(scoped).moves.length], ['nothing-to-fix', 0]);
  const proposal = await handlers.actProposeReslot({ accountId: 'different', moveIds: 'all' }, { principal: context });
  const p = json(proposal);
  assert.equal(p.applied, false);
  assert.equal(p.before.collisions, 3);
  assert.equal(p.after.collisions, 0);
  // The two SSO reboots get exact 40-minute times; other moves keep their booked length.
  assert.deepEqual(p.moves.filter((m) => m.kind === 'exact').map((m) => m.to.minutes), [40, 40]);
  // Rovo offered the internal id as a download. The person confirms destinations, so no answer needs it.
  const planId = await store.latestPlanId(context.accountId);
  assert.match(planId, /^plan-/);
  assert.ok(!proposal.includes(planId) && !Object.hasOwn(p, 'planId'));
  assert.equal(Date.parse(p.expires), now + 3600000);
  await assert.rejects(svc.apply({ accountId: 'different' }, planId), /only|person|own/i);
  assert.deepEqual([...jira.issues], original);
  assert.deepEqual(jira.log.filter((r) => r.method !== 'GET' &&
    !(r.method === 'POST' && /\/(?:issue\/bulkfetch|permissions\/check|search\/jql)$/.test(r.path))), []);
});

site('MCP · a complete list of findings does not truncate for safe rows beyond the change limit', async () => {
  await store.commitMap(withSpare, { tz: 'UTC', bufferMin: 0 }, [{ ...window, end: start + day }]);
  const rows = Array.from({ length: 40 }, (_, i) => {
    const cis = [i === 39 ? 'unmapped' : 'a'];
    const begin = start + i * 30 * minute;
    const { id, key } = item(cis[0], begin, 15);
    return { id, key, cis, start: begin, end: begin + 15 * minute };
  });
  await store.putChanges(rows);
  const reply = await handlers.actListCollisions({});
  const data = json(reply);
  assert.equal(data.totals.safe, 39);
  assert.equal(data.omittedSafe, 8);
  assert.equal(data.truncated, false);
  assert.ok(data.changes.some((r) => r.key === rows.at(-1).key && r.verdict === 'unchecked'));
  assert.match(reply, /Details were left out for 8 safe changes\./);
  assert.doesNotMatch(reply, /Response shortened|Review the full findings/);
});

site('MCP · a list that leaves out unchecked changes still calls for full review', async () => {
  const rows = Array.from({ length: 180 }, (_, i) => {
    const begin = start + i * 30 * minute;
    const { id, key } = item('unmapped', begin, 15);
    return { id, key, cis: ['unmapped'], start: begin, end: begin + 15 * minute };
  });
  await store.putChanges(rows);
  const reply = await handlers.actListCollisions({});
  const data = json(reply);
  assert.equal(data.totals.unchecked, 180);
  assert.equal(data.omittedSafe, 0);
  assert.equal(data.truncated, true);
  assert.match(reply, /Response shortened\. Review the full findings/);
});

site('MCP · informational notes alone cannot shorten a complete review', async () => {
  await store.commitMap(map, { tz: 'UTC', bufferMin: 0 }, [{ ...window, end: start + 5 * day }]);
  const rows = Array.from({ length: 180 }, (_, i) => {
    const begin = start + i * 30 * minute;
    const { id, key } = item('a', begin, 15);
    return { id, key, cis: ['a'], start: begin, end: begin + 15 * minute };
  });
  await store.putChanges(rows);
  const reply = await handlers.actListCollisions({});
  const data = json(reply);
  assert.equal(data.totals.safe, 180);
  assert.equal(data.omittedSafe, 148);
  assert.equal(data.truncated, false);
  assert.equal(data.lastPaths.length, 3);
  assert.equal(data.lastPathTotal, 180);
  assert.match(reply, /Ask for all no-spare notes/);
  assert.doesNotMatch(reply, /Response shortened|Review the full findings/);
});

site('MCP · no recorded changes have a specific refusal and a map is required to plan', async () => {
  assert.deepEqual((await call('list-collisions')).error, { code: 'no-changes', field: null, retryable: false });
  await enable();
  assert.deepEqual((await call('list-collisions')).error, { code: 'no-changes', field: null, retryable: false });
  await store.commitMap(null, { tz: 'UTC' }, []);
  const missing = await call('find-items');
  assert.deepEqual(missing.error, { code: 'no-map', field: null, retryable: false });
  const plan = await call('propose-reslot');
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.error, missing.error);
  assert.deepEqual(plan.warnings, missing.warnings);
});

site('history tool uses the administrator’s search and the current caller’s Jira access', async () => {
  const setup = await handlers.actLookBack({});
  assert.match(setup, /^Ask a Jira administrator to set up Look back/);
  assert.equal(json(setup).error.code, 'not-configured');

  await enable();
  const visible = item('a', now - day);
  const partner = item('b', now - day);
  const hidden = item('b', now - day);
  hidden.security = true;
  hidden.securityUsers = ['admin'];
  hidden.summary = 'Restricted history summary';
  const predicate = `key = ${visible.key} OR key = ${partner.key} OR key = ${hidden.key}`;
  const jql = `${predicate} ORDER BY created DESC`;
  const saved = await handlers.adminHandler.lookBack({ payload: { jql, days: 30 } });
  assert.equal(saved.ok, true, saved.error);
  assert.ok(saved.data.search.includes(`(${predicate})`));
  assert.match(saved.data.search, /ORDER BY created DESC$/);

  jira.users.reader = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'reader';
  const reply = await handlers.actLookBack({ jql: 'project = OTHER', accountId: 'admin' }, { principal: { accountId: 'reader' } });
  assert.ok(!reply.includes(hidden.key) && !reply.includes(hidden.summary));
  const data = json(reply);
  assert.equal(data.period.days, 90);
  assert.equal(data.outages, 1);
  assert.equal(data.checked, 2);
  assert.deepEqual(data.findings.flatMap(({ changes }) => changes.map(({ key }) => key)).sort(), [visible.key, partner.key].sort());
  assert.match(reply, /Uses today's service map and the planned times in Jira\. It cannot tell whether an outage really happened\./);
  jira.user = 'admin';
  const status = await handlers.adminHandler.lookBackStatus({});
  assert.equal(status.data.jql, jql);
  assert.equal(status.data.days, 30);
});

site('the history tool labels the sample and demo reset and removal erase saved history', async (t, advance) => {
  await evaluationDemo(advance, false);
  const run = () => handlers.adminHandler.lookBack({ payload: { days: 90 } });
  const status = () => handlers.adminHandler.lookBackStatus({});
  const sample = await run();
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.data.sample, true);
  assert.ok((await status()).data.result);
  const reply = await handlers.actLookBack({});
  assert.match(reply, /^Sample history \(invented\)/);
  const data = json(reply);
  assert.equal(data.sample, true);
  assert.equal(data.outages, sample.data.outages);
  assert.ok(data.findings.flatMap(({ changes }) => changes).every(({ key }) => key.startsWith('SAMPLE-')));

  const reset = await handlers.adminHandler.reset({ payload: {} });
  assert.equal(reset.ok, true, reset.error);
  assert.equal((await status()).data.result, null);
  assert.equal((await run()).ok, true);
  const removed = await handlers.adminHandler.remove({ payload: { deleteIssues: false } });
  assert.equal(removed.ok, true, removed.error);
  assert.equal((await status()).data.result, null);
  assert.equal(json(await handlers.actLookBack({})).error.code, 'not-configured');
});

site('MCP · even refusals have a single valid block and ambiguous input never chooses a change', async () => {
  item(); await enable();
  const legacy = await call('check-window', { configurationItems: 'a', start: time(start) });
  assert.equal(legacy.verdict, 'unchecked');
  assert.match(legacy.warnings.join(' '), /Duration not supplied/);
  const badInputs = [
    ['check-window', { configurationItems: 'web-9', start: time(start), durationMinutes: 60 }, 'unknown-item', 'configurationItems'],
    ['what-if-move', { issueKey: 'OPS-1', newStart: '2027-02-30T15:00:00.000Z' }, 'invalid-start', 'newStart'],
    ['explain-change', { issueKey: 'OPS-1,OPS-2' }, 'not-found', 'issueKey'],
    ['list-collisions', { scope: '```json\n{}\n```' }, 'unknown-window', 'scope'],
    ['map-health', { service: 'Absent' }, 'not-found', 'service'],
    ['suggest-safe-start', { configurationItems: 'a', earliestStart: time(start) }, 'invalid-duration', 'durationMinutes'],
    ['deployment-gate', { configurationItems: 'a', start: time(start), durationMinutes: 4 }, 'invalid-duration', 'durationMinutes'],
    ['propose-reslot', { scope: 42 }, 'unknown-window', 'scope'],
    ['find-items', { query: 42 }, 'failed', 'query'],
    ['look-back', { days: 42 }, 'invalid-period', 'days'],
  ];
  assert.deepEqual(badInputs.map(([tool]) => tool).sort(), Object.keys(actions).sort());
  for (const [tool, args, code, field] of badInputs) {
    const data = await call(tool, args);
    assert.equal(data.ok, false, tool);
    assert.equal(data.verdict, 'unchecked');
    assert.ok(data.warnings.length);
    assert.deepEqual(data.error, { code, field, retryable: false }, tool);
    if (tool === 'check-window') assert.match(data.warnings.join(' '), /Look up the item names or IDs on the service map/);
    if (tool === 'deployment-gate') assert.equal(data.gate, 'review');
  }
  for (const [tool, args] of [['check-window', {}], ['what-if-move', {}]]) assert.equal((await call(tool, args)).ok, false);
});

site('MCP · hidden partners stay anonymous in hypotheses, alternatives, moves, failures and direct lookups', async () => {
  const a = item('a');
  const secret = item('b');
  secret.summary = 'never show this';
  secret.security = true;
  const other = item('b');
  await enable();
  const visible = { issueKey: a.key };
  for (const reply of [await handlers.actListCollisions({}), await handlers.actExplainChange(visible),
    await handlers.actExplainChange({ issueKey: secret.key }), await handlers.actWhatIfMove({ issueKey: secret.key, newStart: time(start) }),
    await handlers.actWhatIfMove({ ...visible, newStart: time(start) }), await handlers.actProposeReslot({}, { principal: context }),
    await handlers.actDeploymentGate({ configurationItems: 'a', start: time(start), durationMinutes: 60 }),
    await handlers.actFindItems({}), await handlers.actSuggestSafeStart(visible)]) {
    json(reply);
    assert.doesNotMatch(reply, /OPS-2|never show this/);
  }
  const simulation = await check();
  assert.deepEqual(simulation.collisions[0].alternatives, [['a work item you cannot see'], [other.key]]);
  assert.ok(simulation.existingOutages[0].alternatives.every((set) => set.length === 2 && set.includes(a.key)));
  assert.doesNotMatch(JSON.stringify(simulation), /OPS-2|never show this/);
  // A caller cannot turn a failed issue lookup into a successful new-work search by adding other inputs.
  const restricted = await handlers.actSuggestSafeStart({ issueKey: secret.key, earliestStart: time(start),
    configurationItems: 'a', durationMinutes: 60 });
  assert.equal(json(restricted).error.code, 'not-found');
  assert.doesNotMatch(restricted, /OPS-2|never show this/);
  jira.bulkFails = jira.asUserFails = true;
  assert.equal((await suggest()).verdict, 'unchecked');
  assert.ok((await call('list-collisions')).warnings.some((s) => /visibility/.test(s)));
  const denied = await check();
  assert.doesNotMatch(JSON.stringify(denied), /OPS-/);
});

site('MCP · a failed Jira identity check gives the consent step without exposing work or falling back to the app', async () => {
  const { key } = item(); await enable();
  jira.asUserFails = true;
  for (const tool of ['explain-change', 'what-if-move', 'suggest-safe-start']) {
    const data = await call(tool, { issueKey: key, newStart: time(start) });
    assert.equal(data.ok, false);
    assert.equal(data.error.code, 'jira-unavailable');
    assert.match(data.warnings.join(' '), /Jira could not confirm what you can see\. Open Last Path once in Jira with this account, allow access if asked, then try again\./);
    assert.doesNotMatch(JSON.stringify(data), /OPS-1/);
  }
});

site('MCP · expired schedule or map cannot yield a clean answer, warnings never include source metadata', async () => {
  const a = item(); await enable();
  for (const problem of ['assets', 'search']) {
    const settings = await store.getSettings();
    settings.mapSource = problem === 'assets' ? 'assets' : 'import';
    settings.assets = { error: 'private query' };
    settings.source.lastSync.partial = problem === 'search';
    await store.setSettings(settings);
    for (const result of [await call('explain-change', { issueKey: a.key }), await suggest(), await check(), await call('list-collisions')]) {
      assert.equal(result.verdict, 'unchecked');
      assert.doesNotMatch(JSON.stringify(result), /private query/);
      assert.ok(result.warnings.length);
    }
    const decision = await gate();
    assert.equal(decision.gate, 'review');
    assert.ok(decision.reasons.some((r) => r.code === 'incomplete-check'));
    assert.doesNotMatch(JSON.stringify(decision), /private query/);
    const plan = await call('propose-reslot');
    assert.match(plan.warnings.join(' '), problem === 'assets' ? /Assets refresh failed/ : /incomplete/);
  }
});

site('MCP · partner labels and minutes are shared only after checking their visibility', async () => {
  const job = item('b');
  job.labels.push('last-path-batch-0', 'last-path-downtime-10m');
  await enable();
  const report = await check();
  assert.match(report.warnings.join(' '), /OPS-1.*Ignored invalid labels/);
  assert.equal(report.partnerWork[0].downtimeMinutes, 10);
  job.security = true;
  const next = await check();
  assert.deepEqual(next.partnerWork, []);
  assert.doesNotMatch(JSON.stringify(next), /OPS-1|last-path-batch-0/);
});

site('MCP · service-only work retains its warning, pin and fix without disclosing Jira service names', async () => {
  await store.commitMap(withSpare, { tz: 'UTC' }, [window]);
  jira.fields.push({ id: 'customfield_477', name: 'Affected services', schema: { type: 'array', items: 'service-entity-field' } });
  const a = item(null);
  a.fields.customfield_477 = [{ id: 'a', name: 'unlisted service' }];
  a.labels.push('last-path-pinned');
  await enable();
  const explain = await call('explain-change', { issueKey: a.key });
  assert.equal(explain.verdict, 'unchecked');
  assert.equal(explain.pinned, true);
  assert.deepEqual(explain.items, []);
  assert.match(explain.warnings.join(' '), /this change names services.*Add the items/);
  const list = await call('list-collisions');
  assert.equal(list.changes[0].servicesOnly, true);
  assert.doesNotMatch(JSON.stringify([explain, list]), /unlisted service|no configuration items/);
  assert.equal((await call('map-health')).servicesOnlyCount, 1);
  const result = await call('suggest-safe-start', { issueKey: a.key });
  assert.equal(result.verdict, 'unchecked');
  assert.doesNotMatch(JSON.stringify(result), /unlisted service/);
  assert.equal((await suggest()).starts[0].start, time(start + 90 * minute));
  a.security = true;
  assert.equal((await call('map-health')).servicesOnlyCount, 0);
});

site('Find items · list or filter on item and service information, with a bounded reply on wide maps', async () => {
  const all = await call('find-items');
  assert.equal(all.total, map.cis.length);
  assert.deepEqual(all.items.find((i) => i.id === 'c').services, []);
  for (const [query, ids] of [['EAST server', ['a']], ['Shop', ['a', 'b']], ['absent', []]]) {
    const r = await call('find-items', { query });
    assert.equal(r.verdict, ids.length ? 'found' : 'not-found');
    assert.deepEqual(r.items.map((i) => i.id).sort(), ids);
  }
  const extra = Array.from({ length: 125 }, (_, i) => ({ id: 'disk-' + i, name: 'Array ' + i, dc: 'West', type: 'SSD' }));
  await store.commitMap({ ...map, cis: [...map.cis, ...extra] }, { tz: 'UTC' }, [window]);
  const wide = await call('find-items', { query: 'West SSD' });
  assert.equal(wide.total, extra.length);
  assert.ok(wide.items.length > 0 && wide.items.length <= 100);
  assert.equal(wide.truncated, true);
});

site('Find items · matching service names include every dependency and service ids disambiguate them', async () => {
  const services = [...map.services, { id: 'shop2', name: 'Shop', structure: 'ci:c' }];
  await store.commitMap({ ...map, services }, { tz: 'UTC', mapSource: 'assets', assets: { error: 'private diagnostic' } }, [window]);
  const byName = await call('find-items', { query: 'Shop' });
  assert.deepEqual(byName.items.map((row) => row.id), ['a', 'b', 'c']);
  assert.match(byName.warnings.join(' '), /Assets refresh failed.*Several services match/);
  assert.doesNotMatch(JSON.stringify(byName), /private diagnostic/);
  const byId = await call('find-items', { query: 'shop2' });
  assert.deepEqual(byId.items.map((row) => row.id), ['c']);
});

site('MCP · free text and invalid parameters cannot put ISO timestamps into prose', async () => {
  const a = item();
  a.summary = 'Work at ' + time(start);
  await enable();
  const info = await handlers.actExplainChange({ issueKey: a.key });
  json(info);
  assert.match(info, /Work at Tue, Jan 5, 02:00 UTC/);
  await call('propose-reslot', { scope: time(start) });
  await call('list-collisions', { scope: time(start) });
  await call('find-items', { query: time(start) });
});

site('MCP · the bound belongs to the cause in that interval, even when another outage takes over', async () => {
  await store.commitMap(map, { tz: 'UTC', bufferMin: 0 }, [window]);
  item('a', start, 240);
  item('b', start, 120).labels.push('last-path-downtime-10m');
  item('b', start + 120 * minute, 120);
  await enable();
  const [first, second] = (await check('a', start, 240)).existingOutages;
  assert.deepEqual([first.minutes, first.unfixed, first.maxMinutes], [120, true, 10]);
  assert.deepEqual([second.minutes, second.unfixed, second.maxMinutes], [120, undefined, undefined]);
});

site('Deployment gate · a solo no-spare note passes, a planned outage fails, a batch avoids it', async () => {
  item('a', start + day); await enable();
  await confirmGroup('pair', 1, 2);
  const reply = await handlers.actDeploymentGate({ configurationItems: 'a', start: time(start), durationMinutes: 60 });
  const clear = json(reply);
  assert.equal(clear.gate, 'pass');
  assert.deepEqual(clear.reasons, []);
  assert.equal(clear.nextStart, null);
  assert.deepEqual(clear.lastPaths[0].services, ['Shop']);
  assert.match(reply, /not an approval/i);
  const down = await gate('a,b');
  assert.equal(down.gate, 'fail');
  assert.deepEqual(down.reasons.map((r) => r.code), ['planned-outage']);
  assert.equal(down.nextStart, null);
  assert.equal((await gate('a,b', start, { batchSize: '1' })).gate, 'pass');
});

site('Deployment gate · hidden work counts, outage and lost spares have distinct causes and the same release', async () => {
  const hidden = item('b');
  hidden.security = true;
  await enable();
  await confirmGroup('pair', 1, 2);
  for (const [topology, expected] of [[map, 'outage'], [withSpare, 'no-redundancy']]) {
    await store.commitMap(topology, await store.getSettings(), [window]);
    const decision = await gate();
    assert.equal(decision.gate, 'fail');
    const reason = decision.reasons.find((r) => r.code === expected);
    assert.deepEqual(reason.services, ['Shop']);
    assert.match(reason.detail, /a work item you cannot see/);
    assert.doesNotMatch(JSON.stringify(decision), /OPS-1/);
    assert.equal(decision.nextStart.start, time(start + 90 * minute));
    assert.equal((await gate('a', Date.parse(decision.nextStart.start))).gate, 'pass');
  }
});

site('Deployment gate · the rollback must fit the window and stay out of freezes', async () => {
  const freeze = { id: 'stop', type: 'freeze', name: 'Month end', start: start + 65 * minute, end: start + 80 * minute };
  await store.commitMap(map, { tz: 'UTC' }, [window, freeze]);
  item('a', start + day); await enable();
  const blocked = await gate();
  assert.equal(blocked.gate, 'fail');
  assert.deepEqual(blocked.reasons.map((r) => r.code), ['freeze']);
  assert.equal(blocked.nextStart.start, time(freeze.end));
  const late = await gate('a', window.end - 75 * minute);
  assert.equal(late.gate, 'fail');
  assert.deepEqual(late.reasons.map((r) => r.code), ['outside-window']);
  assert.equal(late.nextStart, null);
});

site('Deployment gate · an existing outage of a touched service needs review even without a new collision', async () => {
  // A separate dependency takes Shop down on its own while the new work uses one side of a pair.
  const shop = { ...map.services[0], structure: { all: ['grp:pair', 'ci:c'] } };
  await store.commitMap({ ...map, services: [shop] }, { tz: 'UTC' }, [window]);
  item('c'); await enable();
  const checked = await check();
  assert.deepEqual(checked.collisions, []);
  assert.equal(checked.existingOutages[0].service, 'Shop');
  const decision = await gate();
  assert.equal(decision.gate, 'review');
  assert.deepEqual(decision.reasons.map((r) => r.code), ['existing-outage']);
  assert.deepEqual(decision.reasons[0].services, ['Shop']);
});

site('Deployment gate · unknown, partially mapped or unlinked items and absent maps never pass', async () => {
  for (const items of ['web-9', 'a,web-9', 'a,c', 'c']) {
    const decision = await gate(items);
    assert.equal(decision.gate, 'review', items);
    assert.ok(decision.reasons.length);
    if (items === 'web-9') {
      assert.equal(decision.reasons[0].code, 'not-checked');
      assert.equal(decision.error.code, 'unknown-item');
    }
  }
  await store.commitMap({ cis: [], services: [], groups: [] }, { tz: 'UTC' }, [window]);
  for (const result of [await gate(), await call('find-items')]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'no-map');
    if (result.tool === 'deployment-gate') assert.equal(result.gate, 'review');
  }
});

site('Deployment gate · skipped alternatives and pending demo refresh are reported in both views', async (_, advance) => {
  item('b');
  item('unknown', start + 91 * minute, 30);
  await enable();
  const reply = await handlers.actDeploymentGate({ configurationItems: 'a', start: time(start), durationMinutes: 60 });
  const data = json(reply);
  assert.equal(data.gate, 'fail');
  assert.ok(data.reasons.some((r) => r.code === 'incomplete-check' && r.detail.includes('Skipped starts')));
  assert.match(reply.split('\n\n')[0], /Skipped starts/);
  await evaluationDemo(advance);
  advance(5 * 24 * 60 * minute);
  const args = { configurationItems: 'web-4', start: 'Sunday 00:00', durationMinutes: 60 };
  const windowReply = await handlers.actCheckWindow(args);
  assert.equal(json(windowReply).verdict, 'unchecked');
  assert.match(windowReply.split('\n\n')[0], /demo needs a refresh/);
  assert.equal((await call('deployment-gate', args)).gate, 'review');
});

site('Safe start · an empty booking cannot become safe by supplying new-work inputs', async () => {
  const job = item();
  await store.putChange({ id: job.id, key: job.key, cis: [], start, end: start + 60 * minute });
  const response = await suggest('a', start, { issueKey: job.key });
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'unknown-item');
  assert.equal(response.verdict, 'unchecked');
});

site('MCP · a release between whole minutes keeps the exact local instant through rollback', async () => {
  const b = item('b');
  const end = start + 60 * minute + 30125;
  await store.putChange({ id: b.id, key: b.key, cis: ['b'], start, end, bufferMin: 30 });
  await confirmGroup('pair', 1, 2);
  const raw = time(start + 90 * minute);
  const args = { configurationItems: 'a', durationMinutes: 60 };
  const reply = await handlers.actDeploymentGate({ ...args, start: raw });
  const next = json(reply).nextStart;
  assert.equal(next.start, time(end + 30 * minute));
  assert.equal((await gate('a', Date.parse(next.start))).gate, 'pass');
  const search = await handlers.actSuggestSafeStart({ ...args, earliestStart: raw });
  assert.deepEqual(json(search).starts[0], next);
  for (const text of [reply, search]) assert.match(text.split('\n\n')[0], /03:30:30\.125 – 04:30:30\.125, rollback until 05:00:30\.125/);
});

site('MCP · exhausted budgets stop a check before it can suggest a start or pass a deployment', async () => {
  // Advance the fixture clock by more than an invocation per checkpoint, without waiting in real time.
  let current = now;
  Date.now.mock.mockImplementation(() => (current += 30_000));
  for (const result of [await gate(), await call('find-items'), await suggest()]) {
    assert.equal(result.ok, false, result.tool);
    assert.equal(result.error.code, 'time-limit', result.tool);
    if (result.tool === 'deployment-gate') assert.equal(result.gate, 'review');
  }
});

site('Safe start · the visible ITC-1 patch starts where the demo re-slot puts it, without retyping its details', async (_, advance) => {
  await evaluationDemo(advance);
  const issueKey = 'ITC-1';
  const result = await call('suggest-safe-start', { issueKey });
  const plan = await call('propose-reslot');
  const move = plan.moves.find((m) => m.key === issueKey);
  assert.deepEqual(result.items, ['pay-db-2']);
  assert.equal(result.starts[0].start, '2026-12-26T08:00:00.000Z'); // 03:00 in America/Bogota
  assert.equal(result.starts[0].start, move.to.start);
  assert.equal(result.starts[0].end, move.to.end);
  assert.equal(result.starts[0].minutes, 120);
  assert.equal(result.starts[0].rollbackEnd, '2026-12-26T10:30:00.000Z');
});

site('Safe start · replace the original, using its actual batch, duration and own rollback, not site defaults', async () => {
  // Leaving a second copy of this rolling job in the schedule can take both members of the pair down.
  const job = item('a,b', start, 73);
  job.labels.push('last-path-batch-1');
  await store.putChange({ id: job.id, key: job.key, cis: ['a', 'b'], start, end: start + 73 * minute, bufferMin: 11 });
  const result = await call('suggest-safe-start', { issueKey: job.key, earliestStart: time(start) });
  assert.equal((await suggest('a,b', start, { rolling: true, durationMinutes: 73 })).starts[0].start,
    time(start + (73 + 11) * minute), 'a separate job would have to wait for the original');
  assert.equal(result.batchSize, 1);
  assert.equal(result.rolling, true);
  assert.deepEqual(result.items, ['a', 'b']);
  assert.equal(result.starts[0].start, time(start));
  assert.equal(result.starts[0].minutes, 73);
  assert.equal(result.bufferMinutes, 11);
  assert.equal(result.starts[0].rollbackEnd, time(start + (73 + 11) * minute));
  job.labels.push('last-path-pinned');
  const pinned = await call('suggest-safe-start', { issueKey: job.key });
  assert.equal(pinned.ok, false);
  assert.match(pinned.warnings.join(' '), /pinned/);
});

site('Safe start · outside agent scenario permits only the expressly accepted solo Reporting outage', async (_, advance) => {
  await evaluationDemo(advance);
  const args = { configurationItems: 'san-b', durationMinutes: 60, earliestStart: 'Saturday 01:30' };
  for (const opts of [{}, { acceptPlannedOutage: 'no' }]) {
    const refusal = await handlers.actSuggestSafeStart({ ...args, ...opts });
    assert.match(refusal.split('\n\n')[0], /Reporting.*acceptPlannedOutage/s);
    const result = json(refusal);
    assert.equal(result.verdict, 'planned-outage');
    assert.deepEqual(result.starts, []);
    assert.deepEqual(result.acceptedPlannedOutages, []);
  }
  assert.equal((await call('suggest-safe-start', { ...args, acceptPlannedOutage: 'maybe' })).ok, false);
  const reply = await handlers.actSuggestSafeStart({ ...args, acceptPlannedOutage: 'yes' });
  const accepted = json(reply);
  assert.equal(accepted.verdict, 'planned-outage');
  assert.deepEqual(accepted.acceptedPlannedOutages, ['Reporting']);
  assert.equal(accepted.starts[0].start, '2026-12-26T08:00:00.000Z');
  assert.match(reply.split('\n\n')[0], /Reporting/);
  for (const slot of accepted.starts) {
    const checked = await check('san-b', Date.parse(slot.start));
    assert.deepEqual(checked.plannedOutages, ['Reporting']);
    assert.deepEqual(checked.collisions, []);
    assert.deepEqual(checked.exposures, []);
  }
});

site('Safe start · accepting downtime on one service cannot excuse a simultaneous lost spare elsewhere', async () => {
  // The engine's aggregate planned-outage verdict takes precedence over a no-redundancy finding.
  const services = [...withSpare.services, { id: 'solo', name: 'Solo', structure: 'ci:a' }];
  await store.commitMap({ ...withSpare, services }, { tz: 'UTC' }, [window]);
  item('b'); await enable();
  const r = await check();
  assert.deepEqual(r.plannedOutages, ['Solo']);
  assert.deepEqual(r.exposures[0].services, ['Shop']);
  const search = await suggest('a', start, { acceptPlannedOutage: 'yes' });
  assert.deepEqual(search.acceptedPlannedOutages, ['Solo']);
  assert.equal(search.starts[0].start, time(start + 90 * minute));
});

site('Safe start · P14 totals all four web patches, keeps rollback separate and prints local days', async (_, advance) => {
  await evaluationDemo(advance);
  const input = { configurationItems: 'web-1,web-2,web-3,web-4', rolling: true, durationMinutes: 4 * 30 };
  const reply = await handlers.actSuggestSafeStart(input);
  const result = json(reply);
  assert.equal(result.batchSize, 1);
  assert.deepEqual(result.lastPaths, []);
  assert.deepEqual(result.starts.map((s) => s.start), [
    '2026-12-26T05:00:00.000Z', '2026-12-27T05:00:00.000Z', '2027-01-01T03:00:00.000Z',
  ]);
  assert.ok(result.starts.every((s) => s.minutes === 120 && Date.parse(s.rollbackEnd) - Date.parse(s.end) === 30 * minute));
  assert.match(reply, /120 minutes in total, one item at a time/i);
  assert.match(reply, /rollback until 02:30/i);
  const overnight = await handlers.actSuggestSafeStart({ ...input, earliestStart: 'Thursday 22:00', durationMinutes: 110 });
  json(overnight);
  assert.match(overnight, /rollback until Fri, Jan 1, 00:20/i);
});

site('Safe start · incomplete new work names each missing input on one line', async () => {
  for (const [args, missing] of [[{}, /configurationItems.*durationMinutes.*issueKey/],
    [{ durationMinutes: 10 }, /configurationItems/], [{ configurationItems: 'a' }, /durationMinutes/]]) {
    const reply = await handlers.actSuggestSafeStart(args);
    assert.equal(json(reply).ok, false);
    const prose = reply.split('\n\n')[0].trim();
    assert.doesNotMatch(prose, /\n/);
    assert.match(prose, missing);
  }
});

site('Weekdays · a past time today goes to the next local week across DST, explicit dates and demo anchors stay fixed', (_, advance) => {
  const tz = 'America/New_York';
  const saturday = Date.UTC(2027, 2, 13, 5);
  advance(saturday + 12 * 60 * minute - now);
  assert.equal(parseWhen('Saturday 01:30', { tz }), Date.UTC(2027, 2, 20, 5, 30));
  assert.equal(parseWhen('Saturday 15:00', { tz }), Date.UTC(2027, 2, 13, 20));
  assert.equal(parseWhen('Saturday 01:30', { tz, saturday }), Date.UTC(2027, 2, 13, 6, 30));
  assert.equal(parseWhen('2027-03-13 01:30', { tz }), Date.UTC(2027, 2, 13, 6, 30));
  assert.ok(Number.isNaN(parseWhen('Sunday 02:30', { tz })));
});

site('Safe start · exact release after per-change rollback and a freeze, even with fractional minutes', async () => {
  const end = start + 103 * minute + 30000;
  await store.commitMap(withSpare, { tz: 'UTC', bufferMin: 20 }, [window,
    { id: 'freeze', name: 'Freeze', type: 'freeze', start: start + 95 * minute, end }]);
  const b = item('b');
  await store.putChange({ id: b.id, key: b.key, cis: ['b'], start, end: start + 60 * minute, bufferMin: 11 });
  assert.equal((await suggest()).starts[0].start, time(end));
  const clear = await suggest('a', start, { durationMinutes: 5 });
  assert.equal(clear.starts[0].start, time(end));
  const earlier = await suggest('a', start, { durationMinutes: 5, earliestStart: time(start - 60 * minute) });
  assert.equal(earlier.starts[0].start, time(end));
  await store.commitMap(withSpare, { tz: 'UTC', bufferMin: 19 }, [window,
    { id: 'freeze', name: 'Freeze', type: 'freeze', start: start + 95 * minute, end }]);
  assert.equal((await suggest('a', start, { durationMinutes: 5 })).starts[0].start, time(start + 71 * minute));
});

site('Safe start · refuses amber, permits a touching boundary and agrees with an exhaustive engine scan', async () => {
  const topology = { ...map, groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:c'] }] };
  await store.commitMap(topology, { tz: 'UTC', bufferMin: 7 }, [window]);
  item('b', start + 12 * minute, 24);
  item('c', start + 54 * minute, 35);
  await enable();
  const early = await check('a', start, 15);
  assert.equal(early.verdict, 'no-redundancy');
  let first;
  for (let i = 0; i < 150; i++) {
    const candidate = await check('a', start + i * minute, 15);
    if (candidate.verdict === 'safe') { first = candidate.start; break; }
  }
  assert.equal(first, time(start + 96 * minute));
  assert.equal((await suggest('a', start, { durationMinutes: 15 })).starts[0].start, first);
  assert.equal((await suggest('a', start + 278 * minute, { durationMinutes: 15 })).starts.length, 1);
  assert.equal((await suggest('a', start + 279 * minute, { durationMinutes: 15 })).verdict, 'no-start');
});

site('Safe start · using a group\'s own spare is a note, not a refusal', async () => {
  item('a', start + day); await enable();
  const answer = await handlers.actSuggestSafeStart({ configurationItems: 'a', earliestStart: time(start), durationMinutes: 60 });
  assert.match(answer, /During this work, Shop would depend on b\. This is the same at any start\./);
  for (const result of [await suggest('a'), await suggest('a,b', start, { batchSize: '1' })]) {
    assert.equal(result.verdict, 'safe');
    assert.equal(result.starts[0].start, time(start));
    assert.deepEqual(result.lastPaths[0].services, ['Shop']);
  }
  const reply = await handlers.actCheckWindow({ configurationItems: 'c', start: time(start), durationMinutes: 60 });
  assert.doesNotMatch(reply, /On its own: safe/);
  assert.equal(json(reply).verdict, 'unchecked');
  const partial = await handlers.actCheckWindow({ configurationItems: 'a,c', start: time(start), durationMinutes: 60 });
  assert.match(partial, /for the mapped services only/);
  assert.equal(json(partial).verdict, 'unchecked');
});

site('Safe start · batch size, unlinked or unknown items, no openings and ambiguous clock times', async () => {
  item('a', start + day); await enable();
  assert.equal((await suggest('a,b')).verdict, 'planned-outage');
  await store.commitMap(withSpare, await store.getSettings(), [window]);
  assert.equal((await suggest('a,b', start, { batchSize: '50%' })).batchSize, 1);
  assert.equal((await suggest('a,b', start, { batchSize: '50%' })).starts[0].start, time(start));
  for (const opts of [{ durationMinutes: 4 }, { durationMinutes: 5.5 }, { batchSize: '101%' }, { earliestStart: 'not a time' }]) {
    assert.equal((await suggest('a', start, opts)).ok, false);
  }
  const omittedStart = await call('suggest-safe-start', { configurationItems: 'a', durationMinutes: 60 });
  assert.deepEqual(await suggest('a', start, { earliestStart: '' }), omittedStart);
  for (const bad of ['a,c', 'a,unknown', 'unknown', 'c']) {
    assert.equal((await suggest(bad)).verdict, 'unchecked');
    assert.notEqual((await check(bad)).verdict, 'safe');
  }
  await store.commitMap(withSpare, { ...await store.getSettings(), tz: 'America/New_York' }, []);
  assert.equal((await suggest()).verdict, 'no-start');
  assert.match((await suggest('a', start, { earliestStart: '2027-11-07 01:30' })).warnings[0], /UTC offset/);
});

site('Safe start · weekly rules are materialized around the lower bound, including overnight work', async () => {
  const windowRules = [{ id: 'overnight', name: 'Overnight', weekday: 1, start: '23:00', end: '03:00' }];
  await store.commitMap(withSpare, { tz: 'America/Bogota', windowRules, freezes: [] }, []);
  item('a', start + day); await enable();
  const first = Date.parse('2027-03-02T00:30:00-05:00');
  const options = await suggest('a', first);
  assert.equal(options.starts.length, 3);
  assert.equal(options.starts[0].start, time(first));
  assert.ok(options.starts.every((s, i) => !i || s.start > options.starts[i - 1].start));
});

test('MCP · bounded blocks preserve complete sets and neutralize embedded fences, even on errors', async () => {
  const data = { verdict: 'outage', warnings: ['```json'], findings: Array.from({ length: 400 }, (_, i) =>
    ({ alternatives: [['OPS-' + i, '⚠'.repeat(300), 'OPS-40']] })) };
  const run = toolAction('check-window', (_, __, report) => { report(data); return '```json\n{}\n```\nDone.'; });
  const result = json(await run());
  assert.equal(result.truncated, true);
  assert.ok(result.findings.length && result.findings.length < 400);
  assert.deepEqual(result.findings, data.findings.slice(0, result.findings.length));
  const tooLong = toolAction('propose-reslot', (_, __, report) => {
    report({ ...data, verdict: 'proposed' }); return 'Proposed plan: 6 moves take outages from 3 to 0.';
  });
  const short = await tooLong();
  assert.equal(json(short).truncated, true);
  assert.doesNotMatch(short, /6 moves/);
  const refusal = await toolAction('list-collisions', () => { throw new Error('secret query'); })();
  assert.equal(json(refusal).error.code, 'failed');
  assert.doesNotMatch(refusal, /secret query/);
});

test('Deployment gate · a failed handler or a reply cut short at the byte limit cannot announce a pass', async () => {
  const failed = await toolAction('deployment-gate', () => { throw new Error('private details'); })();
  assert.doesNotMatch(failed, /private details/);
  assert.equal(json(failed).gate, 'review');
  const large = await toolAction('deployment-gate', (_, __, report) => {
    report({ gate: 'pass', verdict: 'safe', reasons: [], items: Array.from({ length: 5000 }, (_, i) => 'server-' + i) });
    return 'GATE · PASS.';
  })();
  const result = json(large);
  assert.equal(result.truncated, true);
  assert.equal(result.gate, 'review');
  assert.doesNotMatch(large, /GATE · PASS/);
});
