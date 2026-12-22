import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The screen module imports the Forge bridge, which needs a Jira page. Run just the delivery rule.
const source = readFileSync(new URL('../../src/frontend/api.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const deliver = new Function(source.match(/export (async function deliver[^]*?\n})\n/)[1] + '; return deliver;')();
const slow = () => new Error('ACK timeout: no ACK received for "invoke" within 10000ms');

test('A read lost by a busy page is sent once more', async () => {
  let sent = 0;
  assert.equal(await deliver(async () => { if (++sent === 1) throw slow(); return 'board'; }, true), 'board');
  assert.equal(sent, 2);
});

test('Two lost reads end in plain words', async () => {
  let sent = 0;
  await assert.rejects(deliver(async () => { sent += 1; throw slow(); }, true),
    { message: 'Jira took too long to answer. Try again in a moment.' });
  assert.equal(sent, 2);
});

test('A write is never sent twice, and other errors pass through', async () => {
  let sent = 0;
  await assert.rejects(deliver(async () => { sent += 1; throw slow(); }, false), /Reload this page to see whether it was saved/);
  assert.equal(sent, 1);
  await assert.rejects(deliver(async () => { sent += 1; throw new Error('Nope'); }, true), { message: 'Nope' });
  assert.equal(sent, 2);
});

test('Searches, previews and proposals are asked again, and nothing that edits Jira or the settings is', () => {
  const again = source.match(/const REPEATABLE = new Set\(\[([^]*?)\]\)/)[1].match(/\w+/g);
  assert.deepEqual(again, ['lookBack', 'propose', 'syncNow', 'sourcePreview', 'importPreview', 'assetsPreview', 'sampleCsv']);
  assert.match(source, /READS\.has\(name\) \|\| REPEATABLE\.has\(name\)/);
});

test('Nothing that saves is on the list of reads', () => {
  const reads = source.match(/const READS = new Set\(\[([^]*?)\]\)/)[1].match(/\w+/g);
  assert.ok(reads.includes('board') && reads.includes('issueView'));
  for (const name of reads) assert.doesNotMatch(name, /apply|save|^set[A-Z]|remove|reset|seed|discard|move|sync|link|pack$|seen|propose|maintenance/, name);
});
