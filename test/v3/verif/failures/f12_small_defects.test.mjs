import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, config, fields, svc, subject, payload } = S;
const source = await import('../../../../src/backend/source.js');

site('F12a: the board shows an ordinary label value in the JQL, not "[restricted]"', async () => {
  const shown = (await source.boardSource({ mode: 'jira', jql: 'labels = wave-2 AND issuetype = Change', startField: null,
    endField: null, ciField: null, lastSync: null }, { map: {} }, true)).jql;
  assert.equal(shown, 'labels = wave-2 AND issuetype = Change', `board (even for an admin) shows: ${shown}`);
});

site('F12b: a label prefix without a separator does not swallow unrelated labels on save', async () => {
  const i = item();
  i.labels.push('cia', 'cicd-pipeline', 'city-dc');
  assert.equal((await svc.sourceSave({ ...config, ciField: fields[3], ciPrefix: 'ci' })).ok, false);
  await enable({ ...config, ciField: fields[3], ciPrefix: 'ci:' });
  await svc.saveChange(subject(i), payload);
  assert.ok(i.labels.includes('cicd-pipeline') && i.labels.includes('city-dc'), `labels after save: ${JSON.stringify(i.labels)}`);
});

site('F12c: two admins editing windows at once do not silently drop each other\'s rows', async () => {
  const a = await svc.windowsGet();
  const b = await svc.windowsGet(); // both pages opened
  await svc.windowsSave({ revision: a.revision, rules: [...a.rules, { id: 'r-a', name: 'Tuesday DB window', weekday: 2, start: '22:00', end: '02:00' }], freezes: a.freezes });
  await svc.windowsSave({ revision: b.revision, rules: [...b.rules, { id: 'r-b', name: 'Thursday network window', weekday: 4, start: '23:00', end: '03:00' }], freezes: b.freezes });
  const ids = (await svc.windowsGet()).rules.map((r) => r.id);
  assert.ok(ids.includes('r-a'), `rules now: ${ids.join(', ')} (Tuesday window lost without a warning)`);
});
