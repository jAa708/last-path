import { events, invoke, router, view } from '@forge/bridge';

// On a busy computer the Jira page can take too long to pass a call on. Asking twice for something that only reads is
// harmless. A write may already have arrived, so the reader checks before pressing the button again.
const READS = new Set(['board', 'setup', 'issueView', 'windowsGet', 'businessHoursGet', 'mapDrafts', 'mapDraftOpen', 'mapHealth',
  'lookBackStatus', 'assetsSchemas', 'assetsOptions', 'sourceOptions', 'projects', 'cabTypes', 'cabDestination', 'safeStarts', 'whatIf']);
// These store something of their own (the last look back, a proposed plan, the synced schedule), and asking again only
// replaces it with the same answer. None of them edits Jira or the settings.
const REPEATABLE = new Set(['lookBack', 'propose', 'syncNow', 'sourcePreview', 'importPreview', 'assetsPreview', 'sampleCsv']);
export async function deliver(send, repeatable) {
  const lost = (e) => /\bACK\b/.test(e?.message || '');
  try { return await send(); }
  catch (e) {
    if (!lost(e)) throw e;
    if (!repeatable) throw new Error('Jira took too long to answer. Reload this page to see whether it was saved before trying again.');
  }
  try { return await send(); }
  catch (e) { throw lost(e) ? new Error('Jira took too long to answer. Try again in a moment.') : e; }
}

// Calls a resolver and unwraps { ok, data, error }.
export async function call(name, payload = {}) {
  const res = await deliver(() => invoke(name, payload), READS.has(name) || REPEATABLE.has(name));
  if (!res || !res.ok) throw new Error((res && res.error) || 'Something went wrong');
  return res.data;
}

// The path view runs in its own frame. Tell it what to show; it reads its data itself. A failed message only means
// the reader uses the controls inside the view.
export const tellPathView = (what, payload) => { events.emit(`last-path:${what}`, payload).catch(() => {}); };

// The frame loads independently. The board can unmount before events.on resolves.
export function onPathViewReady(handler) {
  let active = true;
  const subscription = events.on('last-path:ready', () => { if (active) handler(); }).catch(() => null);
  return () => {
    active = false;
    subscription.then((s) => s?.unsubscribe()).catch(() => {});
  };
}

const APP_ID = 'beab026c-3b77-4029-bd1b-0fed859c32bd';

// Links between the app's pages. The environment id comes from this extension's context; the app id is fixed.
export async function appLinks() {
  try {
    const ctx = await view.getContext();
    const env = ctx.environmentId || (String(ctx.localId || '').match(/extension\/[^/]+\/([^/]+)\//) || [])[1];
    if (!env) return { board: null, setup: null };
    return { board: `/jira/apps/${APP_ID}/${env}`, setup: `/jira/settings/apps/${APP_ID}/${env}` };
  } catch (e) {
    return { board: null, setup: null };
  }
}

export const MODULES = { board: 'last-path-board', setup: 'last-path-setup' };

export const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
export const SETUP_PATH = 'Jira settings (gear icon) > Marketplace apps > Last Path setup, in the left menu';

// The module key works without an environment ID. Keep the button usable if Jira refuses the route.
export async function goTo(moduleKey, showError) {
  showError(null);
  try {
    await router.navigate({ target: 'module', moduleKey });
  } catch {
    const path = moduleKey === MODULES.setup ? SETUP_PATH : 'Apps > Last Path in Jira';
    showError(`Could not open the page. Go to ${path}.`);
  }
}

// “1 change”, “3 changes”; `many` for irregular plurals.
export { plural, ago } from './forms';

// Every screen uses the same names and colours for the verdicts (the README uses these names too).
export const VERDICT = {
  red: { text: 'Outage', appearance: 'removed' },
  amber: { text: 'No spare left', appearance: 'moved' },
  planned: { text: 'Planned outage', appearance: 'new' },
  freeze: { text: 'In a freeze', appearance: 'moved' },
  green: { text: 'Safe', appearance: 'success' },
  unchecked: { text: 'Not checked', appearance: 'default' },
  done: { text: 'Done', appearance: 'default' },
};
export const verdictOf = (status) => VERDICT[status] || VERDICT.unchecked;
