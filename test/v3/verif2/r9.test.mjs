import assert from 'node:assert/strict';
import { replacementEnd } from '../../../src/frontend/forms.js';
import { enable, from, item, minute, site, start, subject, svc, to } from '../site.mjs';

site('Filling the missing planned start does not silently replace a planned end that already exists', async () => {
  const issue = item('a', start, 120);
  const existingEnd = Date.parse(issue.fields[to]);
  issue.fields[from] = null;
  await enable();
  const view = await svc.issueView(subject(issue));
  assert.equal(view.sourceHint, 'missing-dates');
  assert.equal(view.initialEnd, existingEnd);
  assert.match(view.fixedEnd, /04:00/);
  issue.blocked = [to]; // Even sending the same end back would be an edit.

  const result = await svc.saveChange(subject(issue), {
    date: '2027-01-05', time: '02:00', durationMin: view.defaults?.durationMin ?? 60,
    cis: view.initialCis, jiraVersion: view.jiraVersion,
  });
  assert.equal(result.committed, true, result.jiraError);
  assert.equal(Date.parse(issue.fields[from]), start);
  assert.equal(Date.parse(issue.fields[to]), existingEnd, `The end moved by ${(Date.parse(issue.fields[to]) - existingEnd) / minute} minutes`);
});

site('R9 · only an explicit end replacement can change both fields and its preview uses the site clock', async () => {
  const i = item('a', start, 120);
  i.fields[from] = null;
  await enable();
  const view = await svc.issueView(subject(i));
  const data = { date: '2027-01-05', time: '02:00', durationMin: 45, cis: view.initialCis, jiraVersion: view.jiraVersion };
  await assert.rejects(svc.saveChange(subject(i), { ...data, time: '05:00' }), /before the planned end/);
  assert.equal(i.fields[from], null);
  assert.match(replacementEnd(data.date, data.time, data.durationMin, view.tz), /02:45 UTC/);
  const r = await svc.saveChange(subject(i), { ...data, replaceEnd: true });
  assert.equal(r.committed, true);
  assert.equal(Date.parse(i.fields[to]), start + 45 * minute);
  assert.match(replacementEnd('2027-11-07', '01:30', 60, 'America/New_York'), /01:30 UTC-05:00 or .*02:30 UTC-05:00/);
});
