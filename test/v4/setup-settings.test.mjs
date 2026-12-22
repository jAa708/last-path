import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mount, text } from '../review-ui.cjs';

test('the AI agents card shows the read-only server and the two Jira Automation links', async () => {
  const render = await mount('setup/aiAgents', 'AiAgents');
  const screen = render();
  const api = readFileSync(new URL('../../src/frontend/api.js', import.meta.url), 'utf8');
  const appId = api.match(/const APP_ID = '([^']+)'/)[1];
  assert.equal(screen.id('lp-mcp-address').value, `https://mcp.atlassian.com/forge/${appId}`);
  assert.equal(screen.id('lp-mcp-address').isReadOnly, true);
  assert.equal(screen.button('Open Jira automation').href, '/jira/settings/automation');
  const links = screen.nodes.filter((node) => node.type === 'Link').map((node) => node.props.href);
  assert.deepEqual(links.map((href) => href.split('/').at(-1)), ['mcp.md', 'automation-rovo-agent.md']);
  assert.match(screen.text, /Ask Rovo → CAB Prep \(Last Path\)/);
  assert.equal(screen.child('CodeBlock').text, `claude mcp add --transport http last-path https://mcp.atlassian.com/forge/${appId}`);
  assert.match(screen.text, /Connected apps → Last Path → Tools.*Expose tools to MCP-compatible apps.*Enable tools/);
  assert.match(screen.text, /Ten tools read and check\. One drafts a service map for you to review here\. None of them edits Jira\./);
  const lists = screen.nodes.filter((node) => node.type === 'List');
  assert.equal(lists.length, 3);
  for (const list of lists) assert.equal([list.props.children].flat(9).length, 3);
  assert.match(text(lists[2]), /Post \{\{agentResponse\}\} as a comment/);
});

test('Coming up marks a freeze separately from a window and preserves Show all', async () => {
  const start = Date.parse('2026-12-26T08:00:00Z');
  const upcoming = Array.from({ length: 13 }, (_, i) => ({
    id: String(i), name: i ? `Window ${i}` : 'Quarter close', type: i ? 'maintenance' : 'freeze',
    start: start + i * 3600000, end: start + (i + 1) * 3600000,
  }));
  const render = await mount('connect', 'WindowsEditor', { demo: true, tz: 'UTC' }, async (name) => {
    assert.equal(name, 'windowsGet');
    return { upcoming };
  });
  const screen = render();
  const table = screen.child('DynamicTable');
  assert.match(screen.text, /Coming up/);
  assert.deepEqual(table.head.cells.map((cell) => cell.content), ['Name', 'Type', 'When']);
  assert.equal(table.rows.length, 12);
  const [freeze, window] = table.rows;
  assert.equal(freeze.cells[0].content, 'Quarter close');
  assert.equal(text(freeze.cells[1].content), 'Freeze');
  assert.equal(freeze.cells[1].content.props.appearance, 'removed');
  assert.equal(text(window.cells[1].content), 'Window');
  assert.equal(window.cells[1].content.props.appearance, 'default');
  assert.match(freeze.cells[2].content, /08:00.*09:00/);
  screen.button('Show all 13').onClick();
  assert.equal(render().child('DynamicTable').rows.length, 13);
});

test('a newly saved time zone leaves the business hours draft visible until the admin reloads it', async () => {
  let tz = 'UTC';
  const hours = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' };
  const requests = [];
  const render = await mount('businessHours', 'BusinessHours', { tz }, async (name, payload) => {
    requests.push({ name, payload });
    return { hours, tz, revision: `hours-${tz}` };
  });
  render().label('Business hours from').onChange('08:15');
  tz = 'America/Bogota';
  const stale = render({ tz });
  assert.equal(stale.label('Business hours from').value, '08:15');
  assert.match(stale.text, /The site time zone changed to America\/Bogota/);
  assert.equal(stale.button('Save business hours').isDisabled, true);
  await stale.button('Save business hours').onClick();
  assert.deepEqual(requests.map(({ name }) => name), ['businessHoursGet']);
  await stale.button('Reload business hours').onClick();
  assert.match(render().text, /Times in America\/Bogota/);
  assert.equal(render().label('Business hours from').value, '09:00');
  render().label('Business hours from').onChange('08:15');
  await render().button('Save business hours').onClick();
  assert.deepEqual(requests.at(-1), { name: 'businessHoursSave',
    payload: { hours: { ...hours, from: '08:15' }, revision: `hours-${tz}` } });
});

test('a site zone change keeps window drafts and their freeze offsets until the admin reloads', async () => {
  let tz = 'America/New_York';
  const rules = [{ id: 'w', name: 'Weekly', weekday: 2, start: '02:00', end: '04:00' }];
  const freezes = [{ id: 'f', name: 'Fold', start: Date.parse('2027-11-07T05:30Z'), end: Date.parse('2027-11-07T06:30Z') }];
  const requests = [];
  const render = await mount('connect', 'WindowsEditor', { tz }, async (name, payload) => {
    requests.push({ name, payload });
    if (name === 'windowsGet') return { rules, freezes, revision: `windows-${tz}` };
    return { ok: true };
  });
  render().label('Window name').onChange({ target: { value: 'Unsaved name' } });
  tz = 'UTC';
  const stale = render({ tz });
  assert.equal(stale.label('Window name').value, 'Unsaved name');
  assert.equal(stale.label('Start time').value, '01:30');
  assert.equal(stale.label('Start UTC offset').value.value, '-04:00');
  assert.equal(stale.button('Save windows and freezes').isDisabled, true);
  await stale.button('Save windows and freezes').onClick();
  assert.deepEqual(requests.map(({ name }) => name), ['windowsGet']);
  assert.equal(stale.child('SectionMessage').title, 'The site time zone changed to UTC');
  await stale.button('Reload windows and freezes').onClick();
  assert.equal(render().label('Window name').value, 'Weekly');
  assert.equal(render().label('Start time').value, '05:30');
  assert.equal(render().label('End time').value, '06:30');
  await render().button('Save windows and freezes').onClick();
  const write = requests.find(({ name }) => name === 'windowsSave');
  assert.equal(write.payload.tz, 'UTC');
  assert.equal(write.payload.revision, 'windows-UTC');
});
