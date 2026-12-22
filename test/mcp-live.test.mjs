import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { runLiveTest } from '../scripts/mcp-live-test.mjs';

const demo = {
  'list-collisions': { totals: { collisions: 3 }, findings: ['Payroll', 'Online store', 'HR portal'].map((name) =>
    ({ verdict: 'outage', services: [{ name, alternatives: [['OPS-7', 'OPS-8']] }] })), changes: [{ key: 'OPS-7', items: ['pay-db-2'] }] },
  'check-window': { windowFit: true, window: 'Saturday window', plannedOutages: ['Reporting'],
    collisions: [{ services: ['Online store', 'Payments API', 'Warehouse scanning'], alternatives: [['OPS-8']], cuts: [['san-a', 'san-b']], already: false },
      { services: ['Payroll'], already: true }], existingOutages: [{ service: 'Payroll', alternatives: [['OPS-7', 'OPS-8']] }] },
  'explain-change': { issueKey: 'OPS-7', services: ['Payroll'] },
  'what-if-move': { issueKey: 'OPS-7', from: { start: '2027-01-09T01:00Z' }, start: '2027-01-09T03:00Z', windowFit: true },
  'suggest-safe-start': { verdict: 'safe', items: ['web-4'], bufferMinutes: 30, earliestStart: '2027-01-09T03:00Z',
    starts: [{ start: '2027-01-10T00:00Z', end: '2027-01-10T01:00Z', rollbackEnd: '2027-01-10T01:30Z', window: 'Sunday window' }] },
  'map-health': { singlePoints: [{ serviceName: 'Reporting', cis: ['san-b'], items: ['san-b'] }],
    blastRadius: [{ ci: 'san-b', item: 'san-b', down: ['Reporting'] }] },
  'propose-reslot': { applied: false, moves: [{ key: 'OPS-7' }], before: { collisions: 3 }, after: { collisions: 0 } },
  'find-items': { verdict: 'found', items: [{ id: 'san-b', services: ['Reporting'] }] },
  'deployment-gate': { gate: 'fail', reasons: [{ code: 'outage', services: ['Online store'] }],
    start: '2027-01-09T04:00Z', bufferMinutes: 30,
    nextStart: { start: '2027-01-10T00:00Z', end: '2027-01-10T01:00Z', rollbackEnd: '2027-01-10T01:30Z', window: 'Sunday window' } },
  'look-back': { sample: true, read: 232, checked: 232, outages: 4,
    findings: Array.from({ length: 4 }, () => ({ services: ['Payroll'], changes: [{ key: 'SAMPLE-1' }, { key: 'SAMPLE-2' }] })) },
  'draft-service-map': { draftId: 'draft', addedServices: [{ id: 'invoicing', name: 'Invoicing' }],
    counts: { added: { services: 1, groups: 0, cis: 0 }, changed: { services: 0, groups: 0, cis: 0 } } },
};
const refusal = { ok: false, verdict: 'unchecked', warnings: ['Unknown item web-9.'],
  error: { code: 'unknown-item', field: 'configurationItems', retryable: false } };
const tools = Object.keys(demo);
const message = (tool, fields) => 'Demo · OPS-9\n\n```json\n' + JSON.stringify({ tool, ok: true, verdict: 'outage',
  warnings: [], truncated: false, ...fields }) + '\n```';
const answers = Object.fromEntries(tools.map((name) => [name, message(name, demo[name])]));
const content = (text) => ({ content: [{ type: 'text', text }] });

