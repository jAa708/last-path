import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { api } from '../v3/site.mjs';
import demo from '../../src/engine/demo.js';

// Projected from material/assets_fixtures/*_app_200.json. Keep the actual
// values, IDs, type/attribute metadata, reference objects and page flags.
// Drop avatars, timestamps outside attributes, URLs and unused metadata.
// The corresponding user captures have the same types and AQL values.
export const recorded = JSON.parse(readFileSync(new URL('./assets-recorded.json', import.meta.url)));
export const selection = { schemaId: '7', typeId: '53', minimum: '258', users: '260',
  costPerHour: '261', offHoursCostPerHour: '262', excluded: [] };

export const attr = (id, ...values) => ({ objectTypeAttributeId: String(id), objectAttributeValues: values.map((v) =>
  typeof v === 'object' ? { referencedType: true, referencedObject: v } : { value: String(v), referencedType: false }) });

export function riverside() {
  const { cis, groups, services } = demo.topology();
  const captures = [recorded.aqlServices2, recorded.aqlGroup1, recorded.aqlCis2].flatMap((x) => x.values);
  const known = new Map();
  for (const obj of captures) {
    known.set(obj.label, obj.id);
    for (const a of obj.attributes) for (const { referencedObject: r } of a.objectAttributeValues) if (r) known.set(r.label, r.id);
  }
  const taken = new Set(known.values());
  const refs = new Map();
  let next = 1;
  for (const [i, rows] of [cis, groups, services].entries()) {
    for (const row of rows) {
      while (taken.has(String(next))) next++;
      const id = known.get(row.name) || String(next++);
      refs.set(row.id, { id, objectKey: 'RSM-' + id, label: row.name, objectType: recorded.types[i] });
    }
  }
  const ref = (s) => refs.get(s.slice(s.indexOf(':') + 1));
  const depends = new Map();
  const data = [];
  for (const s of services) {
    const attrs = [attr(260, s.users), attr(261, s.costPerHour)];
    if (s.offHoursCostPerHour != null) attrs.push(attr(262, s.offHoursCostPerHour));
    for (const [kind, id] of [['grp:', 263], ['ci:', 264]]) {
      const list = s.structure.all.filter((v) => v.startsWith(kind)).map(ref);
      if (list.length) attrs.push(attr(id, ...list));
    }
    data.push({ ...refs.get(s.id), attributes: attrs });
  }
  for (const g of groups) {
    const members = g.of.map((member) => {
      if (!member.all) return ref(member);
      const [server, array] = member.all.map(ref);
      depends.set(server.id, array);
      return server;
    });
    data.push({ ...refs.get(g.id), attributes: [attr(258, g.k), attr(259, ...members)] });
  }
  for (const c of cis) {
    const ci = refs.get(c.id);
    // Complete the unrecorded items with the same text fields as the
    // captured pay-db-1 and san-a. The two captured rows still win below.
    const attributes = [attr(255, c.type), attr(256, c.dc)];
    if (depends.has(ci.id)) attributes.push(attr(257, depends.get(ci.id)));
    data.push({ ...ci, attributes });
  }
  // Prefer the recorded service, group and CI payloads wherever available.
  const rows = data.map((v) => captures.find((c) => c.id === v.id) || v);
  // After this recording, the live demo schema's off-hours rates were aligned with demo.js
  // (Reporting went from 300 to 600 per hour). Apply the same edit to the recorded payload.
  const offHours = new Map(services.map((s) => [s.name, s.offHoursCostPerHour]));
  for (const row of rows) {
    if (!captures.includes(row) || !offHours.has(row.label)) continue;
    for (const a of row.attributes) {
      if (String(a.objectTypeAttributeId) === '262') a.objectAttributeValues = a.objectAttributeValues.map((v) => ({ ...v, value: String(offHours.get(row.label)), displayValue: String(offHours.get(row.label)) }));
    }
  }
  assert.equal(new Set(rows.map((v) => v.id)).size, 72);
  return structuredClone(rows);
}

export function fakeAssets(t) {
  const state = { rows: riverside(), calls: [], page: 7, types: structuredClone(recorded.types),
    attrs: structuredClone({ 51: recorded.attrsCi, 52: recorded.attrsGroup, 53: recorded.attrsService }) };
  const reply = (data, status = 200) => ({ status, ok: status === 200, text: async () => JSON.stringify(data) });
  for (const who of ['asUser', 'asApp']) {
    const jira = api[who]();
    t.mock.method(api, who, () => ({ async requestJira(path, opts = {}) {
      if (!path.includes('/assets/')) return jira.requestJira(path, opts);
      const { pathname, searchParams } = new URL(path, 'https://jira.invalid');
      const ql = opts.body && JSON.parse(opts.body).qlQuery;
      state.calls.push({ path, who, ql, method: opts.method || 'GET' });
      if (state.status) return reply({ errorMessages: ['PRIVATE'] }, state.status);
      if (pathname === '/rest/servicedeskapi/assets/workspace') return reply({ values: recorded.workspace });
      const prefix = '/jsm/assets/workspace/' + recorded.workspace[0].workspaceId + '/v1/';
      if (pathname === prefix + 'objectschema/list') return reply(recorded.schemaList);
      if (pathname === prefix + 'objectschema/7/objecttypes/flat') return reply(state.types);
      const found = pathname.match(/\/objecttype\/(\d+)\/attributes$/);
      if (found) return reply(state.attrs[found[1]]);
      if (pathname !== prefix + 'object/aql' || opts.method !== 'POST' || !ql.startsWith('objectSchemaId = 7 AND (') ||
          searchParams.get('includeAttributes') !== 'true') return reply({}, 400);
      const startAt = Number(searchParams.get('startAt'));
      const maxResults = Math.min(Number(searchParams.get('maxResults')), state.page);
      const ids = ql.match(/objectId IN \(([\d,]+)\)/)?.[1]?.split(',');
      const rows = state.rows.filter((obj) => ids ? ids.includes(obj.id)
        : obj.objectType.id === '53' && (!state.service || obj.label === state.service));
      const values = rows.slice(startAt, startAt + maxResults);
      const last = startAt + values.length === rows.length;
      const data = { values, startAt, maxResults, total: rows.length, isLast: last, last, hasMoreResults: false };
      return reply(state.onPage ? await state.onPage(data, ql) : data);
    } }));
  }
  return state;
}
