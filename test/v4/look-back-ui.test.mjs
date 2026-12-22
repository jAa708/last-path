import assert from 'node:assert/strict';
import test from 'node:test';
import { mountTree } from '../review-ui.cjs';

const file = 'setup/lookBack';
const children = { LookBackResult: file, Finding: file, Item: 'parts' };
const jql = 'project = OPS AND issuetype = Change';
const limit = "Uses today's service map and the planned times in Jira. It cannot tell whether an outage really happened.";
const status = { available: true, sample: false, jql, days: 90, timeZone: 'UTC', result: null };
const report = (extra = {}) => ({
  period: { days: 90 }, search: jql, sample: false, read: 2, checked: 2, skipped: {},
  calendarWarnings: 1, outages: 1, outageMinutes: 20, costAtRisk: 1500, costBasis: 'outside business hours', partial: false, notes: [limit],
  findings: [{ services: ['Payroll'], changes: [{ key: 'OPS-5', summary: 'Reboot primary' }, { key: 'OPS-6', summary: 'Reboot replica' }],
    start: '2026-12-04T20:00:00Z', end: '2026-12-04T20:20:00Z', minutes: 20, cost: 0 }],
  ...extra,
});
const mount = (receive) => mountTree(file, 'LookBack', children, receive);
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('look-back prefills but collapses the search, then submits the selected period and an edited search', async () => {
  const calls = [];
  let finish;
  const render = await mount((name, payload) => {
    if (name === 'lookBackStatus') return status;
    assert.equal(name, 'lookBack');
    calls.push(payload);
    return new Promise((resolve) => { finish = resolve; });
  });
  const initial = render();
  assert.ok(!initial.nodes.some(({ props }) => props.id === 'lp-look-back-jql'));
  const period = initial.id('lp-look-back-period');
  assert.deepEqual(period.options.map(({ value }) => value), [30, 90, 180]);
  assert.equal(period.value.value, 90);
  period.onChange(period.options[2]);
  initial.button('Change the search').onClick();
  const search = render().id('lp-look-back-jql');
  assert.equal(search.value, jql);
  const edited = `${jql} ORDER BY key DESC`;
  search.onChange({ target: { value: edited } });
  const checking = render().button('Look back').onClick();
  assert.equal(render().button('Look back').isLoading, true);
  const executed = `(project = OPS AND issuetype = Change) AND cf[10000] <= now() ORDER BY key DESC`;
  finish(report({ period: { days: 180 }, search: executed }));
  await checking;
  assert.deepEqual(calls, [{ days: 180, jql: edited }]);

  const result = render();
  assert.match(result.text, /In the last 180 days, 1 pair or group.*Last Path checked 2 changes.*20 minutes of downtime.*up to \$1,?500 \(outside business hours\).*1 pair of changes overlapped on a service they share.*Payroll.*Dec 4.*20 minutes.*OPS-5.*Reboot primary/s);
  assert.ok(result.nodes.some(({ type, props }) => type === 'Link' && props.href === '/browse/OPS-5'));
  assert.ok(result.text.includes(limit));
  result.button('Show the search Jira ran').onClick();
  assert.equal(render().child('CodeBlock').text, executed);
});

test('look-back shows skipped reasons, the covered part and a clear zero-findings result from the saved run', async () => {
  const saved = report({ read: 25, checked: 20, outages: 0, calendarWarnings: 4, findings: [], partial: true,
    skipped: { noDates: 3, noItems: 2 }, notes: ['Jira returned the first 25 work items before the time limit.', limit] });
  const render = await mount(() => ({ ...status, result: saved }));
  assert.match(render().text, /Last Path found no joint outage among the changes it checked in the last 90 days.*20 changes out of 25.*3 changes without both planned dates.*2 changes without affected items.*first 25 work items/s);
  assert.equal(render().child('SectionMessage').title, 'Partial result');
});

test('look-back marks sample history and gives invented keys no Jira links', async () => {
  const result = report({ sample: true, search: null });
  const calls = [];
  const render = await mount((name, payload) => {
    if (name === 'lookBackStatus') return { ...status, sample: true, jql: null };
    calls.push(payload);
    return result;
  });
  assert.match(render().text, /Sample history \(invented\)/);
  assert.ok(!render().text.includes('Change the search'));
  await render().button('Look back').onClick();
  assert.deepEqual(calls, [{ days: 90 }]);
  const seen = render();
  assert.match(seen.text, /Sample history \(invented\).*OPS-5/s);
  assert.ok(!seen.nodes.some(({ type }) => type === 'Link'));
  assert.ok(!seen.text.includes('Show the search Jira ran'));
});

test('look-back shows loading and no connection before a Jira source is saved', async () => {
  let finish;
  const render = await mount(() => new Promise((resolve) => { finish = resolve; }));
  assert.match(render().text, /Loading look-back settings/);
  finish({ ...status, available: false, jql: null });
  await settle();
  assert.match(render().text, /Connect a Jira change search above/);
  assert.ok(!render().nodes.some(({ type }) => type === 'LoadingButton'));
});

test('look-back distinguishes a missing map and lets an admin replace a restricted prefill', async () => {
  const missingMap = await mount(() => ({ ...status, available: false, availabilityReason: 'no-map' }));
  assert.match(missingMap().text, /Set up a service map in the Service map tab/);

  const render = await mount((name, payload) => {
    if (name === 'lookBackStatus') return { ...status, jql: 'key = [restricted]', searchRestricted: true };
    assert.equal(payload.jql, 'summary ~ "[restricted]"');
    return report({ search: payload.jql, timeZone: 'America/Bogota' });
  });
  assert.equal(render().button('Look back').isDisabled, true);
  render().button('Change the search').onClick();
  render().id('lp-look-back-jql').onChange({ target: { value: 'summary ~ "[restricted]"' } });
  assert.equal(render().button('Look back').isDisabled, false);
  await render().button('Look back').onClick();
  assert.match(render().text, /Dec 4, 15:00 – 15:20 UTC-05:00/);
});

test('look-back can recover from a settings error and an analysis error', async () => {
  let loads = 0;
  let runs = 0;
  const render = await mount(async (name, payload) => {
    if (name === 'lookBackStatus') {
      if (++loads === 1) throw new Error('Settings could not load');
      return status;
    }
    assert.deepEqual(payload, { days: 90, jql });
    if (++runs === 1) throw new Error('Jira could not read the changes');
    return report({ read: 0, checked: 0, outages: 0, calendarWarnings: 0, findings: [] });
  });
  const loadError = render().child('Failure');
  assert.equal(loadError.error, 'Settings could not load');
  await loadError.onRetry();
  await render().button('Look back').onClick();
  assert.equal(render().child('Failure').error, 'Jira could not read the changes');
  await render().button('Look back').onClick();
  assert.match(render().text, /Last Path had no changes it could check in the last 90 days\./);
});
