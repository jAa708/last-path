import assert from 'node:assert/strict';
import test from 'node:test';
import { ci, context, day, edits, fields, from, handlers, jira, minute, site, store, stored, subject, svc, time, to } from '../v3/site.mjs';
import demo from '../../src/engine/demo.js';

const label = 'last-path-downtime-40m';
const rebootRefs = ['D03', 'D04'];
async function seed(mode) {
  if (mode !== 'local') {
    jira.createFields = fields.filter((field) => mode === 'text' || field.id !== ci)
      .map((field) => ({ ...field, fieldId: field.id }));
  }
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  const { demoRefs, demoSource } = await store.getSettings();
  assert.equal(demoSource, mode !== 'local');
  return rebootRefs.map((ref) => jira.issues.get(demoRefs[ref]));
}

test('demo bookings follow local Saturday closing time, including across a clock change', () => {
  const clock = (day, hour) => (day * 24 + hour - (day || hour >= 2 ? 1 : 0)) * 60 * minute;
  const [saturday] = demo.windows(0, clock);
  const jobs = demo.changes(0, clock).filter((row) => row.downtimeMin);
  assert.deepEqual(jobs.map((row) => row.ref), rebootRefs);
  for (const job of jobs) {
    assert.equal(job.start, saturday.start);
    assert.equal(job.end, clock(0, 5.5));
    assert.equal(job.end + 30 * minute, saturday.end);
    assert.equal(job.downtimeMin, 40);
  }
});

for (const mode of ['labels', 'text', 'local']) {
  site(`Demo · ${mode} bookings survive sync, narrow in place, reset and lose only the demo duration on removal`, async () => {
    const jobs = await seed(mode);
    const { saturday } = await store.getSettings();
    assert.equal((await svc.setup()).changeCount, 25);
    assert.deepEqual([...jira.issues.values()].filter((item) => item.labels.includes(label)), jobs);
    for (const job of jobs) {
      assert.ok(job.labels.includes('last-path-demo'));
      if (mode === 'labels') assert.ok(job.labels.includes('ci:' + stored(job).cis[0]));
      assert.equal(stored(job).downtimeMin, 40);
    }
    if (mode !== 'local') assert.equal((await svc.syncNow()).sync.updated, 0);
    const plan = await svc.propose(context);
    const exact = plan.moves.filter((m) => m.kind === 'exact');
    assert.equal(plan.moves.length, 6);
    assert.equal(plan.before.costAtRisk, 101700);
    assert.deepEqual(exact.map((m) => m.key).sort(), jobs.map((job) => job.key).sort());
    for (const [i, move] of exact.entries()) {
      const start = saturday + i * 70 * minute;
      assert.deepEqual(move.from, { start: saturday, end: saturday + 330 * minute });
      assert.deepEqual(move.to, { start, end: start + 40 * minute });
    }
    const result = await svc.apply(context, plan.id);
    assert.deepEqual(result.failed, []);
    assert.equal(result.applied.length, 6);
    assert.equal(result.after.costAtRisk, 0);
    const moved = [...jira.issues.values()].filter((job) => job.labels.includes('last-path-moved'));
    assert.equal(moved.length, result.applied.length);
    const comments = structuredClone(moved.map((job) => job.comments));
    // The owner reads why it moved: which other change, which service, which times.
    const db = moved.find((job) => job.key === 'OPS-1' || job.summary?.includes('pay-db-2') || job.fields?.summary?.includes('pay-db-2'));
    assert.match(JSON.stringify(db.comments), /Last Path moved this change from [^"]+ to [^"]+\(Saturday night window\)\./);
    assert.match(JSON.stringify(db.comments), /At the old times, this change and [A-Z]+-\d+ would together take down Payroll\. The applied plan clears the outage on Payroll\./);
    const { totals: after, changes } = await svc.board();
    assert.deepEqual([after.naive, after.collisions, after.exposures, after.alone, after.downtimeCost], [25, 0, 0, 1, 1500]);
    for (const job of jobs) {
      const row = stored(job);
      const partner = jobs.find((other) => other !== job);
      const note = JSON.stringify(job.comments);
      assert.ok(note.includes(`Together with ${partner.key}'s exact time, this clears the outage on Customer login (SSO) and HR portal.`), note);
      assert.doesNotMatch(note, /risk remains/i);
      assert.equal(row.end - row.start, 40 * minute);
      assert.equal(row.downtimeMin, undefined);
      assert.match(row.labelWarning, /shorter than/); // unchanged internal stale-plan checks
      assert.equal(changes.find((c) => c.id === job.id).labelWarning, undefined);
      assert.equal((await svc.issueView(subject(job))).labelWarning, undefined);
      assert.ok(job.labels.includes('last-path-moved'));
      if (mode !== 'local') assert.deepEqual([Date.parse(job.fields[from]), Date.parse(job.fields[to])], [row.start, row.end]);
      job.labels = [...job.labels.filter((l) => l !== label), 'keep-this'];
    }
    const other = jira.createIssue('OPS', 'Not one of the recorded demo slots', ['last-path-demo', 'last-path-moved']);
    assert.equal((await svc.resetDemo()).warning, null);
    assert.ok(moved.every((job) => !job.labels.includes('last-path-moved')));
    assert.deepEqual(moved.map((job) => job.comments), comments);
    assert.deepEqual(other.labels, ['last-path-demo', 'last-path-moved']);
    for (const job of jobs) {
      assert.deepEqual([stored(job).start, stored(job).end, stored(job).downtimeMin], [saturday, saturday + 330 * minute, 40]);
      assert.ok(job.labels.includes('keep-this'));
      assert.equal(job.labels.filter((l) => l === label).length, 1);
    }
    const reset = await svc.board();
    assert.equal(reset.totals.costAtRisk, 101700);
    assert.equal(reset.windows.some((w) => w.id === 'other'), false);
    // A user-created work item with both labels is never a receipt.
    const stranger = jira.createIssue('OPS', 'Other reboot', ['last-path-demo', label]);
    const expected = jobs.map((job) => job.labels.filter((l) => l !== label));
    jira.log = [];
    const removal = await svc.removeDemo({ deleteIssues: false });
    assert.equal(removal.done, true);
    assert.equal(removal.labelFailures, 0);
    assert.deepEqual(jobs.map((job) => job.labels), expected);
    assert.deepEqual(stranger.labels, ['last-path-demo', label]);
    assert.deepEqual(edits().map((r) => r.who), ['admin', 'admin']);
    assert.equal((await store.listChanges()).length, 0);
  });
}

