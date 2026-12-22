// Four pattern replays inspired by public post-mortems (samples/real-world/). Each map is a simplified pattern,
// not the company's architecture; the schedules are illustrative. Every verdict below comes from importing the
// CSV with the real importer and running the real engine on it.
// Run: node --test test/realworld.test.mjs
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import engine from '../src/engine/index.js';
import extras from '../src/engine/extras.js';

const t = (iso) => Date.parse(iso);
const change = (key, summary, cis, start, end) => ({ key, summary, cis, start: t(start), end: t(end) });
// One weekend window that allows every slot, so the re-slot search has room to move a change.
const WEEKEND = [{ id: 'w-weekend', name: 'Weekend window', type: 'maintenance', start: t('2027-01-16T00:00Z'), end: t('2027-01-18T00:00Z') }];

function replay(file, changes) {
  const text = readFileSync(new URL(`../samples/real-world/${file}`, import.meta.url), 'utf8');
  const imported = extras.importMap(text);
  const res = imported.ok ? engine.analyze({ topology: imported.topology, changes, bufferMin: 30 }) : null;
  const statuses = res && Object.fromEntries(Object.values(res.perChange).map((p) => [p.key, p.status]));
  return { text, imported, res, statuses };
}

const ids = (events) => events.map((e) => e.changes.join('+')).sort();
const svc = (ev, id) => ev.services.find((s) => s.id === id);
const pairs = (res) => res.naive.map((n) => n.changes.join('+')).sort();

