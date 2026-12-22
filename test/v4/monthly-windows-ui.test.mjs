import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import * as forms from '../../src/frontend/forms.js';
import * as time from '../../src/backend/time.js';
import * as windows from '../../src/backend/windows.js';

const renderer = fileURLToPath(new URL('../review-ui.cjs', import.meta.url));
const source = readFileSync(renderer, 'utf8')
  .replace("await import('../src/frontend/forms.js')", 'modules.forms')
  .replace("await import('../src/backend/time.js')", 'modules.time')
  .replace("const helpers = path.endsWith('/forms')", "const helpers = path.endsWith('/backend/windows.js') ? modules.windows : path.endsWith('/forms')");
const harness = {};
compileFunction(source, ['require', '__dirname', 'module', 'modules'], { filename: renderer })(
  createRequire(renderer), path.dirname(renderer), harness, { forms, time, windows });
const { mount, mountTree } = harness.exports;

const tz = 'America/Bogota';
const rule = { id: 'old', name: 'Weekly patch', weekday: 5, start: '20:00', end: '22:00' };
const view = (rules = [rule]) => ({ rules, freezes: [], revision: 'before', upcoming: [] });
const evt = (value) => ({ target: { value } });

test('setup mounts the window editor from its Changes and windows tab', async () => {
  const calls = [];
  const render = await mountTree('setup', 'App', { WindowsEditor: 'setup/windows' }, async (name) => {
    calls.push(name);
    if (name === 'setup') return { settings: { tz, tzSet: true }, services: [], groups: [], ciCount: 0 };
    if (name === 'windowsGet') return view();
    return [];
  });
  render().id('lp-setup').onChange(2);
  render();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(render().text, /Maintenance windows and freezes.*Second Tuesday, 22:00 to 04:00/s);
  assert.ok(calls.includes('windowsGet'));
});

test('the example and weekly rule each show the next three dates in the site zone', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2027-03-01T15:00Z'));
  const render = await mount('setup/windows', 'WindowsEditor', { tz }, async () => view());
  assert.equal(render().id('lp-window-old-repeat').value.label, 'Every');
  render().button('Add the example').onClick();
  const draft = render();
  assert.equal(draft.id('lp-window-r-1-repeat').autoFocus, true);
  assert.deepEqual(draft.id('lp-window-r-1-repeat').options.map((o) => o.label), ['Every', 'First', 'Second', 'Third', 'Fourth', 'Last']);
  assert.equal(draft.id('lp-window-r-1-repeat').value.label, 'Second');
  assert.equal(draft.id('lp-window-r-1-day').value.label, 'Tuesday');
  assert.equal(draft.id('lp-window-r-1-start').value, '22:00');
  assert.equal(draft.id('lp-window-r-1-end').value, '04:00');
  assert.match(draft.text, /Next three dates in America\/Bogota/);
  assert.match(draft.text, /Tue, Mar 9, 22:00.*Wed, Mar 10, 04:00.*Tue, Apr 13, 22:00.*Tue, May 11, 22:00/s);
  assert.equal(draft.nodes.filter((n) => n.type === 'ListItem').length, 6);
});

test('adding and removing rows keeps surviving drafts, focuses the expected control and validates the full typed time', async () => {
  const payloads = [];
  const render = await mount('setup/windows', 'WindowsEditor', { tz }, async (name, payload) => {
    if (name === 'windowsGet') return view();
    payloads.push(payload);
    return { ok: false, errors: ['Another admin changed the windows.'] };
  });
  render().id('lp-window-old-name').onChange(evt('Storage patches'));
  render().button('Add the example').onClick();
  const staleEdit = render().id('lp-window-r-1-name').onChange;
  render().label('Remove window 2').onClick();
  assert.equal(render().button('Add a window').autoFocus, true);
  render().button('Add a window').onClick();
  staleEdit(evt('Edit from removed row'));
  assert.equal(render().id('lp-window-r-2-repeat').autoFocus, true);
  assert.equal(render().id('lp-window-r-2-name').value, 'Maintenance window');
  render().label('Remove window 2').onClick();

  render().id('lp-window-old-start').onChange(evt('2'));
  assert.equal(render().id('lp-window-old-start').value, '2');
  assert.match(render().text, /Window 1 needs times in 24-hour format, like 22:00/);
  assert.equal(render().button('Save windows and freezes').isDisabled, true);
  render().id('lp-window-old-start').onChange(evt('19:17'));
  assert.equal(render().id('lp-window-old-name').value, 'Storage patches');
  assert.match(render().text, /19:17/);
  await render().button('Save windows and freezes').onClick();
  assert.deepEqual(payloads[0].rules, [{ ...rule, name: 'Storage patches', start: '19:17' }]);
  assert.match(render().text, /Another admin changed the windows/);
  assert.equal(render().id('lp-window-old-start').value, '19:17');
});

test('the active editor sends the stored monthly choice and keeps an absolute freeze offset on a fold', async () => {
  const payloads = [];
  const freeze = { id: 'f', name: 'Clock change', start: Date.parse('2027-11-07T05:30Z'), end: Date.parse('2027-11-07T06:30Z') };
  let rules = [rule];
  const render = await mount('setup/windows', 'WindowsEditor', { tz: 'America/New_York' }, async (name, payload) => {
    if (name === 'windowsGet') return { ...view(rules), freezes: [freeze] };
    payloads.push(payload);
    rules = payload.rules;
    return { ok: true };
  });
  const menu = render().id('lp-window-old-repeat');
  menu.onChange(menu.options.find((o) => o.value === 'last'));
  await render().button('Save windows and freezes').onClick();
  assert.equal(payloads[0].rules[0].repeat, 'last');
  assert.deepEqual(payloads[0].freezes.map((f) => [f.startOffset, f.endOffset]), [['-04:00', '-05:00']]);
  assert.equal(render().id('lp-window-old-repeat').value.label, 'Last');
});

