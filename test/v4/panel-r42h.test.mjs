import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, text } from '../review-ui.cjs';
import { config, context, edits, enable, evaluationDemo, from, handlers, item, jira, memory, site, store, stored, svc, to } from '../v3/site.mjs';

const { kvs } = await import('@forge/kvs');
const date = '2026-12-26';
const start = `${date}T08:00:00.000Z`;
const end = `${date}T10:00:00.000Z`;

function bridge(issue) {
  return async (name, payload) => {
    const result = await handlers.uiHandler[name]({ payload, context: { ...context, extension: { issue } } });
    if (!result.ok) throw new Error(result.error);
    return result.data;
  };
}

async function demoIssue(advance, ref = 'D01') {
  await evaluationDemo(advance);
  const { demoRefs } = await store.getSettings();
  return jira.issues.get(demoRefs[ref]);
}

const writes = () => jira.log.filter(({ method, path }) => ['PUT', 'DELETE', 'PATCH'].includes(method) ||
  (method === 'POST' && /\/issue(?:$|\/[^/]+\/)/.test(path)));
const buttons = (screen, label) => screen.nodes.filter(({ type, props }) => type.endsWith('Button') && text(props.children) === label);
const jiraDates = (issue) => [from, to].map((field) => new Date(issue.fields[field]).toISOString());

function select(render, id, value) {
  const field = render().id(id);
  const option = field.options.find((o) => o.value === value);
  assert.ok(option, `${id} offers ${value}`);
  field.onChange(option);
}

site('Panel demo · shows Payroll first and moves ITC-1 only after the inline confirmation', async (_, advance) => {
  const issue = await demoIssue(advance);
  assert.equal(issue.key, 'ITC-1');
  const { totals } = await svc.board({ facts: false });
  assert.deepEqual([totals.naive, totals.collisions, totals.costAtRisk], [38, 3, 101700]);
  const call = bridge(issue);
  const app = await mount('panel', 'App', {}, call);
  const current = await mount('panel', 'Verdict', app().child('Verdict'), call);
  const panel = () => current(app().child('Verdict'));
  assert.ok(panel().button('Edit planned time'));
  const { nodes } = panel();
  const badgeAt = nodes.findIndex(({ type }) => type === 'StatusLabel');
  const whenAt = nodes.findIndex(({ props }) => text(props.children).startsWith('Sat, Dec 26, 01:00'));
  const payrollAt = nodes.findIndex(({ type, props }) => type === 'SectionMessage' && /ITC-2.*Payroll goes down/.test(props.title));
  const actionAt = nodes.findIndex(({ type, props }) => type.endsWith('Button') && text(props.children) === 'Find a safe time');
  assert.ok(badgeAt >= 0 && badgeAt < whenAt && whenAt < payrollAt && payrollAt < actionAt);
  assert.equal(nodes[actionAt].props.appearance, 'primary');
  const ask = await mount('parts', 'AskCabPrep', { ...panel().child('AskCabPrep'), enabled: true });
  assert.equal(ask().button('Ask CAB Prep').appearance, 'default');
  assert.match(panel().text, /See the whole night on the board/);
  assert.match(panel().text, /Find a safe time.*On its own.*While this change runs alone.*From Jira:/);
  assert.ok(nodes.some(({ type, props }) => type === 'Box' && props.xcss?.backgroundColor === 'elevation.surface' &&
    props.children.some((node) => node?.type === 'Diagrams')));

  jira.log.length = 0;
  await panel().button('Find a safe time').onClick();
  assert.match(panel().text, /Sat, Dec 26, 03:00 – 05:00.*Saturday window.*Use this time/);
  const use = () => buttons(panel(), 'Use this time');
  assert.ok(use().length > 0 && use().length <= 3);
  await use()[0].props.onClick();
  assert.match(panel().text, /Move ITC-1 to Sat, Dec 26, 03:00 – 05:00\? Planned start and end change in Jira\./);
  assert.deepEqual(writes(), []);
  await panel().button('Cancel').onClick();
  assert.equal(buttons(panel(), 'Move it').length, 0);
  assert.deepEqual(writes(), []);
  await use()[0].props.onClick();
  await panel().button('Move it').onClick();

  assert.deepEqual(edits().map(({ who, path }) => [who, path]), [[context.accountId, `/rest/api/3/issue/${issue.id}`]]);
  assert.deepEqual(jiraDates(issue), [start, end]);
  assert.deepEqual([stored(issue).start, stored(issue).end], [Date.parse(start), Date.parse(end)]);
  assert.ok(issue.labels.includes('last-path-moved'));
  assert.equal(issue.comments.length, 1);
  assert.deepEqual(issue.comments[0].properties, [{ key: 'sd.public.comment', value: { internal: true } }]);
  assert.match(panel().text, /Moved\. Jira updated\./);
  assert.equal(app().child('Verdict').view.status, 'green');
  assert.equal(panel().nodes.some(({ type, props }) => type === 'SectionMessage' && /Payroll goes down/.test(props.title)), false);
  const after = await svc.board({ facts: false });
  assert.equal(after.totals.collisions, 2);
  assert.equal(after.windows.flatMap((w) => w.collisions).some((c) => c.services.some((s) => s.name === 'Payroll')), false);
});

