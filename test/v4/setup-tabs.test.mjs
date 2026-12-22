import assert from 'node:assert/strict';
import test from 'node:test';
import { mountTree, text } from '../review-ui.cjs';

const components = {
  AiAgents: 'setup/aiAgents', BusinessHours: 'businessHours', CabDestination: 'cab',
  BufferSetting: 'connect', ChangeSource: 'connect', PlanningSettings: 'connect', WindowsEditor: 'connect',
  LookBack: 'setup/lookBack', MapHealth: 'setup/serviceMap', MapImport: 'setup/serviceMap', Steps: 'setup/steps', WorkflowSetting: 'workflow',
};
const tabNames = ['Start', 'Service map', 'Changes and windows', 'Costs and rules', 'CAB and AI agents'];
const event = (value) => ({ target: { value } });
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(kind) {
  const demo = kind === 'demo' || kind === 'demo-assets';
  const assets = kind === 'assets' || kind === 'demo-assets';
  const withMap = demo || assets;
  const groups = withMap ? [{ id: 'g-pay', name: 'Payroll database', k: 1, n: 2, members: ['primary + listener', 'replica'] }] : [];
  const services = withMap ? [{ id: 'pay', name: 'Payroll', users: 5, costPerHour: 200 }] : [];
  const topology = { cis: withMap ? [{ id: 'primary' }, { id: 'replica' }] : [], groups, services };
  const settings = {
    seeded: demo, tz: 'UTC', tzSet: withMap, projectKey: 'OPS', topologyVersion: 2, bufferMin: 30,
    workflowComments: false, mapSource: assets ? 'assets' : demo ? 'demo' : null, source: { mode: 'manual' },
    assets: assets ? { schemaName: 'Operations', readAt: Date.UTC(2026, 11, 21, 16) } : null,
  };
  const requests = [];
  const receive = async (name, payload) => {
    requests.push({ name, payload });
    if (name === 'setup') return { settings: { ...settings }, groups, services, topology,
      mapCsv: withMap ? 'type,id,name,extra' : '', ciCount: topology.cis.length, changeCount: demo ? 25 : 0 };
    if (name === 'projects') return [{ key: 'OPS', name: 'Operations', type: 'software' }];
    if (name === 'mapHealth') return null;
    if (name === 'sourceOptions') return { current: settings.source, suggested: {}, datetimeFields: [], ciFields: [] };
    if (name === 'lookBackStatus') return { available: demo, sample: demo, jql: null, days: 90, result: null, timeZone: 'UTC' };
    if (name === 'windowsGet') return { rules: [], freezes: [], upcoming: [
      { id: 'f', type: 'freeze', name: 'Year end', start: Date.UTC(2026, 11, 30), end: Date.UTC(2027, 0, 1) },
    ] };
    if (name === 'businessHoursGet') return { hours: { days: [1], from: '09:00', to: '17:00' }, tz: 'UTC' };
    if (name === 'cabDestination') return { automatic: true };
    if (name === 'saveWorkflow') {
      settings.workflowComments = payload.enabled;
      return { enabled: payload.enabled };
    }
    if (name === 'untrackMissing') return { untracked: 2 };
    throw new Error(`Unexpected resolver ${name}`);
  };
  return { receive, requests };
}

async function open(render, index) {
  render().id('lp-setup').onChange(index);
  render();
  await settle();
  const view = render();
  assert.equal(view.id('lp-setup').selected, index);
  return view;
}

for (const kind of ['empty', 'demo', 'assets']) {
  test(`setup renders all five tabs with ${kind === 'empty' ? 'no data' : kind}`, async () => {
    const { receive } = fixture(kind);
    const render = await mountTree('setup', 'App', components, receive);
    const start = render();
    assert.deepEqual(start.nodes.filter((n) => n.type === 'Tab').map(text), tabNames);
    assert.match(start.text, /scheduled Jira changes against your service map/);
    assert.match(start.text, kind === 'demo' ? /Demo loaded/ : /Choose a project first/);
    assert.equal(start.id('lp-setup').shouldUnmountTabPanelOnChange, false);

    start.button('Open service map').onClick();
    assert.equal(render().id('lp-setup').selected, 1);
    const map = render();
    assert.match(map.text, /Service map/);
    if (kind === 'empty') {
      assert.equal(map.child('FilePicker').label, 'Choose a CSV or JSON file');
    } else {
      assert.match(map.text, /Redundancy groups.*primary \+ listener, replica.*Business services/s);
      map.button('Copy the map as CSV').onClick();
      assert.equal(render().id('lp-export').isReadOnly, true);
    }
    if (kind === 'assets') assert.match(map.text, /Map read from Assets schema Operations/);

    await open(render, 0);
    render().button('Look back at your past changes').onClick();
    render();
    await settle();
    assert.equal(render().id('lp-setup').selected, 2);
    assert.match(render().text, /See what Last Path would have flagged.*Changes from Jira/s);
    await open(render, 0);
    render().button('Open window settings').onClick();
    render();
    await settle();
    const changes = render();
    assert.equal(changes.id('lp-setup').selected, 2);
    assert.match(changes.text, /Changes from Jira.*Look back at your past changes.*Maintenance windows and freezes.*Coming up.*Year end.*Alerts on changes/s);
    assert.equal(changes.nodes.some((n) => n.props.id === 'lp-zone'), kind !== 'demo');

    const costs = await open(render, 3);
    assert.match(costs.text, /Business hours \(for cost estimates\).*Rollback time.*Rules for safe times/s);
    const cab = await open(render, 4);
    assert.match(cab.text, /CAB pack destination.*Ask CAB Prep in Rovo.*Connect other AI agents.*Check every change before CAB approval.*Housekeeping/s);
    assert.equal(cab.id('lp-mcp-address').isReadOnly, true);
  });
}

test('the service map step says Done when an Assets map replaces the demo map', async () => {
  const { receive } = fixture('demo-assets');
  const render = await mountTree('setup', 'App', components, receive);
  const start = render();
  assert.match(start.text, /Demo loaded/);
  assert.match(start.text, /Service map Done Read from Assets\./);
  assert.match(start.text, /Changes from Jira Demo/);
});

test('a rollback draft survives tab switches and a comment setting save on another tab', async () => {
  const { receive, requests } = fixture('assets');
  const render = await mountTree('setup', 'App', components, receive);
  (await open(render, 3)).id('lp-buffer').onChange(event('75'));
  const changes = await open(render, 2);
  changes.label('Comment on a change when it creates an outage or leaves a service with no redundancy').onChange();
  await render().button('Save comment setting').onClick();
  await settle();
  assert.match(render().text, /Comment setting saved\./);
  assert.equal((await open(render, 3)).id('lp-buffer').value, '75');
  assert.equal(requests.filter(({ name }) => name === 'setup').length, 2);
  assert.ok(!requests.some(({ name }) => name === 'setBuffer'));
});

test('housekeeping untracks changes only after the admin confirms', async () => {
  const { receive, requests } = fixture('demo');
  const render = await mountTree('setup', 'App', components, receive);
  (await open(render, 4)).button('Review unreadable work items').onClick();
  assert.match(render().text, /including work items only hidden from the app/);
  render().button('Cancel').onClick();
  assert.ok(!requests.some(({ name }) => name === 'untrackMissing'));
  render().button('Review unreadable work items').onClick();
  await render().button('Untrack them').onClick();
  assert.equal(requests.filter(({ name }) => name === 'untrackMissing').length, 1);
});
