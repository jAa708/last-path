'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { importMap } = require('../../src/engine/extras');

// Schedule IDs, items and UTC times transcribed from test/realworld.test.mjs.
// Keep the test read-only and load the original CSV for each topology.
const schedules = {
  'two-networks-storage.csv': [
    ['NET-101', ['pri-rtr-1', 'pri-rtr-2'], '16T00:00', '16T03:00'],
    ['NET-102', ['sec-link-1'], '16T01:00', '16T02:00'],
    ['NET-103', ['stor-2'], '16T01:30', '16T02:30'],
    ['NET-104', ['pri-rtr-1'], '16T04:00', '16T05:00'],
    ['NET-105', ['sec-link-2'], '16T04:30', '16T05:30'],
  ],
  'two-feeds-power.csv': [
    ['PWR-1', ['feed-a'], '16T08:00', '16T12:00'],
    ['PWR-2', ['generators'], '16T08:30', '16T09:30'],
    ['PWR-3', ['feed-b', 'generators'], '16T10:30', '16T11:30'],
    ['PWR-4', ['cool-2'], '16T09:00', '16T10:00'],
  ],
  'control-plane-clusters.csv': [
    ['CTL-1', ['ctl-a'], '16T14:00', '16T18:00'],
    ['CTL-2', ['ctl-b', 'ctl-c'], '16T15:00', '16T16:00'],
    ['CTL-3', ['ctl-d'], '16T17:00', '16T18:00'],
    ['CTL-4', ['wan-1'], '16T15:30', '16T16:30'],
    ['CTL-5', ['store-fe-1', 'store-fe-2'], '17T02:00', '17T03:00'],
  ],
  'two-database-nodes.csv': [
    ['DB-1', ['db-node-1'], '16T01:00', '16T02:30'],
    ['DB-2', ['db-node-2'], '16T02:00', '16T03:00'],
    ['APP-3', ['route-1'], '16T02:00', '16T02:45'],
  ],
};

function patternInputs(bufferMin) {
  const utc = (time) => Date.parse(`2027-01-${time}Z`);
  return Object.entries(schedules).map(([file, jobs]) => {
    const csv = fs.readFileSync(path.join(__dirname, '../../samples/real-world', file), 'utf8');
    const { ok, report, topology } = importMap(csv);
    assert.ok(ok, `${file}: ${report.errors.join(', ')}`);
    const changes = jobs.map(([key, cis, start, end]) => ({ key, cis, start: utc(start), end: utc(end) }));
    return { file, topology, changes, bufferMin };
  });
}

module.exports = { patternInputs };
