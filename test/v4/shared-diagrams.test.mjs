// The sidebar is narrow. Services that fail for the same reason share one drawing; different reasons stay apart.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mount } from '../review-ui.cjs';

const group = (id, name, down) => ({
  kind: 'group', id, name, k: 2, n: 3, upCount: 3 - down.length, spare: 1 - down.length, state: down.length > 1 ? 'down' : 'ok',
  members: ['a', 'b', 'c'].map((m) => ({ label: `${id}-${m}`, state: down.includes(m) ? 'down' : 'up', by: down.includes(m) ? ['ITC-1'] : [] })),
});
const controllers = group('dc', 'Domain controllers', ['a', 'b']);
const service = (id, name, elements, at = '01:00') => ({ id, name, at, up: false, elements });
const drawn = async (list, compact) => (await mount('parts', 'Diagrams', { list, compact }))().nodes
  .filter(({ type }) => type === 'ServiceDiagram').map(({ props }) => props.d);

test('Panel · services with the same failing group share one drawing', async () => {
  const list = [
    service('login', 'Customer login', [controllers, group('dns', 'DNS', [])]),
    service('pay', 'Payroll', [controllers]),
    service('mail', 'Email', [controllers]),
  ];
  const [only, ...rest] = await drawn(list, true);
  assert.equal(rest.length, 0);
  assert.equal(only.name, 'Customer login, Payroll and Email');
  const said = (await mount('parts', 'ServiceDiagram', { d: only, compact: true }))().text;
  assert.match(said, /Customer login, Payroll and Email\s+go down \(as of 01:00\)\. This is what fails:/);
});

test('Panel · a booking without exact times says once that it is a scenario', async () => {
  const list = [service('login', 'Customer login', [controllers]), service('hr', 'HR portal', [controllers])]
    .map((d) => ({ ...d, scenario: true, at: undefined }));
  const [only] = await drawn(list, true);
  const said = (await mount('parts', 'ServiceDiagram', { d: only, compact: true }))().text;
  assert.match(said, /^In this scenario,\s+Customer login and HR portal\s+go down\. This is what fails:/);
});

test('Panel · a different cause, time or outcome keeps its own drawing, and the board draws every service', async () => {
  const list = [
    service('pay', 'Payroll', [controllers]),
    service('mail', 'Email', [controllers], '02:00'),
    service('shop', 'Store', [group('web', 'Web servers', ['a', 'c'])]),
  ];
  assert.deepEqual((await drawn(list, true)).map(({ name }) => name), ['Payroll', 'Email', 'Store']);
  const same = [service('pay', 'Payroll', [controllers]), service('mail', 'Email', [controllers])];
  assert.deepEqual((await drawn(same, false)).map(({ name }) => name), ['Payroll', 'Email']);
});
