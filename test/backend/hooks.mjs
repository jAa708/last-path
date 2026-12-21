// Module resolution hook for the backend checks: @forge/* imports load the in-memory fakes in ./fakes, so the real
// backend code runs offline against a fake Jira (projects, permissions, issue security) and a fake KVS.
const FAKES = {
  '@forge/api': './fakes/forge-api.mjs',
  '@forge/kvs': './fakes/forge-kvs.mjs',
  '@forge/resolver': './fakes/forge-resolver.mjs',
};
export async function resolve(specifier, context, nextResolve) {
  if (FAKES[specifier]) return { url: new URL(FAKES[specifier], import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
