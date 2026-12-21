'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const assert = require('node:assert/strict');
const os = require('node:os');
const { REPS, settings, sample, simulate } = require('./model');
const { compare } = require('./oracle');

function evaluate(page, setting) {
  const selected = page.jobs.length ? sample(page.h, setting.j) : [];
  const rows = [], checks = [];
  for (let r = 0; r < REPS; r++) {
    const oracle = selected.includes(r) ? compare : undefined;
    const { counts, check } = simulate(page, r, setting, oracle);
    rows.push(counts);
    if (check) {
      const { states, covered, mismatches, examples } = check;
      assert.ok(Object.values(states).reduce((s, n) => s + n, 0) > 0);
      checks.push({ j: setting.j, h: page.h, r, ...states, covered, mismatches, examples });
    }
  }
  assert.equal(checks.length, selected.length);
  return { rows, checks };
}

if (!isMainThread) {
  parentPort.on('message', ({ h, j }) => {
    parentPort.postMessage({ h, j, ...evaluate(workerData[h], settings[j]) });
  });
}

async function sweep(pages) {
  // One job per page and setting. Reassemble by index, independent of
  // worker scheduling. Start the larger service catalogues first.
  const tasks = [];
  const output = settings.map(() => Array(pages.length).fill(null));
  const order = [...pages].sort((a, b) => b.ids.length - a.ids.length);
  for (const page of order) for (const { j } of settings) tasks.push({ j, h: page.h });
  let next = 0, done = 0;
  const workers = [];
  function consume(worker) {
    return new Promise((resolve, reject) => {
      function sendNext() {
        if (next < tasks.length) worker.postMessage(tasks[next++]);
        else resolve();
      }
      worker.on('error', reject);
      worker.on('message', ({ j, h, rows, checks }) => {
        if (output[j][h] || rows.length !== REPS) return reject(new Error('Duplicate or incomplete batch'));
        output[j][h] = { rows, checks };
        done++;
        if (done % 200 === 0 || done === tasks.length) console.log(`${done} / ${tasks.length} page-setting batches`);
        sendNext();
      });
      sendNext();
    });
  }
  try {
    const n = Math.min(6, Math.max(1, os.availableParallelism() - 1));
    for (let i = 0; i < n; i++) workers.push(new Worker(__filename, { workerData: pages }));
    await Promise.all(workers.map(consume));
    assert.equal(done, tasks.length);
    return output;
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

module.exports = { sweep };
