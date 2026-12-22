import assert from 'node:assert/strict';
import test from 'node:test';
import { mountTree } from '../review-ui.cjs';
import { context, handlers, site, store } from '../v3/site.mjs';

const components = {
  MapDrafts: 'setup/mapDrafts', MapImport: 'setup/serviceMap', MapPreview: 'setup/serviceMap',
  VerdictComparison: 'setup/serviceMap',
};
const draft = {
  id: 'draft-one', accountId: 'reader', source: 'terraform/payroll/*.tf at commit 4f2a1c9',
  createdAt: Date.UTC(2026, 11, 21, 16),
  counts: { added: { services: 1, groups: 2, cis: 5 }, changed: { groups: 1 } },
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(assets = false) {
  const settings = { tz: 'UTC', tzSet: true, topologyVersion: 1, source: { mode: 'manual' } };
  if (assets) {
    settings.mapSource = 'assets';
    settings.assets = { schemaName: 'Inventory', readAt: draft.createdAt };
  }
  const topology = { cis: [], groups: [], services: [] };
  const openRequests = [];
  const writes = [];
  let waiting = [draft];
  const receive = async (name, payload) => {
    if (name === 'setup') return { settings: { ...settings }, groups: [], services: [], topology };
    if (name === 'mapDrafts') return waiting;
    if (name === 'projects') return [];
    if (name === 'mapHealth') return null;
    if (name === 'mapDraftOpen') {
      openRequests.push(payload);
      if (!waiting.some(({ id }) => id === payload.id)) throw new Error('This draft is no longer waiting.');
      return {
        ok: true, format: 'json', previewHash: `preview-${openRequests.length}`, orphans: 1,
        report: { cis: 5, groups: 2, services: 1, errors: [], warnings: [] },
        suggestions: [{ id: 'possible-pair', name: 'Possible pair', k: 1, of: ['ci:one', 'ci:two'] }],
        verdicts: {
          before: { collisions: 0, exposures: 1, alone: 0, unchecked: 0 },
          after: { collisions: 1, exposures: 0, alone: 0, unchecked: 1 },
        },
      };
    }
    writes.push([name, payload]);
    if (name === 'importApply') {
      if (openRequests.length === 1) throw new Error('The service map changed. Click Review again.');
      settings.topologyVersion++;
      waiting = [];
      return { cis: 5, groups: 2, services: 1, orphans: 1 };
    }
    if (name === 'mapDraftDiscard') {
      waiting = [];
      return { discarded: true };
    }
    if (name === 'switchMapSource') {
      settings.topologyVersion++;
      settings.mapSource = 'import';
      delete settings.assets;
      return {};
    }
    throw new Error(`Unexpected resolver ${name}`);
  };
  return { receive, writes, openRequests, replaceDraft: () => { waiting = [{ ...draft, id: 'draft-two' }]; } };
}

test('a map that predicts fewer outages is not presented as good news', async () => {
  const { receive } = fixture();
  const verdicts = (before, after) => async (name, payload) => {
    const answer = await receive(name, payload);
    return name === 'mapDraftOpen' ? { ...answer, verdicts: { before: { ...answer.verdicts.before, collisions: before }, after: { ...answer.verdicts.after, collisions: after } } } : answer;
  };
  const note = /The schedule is the same, so fewer outages come only from the new map/;
  for (const [before, after, shown] of [[3, 2, true], [3, 3, false], [2, 3, false]]) {
    const setup = await mountTree('setup', 'App', components, verdicts(before, after));
    setup().button('Review map drafts in Service map').onClick();
    await setup().button('Review').onClick();
    assert.ok(setup().text.includes(`Outages ${before} → ${after}`), setup().text);
    assert.equal(note.test(setup().text), shown, `${before} → ${after}`);
  }
});

test('the preview names the services whose verdict changes instead of only counting', async () => {
  const { receive } = fixture();
  const equal = { collisions: 3, exposures: 1, alone: 1, unchecked: 0 };
  const show = async (extra) => {
    const setup = await mountTree('setup', 'App', components, async (name, payload) => {
      const answer = await receive(name, payload);
      return name === 'mapDraftOpen' ? { ...answer, verdicts: { before: equal, after: equal, ...extra } } : answer;
    });
    setup().button('Review map drafts in Service map').onClick();
    await setup().button('Review').onClick();
    return setup().text;
  };
  const row = { service: 'Invoicing', start: '2026-12-26T06:30:00.000Z', text: 'The schedule would take Invoicing down · Sat, Dec 26, 01:30 – 03:00 UTC-05:00' };
  const added = await show({ newlyDown: [row], noLongerDown: [], moreServices: 2 });
  assert.match(added, /The schedule would take Invoicing down · Sat, Dec 26, 01:30 – 03:00 UTC-05:00\..*And 2 more services\./);
  assert.doesNotMatch(added, /The findings change|No longer predicted/);
  assert.match(await show({ newlyDown: [], noLongerDown: ['Payroll'] }), /No longer predicted to go down: Payroll\./);
  const gone = await show({ newlyDown: [], noLongerDown: [], noLongerChecked: ['Reporting'] });
  assert.match(gone, /Not on this map, so their predicted downtime is no longer checked: Reporting\./);
  assert.doesNotMatch(gone, /No longer predicted/);
  assert.match(await show({ newlyDown: [], noLongerDown: [] }), /The counts stay the same\. The findings change\./);
});

test('map draft from Start uses the standard preview and requires a fresh review after a stale save', async () => {
  const { receive, writes, openRequests } = fixture();
  const setup = await mountTree('setup', 'App', components, receive);
  setup().button('Review map drafts in Service map').onClick();
  assert.equal(setup().id('lp-setup').selected, 1);
  assert.equal(setup().child('User').accountId, draft.accountId);
  assert.ok(setup().text.includes(`From ${draft.source}`));
  assert.match(setup().text, /Saved Dec 21, 2026, 4:00 PM UTC/);
  assert.match(setup().text, /Adds 1 service, 2 groups and 5 items\. Changes 1 group\./);
  assert.equal(setup().button('Review').appearance, 'primary');

  await setup().button('Review').onClick();
  assert.match(setup().text, /Schedule verdicts before → after.*Outages 0 → 1/);
  assert.equal(setup().button('Use this map').isDisabled, true);
  await setup().button('Use this map').onClick();
  assert.deepEqual(writes, []);
  setup().label('Use the map even with these unchecked changes').onChange();
  await setup().button('Use this map').onClick();
  assert.equal(setup().child('Failure').error, 'The service map changed. Click Review again.');
  assert.doesNotMatch(setup().text, /Use this map/);

  await setup().button('Review').onClick();
  setup().label('Possible pair. Keep 1 running (one, two).').onChange();
  setup().label('Use the map even with these unchecked changes').onChange();
  await setup().button('Use this map').onClick();
  assert.deepEqual(openRequests, [{ id: draft.id }, { id: draft.id }]);
  assert.deepEqual(writes, [
    ['importApply', { draftId: draft.id, accept: [], previewHash: 'preview-1', force: true, tz: 'UTC' }],
    ['importApply', { draftId: draft.id, accept: ['possible-pair'], previewHash: 'preview-2', force: true, tz: 'UTC' }],
  ]);
  assert.match(setup().child('Note').m.text, /Map draft added to the service map/);
  assert.doesNotMatch(setup().text, /Adds 1 service/);
  setup().id('lp-setup').onChange(0);
  await settle();
  assert.doesNotMatch(setup().text, /Review map drafts in Service map/);
});

test('a draft with an Assets map stays visible and discard asks once', async () => {
  const { receive, writes, openRequests } = fixture(true);
  const setup = await mountTree('setup', 'App', components, receive);
  setup().button('Review map drafts in Service map').onClick();
  assert.match(setup().text, /Choose “Edit in Last Path instead” to review and add a draft/);
  assert.equal(setup().button('Review').isDisabled, true);
  await setup().button('Review').onClick();
  assert.deepEqual(openRequests, []);

  setup().button('Edit in Last Path instead').onClick();
  await setup().button('Stop reading from Assets').onClick();
  assert.deepEqual(writes, [['switchMapSource', { topologyVersion: 1 }]]);
  assert.equal(setup().button('Review').isDisabled, false);

  setup().button('Discard').onClick();
  assert.match(setup().text, /Discard this draft\?/);
  setup().button('Cancel').onClick();
  assert.equal(writes.length, 1);
  setup().button('Discard').onClick();
  await setup().button('Discard draft').onClick();
  assert.deepEqual(writes.at(-1), ['mapDraftDiscard', { id: draft.id }]);
  assert.doesNotMatch(setup().text, /Adds 1 service/);
});

test('reviewing a replaced draft refreshes the list without reopening setup', async () => {
  const { receive, openRequests, replaceDraft } = fixture();
  const setup = await mountTree('setup', 'App', components, receive);
  setup().button('Review map drafts in Service map').onClick();
  await settle();
  replaceDraft();
  await setup().button('Review').onClick();
  await settle();
  assert.equal(setup().child('Failure').error, 'This draft is no longer waiting.');
  await setup().button('Review').onClick();
  assert.deepEqual(openRequests, [{ id: draft.id }, { id: 'draft-two' }]);
  assert.match(setup().text, /Schedule verdicts before → after/);
});

site('saving a reviewed map draft in setup consumes it through the real resolvers', async () => {
  const answer = await handlers.actDraftServiceMap({ source: 'terraform/payroll.tf', map: JSON.stringify({
    services: [{ id: 'payroll', name: 'Payroll', structure: 'grp:pair' }],
  }) }, { principal: { accountId: 'draft-author' } });
  assert.match(answer, /Map draft saved for review/);
  const invoke = async (name, payload) => {
    const result = await handlers.adminHandler[name]({ context, payload });
    if (!result.ok) throw new Error(result.error);
    return result.data;
  };
  const setup = await mountTree('setup', 'App', components, invoke);
  assert.deepEqual((await store.getTopology()).services.map(({ id }) => id), ['shop']);
  setup().button('Review map drafts in Service map').onClick();
  assert.equal(setup().child('User').accountId, 'draft-author');
  await setup().button('Review').onClick();
  assert.match(setup().text, /Services added: Payroll/);
  await setup().button('Use this map').onClick();
  assert.deepEqual((await store.getTopology()).services.map(({ id }) => id), ['shop', 'payroll']);
  assert.deepEqual(await invoke('mapDrafts'), []);
  assert.match(setup().child('Note').m.text, /Map draft added to the service map/);
});
