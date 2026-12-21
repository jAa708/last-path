import assert from 'node:assert/strict';
import { site as S, syncLine, syncTone } from './h.mjs';

const { item, enable, site, svc, jira, minute } = S;
site('F5: when Jira rejects the search mid-life, setup tells the admin the sync failed', async (_, advance) => {
  item();
  item('b');
  await enable();
  jira.searchError = "The value 'OPS' does not exist for the field 'project'.";
  advance(3 * minute);
  const r = await svc.syncNow();
  assert.equal(r.ok, false);
  assert.equal(r.sync.errors.length, 1);
  const shown = syncLine(r.sync);
  assert.equal(syncTone(r.sync), 'error');
  assert.match(shown, /fail|error|could not|refused/i, `admin sees (green): "${shown}"`);
});

site('F5b: the automatic sync failure is also visible on setup and on the board', async (_, advance) => {
  item();
  await enable();
  jira.searchError = 'Field \'labels\' does not exist or you do not have permission to view it.';
  advance(3 * minute);
  const b = await svc.board({ persist: false });
  const last = b.source.lastSync;
  assert.equal(last.errors.length, 1); // the server knows
  assert.match(syncLine(last), /fail|error|could not|refused/i, `setup says: "${syncLine(last)}"`);
});
