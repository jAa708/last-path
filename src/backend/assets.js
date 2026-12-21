// Read-only Assets client. Only AQL uses POST. Never pass raw response
// bodies to a resolver, logs or storage: they can include unrelated fields.
import api, { route } from '@forge/api';
import { send } from './jira.js';
import { buildMap, MAX_OBJECTS, tooMany } from './assetsMap.js';

const PAGE = 25;
const id = (value) => {
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value))) {
    throw new Error('Assets needs a valid schema, object type and attribute selection. Open the settings again.');
  }
  return String(value);
};
const incomplete = () => new Error('Assets returned an incomplete or inconsistent page. Read again.');
const late = () => new Error('The Assets read timed out. Narrow the service query or try again.');
const messages = {
  400: 'Check the AQL and the selected schema.',
  401: 'Authorize Last Path to read Assets.',
  403: 'Check Assets permissions for the workspace and schema.',
  404: 'Check that Assets is available and the schema and object types still exist.',
  429: 'Assets reached its rate limit. Try again later.',
};

export function configuration(input = {}) {
  const schemaId = id(input.schemaId);
  const aql = String(input.aql || '').trim();
  if (aql.length > 2000 || /\border\s+by\b/i.test(aql)) throw new Error('Enter an AQL filter of up to 2,000 characters without ORDER BY.');
  if (!aql && !input.typeId) throw new Error('Choose the business service type or enter an AQL filter.');
  if (input.excluded != null && !Array.isArray(input.excluded)) throw new Error('Check the Assets reference selection.');
  const config = { schemaId, typeId: aql ? '' : id(input.typeId), aql };
  for (const field of ['minimum', 'users', 'costPerHour', 'offHoursCostPerHour']) config[field] = input[field] ? id(input[field]) : '';
  config.excluded = [...new Set((input.excluded || []).map(id))].sort();
  return config;
}

