import assert from 'node:assert/strict';
import { day, enable, evaluationDemo, features, from, handlers, item, jira, map, minute, now, site, start,
  store, subject, svc, time, to, confirmGroup } from '../v3/site.mjs';

const data = (text) => JSON.parse(text.split('```json\n')[1].split('\n```')[0]);
const prose = (text) => text.split('```')[0];
const input = (configurationItems = 'b', at = start, issueKey) => ({
  configurationItems, start: time(at), earliestStart: time(at), durationMinutes: 60, issueKey,
});
const gate = async (...args) => data(await handlers.actDeploymentGate(input(...args)));
const answers = async (args = input()) => [
  await handlers.actDeploymentGate(args), await handlers.actCheckWindow(args), await handlers.actSuggestSafeStart(args),
];
const night = { id: 'n', name: 'Night', type: 'maintenance', start, end: start + 4 * day };
const topology = {
  ...map, cis: [...map.cis, { id: 'd' }],
  services: [...map.services, { id: 'mail', name: 'Mail', structure: { k: 1, of: ['ci:c', 'ci:d'] } }],
};
const setMap = (model = topology) => store.commitMap(model, { tz: 'UTC' }, [night]);
const hide = (row) => { row.security = true; row.summary = 'Private partner'; return row; };
function privateOnly(row, ...values) {
  const text = JSON.stringify(values);
  for (const token of [row.key, row.summary, 'undatedCis', 'overdueThrough', 'possiblyActive', 'evidence', 'matched', 'last-path ORDER BY']) {
    assert.ok(!text.includes(token), 'Leaked private data: ' + token);
  }
}
async function healthy(...args) {
  const group = (await store.getTopology()).groups.find((g) => g.id === 'pair');
  if (group && !group.kAssumed) await confirmGroup(group.id, group.k, group.of.length);
  const answer = await gate(...args);
  assert.equal(answer.gate, 'pass');
  assert.deepEqual(answer.warnings, []);
}
function review(texts, pattern) {
  const [decision, check, search] = texts.map(data);
  assert.equal(decision.gate, 'review');
  assert.deepEqual(decision.reasons.map((r) => r.code), ['incomplete-check']);
  assert.equal(decision.nextStart, null);
  assert.equal(check.verdict, 'unchecked');
  assert.equal(search.verdict, 'unchecked');
  assert.deepEqual(search.starts, []);
  for (const text of texts) {
    assert.match(prose(text), pattern);
    assert.doesNotMatch(prose(text), /GATE · PASS|No scheduled change combines|On its own: safe/);
    assert.equal(data(text).warnings.length, 1);
    assert.match(data(text).warnings[0], pattern);
  }
}

site('Q1 · a map alone and a search with no matches cannot confirm a schedule', async () => {
  review(await answers(), /No changes are tracked yet/);
  await enable();
  review(await answers(), /No changes are tracked from Jira/);
});

site('Q1 · a private match without a booking is a quiet schedule, even if the reader sees no matches', async () => {
  const draft = hide(item());
  draft.fields[from] = draft.fields[to] = null;
  assert.equal((await enable()).matched, 0);
  await confirmGroup('pair', 1, 2);
  const texts = await answers();
  assert.equal(data(texts[0]).gate, 'pass');
  for (const answer of texts.map(data)) {
    assert.equal(answer.verdict, 'safe');
    assert.deepEqual(answer.warnings, []);
  }
  privateOnly(draft, texts);
});

const status = (name, key = 'indeterminate') => ({ name, statusCategory: { key } });
const undated = (name) => {
  const row = item('a');
  row.fields[from] = row.fields[to] = null;
  row.fields.status = status(name);
  return row;
};

site('Q2 · a hidden implementation without dates follows its service and clears on a status edit', async () => {
  await setMap();
  const other = hide(undated('Implementing'));
  const work = item('b', start + 120 * minute);
  await enable();
  const texts = await answers();
  review(texts, /planned dates.*whether.*started/i);
  await healthy('c');
  await svc.syncVerdicts();
  assert.equal(work.props['last-path'].verdict, 'unchecked');
  privateOnly(other, texts, work.props, await svc.issueView(subject(work)));
  assert.equal((await svc.board()).source.lastSync.skipped.noDates, 0);
  const edit = () => handlers.changeCheck({ issue: { id: other.id }, eventType: 'avi:jira:updated:issue',
    changelog: { items: [{ fieldId: 'status' }] } });
  other.fields.status = status('Awaiting CAB approval');
  await edit();
  await healthy('b', start, work.key);
  assert.equal(work.props['last-path'].verdict, 'safe');
  other.fields.status = status('Deploying');
  await edit();
  assert.equal((await gate()).gate, 'review');
  assert.equal(work.props['last-path'].verdict, 'unchecked');
});

