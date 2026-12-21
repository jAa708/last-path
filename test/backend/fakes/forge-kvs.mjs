// In-memory stub of @forge/kvs for the offline security harness (TTL ignored).
const mem = new Map();
globalThis.__kvs = mem;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
export const WhereConditions = { beginsWith: (p) => ({ beginsWith: p }) };
export const kvs = {
  async get(k) { return clone(mem.get(k)); },
  async set(k, v, opts = {}) {
    if (opts.keyPolicy === 'FAIL_IF_EXISTS' && mem.has(k)) throw new Error('key exists');
    mem.set(k, clone(v));
  },
  async delete(k) { mem.delete(k); },
  async batchSet(items) { for (const it of items) mem.set(it.key, clone(it.value)); return { successfulKeys: items.map((i) => i.key), failedKeys: [] }; },
  async batchDelete(items) { for (const it of items) mem.delete(it.key); return { successfulKeys: items.map((i) => i.key), failedKeys: [] }; },
  transact() {
    const ops = [];
    const tx = {
      set(k, v) { ops.push(['set', k, v]); return tx; },
      delete(k) { ops.push(['delete', k]); return tx; },
      check() { return tx; },
      async execute() {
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