site('Panel demo · re-checks a suggested time if a different change moves there before confirmation', async (_, advance) => {
  const issue = await demoIssue(advance);
  const call = bridge(issue);
  const { starts } = await call('safeStarts');
  assert.deepEqual([starts[0].start, starts[0].end], [start, end]);
  const neighbour = [...jira.issues.values()].find((i) => i.key === 'ITC-2');
  neighbour.fields[from] = `${date}T08:30:00.000Z`;
  neighbour.fields[to] = `${date}T09:30:00.000Z`;
  const previous = jiraDates(issue);
  jira.log.length = 0;
  await assert.rejects(call('moveToSafeStart', { start, end }), /time is no longer.*safe|outage/i);
  assert.deepEqual(jiraDates(issue), previous);
  assert.deepEqual(writes(), []);
});

test('Panel · displays the same sub-minute slot that the user confirms and sends to Jira', async () => {
  const exact = { start: `${date}T08:00:30.050Z`, end: `${date}T10:00:30.050Z` };
  const receipt = { view: { status: 'green' }, moved: true };
  const view = { key: 'ITC-1', status: 'red', canMove: true };
  const calls = [];
  const render = await mount('panel', 'Verdict', { view, onMoved: (result) => assert.equal(result, receipt) }, async (name, payload) => {
    calls.push([name, payload]);
    return name === 'safeStarts' ? { tz: 'America/Bogota', starts: [{ ...exact, window: 'Saturday night' }] } : receipt;
  });
  const display = /Sat, Dec 26, 03:00:30\.050 – 05:00:30\.050/;
  await render().button('Find a safe time').onClick();
  assert.match(render().text, display);
  await render().button('Use this time').onClick();
  assert.match(render().text, display);
  await render().button('Move it').onClick();
  assert.deepEqual(calls, [['safeStarts', undefined], ['moveToSafeStart', exact]]);
});

site('Panel demo · uncertain findings say what could happen without claiming a fixed overlap', async (_, advance) => {
  const issue = await demoIssue(advance, 'D03');
  const view = await bridge(issue)('issueView');
  const render = await mount('panel', 'Verdict', { view, links: {} });
  const finding = render().nodes.find(({ type, props }) => type === 'SectionMessage' && /Customer login/.test(props.title));
  assert.match(finding.props.title, /Customer login \(SSO\).*HR portal can go down/);
  assert.match(text(finding.props.children), /Exact times not set/);
  assert.doesNotMatch(render().text, /Possible overlap|Too little is left running/);
});

site('Panel demo · browse-only users see the verdict with no edit or move button, and a pin prevents a move', async (_, advance) => {
  const issue = await demoIssue(advance);
  const call = bridge(issue);
  jira.users.admin.perms.ITC = ['BROWSE_PROJECTS'];
  const initial = await mount('panel', 'App', {}, call);
  const denied = await mount('panel', 'Verdict', initial().child('Verdict'), call);
  assert.equal(buttons(denied(), 'Find a safe time').length, 0);
  assert.equal(buttons(initial(), 'Edit planned time').length, 0);
  assert.equal(buttons(denied(), 'Edit planned time').length, 0);
  assert.ok(initial().child('Verdict').view.collisions.length);
  jira.log.length = 0;
  await assert.rejects(call('moveToSafeStart', { start, end }), /edit/i);
  assert.deepEqual(writes(), []);

  jira.users.admin.perms.ITC.push('EDIT_ISSUES', 'ADD_COMMENTS');
  issue.labels.push('last-path-pinned');
  await denied().button('Re-check').onClick();
  const pinned = initial().child('Verdict');
  assert.equal(pinned.view.pinned, true);
  assert.equal(buttons(denied(pinned), 'Find a safe time').length, 0);
  jira.log.length = 0;
  await assert.rejects(call('moveToSafeStart', { start, end }), /pinned|keep in place/i);
  assert.deepEqual(writes(), []);
});

