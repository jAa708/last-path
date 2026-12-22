import assert from 'node:assert/strict';
import { api, config, context, edits, enable, features, handlers, item, jira, map, minute,
  now, payload, site, start, store, stored, subject, svc, time } from './site.mjs';
import { mount } from '../review-ui.cjs';

const group = (ids) => ({ k: 1, of: [...ids].map((id) => 'ci:' + id) });
const topology = (...pools) => ({
  groups: [], cis: [...new Set(pools.join(''))].map((id) => ({ id })),
  services: [{ id: 'shop', name: 'Shop', structure: { all: pools.map(group) } }],
});
const rolling = (items) => {
  const issue = item(items);
  issue.labels.push('last-path-rolling');
  return issue;
};

site('F3 · a limited service cannot certify a partner safe on any surface, other windows stay exact', async (t) => {
  const windows = [-60, 0].map((m) => ({
    type: 'maintenance', id: String(m), name: m ? 'Earlier' : 'Night',
    start: start + m * minute, end: start + (m + 60) * minute,
  }));
  await store.commitMap(topology('ab', 'cd'), { tz: 'UTC', bufferMin: 0 }, windows);
  rolling('a,b,c');
  const b = item('d', start - 60 * minute, 120);
  await enable();
  assert.equal((await svc.issueView(subject(b))).status, 'red');
  let elapsed = 0;
  t.mock.method(performance, 'now', () => (elapsed += 2000));
  const view = await svc.board({ facts: false });
  assert.equal(view.changes.find((c) => c.id === b.id).status, 'unchecked');
  assert.equal(view.totals.safe, 0);
  assert.equal(view.totals.rollingUnchecked, 1);
  assert.equal(view.windows[0].totals.safe, 1);
  assert.equal(view.windows[1].totals.rollingUnchecked, 1);
  const text = await svc.collisionsText('Night');
  assert.match(text, /Not checked · 1 change affected by the rolling limit/);
  assert.doesNotMatch(text, /items missing|too many rolling combinations/);
  assert.match(await svc.changeText(b.key), /could not rule out/);
  await svc.syncVerdicts();
  assert.equal(b.props['last-path'].verdict, 'unchecked');
  assert.match(b.props['last-path'].warning, /time limit/);
  assert.equal((await features.issueStatus(b.id)).status.value.label, 'Not checked');
});

site('F4 · an unsuccessful search follows every operational result, without its private JQL', async (_, advance) => {
  const a = item();
  await enable();
  advance(121000);
  jira.searchError = 'private OPS-777';
  const board = await svc.board();
  const list = await handlers.actListCollisions({});
  const messages = [board.warning, (await svc.propose(context)).warning, await svc.proposeText(context),
    list, await handlers.actExplainChange({ issueKey: a.key })];
  for (const text of messages) {
    assert.match(text, /Jira search failed.*out of date/);
    assert.doesNotMatch(text, /private|OPS-777|does not combine/);
  }
  assert.match(list, /Safe in the available schedule · 1 change/);
  const w = board.windows.find((w) => w.totals.safe === 1);
  const window = await mount('board', 'WindowSchedule', { w, searchWarning: board.searchWarning });
  assert.doesNotMatch(window().text, /safe as scheduled/);
  assert.match(window({ w, searchWarning: '' }).text, /safe as scheduled/);
  delete jira.searchError;
  assert.equal((await svc.board()).warning, '');
});

site('F4 · a continuation or a capacity limit remains visible until a complete scan', async (t, advance) => {
  item(); item('b');
  await enable();
  advance(121000);
  jira.pageSize = 1;
  const client = api.asApp();
  const delay = t.mock.method(api, 'asApp', () => ({ requestJira(path, opts) {
    if (path.endsWith('/search/jql') && JSON.parse(opts.body).nextPageToken) {
      throw Object.assign(new Error('delayed'), { ambiguous: true });
    }
    return client.requestJira(path, opts);
  } }));
  const plan = await svc.propose(context);
  assert.match(plan.warning, /search is still in progress/);
  delay.mock.restore();
  assert.equal((await svc.board()).warning, '');
  assert.match(svc.scheduleWarning({ source: { ...config, lastSync: { partial: true } } }), /did not cover all changes/);
});

site('F17 · the board, issue panel, list and explanation use only compatible rolling witnesses', async () => {
  await store.commitMap(topology('abe', 'cdf'), { tz: 'UTC' });
  const a = rolling('a,c');
  const b = rolling('b,d');
  await enable();
  const view = await svc.issueView(subject(a));
  const board = await svc.board();
  const ev = board.windows.find((w) => w.exposures.length).exposures[0];
  const card = await mount('board', 'Exposure', { ev });
  const panel = await mount('panel', 'Verdict', { view });
  for (const text of [card().text, panel().text, await svc.collisionsText(), await svc.changeText(a.key)]) {
    assert.match(text, /with a and b down, a failure of e/);
    assert.match(text, /with c and d down, a failure of f/);
    assert.doesNotMatch(text, /depends on (e, f|f, e)/);
  }
  b.security = true;
  const limited = await svc.changeText(a.key);
  assert.doesNotMatch(limited, /with a and b down|with c and d down/);
  assert.ok(!limited.includes(b.key));
  assert.match(limited, /Item details are restricted by Jira/);
});

