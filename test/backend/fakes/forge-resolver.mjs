// Stub of @forge/resolver for the offline security harness.
export default class Resolver {
  constructor() { this.fns = {}; }
  define(name, fn) { this.fns[name] = fn; }
  getDefinitions() { return this.fns; }
}
