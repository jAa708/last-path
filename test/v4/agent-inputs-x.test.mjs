import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { edits, enable, evaluationDemo, handlers, item, jira, minute, site, start, store, time } from '../v3/site.mjs';

const output = (reply) => JSON.parse(reply.split('\n\n```json\n')[1].slice(0, -4));
const principal = { principal: { accountId: 'admin' } };
const link = (key) => `https://example.atlassian.net/browse/${key.toLowerCase()}?focusedId=7`;

site('Window tools use the booking for omitted inputs and recognise a Jira link', async () => {
  const row = item('a,b', start, 45);
  row.labels.push('last-path-rolling');
  await enable();
  for (const tool of [handlers.actDeploymentGate, handlers.actCheckWindow]) {
    const data = output(await tool({ issueKey: link(row.key) }));
    assert.deepEqual([data.ok, data.issueKey, data.items, data.start, data.minutes, data.rolling],
      [true, row.key, ['a', 'b'], time(start), 45, true]);
    const override = output(await tool({ issueKey: row.key.toLowerCase(), configurationItems: 'b',
      start: time(start + 180 * minute), durationMinutes: 30, rolling: false }));
    assert.deepEqual([override.items, override.start, override.minutes, override.rolling],
      [['b'], time(start + 180 * minute), 30, false]);
  }
  assert.equal(output(await handlers.actExplainChange({ issueKey: link(row.key) })).issueKey, row.key);
  assert.equal(output(await handlers.actSuggestSafeStart({ issueKey: link(row.key) })).issueKey, row.key);
  assert.equal(output(await handlers.actWhatIfMove({ issueKey: link(row.key), newStart: time(start + 120 * minute) })).issueKey, row.key);
});

site('A question about "this" checks the work item open beside the chat', async () => {
  const row = item('a', start, 45);
  item('b', start, 45);
  await enable();
  const context = { jira: { issueKey: row.key } };
  for (const tool of ['actDeploymentGate', 'actCheckWindow', 'actSuggestSafeStart', 'actExplainChange']) {
    assert.equal(output(await handlers[tool]({ context })).issueKey, row.key, tool);
  }
  assert.equal(output(await handlers.actWhatIfMove({ context, newStart: time(start + 120 * minute) })).issueKey, row.key);
  // Named work wins over the open work item.
  const named = output(await handlers.actDeploymentGate({ context, configurationItems: 'b', start: time(start), durationMinutes: 30 }));
  assert.equal(named.issueKey, undefined);
  assert.deepEqual(named.items, ['b']);
});

site('A clean calendar has no work to fix and names a coverage gap', async () => {
  const empty = await handlers.actProposeReslot({}, principal);
  const line = 'Nothing to fix: no combination takes a service down and none uses up a spare.';
  assert.ok(empty.includes(line), empty);
  assert.match(empty, /No changes are tracked/);
  item('');
  await enable();
  const partial = await handlers.actProposeReslot({}, principal);
  assert.equal(output(partial).ok, true);
  assert.match(partial, /Nothing to fix among the changes Last Path could check/);
});

site('The move preview names the extra lost spare and every change involved', async (_, advance) => {
  await evaluationDemo(advance);
  const reply = await handlers.actWhatIfMove({ issueKey: 'ITC-5', newStart: 'Sunday 02:00' });
  const data = output(reply);
  assert.notEqual(data.verdict, 'safe');
  assert.deepEqual([data.schedule.before.noRedundancy, data.schedule.after.noRedundancy], [1, 2]);
  assert.match(reply, /ITC-6.*ITC-7.*Online store/);
});

site('Propose safe times respects a selected window and rejects an unknown window', async () => {
  item('a');
  item('b');
  await enable();
  assert.equal(output(await handlers.actProposeReslot({ scope: 'missing' }, principal)).error?.code, 'unknown-window');
  const ok = output(await handlers.actProposeReslot({ scope: 'Night' }, principal));
  assert.equal(ok.scope, 'Night');
  assert.equal(ok.moves.length, 1);
});

site('Agent item errors distinguish a service and point back to item search', async () => {
  const input = { start: time(start), durationMinutes: 60 };
  const reply = await handlers.actDeploymentGate({ ...input, configurationItems: 'Shop' });
  assert.match(reply, /Shop is a service.*a.*b/);
  assert.match(reply, /find-items/);
  const unknown = await handlers.actCheckWindow({ ...input, configurationItems: 'unknown' });
  assert.match(unknown, /find-items/);
});

site('A fenced JSON map is accepted for review', async () => {
  const map = JSON.stringify({ cis: [{ id: 'spare', name: 'Cold spare' }], groups: [], services: [] });
  const reply = await handlers.actDraftServiceMap({ map: '```json\r\n' + map + '\r\n```' }, principal);
  assert.equal(output(reply).verdict, 'draft-saved', reply);
});

