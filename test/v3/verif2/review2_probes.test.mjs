// Probes from the second correction review (E1 admin messages, E2 apply during an automatic sync, and others), kept as tests.
// Each test states the safe behaviour; a failure is a defect.
// Run from the repo: node --test --test-isolation=none <this file>
import assert from 'node:assert/strict';
import {
  site, svc, store, jira, api, item, enable, config, start, minute, day, subject, stored, time, context, from, to, ci, edits,
} from '../site.mjs';
import { literals } from '../../../src/backend/jql.js';
import { reloadEditors, previewLine } from '../../../src/frontend/forms.js';

const source = await import('../../../src/backend/source.js');

// Q1 · N2/V6: the admin must read Jira's own reason unchanged when it holds no work item reference.
site('Q1 admin preview keeps a Jira date error readable', async () => {
  item('a');
  jira.searchError = "Date value '2026-13-01' for field 'created' is invalid. Valid formats include: 'yyyy/MM/dd HH:mm'.";
  const p = await svc.sourcePreview(config);
  console.log('Q1 preview error ->', p.error);
  assert.equal(p.error, jira.searchError);
});

site('Q1b admin preview keeps a cf[NNNNN] field reference readable', async () => {
  item('a');
  jira.searchError = "Field 'cf[10010]' does not exist or you do not have permission to view it.";
  const p = await svc.sourcePreview(config);
  console.log('Q1b preview error ->', p.error);
  assert.equal(p.error, jira.searchError);
});

// Q2 · V6: a non-admin never reads Jira's reason, an admin does, after a stored failed sync.
site('Q2 stored JQL error: admin sees the reason, viewer the generic line', async () => {
  item('a');
  await enable();
  jira.searchError = "Field 'Planned start' does not exist or you do not have permission to view it.";
  const s = await svc.syncNow();
  console.log('Q2 syncNow ->', JSON.stringify({ ok: s.ok, error: s.error }));
  const admin = await svc.board({ persist: true });
  console.log('Q2 admin board errors ->', JSON.stringify(admin.source.lastSync.errors));
  assert.equal(s.error, jira.searchError);
  jira.users.viewer = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'viewer';
  const b = await svc.board({ persist: true });
  console.log('Q2 viewer board errors ->', JSON.stringify(b.source.lastSync.errors));
  console.log('Q2 viewer source.fields ->', JSON.stringify(b.source.fields));
  assert.ok(!JSON.stringify(b).includes('does not exist or you do not have permission'));
});

// Q3 · R7 side effect: a receipt-only automatic sync that commits during Apply's full search.
site('Q3 apply survives an automatic sync that finishes during its search', async (t, advance) => {
  item('a'); item('b');
  await enable();
  const plan = await svc.propose(context);
  assert.equal(plan.moves.length, 1);
  advance(3 * minute);
  const client = api.asApp();
  let raced = false;
  t.mock.method(api, 'asApp', () => ({
    async requestJira(path, opts) {
      if (!raced && path === '/rest/api/3/search/jql') {
        raced = true;
        await source.refreshIfDue();
      }
      return client.requestJira(path, opts);
    },
  }));
  let outcome;
  try { const r = await svc.apply(context, plan.id); outcome = `applied ${r.applied.length}, jiraUpdated ${r.jiraUpdated}`; }
  catch (e) { outcome = 'error: ' + e.message; }
  console.log('Q3 outcome ->', outcome, '| raced', raced, '| PUTs', edits().length);
  assert.match(outcome, /^applied 1/);
});

// Q4 · R12: literal operands, quoted text and lists.
site('Q4 literals parser samples', async () => {
  const samples = [
    'labels = "ci:a" AND labels in (ci:b, "ci:c") AND text ~ "labels = ci:z"',
    'project = OPS AND labels not in (ci:a-long) ORDER BY created',
    'labels = ci:a OR (labels = ci:b AND status != Done)',
    'cf[10010] = ci:q AND "Affected hardware" in (san-a)',
  ];
  for (const jql of samples) console.log('Q4', jql, '=>', JSON.stringify(literals(jql).map(({ field, value }) => [field, value])));
  const one = literals(samples[0]).filter((x) => x.field === 'labels').map((x) => x.value);
  assert.deepEqual(one, ['ci:a', 'ci:b', 'ci:c']);
});

// Q5 · V5: the remount rule.
site('Q5 reloadEditors keeps drafts on card saves only', async () => {
  const a = { seeded: false, tz: 'UTC' };
  assert.equal(reloadEditors(a, { ...a }, true), false);
  assert.equal(reloadEditors(a, { ...a }, false), true);
  assert.equal(reloadEditors(a, { ...a, seeded: true }, true), true);
  assert.equal(reloadEditors(null, a, true), true);
});

// Q6 · R14 text for the preview.
site('Q6 preview line wording', async () => {
  console.log('Q6', previewLine({ count: 2, hiddenCount: 3, partial: false, overCap: false }));
});

// Q7 · V4: a timed-out apply leaves the verdict property of the moved change consistent after the next board load.
site('Q7 time-limited apply then board load republishes verdicts', async (t, advance) => {
  const a = item('a'); const b = item('b');
  await enable();
  await svc.board({ persist: true });
  await svc.boardMaintenance();
  const plan = await svc.propose(context);
  const r = await svc.apply(context, plan.id);
  console.log('Q7 apply ->', JSON.stringify({ applied: r.applied.length, warning: r.warning || null }));
  await svc.board({ persist: true });
  await svc.boardMaintenance();
  const verdicts = [a, b].map((i) => i.props['last-path']?.verdict);
  console.log('Q7 verdicts ->', JSON.stringify(verdicts));
  assert.ok(verdicts.every((v) => v && v !== 'outage'));
});
