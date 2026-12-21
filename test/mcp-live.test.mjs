import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { runLiveTest } from '../scripts/mcp-live-test.mjs';

// The header alone lists every service the work touches. These names are not evidence
// of an outage unless the corresponding finding says so.
const demo = [
  'What-if · san-b down Sat, Jan 9, 01:30 – 02:30 (UTC), plus a 30-minute rollback buffer. Services affected — Payroll, Online store, Payments API, Warehouse scanning, Reporting.',
  'It fits inside the Saturday night window, rollback buffer included.',
  'Planned outage. This work takes Reporting down on its own.',
  'Outage · Sat, Jan 9, 01:30 – 03:00 (incl. 30-min rollback). Together with OPS-2, this work cuts every working path for Online store, Payments API, Warehouse scanning (san-a and san-b down).',
  'Outage · Sat, Jan 9, 01:30 – 03:00 (incl. 30-min rollback). Together with OPS-2, this work cuts every working path for Payroll (san-a and san-b down). The existing schedule already has this risk then.',
  'Nothing was saved.',
];
const answers = {
  'list-collisions': 'Last Path finds 1 real outage. OPS-7 + OPS-8',
  'check-window': demo.join('\n'),
  'explain-change': 'OPS-7 "Patch" takes down san-a. Services that depend on it: Store.',
  'what-if-move': 'What-if · OPS-7 moved from Saturday to Sunday. Nothing was saved.',
};
const tools = Object.keys(answers);
const content = (text) => ({ content: [{ type: 'text', text }] });

// Run the same entry point as the CLI without a listener, live clock, network or disk writes.
async function run(t, { names = tools, replies = {}, key, approval = 'approve', listError, stall } = {}) {
  const out = path.join('new', 'folder');
  const files = new Map(), called = [], logs = [];
  const timers = new Set(), signals = [];
  let created, approvalTimer, closed;
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(fs, 'mkdirSync', (dir, opts) => { created = dir === out && opts.recursive; });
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
    if (replies[params.name]) return replies[params.name](id);
    const text = answers[params.name.split('_')[0]];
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
  assert.equal(result.ok, exitCode === 0);
  return { exitCode, called, result, logs: logs.join('\n'), signals };
}

test('V28 V29 — four environment tools pass, using a listed key and releasing the timer', async (t) => {
  const names = tools.map((tool) => tool + '_development');
  const { exitCode, result, called } = await run(t, { names });
  assert.equal(exitCode, 0);
  assert.deepEqual(result.summary, { passed: 4, failed: 0, skipped: 0 });
  assert.deepEqual(called.map((c) => c.name), names);
  assert.deepEqual(called.slice(2).map((c) => c.arguments.issueKey), ['OPS-7', 'OPS-7']);
});

test('V28 — a lookalike is missing, failed outputs never supply keys, dependent calls are skipped', async (t) => {
  const names = ['extra-list-collisions', ...tools.slice(1)];
  const replies = { 'check-window': (id) => Response.json({ id, result: { ...content('OPS-7'), isError: true } }) };
  const { exitCode, result, called, logs } = await run(t, { names, replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 0, failed: 2, skipped: 2 });
  assert.deepEqual(called.map((c) => c.name), ['check-window']);
  assert.match(logs, /list-collisions failed tool not listed/);
  assert.match(logs, /check-window failed.*isError/);
  assert.match(logs, /explain-change skipped.*LP_KEY/);
});

test('V28 — even a run with only skips and no failed calls must exit nonzero', async (t) => {
  const replies = { 'list-collisions': (id) => Response.json({ id, result: content('Last Path finds 0 real outages.') }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 2, failed: 0, skipped: 2 });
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
  assert.deepEqual(result.summary, { passed: 0, failed: 4, skipped: 0 });
  for (const failure of ['JSON-RPC error', 'HTTP 503', 'empty or malformed', 'action refused']) assert.ok(logs.includes(failure));
});

