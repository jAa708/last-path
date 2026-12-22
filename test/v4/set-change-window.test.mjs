import assert from 'node:assert/strict';
import { api, ci, config, context, edits, enable, evaluationDemo as demo, from, handlers, item, jira, map, minute, payload, site, start,
  store, stored, subject, svc, time, to } from '../v3/site.mjs';

const actor = { principal: context };
const move = (input, invocation = actor) => handlers.actSetChangeWindow(input, invocation);
const sunday = { key: 'ITC-5', start: '2026-12-27 02:00' };
const dates = (issue) => [Date.parse(issue.fields[from]), Date.parse(issue.fields[to])];
const cached = (issue) => [stored(issue)?.start, stored(issue)?.end];
const simulation = async ({ key, start }) => {
  const answer = await handlers.actWhatIfMove({ issueKey: key, newStart: start }, actor);
  return JSON.parse(answer.split('```json\n')[1].split('```')[0]);
};

// A Jira search may refresh the cache. No refusal may change the target dates,
// attempt a Jira write (even a rejected one), or add a comment, label or property.
async function refused(input, reason, invocation) {
  const issue = [...jira.issues.values()].find((row) => row.key === input.key);
  const previous = issue && cached(issue);
  const snapshot = structuredClone(jira.issues);
  jira.log.length = 0;
  const answer = await move(input, invocation);
  assert.deepEqual(jira.log.filter(({ method, path }) => ['PUT', 'DELETE', 'PATCH'].includes(method) ||
    (method === 'POST' && /\/issue(?:$|\/[^/]+\/)/.test(path))), [], answer);
  assert.deepEqual(jira.issues, snapshot);
  if (issue) assert.deepEqual(cached(issue), previous);
  assert.doesNotMatch(answer, /[\r\n]/);
  assert.match(answer, reason);
  return answer;
}

