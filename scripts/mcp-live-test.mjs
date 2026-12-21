// Minimal MCP client for a live test of Last Path's rovo:mcp tools (OAuth 2.1 + PKCE, dynamic client registration,
// streamable HTTP). The access token lives only in memory and is never printed or written.
// Usage: node scripts/mcp-live-test.mjs <out-folder>   (LP_KEY=<a tracked work item key> to explain and move it)
// Writes <out>/AUTH_URL.txt (the URL to approve in the browser), then <out>/RESULTADO.json with tools/list and calls.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SERVER = process.env.LP_MCP_URL || 'https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd';
const PORT = 33417;
const REDIRECT = `http://localhost:${PORT}/callback`;
const OUT = process.argv[2] || '.';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function discover() {
  const r = await fetch(SERVER, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }) });
  const www = r.headers.get('www-authenticate') || '';
  log('unauthenticated status', r.status);
  const m = www.match(/resource_metadata="([^"]+)"/);
  const prmUrl = m ? m[1] : `${new URL(SERVER).origin}/.well-known/oauth-protected-resource${new URL(SERVER).pathname}`;
  const prm = await fetch(prmUrl).then((x) => x.json());
  const as = (prm.authorization_servers || [])[0];
  if (!as) throw new Error(`no authorization server in ${prmUrl}`);
  const asMetaUrl = `${as.replace(/\/$/, '')}/.well-known/oauth-authorization-server`;
  let meta = await fetch(asMetaUrl).then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (!meta) meta = await fetch(`${as.replace(/\/$/, '')}/.well-known/openid-configuration`).then((x) => x.json());
  log('authorization server', as);
  return { prm, meta, resource: prm.resource || SERVER };
}

async function register(meta) {
  const r = await fetch(meta.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Last Path MCP live test', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  const body = await r.json();
  if (!body.client_id) throw new Error(`registration failed: ${r.status} ${JSON.stringify(body).slice(0, 200)}`);
  log('registered client');
  return body.client_id;
}

function waitForCode(state) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, `http://localhost:${PORT}`);
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(code ? '<p>Last Path MCP test: authorized. You can close this tab.</p>' : `<p>Authorization failed: ${err}</p>`);
      srv.close();
      if (u.searchParams.get('state') !== state) reject(new Error('state mismatch'));
      else if (code) resolve(code); else reject(new Error(`authorization error: ${err}`));
    });
    srv.listen(PORT, '127.0.0.1');
    setTimeout(() => { srv.close(); reject(new Error('timed out waiting for approval (15 min)')); }, 15 * 60 * 1000);
  });
}

let sessionId = null;
async function rpc(token, method, params, id) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (method === 'notifications/initialized' || id == null) headers['MCP-Protocol-Version'] = '2025-06-18';
  const r = await fetch(SERVER, { method: 'POST', headers, body: JSON.stringify(id == null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }) });
  const sid = r.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  if (id == null) return { status: r.status };
  const type = r.headers.get('content-type') || '';
  const text = await r.text();
  if (type.includes('text/event-stream')) {
    const datas = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    for (const d of datas) { const j = JSON.parse(d); if (j.id === id) return j; }
    return { error: { message: `no response for id ${id}`, raw: text.slice(0, 300) } };
  }
  try { return JSON.parse(text); } catch (e) { return { error: { message: `status ${r.status}`, raw: text.slice(0, 300) } }; }
}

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
const tok = await fetch(meta.token_endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource }),
}).then((x) => x.json());
if (!tok.access_token) throw new Error(`token exchange failed: ${JSON.stringify(Object.keys(tok))} ${tok.error || ''} ${tok.error_description || ''}`);
log('token received (kept in memory)');
const token = tok.access_token;
const result = { when: new Date().toISOString(), server: SERVER };
result.initialize = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'last-path-live-test', version: '1.0' } }, 1);
await rpc(token, 'notifications/initialized', {}, null);
result.tools = await rpc(token, 'tools/list', {}, 2);
const names = ((result.tools.result && result.tools.result.tools) || []).map((t) => t.name);
log('tools:', names.join(', '));
const find = (frag) => names.find((n) => n.includes(frag));
// The demo's tools: list the Saturday window, check a window for san-b, then explain and try another time for one
// change (LP_KEY, or the first work item key the list mentions).
const calls = [
  [find('list-collisions'), { scope: 'Saturday' }],
  [find('check-window'), { configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 }],
  [find('explain-change'), { issueKey: null }],
  [find('what-if-move'), { issueKey: null, newStart: 'Saturday 03:00' }],
];
result.calls = [];
let id = 10;
let key = process.env.LP_KEY || null;
for (const [name, args] of calls) {
  if (!name) { result.calls.push({ name: null, note: 'tool not listed' }); continue; }
  if ('issueKey' in args) {
    if (!key) { result.calls.push({ name, note: 'no work item key found; set LP_KEY' }); continue; }
    args.issueKey = key;
  }
  // eslint-disable-next-line no-await-in-loop
  const r = await rpc(token, 'tools/call', { name, arguments: args }, id += 1);
  result.calls.push({ name, args, result: r });
  log('called', name, r.error ? `error ${r.error.message}` : 'ok');
  if (!key && r.result) {
    const text = (r.result.content || []).map((c) => c.text || '').join('\n');
    const m = text.match(/\b[A-Z][A-Z0-9_]+-\d+\b/);
    if (m) key = m[0];
  }
}
fs.writeFileSync(path.join(OUT, 'RESULTADO.json'), JSON.stringify(result, null, 2));
log('done');
