import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mount } from '../review-ui.cjs';
import { site, item, enable, svc, subject, handlers, features, jira, context, now, store } from './site.mjs';

const heading = 'No spare while it runs (information only)';

site('Demo · the Payroll no-spare note reaches the Jira sidebar, Rovo, MCP and the CAB pack', async (_, advance) => {
  advance(Date.parse('2026-12-21T20:00:00Z') - now);
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const { demoRefs } = await store.getSettings();
  const issue = jira.issues.get(demoRefs.D01);
  const view = await svc.issueView(subject(issue));
  const sidebar = await mount('panel', 'Verdict', { view, links: {} });
  const note = 'While this change runs alone (Sat, Dec 26, 01:00 – 03:30 UTC-05:00, rollback included), Payroll needs pay-db-1 and san-a to stay up. If either item fails, the service goes down.';
  assert.ok(sidebar().text.includes(note));

  const split = (reply) => reply.split('\n\n```json\n');
  const [explained, explanationJson] = split(await handlers.actExplainChange({ issueKey: issue.key }, { principal: context }));
  assert.ok(explained.split('\n').includes(note));
  assert.match(explained.split('\n')[0], /Sat, Dec 26, 01:00 – 03:00 UTC-05:00, plus 30 minutes for rollback\./);
  const explanation = JSON.parse(explanationJson.slice(0, -4));
  assert.equal(explanation.tool, 'explain-change');
  assert.equal(explanation.verdict, 'outage');
  assert.deepEqual(explanation.lastPaths[0], { services: ['Payroll'], items: ['pay-db-1', 'san-a'],
    start: '2026-12-26T06:00:00.000Z', end: '2026-12-26T08:30:00.000Z' });

  const [listed, listJson] = split(await handlers.actListCollisions({ scope: 'Saturday', includeNotes: true }, { principal: context }));
  assert.ok(listed.split('\n').some((line) => line.startsWith(`${heading}. Times include rollback. If any item listed below fails, the services that need it go down.`)));
  assert.ok(listed.split('\n').includes(`- ${issue.key} · Sat, Dec 26, 01:00 – 03:30 UTC-05:00. Payroll needs pay-db-1 and san-a to stay up.`));
  const { lastPaths } = JSON.parse(listJson.slice(0, -4));
  assert.deepEqual(lastPaths.find(({ key }) => key === issue.key), { key: issue.key, ...explanation.lastPaths[0] });

  const cab = await features.cabPack(context, 'Saturday');
  const { description } = [...jira.issues.values()].find((row) => row.key === cab.key);
  const index = description.content.findIndex((node) => node.type === 'heading' && node.content[0]?.text === heading);
  assert.ok(index >= 0);
  const rows = description.content[index + 1].content.map((row) => row.content.map((cell) => cell.content[0].content[0].text));
  assert.deepEqual(rows[0], ['Change', 'Services', 'Items that must stay up', 'When (rollback included)']);
  const payroll = rows.find(([change, service]) => change.startsWith(`${issue.key} `) && service === 'Payroll');
  assert.deepEqual(payroll?.slice(1), ['Payroll', 'pay-db-1 and san-a', 'Sat, Dec 26, 01:00 – 03:30 UTC-05:00']);
});

test('Several services with no spare in the same hours share one lead in the sidebar', async () => {
  const lead = 'While this change runs alone (Sat, 01:30 – 03:00, rollback included)';
  const row = (need, from = lead) => ({ lead: from, need, text: `${from}, ${need}. If either item fails, the service goes down.` });
  const view = { key: 'OPS-1', change: { when: 'Sat', cis: ['a'] }, status: 'planned', aloneVerdict: { safe: true }, exposures: [], collisions: [],
    lastPaths: [row('Payroll needs a and b to stay up'), row('Online store needs c and d to stay up'), row('Email needs e and f to stay up', 'While this change runs alone (Sun)')] };
  const text = (await mount('panel', 'Verdict', { view, links: {} }))().text;
  assert.equal(text.split(lead).length, 2);
  assert.match(text, /these services have no spare:.*Payroll needs a and b to stay up\..*Online store needs c and d to stay up\./);
  assert.ok(text.includes(view.lastPaths[2].text));
});