test('Rovo prompt keeps at most 700 words and exposes the scoped plan', () => {
  const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
  const prompt = manifest.split(/prompt: \|\r?\n/)[1].split(/\r?\n      conversationStarters:/)[0];
  assert.ok(prompt.trim().split(/\s+/).length <= 700);
  assert.match(manifest, /key: propose-reslot[\s\S]*?inputs:\s+scope:[\s\S]*?required: false[\s\S]*?key: deployment-gate/);
});

test('The sample parser preserves the structured draft errors', async () => {
  const skill = readFileSync(new URL('../../skills/last-path-cab/SKILL.md', import.meta.url), 'utf8');
  const parser = skill.match(/function readAnswer\([\s\S]*?\n}/)[0];
  const readAnswer = new Function(parser + '\nreturn readAnswer')();
  const refused = { tool: 'draft-service-map', ok: false, truncated: false, warnings: [], error: { code: 'invalid-map' }, errors: [{ line: 2 }] };
  assert.throws(() => readAnswer({ content: [{ type: 'text', text: 'No draft.\n\n```json\n' + JSON.stringify(refused) + '\n```' }] }, 'draft-service-map'),
    (error) => assert.deepEqual(error.cause?.errors, refused.errors) === undefined);
  assert.match(skill, /minimum-not-stated/);
  assert.match(skill, /minimum-not-confirmed/);
});

site('Rovo shows one full confirmation line per move and refuses either changed time', async () => {
  const a = item('a');
  const b = item('b');
  a.summary = 'Replace the east server, from OPS-72';
  b.summary = 'Replace the west server, from OPS-72';
  await enable();
  const proposal = await handlers.actProposeReslot({}, principal);
  const [move] = output(proposal).moves;
  const line = move.confirmation;
  assert.match(line, /^OPS-\d+ · Replace the (?:east|west) server, from OPS-72 · .+ → .+$/);
  assert.ok(proposal.split('\n').includes(line));
  const apply = (confirmedMoves) => handlers.actApplyReslot({ moveIds: move.key.toLowerCase(), confirmedMoves }, principal);
  for (const index of [0, 1]) {
    const parts = line.split(' → ');
    parts[index] = parts[index].replace(/\d\d:\d\d/, '23:59');
    assert.match(await apply(parts.join(' → ')), /confirmed times do not match/);
    assert.equal(edits().length, 0);
  }
  assert.match(await apply(line), /Applied 1 move/);
  assert.equal(edits().length, 1);
});

site('Look back reports the duration on each service next to its period', async (_, advance) => {
  await evaluationDemo(advance);
  const reply = await handlers.actLookBack({ days: 90 }, principal);
  const findings = output(reply).findings;
  assert.ok(findings.length > 0);
  const row = findings.find((finding) => finding.serviceMinutes?.length > 1);
  assert.ok(row, reply);
  assert.equal(row.minutes, row.serviceMinutes.reduce((sum, service) => sum + service.minutes, 0));
  const list = row.serviceMinutes.map((service) => `${service.unfixed ? "up to " : ""}${service.minutes} min on ${service.name}`).join(', ');
  assert.ok(reply.split('\n\n')[0].includes(list), reply);
  assert.match(reply, /Downtime and cost estimates include any overlapping rollback time\./);
});

site('The preview explains the existing outage that reaches a new service in the draft', async (_, advance) => {
  await evaluationDemo(advance);
  const reply = await handlers.actDraftServiceMap({
    map: 'type,id,name,extra\nservice,invoicing,Invoicing,\ndepends,invoicing,g-pay-db',
  }, principal);
  assert.match(reply, /The map predicts 3 joint outages now and 3 with the draft\. The existing outage on Payroll would also reach Invoicing/);
  const schedule = output(reply).schedule;
  assert.ok(schedule.newlyDown.some((row) => row.service === 'Invoicing' && row.partOfExistingOutage));
});

site('A plan for one window moves only bookings from that window and checks the others', async () => {
  const state = await store.readState();
  const later = start + 600 * minute;
  await store.commitMap(state.topology, state.settings, [
    { id: 'first', name: 'First', start, end: start + 300 * minute },
    { id: 'second', name: 'Second', start: later, end: later + 300 * minute },
  ]);
  const first = [item('a'), item('b')];
  item('a', later);
  item('b', later);
  await enable();
  const scoped = output(await handlers.actProposeReslot({ scope: 'First' }, principal));
  assert.deepEqual([scoped.before.collisions, scoped.after.collisions, scoped.moves.length], [2, 1, 1]);
  assert.ok(first.some(({ key }) => key === scoped.moves[0].key));
});