site('Q2 · active status names need an in-progress category and exclude preparation in five languages', async () => {
  const other = undated('Planning');
  await enable();
  await confirmGroup('pair', 1, 2);
  const check = async (value, expected) => {
    other.fields.status = value;
    await svc.syncNow();
    assert.equal((await gate()).gate, expected, JSON.stringify(value));
  };
  for (const name of ['Implementation', 'In progress', 'Deploying', 'Executing', 'Under way', 'Rolling out',
    'En implementación', 'En curso', 'Desplegando', 'En ejecución', 'En progreso', 'Mise en œuvre', 'En cours',
    'Déploiement en cours', 'Exécution', 'In Umsetzung', 'In Bearbeitung', 'Wird bereitgestellt', 'In Durchführung',
    'Em implementação', 'Em andamento', 'Implantando', 'Em execução']) await check(status(name), 'review');
  for (const name of ['Draft', 'Planning', 'Implementation complete', 'Awaiting implementation', 'Pending deployment', 'Implementation review',
    'Approval in progress', 'Scheduled for implementation', 'Planificación de implementación', 'Ejecución pendiente',
    'En attente de déploiement', 'Approbation en cours', 'Umsetzung geplant', 'Freigabe in Bearbeitung',
    'Aguardando implantação', 'Revisão em andamento', 'Programado para execução']) await check(status(name), 'pass');
  await check(status('Implementing', 'new'), 'pass');
  await check(status('Implementing', 'done'), 'pass');
  await check({ name: 'Implementing' }, 'pass');
  await check({ name: 'Rolling out', statusCategory: { id: 4 } }, 'review');
  await check({ name: 'Implementing', statusCategory: { name: 'In Progress' } }, 'review');
});

site('Q3 · the 30-day warning survives sync and housekeeping without retaining a private change row', async () => {
  await setMap();
  const prior = hide(item('a', now - 30 * day - 90 * minute));
  prior.fields.status = status('Implementing');
  const work = item('b', now + 3 * day);
  await enable();
  await svc.board({ persist: true });
  assert.equal(await store.getChange(prior.id), undefined);
  const texts = await answers(input('b', now + 3 * day, work.key));
  review(texts, /still open/);
  await healthy('c');
  await healthy('b', now + 3 * day + minute, work.key);
  await svc.syncVerdicts();
  assert.equal(work.props['last-path'].verdict, 'unchecked');
  privateOnly(prior, texts, work.props, await svc.issueView(subject(work)));
  prior.fields.status = status('Done', 'done');
  await svc.syncNow();
  await healthy();
});

site('Q3 · the live label expires at 72 hours ahead and just after 30 days including rollback', async (_, advance) => {
  await setMap();
  const prior = item('a', now - 30 * day - 89 * minute);
  prior.fields.status = status('Implementing');
  const work = item('b', now + 3 * day + minute);
  await enable();
  const label = async () => (await features.issueStatus(work.id)).status.value.label;
  await svc.syncVerdicts();
  assert.equal(await label(), 'Safe');
  advance(minute);
  assert.equal(await label(), 'Not checked');
  await svc.syncVerdicts();
  advance(1);
  assert.equal(await label(), 'Safe');
});

const farm = {
  ...topology, cis: [...topology.cis, { id: 'e' }, { id: 'f' }],
  groups: [{ id: 'pair', k: 1, kAssumed: true, name: 'Web farm', of: ['ci:a', 'ci:b', 'ci:e', 'ci:f'] }],
};
const minimum = /Web farm does not say how many members must stay up\. This answer assumes 1 of 4 is enough\. Set the minimum in Last Path setup > Service map\./;
site('Q4 · two members down on an assumed minimum mark both previews and saved changes Not checked', async () => {
  await setMap(farm);
  const other = hide(item('a', start - 70 * minute)); // only rollback overlaps
  await enable();
  const texts = await answers();
  review(texts, minimum);
  const work = item('b');
  await svc.syncNow();
  // Exclude the booking itself. The separate job still takes the second member down.
  review(await answers(input('b', start, work.key)), minimum);
  const move = await handlers.actWhatIfMove({ issueKey: work.key, newStart: time(start + minute) });
  const explanation = await handlers.actExplainChange({ issueKey: work.key });
  const view = await svc.issueView(subject(work));
  for (const text of [move, explanation]) {
    assert.match(prose(text), minimum);
    assert.match(data(text).warnings.join(' '), minimum);
  }
  assert.equal(data(explanation).verdict, 'unchecked');
  assert.equal(view.status, 'unchecked');
  assert.match(view.warning, minimum);
  privateOnly(other, texts, view, move, explanation);
  await healthy('c');
  await healthy('b', start + 90 * minute);
  const confirmed = structuredClone(farm);
  delete confirmed.groups[0].kAssumed;
  await store.commitMap(confirmed, await store.getSettings(), [night]);
  await healthy('b', start, work.key);
});