// Run the same entry point as the CLI without a listener, live clock, network or disk writes.
async function run(t, { names = tools, replies = {}, key, approval = 'approve', listError, stall } = {}) {
  const out = path.join('new', 'folder');
  const files = new Map(), called = [], logs = [];
  const timers = new Set(), signals = [];
  let created, approvalTimer, closed;
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(fs, 'mkdirSync', (dir, opts) => { created = dir === out && opts.recursive; });
  t.mock.method(fs, 'existsSync', () => false);
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    assert.ok(created);
    files.set(file, data);
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const timer = { fn, ms };
    timers.add(timer);
    if (ms === 15 * 60 * 1000) approvalTimer = timer;
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id));
  function hang() {
    // Simulate a request or reader that never settles, even on abort. Advance only
    // the network timer, with no dependence on wall-clock time.
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.ok(timer.ms > 0 && timer.ms < 15 * 60 * 1000);
    timer.fn();
    return new Promise(() => {});
  }
  t.mock.method(http, 'createServer', (handler) => {
    const srv = new EventEmitter();
    srv.close = () => { closed = true; };
    srv.listen = () => {
      if (approval === 'timeout') return approvalTimer.fn();
      if (approval === 'busy') return srv.emit('error', new Error('port busy'));
      const state = new URL(files.get(path.join(out, 'AUTH_URL.txt'))).searchParams.get('state');
      const query = approval === 'approve' ? 'code=granted' : 'error=denied';
      handler({ url: `/callback?state=${state}&${query}` }, { writeHead() {}, end() {} });
    };
    return srv;
  });
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    signals.push(opts.signal);
    const packet = typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
    const step = packet.params?.name || packet.method || url;
    if (stall?.step === step) {
      if (stall.part === 'fetch') return hang();
      if (stall.part === 'stream') {
        return new Response(new ReadableStream({ pull: hang }), { headers: { 'content-type': 'text/event-stream' } });
      }
      return { ok: true, headers: new Headers(), json: hang, text: hang };
    }
    if (url === 'metadata') return Response.json({ authorization_servers: ['https://issuer.invalid'] });
    if (stall?.step.endsWith('/.well-known/openid-configuration') && url.endsWith('/.well-known/oauth-authorization-server')) {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith('/.well-known/oauth-authorization-server')) return Response.json({
      registration_endpoint: 'register', authorization_endpoint: 'https://issuer.invalid/authorize', token_endpoint: 'token',
    });
    if (url === 'register') return Response.json({ client_id: 'client' });
    if (url === 'token') return Response.json({ access_token: 'fake-token' });
    const { id, method, params } = packet;
    if (method === 'ping') return new Response(null, { status: 401, headers: { 'www-authenticate': 'resource_metadata="metadata"' } });
    if (method === 'initialize') return Response.json({ id, result: { protocolVersion: '2025-06-18' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return Response.json(listError ? { id, error: listError }
      : { id, result: { tools: names.map((name) => ({ name })) } });
    assert.equal(method, 'tools/call');
    called.push(params);
    const probe = params.arguments.configurationItems === 'web-9';
    const reply = replies[probe ? 'refusal' : params.name];
    if (reply) return reply(id, params.arguments);
    const text = probe ? message('check-window', refusal) : answers[params.name.split('_')[0]];
    return new Response(`data: ${JSON.stringify({ id, result: content(text) })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const exitCode = await runLiveTest(out, key);
  assert.equal(timers.size, 0);
  if (files.has(path.join(out, 'AUTH_URL.txt'))) {
    assert.ok(approvalTimer);
    assert.ok(closed);
  }
  const json = files.get(path.join(out, 'result.json'));
  assert.doesNotMatch(json + logs.join('\n'), /fake-token/);
  const result = JSON.parse(json);
  const saved = [...files.keys()].find((name) => /docs[\\/]mcp-live-run-\d{4}-\d\d-\d\d\.json$/.test(name));
  if (result.ok) assert.equal(files.get(saved), json);
  else assert.equal(saved, undefined);
  assert.equal(result.ok, exitCode === 0);
  return { exitCode, called, result, logs: logs.join('\n'), signals };
}

test('V28 V29 — eleven environment tools and an expected refusal pass, using a listed key and releasing the timer', async (t) => {
  const names = tools.map((tool) => tool + '_development');
  const { exitCode, result, called } = await run(t, { names });
  assert.equal(exitCode, 0);
  assert.deepEqual(result.summary, { passed: 12, failed: 0, skipped: 0 });
  assert.deepEqual(called.map((c) => c.name), [...names, 'check-window_development']);
  assert.deepEqual(called.at(-1).arguments, { configurationItems: 'web-9', start: 'Saturday 01:30', durationMinutes: 60 });
  assert.deepEqual(called.slice(2, 4).map((c) => c.arguments.issueKey), ['OPS-7', 'OPS-7']);
});

test('V28 — a lookalike is missing, failed outputs never supply keys, dependent calls are skipped', async (t) => {
  const names = ['extra-list-collisions', ...tools.slice(1)];
  const replies = { 'check-window': (id) => Response.json({ id, result: { ...content('OPS-7'), isError: true } }) };
  const { exitCode, result, called, logs } = await run(t, { names, replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 8, failed: 2, skipped: 2 });
  assert.deepEqual(called.map((c) => c.name), ['check-window', ...tools.slice(4), 'check-window']);
  assert.match(logs, /list-collisions failed tool not listed/);
  assert.match(logs, /check-window failed.*isError/);
  assert.match(logs, /explain-change skipped.*LP_KEY/);
});

test('V28 — even a run with no visible Payroll key and no failed calls must exit nonzero', async (t) => {
  const replies = { 'list-collisions': (id) => Response.json({ id, result: content(message('list-collisions', { ...demo['list-collisions'], changes: [] })) }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 10, failed: 0, skipped: 2 });
});

test('V28 — RPC error, bad HTTP, empty result and text refusal each fail, LP_KEY still allows all attempts', async (t) => {
  const replies = {
    'list-collisions': (id) => Response.json({ id, error: { message: 'unavailable' } }),
    'check-window': () => new Response(null, { status: 503 }),
    'explain-change': (id) => Response.json({ id, result: content(' ') }),
    'what-if-move': (id) => Response.json({ id, result: content('OPS-7 is not in the Last Path change schedule.') }),
  };
  const { exitCode, result, called, logs } = await run(t, { replies, key: 'ops-7' });
  assert.equal(exitCode, 1);
  assert.equal(called[3].arguments.issueKey, 'OPS-7');
  assert.deepEqual(result.summary, { passed: 8, failed: 4, skipped: 0 });
  for (const failure of ['JSON-RPC error', 'HTTP 503', 'empty or malformed', 'action refused']) assert.ok(logs.includes(failure));
});

test('V28 — a failed tools/list is distinguished from twelve skipped calls', async (t) => {
  const { exitCode, result } = await run(t, { listError: { message: 'unavailable' } });
  assert.equal(exitCode, 1);
  assert.match(result.error, /tools\/list/);
  assert.equal(result.summary.skipped, 12);
});

for (const approval of ['deny', 'timeout', 'busy']) {
  test(`V29 — approval ${approval} releases timer and writes a failed report`, async (t) => {
    const { exitCode, result, called } = await run(t, { approval });
    assert.equal(exitCode, 1);
    assert.match(result.error, /authorization failed|timed out|port busy/);
    assert.equal(called.length, 0);
    assert.equal(result.summary.skipped, 12);
  });
}

test('W25 — a successful reply with just a candidate line fails the demo, independently of transport', async (t) => {
  const text = 'What-if · san-b down Saturday. Planned outage. Nothing was saved.';
  const replies = { 'check-window': (id) => Response.json({ id, result: content(text) }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 11, failed: 1, skipped: 0 });
  const check = result.calls[1];
  assert.equal(check.transport, 'passed');
  assert.match(check.reason, /JSON block/);
});

for (const [missing, field, remove] of [
  ['windowFit', 'windowFit', true],
  ['sanACollision', 'collisions', 'san-a'],
  ['sanACollision', 'collisions', 'Warehouse scanning'],
  ['sanACollision', 'collisions', 'Payments API'],
  ['sanACollision', 'collisions', 'Online store'],
  ['payrollAlreadyDown', 'collisions', 'Payroll'],
  ['payrollAlreadyDown', 'collisions', 'already":true'],
  ['payrollAlreadyDown', 'existingOutages', 'Payroll'],
  ['plannedReporting', 'plannedOutages', 'Reporting'],
]) {
  test(`W25 — the demo fails without "${remove}" in ${field}`, async (t) => {
    const fields = structuredClone(demo['check-window']);
    fields[field] = remove === true ? false : JSON.parse(JSON.stringify(fields[field]).replace(remove, remove.includes('":') ? 'already":false' : 'missing'));
    const replies = { 'check-window': (id) => Response.json({ id, result: content(message('check-window', fields)) }) };
    const { exitCode, result } = await run(t, { replies });
    assert.equal(exitCode, 1);
    const check = result.calls[1];
    assert.equal(check.transport, 'passed');
    assert.equal(check.status, 'failed');
    assert.deepEqual(check.demoChecks, { windowFit: true, sanACollision: true, payrollAlreadyDown: true, plannedReporting: true, [missing]: false });
    assert.match(check.reason, new RegExp(missing));
  });
}

test('The web-9 probe accepts a structured refusal even when the server also sets isError', async (t) => {
  const replies = { refusal: (id) => Response.json({ id, result: { ...content(message('check-window', refusal)), isError: true } }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 0);
  assert.equal(result.calls.at(-1).result.result.isError, true);
});

for (const [label, action, fields] of [
  ['unexpected success', 'refusal', demo['check-window']],
  ['wrong refusal code', 'refusal', { ...refusal, error: { ...refusal.error, code: 'failed' } }],
  ['truncated CAB list', 'list-collisions', { ...demo['list-collisions'], truncated: true }],
  ['wrong item', 'find-items', { items: [{ id: 'san-a', services: ['Reporting'] }] }],
  ['missing outage', 'deployment-gate', { ...demo['deployment-gate'], reasons: [] }],
  ['missing alternative', 'deployment-gate', { ...demo['deployment-gate'], nextStart: null }],
]) {
  test(`The live test rejects ${label} despite a valid transport`, async (t) => {
    const tool = action === 'refusal' ? 'check-window' : action;
    const replies = { [action]: (id) => Response.json({ id, result: content(message(tool, fields)) }) };
    const { exitCode, result } = await run(t, { replies, key: 'OPS-7' });
    assert.equal(exitCode, 1);
    assert.deepEqual(result.summary, { passed: 11, failed: 1, skipped: 0 });
    assert.equal(result.calls.find((c) => c.status === 'failed').transport, 'passed');
  });
}

test('W25 — all eleven real actions and a refusal on the seeded demo pass the transcript checks offline', async (t) => {
  await import('./backend/register.mjs');
  const actions = await import('../src/index.js');
  const { __jira: jira, __kvs: kvs } = globalThis;
  kvs.clear();
  jira.issues.clear();
  jira.user = 'admin';
  jira.users = { admin: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES'] } } };
  jira.counters = { OPS: 41 };
  jira.asUserFails = jira.bulkFails = false;
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 6));
  t.mock.method(performance, 'now', () => 0);
  const delays = t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
  const seed = await actions.adminHandler.seed({ payload: { projectKey: 'OPS', tz: 'America/Bogota' } });
  delays.mock.restore();
  assert.equal(seed.ok, true, seed.error);
  const replies = {};
  const handlers = ['actListCollisions', 'actCheckWindow', 'actExplainChange', 'actWhatIfMove', 'actSuggestSafeStart',
    'actMapHealth', 'actProposeReslot', 'actFindItems', 'actDeploymentGate', 'actLookBack', 'actDraftServiceMap'];
  for (const [i, tool] of tools.entries()) replies[tool] = async (id, args) => {
    const answer = await actions[handlers[i]](args, { principal: { accountId: 'admin' } });
    return Response.json({ id, result: content(answer) });
  };
  replies.refusal = replies['check-window'];
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 0, JSON.stringify(result.calls.map((c) => c.reason)));
  assert.deepEqual(result.calls.at(-1).demoChecks, { refused: true, unknownItem: true });
  assert.equal(result.calls[2].args.issueKey, 'OPS-42');
  const guide = fs.readFileSync(new URL('../docs/mcp.md', import.meta.url), 'utf8');
  const examples = [...guide.matchAll(/^\| `([\w-]+)` \| `(\{.*?\})` \|/gm)];
  assert.equal(examples.length, tools.length);
  assert.deepEqual(examples.map(([, tool]) => tool).sort(), [...tools].sort());
  for (const [, tool, example] of examples) {
    const args = JSON.parse(example.replace('ITC-1', 'OPS-42'));
    assert.deepEqual(args, result.calls.find((c) => c.tool === tool).args);
  }
  assert.deepEqual(result.calls[1].demoChecks, { windowFit: true, sanACollision: true, payrollAlreadyDown: true, plannedReporting: true });

  // Replay the skill's three calls against the same real handlers. Its local
  // Sunday example must be the exact instant suggested by the Saturday gate.
  const skill = fs.readFileSync(new URL('../skills/last-path-cab/SKILL.md', import.meta.url), 'utf8');
  const story = [...skill.matchAll(/^\| `([\w-]+)` \| `(\{.*?\})` \|/gm)];
  assert.deepEqual(story.map(([, tool]) => tool), ['find-items', 'deployment-gate', 'deployment-gate']);
  const answers = [];
  for (const [, tool, args] of story) {
    const reply = await replies[tool](1, JSON.parse(args));
    const text = (await reply.json()).result.content[0].text;
    const data = JSON.parse(text.split('```')[1].slice(5));
    assert.equal(data.ok, true);
    assert.equal(data.truncated, false);
    answers.push(data);
  }
  const [lookup, blocked, clear] = answers;
  assert.deepEqual(lookup.items.map((item) => item.id), ['web-4']);
  assert.deepEqual(blocked.items, [lookup.items[0].id]);
  assert.equal(blocked.gate, 'fail');
  assert.ok(blocked.reasons.some((r) => r.code === 'existing-outage' && r.services.includes('Online store')));
  assert.equal(clear.gate, 'pass');
  assert.deepEqual(clear.items, blocked.items);
  assert.equal(clear.start, blocked.nextStart.start);
  assert.equal(clear.end, blocked.nextStart.end);
  assert.equal(clear.rollbackEnd, blocked.nextStart.rollbackEnd);
});

for (const [step, part] of [
  ['ping', 'fetch'],
  ['metadata', 'body'],
  ['https://issuer.invalid/.well-known/oauth-authorization-server', 'fetch'],
  ['https://issuer.invalid/.well-known/openid-configuration', 'body'],
  ['register', 'body'],
  ['token', 'body'],
  ['initialize', 'body'],
  ['notifications/initialized', 'fetch'],
  ['tools/list', 'fetch'],
]) {
  test(`W20 — timeout during ${step} ${part} writes a failed setup report`, async (t) => {
    const { exitCode, result, signals } = await run(t, { stall: { step, part } });
    assert.equal(exitCode, 1);
    assert.match(result.error, /timed out/);
    assert.deepEqual(result.summary, { passed: 0, failed: 0, skipped: 12 });
    assert.ok(signals.every((s) => s.aborted));
  });
}

for (const part of ['fetch', 'body', 'stream']) {
  test(`W20 — stalled tool ${part} fails once and independent calls continue`, async (t) => {
    const { exitCode, result, signals } = await run(t, { stall: { step: 'list-collisions', part } });
    assert.equal(exitCode, 1);
    assert.match(result.calls[0].reason, /timed out/);
    assert.equal(result.calls[0].transport, 'failed');
    assert.equal(result.calls[1].status, 'passed');
    assert.deepEqual(result.summary, { passed: 9, failed: 1, skipped: 2 });
    assert.ok(signals.every((s) => s.aborted));
  });
}

test('W20 — a split SSE reply is read by id and released without waiting for the connection to close', async (t) => {
  let cancelled = false;
  const replies = { 'check-window': (id) => {
    const bytes = new TextEncoder().encode(`: keepalive\r\n\r\ndata: {"id":99}\r\n\r\ndata: {"id":${id},\r\ndata: "result":${JSON.stringify(content(answers['check-window']))}}\r\n\r\n`);
    return new Response(new ReadableStream({
      start(controller) {
        // Split across a UTF-8 character and across the end of an event.
        const middle = bytes.indexOf(0xc2) + 1;
        controller.enqueue(bytes.slice(0, middle));
        controller.enqueue(bytes.slice(middle, -1));
        controller.enqueue(bytes.slice(-1));
        setImmediate(() => { if (!cancelled) controller.error(new Error('still waiting for EOF')); });
      },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  } };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 0, result.calls[1].reason);
  assert.ok(cancelled);
});
