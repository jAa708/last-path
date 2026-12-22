import assert from 'node:assert/strict';
import { site, item, enable, start, minute, day, now, time, store, map, svc, handlers, features,
  subject, from, to, context, evaluationDemo, jira, confirmGroup } from '../v3/site.mjs';
const { whatIf, safeStarts } = await import('../../src/backend/panelActions.js');

// Two services with the same display name. Sharing a name must never join
// their risk. The third item in the original catalogue has no dependency.
const topology = {
  ...map, cis: [...map.cis, { id: 'd' }, { id: 'e' }],
  services: [...map.services, { id: 'other', name: 'Shop', structure: { k: 1, of: ['ci:d', 'ci:e'] } }],
};
const night = { id: 'n', name: 'Night', type: 'maintenance', start: start - minute, end: start + 300 * minute };
const setMap = (windows = [night]) => store.commitMap(topology, { tz: 'UTC' }, windows);
const gate = (configurationItems, at = start, durationMinutes = 60) =>
  handlers.actDeploymentGate({ configurationItems, start: time(at), durationMinutes });
const data = (text) => JSON.parse(text.split('```json\n')[1].split('\n```')[0]);
const explain = (row) => handlers.actExplainChange({ issueKey: row.key });
const dates = 'A change on the same services has incomplete or invalid planned dates in Jira. It could not be compared. Check whether it has started.';
const late = 'A change on the same services was due to end and is still open in Jira. Confirm it has finished.';
const orphan = 'No service depends on c in this map. Add the dependency or confirm there is none.';
const excluded = 'Changes with incomplete or invalid planned dates in Jira are not in this schedule.';
const property = (row) => row.props['last-path'];
async function viewerBoard() {
  jira.users.reader = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'reader';
  try { return await svc.board(); }
  finally { jira.user = 'admin'; }
}
const hide = (row) => { row.security = true; row.summary = 'Hidden partner'; return row; };
function privateOnly(row, ...values) {
  const text = JSON.stringify(values);
  for (const token of [row.key, row.summary, 'undatedCis', 'evidence', 'last-path ORDER BY']) {
    assert.ok(!text.includes(token), 'private data in a public result: ' + token);
  }
}
async function published(row, verdict, label) {
  await svc.syncVerdicts();
  assert.equal(property(row).verdict, verdict);
  assert.equal(await svc.currentVerdict(row.id), verdict);
  assert.equal((await features.issueStatus(row.id)).status.value.label, label);
  assert.equal(data(await explain(row)).verdict, verdict);
}
async function clear(row) {
  const answer = data(await gate('d'));
  assert.equal(answer.gate, 'pass');
  assert.deepEqual(answer.warnings, []);
  assert.equal((await svc.issueView(subject(row))).status, 'green');
  await published(row, 'safe', 'Safe');
}

for (const problem of ['missing', 'backwards', 'unreadable']) {
  site('O1 · ' + problem + ' end blocks only the same services, even without Browse', async () => {
    await setMap();
    const other = hide(item('a'));
    other.fields[to] = problem === 'missing' ? null : problem === 'backwards' ? time(start - minute) : 'not a date';
    const work = item('b', start + 150 * minute);
    const independent = item('d', start + 150 * minute);
    await enable();
    await confirmGroup('pair', 1, 2);
    const answer = await gate('b');
    assert.equal(data(answer).gate, 'review');
    assert.deepEqual(data(answer).warnings, [dates]);
    assert.doesNotMatch(answer, /GATE · PASS|No scheduled change combines/);
    const inputs = { configurationItems: 'b', start: time(start), durationMinutes: 60 };
    const replies = await Promise.all([handlers.actCheckWindow(inputs),
      handlers.actWhatIfMove({ issueKey: work.key, newStart: time(start) }),
      handlers.actSuggestSafeStart({ ...inputs, earliestStart: time(start) }),
      handlers.actSuggestSafeStart({ issueKey: work.key, earliestStart: time(start) }), explain(work)]);
    for (const text of replies) {
      assert.ok(text.includes(dates), text);
      assert.equal(data(text).verdict, 'unchecked');
      assert.ok(data(text).warnings.join(' ').includes(dates));
    }
    const view = await svc.issueView(subject(work));
    assert.ok(view.warning.includes(dates));
    const preview = await whatIf(subject(work), { date: '2027-01-05', time: '02:00', durationMin: 60, cis: ['b'] });
    assert.ok(preview.warnings.includes(dates));
    assert.equal(preview.verdict, 'not-checked');
    const slots = await safeStarts(subject(work));
    assert.deepEqual(slots.starts, []);
    assert.ok(slots.warning.includes(dates));
    const board = await viewerBoard();
    const list = await handlers.actListCollisions({});
    assert.equal(board.warning.split(excluded).length, 2);
    assert.equal(list.split('```')[0].split(excluded).length, 2);
    assert.equal(board.source.lastSync.skipped.noDates + board.source.lastSync.skipped.badDates, 0);
    await published(work, 'unchecked', 'Not checked');
    await clear(independent);
    privateOnly(other, answer, replies, view, preview, slots, board, list, property(work));
    other.labels = [];
    await svc.syncNow();
    assert.equal(data(await gate('b')).gate, 'pass');
    await published(work, 'safe', 'Safe');
  });
}

