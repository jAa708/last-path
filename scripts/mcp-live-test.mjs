// Minimal MCP client for a live test of Last Path's rovo:mcp tools (OAuth 2.1 + PKCE, dynamic client registration,
// streamable HTTP). The access token lives only in memory and is never printed or written.
// Usage: node scripts/mcp-live-test.mjs [private-working-folder] (optional LP_KEY override).
// AUTH_URL.txt and result.json stay in the working folder. A complete demo
// also produces docs/mcp-live-run-YYYY-MM-DD.json. Use a demo-only site.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER = process.env.LP_MCP_URL || 'https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd';
const PORT = 33417;
const REDIRECT = `http://localhost:${PORT}/callback`;
const REQUEST_MS = 60_000;
const DOCS = fileURLToPath(new URL('../docs/', import.meta.url));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class RequestTimeout extends Error {}

// One deadline covers both headers and the body. Race the whole read so the report
// can finish even if a reader never settles. Abort also releases unused bodies
// (the challenge, notifications, or an event stream after the matching reply).
async function request(step, url, options = {}, read = (r) => r.json()) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RequestTimeout(`${step} timed out after ${REQUEST_MS / 1000}s`)), REQUEST_MS);
  });
  try {
    const response = fetch(url, { ...options, signal: controller.signal }).then(read);
    return await Promise.race([response, deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function discover() {
  const r = await request('MCP challenge', SERVER, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
  }, (reply) => reply);
  const www = r.headers.get('www-authenticate') || '';
  log('unauthenticated status', r.status);
  const m = www.match(/resource_metadata="([^"]+)"/);
  const prmUrl = m ? m[1] : `${new URL(SERVER).origin}/.well-known/oauth-protected-resource${new URL(SERVER).pathname}`;
  const prm = await request('resource metadata', prmUrl);
  const as = (prm.authorization_servers || [])[0];
  if (!as) throw new Error(`no authorization server in ${prmUrl}`);
  const asMetaUrl = `${as.replace(/\/$/, '')}/.well-known/oauth-authorization-server`;
  let meta;
  try {
    meta = await request('authorization metadata', asMetaUrl, {}, (x) => x.ok ? x.json() : null);
  } catch (error) {
    // Keep OpenID discovery as a fallback for unavailable OAuth metadata.
    if (error instanceof RequestTimeout) throw error;
  }
  if (!meta) meta = await request('OpenID metadata', `${as.replace(/\/$/, '')}/.well-known/openid-configuration`);
  log('authorization server', as);
  return { prm, meta, resource: prm.resource || SERVER };
}

async function register(meta) {
  const clientId = await request('registration', meta.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Last Path MCP live test', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }, async (r) => {
    const body = await r.json();
    if (!r.ok || !body.client_id) throw new Error(`registration failed: HTTP ${r.status}`);
    return body.client_id;
  });
  log('registered client');
  return clientId;
}

