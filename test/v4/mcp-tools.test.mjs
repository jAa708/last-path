import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { site, item, enable, start, minute, now, time, jira, memory, store, map, svc, handlers, context } from '../v3/site.mjs';
import { toolAction } from '../../src/backend/toolReport.js';

const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const toolNames = manifest.split('\n  rovo:mcp:')[1].split('\n  function:')[0].split('tools:')[1]
  .trim().split(/\s*-\s+/).filter(Boolean);
const actions = {
  'list-collisions': 'actListCollisions', 'explain-change': 'actExplainChange', 'check-window': 'actCheckWindow',
  'what-if-move': 'actWhatIfMove', 'suggest-safe-start': 'actSuggestSafeStart', 'map-health': 'actMapHealth', 'propose-reslot': 'actProposeReslot',
};
function json(reply) {
  assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= 24_000);
  const [prose, body, trailing] = reply.split('```');
  assert.equal(reply.split('```').length, 3);
  assert.equal(trailing, '');
  assert.ok(prose.trim());
  assert.match(body, /^json\n/);
  const data = JSON.parse(body.slice(5));
  assert.equal(typeof data.truncated, 'boolean');
  assert.ok(Array.isArray(data.warnings));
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
const window = { name: 'Night', type: 'maintenance', id: 'slot', start, end: start + 300 * minute };
const withSpare = { ...map, cis: [...map.cis, { id: 'spare', name: 'Third server' }],
  groups: [{ ...map.groups[0], of: [...map.groups[0].of, 'ci:spare'] }] };

test('MCP exposes exactly the seven GET actions, also bound to CAB Prep, with the same required inputs', () => {
  assert.deepEqual(toolNames, Object.keys(actions));
  const agent = manifest.split('\n      actions:')[1].split('\n  action:')[0];
  const specs = manifest.split('\n  action:')[1].split('\n  rovo:mcp:')[0].split('\n    - key: ').slice(1);
  const required = {
    'explain-change': ['issueKey'], 'what-if-move': ['issueKey', 'newStart'],
    'check-window': ['configurationItems', 'start', 'durationMinutes'],
    'suggest-safe-start': ['configurationItems', 'durationMinutes', 'earliestStart'],
    'apply-reslot': ['planId', 'moveIds'],
  };
  assert.equal(specs.length, 9);
  for (const spec of specs) {
    const name = spec.split('\n')[0];
    assert.ok(agent.includes('- ' + name));
    const verb = spec.match(/actionVerb: (\w+)/)[1];
    if (name in actions) {
      assert.equal(verb, 'GET');
      assert.ok(manifest.includes('handler: index.' + actions[name]));
    } else assert.equal(verb, name === 'apply-reslot' ? 'UPDATE' : 'CREATE');
    const inputs = spec.split('inputs:')[1].split(/\n {8}(?=\w)/).slice(1);
    assert.deepEqual(inputs.filter((i) => i.includes('required: true')).map((i) => i.split(':')[0]), required[name] || []);
  }
  assert.match(manifest, /final fenced JSON block.*Never display it to people/);
});

site('MCP · the seven demo calls match the skill, use visible keys and leave Jira unchanged', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const original = structuredClone([...jira.issues]);
  jira.log.length = 0;
  const list = await call('list-collisions', { scope: 'Saturday' });
  assert.equal(list.truncated, true);
  assert.ok(list.lastPaths.some((p) => p.moreServices > 0));
  assert.match(list.warnings.join(' '), /shortened/);
  assert.equal(list.totals.collisions, 3);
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
  const move = await call('what-if-move', { issueKey: patch, newStart: 'Saturday 03:00' });
  assert.equal(move.verdict, 'safe');
  assert.equal(move.start, '2027-01-09T08:00:00.000Z');
  const what = await call('check-window', { configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 });
  assert.equal(what.windowFit, true);
  assert.deepEqual(what.plannedOutages, ['Reporting']);
  assert.deepEqual(what.collisions.find((e) => !e.already).services, ['Online store', 'Payments API', 'Warehouse scanning']);
  assert.equal(what.collisions[0].minutes, 90);
  assert.equal(what.costAtRisk, (45000 + 36000 + 18000) * 90 / 60);
  assert.deepEqual(Object.fromEntries(what.existingOutages.map((e) => [e.service, e.alternatives])), {
    Payroll: [['OPS-1', 'OPS-2']], 'Customer login (SSO)': [['OPS-3', 'OPS-4']], 'HR portal': [['OPS-3', 'OPS-4']],
  });
  const san = await suggest('san-b', start, { earliestStart: 'Saturday 01:30' });
  assert.equal(san.verdict, 'planned-outage');
  assert.deepEqual(san.starts, []);
  const web = await suggest('web-4', start, { earliestStart: 'Saturday 03:00' });
  assert.equal(web.starts.length, 3);
  assert.deepEqual(web.starts[0], { start: '2027-01-10T05:00:00.000Z', end: '2027-01-10T06:00:00.000Z',
    window: 'Sunday night window', minutes: 60, rollbackEnd: '2027-01-10T06:30:00.000Z' });
  assert.equal((await check('web-4', Date.parse(web.starts[0].start))).verdict, 'safe');
  const health = await call('map-health');
  assert.deepEqual(health.singlePoints[0].cis, ['dwh-1', 'san-b']);
  assert.equal(health.blastRadius[0].ci, 'san-b');
  const service = await call('map-health', { service: 'Online store' });
  assert.ok(service.items.includes('web-4') && !service.items.includes('dwh-1'));
  const p = await call('propose-reslot', { accountId: 'different', moveIds: 'all' });
  assert.equal(p.applied, false);
  assert.equal(p.before.collisions, 3);
  assert.equal(p.after.collisions, 0);
  // The two SSO reboots get exact 40-minute times; other moves keep their booked length.
  assert.deepEqual(p.moves.filter((m) => m.kind === 'exact').map((m) => m.to.minutes), [40, 40]);
  assert.match(p.planId, /^plan-/);
  assert.equal(Date.parse(p.expires), now + 3600000);
  await assert.rejects(svc.apply({ accountId: 'different' }, p.planId), /only|person|own/i);
  assert.deepEqual([...jira.issues], original);
  assert.deepEqual(jira.log.filter((r) => ['PUT', 'DELETE', 'PATCH'].includes(r.method) ||
    (r.method === 'POST' && /\/issue(?:$|\/\d+\/)/.test(r.path))), []);
});

