// In-memory stub of @forge/kvs for the offline security harness (TTL ignored).
const mem = new Map();
globalThis.__kvs = mem;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
// Model the limits the real KVS enforces, including for transactions and staged demo batches.
// https://developer.atlassian.com/platform/forge/limits-kvs-ce/
// https://developer.atlassian.com/platform/forge/storage-reference/kvs-batch/
function validate(items) {
  const keys = new Set(items.map((it) => it.key));
  if (!items.length || items.length > 25 || keys.size !== items.length) throw new Error('Invalid KVS operation count or duplicate keys');
  if (Buffer.byteLength(JSON.stringify(items)) > 4_000_000) throw new Error('KVS payload above 4 MB');
  for (const { key, value } of items) {
    if (!key || key.length > 500) throw new Error('Invalid KVS key length');
    if (value !== undefined && Buffer.byteLength(JSON.stringify(value)) > 240 * 1024) throw new Error('KVS value above 240 KiB');
  }
}
export const WhereConditions = { beginsWith: (p) => ({ beginsWith: p }) };
export const kvs = {
  async get(k) { return clone(mem.get(k)); },
  async set(k, v, opts = {}) {
    validate([{ key: k, value: v }]);
    if (opts.keyPolicy === 'FAIL_IF_EXISTS' && mem.has(k)) throw new Error('key exists');
    mem.set(k, clone(v));
  },
  async delete(k) { mem.delete(k); },
  async batchGet(items) {
    validate(items);
    return {
      successfulKeys: items.filter(({ key }) => mem.has(key)).map(({ key }) => ({ key, value: clone(mem.get(key)) })),
      failedKeys: items.filter(({ key }) => !mem.has(key)).map(({ key }) => ({ key, error: { code: 'NOT_FOUND' } })),
    };
  },
  async batchSet(items) {
    validate(items);
    for (const it of items) mem.set(it.key, clone(it.value));
    return { successfulKeys: items.map(({ key }) => ({ key })), failedKeys: [] };
  },
  async batchDelete(items) {
    validate(items);
    for (const it of items) mem.delete(it.key);
    return { successfulKeys: items.map(({ key }) => ({ key })), failedKeys: [] };
  },
  transact() {
    const ops = [];
    const tx = {
      set(k, v) { ops.push(['set', k, v]); return tx; },
      delete(k) { ops.push(['delete', k]); return tx; },
      check() { return tx; },
      async execute() {
        validate(ops.map(([, key, value]) => ({ key, value })));
        if (globalThis.__kvsTransactFails) throw new Error('TRANSACTION_FAILED');
        for (const [op, k, v] of ops) { if (op === 'set') mem.set(k, clone(v)); else mem.delete(k); }
      },
    };
    return tx;
  },
  query() {
    const q = { prefix: '', lim: 100, cur: 0 };
    const api = {
      where(_f, c) { q.prefix = c.beginsWith; return api; },
      limit(n) { q.lim = n; return api; },
      cursor(c) { q.cur = Number(c); return api; },
      async getMany() {
        const keys = [...mem.keys()].filter((k) => k.startsWith(q.prefix)).sort();
        const slice = keys.slice(q.cur, q.cur + q.lim);
        const next = q.cur + q.lim < keys.length ? String(q.cur + q.lim) : undefined;
        return { results: slice.map((k) => ({ key: k, value: clone(mem.get(k)) })), nextCursor: next };
      },
    };
    return api;
  },
};
