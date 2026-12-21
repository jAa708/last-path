import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesConfirmedMoves } from '../../src/backend/confirmedMoves.js';
import { range } from '../../src/backend/time.js';

const zone = 'America/Bogota';
function move(key, start, end, tz = zone) {
  return { key, to: { start, end }, toLabel: range(start, end, tz) };
}
const web = move('ITC-5', Date.UTC(2026, 11, 26, 7, 30), Date.UTC(2026, 11, 26, 8, 30));
const sso = move('ITC-3', Date.UTC(2026, 11, 26, 5), Date.UTC(2026, 11, 26, 5, 40));
const line = (m) => `${m.key} → ${m.toLabel}`;

test('the card can repeat the proposed destinations or just their dated local starts', () => {
  assert.equal(web.toLabel, 'Sat, Dec 26, 02:30 – 03:30 UTC-05:00');
  for (const input of [
    line(web), 'ITC-5 → Sat, Dec 26, 02:30 – 03:30', 'itc‑5: SAT DeC 26 02:30',
    'ITC-5 -> Saturday, December 26, 02:30—03:30', 'ITC-5 to Dec 26, 02:30',
    'ITC-5 @ Sat Dec 26 at 02:30', 'ITC-5 · Sat Dec 26 · 02:30',
    'ITC-5 = 2026-12-26 02:30', 'ITC-5 2026-12-26T02:30', 'ITC-5 - Sat Dec 26 02:30 UTC-05:00',
  ]) assert.ok(matchesConfirmedMoves(input, [web], zone), input);
  assert.ok(matchesConfirmedMoves(line(web), [web])); // in-flight plan from the prior release
  assert.ok(matchesConfirmedMoves('ITC-5 → Sat, Dec 26, 02:30', [web]));
});

test('all still requires every selected key with its own time, in any order', () => {
  assert.ok(matchesConfirmedMoves(`- ${line(web)}\n- ${line(sso)}`, [web, sso], zone));
  for (const sep of [';', ', ', '\r\n', ' | ', ' • ']) {
    assert.ok(matchesConfirmedMoves(`ALL: ${line(sso)}${sep}${line(web)}`, [web, sso], zone));
  }
  for (const input of [
    'all', line(web), `${line(web)}, ${line(web)}`, `${line(web)}, ITC-3`,
    'ITC-5 Sat Dec 26 00:00, ITC-3 Sat Dec 26 02:30',
    'ITC-5 ITC-3 Sat Dec 26 02:30 Sat Dec 26 00:00',
    `${line(web)}; ${line(sso)}; ITC-1 Dec 26 03:00`,
  ]) assert.equal(matchesConfirmedMoves(input, [web, sso], zone), false, input);
});

test('reject missing, contradictory and ambiguous card details before applying anything', () => {
  for (const input of [
    null, undefined, [line(web)], {}, '', '  ', 'ITC-5', 'ITC-5 02:30', 'ITC-5 Sat 02:30',
    'ITC-5 Sun, Dec 27, 02:00 – 03:00', 'ITC-5 Sun, Dec 26, 02:30', 'ITC-5 Dec 27 02:30',
    'ITC-5 2027-12-26 02:30', 'ITC-5 Dec 26 07:30', 'ITC-5 Sat Dec 26 02:31',
    'ITC-5 Sat Dec 26 02:30 – 04:30', 'ITC-5 Dec 26 02:30 UTC+05:00',
    'ITC-50 Dec 26 02:30', 'XITC-5 Dec 26 02:30', 'ITC-5 Sun Dec 27 02:00 → Sat Dec 26 02:30',
    `${line(web)} or Sunday at 02:00`, `${line(web)}, ${line(sso)}`,
  ]) assert.equal(matchesConfirmedMoves(input, [web], zone), false, String(input));
});

test('a year boundary uses the site date, including the end date if supplied', () => {
  const late = move('TO-1', Date.UTC(2027, 0, 1, 4, 30), Date.UTC(2027, 0, 1, 6));
  assert.ok(matchesConfirmedMoves(line(late), [late], zone));
  assert.ok(matchesConfirmedMoves('TO-1 2026-12-31 23:30', [late], zone));
  assert.equal(matchesConfirmedMoves('TO-1 2027-01-01 23:30', [late], zone), false);
  assert.equal(matchesConfirmedMoves('TO-1 Dec 31 23:30 – Jan 2 01:00', [late], zone), false);
});

test('a daylight-saving transition checks both printed offsets', () => {
  const tz = 'America/New_York';
  const spring = move('OPS-1', Date.UTC(2027, 2, 14, 6, 30), Date.UTC(2027, 2, 14, 7, 30), tz);
  assert.ok(matchesConfirmedMoves(line(spring), [spring], tz));
  for (const replace of [['UTC-05:00', 'UTC-04:00'], ['UTC-04:00', 'UTC-05:00']]) {
    assert.equal(matchesConfirmedMoves(line(spring).replace(...replace), [spring], tz), false);
  }
});
