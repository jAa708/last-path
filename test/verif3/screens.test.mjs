import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const boardSource = readFileSync(new URL('../../src/frontend/board.jsx', import.meta.url), 'utf8');

// The callbacks are plain JavaScript without JSX, so their real code runs here with controlled state and responses.
function callback(name) {
  const start = boardSource.indexOf(`  const ${name} = async`);
  assert.notEqual(start, -1, `Missing ${name}`);
  const end = /^  };$/m.exec(boardSource.slice(start));
  assert.ok(end, `Missing the end of ${name}`);
  return boardSource.slice(start, start + end.index + end[0].length);
}

function boardCallbacks(call) {
  let data;
  let maint;
  const context = {
    call,
    request: { current: 0 },
    passes: { current: { load: 0, running: false, timer: null } },
    SYNC_PASSES: 5,
    setMaint: (value) => { maint = value; },
    setData: (value) => { data = typeof value === 'function' ? value(data) : value; },
    setRefreshing() {},
    setLoadError() {},
    tellPathView() {},
    setSyncing(value) { context.syncing = value; },
    get data() { return data; },
    syncing: false,
  };
  const callbacks = runInNewContext([
    ...['maintain', 'load', 'continueSync'].map(callback),
    '({ load, continueSync })',
  ].join('\n'), context);
  return { ...callbacks, get data() { return data; }, get maint() { return maint; } };
}

test('X1: Refresh during a running pass gets its own maintenance pass right after', async () => {
  const oldPass = Promise.withResolvers();
  const calls = [];
  let revision = 0;
  let passes = 0;
  const board = boardCallbacks(async (name) => {
    calls.push(name);
    if (name === 'board') return { revision: ++revision, maintenancePending: true, factsPending: true };
    passes += 1;
    return passes === 1 ? oldPass.promise : { revision: 2, facts: [{ sentence: 'new' }], factsPending: false, syncPending: false };
  });
  assert.equal(await board.load(), true);
  assert.equal(await board.load(), true);
  oldPass.resolve({ revision: 1, facts: [{ sentence: 'old' }], syncPending: false });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['board', 'boardMaintenance', 'board', 'boardMaintenance']);
  assert.equal(board.data.revision, 2);
  assert.equal(board.data.factsPending, false);
  assert.deepEqual(board.data.facts, [{ sentence: 'new' }]);
});

test('X6: Try again clears the earlier failure once a pass succeeds', async () => {
  let attempts = 0;
  const board = boardCallbacks(async (name) => {
    if (name === 'board') return { empty: true, revision: 1, maintenancePending: true };
    if (++attempts === 1) throw new Error('Temporary failure');
    return { revision: 1, facts: [], syncPending: false, syncRemaining: 0, syncFailed: false };
  });
  await board.load();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(board.maint.failed, true);
  await board.continueSync();
  assert.equal(attempts, 2);
  assert.equal(board.data.syncPending, false);
  assert.equal(board.data.syncFailed, false);
  assert.equal(board.maint.failed, false);
});
