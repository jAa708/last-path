import assert from 'node:assert/strict';
import { confirmGroup, context, day, edits, enable, from, handlers, item, map, minute, site, start, store, svc, time } from '../v3/site.mjs';
import { parseTime } from '../../src/backend/time.js';

const actor = { principal: context };
const write = (key, start, extra) => handlers.actSetChangeWindow({ key, start, ...extra }, actor);
const run = async (action, input) => {
  const [prose, json] = (await handlers[action](input, actor)).split('\n\n```json\n');
  return { prose, data: JSON.parse(json.slice(0, -4)) };
};
const window = (id, start, end) => ({ id, name: id, type: 'maintenance', start, end });

site('R02 · a relative move cannot write after midnight, and the confirmed instants keep the date', async (_, advance) => {
  const tomorrow = start + 60 * minute;
  await store.commitMap(map, { tz: 'UTC' }, [window('Tuesday', tomorrow, tomorrow + 180 * minute),
    window('Wednesday', tomorrow + day, tomorrow + day + 180 * minute)]);
  const job = item('a', start + 3 * day - 90 * minute);
  await enable();
  const preview = await run('actWhatIfMove', { issueKey: job.key, newStart: 'tomorrow 03:00' });
  const { resolvedStart, resolvedEnd, confirmation } = preview.data;
  assert.equal(resolvedStart, '2027-01-05T03:00+00:00');
  assert.equal(resolvedEnd, '2027-01-05T04:00+00:00');
  assert.ok(preview.prose.split('\n').includes(confirmation));
  assert.ok(confirmation.includes(resolvedStart) && confirmation.includes(resolvedEnd));
  advance(13 * 60 * minute);
  assert.match(await write(job.key, 'tomorrow 03:00'), /Nothing was saved.*2027-01-06T03:00\+00:00/);
  assert.match(await write(job.key, 'in 2 hours'), /Nothing was saved.*2027-01-05T03:00\+00:00/);
  assert.match(await write(job.key, 'Wednesday'), /existing booking time.*2027-01-06T00:30\+00:00.*Confirm/);
  assert.match(await write(job.key, 'today'), /2027-01-05T00:30\+00:00.*already passed/);
  assert.match(await write(job.key, '2027-01-06'), /Give a clock time too/);
  assert.match(await write(job.key, resolvedStart, { end: 'Tuesday 04:00' }), /Nothing was saved.*2027-01-05T04:00\+00:00/);
  assert.equal(edits().length, 0);
  assert.match(await write(job.key, '5 Jan 2027 03:00', { end: resolvedEnd }), /Jira updated/);
  assert.equal(Date.parse(job.fields[from]), tomorrow);
});

site('R05 · a free destination comes first and the occupied fallback must be confirmed', async () => {
  const next = start + 120 * minute;
  const free = next + 120 * minute;
  const windows = [window('First', start, start + 90 * minute), window('Booked', next, next + 90 * minute)];
  await store.commitMap(map, { tz: 'UTC' }, [...windows, window('Free', free, free + 90 * minute)]);
  const moving = item('a');
  item('b').labels.push('last-path-pinned');
  const occupier = item('a', next);
  occupier.labels.push('last-path-pinned');
  await enable();
  await confirmGroup('pair', 1, 2);

  const [first] = (await svc.propose(context)).moves;
  assert.equal(first.to.start, free);
  assert.equal(first.sameItem, undefined);
  await store.commitMap(await store.getTopology(), await store.getSettings(), windows);
  const warning = `${occupier.key} already works on a at that time.`;
  const [fallback] = (await svc.propose(context)).moves;
  assert.equal(fallback.to.start, next);
  assert.deepEqual(fallback.sameItem, [warning]);
  const plan = await run('actProposeReslot', {});
  assert.ok(plan.prose.includes(warning));
  assert.deepEqual(plan.data.moves[0].sameItem, [warning]);

  const preview = await run('actWhatIfMove', { issueKey: moving.key, newStart: time(next) });
  assert.equal(preview.data.verdict, 'same-item');
  assert.deepEqual(preview.data.sameItem, [warning]);
  assert.ok(preview.data.confirmation.endsWith(warning));
  const gate = await run('actDeploymentGate', { issueKey: moving.key, start: time(next) });
  assert.deepEqual(gate.data.reasons, [{ code: 'same-item', detail: warning }]);
  assert.ok((await write(moving.key, time(next))).includes(preview.data.confirmation));
  assert.equal(edits().length, 0);
  assert.match(await write(moving.key, preview.data.resolvedStart,
    { end: preview.data.resolvedEnd, confirmedWindow: preview.data.confirmation }), /Jira updated/);
  assert.equal(Date.parse(moving.fields[from]), next);
});

site('R14 · local weekdays resolve and unreadable words differ from a skipped clock time', async () => {
  const input = { configurationItems: 'a', durationMinutes: 60 };
  item('b', start + 180 * minute);
  await enable();
  await confirmGroup('pair', 1, 2);
  for (const dayName of ['martes', 'terça-feira', 'mardi', 'Dienstag']) {
    const gate = await run('actDeploymentGate', { ...input, start: `${dayName} 02:00` });
    assert.equal(gate.data.gate, 'pass', dayName);
    assert.equal(gate.data.start, time(start), dayName);
  }
  assert.equal(parseTime('sábado 02:00').ms, parseTime('Saturday 02:00').ms);
  assert.equal(parseTime('miércoles 02:00').ms, parseTime('Wednesday 02:00').ms);
  const unreadable = await run('actDeploymentGate', { ...input, start: 'sometime soon' });
  assert.match(unreadable.prose, /I could not read that time\. Give a date and a 24-hour time, for example 2026-12-26 03:00\./);
  assert.equal(unreadable.data.error.code, 'invalid-start');
  await store.setSettings({ ...await store.getSettings(), tz: 'America/New_York' });
  const skipped = await run('actDeploymentGate', { ...input, start: '2027-03-14 02:30' });
  assert.match(skipped.prose, /That time does not exist in America\/New_York\./);
  assert.equal(skipped.data.error.code, 'invalid-start');
});
