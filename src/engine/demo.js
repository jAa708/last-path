'use strict';
// Fictional demo data: a two-data-centre company ("Riverside Retail") with 45 configuration items, 19 redundancy
// groups, 8 business services and 25 planned changes. Nothing here is real data.

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

const CIS = [
  ['core-sw-1', 'Core switch', 'DC1'], ['core-sw-2', 'Core switch', 'DC2'], ['fw-1', 'Firewall', 'DC1'], ['fw-2', 'Firewall', 'DC2'],
  ['lb-1', 'Load balancer', 'DC1'], ['lb-2', 'Load balancer', 'DC2'], ['isp-a', 'Internet uplink', 'DC1'], ['isp-b', 'Internet uplink', 'DC2'],
  ['dns-1', 'DNS server', 'DC1'], ['dns-2', 'DNS server', 'DC2'],
  ['ad-dc-1', 'Domain controller', 'DC1'], ['ad-dc-2', 'Domain controller', 'DC2'], ['ad-dc-3', 'Domain controller', 'DC2'],
  ['sso-1', 'SSO server', 'DC1'], ['sso-2', 'SSO server', 'DC2'],
  ['san-a', 'Storage array', 'DC1'], ['san-b', 'Storage array', 'DC2'],
  ['pay-app-1', 'Payroll app server', 'DC1'], ['pay-app-2', 'Payroll app server', 'DC1'], ['pay-app-3', 'Payroll app server', 'DC2'],
  ['pay-db-1', 'Payroll database', 'DC1'], ['pay-db-2', 'Payroll database', 'DC2'],
  ['web-1', 'Store web server', 'DC1'], ['web-2', 'Store web server', 'DC1'], ['web-3', 'Store web server', 'DC2'], ['web-4', 'Store web server', 'DC2'],
  ['cache-1', 'Store cache', 'DC1'], ['cache-2', 'Store cache', 'DC2'],
  ['store-db-1', 'Store database', 'DC1'], ['store-db-2', 'Store database', 'DC2'],
  ['pay-api-1', 'Payments API node', 'DC1'], ['pay-api-2', 'Payments API node', 'DC2'],
  ['mx-1', 'Mail gateway', 'DC1'], ['mx-2', 'Mail gateway', 'DC2'], ['mail-1', 'Mailbox server', 'DC1'], ['mail-2', 'Mailbox server', 'DC2'],
  ['wms-app-1', 'Warehouse app server', 'DC1'], ['wms-app-2', 'Warehouse app server', 'DC2'],
  ['wms-db-1', 'Warehouse database', 'DC1'], ['wms-db-2', 'Warehouse database', 'DC2'],
  ['wifi-ctrl-1', 'Warehouse Wi-Fi controller', 'DC1'], ['wifi-ctrl-2', 'Warehouse Wi-Fi controller', 'DC2'],
  ['dwh-1', 'Data warehouse', 'DC2'], ['hr-app-1', 'HR portal server', 'DC1'], ['hr-app-2', 'HR portal server', 'DC2'],
].map(([id, type, dc]) => ({ id, name: id, type, dc }));

const pair = (id, name, a, b) => ({ id, name, k: 1, of: [`ci:${a}`, `ci:${b}`] });
const paths = (id, name, [a1, a2], [b1, b2]) => ({ id, name, k: 1, of: [{ all: [`ci:${a1}`, `ci:${a2}`] }, { all: [`ci:${b1}`, `ci:${b2}`] }] });

