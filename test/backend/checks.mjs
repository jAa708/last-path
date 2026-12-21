// Offline checks of the round-2 fixes in the Last Path backend, against the fake Jira and in-memory KVS.
// Run through test/backend.test.js (it maps the @forge imports to test/backend/fakes).
import '@forge/api';
import '@forge/kvs';

const J = globalThis.__jira;
const KV = globalThis.__kvs;
const svc = await import('../../src/backend/service.js');
const feat = await import('../../src/backend/features.js');
const idx = await import('../../src/index.js');

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass += 1; console.log(`PASS ${label}`); } else { fail += 1; console.log(`FAIL ${label}${detail !== undefined ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`); }
};
const tryIt = async (fn) => { try { return await fn(); } catch (e) { return { error: e.message }; } };
const adfText = (n) => (n == null ? '' : typeof n === 'string' ? n : n.type === 'text' ? n.text : n.type === 'mention' ? `@${n.attrs.id}` : (n.content || []).map(adfText).join(' '));

const ALL = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'CREATE_ISSUES', 'DELETE_ISSUES', 'ADD_COMMENTS', 'LINK_ISSUES'];
function reset() {
  KV.clear(); J.issues.clear(); J.counters = {}; J.log = []; J.asUserFails = false; J.bulkFails = false; J.strictHidden = false;
  J.projects = { OPS: { id: '100', key: 'OPS', name: 'Operations', projectTypeKey: 'software' }, SEC: { id: '200', key: 'SEC', name: 'Security', projectTypeKey: 'software' } };
  J.users = {
    admin: { admin: true, perms: { OPS: ALL, SEC: ALL } },
    adminNoCreate: { admin: true, perms: { OPS: ['BROWSE_PROJECTS'] } },
    adminNoDelete: { admin: true, perms: { OPS: ALL.filter((p) => p !== 'DELETE_ISSUES') } },
    alice: { admin: false, perms: { OPS: ALL, SEC: ALL } },
    bob: { admin: false, perms: { OPS: ALL, SEC: ALL } },
    ursula: { admin: false, perms: { OPS: ALL } },
    nolink: { admin: false, perms: { OPS: ALL.filter((p) => p !== 'LINK_ISSUES') } },
  };
}
const ctx = (who) => ({ accountId: who });
const demoIssue = (prefix) => [...J.issues.values()].find((i) => i.summary.startsWith(prefix));
const satDate = () => new Date(KV.get('settings').saturday).toISOString().slice(0, 10);

// ---------------------------------------------------------------- 1. seed permissions and the full property
reset();
J.user = 'adminNoCreate';
let r = await tryIt(() => svc.seed({ projectKey: 'OPS', tz: 'UTC' }));
check('seed refuses an admin who cannot create in the project', r && r.error && /create work items/.test(r.error), r);
J.user = 'admin';
r = await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
check('seed creates 25 demo changes', r.count === 25, r);
const sanA = demoIssue('Firmware upgrade on storage array SAN-A');
check('seed writes the full property (verdict) on red items', sanA.props['last-path'] && sanA.props['last-path'].verdict === 'outage', sanA.props['last-path']);
check('property has no partner keys (with)', sanA.props['last-path'] && !('with' in sanA.props['last-path']), sanA.props['last-path']);
check('startIso has no milliseconds', sanA.props['last-path'] && /T\d\d:\d\d:\d\dZ$/.test(sanA.props['last-path'].startIso), sanA.props['last-path'] && sanA.props['last-path'].startIso);
check('verdict stored apart (vrd:)', KV.has(`vrd:${sanA.id}`) && !('verdict' in KV.get(`chg:${sanA.id}`)), KV.get(`chg:${sanA.id}`));
r = await feat.issueStatus(sanA.id);
check('sidebar lozenge reads the stored verdict', r.status && r.status.value.label === 'Outage', r);

