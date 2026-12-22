import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { findingAt, moments } from '../../path-view/model.js';
import { mount, text } from '../review-ui.cjs';
import { context, enable, evaluationDemo, features, item, map, minute, now, site, start, store, subject, svc, to } from '../v3/site.mjs';
const { whatIf } = await import('../../src/backend/panelActions.js');
const { pathView } = await import('../../src/backend/pathView.js');

const board = (data, frame) => mount('board', 'App', {}, async () => data, frame);
const panel = async (issue) => {
  const view = await svc.issueView(subject(issue));
  const app = await mount('panel', 'App', {}, async () => view);
  return (await mount('panel', 'Verdict', app().child('Verdict')))();
};

site('The board names the missing dates once, even with sync details open. The sidebar also flags unfinished work.', async () => {
  const draft = item('a');
  draft.fields[to] = null;
  const invalid = item('a', start, -1);
  invalid.security = true;
  const overrun = item('a', now - 91 * minute);
  overrun.fields.status = { name: 'Implementing', statusCategory: { key: 'indeterminate' } };
  overrun.security = true;
  const scheduled = item('b');
  await enable();
  const data = await svc.board();
  assert.equal(data.source.lastSync.skipped.noDates, 1);
  const app = await board(data);
  app().button('How this was checked').onClick();
  const source = await mount('board', 'SourceLine', app().child('SourceLine'));
  const all = app().text + source().text;
  assert.equal(all.match(/with incomplete or invalid planned dates/g)?.length, 1);
  assert.equal(all.match(/was due to end and is still open/g)?.length, 1);
  assert.doesNotMatch(all, /work item without planned dates|with invalid dates|safe as scheduled/);
  const side = await panel(scheduled);
  assert.equal(side.text.match(/has incomplete or invalid planned dates in Jira/g)?.length, 1);
  assert.equal(side.text.match(/was due to end and is still open/g)?.length, 1);
  for (const hidden of [invalid, overrun]) assert.ok(!(all + side.text).includes(hidden.key));
});

site('A rollback in a freeze gets a warning in the row, count, schedule, timeline and sidebar', async () => {
  const freeze = { id: 'f', name: 'Year end', type: 'freeze', start: start + 60 * minute, end: start + 80 * minute };
  const night = { id: 'w', name: 'Early', type: 'maintenance', start, end: start + 90 * minute };
  await store.commitMap(map, { tz: 'UTC' }, [night, freeze]);
  const job = item('a');
  await enable();
  const app = await board(await svc.board());
  assert.match(app().text, /1 change in a freeze/);
  assert.doesNotMatch(app().text, /Nothing to look at/);
  // The shallow renderer returns the status passed to verdictOf.
  assert.equal(text(app().child('StatusLabel').children), 'freeze');
  const schedule = await mount('board', 'WindowSchedule', app().child('WindowSchedule'));
  assert.doesNotMatch(schedule().text, /safe as scheduled/);
  const timeline = await mount('parts', 'Timeline', schedule().child('Timeline'));
  const lane = timeline().find((p, n) => n.type === 'Lane' && p.link === job.key, 'frozen change');
  assert.match((await mount('parts', 'Lane', lane))().text, /In a freeze/);
  const legend = await mount('parts', 'Legend', timeline().child('Legend'));
  assert.match(legend().text, /In a freeze/);
  assert.doesNotMatch(legend().text, /Safe/);
  const side = await panel(job);
  assert.equal(text(side.child('StatusLabel').children), 'freeze');
  assert.match(side.text, /In a freeze.*Year end/);
  assert.doesNotMatch(side.text, /On its own:\s*safe/);
  assert.ok(side.button('Find a safe time'));
  const editor = await mount('panel', 'Editor', { view: await svc.issueView(subject(job)) },
    (action, payload) => { assert.equal(action, 'whatIf'); return whatIf(subject(job), payload); });
  await editor().button('Check first').onClick();
  assert.match(editor().text, /At this time: In a freeze/);
  assert.equal(editor().child('SectionMessage').appearance, 'warning');

  const hidden = item('b');
  hidden.security = true;
  await svc.syncNow();
  const worse = await board(await svc.board());
  assert.equal(text(worse().child('StatusLabel').children), 'red');
  assert.match(worse().text, /Also in a freeze \(Year end\)/);
  assert.ok(!worse().text.includes(hidden.key));
});

site('The sidebar shows the outside rollback times and distinguishes an item without dependencies from a missing one', async () => {
  const late = item('a', start + 225 * minute);
  const unused = item('c');
  await enable();
  const lateView = await panel(late);
  assert.equal(text(lateView.child('StatusLabel').children), 'green');
  assert.match(lateView.text, /outside every maintenance window.*05:45.*06:45.*07:15/i);
  const side = await panel(unused);
  const note = 'No service depends on c in this map. Add the dependency or confirm there is none.';
  assert.ok(side.text.includes(note));
  assert.doesNotMatch(side.text, /outside the service map|not in the current service map/i);
  const app = await board(await svc.board());
  assert.ok(app().text.includes(note));
  const schedule = await mount('board', 'WindowSchedule', app().child('WindowSchedule'));
  assert.match(schedule().text, /items and their service dependencies/);
  assert.doesNotMatch(schedule().text, /outside the service map|safe as scheduled/);
});