test('V28 — a failed tools/list is distinguished from four skipped calls', async (t) => {
  const { exitCode, result } = await run(t, { listError: { message: 'unavailable' } });
  assert.equal(exitCode, 1);
  assert.match(result.error, /tools\/list/);
  assert.equal(result.summary.skipped, 4);
});

for (const approval of ['deny', 'timeout', 'busy']) {
  test(`V29 — approval ${approval} releases timer and writes a failed report`, async (t) => {
    const { exitCode, result, called } = await run(t, { approval });
    assert.equal(exitCode, 1);
    assert.match(result.error, /authorization failed|timed out|port busy/);
    assert.equal(called.length, 0);
    assert.equal(result.summary.skipped, 4);
  });
}

test('W25 — a successful reply with just a candidate line fails the demo, independently of transport', async (t) => {
  const text = 'What-if · san-b down Saturday. Planned outage. Nothing was saved.';
  const replies = { 'check-window': (id) => Response.json({ id, result: content(text) }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 1);
  assert.deepEqual(result.summary, { passed: 3, failed: 1, skipped: 0 });
  const check = result.calls[1];
  assert.equal(check.transport, 'passed');
  assert.deepEqual(check.demoChecks, { windowFit: false, sanACollision: false, payrollAlreadyDown: false });
});

for (const [missing, line, remove] of [
  ['windowFit', 1, 'fits inside'],
  ['sanACollision', 3, 'san-a'],
  ['sanACollision', 3, 'Warehouse scanning'],
  ['sanACollision', 3, 'Payments API'],
  ['sanACollision', 3, 'Online store'],
  ['payrollAlreadyDown', 4, 'Payroll'],
  ['payrollAlreadyDown', 4, 'already'],
]) {
  test(`W25 — the demo fails without "${remove}" in the corresponding finding`, async (t) => {
    const lines = [...demo];
    lines[line] = lines[line].replace(remove, 'missing');
    const replies = { 'check-window': (id) => Response.json({ id, result: content(lines.join('\n')) }) };
    const { exitCode, result } = await run(t, { replies });
    assert.equal(exitCode, 1);
    const check = result.calls[1];
    assert.equal(check.transport, 'passed');
    assert.equal(check.status, 'failed');
    assert.deepEqual(check.demoChecks, { windowFit: true, sanACollision: true, payrollAlreadyDown: true, [missing]: false });
    assert.match(check.reason, new RegExp(missing));
  });
}

test('W25 — the real check-window action on the seeded demo passes all content checks offline', async (t) => {
  await import('./backend/register.mjs');
  const { adminHandler, actCheckWindow } = await import('../src/index.js');
  const { __jira: jira, __kvs: kvs } = globalThis;
  kvs.clear();
  jira.issues.clear();
  jira.user = 'admin';
  jira.users = { admin: { admin: true, perms: { OPS: ['BROWSE_PROJECTS', 'CREATE_ISSUES'] } } };
  jira.asUserFails = jira.bulkFails = false;
  t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 6));
  const delays = t.mock.method(globalThis, 'setTimeout', (fn) => queueMicrotask(fn));
  const seed = await adminHandler.seed({ payload: { projectKey: 'OPS', tz: 'America/Bogota' } });
  delays.mock.restore();
  assert.equal(seed.ok, true, seed.error);
  const text = await actCheckWindow({ configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 });
  const replies = { 'check-window': (id) => Response.json({ id, result: content(text) }) };
  const { exitCode, result } = await run(t, { replies });
  assert.equal(exitCode, 0, text);
  assert.deepEqual(result.calls[1].demoChecks, { windowFit: true, sanACollision: true, payrollAlreadyDown: true });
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
    assert.deepEqual(result.summary, { passed: 0, failed: 0, skipped: 4 });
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
    assert.deepEqual(result.summary, { passed: 1, failed: 1, skipped: 2 });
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