const GROUPS = [
  pair('g-core', 'Core switches', 'core-sw-1', 'core-sw-2'),
  pair('g-fw', 'Firewalls', 'fw-1', 'fw-2'),
  pair('g-lb', 'Load balancers', 'lb-1', 'lb-2'),
  pair('g-isp', 'Internet uplinks', 'isp-a', 'isp-b'),
  pair('g-dns', 'DNS servers', 'dns-1', 'dns-2'),
  { id: 'g-ad', name: 'Domain controllers', k: 1, of: ['ci:ad-dc-1', 'ci:ad-dc-2', 'ci:ad-dc-3'] },
  pair('g-sso', 'SSO servers', 'sso-1', 'sso-2'),
  { id: 'g-pay-app', name: 'Payroll app cluster', k: 2, of: ['ci:pay-app-1', 'ci:pay-app-2', 'ci:pay-app-3'] },
  paths('g-pay-db', 'Payroll database (primary / replica)', ['pay-db-1', 'san-a'], ['pay-db-2', 'san-b']),
  { id: 'g-web', name: 'Store web farm', k: 2, of: ['ci:web-1', 'ci:web-2', 'ci:web-3', 'ci:web-4'] },
  pair('g-cache', 'Store cache', 'cache-1', 'cache-2'),
  paths('g-store-db', 'Store database (primary / replica)', ['store-db-1', 'san-a'], ['store-db-2', 'san-b']),
  pair('g-pay-api', 'Payments API nodes', 'pay-api-1', 'pay-api-2'),
  pair('g-mx', 'Mail gateways', 'mx-1', 'mx-2'),
  pair('g-mail', 'Mailbox servers', 'mail-1', 'mail-2'),
  pair('g-wms-app', 'Warehouse app servers', 'wms-app-1', 'wms-app-2'),
  paths('g-wms-db', 'Warehouse database (primary / replica)', ['wms-db-1', 'san-a'], ['wms-db-2', 'san-b']),
  pair('g-wifi', 'Warehouse Wi-Fi controllers', 'wifi-ctrl-1', 'wifi-ctrl-2'),
  pair('g-hr-app', 'HR portal servers', 'hr-app-1', 'hr-app-2'),
];

const svc = (id, name, users, costPerHour, offHoursCostPerHour, groups, extra = []) => ({
  id, name, users, costPerHour, offHoursCostPerHour, structure: { all: [...groups.map((g) => `grp:${g}`), ...extra] },
});

// Illustrative hourly rates. Customers can still place and pay for
// orders overnight, while most payroll and HR work can wait until morning.
const SERVICES = [
  svc('payroll', 'Payroll', 2400, 18000, 4000, ['g-core', 'g-fw', 'g-dns', 'g-ad', 'g-pay-app', 'g-pay-db']),
  svc('login', 'Customer login (SSO)', 85000, 42000, 30000, ['g-core', 'g-lb', 'g-dns', 'g-ad', 'g-sso']),
  svc('store', 'Online store', 120000, 65000, 45000, ['g-isp', 'g-core', 'g-fw', 'g-lb', 'g-dns', 'g-web', 'g-cache', 'g-store-db']),
  svc('payments', 'Payments API', 40000, 50000, 36000, ['g-isp', 'g-core', 'g-fw', 'g-lb', 'g-pay-api', 'g-store-db']),
  svc('email', 'Email', 3100, 9000, 3000, ['g-isp', 'g-core', 'g-fw', 'g-dns', 'g-ad', 'g-mx', 'g-mail']),
  svc('warehouse', 'Warehouse scanning', 600, 26000, 18000, ['g-core', 'g-dns', 'g-wifi', 'g-wms-app', 'g-wms-db']),
  svc('reporting', 'Reporting', 300, 1500, 600, ['g-core'], ['ci:dwh-1', 'ci:san-b']),
  svc('hr', 'HR portal', 3100, 3000, 600, ['g-core', 'g-lb', 'g-dns', 'g-sso', 'g-hr-app']),
];

function topology() {
  return JSON.parse(JSON.stringify({ cis: CIS, groups: GROUPS, services: SERVICES }));
}

