import assert from 'node:assert/strict';
import { api, confirmGroup, context, day, enable, features, from, handlers, item, jira, map, minute, site, start, store, svc, time, to } from '../v3/site.mjs';

const unpack = (reply) => {
  const [text, body] = reply.split('\n\n```json\n');
  return { text, data: JSON.parse(body.slice(0, -4)) };
};
const windowInput = { configurationItems: 'a', start: time(start), durationMinutes: 60 };
const executing = { name: 'En ejecución', statusCategory: { key: 'indeterminate' } };
const finished = { name: 'Terminado', statusCategory: { key: 'done' } };

site('R01 · Undated work that may be running blocks a pass without exposing its identity', async () => {
  item('b', start + 180 * minute);
  const privateJob = item('unmapped-private-item');
  privateJob.security = true;
  privateJob.summary = 'Private unscheduled work';
  Object.assign(privateJob.fields, { [from]: null, [to]: null, status: executing });
  const future = item('future-unmapped');
  Object.assign(future.fields, { [to]: 'bad date', status: executing });
  const done = item('done-unmapped');
  Object.assign(done.fields, { [from]: 'bad date', status: finished });
  await enable();
  await confirmGroup('pair', 1, 2);

  const warning = '1 change that may be running now has no dates or known items, so it was not checked.';
  const read = async () => {
    const gate = unpack(await handlers.actDeploymentGate(windowInput));
    assert.equal(gate.data.gate, 'review');
    assert.ok(gate.data.reasons.some(({ code, detail }) => code === 'incomplete-check' && detail === warning));
    const check = unpack(await handlers.actCheckWindow(windowInput));
    const suggest = unpack(await handlers.actSuggestSafeStart({ ...windowInput, earliestStart: windowInput.start }));
    for (const reply of [gate, check, suggest]) {
      assert.equal(reply.data.verdict, 'unchecked');
      assert.equal(reply.text.split(warning).length, 2);
      assert.ok(reply.data.warnings.includes(warning));
      for (const privateValue of [privateJob.key, privateJob.summary, 'unmapped-private-item']) {
        assert.ok(!JSON.stringify(reply).includes(privateValue));
      }
    }
  };
  await read();
  const pack = await features.cabPack(context);
  const desc = [...jira.issues.values()].find(({ key }) => key === pack.key).description;
  assert.ok(JSON.stringify(desc).includes(warning));
  assert.ok(!JSON.stringify(desc).includes(privateJob.key));

  jira.searchError = 'Unavailable';
  await svc.syncNow();
  assert.match((await handlers.actDeploymentGate(windowInput)), /1 change that may be running now/);
  delete jira.searchError;
  privateJob.fields.status = finished;
  await svc.syncNow();
  assert.equal(unpack(await handlers.actDeploymentGate(windowInput)).data.gate, 'pass');
});

site('R04 · The same app-side work labels drive every reader’s verdict, with unavailable labels flagged', async (t) => {
  const three = structuredClone(map);
  three.groups[0].of.push('ci:c');
  const { settings, windows } = await store.readState();
  await store.commitMap(three, settings, windows);
  const restricted = item('a,b');
  restricted.labels.push('last-path-rolling');
  restricted.security = true;
  restricted.securityUsers = ['admin'];
  restricted.summary = 'Private label change';
  const visible = item('c');
  const outside = item('c', start + day);
  await enable();
  restricted.labels.push('last-path-batch-2');
  const explain = async (row) => unpack(await handlers.actExplainChange({ issueKey: row.key }));
  assert.equal((await explain(visible)).data.verdict, 'outage');
  jira.users.reader = { admin: false, perms: { OPS: ['BROWSE_PROJECTS'] } };
  jira.user = 'reader';
  jira.log = [];
  const reader = await explain(visible);
  assert.equal(reader.data.verdict, 'outage');
  assert.equal(jira.log.filter(({ path, who }) => who === 'app' && path.endsWith('/issue/bulkfetch')).length, 1);
  assert.ok(!JSON.stringify(reader).includes(restricted.key));
  assert.ok(!JSON.stringify(reader).includes(restricted.summary));
  assert.deepEqual(reader.data.findings[0].services[0].cuts || [], []);

  const asApp = api.asApp.bind(api);
  t.mock.method(api, 'asApp', () => {
    const app = asApp();
    return { ...app, requestJira: async (path, options) => {
      const response = await app.requestJira(path, options);
      if (!String(path).endsWith('/issue/bulkfetch')) return response;
      const body = JSON.parse(await response.text());
      delete body.issues.find((row) => row.id === restricted.id).fields.labels;
      return { ...response, text: async () => JSON.stringify(body) };
    } };
  });
  assert.match((await explain(visible)).data.warnings.join(' '), /Jira could not confirm current work labels/);
  assert.doesNotMatch((await explain(outside)).data.warnings.join(' '), /Jira could not confirm current work labels/);
});

site('R09 · A booked downtime label bounds the check and gate until duration is overridden', async () => {
  const limited = item('a', start, 120);
  limited.labels.push('last-path-downtime-10m');
  item('b', start, 120);
  await enable();
  const input = { issueKey: limited.key };
  const check = unpack(await handlers.actCheckWindow(input));
  const gate = unpack(await handlers.actDeploymentGate(input));
  assert.match(check.text, /120 minutes in total/);
  assert.equal(check.data.downtimeMinutes, 10);
  assert.match(check.text, /up to \$400 at risk/);
  assert.equal(check.data.collisions[0].unfixed, true);
  assert.equal(check.data.collisions[0].maxMinutes, 40);
  assert.equal(gate.data.downtimeMinutes, 10);
  const reason = gate.data.reasons.find(({ code }) => code === 'outage');
  assert.equal(reason.unfixed, true);
  assert.equal(reason.maxMinutes, 40);
  const overridden = unpack(await handlers.actCheckWindow({ ...input, durationMinutes: 60 }));
  assert.equal(overridden.data.downtimeMinutes, undefined);
  assert.equal(overridden.data.collisions[0].unfixed, undefined);
  assert.match(overridden.text, /about \$900 at risk/);
});
