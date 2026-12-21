import assert from 'node:assert/strict';
import { materialize } from '../../src/backend/windows.js';
import { site, svc, handlers, store, memory, jira, fields, subject, item, payload, enable, edits, stored, context } from './site.mjs';

const ny = 'America/New_York';
const save = (issue, view, extra) => handlers.uiHandler.saveChange({
  context: { ...context, extension: { issue } },
  payload: { ...view.defaults, tz: view.tz, changeVersion: view.changeVersion, jiraVersion: view.jiraVersion,
    cis: view.change.cis, ...extra },
});

site('F1 stale editor or pre-upgrade payload cannot shift Jira dates', async () => {
  const i = item();
  await enable();
  const view = await svc.issueView(subject(i));
  await svc.setTimeZone({ tz: 'America/Bogota', previous: 'UTC' });
  const r = await save(i, view, { bufferMin: 60 });
  assert.equal(r.ok, false);
  assert.match(r.error, /time zone changed/);
  assert.equal((await save(i, view, { tz: undefined, changeVersion: undefined })).ok, false);
  assert.deepEqual(edits(), []);
  assert.equal((await save(i, await svc.issueView(subject(i)), { bufferMin: 60 })).data.committed, true);
  assert.deepEqual(edits(), []);
});

site('F12 manual editor compares the snapshot, including the rolling mode', async () => {
  const i = item();
  const view = await svc.saveChange(subject(i), { ...payload, cis: ['a', 'b'] });
  assert.equal(view.status, 'planned');
  assert.equal((await save(i, view, { rolling: true })).data.status, 'green');
  const stale = await save(i, view, { rolling: false, bufferMin: 15 });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /edited/);
  assert.equal(stored(i).rolling, true);
  assert.equal(stored(i).bufferMin, undefined);
});

site('F11 invalid dates and gaps are refused, either fold offset can be selected', async () => {
  await svc.setTimeZone({ tz: ny, previous: 'UTC' });
  const put = async (date, time, offset) => svc.windowsSave({ revision: (await svc.windowsGet()).revision,
    rules: [], freezes: [{ id: 'f', name: 'Stop', startDate: date, endDate: date,
      startTime: time, endTime: '03:45', startOffset: offset }] });
  for (const [date, time, offset] of [['2027-02-30','02:00'], ['2027-03-14','02:30','-05:00'],
    ['2027-11-07','01:15'], ['2027-11-07','01:15','+05:00']]) {
    const result = await put(date, time, offset);
    assert.equal(result.ok, false);
    assert.match(result.errors[0], /does not exist|occurs twice/);
    assert.equal((await svc.windowsGet()).freezes.length, 0);
  }
  for (const [offset, hour] of [['-04:00', 5], ['-05:00', 6]]) {
    assert.ok((await put('2027-11-07','01:15',offset)).ok);
    assert.equal((await svc.windowsGet()).freezes[0].start, Date.UTC(2027,10,7,hour,15));
  }
  const response = await svc.windowsSave({ revision: (await svc.windowsGet()).revision, tz: 'UTC', freezes: [], rules: [] });
  assert.equal(response.ok, false);
  assert.match(response.errors[0], /time zone/);
});

site('F23 weekly rules contain exactly the local minutes in the rule, including both folds', () => {
  const slots = (date, start, end) => materialize({ tz: ny, windowRules: [{ id:'n', weekday:0, start, end }] },
    Date.parse(date + 'T00:00Z')).filter((w) => w.start < Date.parse(date + 'T12:00Z'))
    .map((w) => [w.start,w.end].map((t) => new Date(t).toISOString().slice(11,16)));
  assert.deepEqual(slots('2027-03-14','02:30','03:30'), [['07:00','07:30']]);
  assert.deepEqual(slots('2027-03-14','02:30','03:00'), []);
  assert.deepEqual(slots('2027-03-14','01:30','02:15'), [['06:30','07:00']]);
  assert.deepEqual(slots('2027-11-07','00:30','01:30'), [['04:30','05:30'], ['06:00','06:30']]);
  assert.deepEqual(slots('2027-11-07','01:10','01:20'), [['05:10','05:20'], ['06:10','06:20']]);
});

site('F18 F22 F24 demo claim and seeded week protect the guided scenario and first saved zone', async () => {
  memory.clear();
  assert.equal((await svc.setup()).settings.tzSet, false);
  await store.withClaim('demo-operation', async () => {
    await assert.rejects(svc.setTimeZone({ tz: ny, previous: 'UTC' }), /progress/);
  });
  jira.createFields = fields.map((f) => ({ ...f, fieldId: f.id }));
  await svc.seed({ projectKey: 'OPS', tz: ny, confirmReplace: true });
  const setup = await svc.setup();
  assert.equal(setup.settings.tz, ny);
  assert.equal(setup.settings.tzSet, true);
  await assert.rejects(svc.setTimeZone({ tz: 'UTC', previous: ny }), /Remove the demo/);
  assert.deepEqual((await svc.setup()).windows, setup.windows);
  const check = await handlers.actCheckWindow({ configurationItems: 'san-b', start: 'Saturday 01:30' });
  assert.match(check, /fits inside/);
  assert.match(check, /san-a/);
});
