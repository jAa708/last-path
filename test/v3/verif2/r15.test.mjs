import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { handlers, site } from '../site.mjs';

site('The existing stale-sidebar test detects a resolver that discards every save', async (t) => {
  const originalTest = new URL('../verif/blind_read/writes.test.mjs', import.meta.url);
  originalTest.search = 'regression-probe';
  const fixture = new URL('../site.mjs', import.meta.url);
  const registrationKey = 'last-path-regression-capture-f3';
  let originalCase;
  globalThis[Symbol.for(registrationKey)] = (name, run) => {
    if (name.startsWith('F3 ')) originalCase = run;
  };
  const proxy = `export * from ${JSON.stringify(fixture.href)};
    export const site = globalThis[Symbol.for(${JSON.stringify(registrationKey)})];`;
  const proxyUrl = 'data:text/javascript,' + encodeURIComponent(proxy);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === originalTest.href && specifier === '../../site.mjs') {
        return { url: proxyUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    await import(originalTest.href);
  } finally {
    hook.deregister();
    delete globalThis[Symbol.for(registrationKey)];
  }
  assert.equal(typeof originalCase, 'function');

  t.mock.method(handlers.uiHandler, 'saveChange', async () => ({
    ok: true, data: { committed: false, jiraError: 'Synthetic refusal without a re-check' },
  }));
  await assert.rejects(originalCase, { code: 'ERR_ASSERTION' },
    'F3 passed with a save that never ran and no local refresh');
});