site('Q4 · count distinct members in one possible batch, not every item on the booking', async () => {
  await setMap(farm);
  const work = item('a', start + day);
  await enable();
  await healthy('a');
  await healthy('a', start + day, work.key);
  const args = input('a,b,e');
  for (const text of await answers({ ...args, rolling: true })) {
    assert.equal(data(text).verdict, 'safe');
    assert.doesNotMatch(text, /assumes/);
  }
  review(await answers({ ...args, batchSize: '2' }), minimum);
  review(await answers(input('a,b')), minimum);
});

site('Q4 · an unused group or a service down throughout the overlap needs no assumption', async () => {
  const model = structuredClone(farm);
  model.services[0].structure = { all: ['grp:pair', 'ci:db'] };
  model.cis.push({ id: 'db' });
  await setMap(model);
  item('a'); item('db');
  await enable();
  const decision = await gate();
  assert.doesNotMatch(JSON.stringify(decision), /assumes/);
  assert.notEqual(decision.gate, 'pass');
  model.services[0].structure = { k: 1, of: farm.groups[0].of };
  await store.commitMap(model, await store.getSettings(), [night]);
  await healthy();
});

site('Q4 · losing two leaves of one nested member counts once and a service can recover mid-booking', async () => {
  const model = structuredClone(farm);
  model.groups[0].of[0] = { all: ['ci:a', 'ci:peer'] };
  model.services[0].structure = { all: ['grp:pair', 'ci:db'] };
  model.cis.push({ id: 'peer' }, { id: 'db' });
  await setMap(model);
  item('db', start - 70 * minute);
  await enable();
  await healthy('a,peer', start + 20 * minute);
  assert.match((await gate('a,b')).warnings.join(' '), minimum);
});

site('Q5 · the three tools date a completed Jira read and keep exactly two hours eligible', async () => {
  item('a', start + day);
  await enable();
  await confirmGroup('pair', 1, 2);
  const settings = await store.getSettings();
  for (const age of [0, minute, 2 * minute, 120 * minute]) {
    settings.source.lastSync.lastSuccessAt = now - age;
    await store.setSettings(settings);
    const texts = await answers();
    assert.equal(data(texts[0]).gate, 'pass');
    for (const text of texts) {
      assert.equal(data(text).scheduleReadAt, time(now - age));
      assert.deepEqual(data(text).warnings, []);
      assert.equal(prose(text).match(/Jira was last read/g)?.length, 1);
      if (age === minute) assert.match(prose(text), /1 minute ago/);
    }
  }
  settings.source.lastSync.lastSuccessAt--;
  await store.setSettings(settings);
  const texts = await answers();
  review(texts, /Jira was last read/);
  for (const text of texts) {
    assert.equal(data(text).scheduleReadAt, time(now - 120 * minute - 1));
    assert.equal(prose(text).match(/Jira was last read/g)?.length, 1);
  }
});

site('Q5 · a failed or partial search never dates the schedule with the attempt', async (_, advance) => {
  const hidden = hide(item('a', start + day));
  await enable();
  advance(121 * minute);
  jira.searchError = 'Private search';
  const texts = await answers();
  review(texts, /search failed.*Jira was last read/);
  for (const text of texts) {
    assert.equal(data(text).scheduleReadAt, time(now));
    assert.doesNotMatch(text, /Private search|may be out of date/);
    assert.equal(prose(text).match(/Jira was last read/g)?.length, 1);
  }
  privateOnly(hidden, texts);
  delete jira.searchError;
  for (let i = 0; i < 40; i++) item('c', start + day);
  jira.pageSize = 1;
  for (const text of await answers()) {
    assert.equal(data(text).scheduleReadAt, time(now));
    assert.match(prose(text), /still in progress/);
  }
  await svc.syncNow();
  assert.equal((await gate()).scheduleReadAt, time(now + 121 * minute));
});