function waitForCode(state) {
  return new Promise((resolve, reject) => {
    // Stop both resources on every exit, including a refusal or a port already in use.
    let timer;
    function finish(error, code) {
      clearTimeout(timer);
      srv.close();
      if (error) reject(error);
      else resolve(code);
    }
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${PORT}`);
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      const error = u.searchParams.get('state') !== state ? new Error('state mismatch')
        : err || !code ? new Error('authorization failed') : null;
      res.writeHead(error ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(error ? '<p>Authorization failed.</p>' : '<p>Last Path MCP test: authorized. You can close this tab.</p>');
      finish(error, code);
    });
    srv.once('error', finish);
    timer = setTimeout(() => finish(new Error('timed out waiting for approval (15 min)')), 15 * 60 * 1000);
    try { srv.listen(PORT, '127.0.0.1'); } catch (error) { finish(error); }
  });
}

// The server can keep the stream open for notifications. Decode complete events
// across chunks and finish as soon as this request's JSON-RPC id arrives.
async function eventReply(stream, id) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const events = pending.split(/\r?\n\r?\n/);
      if (!done) pending = events.pop();
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5)).join('\n').trim();
        if (!data) continue;
        const reply = JSON.parse(data);
        if (reply?.id === id) return reply;
      }
      if (done) throw new Error(`no response for id ${id}`);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

let sessionId = null;
async function rpc(token, method, params, id) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (method !== 'initialize') headers['MCP-Protocol-Version'] = '2025-06-18';
  const body = JSON.stringify(id == null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
  return request(method, SERVER, { method: 'POST', headers, body }, async (r) => {
    const sid = r.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (!r.ok) throw new Error(`${method} failed: HTTP ${r.status}`);
    if (id == null) return { status: r.status };
    const type = r.headers.get('content-type') || '';
    if (type.includes('text/event-stream')) return eventReply(r.body, id);
    const reply = JSON.parse(await r.text());
    if (reply?.id !== id) throw new Error(`no response for id ${id}`);
    return reply;
  });
}

async function authorize(OUT) {
  const { meta, resource } = await discover();
  const clientId = await register(meta);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  const auth = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, resource })) auth.searchParams.set(k, v);
  if (meta.scopes_supported && meta.scopes_supported.includes('offline_access')) auth.searchParams.set('scope', 'offline_access');
  fs.writeFileSync(path.join(OUT, 'AUTH_URL.txt'), auth.toString());
  log('waiting for approval; the URL is in AUTH_URL.txt');
  const code = await waitForCode(state);
  const tok = await request('token exchange', meta.token_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource }),
  });
  if (!tok.access_token) throw new Error('token exchange failed');
  log('token received (kept in memory)');
  return tok.access_token;
}

// Transport success does not mean the action could answer. Treat tool
// content as data. A previous development build with prose alone must fail.
function checkedReport(call) {
  const reply = call.result;
  // Keep the transport flag in the transcript. Only the web-9 probe expects
  // a refusal, and even there isError alone cannot identify its cause.
  if (reply.result?.isError && !call.expectedError) throw new Error('tool returned isError');
  const parts = reply.result?.content;
  const text = Array.isArray(parts) ? parts.filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text).join('\n').trim() : '';
  if (!text) throw new Error('empty or malformed tool response');
  const match = /\n```json\r?\n([\s\S]+?)\r?\n```$/.exec(text);
  if (!match || !text.slice(0, match.index).trim() || text.split('```').length !== 3) {
    throw new Error('action refused the request or returned no unique final JSON block');
  }
  const data = JSON.parse(match[1]);
  const expectSuccess = !call.expectedError;
  if (data.tool !== call.tool || data.ok !== expectSuccess || typeof data.truncated !== 'boolean' ||
      !data.verdict || !Array.isArray(data.warnings)) throw new Error('action refused the request or returned an unexpected answer');
  return data;
}

function demoChecks({ tool, args, expectedError }, data) {
  const reported = (list) => Array.isArray(list) && list.length > 0;
  if (expectedError) return {
    refused: data.verdict === 'unchecked' && !data.truncated && reported(data.warnings),
    unknownItem: data.error?.code === expectedError && data.error.field === 'configurationItems' && data.error.retryable === false,
  };
  if (data.truncated) return { complete: false };
  if (tool === 'list-collisions') return {
    demoOutages: data.totals?.collisions === 3 && data.findings?.filter((e) => e.verdict === 'outage').length === 3,
    payroll: data.findings?.some((e) => e.services.some((s) => s.name === 'Payroll' && reported(s.alternatives))),
  };
  if (tool === 'check-window') {
    const down = new Set(data.collisions?.filter((e) => !e.already &&
      e.cuts?.some((set) => set.includes('san-a') && set.includes('san-b')) && reported(e.alternatives)).flatMap((e) => e.services));
    return {
      windowFit: data.windowFit === true && data.window === 'Saturday night window',
      sanACollision: ['Online store', 'Payments API', 'Warehouse scanning'].every((s) => down.has(s)),
      payrollAlreadyDown: data.collisions?.some((e) => e.already && e.services.includes('Payroll')) &&
        data.existingOutages?.some((e) => e.service === 'Payroll' && e.alternatives.some((a) => a.length === 2)),
      plannedReporting: data.plannedOutages?.includes('Reporting'),
    };
  }
  if (tool === 'explain-change') return { visibleKey: data.issueKey === args.issueKey, tracked: reported(data.services) };
  if (tool === 'what-if-move') return { visibleKey: data.issueKey === args.issueKey, simulated: !!data.from && !!data.start && typeof data.windowFit === 'boolean' };
  if (tool === 'suggest-safe-start') return {
    safe: data.verdict === 'safe' && data.items?.includes('web-4') && reported(data.starts) &&
      data.starts.every((s) => Date.parse(s.start) >= Date.parse(data.earliestStart) &&
        Date.parse(s.end) - Date.parse(s.start) === args.durationMinutes * 60000 &&
        Date.parse(s.rollbackEnd) - Date.parse(s.end) === data.bufferMinutes * 60000 && !!s.window),
  };
  if (tool === 'map-health') return {
    reporting: data.singlePoints?.some((s) => s.serviceName === 'Reporting' && s.items?.includes('san-b') && s.cis?.includes('san-b')),
    blastRadius: data.blastRadius?.some((s) => s.item === 'san-b' && s.ci === s.item && s.down.includes('Reporting')),
  };
  if (tool === 'propose-reslot') return {
    planOnly: data.applied === false && data.before?.collisions === 3 && data.after?.collisions === 0 && reported(data.moves),
  };
  if (tool === 'find-items') return {
    storageArray: data.items?.length === 1 && data.items[0].id === 'san-b' && data.items[0].services.includes('Reporting'),
  };
  if (tool === 'deployment-gate') {
    const next = data.nextStart;
    return {
      blocked: data.gate === 'fail' && data.reasons?.some((r) => r.code === 'outage' && r.services?.includes('Online store')),
      alternative: next?.window === 'Sunday night window' && Date.parse(next.start) > Date.parse(data.start) &&
        Date.parse(next.end) - Date.parse(next.start) === args.durationMinutes * 60000 &&
        Date.parse(next.rollbackEnd) - Date.parse(next.end) === data.bufferMinutes * 60000,
    };
  }
  if (tool === 'look-back') return {
    sample: data.sample === true && data.checked > 200 && data.checked === data.read,
    outages: data.outages === 4 && data.findings?.length === 4 && data.findings.every((f) => reported(f.services) && f.changes.length > 1),
  };
  if (tool === 'draft-service-map') return {
    saved: !!data.draftId && data.addedServices?.length === 1 && data.addedServices[0].id === 'invoicing',
    onlyAdds: Object.values(data.counts?.changed || { missing: 1 }).every((n) => n === 0),
  };
  throw new Error('unexpected demo tool');
}

export async function runLiveTest(OUT, issueKey) {
  fs.mkdirSync(OUT, { recursive: true });
  const calls = [
    { tool: 'list-collisions', args: { scope: 'Saturday' } },
    { tool: 'check-window', args: { configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 } },
    { tool: 'explain-change', args: { issueKey: null } },
    { tool: 'what-if-move', args: { issueKey: null, newStart: 'Saturday 03:00' } },
    { tool: 'suggest-safe-start', args: { configurationItems: 'web-4', earliestStart: 'Saturday 03:00', durationMinutes: 60 } },
    { tool: 'map-health', args: {} },
    { tool: 'propose-reslot', args: {} },
    { tool: 'find-items', args: { query: 'storage array b' } },
    { tool: 'deployment-gate', args: { configurationItems: 'web-4', start: 'Saturday 04:00', durationMinutes: 60 } },
    { tool: 'look-back', args: { days: 90 } },
    { tool: 'draft-service-map', args: { map: 'type,id,name,extra\nservice,invoicing,Invoicing,\ndepends,invoicing,g-core' } },
    { tool: 'check-window', args: { configurationItems: 'web-9', start: 'Saturday 01:30', durationMinutes: 60 }, expectedError: 'unknown-item' },
  ];
  const result = { when: new Date().toISOString(), server: SERVER, calls };
  try {
    const token = await authorize(OUT);
    sessionId = null;
    result.initialize = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'last-path-live-test', version: '1.0' } }, 1);
    if (result.initialize.error || !result.initialize.result?.protocolVersion) throw new Error('MCP initialization failed');
    await rpc(token, 'notifications/initialized', {}, null);
    result.tools = await rpc(token, 'tools/list', {}, 2);
    if (result.tools.error || !Array.isArray(result.tools.result?.tools)) throw new Error('tools/list failed');
    const names = result.tools.result.tools.map((t) => t.name);
    log('tools:', names.join(', '));

    let id = 10;
    let key = issueKey?.trim().toUpperCase();
    for (const call of calls) {
      try {
        const { tool, args } = call;
        // Non-production tools carry the environment, e.g. check-window_development.
        const matches = names.filter((n) => n === tool || (n?.startsWith(tool + '_') && n.length > tool.length + 1));
        if (matches.length !== 1) throw new Error(matches.length ? 'ambiguous tool name' : 'tool not listed');
        call.name = matches[0];
        if ('issueKey' in args) {
          if (!key) {
            call.status = 'skipped';
            call.reason = 'no work item key found; set LP_KEY';
            continue;
          }
          args.issueKey = key;
        }
        call.transport = 'failed';
        call.result = await rpc(token, 'tools/call', { name: call.name, arguments: args }, id += 1);
        if (call.result.error) throw new Error('JSON-RPC error');
        call.transport = 'passed';
        const data = checkedReport(call);
        call.demoChecks = demoChecks(call, data);
        const missing = Object.keys(call.demoChecks).filter((name) => !call.demoChecks[name]);
        if (missing.length) throw new Error(`missing demo evidence: ${missing.join(', ')}`);
        call.status = 'passed';
        if (!key && tool === 'list-collisions') {
          const patch = data.changes?.find((c) => c.items?.includes('pay-db-2'));
          if (/^[A-Z][A-Z0-9_]+-\d+$/.test(patch?.key)) key = patch.key;
        }
      } catch (error) {
        call.status = 'failed';
        call.reason = error.message;
      }
    }
  } catch (error) {
    result.error = error.message;
    log('setup failed', result.error);
    for (const call of calls) {
      call.status = 'skipped';
      call.reason = 'setup failed';
    }
  }
  result.summary = { passed: 0, failed: 0, skipped: 0 };
  for (const call of calls) {
    call.transport ??= 'skipped';
    result.summary[call.status]++;
    log(call.tool, call.status, call.reason || '');
  }
  result.ok = result.summary.passed === calls.length;
  const transcript = JSON.stringify(result, null, 2) + '\n';
  fs.writeFileSync(path.join(OUT, 'result.json'), transcript);
  if (result.ok) {
    const file = path.join(DOCS, `mcp-live-run-${result.when.slice(0, 10)}.json`);
    // Keep earlier evidence, including a development run on the same UTC date.
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(OUT, `previous-${result.when.replaceAll(':', '-')}.json`), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(file, transcript);
    log('demo evidence saved', file);
  }
  log(result.ok ? 'passed' : 'failed or incomplete', result.summary);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runLiveTest(process.argv[2] || path.join('.forge', 'mcp-live'), process.env.LP_KEY);
}
