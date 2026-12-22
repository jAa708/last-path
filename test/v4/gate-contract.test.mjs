import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { context, evaluationDemo, handlers, item, jira, minute, site, start, store } from '../v3/site.mjs';
import { toolAction } from '../../src/backend/toolReport.js';

const readFile = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const manifest = readFile('manifest.yml');
const actions = manifest.split('\n  action:\n')[1].split('\n  rovo:mcp:')[0];
const action = (id) => ('\n' + actions).split('\n    - key: ' + id + '\n')[1].split('\n    - key: ')[0];
const parse = (reply) => {
  const [prose, json] = reply.split('\n\n```json\n');
  return { prose, data: JSON.parse(json.slice(0, -4)) };
};

test('descriptions distinguish the gate and the detailed check, and explain JSON map references', () => {
  assert.match(action('check-window'), /description: [^\n]+deployment-gate[^\n]+pass, fail or review/);
  assert.match(action('deployment-gate'), /description: [^\n]+check-window[^\n]+full breakdown/);
  const draft = action('draft-service-map');
  assert.match(draft, /map:\n(?: +[^\n]+\n){3} +description: '[^\n]*type,id,name,extra[^\n]*of arrays[^\n]*structure[^\n]*ci:<id>[^\n]*grp:<id>\.'/);
  for (const id of ['check-window', 'deployment-gate']) {
    assert.match(action(id), /issueKey:\s+title: [^\n]+\s+type: string\s+required: false/);
  }
  assert.match(action('list-collisions'), /includeNotes:\s+title: [^\n]+\s+type: boolean\s+required: false/);
  const descriptions = [...actions.matchAll(/^ +description: (.+)$/gm)].map(([, value]) => value);
  assert.ok(descriptions.length > 40);
  for (const source of descriptions) {
    const value = source.startsWith("'") ? source.slice(1, -1).replaceAll("''", "'")
      : source.startsWith('"') ? JSON.parse(source) : source;
    if (source.startsWith("'")) assert.match(source, /^'(?:[^']|'')*'$/);
    else if (!source.startsWith('"')) assert.doesNotMatch(value, /: | #/);
    assert.ok(Array.from(value).length <= 255, value);
  }
});

site('compact demo list keeps the findings and note count, and expands notes on request', async (_, advance) => {
  await evaluationDemo(advance);
  for (const [scope, count] of [['Saturday', 19], ['weekend', 20]]) {
    const reply = await handlers.actListCollisions({ scope });
    const short = parse(reply);
    const all = parse(await handlers.actListCollisions({ scope, includeNotes: true }));
    assert.ok(reply.length < 8000, `${scope}: ${reply.length} characters`);
    assert.equal(short.data.lastPathTotal, count);
    assert.equal(all.data.lastPathTotal, count);
    assert.equal(all.data.lastPaths.length, count);
    assert.deepEqual(short.data.lastPaths, all.data.lastPaths.slice(0, 3));
    assert.deepEqual(short.data.findings, all.data.findings);
    assert.deepEqual(short.data.facts, all.data.facts);
    assert.deepEqual(short.data.totals, all.data.totals);
    assert.equal(short.data.truncated, false);
    assert.match(short.prose, new RegExp(`${count} notes in all`));
    assert.match(short.prose, /Ask for all no-spare notes/);
  }
});

site('the compact reply keeps every unchecked booking that fits in the transport', async () => {
  const rows = Array.from({ length: 34 }, (_, i) => {
    const begin = start + i * 30 * minute;
    const { id, key } = item('unmapped', begin, 15);
    return { id, key, cis: ['unmapped'], start: begin, end: begin + 15 * minute };
  });
  await store.putChanges(rows);
  const { data } = parse(await handlers.actListCollisions({}));
  assert.equal(data.totals.unchecked, rows.length);
  assert.deepEqual(data.changes.map(({ key }) => key), rows.map(({ key }) => key));
  assert.equal(data.truncated, false);
});

