import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { stamp } from '../../scripts/build-path-view.mjs';
import { blames, explain, findingAt, firstMoment, gatesAt, moments, nodeUp, servicesToShow, statusAt, strip } from '../../path-view/model.js';

const farm = { id: 'web', name: 'Web farm', k: 2, lanes: ['w1', 'w2', 'w3', 'w4'].map((id) => ({ name: id, node: id })) };
const data = { id: 'db', name: 'Database', k: 1, lanes: [{ name: 'd1 + s1', node: { all: ['d1', 's1'] } }, { name: 'd2 + s2', node: { all: ['d2', 's2'] } }] };
const shop = { id: 'shop', name: 'Shop', users: 10, gates: [farm, data] };
const report = { id: 'rep', name: 'Reports', users: 1, gates: [{ id: 'ci:x', name: 'x', k: 1, single: true, lanes: [{ name: 'x', node: 'x' }] }] };
const job = (key, items, start, until, more) => ({ key, items, start, end: until, until, summary: key, ...more });
const night = { id: 'n', name: 'Night', start: 0, end: 100 };

test('nested paths follow the engine rules', () => {
  assert.equal(nodeUp({ k: 2, of: ['a', { all: ['b', 'c'] }, 'd'] }, new Set(['c'])), true);
  assert.equal(nodeUp({ k: 2, of: ['a', { all: ['b', 'c'] }, 'd'] }, new Set(['c', 'd'])), false);
});

test('lanes close for the whole booking and its rollback, and only then', () => {
  const s = { changes: [job('A-1', ['w1'], 10, 30), job('A-2', ['s1'], 30, 40)], findings: [] };
  const state = (t) => gatesAt(shop, s, t).map((g) => [g.state, g.open]);
  assert.deepEqual(state(9), [['free', 4], ['free', 2]]);
  assert.deepEqual(state(10), [['free', 3], ['free', 2]]);
  assert.deepEqual(state(29), [['free', 3], ['free', 2]]);
  assert.deepEqual(state(30), [['free', 4], ['last', 1]]);
  assert.deepEqual(strip(shop, s, night).map((p) => [p.status, p.start, p.end]), [['double', 0, 30], ['single', 30, 40], ['double', 40, 100]]);
  assert.match(explain(shop, s, 35).text, /No spare for now: d2 \+ s2 carries it while A-2 finishes\./);
});

test('the engine decides, the lanes explain: outage, last path, unfixed booking and planned downtime', () => {
  const cut = { changes: [job('A-10', ['w1'], 0, 50), job('A-9', ['w2', 'w3'], 0, 50), job('A-3', ['d1'], 0, 50)],
    findings: [{ service: 'shop', kind: 'down', start: 0, end: 50, changes: [['A-10', 'A-9']] }] };
  assert.deepEqual([explain(shop, cut, 5).title, explain(shop, cut, 5).text],
    ['Shop would be down', 'Web farm needs 2 of 4 and only w4 is left. Taken down by A-9 and A-10.']);
  const [web, db] = gatesAt(shop, cut, 5);
  const finding = findingAt(cut, 'shop', 5);
  assert.deepEqual([web.state, db.state, blames(web, finding), blames(db, finding)], ['cut', 'last', true, false]);

  const spare = { changes: [job('A-1', ['w1'], 0, 50), job('A-2', ['w2'], 0, 50), job('A-3', ['d1'], 0, 50)],
    findings: [{ service: 'shop', kind: 'spare', start: 0, end: 50, changes: [['A-1', 'A-2']] }] };
  assert.equal(explain(shop, spare, 5).text, 'A-1 and A-2 used up the spare. If w3 or w4 fails now, the service goes down.');

  const unfixed = { changes: [job('A-1', ['d1'], 0, 100, { soft: 'unfixed', minutes: 40 }), job('A-2', ['d2'], 0, 100, { soft: 'unfixed', minutes: 40 })],
    findings: [{ service: 'shop', kind: 'maybe', start: 0, end: 100, changes: [['A-1', 'A-2']] }] };
  assert.deepEqual(gatesAt(shop, unfixed, 5)[1].lanes.map((l) => l.state), ['may', 'may']);
  assert.deepEqual([explain(shop, unfixed, 5).title, explain(shop, unfixed, 5).text], ['Shop can go down',
    'A-1 and A-2 are booked for hours but need only 40 minutes each. If they land together, nothing is left in Database. Exact times fix it.']);

  const alone = { changes: [job('A-1', ['x'], 0, 50)], findings: [{ service: 'rep', kind: 'planned', start: 0, end: 50, changes: [['A-1']] }] };
  assert.equal(explain(report, alone, 5).text, 'A-1 takes x down, and there is no second one. Approve it as downtime.');
  assert.equal(statusAt(report, { changes: [], findings: [] }, 5), 'single');
  assert.match(explain(report, { changes: [], findings: [] }, 5).text, /never has a spare for x/);
});

test('moments run through the night in order and open on the outage that explains itself best', () => {
  const view = { services: [shop, report] };
  const f = (service, kind, start, end, ...keys) => ({ service, kind, start, end, changes: [keys] });
  const s = { changes: [], findings: [f('rep', 'planned', 5, 9, 'A-1'), f('shop', 'down', 60, 80, 'A-2', 'A-3', 'A-4'), f('shop', 'down', 20, 40, 'A-5', 'A-6'), f('shop', 'spare', 55, 60, 'A-2', 'A-3'), f('gone', 'down', 1, 2, 'A-7')] };
  assert.deepEqual(moments(view, s, night).map((m) => [m.kind, m.at]), [['planned', 5], ['down', 20], ['spare', 55], ['down', 60]]);
  assert.equal(firstMoment(view, s, night).at, 60);
  assert.equal(firstMoment(view, { changes: [], findings: [] }, night), null);
  // A finding that began before the window opens is met at the start of the window.
  assert.equal(moments(view, s, { start: 30, end: 100 })[0].at, 30);
});

test('the night leads with the services at risk and never hides the one being read', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ ...shop, id: `s${i}`, name: `S${i}` }));
  const f = (service, start, end) => ({ service, kind: 'down', start, end, changes: [['A-1']] });
  const view = { services: many, scenarios: { now: { changes: [], findings: [f('s4', 10, 20), f('s9', 200, 210)] } } };
  const ids = (...args) => servicesToShow(view, night, ...args).map((s) => s.id);
  assert.deepEqual(ids('s4'), ['s4']);
  assert.deepEqual(ids('s20'), ['s4', 's20']);
  assert.equal(ids('s4', true).length, 30);
  assert.equal(servicesToShow(view, { start: 300, end: 400 }, 's20').length, 9);
});

test('the deployed bundle matches its sources, and the page needs no inline code', () => {
  const read = (f) => readFileSync(new URL(`../../static/path-view/${f}`, import.meta.url), 'utf8');
  assert.ok(read('app.js').startsWith(`/* path-view sources ${stamp()} */`), 'Run npm run build:path-view');
  assert.doesNotMatch(read('index.html'), /<script>|<style|style=|onclick=/);
  // It only talks to Jira through the Forge bridge.
  const main = readFileSync(new URL('../../path-view/main.js', import.meta.url), 'utf8');
  assert.ok(!/\bfetch\(|XMLHttpRequest|innerHTML|https:/.test(main));
});