for (const partial of ['not selected', 'refused by Jira']) {
  site(`Demo · a partner ${partial} cannot earn a clearance in a move comment`, async () => {
    const jobs = await seed('text');
    const plan = await svc.propose(context);
    const exact = plan.moves.filter((m) => m.kind === 'exact');
    const [first, second] = exact.map((m) => jobs.find((job) => job.key === m.key));
    const refuse = partial === 'refused by Jira';
    if (refuse) second.blocked = [from];
    const result = await svc.apply(context, plan.id, (refuse ? exact : exact.slice(0, 1)).map((m) => m.id));
    assert.equal(result.applied.length, 1);
    assert.equal(result.failed.length, Number(refuse));
    assert.equal(result.after.collisions, 3);
    assert.match(JSON.stringify(first.comments), /outage risk remains for Customer login \(SSO\) and HR portal/);
    assert.doesNotMatch(JSON.stringify(first.comments), /clears the outage/);
    assert.deepEqual(second.comments, []);
  });
}

for (const mode of ['text', 'local']) {
  site(`Demo · ${mode} reset reports an ignored move label edit and can be retried`, async () => {
    const [first] = await seed(mode);
    first.labels.push('last-path-moved', 'other');
    first.ignoreField = 'labels';
    assert.match((await svc.resetDemo()).warning, /last-path-moved/);
    assert.ok(first.labels.includes('last-path-moved'));
    delete first.ignoreField;
    assert.equal((await svc.resetDemo()).warning, null);
    assert.ok(!first.labels.includes('last-path-moved'));
    assert.ok(first.labels.includes('other'));
  });
}

site('Demo · the hourly scan cannot edit Jira dates or labels, the admin roll restores a missing declaration', async (_, advance) => {
  const jobs = await seed('labels');
  const starts = jobs.map((job) => stored(job).start);
  jobs[0].labels = jobs[0].labels.filter((l) => l !== label);
  jobs[0].labels.push('unrelated');
  advance(3 * minute);
  await handlers.hourlySync();
  assert.equal(stored(jobs[0]).downtimeMin, undefined);
  assert.equal(stored(jobs[1]).downtimeMin, 40);
  advance(5 * day);
  await handlers.hourlySync();
  assert.equal((await svc.board({ persist: true })).demoWaiting, true);
  assert.equal(edits().length, 0);
  await svc.demoMaintenance();
  await svc.syncNow();
  assert.equal(edits().length, 25);
  for (const [i, job] of jobs.entries()) {
    assert.equal(stored(job).start, starts[i] + 7 * day);
    assert.equal(stored(job).end, starts[i] + 7 * day + 330 * minute);
    assert.equal(stored(job).downtimeMin, 40);
    assert.equal(job.labels.filter((l) => l === label).length, 1);
  }
  assert.ok(jobs[0].labels.includes('unrelated'));
});