test('retry metadata distinguishes temporary errors, unexpected failures and oversized schedules', async () => {
  const reply = async (message) => parse(await toolAction('propose-reslot', () => { throw new Error(message); })());
  const failed = await reply('private storage diagnostic');
  assert.deepEqual(failed.data.error, { code: 'failed', field: null, retryable: true });
  assert.doesNotMatch(failed.prose, /private storage diagnostic/);
  const large = await reply('This schedule is too large to plan within the time limit. Try again, or plan one window at a time by moving some changes first.');
  assert.deepEqual(large.data.error, { code: 'schedule-too-large', field: null, retryable: false });
  const lookup = parse(await toolAction('find-items', () => 'Use text for query.')());
  assert.equal(lookup.data.error.retryable, false);
});

site('draft warnings appear once in each view, quotes open correctly and error paths are literal', async (_, advance) => {
  await evaluationDemo(advance);
  const draft = async (map) => parse(await handlers.actDraftServiceMap({ map }, { principal: context }));
  const saved = await draft('type,id,name,extra\nservice,invoicing,Invoicing\ndepends,invoicing,pay-db-1\ndepends,invoicing,pay-db-2');
  assert.equal(saved.data.warnings.filter((note) => note.includes('depend on g-pay-db instead')).length, 1);
  assert.equal(saved.prose.split('depend on g-pay-db instead').length - 1, 1);
  assert.match(saved.prose, /^“Invoicing” needs pay-db-1 and pay-db-2/m);
  const invalid = await draft(JSON.stringify({ groups: [{ id: 'g-db', members: ['pay-db-1'] }] }));
  assert.match(invalid.prose, /^\$\.groups\[0\]\.of: .*the group has no members/m);
  assert.doesNotMatch(invalid.prose, /\\[[$]/);
  const valid = await draft(JSON.stringify({ groups: [{ id: 'g-db', of: ['ci:pay-db-1'], k: 1 }],
    services: [{ id: 'inv', structure: 'grp:g-db' }] }));
  assert.equal(valid.data.verdict, 'draft-saved');
});

site('refusing a move tells the person where to look without naming an action ID', async (_, advance) => {
  await evaluationDemo(advance);
  const key = [...jira.issues.values()].find(({ key }) => key === 'ITC-1').key;
  const reply = await handlers.actSetChangeWindow({ key, start: '2026-12-23 14:00' }, { principal: context });
  assert.match(reply, /Look for another start or use Find safe times on the board\./);
  assert.doesNotMatch(reply, /suggest-safe-start|propose-reslot/);
});

test('automation gives the assessment directly and reserves no-spare notes for information', () => {
  const guide = readFile('docs/automation-rovo-agent.md');
  const prompt = guide.split('```text\n')[1].split('```')[0];
  assert.match(prompt, /Call explain-change for {{issue.key}}/);
  assert.match(prompt, /information only.*Never recommend moving work because of a no-spare note/);
  assert.match(prompt, /Never tell the reader to ask CAB Prep/);
  assert.match(guide, /earlier prompt/);
  assert.match(manifest, /In an automation comment[\s\S]+?Never recommend moving work because of a no-spare note or tell the reader to ask CAB Prep/);
  for (const name of ['rovo-skills/vet-a-deployment/SKILL.md', 'skills/last-path-cab/SKILL.md']) {
    assert.match(readFile(name), /nextStep.*create-change/);
    assert.match(readFile(name), /Create the Jira change now: until it exists, the next check cannot see this work\./);
  }
  assert.match(manifest, /When nextStep is create-change/);
});

test('MCP setup describes an interactive client checking before deployment', () => {
  for (const file of ['src/frontend/setup/aiAgents.jsx', 'docs/mcp.md']) {
    const copy = readFile(file);
    assert.match(copy, /A coding agent or your MCP client can ask Last Path before you deploy/);
    assert.match(copy, /sign in\s+interactively/i);
    assert.doesNotMatch(copy, /pipeline/i);
  }
});