function assertSource(text, { incident, date, url }) {
  assert.match(text, /^# .*simplified pattern inspired by the public post-mortem, not the company's architecture/m);
  assert.ok(text.includes(incident), `the comments name the incident (${incident})`);
  assert.ok(text.includes(date), `the comments give the date (${date})`);
  assert.ok(text.includes(url), `the comments give the source (${url})`);
}

function assertCleanImport(imported, counts) {
  assert.equal(imported.ok, true, imported.report.errors.join('\n'));
  assert.deepEqual(imported.report.warnings, []);
  assert.deepEqual(imported.report.unconfirmedGroups, [], 'every group states its k');
  assert.deepEqual({ cis: imported.report.cis, groups: imported.report.groups, services: imported.report.services }, counts);
}

// Safe alone means up. A service can still depend on one remaining item.
function assertSafeAlone(imported, changes, keys) {
  for (const c of changes.filter((x) => keys.includes(x.key))) {
    const alone = engine.analyze({ topology: imported.topology, changes: [c], bufferMin: 30 });
    assert.equal(alone.perChange[c.key].status, 'green', `${c.key} alone`);
    assert.equal(alone.collisions.length + alone.exposures.length + alone.alone.length, 0, `${c.key} alone`);
  }
}

function assertReslotFixes(imported, changes, outage) {
  const plan = engine.proposeReslot({ topology: imported.topology, changes, windows: WEEKEND, bufferMin: 30, now: t('2027-01-15T00:00Z') });
  assert.equal(plan.before.collisions, 1);
  assert.equal(plan.after.collisions, 0, 'the proposed moves remove the outage');
  const fixes = plan.moves.filter((m) => m.kind === 'outage');
  assert.ok(fixes.length >= 1 && fixes.every((m) => outage.includes(m.key)), JSON.stringify(plan.moves));
}

describe('Pattern 1: two networks, one storage service (inspired by AWS, April 2011)', () => {
  // Saturday night. NET-101 takes the whole primary network down; the secondary carries the load only with both links.
  const changes = [
    change('NET-101', 'Primary storage network capacity upgrade', ['pri-rtr-1', 'pri-rtr-2'], '2027-01-16T00:00Z', '2027-01-16T03:00Z'),
    change('NET-102', 'Secondary network link 1 firmware', ['sec-link-1'], '2027-01-16T01:00Z', '2027-01-16T02:00Z'),
    change('NET-103', 'Storage node 2 OS patch', ['stor-2'], '2027-01-16T01:30Z', '2027-01-16T02:30Z'),
    change('NET-104', 'Move storage traffic off primary router 1', ['pri-rtr-1'], '2027-01-16T04:00Z', '2027-01-16T05:00Z'),
    change('NET-105', 'Secondary network link 2 cabling', ['sec-link-2'], '2027-01-16T04:30Z', '2027-01-16T05:30Z'),
  ];
  const { text, imported, res, statuses } = replay('two-networks-storage.csv', changes);

  test('the map names its source and imports cleanly', () => {
    assertSource(text, { incident: 'AWS, Amazon EBS event', date: '21 April 2011', url: 'https://aws.amazon.com/message/65648/' });
    assertCleanImport(imported, { cis: 7, groups: 4, services: 1 });
  });

  test('primary upgrade alone leaves storage on the secondary network through rollback', () => {
    const r = engine.analyze({ topology: imported.topology, changes: changes.slice(0, 1) });
    assert.equal(r.perChange['NET-101'].status, 'green');
    assert.deepEqual(r.perChange['NET-101'].lastPaths, [{
      services: ['Block storage volumes (one zone)'], moreServices: 0, items: ['sec-link-1', 'sec-link-2'], moreItems: 0,
      from: changes[0].start, to: t('2027-01-16T03:30Z'),
    }]);
  });

  test('motor-2: an isolated router or link fault still leaves a spare on the other network', () => {
    for (const id of ['pri-rtr-1', 'pri-rtr-2', 'sec-link-1', 'sec-link-2']) {
      const r = engine.analyze({ topology: imported.topology, changes: [{ ...changes[0], cis: [id] }] });
      assert.deepEqual(r.perChange['NET-101'].lastPaths, [], id);
    }
  });

  test('outage: the primary upgrade plus work on the secondary cut every path to storage', () => {
    assert.deepEqual(ids(res.collisions), ['NET-101+NET-102']);
    const outage = res.collisions[0];
    assert.deepEqual(outage.services.map((s) => s.id), ['volumes']);
    assert.equal(svc(outage, 'volumes').minutes, 90, '01:00 to 02:30, rollback time included');
    assert.deepEqual(svc(outage, 'volumes').cutSets, [['pri-rtr-1', 'pri-rtr-2', 'sec-link-1']]);
    assert.equal(outage.calendarFlags, true);
  });

  test('no redundancy left: moving traffic off router 1 while the secondary is degraded', () => {
    assert.deepEqual(ids(res.exposures), ['NET-104+NET-105']);
    assert.deepEqual(svc(res.exposures[0], 'volumes').singlePoints, ['pri-rtr-2']);
    assert.equal(svc(res.exposures[0], 'volumes').minutes, 60);
    assert.deepEqual(res.alone, [], 'no change is a planned outage');
  });

  test('per change: two red, two amber, and the overlapping storage patch stays safe', () => {
    assert.deepEqual(statuses, { 'NET-101': 'red', 'NET-102': 'red', 'NET-103': 'green', 'NET-104': 'amber', 'NET-105': 'amber' });
    assert.equal(res.naiveCount, 4);
    assert.ok(pairs(res).includes('NET-101+NET-103') && pairs(res).includes('NET-102+NET-103'), 'a calendar warns about NET-103');
    assertSafeAlone(imported, changes, changes.map((c) => c.key));
  });

  test('re-slot removes the outage by moving one of its changes', () => {
    assertReslotFixes(imported, changes, ['NET-101', 'NET-102']);
  });
});

describe('Pattern 2: one data centre, two power feeds plus generators (inspired by Cloudflare, November 2023)', () => {
  // Saturday morning. Feed A is under the utility's maintenance from 08:00 to 12:00.
  const changes = [
    change('PWR-1', 'Utility maintenance on feed A', ['feed-a'], '2027-01-16T08:00Z', '2027-01-16T12:00Z'),
    change('PWR-2', 'Generator load test', ['generators'], '2027-01-16T08:30Z', '2027-01-16T09:30Z'),
    change('PWR-3', 'Electrical work on feed B and the generators', ['feed-b', 'generators'], '2027-01-16T10:30Z', '2027-01-16T11:30Z'),
    change('PWR-4', 'Cooling unit 2 maintenance', ['cool-2'], '2027-01-16T09:00Z', '2027-01-16T10:00Z'),
  ];
  const { text, imported, res, statuses } = replay('two-feeds-power.csv', changes);

  test('the map names its source, keeps the hedge, and imports cleanly', () => {
    assertSource(text, { incident: 'Cloudflare control plane and analytics outage', date: '2 November 2023',
      url: 'https://blog.cloudflare.com/post-mortem-on-cloudflare-control-plane-and-analytics-outage/' });
    assert.match(text, /Cloudflare believes, the remaining feed/);
    assertCleanImport(imported, { cis: 9, groups: 4, services: 2 });
  });

  test('no redundancy left: feed A maintenance plus a generator test leave feed B as the only source', () => {
    assert.deepEqual(ids(res.exposures), ['PWR-1+PWR-2']);
    for (const id of ['control-plane', 'analytics']) {
      assert.deepEqual(svc(res.exposures[0], id).singlePoints, ['feed-b'], id);
      assert.equal(svc(res.exposures[0], id).minutes, 90, `${id}: 08:30 to 10:00`);
    }
  });

  test('the other feed and generator job alone leaves both services on feed A', () => {
    const solo = engine.analyze({ topology: imported.topology, changes: [changes[2]] });
    const paths = solo.perChange['PWR-3'].lastPaths;
    assert.equal(paths.length, 1);
    assert.deepEqual(paths[0].services.sort(), ['Analytics', 'Control plane (dashboard and API)']);
    for (const p of paths) assert.deepEqual(p.items, ['feed-a']);
  });

  test('outage: a second change on the other sources in the same window takes both services down', () => {
    assert.deepEqual(ids(res.collisions), ['PWR-1+PWR-3']);
    const outage = res.collisions[0];
    assert.deepEqual(outage.services.map((s) => s.id).sort(), ['analytics', 'control-plane']);
    for (const id of ['control-plane', 'analytics']) {
      assert.equal(svc(outage, id).minutes, 90, `${id}: 10:30 to 12:00`);
      assert.deepEqual(svc(outage, id).cutSets, [['feed-a', 'feed-b', 'generators']], id);
    }
    assert.equal(outage.calendarFlags, true);
    assert.deepEqual(res.alone, []);
  });

  test('per change: the cooling work overlaps the power work and stays safe', () => {
    assert.deepEqual(statuses, { 'PWR-1': 'red', 'PWR-2': 'amber', 'PWR-3': 'red', 'PWR-4': 'green' });
    assert.equal(res.naiveCount, 4);
    assert.ok(pairs(res).includes('PWR-1+PWR-4') && pairs(res).includes('PWR-2+PWR-4'), 'a calendar warns about PWR-4');
    assertSafeAlone(imported, changes, changes.map((c) => c.key));
  });

  test('re-slot removes the outage by moving one of its changes', () => {
    assertReslotFixes(imported, changes, ['PWR-1', 'PWR-3']);
  });
});

describe('Pattern 3: a network control plane in several locations (inspired by Google Cloud, June 2019)', () => {
  // Saturday afternoon, plus one announced downtime early on Sunday. 2 of the 4 clusters must run.
  const changes = [
    change('CTL-1', 'Routine maintenance in location A', ['ctl-a'], '2027-01-16T14:00Z', '2027-01-16T18:00Z'),
    change('CTL-2', 'Cluster automation update, locations B and C', ['ctl-b', 'ctl-c'], '2027-01-16T15:00Z', '2027-01-16T16:00Z'),
    change('CTL-3', 'Control plane upgrade in location D', ['ctl-d'], '2027-01-16T17:00Z', '2027-01-16T18:00Z'),
    change('CTL-4', 'Backbone link 1 firmware', ['wan-1'], '2027-01-16T15:30Z', '2027-01-16T16:30Z'),
    change('CTL-5', 'Storage front-end replacement (announced downtime)', ['store-fe-1', 'store-fe-2'], '2027-01-17T02:00Z', '2027-01-17T03:00Z'),
  ];
  const { text, imported, res, statuses } = replay('control-plane-clusters.csv', changes);

  test('the map names its source and imports cleanly', () => {
    assertSource(text, { incident: 'Google Cloud networking incident', date: '2 June 2019',
      url: 'https://status.cloud.google.com/incident/cloud-networking/19009' });
    assertCleanImport(imported, { cis: 8, groups: 3, services: 2 });
  });

  test('the B and C update alone leaves the required two clusters on each service', () => {
    const solo = engine.analyze({ topology: imported.topology, changes: [changes[1]] });
    const paths = solo.perChange['CTL-2'].lastPaths;
    assert.equal(paths.length, 1);
    assert.deepEqual(paths[0].services.sort(), ['Object storage in the region', 'Routing between locations']);
    for (const p of paths) assert.deepEqual(p.items, ['ctl-a', 'ctl-d']);
  });

  test('outage: maintenance in A plus an update in B and C leave 1 of 4 clusters, below the 2 needed', () => {
    assert.deepEqual(ids(res.collisions), ['CTL-1+CTL-2']);
    const outage = res.collisions[0];
    assert.deepEqual(outage.services.map((s) => s.id).sort(), ['object-storage', 'routing']);
    for (const id of ['routing', 'object-storage']) {
      assert.equal(svc(outage, id).minutes, 90, `${id}: 15:00 to 16:30`);
      assert.deepEqual(svc(outage, id).cutSets, [['ctl-a', 'ctl-b', 'ctl-c']], id);
    }
    assert.equal(outage.calendarFlags, true);
  });

  test('no redundancy left: maintenance in A plus an upgrade in D leave exactly 2 clusters', () => {
    assert.deepEqual(ids(res.exposures), ['CTL-1+CTL-3']);
    assert.deepEqual(svc(res.exposures[0], 'routing').singlePoints.sort(), ['ctl-b', 'ctl-c']);
    assert.equal(svc(res.exposures[0], 'routing').minutes, 90);
  });

  test('planned outage: one change that takes storage down by itself is approved as downtime, not a collision', () => {
    assert.deepEqual(ids(res.alone), ['CTL-5']);
    assert.deepEqual(res.alone[0].services.map((s) => s.id), ['object-storage']);
    assert.equal(svc(res.alone[0], 'object-storage').minutes, 90);
  });

  test('per change: the backbone firmware overlaps the outage and stays safe', () => {
    assert.deepEqual(statuses, { 'CTL-1': 'red', 'CTL-2': 'red', 'CTL-3': 'amber', 'CTL-4': 'green', 'CTL-5': 'planned' });
    assert.equal(res.naiveCount, 4);
    assert.ok(pairs(res).includes('CTL-1+CTL-4') && pairs(res).includes('CTL-2+CTL-4'), 'a calendar warns about CTL-4');
    assertSafeAlone(imported, changes, ['CTL-1', 'CTL-2', 'CTL-3', 'CTL-4']);
  });

  test('re-slot removes the outage by moving one of its changes', () => {
    assertReslotFixes(imported, changes, ['CTL-1', 'CTL-2']);
  });
});

describe('Pattern 4: two database nodes of one cluster (inspired by Bandwidth, November 2026)', () => {
  // Two teams, two tickets, one cluster. Each node can be worked on alone.
  const changes = [
    change('DB-1', 'Database node 1 maintenance', ['db-node-1'], '2027-01-16T01:00Z', '2027-01-16T02:30Z'),
    change('DB-2', 'Database node 2 maintenance', ['db-node-2'], '2027-01-16T02:00Z', '2027-01-16T03:00Z'),
    change('APP-3', 'Call routing server 1 patch', ['route-1'], '2027-01-16T02:00Z', '2027-01-16T02:45Z'),
  ];
  const { text, imported, res, statuses } = replay('two-database-nodes.csv', changes);

  test('the map names its source and imports cleanly', () => {
    assertSource(text, { incident: 'Bandwidth voice incident', date: '19 November 2026',
      url: 'https://www.bandwidth.com/support/en/articles/19021934-rfo-20261119-voice-jfk' });
    assertCleanImport(imported, { cis: 5, groups: 2, services: 2 });
  });

  test('each change is safe on its own, and neither ticket mentions the other node', () => {
    assertSafeAlone(imported, changes, ['DB-1', 'DB-2', 'APP-3']);
    assert.deepEqual(changes[0].cis.filter((id) => changes[1].cis.includes(id)), [], 'a same-item check has nothing to compare');
  });

  test('outage: the overlap leaves no node for new connections, so lookups and call routing stop', () => {
    assert.deepEqual(ids(res.collisions), ['DB-1+DB-2']);
    const outage = res.collisions[0];
    assert.deepEqual(outage.services.map((s) => s.id).sort(), ['call-routing', 'profile-lookup']);
    for (const id of ['call-routing', 'profile-lookup']) {
      assert.deepEqual(svc(outage, id).cutSets, [['db-node-1', 'db-node-2']], id);
      assert.equal(svc(outage, id).minutes, 60, '02:00 to 03:00: node 1 may still be rolling back until 03:00');
    }
  });

  test('per change: the patch at the same hour stays safe, although a service overlap check warns about it', () => {
    assert.deepEqual(statuses, { 'DB-1': 'red', 'DB-2': 'red', 'APP-3': 'green' });
    assert.ok(pairs(res).includes('APP-3+DB-1') || pairs(res).includes('DB-1+APP-3'));
  });

  test('re-slot removes the outage by moving one of its changes', () => {
    assertReslotFixes(imported, changes, ['DB-1', 'DB-2']);
  });
});
