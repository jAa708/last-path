import assert from 'node:assert/strict';
import { site, item, enable, jira, svc, handlers, config, ci, from, to, start, minute, payload, subject, searches, time, fields, day, edits, store } from '../../site.mjs';

const viewer = (perms = {}) => {
  jira.users.viewer = { admin: false, perms };
  jira.user = 'viewer';
};

site('S1 setup resolver must not return keys or field values of issues the admin cannot see', async () => {
  const secret = item('private-value');
  secret.security = true;
  secret.securityUsers = [];
  await enable();
  const r = await handlers.adminHandler.setup({});
  assert.equal(r.ok, true, r.error);
  const text = JSON.stringify(r.data);
  assert.ok(!text.includes(secret.key), `setup() leaks the hidden key ${secret.key}: ${JSON.stringify(r.data.settings.source.lastSync.unknownCis)}`);
  assert.ok(!text.includes('private-value'), 'setup() leaks the hidden CI field text');
});

site('S2a board must not reveal a numeric id of a hidden issue written in the JQL', async () => {
  const hidden = item();
  hidden.security = true;
  hidden.securityUsers = [];
  await enable({ ...config, jql: 'id = ' + hidden.id });
  viewer({ OPS: ['BROWSE_PROJECTS'] });
  const b = await svc.board();
  assert.ok(!b.source.jql.includes(hidden.id), `board.source.jql = "${b.source.jql}" names hidden issue id ${hidden.id}`);
});

site('S2b board must not show the admin JQL text and match counts to a user who can browse nothing', async () => {
  item();
  item();
  await enable({ ...config, jql: 'labels = falcon-acquisition' });
  for (const i of jira.issues.values()) i.labels = ['falcon-acquisition'];
  await svc.syncNow();
  viewer({});
  const b = await svc.board();
  assert.equal(b.changes.length, 0);
  const leaked = [];
  if (/falcon-acquisition/.test(b.source.jql)) leaked.push('jql=' + b.source.jql);
  if (b.source.lastSync?.matched) leaked.push('matched=' + b.source.lastSync.matched);
  assert.deepEqual(leaked, [], 'non-admin board payload: ' + leaked.join(', '));
});

site('S3 preview must tell the admin how many matched items are hidden from them before they get published', async () => {
  const visible = item('a');
  const sec = jira.createIssue('SEC', 'Patch the payroll firewall', ['last-path']);
  sec.fields = { [ci]: 'b', [from]: time(start + 15 * minute), [to]: time(start + 75 * minute), status: { name: 'Scheduled' } };
  const r = await svc.sourcePreview(config);
  assert.equal(r.count, 1);
  assert.equal(r.hiddenCount, 1);
  assert.equal(r.sample.length, 1);
  await enable();
  viewer({ OPS: ['BROWSE_PROJECTS'] });
  const b = await svc.board();
  const bars = b.windows.flatMap((w) => w.timeline?.rows || []).filter((row) => row.key === 'hidden');
  const cards = b.windows.flatMap((w) => w.collisions).filter((c) => c.changes.some((x) => !x.visible));
  assert.equal(b.hiddenCount, 1);
  assert.ok(bars.length >= 1, 'expected the hidden SEC change bar on the viewer timeline');
  assert.ok(cards.length);
  assert.equal(r.sample[0].key, visible.key);
  for (const result of [b, r]) {
    assert.ok(!JSON.stringify(result).includes(sec.key));
    assert.ok(!JSON.stringify(result).includes(sec.summary));
  }
});

site('S4 preview must not count issues in a project the admin cannot browse', async () => {
  for (let n = 0; n < 3; n++) {
    const s = jira.createIssue('HR', 'Restructuring wave ' + n, ['last-path']);
    s.fields = { [ci]: 'a', [from]: time(start), [to]: time(start + 60 * minute), status: { name: 'Open' } };
  }
  const r = await svc.sourcePreview({ ...config, jql: 'project = HR' });
  assert.ok(searches().every((x) => x.who === 'app'));
  assert.equal(r.sample.length, 0);
  assert.equal(r.count, 0, `preview counted ${r.count} HR issues for an admin with no access to HR`);
});

site('S5 sidebar save on a Jira change must keep hardware names that are not in the map', async () => {
  const i = item('a, mystery-box-7');
  await enable();
  const r = await svc.saveChange(subject(i), { ...payload, cis: ['a'] });
  assert.equal(r.jiraUpdated, true, JSON.stringify(r));
  assert.match(String(i.fields[ci]), /mystery-box-7/, `Affected hardware is now "${i.fields[ci]}"`);
});

site('S5b sidebar save with labels and an empty prefix must not remove the label the JQL selects on', async (_, advance) => {
  const i = item();
  i.labels = ['last-path', 'a', 'security-review'];
  const source = { ...config, ciField: { id: 'labels', name: 'Labels', kind: 'labels' }, ciPrefix: '' };
  assert.equal((await svc.sourceSave(source)).ok, false);
  await enable({ ...source, ciPrefix: 'ci:' });
  const r = await svc.saveChange(subject(i), { ...payload, cis: ['a'] });
  assert.equal(r.jiraUpdated, true, JSON.stringify(r));
  const labels = [...i.labels];
  advance(121000);
  await svc.syncNow();
  const tracked = ((await svc.board()).changes || []).some((c) => c.id === i.id);
  assert.deepEqual({ labels, tracked }, { labels: ['last-path', 'a', 'security-review', 'ci:a'], tracked: true });
});

site('S6 Rovo propose-reslot must not edit Jira work items', async (_, advance) => {
  jira.createFields = fields.map((f) => ({ ...f, fieldId: f.id }));
  await svc.seed({ projectKey: 'OPS', tz: 'UTC', confirmReplace: true });
  assert.equal((await store.getSettings()).demoSource, true);
  advance(5 * day);
  const before = edits().length;
  const text = await handlers.actProposeReslot({}, { principal: { accountId: 'admin' } });
  const made = edits().slice(before);
  assert.equal(made.length, 0, `propose-reslot made ${made.length} Jira edits as ${made[0]?.who}; reply: ${String(text).slice(0, 120)}`);
});