site('The demo opens the cards on Payroll, outages first in the order of the night, then what has no spare left', async (_, advance) => {
  await evaluationDemo(advance);
  const app = await board(await svc.board({ facts: false }));
  app().button('How this was checked').onClick();
  assert.match(app().text, /An overlap warning is two changes that touch the same service at the same time\./);
  const saturday = app().find((p, n) => n.type === 'WindowSection' && p.w.id === 'w-sat', 'Saturday');
  const section = await mount('board', 'WindowSection', saturday);
  const cards = section().nodes.filter((n) => n.props.ev).map((n) => n.props.ev);
  assert.deepEqual(cards[0].services.map((s) => s.name), ['Payroll']);
  assert.deepEqual(cards[0].changes.map((c) => c.key).sort(), ['ITC-1', 'ITC-2']);
  assert.match(cards[0].when, /01:30/);
  assert.deepEqual(cards.map((c) => [c.type, !!c.unfixed]), [
    ['collision', false], ['collision', false], ['collision', true], ['exposure', false],
  ]);
  const missed = await mount('board', 'Collision', { ev: { ...cards[0], plannedOverlap: false } });
  assert.equal(missed().child('CardTitle').tag.text, 'Missed by overlap checks');
});

site('The frame opens once on the first card and Next problem reaches the uncertain booking last in the demo', async (_, advance) => {
  await evaluationDemo(advance);
  const data = await svc.board({ facts: false });
  const view = await pathView(context);
  const night = view.windows[0];
  const state = { view };
  // Run the frame's actual focus and Next problem handlers with drawing disabled.
  const source = readFileSync(new URL('../../path-view/main.js', import.meta.url), 'utf8');
  const handlers = ['focusOn', 'nextProblem'].map((name) => source.match(new RegExp(`function ${name}\\([^]*?^}`, 'm'))[0]);
  let scrolled = 0;
  const { focusOn, nextProblem } = runInNewContext([...handlers, '({focusOn, nextProblem})'].join('\n'), {
    state, moments, scene: () => view.scenarios.now, span: () => night, clampTime: (t) => t,
    root: { scrollIntoView() { scrolled += 1; } }, still: true, draw() {}, pause() {},
  });
  let ready;
  const sent = [];
  const frame = {
    onPathViewReady(fn) { ready = fn; },
    tellPathView(action, payload) {
      sent.push({ action, ...payload });
      if (action === 'focus') focusOn(payload);
    },
  };
  // A saved list can arrive out of order. The frame and the cards still agree on the first night.
  const app = await board({ ...data, windows: [...data.windows].reverse() }, frame);
  assert.equal(app().nodes.find((n) => n.type === 'WindowSection').props.w.id, night.id);
  assert.equal(sent.length, 0);
  ready(); app();
  assert.deepEqual(sent, [{ action: 'focus', service: 'payroll', start: night.start + 90 * minute, quiet: true }]);
  assert.equal(scrolled, 0, 'opening the board must leave its numbers on screen');
  assert.equal(state.windowId, night.id);
  assert.deepEqual(findingAt(view.scenarios.now, state.service, state.t).changes[0], ['ITC-1', 'ITC-2']);
  const cycle = [];
  for (let step = 0; step < 6; step++) {
    cycle.push([state.service, findingAt(view.scenarios.now, state.service, state.t).kind, (state.t - night.start) / minute]);
    nextProblem();
    ready(); app(); // A repeated signal must not interrupt navigation.
  }
  assert.deepEqual(cycle, [
    ['payroll', 'down', 90], ['payroll', 'spare', 210], ['store', 'spare', 240],
    ['store', 'down', 250], ['login', 'maybe', 0], ['payroll', 'down', 90],
  ]);
  assert.equal(sent.length, 1);

  // A reader who pressed Show on the night while the frame was loading also keeps that choice.
  const late = await board(data, frame);
  const saturday = late().find((p, n) => n.type === 'WindowSection' && p.w.id === night.id, 'Saturday');
  const section = await mount('board', 'WindowSection', saturday);
  const exposure = await mount('board', 'Exposure', section().child('Exposure'));
  const actions = await mount('board', 'RowActions', exposure().child('RowActions'));
  actions().button('Show on the night').onClick();
  ready(); late();
  assert.equal(sent.length, 2);
  assert.equal(scrolled, 1);
  assert.equal(state.t, night.start + 210 * minute);
});

test('The whole plan reports how many services still run without a spare and labels steps in a completed fix', async () => {
  const move = { id: '1', key: 'OPS-1', partial: true, clearsInPlan: true };
  const plan = { before: { collisions: 1 }, after: { collisions: 0 }, moves: [move] };
  const card = await mount('board', 'Plan', { plan });
  const after = (noSpareServices) => card({ plan: { ...plan, after: { ...plan.after, noSpareServices } } });
  assert.match(after(3).text, /3 services still run with no spare while single jobs run\. That is normal for maintenance: have the way back ready\./);
  assert.match(after(1).text, /1 service still runs with no spare/);
  assert.doesNotMatch(after(null).text, /still run|No service loses/);
  const purpose = await mount('board', 'Purpose', card().child('Purpose'));
  assert.equal(purpose().text, 'Part of the fix');
});

site('The setup step asks to check imported windows until they are saved, even with the same hours', async () => {
  await store.commitMap(map, { tz: 'UTC' }, []);
  await features.importApply(features.TINY_SAMPLE, [], false, 'UTC');
  const step = async () => {
    const data = await svc.setup();
    const app = await mount('setup', 'App', {}, async (name) => name === 'setup' ? data : []);
    const steps = await mount('setup/steps', 'Steps', app().child('Steps'));
    return steps().text;
  };
  assert.match(await step(), /Maintenance windows Check Using the default windows: Saturday and Sunday, 00:00 to 06:00\. Change them if your team works at other times\./);
  assert.ok((await svc.windowsSave(await svc.windowsGet())).ok);
  assert.match(await step(), /Maintenance windows Done 2 weekly windows/);
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  assert.match(await step(), /Maintenance windows Demo The demo has its own windows and freeze/);
});