export function assetsReader({ scheduled = false, deadline = Date.now() + 14000 } = {}) {
  const client = scheduled ? api.asApp() : api.asUser();
  async function read(path, qlQuery) {
    if (Date.now() + 250 >= deadline) throw late();
    try {
      const options = qlQuery ? { method: 'POST', body: JSON.stringify({ qlQuery }) } : {};
      return await send(client, path, options, deadline, 200);
    } catch (e) {
      if (e.status) throw new Error(`Assets answered ${e.status}. ${messages[e.status] || 'Try again later.'}`);
      if (e.deferred || e.ambiguous) throw late();
      throw new Error('Assets could not be reached. Check the connection and try again.');
    }
  }
  let ws;
  async function workspace() {
    if (!ws) {
      const response = await read(route`/rest/servicedeskapi/assets/workspace`);
      ws = response?.values?.[0]?.workspaceId;
      if (!ws) throw new Error('No Assets workspace was found. Check Jira Service Management and Assets access.');
    }
    return ws;
  }

  // The recorded page has hasMoreResults=false while isLast=false and
  // total=72. Use the actual offset, total and last flag, never that hint.
  async function pages(fetch, collect, checkTotal) {
    let startAt = 0;
    let total;
    do {
      const page = await fetch(startAt);
      if (!Array.isArray(page?.values) || page.startAt !== startAt || !Number.isSafeInteger(page.total)
        || (total != null && total !== page.total)) throw incomplete();
      total = page.total;
      checkTotal?.(total, page.values[0]?.objectKey);
      startAt += page.values.length;
      if (startAt > total || (startAt < total && !page.values.length)
        || [page.isLast, page.last].some((flag) => flag != null && flag !== (startAt === total))) throw incomplete();
      for (const value of page.values) collect(value);
    } while (startAt < total);
  }

  async function schemas() {
    await workspace();
    const list = [];
    await pages((start) => read(start
      ? route`/jsm/assets/workspace/${ws}/v1/objectschema/list?startAt=${start}&maxResults=${PAGE}`
      : route`/jsm/assets/workspace/${ws}/v1/objectschema/list`),
    (x) => list.push({ id: id(x.id), name: x.displayName || x.name }));
    if (!list.length) throw new Error('No Assets schemas are visible. Check your Assets permissions.');
    return { schemas: list };
  }

  async function options(schema) {
    const schemaId = id(schema);
    await workspace();
    const raw = await read(route`/jsm/assets/workspace/${ws}/v1/objectschema/${schemaId}/objecttypes/flat`);
    if (!Array.isArray(raw)) throw incomplete();
    const types = raw.map((t) => ({ id: id(t.id), name: t.name }));
    const numbers = [];
    const references = [];
    // Bound parallel calls as well as the wall clock. Attributes on a
    // parent can appear on several types with the same attribute id.
    for (let offset = 0; offset < types.length; offset += 4) {
      const chunk = types.slice(offset, offset + 4);
      const replies = await Promise.all(chunk.map((type) => read(route`/jsm/assets/workspace/${ws}/v1/objecttype/${type.id}/attributes`)));
      for (const [i, rows] of replies.entries()) {
        if (!Array.isArray(rows)) throw incomplete();
        for (const attr of rows) {
          const item = { id: id(attr.id), name: attr.name, typeId: chunk[i].id, typeName: chunk[i].name };
          if (attr.type === 1) {
            const targetSchema = attr.referenceObjectType?.objectSchemaId;
            if (targetSchema == null || String(targetSchema) === schemaId) references.push(item);
          } else if (!attr.system && attr.type === 0 && /^(integer|float|double|number|decimal)$/i.test(attr.defaultType?.name)) {
            numbers.push(item);
          }
        }
      }
    }
    return { types, numbers, references };
  }

  async function map(input) {
    const config = configuration(input);
    const { schemaId, aql, typeId } = config;
    const schema = (await schemas()).schemas.find((s) => s.id === schemaId);
    if (!schema) throw new Error('The selected Assets schema is no longer visible. Check its permissions.');
    const catalog = await options(schemaId);
    const type = catalog.types.find((t) => t.id === typeId);
    if (!aql && !type) throw new Error('The Assets business service type was not found. Choose it again.');
    for (const field of ['minimum', 'users', 'costPerHour', 'offHoursCostPerHour']) {
      if (config[field] && !catalog.numbers.some((n) => n.id === config[field] && (!typeId || field === 'minimum' || n.typeId === typeId))) {
        throw new Error(`Assets number attribute ${config[field]} is missing. Check the field selection.`);
      }
    }
    const excluded = new Set(config.excluded);
    const references = new Set(catalog.references.map((r) => r.id));
    if (config.excluded.some((key) => !references.has(key))) {
      throw new Error('An excluded Assets reference is no longer available. Check the reference selection.');
    }
    const nodes = new Map();
    const wanted = new Map();
    const warnings = [];
    function collect(obj, service) {
      const key = obj.objectKey;
      const objectId = id(obj.id);
      const objectType = id(obj.objectType?.id);
      if (!key || !Array.isArray(obj.attributes) || nodes.has(objectId) || String(obj.objectType.objectSchemaId) !== schemaId ||
        (service && type && type.id !== objectType) || (!service && wanted.get(objectId) !== key)) {
        throw new Error(`Assets returned an incomplete or unexpected object (${key || objectId}). Read again.`);
      }
      const name = String(obj.label || '').trim();
      const attrs = new Map();
      for (const a of obj.attributes) {
        const attrId = String(a?.objectTypeAttributeId || '');
        if (!attrId || attrs.has(attrId) || !Array.isArray(a.objectAttributeValues)) {
          throw new Error(`Assets object ${key} has incomplete or repeated attributes. Read again.`);
        }
        attrs.set(attrId, a.objectAttributeValues);
      }
      const number = (field) => {
        const selected = config[field];
        if (!selected) return undefined;
        const values = attrs.get(selected);
        if (!values?.length || (values.length === 1 && (values[0].value == null || values[0].value === ''))) {
          if (field !== 'minimum' || catalog.numbers.some((a) => a.id === selected && a.typeId === objectType)) {
            const fallback = field === 'minimum' ? 'treated as an item' : field === 'offHoursCostPerHour' ? 'regular cost used' : '0 used';
            warnings.push(`Assets object ${key} has no value for attribute ${selected} (${fallback}).`);
          }
          return undefined;
        }
        const raw = values[0].value;
        const n = Number(raw);
        if (values.length !== 1 || !['string', 'number'].includes(typeof raw) || !String(raw).trim() || !Number.isFinite(n) || n < 0) {
          throw new Error(`Assets object ${key} needs one non-negative number for attribute ${selected}.`);
        }
        return n;
      };
      const refs = [];
      for (const [attrId, values] of attrs) {
        if (excluded.has(attrId)) continue;
        for (const value of values) {
          const ref = value.referencedObject;
          // A user, status or other non-object attribute is not a path.
          if (!ref && !references.has(attrId)) continue;
          const foreign = ref?.objectType?.objectSchemaId;
          if (foreign != null && String(foreign) !== schemaId) continue;
          if (!ref?.objectKey || !ref.id || (foreign == null && !catalog.types.some((t) => t.id === String(ref.objectType?.id)))) {
            throw new Error(`Assets object ${key} has an incomplete reference in attribute ${attrId}.`);
          }
          const child = id(ref.id);
          if ((wanted.has(child) && wanted.get(child) !== ref.objectKey) ||
              (nodes.has(child) && nodes.get(child).key !== ref.objectKey)) throw incomplete();
          wanted.set(child, ref.objectKey);
          refs.push(ref.objectKey);
          if (wanted.size > MAX_OBJECTS) throw tooMany(ref.objectKey);
        }
      }
      nodes.set(objectId, { key, name, typeName: obj.objectType.name, refs, service,
        ...(service ? { users: number('users'), costPerHour: number('costPerHour'), offHoursCostPerHour: number('offHoursCostPerHour') }
          : { minimum: number('minimum') }) });
    }

    const query = (predicate, service) => {
      const initialCount = nodes.size;
      const ql = `objectSchemaId = ${schemaId} AND (${predicate})`;
      return pages((start) => read(route`/jsm/assets/workspace/${ws}/v1/object/aql?startAt=${start}&maxResults=${PAGE}&includeAttributes=true`, ql),
        (obj) => collect(obj, service), (total, key) => {
          if (initialCount + total > MAX_OBJECTS) throw tooMany(key || schema.name);
        });
    };
    // Only fetch objects reachable from the service set. Group outstanding
    // ids in a single numeric AQL filter per level, then page its results.
    await query(aql || `objectType = ${JSON.stringify(type.name)}`, true);
    for (;;) {
      const pending = [...wanted.keys()].filter((key) => !nodes.has(key));
      if (!pending.length) break;
      if (nodes.size + pending.length > MAX_OBJECTS) throw tooMany(wanted.get(pending.at(-1)));
      await query(`objectId IN (${pending.join(',')})`, false);
      const missing = pending.find((key) => !nodes.has(key));
      if (missing) throw new Error(`Assets could not read referenced object ${wanted.get(missing)}. Check its permissions.`);
    }
    const built = buildMap([...nodes.values()]);
    return { topology: built.topology, warnings: [...built.warnings, ...warnings.sort()], config, schemaName: schema.name };
  }
  return { schemas, options, map };
}