site('Panel demo · Check first uses the draft time, duration and items without Jira or storage writes', async (t, advance) => {
  const issue = await demoIssue(advance);
  const call = bridge(issue);
  const view = await call('issueView');
  const editor = await mount('panel', 'Editor', { view, onSaved: assert.fail }, call);
  const check = () => editor().button('Check first').onClick();
  const before = structuredClone(memory);
  for (const method of ['set', 'delete', 'batchSet', 'batchDelete', 'transact']) {
    t.mock.method(kvs, method, () => assert.fail(`Check first called kvs.${method}`));
  }
  const original = jiraDates(issue);
  jira.log.length = 0;
  await check();
  assert.match(editor().text, /Service verdict: Outage with ITC-2 \(Payroll\)/);
  editor().id('lp-time').onChange('03:00');
  await check();
  assert.match(editor().text, /Service verdict: Safe/);
  editor().id('lp-date').onChange('2026-12-27');
  editor().id('lp-time').onChange('01:00');
  await check();
  assert.match(editor().text, /Service verdict: Safe/);
  editor().id('lp-date').onChange(date);
  editor().id('lp-time').onChange('00:30');
  await check();
  assert.match(editor().text, /Service verdict: Outage with ITC-2 \(Payroll\)/);
  select(editor, 'lp-dur', 15);
  await check();
  assert.match(editor().text, /Service verdict: Safe/);
  select(editor, 'lp-dur', 120);
  editor().id('lp-time').onChange('01:00');
  const samePath = editor().id('lp-cis').options.find(({ value }) => value === 'pay-db-1');
  assert.ok(samePath);
  editor().id('lp-cis').onChange([samePath]);
  await check();
  assert.match(editor().text, /Service verdict: (Safe|No spare left)/);
  assert.deepEqual(jiraDates(issue), original);
  assert.deepEqual(writes(), []);
  assert.deepEqual(memory, before);
});

site('Panel demo · the editor replaces a rolling label with one 25 percent label in the Jira date edit', async (_, advance) => {
  const issue = await demoIssue(advance);
  issue.labels.push('last-path-rolling', 'team-owned', 'last-path-moved');
  const other = issue.labels.filter((label) => label !== 'last-path-rolling');
  const call = bridge(issue);
  const app = await mount('panel', 'App', {}, call);
  const verdict = await mount('panel', 'Verdict', app().child('Verdict'), call);
  await verdict().button('Edit planned time').onClick();
  const editor = await mount('panel', 'Editor', app().child('Editor'), call);
  assert.equal(editor().id('lp-work-mode').value.value, 'rolling');
  select(editor, 'lp-work-mode', 'batch');
  editor().id('lp-batch-size').onChange({ target: { value: '25' } });
  select(editor, 'lp-batch-unit', 'percent');
  editor().id('lp-time').onChange('03:00');
  jira.log.length = 0;
  await editor().button('Save').onClick();
  assert.deepEqual(edits().map(({ who, path }) => [who, path]), [[context.accountId, `/rest/api/3/issue/${issue.id}`]]);
  assert.deepEqual([...issue.labels].sort(), [...other, 'last-path-batch-25pct'].sort());
  assert.deepEqual(jiraDates(issue), [start, end]);
  assert.match(verdict(app().child('Verdict')).text, /Saved\. Planned start and end updated in Jira\./);
  const reopened = await call('issueView');
  assert.equal(reopened.workLabels.mode, 'batch');
  assert.equal(reopened.workLabels.batchSize, 25);
  assert.equal(reopened.workLabels.batchUnit, 'percent');
});

site('Panel · removes an editable Jira pin and shorter interruption without dropping an unrelated label', async () => {
  const issue = item();
  issue.labels.push('last-path-pinned', 'last-path-downtime-20m', 'keep-for-audit');
  await enable();
  const call = bridge(issue);
  const view = await call('issueView');
  const editor = await mount('panel', 'Editor', { view, onSaved: () => {} }, call);
  assert.equal(editor().id('lp-downtime-mode').value.value, 'short');
  assert.equal(Number(editor().id('lp-downtime-min').defaultValue ?? editor().id('lp-downtime-min').value), 20);
  assert.equal(editor().label('Keep this change in place').isChecked, true);
  editor().label('Keep this change in place').onChange({ target: { checked: false } });
  select(editor, 'lp-downtime-mode', 'whole');
  jira.log.length = 0;
  const before = jiraDates(issue);
  await editor().button('Save').onClick();
  assert.deepEqual(edits().map(({ who }) => who), [context.accountId]);
  assert.deepEqual(jiraDates(issue), before);
  assert.deepEqual(issue.labels, ['last-path', 'keep-for-audit']);
  assert.equal((await call('issueView')).pinned, false);
});

site('Panel · a keep-in-place search pin is explained and cannot be toggled in the editor', async () => {
  const issue = item();
  issue.labels.push('keep-for-audit');
  await enable({ ...config, pinJql: 'labels = keep-for-audit' });
  const call = bridge(issue);
  const view = await call('issueView');
  assert.equal(view.searchPinned, true);
  const editor = await mount('panel', 'Editor', { view }, call);
  assert.match(editor().text, /keep-in-place search/i);
  assert.equal(editor().nodes.some(({ props }) => props.label === 'Keep this change in place'), false);
});