site('O1 · swapping aliases remaps drafts before Jira properties and cached labels are published', async () => {
  const before = { ...topology, services: [map.services[0],
    { ...topology.services[1], name: 'Mail', structure: { k: 1, of: ['ci:c', 'ci:d'] } }] };
  await store.commitMap(before, { tz: 'UTC' }, [night]);
  const draft = hide(item('East server'));
  draft.fields[to] = null;
  const work = item('d');
  await enable();
  await published(work, 'safe', 'Safe');
  const swapped = structuredClone(before);
  [swapped.cis[0].name, swapped.cis[2].name] = [swapped.cis[2].name, swapped.cis[0].name];
  await features.importApply(JSON.stringify(swapped), [], false, 'UTC');
  assert.equal(property(work).verdict, 'unchecked');
  assert.equal(await svc.currentVerdict(work.id), 'unchecked');
  assert.equal((await features.issueStatus(work.id)).status.value.label, 'Not checked');
  privateOnly(draft, property(work), await svc.issueView(subject(work)));
});

site('O1 O4 · the start search keeps both warnings and a plan names no hidden draft', async () => {
  const draft = hide(item('a'));
  draft.fields[to] = null;
  item('a');
  item('b');
  await enable();
  const input = { configurationItems: 'b,c', earliestStart: time(start), durationMinutes: 30 };
  const answer = await handlers.actSuggestSafeStart(input);
  assert.deepEqual(data(answer).warnings, [orphan, dates]);
  const plan = await handlers.actProposeReslot({}, { principal: context });
  assert.ok(data(plan).warnings.join(' ').includes(excluded));
  assert.equal(data(plan).moves[0].coverage, dates);
  privateOnly(draft, answer, plan);
});

site('O2 · a freeze during rollback takes a job out of Safe on every surface', async () => {
  const freeze = { id: 'hold', name: 'Closing', type: 'freeze', start: start + 60 * minute, end: start + 80 * minute };
  await setMap([night, freeze]);
  const work = item('a');
  const hidden = hide(item('a', start + 100 * minute));
  const independent = item('d', start + 150 * minute);
  await enable();
  const board = await viewerBoard();
  assert.equal(board.changes.find((c) => c.id === work.id).status, 'freeze');
  for (const totals of [board.totals, board.windows[0].totals]) assert.deepEqual([totals.freeze, totals.safe], [1, 2]);
  assert.equal(board.windows[0].timeline.rows.find((r) => r.key === work.key).status, 'freeze');
  const view = await svc.issueView(subject(work));
  assert.match(view.warning, /In a freeze.*Closing/);
  const text = await explain(work);
  assert.match(text, /In a freeze/);
  for (const reply of [await handlers.actCheckWindow({ configurationItems: 'a', start: time(start), durationMinutes: 60 }),
    await handlers.actWhatIfMove({ issueKey: work.key, newStart: time(start) })]) {
    assert.equal(data(reply).verdict, 'freeze');
    assert.doesNotMatch(reply, /On its own: safe/i);
  }
  const list = await handlers.actListCollisions({});
  assert.equal(data(list).verdict, 'freeze');
  assert.equal(data(list).totals.freeze, 1);
  assert.equal(data(list).changes.find((c) => c.key === work.key).verdict, 'freeze');
  await published(work, 'freeze', 'In a freeze');
  await published(independent, 'safe', 'Safe');
  privateOnly(hidden, view, text, board, list, property(work));
  await store.commitMap(topology, await store.getSettings(), [night, { ...freeze, start: start + 90 * minute, end: start + 95 * minute }]);
  await published(work, 'safe', 'Safe');
});

