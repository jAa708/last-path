'use strict';

const { CIS } = require('./demo.js');
const { mulberry32 } = require('./generator.js');

const SAMPLE_HISTORY = 'Sample history (invented)';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEKS = 13;
const ROUTINE_HOURS = [22, 1, 20, 23];

const workByType = {
  'Core switch': ['Update firmware on', 'Change uplink settings on'],
  Firewall: ['Update firmware on', 'Retire old rules on'],
  'Load balancer': ['Update health checks on', 'Replace the certificate on'],
  'Internet uplink': ['Replace a carrier circuit on', 'Change routing on'],
  'DNS server': ['Patch', 'Update forwarding on'],
  'Domain controller': ['Patch', 'Rotate the certificate on'],
  'SSO server': ['Deploy a login update to', 'Patch'],
  'Storage array': ['Update firmware on', 'Replace a disk on'],
  'Payroll app server': ['Patch', 'Deploy a payroll update to'],
  'Payroll database': ['Patch', 'Rebuild indexes on'],
  'Store web server': ['Patch', 'Deploy a store update to'],
  'Store cache': ['Restart', 'Change cache limits on'],
  'Store database': ['Patch', 'Rebuild indexes on'],
  'Payments API node': ['Rotate the certificate on', 'Deploy a payments update to'],
  'Mail gateway': ['Patch', 'Update mail filtering on'],
  'Mailbox server': ['Patch', 'Update mail retention on'],
  'Warehouse app server': ['Deploy a scanning update to', 'Patch'],
  'Warehouse database': ['Patch', 'Rebuild indexes on'],
  'Warehouse Wi-Fi controller': ['Update firmware on', 'Change Wi-Fi channels on'],
  'HR portal server': ['Deploy a portal update to', 'Patch'],
};

// Reserve a separate window for the four close calls. Each job is safe on
// its own. In week nine only the rollback allowance overlaps the next job.
const jointWork = new Map([
  [1, [
    [0, 90, ['pay-db-2'], 'Patch the payroll database replica'],
    [30, 60, ['san-a'], 'Update firmware on the primary payroll storage array'],
  ]],
  [4, [
    [0, 75, ['web-1'], 'Patch the first store web server'],
    [10, 60, ['web-2'], 'Patch the second store web server'],
    [25, 45, ['web-3'], 'Deploy a fix to checkout'],
  ]],
  [8, [
    [0, 45, ['wifi-ctrl-1'], 'Apply a Wi-Fi security patch at DC1', { bufferMin: 30 }],
    [55, 40, ['wifi-ctrl-2'], 'Update the scanner network at DC2', { bufferMin: 15 }],
  ]],
  [11, [
    [0, 120, ['sso-1'], 'Upgrade the primary login server', { downtimeMin: 25 }],
    [30, 75, ['sso-2'], 'Patch the standby login server'],
  ]],
]);

function rollingAndReportingWork(week) {
  // Rolling work takes no more than two of four store servers offline at
  // once. The patch on the reporting host does stop that service on its own.
  return [
    [0, 90, ['web-1', 'web-2', 'web-3', 'web-4'], 'Patch the store web servers two at a time', { rolling: true, batchSize: 2 }],
    week % 3 === 0
      ? [150, 60, ['dwh-1'], 'Patch the reporting database during planned downtime']
      : [150, 45, ['ad-dc-1', 'ad-dc-2'], 'Patch the domain controllers one at a time', { rolling: true }],
  ];
}

function history(asOfMs) {
  const draw = mulberry32(4319);
  const index = (size) => Math.floor(draw() * size);
  const jobs = [];
  // Anchor to midnight so a refresh on the same day keeps the sample dates.
  // The oldest work still starts inside a 90-day search late that evening.
  const firstWeek = Math.floor(asOfMs / DAY) * DAY - 89 * DAY;
  const add = (at, offset, duration, cis, summary, rules) => {
    const key = 'SAMPLE-' + String(jobs.length + 1).padStart(3, '0');
    const start = at + offset * MINUTE;
    jobs.push({ key, summary, cis: [...cis], start, end: start + duration * MINUTE, bufferMin: 30, ...rules });
  };

  for (let week = 0; week < WEEKS; week++) {
    const start = firstWeek + week * 7 * DAY;
    const special = jointWork.get(week) ?? rollingAndReportingWork(week);
    let remaining = 15 + index(6) - special.length;
    for (const [day, hour] of ROUTINE_HOURS.entries()) {
      const count = Math.floor(remaining / (ROUTINE_HOURS.length - day));
      remaining -= count;
      const site = index(2) ? 'DC1' : 'DC2';
      // Routine maintenance stays on one side at a time. Keep the primary
      // reporting storage and one of the two DC1 payroll nodes out of these
      // shared windows, where taking them down could stop a service.
      const pool = CIS.filter(({ id, dc, type }) => dc === site && workByType[type] && id !== 'san-b' && id !== 'pay-app-2');
      const at = start + day * DAY + hour * 60 * MINUTE;
      for (let n = 0; n < count; n++) {
        const [item] = pool.splice(index(pool.length), 1);
        const tasks = workByType[item.type];
        const duration = 30 + 15 * index(5);
        add(at, 15 * index(6), duration, [item.id], `${tasks[index(tasks.length)]} ${item.id}`);
      }
    }
    for (const job of special) add(start + 4 * DAY + 3 * 60 * MINUTE, ...job);
  }
  return jobs;
}

module.exports = { history, SAMPLE_HISTORY };