// ---------------------------------------------------------------- 2. a stale sync never undoes an edit (F1)
const stale = await svc.loadAll();
J.user = 'alice';
const payDb2 = demoIssue('Patch pay-db-2');
await svc.saveChange({ issueId: payDb2.id, issueKey: payDb2.key }, { date: satDate(), time: '04:00', durationMin: 60, cis: ['pay-db-2'] });
const edited = KV.get(`chg:${payDb2.id}`);
await svc.syncQuietly(stale);
check('sync with a stale copy leaves the edited change alone', JSON.stringify(KV.get(`chg:${payDb2.id}`)) === JSON.stringify(edited), KV.get(`chg:${payDb2.id}`));
// Saving the same values again keeps the verdict in the property (F13).
await svc.saveChange({ issueId: payDb2.id, issueKey: payDb2.key }, { date: satDate(), time: '04:00', durationMin: 60, cis: ['pay-db-2'] });
check('saving the same values keeps the verdict in the property', payDb2.props['last-path'] && payDb2.props['last-path'].verdict, payDb2.props['last-path']);
r = await tryIt(() => svc.saveChange({ issueId: payDb2.id, issueKey: payDb2.key }, { date: '2027-02-30', time: '25:00', durationMin: 60, cis: ['pay-db-2'] }));
check('an impossible local time is refused', r && r.error && /does not exist/.test(r.error), r);

// ---------------------------------------------------------------- 3. visibility: hidden, deleted, failed
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const sec = J.createIssue('SEC', 'Rotate HSM keys on san-b (confidential)');
J.user = 'alice';
await svc.saveChange({ issueId: sec.id, issueKey: sec.key }, { date: satDate(), time: '01:30', durationMin: 60, cis: ['san-b'] });
J.user = 'ursula';
let b = await svc.board({ persist: true });
check('hidden change is not in the list', !b.changes.some((c) => c.id === sec.id), b.changes.map((c) => c.id));
check('hidden change is counted', b.hiddenCount === 1, b.hiddenCount);
check('hidden key never appears on the board', !JSON.stringify(b).includes(sec.key), 'SEC key leaked');
// A tracked work item deleted in Jira must not break the check for everyone.
const victim = demoIssue('Restart store cache-1');
J.issues.delete(victim.id);
b = await svc.board({ persist: false });
check('a deleted work item does not stop the others from being named', b.changes.some((c) => c.key && c.key.startsWith('OPS-')) && !b.visibilityFailed, { failed: b.visibilityFailed });
// If Jira cannot answer at all, nothing is named.
J.bulkFails = true;
b = await svc.board({ persist: false });
check('failed visibility check names nothing', b.visibilityFailed && b.changes.length === 0 && !/OPS-\d+/.test(JSON.stringify(b.windows)), { failed: b.visibilityFailed, n: b.changes.length });
J.bulkFails = false;
// explain-change: same answer for missing and hidden.
r = await idx.actExplainChange({ issueKey: sec.key }, { principal: { accountId: 'ursula' } });
const r2 = await idx.actExplainChange({ issueKey: 'OPS-999' }, { principal: { accountId: 'ursula' } });
check('explain gives the same answer for hidden and missing', r.replace(sec.key, 'X') === r2.replace('OPS-999', 'X'), [r, r2]);
// The Rovo identity comes only from the context.
r = await idx.actApplyReslot({ planId: 'plan-abc', moveIds: 'all', context: { accountId: 'alice' } }, {});
check('apply ignores an account id inside the payload', /expired|Only the person/.test(r), r);

// ---------------------------------------------------------------- 4. read-only entry points write nothing
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const sDue = Date.now() + 6 * 3600e3;
const s0 = { ...KV.get('settings'), saturday: sDue };
KV.set('settings', s0); // demo Saturday is 6 hours away: due to roll forward
const before = JSON.stringify([...KV.entries()]);
const props0 = JSON.stringify([...J.issues.values()].map((i) => i.props));
J.user = 'alice';
await idx.actListCollisions({}, { principal: { accountId: 'alice' } });
await idx.actCheckWindow({ configurationItems: 'san-b', start: 'Saturday 01:30', durationMinutes: 60 }, { principal: { accountId: 'alice' } });
check('list-collisions and check-window write no storage', JSON.stringify([...KV.entries()]) === before);
check('list-collisions and check-window write no issue property', JSON.stringify([...J.issues.values()].map((i) => i.props)) === props0);
b = await svc.board({ persist: true });
const s1 = KV.get('settings');
check('the board rolls the demo forward a week', Math.abs(s1.saturday - (sDue + 7 * 86400e3)) < 2 * 3600e3, { before: sDue, after: s1.saturday });
check('after rolling forward the demo still has its 3 outages', b.totals.collisions === 3, b.totals);
const hour = (ms) => new Date(ms).getUTCHours() + new Date(ms).getUTCMinutes() / 60;
const p2 = KV.get(`chg:${demoIssue('Patch pay-db-2').id}`);
check('rolled-forward change keeps its local time', hour(p2.start) === 1, hour(p2.start));