site('O2 · scoped lists use the local verdict and an old safe receipt cannot hide the freeze', async () => {
  const split = start + 30 * minute;
  await setMap([{ ...night, name: 'First opening', end: split },
    { ...night, id: 'second', name: 'Second opening', start: split },
    { id: 'hold', name: 'Closing', type: 'freeze', start, end: split }]);
  const work = item('a');
  const other = hide(item('b', split));
  await enable();
  const first = data(await handlers.actListCollisions({ scope: 'First opening' }));
  assert.equal(first.verdict, 'freeze');
  assert.equal(first.changes.find((c) => c.key === work.key).verdict, 'freeze');
  assert.equal(data(await explain(work)).verdict, 'outage');
  privateOnly(other, first);
  other.labels = [];
  await svc.syncNow();
  await store.putVerdict(work.id, { currentVerdict: 'safe', verdict: 'safe', revision: await store.getRevision(),
    validUntil: night.end, version: 3 });
  assert.equal((await features.issueStatus(work.id)).status.value.label, 'In a freeze');
});

site('O2 · saving or lifting a freeze refreshes Jira without waiting for the board', async () => {
  const work = item('a');
  await enable();
  await svc.syncVerdicts();
  assert.equal(property(work).verdict, 'safe');
  const freeze = { id: 'f', name: 'Closing', start: start + 61 * minute, end: start + 70 * minute };
  const save = async (freezes) => svc.windowsSave({ ...(await svc.windowsGet()), freezes });
  assert.equal((await save([freeze])).ok, true);
  assert.equal(property(work).verdict, 'freeze');
  assert.equal((await save([])).ok, true);
  assert.equal(property(work).verdict, 'safe');
});

site('O2 · the first publication after completion retains a freeze in Jira history', async () => {
  await setMap([night, { id: 'f', name: 'Closing', type: 'freeze', start: now - 30 * minute, end: now + minute }]);
  const work = item('a', now - 91 * minute);
  await enable();
  await svc.syncVerdicts();
  assert.equal(property(work).verdict, 'freeze');
  assert.equal(await svc.currentVerdict(work.id), 'done');
});