site('set-change-window · P9 moves ITC-5 to Sunday, keeps the hour and Reset demo restores Saturday', async (_, advance) => {
  const job = await demo(advance);
  const original = dates(job);
  assert.deepEqual(original, [Date.UTC(2026, 11, 26, 9), Date.UTC(2026, 11, 26, 10)]);
  job.fields.assignee = { accountId: 'alice', accountType: 'atlassian' };
  job.fields.reporter = { accountId: 'last-path', accountType: 'app' };
  assert.equal((await simulation(sunday)).verdict, 'no-redundancy');
  assert.equal((await svc.board({ facts: false })).totals.collisions, 3);
  jira.log.length = 0;
  const reply = await move({ ...sunday, accountId: 'forged' });
  assert.ok(reply.split('\n').length <= 2, reply);
  assert.match(reply, /ITC-5.*Sun, Dec 27, 02:00.*03:00/);
  assert.match(reply, /3 outages → 2/);
  assert.deepEqual(edits().map(({ who, path }) => [who, path]), [['admin', '/rest/api/3/issue/' + job.id]]);
  assert.deepEqual(dates(job), [Date.UTC(2026, 11, 27, 7), Date.UTC(2026, 11, 27, 8)]);
  assert.deepEqual(cached(job), dates(job));
  assert.equal(job.fields[ci], 'web-1');
  assert.ok(job.labels.includes('last-path-moved'));
  assert.equal(job.comments.length, 1);
  const [note] = job.comments;
  assert.deepEqual(note.properties, [{ key: 'sd.public.comment', value: { internal: true } }]);
  assert.match(JSON.stringify(note.body), /moved at the user's request after a safe check/i);
  const mentions = note.body.content.map((p) => p.content.filter((s) => s.type === 'mention').map((s) => s.attrs.id));
  assert.deepEqual(mentions.filter((ids) => ids.length), [['admin'], ['alice']]);
  assert.match(JSON.stringify(note.body), /please re-approve/);
  // The remaining pair now has its own amber finding. An unchanged planned outage
  // on Reporting during the new time is unrelated to the move.
  const { totals } = await svc.board({ facts: false });
  assert.deepEqual([totals.collisions, totals.exposures, totals.alone], [2, 2, 1]);
  await refused(sunday, /already scheduled/);
  assert.equal((await svc.resetDemo()).warning, null);
  assert.deepEqual(dates(job), original);
  assert.deepEqual(cached(job), original);
  assert.ok(!job.labels.includes('last-path-moved'));
  assert.equal((await svc.board({ facts: false })).totals.collisions, 3);
});

site('set-change-window · window fit, joint outage, lost spare and solo outage agree with what-if', async (_, advance) => {
  await demo(advance);
  for (const [key, start, verdict, reason, service] of [
    ['ITC-1', '2026-12-26 04:10', 'outside-window', /window/i],
    ['ITC-5', '2026-12-26 03:40', 'outage', /outage/i, /Online store/],
    ['ITC-8', '2026-12-26 04:10', 'no-redundancy', /spare|redundancy/i, /Payroll.*Email|Email.*Payroll/],
    ['ITC-23', '2026-12-27 00:10', 'planned-outage', /outage/i, /Reporting/],
  ]) {
    const input = { key, start };
    assert.equal((await simulation(input)).verdict, verdict);
    const answer = await refused(input, reason);
    if (service) {
      assert.match(answer, service);
      assert.match(answer, /Look for another start or use Find safe times on the board/);
    }
  }
});

site('set-change-window · checks the supplied end including rollback, and honours an ISO offset or local time', async (_, advance) => {
  const job = await demo(advance);
  const input = { key: job.key, start: '2026-12-26 02:30' };
  assert.equal((await simulation(input)).verdict, 'no-redundancy');
  // Extending by just one minute reaches ITC-6 during rollback.
  assert.match(await refused({ ...input, end: '2026-12-26 03:31' }, /spare|redundancy/i), /Online store/);
  await refused({ ...sunday, end: '2026-12-27 05:31' }, /window/i);
  const reply = await move({ key: job.key, start: '2026-12-27 02:00', end: '2026-12-27T04:15:00-04:00' });
  assert.match(reply, /02:00.*03:15/);
  assert.deepEqual(dates(job), [Date.UTC(2026, 11, 27, 7), Date.UTC(2026, 11, 27, 8, 15)]);
  assert.deepEqual(cached(job), dates(job));
});

site('set-change-window · a blank or null optional end keeps the original duration', async (_, advance) => {
  const job = await demo(advance);
  const [beforeStart, beforeEnd] = dates(job);
  for (const end of ['', '   ', null]) {
    const reply = await move({ ...sunday, end });
    assert.match(reply, /ITC-5.*Sun, Dec 27, 02:00.*03:00/);
    const [movedStart, movedEnd] = dates(job);
    assert.equal(movedEnd - movedStart, beforeEnd - beforeStart);
    assert.deepEqual(cached(job), dates(job));
    assert.equal((await svc.resetDemo()).warning, null);
  }
});

site('set-change-window · a window refusal still identifies a simultaneous outage and offers alternatives', async (_, advance) => {
  await demo(advance);
  const input = { key: 'ITC-5', start: '2026-12-26 04:45' };
  const preview = await simulation(input);
  assert.equal(preview.windowFit, false);
  assert.equal(preview.verdict, 'outage');
  const reply = await refused(input, /window/i);
  assert.match(reply, /outage.*Online store.*Look for another start/i);
});

site('set-change-window · P4 a solo no-spare note is informational when what-if is safe', async (_, advance) => {
  await demo(advance);
  const input = { key: 'ITC-1', start: '2026-12-26 03:00' };
  const preview = await simulation(input);
  assert.equal(preview.verdict, 'safe');
  assert.deepEqual(preview.lastPaths[0].services, ['Payroll']);
  assert.match(await move(input), /ITC-1.*03:00.*05:00/);
  assert.equal(edits().length, 1);
});

site('set-change-window · refuses invalid times, ambiguous keys and payload-only identity', async (_, advance) => {
  await demo(advance);
  await refused({ ...sunday, accountId: 'admin' }, /identity|account|signed|user|confirm who/i, {});
  await refused({ ...sunday, key: 'ITC-5,ITC-6' }, /key|work item|change/i);
  await refused({ ...sunday, start: 'Saturday 25:00' }, /time|start|read/i);
  await refused({ ...sunday, start: 'unknown\n\ntime' }, /time|start|read/i);
  await refused({ ...sunday, end: 'Sunday 02:80' }, /time|end|read/i);
  await refused({ ...sunday, end: '2026-12-27 01:00' }, /end|duration|minutes/i);
});

site('set-change-window · hidden or absent work cannot be named or moved', async (_, advance) => {
  const job = await demo(advance);
  job.security = true;
  const hidden = await refused(sunday, /visible|see|access|not found/i);
  assert.doesNotMatch(hidden, /ITC-5|Kernel patch|web-1/i);
  await refused({ ...sunday, key: 'ITC-999' }, /visible|see|access|not found/i);
});

site('set-change-window · requires Edit as the user and project administration when enabled', async (_, advance) => {
  const job = await demo(advance);
  const requested = (permission) => jira.log.some(({ who, path }) => who === 'admin' &&
    path.includes('mypermissions') && path.includes('issueId=' + job.id) && path.includes(permission));
  jira.users.admin.perms.ITC = ['BROWSE_PROJECTS'];
  await refused(sunday, /edit/i);
  assert.ok(requested('EDIT_ISSUES'));
  jira.users.admin.perms.ITC.push('EDIT_ISSUES', 'ADD_COMMENTS');
  await svc.savePlanning({ preferExact: true, projectAdminsOnly: true, previous: { preferExact: true, projectAdminsOnly: false } });
  await refused({ ...sunday, projectAdminsOnly: false }, /project admin|administer projects/i);
  assert.ok(requested('ADMINISTER_PROJECTS'));
  jira.users.admin.perms.ITC.push('ADMINISTER_PROJECTS');
  assert.match(await move(sunday), /ITC-5.*02:00.*03:00/);
  assert.equal(edits().length, 1);
});

site('set-change-window · a pin added after a safe preview takes effect immediately', async (_, advance) => {
  const job = await demo(advance);
  assert.equal((await simulation(sunday)).verdict, 'no-redundancy');
  job.labels.push('last-path-pinned');
  await refused(sunday, /pinned/i);
});

site('set-change-window · local schedules, including the fallback demo without Jira dates, stay local', async (_, advance) => {
  const issue = item();
  await svc.saveChange(subject(issue), payload);
  await refused({ key: issue.key, start: time(start) }, /Jira/i);
  const demoJob = await demo(advance, false);
  assert.equal(stored(demoJob).origin, 'manual');
  await refused(sunday, /Jira/i);
});

site('set-change-window · unverified work or an incomplete Jira search cannot give clearance', async () => {
  const job = item('a, missing');
  await enable();
  const input = { key: job.key, start: time(start + 90 * minute) };
  assert.equal((await simulation(input)).verdict, 'unchecked');
  await refused(input, /could not confirm.*safe/i);
  job.fields[ci] = 'a';
  jira.searchError = () => 'private search failed';
  assert.doesNotMatch(await refused(input, /confirm the whole schedule/), /private search/);
});

// The ordinary Jira source has a real keep-in-place query, unlike the seeded demo.
async function scheduled(minutes = 60) {
  await store.commitMap({ ...map, groups: [{ ...map.groups[0], of: ['ci:a', 'ci:b', 'ci:c'] }] },
    { tz: 'UTC', freezes: [{ id: 'closed', name: 'Freeze', start: start + 195 * minute, end: start + 225 * minute }] });
  const job = item('a', start, minutes);
  await enable({ ...config, pinJql: 'status = "Approved"' });
  return job;
}

site('set-change-window · an approval after the sync or an unconfirmed keep-in-place search stops the edit', async () => {
  const job = await scheduled();
  const input = { key: job.key, start: time(start + 90 * minute) };
  assert.equal((await simulation(input)).verdict, 'safe');
  jira.searchError = (jql) => jql.includes('Approved') && 'private filter';
  assert.doesNotMatch(await refused(input, /keep-in-place/i), /private filter/);
  delete jira.searchError;
  job.fields.status.name = 'Approved';
  await refused(input, /keep-in-place/i);
});

site('set-change-window · freeze covers both work and rollback, touching the boundary is allowed', async () => {
  const job = await scheduled();
  const at = (minutes) => ({ key: job.key, start: time(start + minutes * minute) });
  await refused(at(200), /freeze/i);
  await refused(at(106), /freeze/i);
  const reply = await move(at(105));
  assert.deepEqual(dates(job), [start + 105 * minute, start + 165 * minute], reply);
  assert.equal(edits().length, 1);
});

site('set-change-window · a new hidden neighbour after what-if blocks the now unsafe move anonymously', async () => {
  const job = await scheduled();
  const input = { key: job.key, start: time(start + 90 * minute) };
  assert.equal((await simulation(input)).verdict, 'safe');
  const hidden = item('b', start + 95 * minute);
  hidden.security = true;
  const reply = await refused(input, /spare|redundancy/i);
  assert.match(reply, /Shop/);
  assert.ok(!reply.includes(hidden.key) && !reply.includes(hidden.summary));
});

site('set-change-window · shares the Apply lock, edit lock and lead time with board operations', async (_, advance) => {
  const job = await scheduled();
  const input = { key: job.key, start: time(start + 90 * minute) };
  for (const lock of ['apply-schedule', 'edit:' + job.id]) {
    await store.withClaim(lock, () => refused(input, /progress|busy|try again/i));
  }
  advance(start - Date.now() - 15 * minute);
  await refused(input, /lead|30.minute/i);
  advance(20 * minute);
  await refused(input, /started|past/i);
});

site('set-change-window · a rejected label edit cannot leave a rescheduled issue or a success note', async () => {
  const job = await scheduled();
  const original = dates(job);
  job.blocked = ['labels'];
  const reply = await move({ key: job.key, start: time(start + 90 * minute) });
  assert.match(reply, /last-path-moved/);
  assert.equal(edits().length, 1);
  assert.deepEqual(dates(job), original);
  assert.deepEqual(cached(job), original);
  assert.ok(!job.labels.includes('last-path-moved'));
  assert.deepEqual(job.comments, []);
});

site('set-change-window · omitting end preserves an existing short Jira booking', async () => {
  const job = await scheduled(2);
  const input = { key: job.key, start: time(start + 90 * minute) };
  assert.equal((await simulation(input)).verdict, 'safe');
  const reply = await move(input);
  assert.deepEqual(dates(job), [start + 90 * minute, start + 92 * minute], reply);
  assert.deepEqual(cached(job), dates(job));
});

for (const recover of [true, false]) {
  site('set-change-window · never repeat the PUT after a ' + (recover ? 'temporary' : 'persistent') + ' read-back failure', async (t) => {
    const job = await scheduled();
    const client = api.asUser();
    const target = '/rest/api/3/issue/' + job.id;
    let sent = false, checks = 0;
    t.mock.method(api, 'asUser', () => ({
      async requestJira(path, options) {
        if (sent && path.startsWith(target + '?fields=')) {
          checks++;
          if (!recover || checks === 1) return { status: 503, ok: false, text: async () => '{}' };
        }
        if (path === target && options.method === 'PUT') sent = true;
        return client.requestJira(path, options);
      },
    }));
    const reply = await move({ key: job.key, start: time(start + 90 * minute) });
    assert.equal(edits().length, 1);
    assert.equal(checks, 2);
    assert.deepEqual(dates(job), [start + 90 * minute, start + 150 * minute]);
    if (recover) {
      assert.match(reply, /Jira updated/);
      assert.deepEqual(cached(job), dates(job));
      assert.equal(job.comments.length, 1);
    } else {
      assert.match(reply, /check.*Jira|unconfirmed/i);
      assert.doesNotMatch(reply, /Jira updated/);
      assert.deepEqual(job.comments, []);
      assert.equal((await store.getSettings()).source.lastSync.continuing, true);
    }
  });
}