// ---------------------------------------------------------------- 5. plans
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
J.user = 'alice';
let plan = await svc.propose(ctx('alice'));
check('a plan is proposed', plan.moves.length > 0, plan);
J.user = 'bob';
r = await tryIt(() => svc.apply(ctx('bob'), plan.id));
check('another person cannot apply it', r.error && /Only the person/.test(r.error), r);
// Someone adds a change after the proposal: the plan must be refused.
J.user = 'alice';
const extra = J.createIssue('OPS', 'Late addition on web-4');
await svc.saveChange({ issueId: extra.id, issueKey: extra.key }, { date: satDate(), time: '02:00', durationMin: 30, cis: ['web-4'] });
r = await tryIt(() => svc.apply(ctx('alice'), plan.id));
check('a plan is refused after the schedule changed', r.error && /schedule changed/.test(r.error), r);
// Expired by its own time even if storage still returns it.
plan = await svc.propose(ctx('alice'));
const key = `plan:${plan.id}`;
KV.set(key, { ...KV.get(key), createdAt: Date.now() - 2 * 3600e3 });
r = await tryIt(() => svc.apply(ctx('alice'), plan.id));
check('an old plan is refused', r.error && /expired/.test(r.error), r);
// A change that has started cannot be moved.
plan = await svc.propose(ctx('alice'));
const pk = `plan:${plan.id}`;
const pl = KV.get(pk);
// Moving the booking itself would invalidate an exact time before
// reaching the lead-time guard. Exercise that guard on a relocation.
const mv = pl.moves.find((m) => m.kind !== 'exact');
const chg = KV.get(`chg:${mv.id}`);
const past = Date.now() - 60000;
KV.set(`chg:${mv.id}`, { ...chg, start: past, end: past + (chg.end - chg.start) });
KV.set(pk, { ...pl, moves: pl.moves.map((m) => (m.id === mv.id ? { ...m, from: { start: past, end: past + (chg.end - chg.start) } } : m)), scheduleSig: undefined });
r = await tryIt(() => svc.apply(ctx('alice'), plan.id));
check('a started change is not moved', r.error && /already started/.test(r.error), r);
KV.set(`chg:${mv.id}`, chg);
// A clean apply.
plan = await svc.propose(ctx('alice'));
r = await svc.apply(ctx('alice'), plan.id);
check('a fresh plan applies', r.applied.length === plan.moves.length, r);
b = await svc.board({ persist: true });
check('after applying there is no outage', b.totals.collisions === 0, b.totals);
const moved = [...J.issues.values()].find((it) => it.key === plan.moves[0].key);
check('the moved work item got a comment', moved.comments.length === 1, moved.comments.length);

// Comments never name a confidential change, even when the person applying can see it.
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const conf = J.createIssue('OPS', 'Confidential storage work');
conf.security = true; conf.securityUsers = ['alice', 'admin'];
J.user = 'alice';
const sanA2 = demoIssue('Firmware upgrade on storage array SAN-A');
// Move SAN-A's partner out of the way so the confidential change becomes the only partner of SAN-A on san-b.
await svc.saveChange({ issueId: conf.id, issueKey: conf.key }, { date: satDate(), time: '01:30', durationMin: 60, cis: ['san-b'] });
plan = await svc.propose(ctx('alice'));
r = await svc.apply(ctx('alice'), plan.id);
const allComments = [...J.issues.values()].flatMap((i) => i.comments.map(adfText)).join('\n');
check('comments never name the confidential change', !allComments.includes(conf.key), allComments.slice(0, 300));

// ---------------------------------------------------------------- 6. CAB pack
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const conf2 = J.createIssue('OPS', 'Confidential DB work');
conf2.security = true; conf2.securityUsers = ['alice', 'admin'];
J.user = 'alice';
await svc.saveChange({ issueId: conf2.id, issueKey: conf2.key }, { date: satDate(), time: '01:30', durationMin: 60, cis: ['san-b'] });
r = await feat.cabPack(ctx('alice'));
const pack = J.issues.get([...J.issues.values()].find((i) => i.key === r.key).id);
const packText = adfText(pack.description);
check('the CAB pack is created', !!r.key, r);
check('the CAB pack never names a confidential change', !packText.includes(conf2.key), packText.slice(0, 300));
check('the CAB pack does not link a confidential change', !pack.links.includes(conf2.key), pack.links);
pack.fields.status = { statusCategory: { key: 'done' } }; // Next request must create a fresh pack.
J.user = 'nolink';
r = await feat.cabPack(ctx('nolink'));
check('without link permission the pack is created but not linked', r.key && r.key !== pack.key && r.links === 0 && r.linkPermission === false, r);