site('O2 · stronger risks still win and keep the freeze explanation', async () => {
  await setMap([night, { id: 'f', name: 'Close', type: 'freeze', start, end: night.end }]);
  const work = item('a');
  const hidden = hide(item('b'));
  const planned = item('d,e');
  const unchecked = item('c');
  await enable();
  for (const [change, verdict, label] of [[work, 'outage', 'Outage'], [planned, 'planned-outage', 'Planned outage'],
    [unchecked, 'unchecked', 'Not checked']]) {
    await published(change, verdict, label);
    const text = await explain(change);
    assert.match(text, /In a freeze/);
    privateOnly(hidden, text, property(change));
  }
  const third = { ...topology, cis: [...topology.cis, { id: 'f' }],
    groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:f'] }] };
  await store.commitMap(third, await store.getSettings());
  await published(work, 'no-redundancy', 'No spare left');
  assert.match(await explain(work), /In a freeze/);
});

site('O3 · outside only in rollback stays Safe with exact times and fails the gate', async () => {
  await setMap();
  const work = item('a', start + 225 * minute);
  const hidden = hide(item('b'));
  const independent = item('d', start + 150 * minute);
  await enable();
  const view = await svc.issueView(subject(work));
  const text = await explain(work);
  const answer = data(text);
  assert.match(view.warning, /outside every maintenance window.*05:45.*06:45.*07:15/i);
  assert.match(text.split('```')[0], /outside every maintenance window/i);
  assert.equal(answer.windowFit, false);
  assert.equal(answer.rollbackEnd, time(start + 315 * minute));
  assert.match(answer.warnings.join(' '), /outside every maintenance window/i);
  const decision = data(await gate('a', start + 225 * minute));
  assert.equal(decision.gate, 'fail');
  assert.equal(decision.reasons[0].code, 'outside-window');
  await published(work, 'safe', 'Safe');
  await clear(independent);
  privateOnly(hidden, view, text, decision, property(work));
});

site('O4 · an item in the catalogue without a dependency is unchecked, including in a mixed list', async () => {
  await setMap();
  const work = item('c');
  const hidden = hide(item('a'));
  const independent = item('d', start + 150 * minute);
  await enable();
  const view = await svc.issueView(subject(work));
  assert.equal(view.status, 'unchecked');
  assert.equal(view.aloneVerdict.safe, false);
  assert.ok(view.warning.includes(orphan));
  const board = await viewerBoard();
  assert.equal(board.totals.unchecked, 1);
  assert.equal(board.windows[0].totals.unchecked, 1);
  assert.equal(board.windows[0].timeline.rows.find((r) => r.key === work.key).status, 'unchecked');
  const list = await handlers.actListCollisions({});
  assert.ok(list.includes(orphan));
  assert.ok(data(list).warnings.includes(orphan));
  const texts = [await explain(work), await gate('c'), await gate('c,d')];
  for (const text of texts) assert.ok(data(text).warnings.join(' ').includes(orphan), text);
  await published(work, 'unchecked', 'Not checked');
  await clear(independent);
  privateOnly(hidden, view, board, list, texts, property(work));
});

const implementing = { name: 'Implementing', statusCategory: { key: 'indeterminate' } };
site('O5 · the same services need confirmation after rollback until Jira closes the issue', async () => {
  await setMap();
  const prior = hide(item('a', now - 91 * minute));
  prior.fields.status = implementing;
  const work = item('b', start + 150 * minute);
  const independent = item('d', start + 150 * minute);
  await enable();
  await confirmGroup('pair', 1, 2);
  const answer = await gate('b');
  assert.equal(data(answer).gate, 'review');
  assert.deepEqual(data(answer).warnings, [late]);
  const text = await explain(work);
  assert.ok(text.includes(late));
  await published(work, 'unchecked', 'Not checked');
  await clear(independent);
  privateOnly(prior, answer, text, property(work), await viewerBoard());
  prior.fields.status = { name: 'Shipped', statusCategory: { key: 'done' } };
  await svc.syncNow();
  assert.equal(data(await gate('b')).gate, 'pass');
  await published(work, 'safe', 'Safe');
});

site('O5 · only actual openings in the next 72 hours need the overdue check', async () => {
  const future = { ...night, start: now + 4 * day, end: now + 4 * day + 120 * minute };
  await setMap([future]);
  const prior = hide(item('a', now - 91 * minute));
  prior.fields.status = implementing;
  await enable();
  const query = { configurationItems: 'b', durationMinutes: 60 };
  const accepted = data(await handlers.actSuggestSafeStart(query));
  assert.equal(accepted.verdict, 'safe');
  assert.equal(accepted.starts[0].start, time(future.start));
  await store.commitMap(topology, await store.getSettings(), [night]);
  const pending = data(await handlers.actSuggestSafeStart(query));
  assert.equal(pending.verdict, 'unchecked');
  assert.deepEqual(pending.warnings, [late]);
  privateOnly(prior, accepted, pending);
});

site('O5 · a gate keeps an observed reopening for the next reader without Browse', async () => {
  const prior = item('a', now - 91 * minute);
  prior.fields.status = { statusCategory: { key: 'done' } };
  await enable();
  await confirmGroup('pair', 1, 2);
  assert.equal(data(await gate('b')).gate, 'pass');
  prior.fields.status = implementing;
  assert.equal(data(await gate('b')).gate, 'review');
  assert.equal((await store.getChange(prior.id)).jiraOpen, true);
  hide(prior);
  const result = data(await gate('b'));
  assert.equal(result.gate, 'review');
  privateOnly(prior, result);
});

site('O5 · a label cached at the exact start expires when the review horizon changes', async (_, advance) => {
  const prior = hide(item('a', now - 91 * minute));
  prior.fields.status = implementing;
  const work = item('b', now);
  await enable();
  await svc.syncVerdicts();
  assert.equal((await features.issueStatus(work.id)).status.value.label, 'Not checked');
  advance(minute);
  assert.equal((await features.issueStatus(work.id)).status.value.label, 'Safe');
  assert.equal(await svc.currentVerdict(work.id), 'safe');
});

site('O5 · thirty days and the next 72 hours are inclusive. Demo rows are exempt', async () => {
  await setMap([{ ...night, end: now + 4 * day }]);
  const prior = item('a', now - 7 * day - 90 * minute);
  prior.fields.status = implementing;
  await enable();
  await confirmGroup('pair', 1, 2);
  assert.equal(data(await gate('b', now + day)).gate, 'review');
  assert.equal(data(await gate('b', now + 3 * day)).gate, 'review');
  assert.equal(data(await gate('b', now + 3 * day + minute)).gate, 'pass');
  const stored = await store.getChange(prior.id);
  const row = { ...stored, start: stored.start - 23 * day, end: stored.end - 23 * day };
  await store.putChange(row);
  assert.equal(data(await gate('b')).gate, 'review');
  await store.putChange({ ...row, demo: true });
  assert.equal(data(await gate('b')).gate, 'pass');
  await store.putChange({ ...row, start: row.start - 1, end: row.end - 1 });
  assert.equal(data(await gate('b')).gate, 'pass');
});

site('O6 O8 O11 · the demo exposes both count names and the spare used after the whole plan', async (_, advance) => {
  await evaluationDemo(advance);
  const list = await handlers.actListCollisions({});
  const { totals } = data(list);
  assert.equal(totals.overlapWarnings, 38);
  assert.equal(totals.calendarWarnings, totals.overlapWarnings);
  assert.match(list, /An overlap warning is two changes that touch the same service at the same time\./);
  const text = await handlers.actProposeReslot({}, { principal: context });
  assert.equal(data(text).moves.length, 6);
  assert.ok(data(text).after.noSpareServices > 0);
  assert.ok(text.includes(data(text).after.noSpareServices + ' services still run with no spare while single jobs run.'));
  assert.doesNotMatch(text, /Partial improvement|some of this risk remains/);
});

site('O9 · importing and changing the zone do not approve default windows', async () => {
  await store.commitMap(map, { tz: 'UTC' }, []);
  await features.importApply(features.TINY_SAMPLE, [], false, 'UTC');
  assert.equal((await svc.setup()).settings.defaultWindows, true);
  await svc.setTimeZone({ tz: 'America/Bogota', previous: 'UTC', previousSet: true });
  assert.equal((await svc.setup()).settings.defaultWindows, true);
  assert.ok((await svc.windowsSave(await svc.windowsGet())).ok);
  assert.equal((await svc.setup()).settings.defaultWindows, false);
  await features.importApply(features.TINY_SAMPLE, [], false, 'UTC');
  assert.equal((await svc.setup()).settings.defaultWindows, false);
});

site('A change with no dates at all is not scheduled yet and leaves its neighbours Safe', async () => {
  await setMap();
  const draft = item('a');
  draft.fields[from] = null;
  draft.fields[to] = null;
  const partner = item('b');
  await enable();
  await confirmGroup('pair', 1, 2);
  assert.equal(data(await handlers.actDeploymentGate({ configurationItems: 'b', start: time(start), durationMinutes: 60,
    issueKey: partner.key })).gate, 'pass');
  let board = await svc.board();
  assert.equal(board.changes.find((c) => c.key === partner.key).status, 'green');
  assert.doesNotMatch(String(board.warning), /planned dates/);
  await published(partner, 'safe', 'Safe');

  // Only one date: somebody did schedule it, at a time nobody can compare.
  draft.fields[from] = time(start);
  await svc.syncNow();
  board = await svc.board();
  const row = board.changes.find((c) => c.key === partner.key);
  assert.equal(row.status, 'unchecked');
  assert.equal(row.dateWarning, dates);
  assert.match(board.warning, /incomplete or invalid planned dates/);
});
