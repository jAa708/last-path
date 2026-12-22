import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { mount } from '../review-ui.cjs';
import { config, context, enable, handlers, item, minute, site, start, subject, svc } from '../v3/site.mjs';
const { whatIf } = await import('../../src/backend/panelActions.js');

site('R11 the Jira source preview flags a dated change with no configuration items', async () => {
  item('');
  const bridge = async (name, payload) => {
    const result = await handlers.adminHandler[name]({ payload, context });
    assert.ok(result.ok, result.error);
    return result.data;
  };
  const screen = await mount('connect', 'ChangeSource', { tz: 'UTC' }, bridge);
  screen().id('lp-jql').onChange({ target: { value: config.jql } });
  for (const [id, value] of [['lp-start', config.startField.id], ['lp-end', config.endField.id], ['lp-ci', config.ciField.id]]) {
    const field = screen().id(id);
    field.onChange(field.options.find((option) => option.value === value));
  }
  await screen().button('Preview').onClick();
  assert.match(screen().text, /Missing configuration items/);
  assert.doesNotMatch(screen().text, /\bready\b/i);
});

site('R12 a safe service verdict is separate from an outside-window preview', async () => {
  const change = item('a', start + 360 * minute);
  await enable();
  const changeContext = subject(change);
  const check = async (name, payload) => {
    assert.equal(name, 'whatIf');
    const result = await whatIf(changeContext, payload);
    assert.equal(result.verdict, 'safe');
    assert.equal(result.outsideWindow, true);
    return result;
  };
  const editor = await mount('panel', 'Editor', { view: await svc.issueView(changeContext) }, check);
  await editor().button('Check first').onClick();
  assert.match(editor().text, /Service verdict: Safe.*Outside your maintenance windows/);
  assert.doesNotMatch(editor().text, /At this time: Safe/);
});

test('R15 an unsuccessful navigation shows the Jira menu path and can be retried', async () => {
  const api = readFileSync(new URL('../../src/frontend/api.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const router = { calls: [], async navigate({ moduleKey }) {
    this.calls.push(moduleKey);
    if (this.calls.length < 3) throw new Error('Router unavailable');
  } };
  const bindings = runInNewContext([
    api.match(/export (const MODULES = [^\n]+)/)[1],
    api.match(/export (const SETUP_PATH = [^\n]+)/)[1],
    api.match(/export (async function goTo[^]*?\n})\n/)[1],
    '({ goTo, MODULES })',
  ].join('\n'), { router });
  const board = await mount('board', 'App', {}, async () => ({ empty: true, isAdmin: true }), undefined, bindings);
  await board().child('EmptyState').primaryAction.props.onClick();
  assert.match(board().text, /Could not open the page.*Jira settings.*Marketplace apps.*Last Path setup/);
  const panel = await mount('panel', 'BoardLink', { children: 'Open the change board' }, undefined, undefined, bindings);
  await panel().button('Open the change board').onClick();
  assert.match(panel().text, /Could not open the page.*Apps > Last Path/);
  await panel().button('Open the change board').onClick();
  assert.doesNotMatch(panel().text, /Could not open the page/);
  assert.deepEqual(router.calls, ['last-path-setup', 'last-path-board', 'last-path-board']);
});

test('R16 the sandbox guide names the checkbox and final move button', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const step = readme.match(/^4\. Back on the board,[\s\S]*?(?=^5\.)/m)?.[0] || '';
  assert.match(step, /\*\*Apply 6 moves\*\*\.[\s\S]*Tick\s+\*\*The owners of these changes agreed\*\*, then click \*\*Move 6 changes\*\*/);
});