// ---------------------------------------------------------------- 7. reset and remove
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const own = J.createIssue('OPS', 'My own change');
J.user = 'alice';
await svc.saveChange({ issueId: own.id, issueKey: own.key }, { date: satDate(), time: '03:00', durationMin: 30, cis: ['web-1'] });
const dropped = demoIssue('Patch DNS server dns-1');
await svc.removeChange({ issueId: dropped.id, issueKey: dropped.key });
J.user = 'admin';
r = await svc.resetDemo({ confirmDrops: 1 });
check('reset tracks every demo change again', KV.has(`chg:${dropped.id}`) && r.changeCount === 25, { has: KV.has(`chg:${dropped.id}`), n: r.changeCount });
check('reset removes the property from your own change', !('last-path' in own.props), own.props);
J.user = 'alice';
await svc.saveChange({ issueId: own.id, issueKey: own.key }, { date: satDate(), time: '03:00', durationMin: 30, cis: ['web-1'] });
J.user = 'adminNoDelete';
r = await svc.removeDemo({ deleteIssues: true });
check('remove with delete counts what the user could not delete', r.deleted === 0 && r.notDeleted === 25, r);
check('remove clears the property from every work item', [...J.issues.values()].every((i) => !('last-path' in i.props)), [...J.issues.values()].filter((i) => 'last-path' in i.props).map((i) => i.key));

// ---------------------------------------------------------------- 8. import
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
r = await tryIt(() => feat.importApply(feat.TINY_SAMPLE, [], false));
check('import refuses while tracked changes use unknown items', r.error && /^\d+ tracked changes now take down items outside this map\. Preview again to review them\.$/.test(r.error), r);
r = await feat.importApply(feat.TINY_SAMPLE, ['g-app', 'app'], true);
check('import with force replaces the map', r.services === 1, r);
r = await tryIt(() => svc.seed({ projectKey: 'OPS', tz: 'UTC' }));
check('seed returns alreadySeeded when seeded', r.alreadySeeded === true, r);
await svc.removeDemo({ deleteIssues: false });
const prev = await feat.importPreview(feat.TINY_SAMPLE);
const sug = (prev.suggestions || []).map((g) => g.id);
r = await feat.importApply(feat.TINY_SAMPLE, sug, false);
const topo = KV.get('topology');
check('accepted suggestion is wired into the service', JSON.stringify(topo.services[0].structure).includes(`grp:${sug[0]}`), { sug, structure: topo.services[0].structure });
check('import materializes four weeks of both default rules', r.windowsAdded && KV.get('settings').windowRules.length === 2 && KV.get('windows').length >= 8, r);
r = await tryIt(() => svc.seed({ projectKey: 'OPS', tz: 'UTC' }));
check('loading the demo over an imported map needs confirmation', r.error && /confirm/.test(r.error), r);
const nested = JSON.stringify({ cis: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], groups: [{ id: 'g', name: 'G', k: 1, of: [{ all: ['ci:a', { k: 1, of: ['ci:b', 'ci:c'] }] }, 'ci:c'] }], services: [{ id: 's', name: 'S', structure: { all: ['grp:g'] } }] });
r = await tryIt(() => feat.importApply(nested, [], true));
const setupAfter = await tryIt(() => svc.setup());
check('a nested group does not break the setup page', !setupAfter.error, setupAfter.error || r.error);

