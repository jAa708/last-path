import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveScope } from '../src/backend/scope.js';

const windows = [
  { id: 'w-sat', name: 'Saturday night window' },
  { id: 'w-sun', name: 'Sunday night window' },
  { id: 'w-thu', name: 'Thursday evening window' },
];

test('empty and whole-schedule phrases mean every window', () => {
  for (const s of ['', '  ', 'this week', "this week's CAB", 'This week’s cab', 'all', 'all windows', 'all the windows', 'everything', 'the whole schedule', 'the CAB', 'CAB']) {
    assert.equal(resolveScope(windows, s), null, s);
  }
});

test('a weekend is one window when only one falls on it, and the whole schedule when several do', () => {
  for (const s of ['weekend', 'this weekend', "this weekend's CAB", 'the weekend']) {
    assert.equal(resolveScope(windows, s), null, s);
    assert.equal(resolveScope(windows.slice(1), s).id, 'w-sun', s);
  }
  assert.throws(() => resolveScope(windows, 'next weekend'), /window/i);
});

test('a window id, a name or a weekday picks one window', () => {
  assert.equal(resolveScope(windows, 'w-sun').id, 'w-sun');
  assert.equal(resolveScope(windows, 'Saturday night window').id, 'w-sat');
  assert.equal(resolveScope(windows, "Thursday's CAB").id, 'w-thu');
  assert.equal(resolveScope(windows, 'saturday').id, 'w-sat');
});

test('an unknown or other week is an error that lists the windows, never a silent widening', () => {
  for (const s of ['next week', 'the coming week', 'Friday', 'night']) {
    assert.throws(() => resolveScope(windows, s), /window/i, s);
  }
});
