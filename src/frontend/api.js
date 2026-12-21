import { invoke, view } from '@forge/bridge';

// Calls a resolver and unwraps { ok, data, error }.
export async function call(name, payload = {}) {
  const res = await invoke(name, payload);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Something went wrong');
  return res.data;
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

export const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
export const SETUP_PATH = 'Jira settings (gear icon) > Apps > Last Path setup, in the left menu';