// ---------------------------------------------------------------- 9. what-if parsing and notes
const st = { tz: 'America/New_York', saturday: Date.UTC(2027, 2, 13, 5, 0) };
check('parse "Saturday 01:30"', Number.isFinite(feat.parseWhen('Saturday 01:30', st)));
check('parse "Sat at 1:30 am"', feat.parseWhen('Sat at 1:30 am', st) === feat.parseWhen('Saturday 01:30', st));
check('parse "1:30pm Sunday"', Number.isFinite(feat.parseWhen('1:30pm Sunday', st)));
check('a skipped DST time is refused', !Number.isFinite(feat.parseWhen('2027-03-14 02:30', st)));
check('an impossible date is refused', !Number.isFinite(feat.parseWhen('2027-02-30 25:00', st)));
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
J.user = 'alice';
r = await idx.actCheckWindow({ configurationItems: 'san-b', start: 'Monday 10:00', durationMinutes: 60 }, { principal: { accountId: 'alice' } });
check('check-window says when a start is in a freeze', /freeze/i.test(r), r);
r = await idx.actCheckWindow({ configurationItems: 'san-b', start: 'Saturday 04:00', durationMinutes: 60 }, { principal: { accountId: 'alice' } });
check('check-window says when work fits a window', /fits inside the Saturday night window/.test(r), r);

// ---------------------------------------------------------------- 10. failures and limits (round 2, failures lens)
// A failed transaction leaves nothing half-applied, and the plan can be applied once storage works again.
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
J.user = 'alice';
plan = await svc.propose(ctx('alice'));
const storedMoves = KV.get(`plan:${plan.id}`).moves;
const startsBefore = storedMoves.map((m) => KV.get(`chg:${m.id}`).start);
globalThis.__kvsTransactFails = true;
r = await tryIt(() => svc.apply(ctx('alice'), plan.id));
globalThis.__kvsTransactFails = false;
check('a failed save moves nothing', r.error && storedMoves.every((m, i) => KV.get(`chg:${m.id}`).start === startsBefore[i]), r);
r = await tryIt(() => svc.apply(ctx('alice'), plan.id));
check('the same plan applies once storage works again', r.applied && r.applied.length === plan.moves.length, r);
check('the applied plan is gone', !KV.has(`plan:${plan.id}`));

// A change that ended weeks ago leaves the schedule on its own. A work item Last Path can no longer read (deleted, or
// hidden from the app) is only counted; an admin untracks it on purpose.
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
const gone = demoIssue('Patch pay-db-2');
J.issues.delete(gone.id);
const oldIssue = J.createIssue('OPS', 'Old change');
KV.set(`chg:${oldIssue.id}`, { id: oldIssue.id, key: oldIssue.key, summary: 'Old change', start: Date.now() - 40 * 86400e3, end: Date.now() - 40 * 86400e3 + 3600e3, cis: ['web-1'], demo: false });
J.user = 'alice';
b = await svc.board({ persist: true });
check('a change that ended weeks ago is untracked', !KV.has(`chg:${oldIssue.id}`));
check('a work item the app cannot read is kept, and counted', KV.has(`chg:${gone.id}`) && b.missingCount === 1, { kept: KV.has(`chg:${gone.id}`), missing: b.missingCount });
r = await tryIt(() => svc.untrackMissing());
check('a non-admin cannot untrack missing work items', r.error && /administrators/.test(r.error), r);
J.user = 'admin';
r = await svc.untrackMissing();
check('an admin untracks the missing work item', r.untracked === 1 && !KV.has(`chg:${gone.id}`), r);
b = await svc.board({ persist: false });
check('without the missing change the payroll outage is gone', b.totals.collisions === 2, b.totals);
// Reset aborts, and changes nothing, when Jira does not answer.
const before2 = JSON.stringify([...KV.entries()].filter(([k]) => k.startsWith('chg:')));
J.bulkFails = true;
r = await tryIt(() => svc.resetDemo());
J.bulkFails = false;
check('reset aborts when Jira does not answer', r.error && /Nothing was changed/.test(r.error) && JSON.stringify([...KV.entries()].filter(([k]) => k.startsWith('chg:'))) === before2, r);
// The weekly roll-over is safe to retry: an item already moved to the new week is not moved again.
const s3 = KV.get('settings');
const due = Date.now() + 6 * 3600e3;
KV.set('settings', { ...s3, saturday: due });
for (const [k, v] of [...KV.entries()]) if (k.startsWith('chg:') && v.demo) KV.set(k, { ...v, weekOf: due });
const one = [...KV.entries()].find(([k, v]) => k.startsWith('chg:') && v.demo);
const target = due + 7 * 86400e3;
KV.set(one[0], { ...one[1], start: one[1].start + 7 * 86400e3, end: one[1].end + 7 * 86400e3, weekOf: target }); // already moved by an interrupted run
const movedStart = KV.get(one[0]).start;
J.user = 'alice';
await svc.board({ persist: true });
check('an item already moved is not moved twice', KV.get(one[0]).start === movedStart, { before: movedStart, after: KV.get(one[0]).start });
// A repeated local hour (clocks go back) is refused when saving a change.
KV.set('settings', { ...KV.get('settings'), tz: 'America/New_York' });
const own2 = J.createIssue('OPS', 'Autumn change');
r = await tryIt(() => svc.saveChange({ issueId: own2.id, issueKey: own2.key }, { date: '2027-11-07', time: '01:30', durationMin: 30, cis: ['web-1'] }));
check('a repeated local hour is refused', r.error && /happens twice/.test(r.error), r);
// The sidebar refuses someone who cannot see the work item.
J.user = 'ursula';
const secItem = J.createIssue('SEC', 'Secret change');
r = await idx.uiHandler.issueView({ context: { accountId: 'ursula', extension: { issue: { id: secItem.id, key: secItem.key } } } });
check('the sidebar refuses a work item the person cannot see', r.ok === false && /cannot see/.test(r.error), r);