site('F28 · budget the full list of 240 long rows, including multibyte characters and JSON escapes', async () => {
  const value = 'ñ"\\'.repeat(4000);
  const rows = Array.from({ length: 240 }, (_, n) => {
    const i = item();
    const at = start + n * 90 * minute;
    return { id: i.id, key: i.key, cis: [value + n], start: at, end: at + 30 * minute };
  });
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 5_000_000);
  await store.putChanges(rows);
  for (const text of [await svc.collisionsText(), await handlers.actListCollisions({}), await svc.changeText(rows[0].key)]) {
    assert.ok(Buffer.byteLength(JSON.stringify(text)) <= 24_000);
    assert.match(text, /^Response shortened/);
    assert.ok(!text.includes(value.slice(0, 100)) || text.includes(value));
  }
  const pair = 'OPS-1 + OPS-2 ' + '€'.repeat(9000);
  assert.doesNotMatch(svc.boundedText('First line\n' + pair), /OPS-1/);
});

site('F29 · a run-up keeps both minimal causes in the board and list, including a hidden partner', async () => {
  await store.commitMap(topology('abc'), { tz: 'UTC', bufferMin: 0 });
  item('a'); const other = item('a'); item('b'); item('c', start + 30 * minute);
  await enable();
  for (const hidden of [false, true]) {
    other.security = hidden;
    const card = (await svc.board()).windows.flatMap((w) => w.collisions)[0];
    const row = card.runUps[0];
    assert.equal(row.services[0].alternatives.length, 2);
    const render = await mount('board', 'Collision', { ev: card });
    render().child('RowActions').onToggle();
    const text = await svc.collisionsText();
    for (const line of [render().text, text.split('\n').find((s) => s.includes('around this outage'))]) {
      assert.ok(line.includes('OPS-1 + OPS-3 or ' + (hidden ? 'a work item you cannot see' : 'OPS-2') + ' + OPS-3'), line);
      assert.ok(!line.includes('OPS-1 + OPS-2 + OPS-3'));
    }
    if (hidden) assert.ok(!text.includes(other.key));
  }
});

for (const flow of ['sidebar', 'apply']) {
  site('F31 · manual ' + flow + ' rejects a status edit during the last reconciled pin search', async (t) => {
    const pair = [item('a'), item('b')];
    for (const [i, issue] of pair.entries()) {
      issue.labels = [];
      issue.fields.updated = time(now);
      await svc.saveChange(subject(issue), { ...payload, time: '02:00', cis: ['ab'[i]] });
    }
    await enable({ ...config, pinJql: 'status = "Awaiting implementation"' });
    const p = await svc.propose(context);
    const moved = pair.find((i) => i.key === p.moves[0].key);
    const client = api.asApp();
    let changed = false;
    t.mock.method(api, 'asApp', () => ({ async requestJira(path, opts) {
      const result = await client.requestJira(path, opts);
      const query = opts.body && JSON.parse(opts.body);
      if (query?.reconcileIssues?.length === 1 && query.jql.includes('Awaiting implementation')) {
        moved.fields.status = { name: 'Awaiting implementation' };
        moved.fields.updated = time(now + minute);
        changed = true;
      }
      return result;
    } }));
    if (flow === 'apply') await assert.rejects(svc.apply(context, p.id), /changed in Jira/);
    else assert.match((await svc.saveChange(subject(moved), payload)).jiraError, /changed in Jira/);
    assert.ok(changed);
    assert.equal(edits().length, 0);
    assert.equal(stored(moved).start, start);
  });
}

site('F40 · distinguish the two 01:00 ticks by their actual offsets in New York', async () => {
  const at = Date.UTC(2027, 10, 7, 4);
  await store.commitMap(map, { tz: 'America/New_York' }, [
    { id: 'night', type: 'maintenance', name: 'Night', start: at, end: at + 240 * minute },
  ]);
  const i = item('a', at);
  await store.putChange({ id: i.id, key: i.key, cis: ['a'], start: at, end: at + 60 * minute });
  const { ticks } = (await svc.board()).windows[0].timeline;
  assert.deepEqual(ticks.map((x) => x.leftPct), [0, 25, 50, 75]);
  assert.deepEqual(ticks.map((x) => x.label), ['00:00', '01:00 UTC-04:00', '01:00 UTC-05:00', '02:00']);
});
