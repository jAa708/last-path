import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const agent = manifest.split('\n  rovo:agent:')[1].split('\n  action:')[0];
const actions = manifest.split('\n  action:')[1].split('\n  rovo:mcp:')[0];
const action = (id) => actions.split('\n    - key: ' + id + '\n')[1].split('\n    - key: ')[0];

test('CAB Prep offers map-independent starters, its own icon and follow-ups limited to its actions', () => {
  assert.match(agent, /icon: resource:icons;last-path\.svg/);
  assert.match(agent, /conversationStarters:\s+- Prepare this week's CAB\s+- Which single item would hurt us most if it failed\?\s+- Find safe times for the outages/);
  assert.match(agent, /followUpPrompt: .*with its own actions.*Never suggest applying unproposed moves\./);
});

test('Manifest descriptions stay within the 255 characters that forge lint accepts', () => {
  const texts = [...manifest.matchAll(/^ {6}(?:description|followUpPrompt): (.+)$/gm)].map(([, s]) => s.replace(/^(['"])(.*)\1$/, '$2'));
  assert.ok(texts.length >= 13);
  assert.deepEqual(texts.filter((s) => s.length > 255), []);
});

// Forge refuses the whole manifest over one unquoted "a: b" on a single line, and only at deploy time.
test('One-line manifest values that contain a colon and a space are quoted', () => {
  const block = manifest.replace(/( +)prompt: \|\n(?:\1 +.*\n|\n)+/g, '');
  const loose = block.split('\n').filter((line) => /^ *(?:- )?[\w:-]+: [^"'|>\s#].*: /.test(line));
  assert.deepEqual(loose, []);
});

// Check the actual instructions, excluding action descriptions and the follow-up prompt.
// This does not simulate the model or claim that it obeyed them.
test('CAB Prep keeps distinct tasks on separate lines and addresses the Rovo rehearsal errors', () => {
  assert.match(agent, /\n      prompt: \|\n/);
  const literal = agent.split('prompt: |\n')[1].split('\n      conversationStarters:')[0];
  const tasks = literal.split(/^        - /m).slice(1).map((task) => task.replace(/\s+/g, ' '));
  const prompt = literal.replace(/\s+/g, ' ');
  assert.match(prompt, /State only what the tool output says.*Never add your own risk remarks/);
  assert.match(prompt, /Outages are predicted from the service map, never confirmed/);
  assert.match(prompt, /Never name tool ids to people/);
  assert.match(prompt, /Quote "facts to verify" as written/);
  assert.ok(tasks.some((task) => /find-items.*durationMinutes.*30 minutes each, one at a time = 120/.test(task)));
  // Same words as the board button. One start per change, each checked alone, can collide with the next.
  assert.ok(tasks.some((task) => /one existing change.*suggest-safe-start.*Never use it for several changes or for "the outages".*Use propose-reslot/.test(task)));
  assert.ok(tasks.some((task) => /^To fix collisions, or find safe times for the outages or for several changes, call propose-reslot/.test(task)));
  assert.ok(tasks.some((task) => /deployment-gate.*Stop on fail or review.*pass is not approval/.test(task)));
  assert.ok(tasks.some((task) => /existing change.*suggest-safe-start.*issueKey.*acceptPlannedOutage.*explicitly accepts/.test(task)));
});

test('New-work inputs explain item lookup and total job duration, including rolling batches', () => {
  for (const id of ['check-window', 'suggest-safe-start', 'deployment-gate']) {
    assert.match(action(id), /Never pass service names\. Unsure of an id\? Call find-items\./);
    assert.match(action(id), /whole job before rollback.*total of all batches.*four servers, 30 minutes each, one at a time = 120/);
  }
  assert.match(action('suggest-safe-start'), /rolling:\s+title: Rolling work\s+type: boolean\s+required: false/);
  assert.match(action('suggest-safe-start'), /acceptPlannedOutage:\s+title: .*\s+type: string\s+required: false\s+description: .*"yes".*default is "no"/);
  assert.match(action('find-items'), /query:\s+title: .*\s+type: string\s+required: false\s+description: .*storage array b/);
});