// The CAB pack fits Jira's description limit on a busy schedule, and a double click does not create two packs.
reset();
J.user = 'admin';
await svc.seed({ projectKey: 'OPS', tz: 'UTC' });
J.user = 'alice';
const satMs = KV.get('settings').saturday;
const busy = [];
for (let i = 0; i < 40; i += 1) {
  const a = J.createIssue('OPS', `Storage work A${i}`);
  const z = J.createIssue('OPS', `Storage work B${i}`);
  const st = satMs + (i % 10) * 30 * 60000;
  busy.push({ id: a.id, key: a.key, summary: `Storage work A${i}`, start: st, end: st + 20 * 60000, cis: ['store-db-1'], demo: false });
  busy.push({ id: z.id, key: z.key, summary: `Storage work B${i}`, start: st + 5 * 60000, end: st + 25 * 60000, cis: ['store-db-2'], demo: false });
}
for (const c of busy) KV.set(`chg:${c.id}`, c);
r = await feat.cabPack(ctx('alice'));
const bigPack = [...J.issues.values()].find((i) => i.key === r.key);
check('the CAB pack fits the description limit', JSON.stringify(bigPack.description).length <= 32767, JSON.stringify(bigPack.description).length);
r = await tryIt(() => feat.cabPack(ctx('alice')));
check('a second request within a minute refreshes only the same pack', r.updated && r.key === bigPack.key &&
  [...J.issues.values()].filter((i) => i.labels.includes('last-path-cab-pack')).length === 1, r);

// A small map whose groups depend on each other in a chain is refused before it can slow the board down.
const chain = ['type,id,name,extra', 'service,s,Shop,users=10;costPerHour=100'];
for (let t = 0; t < 9; t += 1) {
  for (let n = 0; n < 4; n += 1) chain.push(`ci,t${t}n${n},Tier ${t} node ${n},`);
  chain.push(`group,g${t},Tier ${t},k=2`);
  for (let n = 0; n < 4; n += 1) chain.push(`member,g${t},t${t}n${n}`);
  if (t < 8) chain.push(`depends,g${t},g${t + 1}`);
}
chain.push('depends,s,g0');
J.user = 'admin';
r = await feat.importPreview(chain.join('\n'));
check('a map that multiplies when resolved is refused', r.ok === false && /item references/.test(JSON.stringify(r.report.errors)), r.report && r.report.errors);

// A lock past its own expiry does not block.
// This busy schedule can require multiple bounded removal calls. Finish them before testing a new seed.
let removal = await svc.removeDemo({ deleteIssues: false });
for (let n = 0; n < 4 && !removal.done; n += 1) removal = await svc.removeDemo({ deleteIssues: false });
check('resumable removal completes before the expired lock check', removal.done && !removal.remaining, removal);
KV.set('schedule-writer', { at: Date.now() - 3600e3, until: Date.now() - 60000 });
r = await tryIt(() => svc.seed({ projectKey: 'OPS', tz: 'UTC' }));
check('an expired lock does not block loading the demo', r.count === 25, r);

console.log(`\n${pass} passed, ${fail} failed`);
export { pass, fail };
if (import.meta.main && fail) process.exitCode = 1;