// Changes relative to Saturday 00:00 (site time). [summary, cis, startHour, durationMin, day, downtimeMin?]
// day: 0 = Saturday, 1 = Sunday, 3 = Tuesday, 5 = Thursday.
// Leave the last half hour of Saturday's window for the default rollback. The
// declared 40 minutes only replace the booking after an exact slot is set.
const SATURDAY_END = 6;
const SSO_ROLLBACK_MIN = 30;
const SSO_BOOKING_MIN = SATURDAY_END * 60 - SSO_ROLLBACK_MIN;
const CHANGES = [
  ['Patch pay-db-2 (database security update)', ['pay-db-2'], 1, 120, 0],
  ['Firmware upgrade on storage array SAN-A', ['san-a'], 1.5, 60, 0],
  ['Reboot sso-1 after OS patching', ['sso-1'], 0, SSO_BOOKING_MIN, 0, 40],
  ['Reboot sso-2 after OS patching', ['sso-2'], 0, SSO_BOOKING_MIN, 0, 40],
  ['Kernel patch on web-1', ['web-1'], 4, 60, 0],
  ['Kernel patch on web-2', ['web-2'], 4, 60, 0],
  ['Kernel patch on web-3', ['web-3'], 4 + 10 / 60, 50, 0],
  ['Patch domain controller ad-dc-1', ['ad-dc-1'], 3, 60, 0],
  ['Patch domain controller ad-dc-2', ['ad-dc-2'], 3.5, 60, 0],
  ['Firmware update on load balancer lb-1', ['lb-1'], 1, 60, 0],
  ['Patch DNS server dns-1', ['dns-1'], 0.5, 60, 0],
  ['Firewall fw-2 rule clean-up', ['fw-2'], 0, 60, 0],
  ['Restart store cache-1', ['cache-1'], 2, 20, 0],
  ['Patch mail gateway mx-1', ['mx-1'], 1, 90, 0],
  ['Cumulative update on mailbox server mail-2', ['mail-2'], 2, 120, 0],
  ['Deploy warehouse app release 4.2 to wms-app-1', ['wms-app-1'], 3, 45, 0],
  ['Patch payroll app server pay-app-1', ['pay-app-1'], 0.5, 60, 0],
  ['Deploy HR portal hotfix to hr-app-1', ['hr-app-1'], 2.5, 45, 0],
  ['Firmware on Wi-Fi controller wifi-ctrl-2', ['wifi-ctrl-2'], 4.5, 60, 0],
  ['Carrier maintenance on internet uplink ISP-B', ['isp-b'], 3, 120, 0],
  ['Deploy payments API 2.8 to pay-api-2', ['pay-api-2'], 4.25, 30, 0],
  ['Firmware upgrade on core switch core-sw-2', ['core-sw-2'], 5, 45, 0],
  ['Upgrade data warehouse dwh-1', ['dwh-1'], 1, 120, 1],
  ['Kernel patch on web-4', ['web-4'], 23, 45, 3],
  ['Index rebuild on store-db-2', ['store-db-2'], 22.5, 60, 5],
];

// `localAt(day, hour)` returns the instant of local wall-clock time `hour` (fractional) on Saturday + `day` days.
// The backend passes a time-zone aware version so demo times read right in every zone, even across DST changes;
// the default is plain UTC-offset arithmetic from `saturdayMs` (used by the tests).
const utcLocalAt = (saturdayMs) => (day, hour) => saturdayMs + day * 24 * HOUR + Math.round(hour * 60) * MIN;

function changes(saturdayMs, localAt = utcLocalAt(saturdayMs)) {
  return CHANGES.map(([summary, cis, startHour, durMin, day, downtimeMin], i) => {
    const start = localAt(day, startHour);
    const end = downtimeMin ? localAt(day, startHour + durMin / 60) : start + durMin * MIN;
    // These two bookings prefer exact times on Saturday over moving a
    // whole booking to Sunday. This preference is separate from the label.
    return { ref: `D${String(i + 1).padStart(2, '0')}`, summary, cis, start, end,
      ...(downtimeMin ? { downtimeMin, preferExact: true } : {}) };
  });
}

function windows(saturdayMs, localAt = utcLocalAt(saturdayMs)) {
  return [
    { id: 'w-sat', name: 'Saturday night window', type: 'maintenance', start: localAt(0, 0), end: localAt(0, SATURDAY_END) },
    { id: 'w-sun', name: 'Sunday night window', type: 'maintenance', start: localAt(1, 0), end: localAt(1, 6) },
    { id: 'w-tue', name: 'Tuesday evening window', type: 'maintenance', start: localAt(3, 22), end: localAt(4, 2) },
    { id: 'w-thu', name: 'Thursday evening window', type: 'maintenance', start: localAt(5, 22), end: localAt(6, 2) },
    { id: 'f-qe', name: 'Change freeze', type: 'freeze', start: localAt(2, 8), end: localAt(3, 20) },
  ];
}

module.exports = { topology, changes, windows, CIS, GROUPS, SERVICES, SSO_ROLLBACK_MIN };
