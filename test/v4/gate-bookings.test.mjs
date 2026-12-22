import assert from 'node:assert/strict';
import { enable, evaluationDemo, handlers, item, jira, map, minute, site, start, store, subject, svc, time, confirmGroup } from '../v3/site.mjs';
import { defaultRules } from '../../src/backend/windows.js';

const args = (configurationItems, at = start, extra = {}) => ({ configurationItems, start: time(at), durationMinutes: 60, ...extra });
function read(reply) {
  const [prose, body] = reply.split('\n\n```json\n');
  return { prose, data: JSON.parse(body.slice(0, -4)) };
}
const gate = async (input) => read(await handlers.actDeploymentGate(input));
const check = async (input) => read(await handlers.actCheckWindow(input));
const bookingMessage = 'Create the Jira change now: until it exists, the next check cannot see this work.';

site('same item · both tickets, the gate and the window check agree even when the service stays up', async () => {
  const [first, second] = [item('a'), item('a')];
  await enable();
  const warning = (issue) => `${issue.key} already works on a at that time.`;
  const blocked = await gate(args('a'));
  assert.equal(blocked.data.gate, 'review');
  assert.deepEqual(blocked.data.reasons, [first, second].map((issue) => ({ code: 'same-item', detail: warning(issue) })));
  const checked = await check(args('a'));
  assert.equal(checked.data.verdict, 'safe');
  assert.deepEqual(checked.data.sameItem, [warning(first), warning(second)]);
  for (const [job, other] of [[first, second], [second, first]]) {
    const detail = read(await handlers.actExplainChange({ issueKey: job.key }));
    assert.deepEqual(detail.data.sameItem, [warning(other)]);
    assert.ok(detail.prose.includes(warning(other)));
    assert.deepEqual((await svc.issueView(subject(job))).sameItem, [warning(other)]);
  }
  await confirmGroup('pair', 1, 2);
  const at = start + 90 * minute;
  const free = await gate(args('a', at));
  assert.equal(free.data.gate, 'pass');
  assert.equal(free.data.nextStep, 'create-change');
  assert.equal(free.prose.split('\n').at(-1), bookingMessage);
});

site('same item · a restricted booking is anonymous, including its other items, and a proven outage still wins', async () => {
  const secret = item('a,c');
  secret.security = true;
  secret.summary = 'Restricted job on Backup';
  const other = item('b', start + 120 * minute);
  await enable();
  const warning = 'A change you cannot see already works on the same item at that time.';
  const blocked = await gate(args('a'));
  assert.deepEqual(blocked.data.reasons, [{ code: 'same-item', detail: warning }]);
  const checked = await check(args('a'));
  assert.deepEqual(checked.data.sameItem, [warning]);
  for (const result of [blocked, checked]) {
    assert.doesNotMatch(JSON.stringify(result), new RegExp(`${secret.key}|Restricted job|Backup`));
    assert.ok(result.prose.includes(warning));
  }
  const long = await gate(args('a', start, { durationMinutes: 150 }));
  assert.equal(long.data.gate, 'fail');
  assert.ok(long.data.reasons.some(({ code, detail }) => code === 'outage' && detail.includes(other.key)));
  assert.ok(long.data.reasons.some(({ code }) => code === 'same-item'));
});

site('same item · starts with a free item come first, and a remaining occupied opening is marked', async () => {
  const saturday = { id: 'first', name: 'First', start, end: start + 90 * minute };
  const sunday = { id: 'second', name: 'Second', start: start + 120 * minute, end: start + 360 * minute };
  await store.commitMap(map, { tz: 'UTC' }, [saturday, sunday]);
  const job = item('a');
  await enable();
  const { data, prose } = read(await handlers.actSuggestSafeStart({ configurationItems: 'a', earliestStart: time(start), durationMinutes: 60 }));
  const warning = `${job.key} already works on a at that time.`;
  assert.deepEqual(data.starts.map(({ window, sameItem }) => [window, sameItem]), [['Second', undefined], ['First', true]]);
  assert.deepEqual(data.sameItem, [warning]);
  assert.equal(prose.split(warning).length - 1, 1);
  const clear = read(await handlers.actSuggestSafeStart({ issueKey: job.key, earliestStart: time(start) }));
  assert.equal(clear.data.starts[0].window, 'First');
  assert.equal(clear.data.starts[0].sameItem, undefined);
});

