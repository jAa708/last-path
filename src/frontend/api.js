import { events, invoke, router, view } from '@forge/bridge';

// Calls a resolver and unwraps { ok, data, error }.
export async function call(name, payload = {}) {
  const res = await invoke(name, payload);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Something went wrong');
  return res.data;
}

// The path view runs in its own frame. Tell it what to show; it reads its data itself. A failed message only means
// the reader uses the controls inside the view.
export const tellPathView = (what, payload) => { events.emit(`last-path:${what}`, payload).catch(() => {}); };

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

// Opens another page of the app by its module key (works even when the page context gives no environment id).
export const goTo = (moduleKey) => router.navigate({ target: 'module', moduleKey }).catch(() => {});
export const MODULES = { board: 'last-path-board', setup: 'last-path-setup' };

export const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
export const SETUP_PATH = 'Jira settings (gear icon) > Marketplace apps > Last Path setup, in the left menu';

// “1 change”, “3 changes”; `many` for irregular plurals.
export { plural, ago } from './forms';

// Every screen uses the same names and colours for the verdicts (the README uses these names too).
export const VERDICT = {
  red: { text: 'Outage', appearance: 'removed' },
  amber: { text: 'No redundancy left', appearance: 'moved' },
  planned: { text: 'Planned outage', appearance: 'new' },
  green: { text: 'Safe', appearance: 'success' },
  unchecked: { text: 'Not checked', appearance: 'default' },
  done: { text: 'Done', appearance: 'default' },
};
export const verdictOf = (status) => VERDICT[status] || VERDICT.unchecked;