for (const native of [true, false]) site('Q5 · demo with native fields ' + native + ' omits the stamp and keeps Sunday midnight', async (_, advance) => {
  await evaluationDemo(advance, native);
  const args = { configurationItems: 'web-4', start: 'Saturday 04:00', earliestStart: 'Saturday 04:00', durationMinutes: 60 };
  const texts = await answers(args);
  assert.equal(data(texts[0]).gate, 'fail');
  assert.equal(data(texts[0]).nextStart.start, '2026-12-27T05:00:00.000Z');
  const { totals } = data(await handlers.actListCollisions({}));
  assert.deepEqual([totals.overlapWarnings, totals.collisions, totals.exposures, totals.costAtRisk], [38, 3, 1, 101700]);
  for (const text of texts) {
    assert.ok(!Object.hasOwn(data(text), 'scheduleReadAt'));
    assert.doesNotMatch(prose(text), /Jira was last read/);
  }
});

site('Q3 · a sidebar read crossing the 14-day cutoff cannot erase coverage between searches', async (_, advance) => {
  await setMap();
  const prior = item('a', now - 14 * day - 59 * minute);
  prior.fields.status = status('Implementing');
  const work = item('b');
  await enable();
  assert.ok(await store.getChange(prior.id));
  advance(90 * 1000);
  assert.equal((await svc.issueView(subject(prior))).tracked, false);
  assert.equal((await gate()).gate, 'review');
  const edit = () => handlers.changeCheck({ issue: { id: prior.id }, eventType: 'avi:jira:updated:issue',
    changelog: { items: [{ fieldId: 'status' }] } });
  prior.fields.status = status('Done', 'done');
  await edit();
  await healthy('b', start, work.key);
  assert.equal(work.props['last-path'].verdict, 'safe');
  prior.fields.status = status('Implementing');
  await edit();
  assert.equal((await gate()).gate, 'review');
  assert.equal(work.props['last-path'].verdict, 'unchecked');
});

site('Q3 · the search keeps the latest expiry per item through pagination, errors and an override', async (_, advance) => {
  await setMap();
  const a = item('a', now - 30 * day - 120 * minute);
  a.fields.status = status('Implementing');
  const b = item('a', now - 30 * day - 90 * minute);
  b.fields.status = status('Implementing');
  await store.putChange({ id: a.id, key: a.key, cis: ['a'], start: now - 30 * day - 120 * minute,
    end: now - 30 * day - 60 * minute, bufferMin: 61, origin: 'jira' }, { saveBuffer: true });
  for (let i = 0; i < 12; i++) undated('Planning');
  await enable();
  advance(1);
  assert.equal((await gate()).gate, 'review');
  jira.searchError = 'unavailable';
  await svc.syncNow();
  const entries = async () => (await store.getSettings()).source.lastSync.overdueThrough;
  assert.deepEqual(await entries(), [[0, now + minute]]);
  delete jira.searchError;
  jira.pageSize = 1;
  assert.match((await gate()).warnings.join(' '), /still in progress/);
  assert.deepEqual(await entries(), [[0, now + minute]]);
  assert.equal((await gate()).gate, 'review');
  advance(minute);
  await healthy();
});

site('Q3 · an old open change on a previously unknown item is checked after importing its map', async () => {
  const windowRules = [{ id: 'tue', name: 'Tuesday', weekday: 2, start: '01:00', end: '05:00' }];
  await store.commitMap(map, { tz: 'UTC', windowRules }, [night]);
  const prior = item('d', now - 20 * day);
  prior.fields.status = status('Implementing');
  await enable();
  await features.importApply(JSON.stringify(topology), [], false, 'UTC');
  const decision = await gate('c');
  assert.equal(decision.gate, 'review');
  assert.match(decision.warnings.join(' '), /still open/);
  await healthy();
});

site('Q3 · purging a manual row preserves only a time-limited warning on its service', async () => {
  await setMap();
  const prior = item('a', now - 20 * day);
  prior.fields.status = status('Implementing');
  await store.putChange({ id: prior.id, key: prior.key, origin: 'manual', cis: ['a'], start: now - 20 * day,
    end: now - 20 * day + minute, jiraOpen: true });
  const other = item('c', start + day);
  await store.putChange({ id: other.id, key: other.key, cis: ['c'], start: start + day, end: start + day + minute });
  await svc.board({ persist: true });
  assert.equal(await store.getChange(prior.id), undefined);
  assert.match((await gate()).warnings.join(' '), /still open/);
  await healthy('c');
});