test('Last-path copy agrees with the number of services and critical items, including abbreviated names', () => {
  const span = { from: Date.parse('2026-12-26T01:00Z'), to: Date.parse('2026-12-26T03:30Z') };
  const intro = 'While this change runs alone (Sat, Dec 26, 01:00 – 03:30, rollback included)';
  for (const [services, moreServices, subject, result] of [
    [['Payroll'], 0, 'Payroll needs', 'the service goes down'],
    [['Payroll', 'Email'], 0, 'Payroll and Email need', 'those services go down'],
    [['Payroll', 'Email'], 3, 'Payroll, Email and 3 more need', 'those services go down'],
  ]) {
    for (const [items, moreItems, detail, failure] of [
      [['a'], 0, 'a', 'that item fails'],
      [['a', 'b'], 0, 'a and b', 'either item fails'],
      [['a', 'b', 'c'], 0, 'a, b and c', 'any one of those items fails'],
      [['a', 'b'], 3, 'a, b and 3 more', 'any one of those items fails'],
    ]) {
      assert.equal(svc.lastPathText({ ...span, services, moreServices, items, moreItems }, 'UTC'),
        `${intro}, ${subject} ${detail} to stay up. If ${failure}, ${result}.`);
    }
  }

  assert.equal(svc.lastPathText({ ...span, services: ['Payroll'], items: ['a'], whileDown: 'b' }, 'UTC'),
    'While this change runs alone with b down (Sat, Dec 26, 01:00 – 03:30, rollback included), Payroll needs a to stay up. If that item fails, the service goes down.');
  assert.equal(svc.lastPathText({ ...span, services: ['Payroll', 'Email'], items: ['a', 'b'], whileDown: ['c', 'd'] }, 'UTC'),
    'While this change runs alone with c and d down (Sat, Dec 26, 01:00 – 03:30, rollback included), Payroll and Email need a and b to stay up. If either item fails, those services go down.');
});

site('one green change is omitted from board counts and explained in every read tool and the CAB', async () => {
  const a = item();
  await enable();
  const view = await svc.issueView(subject(a));
  assert.equal(view.status, 'green');
  assert.match(view.lastPaths[0].text, /While this change runs alone.*03:30, rollback included.*Shop needs b to stay up\. If that item fails, the service goes down\./);
  const b = await svc.board();
  assert.ok(!('lastPathChanges' in b.totals));
  assert.ok(b.windows.every((w) => !('lastPathChanges' in w.totals)));
  assert.equal(b.totals.safe, 1);
  const listed = await handlers.actListCollisions({});
  assert.ok(listed.includes(`${heading}. Times include rollback.`));
  assert.ok(listed.split('\n').includes(`- ${a.key} · Tue, Jan 5, 02:00 – 03:30. Shop needs b to stay up.`));
  for (const text of [await handlers.actExplainChange({ issueKey: a.key }),
    await handlers.actCheckWindow({ configurationItems: 'a', start: '2027-01-05 04:00' }),
    await handlers.actWhatIfMove({ issueKey: a.key, newStart: '2027-01-05 04:00' })]) {
    assert.match(text, /While this change runs alone.*Shop needs b to stay up/);
  }
  const cab = await features.cabPack(context);
  const doc = [...jira.issues.values()].find((i) => i.key === cab.key).description;
  const cabText = JSON.stringify(doc);
  assert.ok(cabText.includes(heading));
  assert.match(cabText, /Items that must stay up.*rollback included.*Shop.*safe as scheduled/);
  assert.match(cabText, /failure of any listed item takes the services in that row down/);
  const readme = readFileSync(new URL('../../docs/setup.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(`| ${heading} |`));
});
