import assert from 'node:assert/strict';
// Probe: what an administrator sees of their own JQL after the H13 / seguridad F4 redaction.
import { site, item } from '../site.mjs';

const source = await import('../../../src/backend/source.js');

site('PJ admin JQL redaction samples', async () => {
  const work = Array.from({ length: 7 }, () => item());
  const [first, hidden] = work;
  hidden.security = true;
  hidden.securityUsers = [];
  const visible = { [first.id]: { id: first.id, key: first.key } };
  for (const jql of [
    'labels = wave-2 AND issuetype = Change',
    'project = OPS AND component = net-1',
    'project = OPS AND fixVersion = REL-2',
    'key in (OPS-1, OPS-5)',
    `id = ${first.id} OR id = ${hidden.id}`,
    'labels in (cab-1, ops) AND created >= 2026-01-01',
    'parent = OPS-7',
  ]) {
    const shown = (await source.boardSource({ mode: 'jira', jql, startField: null, endField: null, ciField: null, lastSync: null },
      { map: visible }, true)).jql;
    assert.equal(shown, jql.replace(hidden.id, '[restricted]'));
  }
});