site('Demo · open bookings still leave 30 minutes for rollback when Saturday loses an hour', async (_, advance) => {
  advance(Date.UTC(2024, 3, 8, 12) - Date.now());
  await svc.seed({ projectKey: 'OPS', tz: 'Asia/Gaza', confirmReplace: true });
  advance(5 * day);
  // On 20 April the clock jumps from 02:00 to 03:00 during this window.
  const state = await svc.keepDemoFresh(await store.readState(), { persist: false });
  const saturday = state.windows.find((w) => w.id === 'w-sat');
  const reboots = state.changes.filter((c) => rebootRefs.includes(c.ref));
  assert.equal(reboots.length, 2);
  for (const job of reboots) {
    assert.equal(job.start, saturday.start);
    assert.equal(job.end - job.start, 270 * minute);
    assert.equal(job.end + 30 * minute, saturday.end);
  }
});

site('Demo · reset upgrades the former 06:00 bookings and removes their real rollback spill', async () => {
  const jobs = await seed('labels');
  const { saturday } = await store.getSettings();
  for (const job of jobs) job.fields[to] = time(saturday + 360 * minute);
  await svc.syncNow();
  const before = await svc.board();
  const spill = before.windows.find((w) => w.id === 'other');
  assert.equal(before.totals.costAtRisk, 101700);
  assert.equal(spill.totals.costAtRisk, 15300);
  const sso = before.windows[0].collisions.find((c) => c.changes.some((change) => change.key === jobs[0].key));
  assert.equal(spill.collisions[0].id, sso.id);
  assert.equal((await svc.resetDemo()).warning, null);
  await svc.syncNow();
  for (const job of jobs) {
    assert.equal(Date.parse(job.fields[to]), saturday + 330 * minute);
    assert.ok(job.labels.includes(label));
  }
  assert.equal(jira.issues.size, 25);
  const after = await svc.board();
  assert.equal(after.windows.some((w) => w.id === 'other'), false);
  assert.equal(after.totals.costAtRisk, 101700);
});

site('Demo · resetting an older Jira week upgrades both short bookings without recreating the tickets', async (_, advance) => {
  const jobs = await seed('labels');
  const { saturday } = await store.getSettings();
  jobs[1].summary = 'Patch sso-2 operating system';
  for (const [i, job] of jobs.entries()) {
    const start = saturday + (120 + i * 20) * minute;
    job.fields[from] = time(start);
    job.fields[to] = time(start + 40 * minute);
    job.labels = job.labels.filter((l) => l !== label);
  }
  await svc.syncNow();
  const before = (await svc.board()).totals;
  assert.deepEqual([before.naive, before.costAtRisk], [28, 91500]); // prior demo
  advance(5 * day);
  const reset = await svc.resetDemo();
  assert.equal(reset.settings.demoSource, true);
  assert.equal(jira.issues.size, 25);
  await svc.syncNow();
  for (const job of jobs) {
    assert.equal(stored(job).start, saturday + 7 * day);
    assert.equal(stored(job).end, saturday + 7 * day + 330 * minute);
    assert.equal(stored(job).downtimeMin, 40);
    assert.ok(job.labels.includes(label));
  }
  const after = (await svc.board()).totals;
  assert.deepEqual([after.naive, after.costAtRisk], [38, 101700]);
});

site('Demo · a Jira administrator without project edit rights cannot restore labels during a week rollover', async (_, advance) => {
  const [first] = await seed('text');
  first.labels = first.labels.filter((l) => l !== label);
  advance(5 * day);
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  await svc.demoMaintenance();
  assert.match((await svc.setup()).settings.demoWarning, /Last Path times/);
  assert.ok(!first.labels.includes(label));
  assert.equal(edits().length, 0);
});

site('Demo · reset and retention require edit rights and report unconfirmed duration labels', async () => {
  const [first, second] = await seed('local');
  first.labels = first.labels.filter((l) => l !== label);
  jira.users.admin.perms.OPS = ['BROWSE_PROJECTS'];
  assert.match((await svc.resetDemo()).warning, /reboot duration/);
  const result = await svc.removeDemo({ deleteIssues: false });
  assert.equal(result.labelFailures, 1);
  assert.ok(second.labels.includes(label));
  assert.equal(edits().length, 0);
});

site('Demo · any other label problem still appears after applying, and a changed declaration still invalidates Apply', async () => {
  const [first] = await seed('labels');
  const plan = await svc.propose(context);
  first.labels = first.labels.filter((l) => l !== label);
  await assert.rejects(svc.apply(context, plan.id), /changed/);
  assert.equal(edits().length, 0);
  first.labels.push(label);
  await svc.apply(context, (await svc.propose(context)).id);
  first.labels.push('last-path-downtime-0m');
  assert.match((await svc.issueView(subject(first))).labelWarning, /downtime-0m/);
});

site('Demo · an ambiguous retained-label receipt never authorizes an extra PUT or a success report', async () => {
  const [first, second] = await seed('local');
  first.ignoreField = 'labels';
  const result = await svc.removeDemo({ deleteIssues: false });
  assert.equal(result.labelFailures, 1);
  assert.ok(first.labels.includes(label) && !second.labels.includes(label));
  assert.equal(edits().length, 2);
});
