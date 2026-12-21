import assert from 'node:assert/strict';
import { site as S } from './h.mjs';

const { item, enable, site, config, fields, svc, subject, payload, stored } = S;
const labelsSource = { ...config, ciField: fields[3], ciPrefix: 'ci:' }; // jql: labels = last-path ORDER BY created DESC

site('F3a: switching from a text field requires a real label prefix', async () => {
  const o = await svc.sourceOptions();
  assert.equal(o.suggested.ciField.kind, 'text');
  const response = await svc.sourceSave({ ...labelsSource, ciPrefix: o.suggested.ciPrefix });
  assert.equal(response.ok, false);
  assert.match(response.error, /prefix/);
});

site('F3b: the JQL marker label is not read as a configuration item', async () => {
  const i = item();
  i.labels.push('ci:a', 'urgent');
  await enable(labelsSource);
  assert.deepEqual(stored(i).cis, ['a'], `cis = ${JSON.stringify(stored(i).cis)} (every change becomes Not checked)`);
});

site('F3c: a sidebar save keeps non-CI labels, so the change stays in its JQL', async () => {
  const i = item();
  i.labels.push('ci:a', 'urgent');
  await enable(labelsSource);
  const r = await svc.saveChange(subject(i), payload);
  assert.equal(r.jiraUpdated, true);
  assert.ok(i.labels.includes('last-path') && i.labels.includes('urgent'), `labels after save: ${JSON.stringify(i.labels)}`);
});

site('F3d: a change stays in the search after the next sync', async () => {
  const i = item();
  i.labels.push('ci:a');
  await enable(labelsSource);
  await svc.saveChange(subject(i), payload);
  await svc.syncNow();
  assert.ok(stored(i), 'the change disappeared from Last Path after its own sidebar save');
});
