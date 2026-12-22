// A project without planned date fields keeps the times in Last Path. The sidebar offers the same three clicks there,
// and never writes dates in Jira.
import assert from 'node:assert/strict';
import { mount, text } from '../review-ui.cjs';
import { context, evaluationDemo, handlers, jira, site, store, svc } from '../v3/site.mjs';

const bridge = (issue) => async (name, payload) => {
  const result = await handlers.uiHandler[name]({ payload, context: { ...context, extension: { issue } } });
  if (!result.ok) throw new Error(result.error);
  return result.data;
};

site('Panel · a change stored in Last Path is found, moved and commented without touching Jira dates', async (_, advance) => {
  await evaluationDemo(advance, false);
  const { demoRefs } = await store.getSettings();
  const issue = jira.issues.get(demoRefs.D01);
  const call = bridge(issue);
  const app = await mount('panel', 'App', {}, call);
  const current = await mount('panel', 'Verdict', app().child('Verdict'), call);
  const panel = () => current(app().child('Verdict'));
  await panel().button('Find a safe time').onClick();
  assert.match(panel().text, /Sat, Dec 26, 03:00 – 05:00.*Saturday window/);
  const other = () => JSON.stringify({ ...issue.fields, labels: undefined });
  const before = other();
  await panel().nodes.find(({ type, props }) => type.endsWith('Button') && text(props.children) === 'Use this time').props.onClick();
  assert.match(panel().text, /Move ITC-1 to Sat, Dec 26, 03:00 – 05:00\? Its planned time changes in Last Path, and the work item gets a comment\./);
  await panel().button('Move it').onClick();
  assert.match(panel().text, /Moved\. The board now uses the new time\./);
  assert.doesNotMatch(panel().text, /Jira updated/);
  assert.equal((await store.getChange(String(issue.id))).start, Date.UTC(2026, 11, 26, 8));
  assert.equal(other(), before);
  assert.equal(issue.comments.length, 1);
  assert.equal((await svc.board({ facts: false })).totals.collisions, 2);
});

site('Panel · a pinned change stored in Last Path is not offered another time', async (_, advance) => {
  await evaluationDemo(advance, false);
  const { demoRefs } = await store.getSettings();
  const issue = jira.issues.get(demoRefs.D01);
  issue.labels.push('last-path-pinned');
  await assert.rejects(bridge(issue)('safeStarts'), /kept in place/);
});