site('MCP · even refusals have a single valid block and ambiguous input never chooses a change', async () => {
  item(); await enable();
  const legacy = await call('check-window', { configurationItems: 'a', start: time(start) });
  assert.equal(legacy.verdict, 'unchecked');
  assert.match(legacy.warnings.join(' '), /Duration not supplied/);
  for (const [tool, args] of [
    ['check-window', {}], ['what-if-move', {}], ['explain-change', { issueKey: 'OPS-1,OPS-2' }],
    ['list-collisions', { scope: '```json\n{}\n```' }], ['map-health', { service: 'Absent' }],
    ['suggest-safe-start', { configurationItems: 'a', earliestStart: time(start) }],
  ]) {
    const data = await call(tool, args);
    assert.equal(data.ok, false);
    assert.equal(data.verdict, 'unchecked');
    assert.ok(data.warnings.length);
  }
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
    await handlers.actWhatIfMove({ ...visible, newStart: time(start) }), await handlers.actProposeReslot({}, { principal: context })]) {
    json(reply);
    assert.doesNotMatch(reply, /OPS-2|never show this/);
  }
  const simulation = await check();
  assert.deepEqual(simulation.collisions[0].alternatives, [['a work item you cannot see'], [other.key]]);
  assert.ok(simulation.existingOutages[0].alternatives.every((set) => set.length === 2 && set.includes(a.key)));
  assert.doesNotMatch(JSON.stringify(simulation), /OPS-2|never show this/);
  jira.bulkFails = jira.asUserFails = true;
  assert.equal((await suggest()).verdict, 'unchecked');
  assert.ok((await call('list-collisions')).warnings.some((s) => /visibility/.test(s)));
  const denied = await check();
  assert.doesNotMatch(JSON.stringify(denied), /OPS-/);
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
  assert.equal((await suggest()).starts[0].start, time(start + 90 * minute));
  a.security = true;
  assert.equal((await call('map-health')).servicesOnlyCount, 0);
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

site('Safe start · work that leaves a single point by itself cannot be fixed by changing the time', async () => {
  for (const result of [await suggest('a'), await suggest('a,b', start, { batchSize: '1' })]) {
    assert.equal(result.verdict, 'no-redundancy');
    assert.deepEqual(result.starts, []);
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
  assert.equal((await suggest('a,b')).verdict, 'planned-outage');
  await store.commitMap(withSpare, { tz: 'UTC' }, [window]);
  assert.equal((await suggest('a,b', start, { batchSize: '50%' })).batchSize, 1);
  assert.equal((await suggest('a,b', start, { batchSize: '50%' })).starts[0].start, time(start));
  for (const opts of [{ durationMinutes: 4 }, { durationMinutes: 5.5 }, { batchSize: '101%' }, { earliestStart: '' }]) {
    assert.equal((await suggest('a', start, opts)).ok, false);
  }
  for (const bad of ['a,c', 'a,unknown', 'unknown', 'c']) {
    assert.equal((await suggest(bad)).verdict, 'unchecked');
    assert.notEqual((await check(bad)).verdict, 'safe');
  }
  await store.commitMap(withSpare, { tz: 'America/New_York' }, []);
  assert.equal((await suggest()).verdict, 'no-start');
  assert.match((await suggest('a', start, { earliestStart: '2027-11-07 01:30' })).warnings[0], /UTC offset/);
});

site('Safe start · weekly rules are materialized around the lower bound, including overnight work', async () => {
  const windowRules = [{ id: 'overnight', name: 'Overnight', weekday: 1, start: '23:00', end: '03:00' }];
  await store.commitMap(withSpare, { tz: 'America/Bogota', windowRules, freezes: [] }, []);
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
    report({ ...data, planId: 'plan-secret' }); return 'Plan plan-secret';
  });
  const short = await tooLong();
  assert.equal(json(short).truncated, true);
  assert.doesNotMatch(short, /plan-secret/);
  const refusal = await toolAction('list-collisions', () => { throw new Error('secret query'); })();
  assert.equal(json(refusal).ok, false);
  assert.doesNotMatch(refusal, /secret query/);
});