site('existing booking · a rolling ticket fails against itself until its visible key is supplied', async () => {
  const job = item('a,b');
  job.labels.push('last-path-batch-1');
  await enable();
  const input = args('b,a', start, { rolling: true });
  const hint = `If ${job.key} is this same job, ask again with its key.`;
  const noKey = await gate(input);
  assert.equal(noKey.data.gate, 'fail');
  assert.ok(noKey.data.reasons.some(({ code }) => code === 'outage'));
  assert.ok(noKey.prose.includes(hint));
  assert.ok((await check(input)).prose.includes(hint));
  const keyed = { ...input, issueKey: ' ' + job.key.toLowerCase() + ' ' };
  await confirmGroup('pair', 1, 2);
  const result = await gate(keyed);
  assert.equal(result.data.gate, 'pass');
  assert.equal(result.data.issueKey, job.key);
  assert.equal(result.data.nextStep, undefined);
  assert.ok(!result.prose.includes(bookingMessage));
  const checked = await check(keyed);
  assert.equal(checked.data.verdict, 'safe');
  assert.deepEqual(checked.data.sameItem, []);
  assert.deepEqual(checked.data.collisions, []);
  job.security = true;
  for (const inspect of [gate, check]) {
    const response = await inspect(keyed);
    assert.equal(response.data.error.code, 'not-found');
    assert.doesNotMatch(response.prose, /OPS-1/);
  }
});

site('windows · an explicit save of the same default hours makes daytime work fail', async () => {
  item('a');
  await enable();
  await store.setSettings({ ...await store.getSettings(), windowRules: defaultRules(), freezes: [] });
  const weekday = args('a', Date.UTC(2027, 0, 6, 14));
  const suggested = await gate(weekday);
  assert.equal(suggested.data.gate, 'review');
  assert.deepEqual(suggested.data.reasons.map(({ code }) => code), ['default-windows']);
  assert.ok(suggested.prose.includes("These are Last Path's example windows. An administrator has not set your own yet."));
  const settings = await svc.windowsGet();
  assert.deepEqual(settings.rules, defaultRules());
  assert.equal((await svc.windowsSave(settings)).ok, true);
  const saved = await gate(weekday);
  assert.equal(saved.data.gate, 'fail');
  assert.deepEqual(saved.data.reasons.map(({ code }) => code), ['outside-window']);
});

site('demo · outside-window stays a fail and the pass for work still missing from Jira ends with the booking step', async (_, advance) => {
  await evaluationDemo(advance);
  const baseline = structuredClone(jira.issues);
  for (const configurationItems of ['web-4']) {
    const clear = await gate({ configurationItems, start: 'Sunday 00:00', durationMinutes: 60 });
    assert.equal(clear.data.gate, 'pass');
    assert.equal(clear.data.nextStep, 'create-change');
    assert.equal(clear.prose.split('\n').at(-1), bookingMessage);
  }
  const margin = await gate({ configurationItems: 'web-1,web-2', start: 'Sunday 00:00', durationMinutes: 60 });
  assert.equal(margin.data.gate, 'review');
  assert.ok(margin.data.reasons.some(({ code }) => code === 'minimum-not-confirmed'));
  const conflict = await gate({ configurationItems: 'web-1,web-2,web-4', start: 'Sunday 00:00', durationMinutes: 60 });
  assert.equal(conflict.data.gate, 'fail');
  assert.equal(conflict.data.nextStep, undefined);
  const outside = await gate({ configurationItems: 'web-4', start: 'Wednesday 14:00', durationMinutes: 30 });
  assert.equal(outside.data.gate, 'fail');
  assert.deepEqual(outside.data.reasons.map(({ code }) => code), ['outside-window']);
  assert.deepEqual(jira.issues, baseline);
});
