// Minimal MCP client for a live test of Last Path's rovo:mcp tools (OAuth 2.1 + PKCE, dynamic client registration,
// streamable HTTP). The access token lives only in memory and is never printed or written.
// Usage: node scripts/mcp-live-test.mjs <out-folder>   (LP_KEY=<a tracked work item key> to explain and move it)
// Writes <out>/AUTH_URL.txt (the URL to approve in the browser), then <out>/result.json with tools/list and calls.
// Exit 0 requires all four demo checks to pass. A skipped check leaves the run incomplete.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SERVER = process.env.LP_MCP_URL || 'https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd';
const PORT = 33417;
const REDIRECT = `http://localhost:${PORT}/callback`;
const REQUEST_MS = 30_000;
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

// Forge actions can return a refusal in an otherwise successful text response.
// Require evidence that each specific demo question was answered. A collision or
// planned outage is a valid answer. A prompt for missing inputs is not.
function checkedText(call) {
  const reply = call.result;
  if (reply.result?.isError) throw new Error('tool returned isError');
  const parts = reply.result?.content;
  const text = Array.isArray(parts) ? parts.filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text).join('\n').trim() : '';
  if (!text) throw new Error('empty or malformed tool response');
  const key = call.args.issueKey;
  const answered = {
    'list-collisions': text.includes('Last Path finds '),
    'check-window': text.includes('What-if · san-b down '),
    'explain-change': text.includes(`${key} `) && text.includes('Services that depend on it'),
    'what-if-move': text.includes(`What-if · ${key} moved from `),
  };
  if (!answered[call.tool] || text.startsWith('Last Path could not do that')) {
    throw new Error('action refused the request or returned an unexpected answer');
  }
  return text;
}

// check-window returns prose. Match the actual findings from whatIfLines, not the
// header's list of dependencies. Only Payroll should already be down in the demo.
function demoChecks(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const windowFit = lines.some((line) => /^It fits inside the Saturday night window\b/.test(line));
  const newOutages = new Set();
  let payrollAlreadyDown = false;
  for (const line of lines) {
    const match = line.match(/^Outage · .+\. Together with .+, this work cuts every working path for (.+) \((?:san-a and san-b|san-b and san-a) down\)\.(.*)$/i);
    if (!match) continue;
    const services = match[1].split(', ');
    if (match[2].includes('The existing schedule already has this risk then.')) {
      if (services.includes('Payroll')) payrollAlreadyDown = true;
    } else {
      for (const service of services) newOutages.add(service);
    }
  }
  const sanACollision = ['Online store', 'Payments API', 'Warehouse scanning'].every((name) => newOutages.has(name));
  return { windowFit, sanACollision, payrollAlreadyDown };
}

export async function runLiveTest(OUT, issueKey) {
  fs.mkdirSync(OUT, { recursive: true });
  const calls = [
    { tool: 'list-collisions', args: { scope: 'Saturday' } },
    { tool: 'check-window', args: { configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 } },
    { tool: 'explain-change', args: { issueKey: null } },
    { tool: 'what-if-move', args: { issueKey: null, newStart: 'Saturday 03:00' } },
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
        const text = checkedText(call);
        if (tool === 'check-window') {
          call.demoChecks = demoChecks(text);
          const missing = Object.keys(call.demoChecks).filter((name) => !call.demoChecks[name]);
          if (missing.length) throw new Error(`missing demo evidence: ${missing.join(', ')}`);
        }
        call.status = 'passed';
        if (!key && tool === 'list-collisions') key = text.match(/\b[A-Z][A-Z0-9_]+-\d+\b/)?.[0];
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
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
  log(result.ok ? 'passed' : 'failed or incomplete', result.summary);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runLiveTest(process.argv[2] || '.', process.env.LP_KEY);
}
