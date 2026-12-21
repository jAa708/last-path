// The message after Apply lists each move once: old time, new time, no repeated date or time zone.
import assert from 'node:assert/strict';
import test from 'node:test';
import '../review-ui.cjs';
import { movedRows } from '../../src/frontend/forms.js';

const row = (from, to) => movedRows(
  { applied: [{ key: 'ITC-5', toLabel: to }] }, { moves: [{ key: 'ITC-5', fromLabel: from }] })[0];

test('Applied moves · the date is written once when the day stays the same', () => {
  assert.deepEqual(row('Sat, Dec 26, 04:00 – 05:00 UTC-05:00', 'Sat, Dec 26, 02:30 – 03:30 UTC-05:00'),
    { key: 'ITC-5', from: 'Sat, Dec 26, 04:00 – 05:00', to: '02:30 – 03:30' });
});

test('Applied moves · another day keeps its date, also across midnight and in UTC', () => {
  assert.equal(row('Sat, Dec 26, 04:00 – 05:00 UTC-05:00', 'Sun, Dec 27, 01:00 – 02:00 UTC-05:00').to, 'Sun, Dec 27, 01:00 – 02:00');
  assert.equal(row('Fri, Dec 25, 22:00 – 23:00 UTC', 'Fri, Dec 25, 23:30 – Sat, Dec 26, 00:30 UTC').to, '23:30 – Sat, Dec 26, 00:30');
});

test('Applied moves · a move without its old time, or on a hidden work item, still reads whole', () => {
  assert.deepEqual(movedRows({ applied: [{ toLabel: 'Sat, Dec 26, 02:30 – 03:30 UTC-05:00' }, { key: 'ITC-9' }] }, null),
    [{ key: 'A restricted item', from: '', to: 'Sat, Dec 26, 02:30 – 03:30' }]);
});
