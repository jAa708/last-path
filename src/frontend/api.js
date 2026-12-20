import { invoke, view } from '@forge/bridge';

// Calls a resolver and unwraps { ok, data, error }.
export async function call(name, payload = {}) {
  const res = await invoke(name, payload);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Something went wrong');
  return res.data;
}

// Links between the app's pages, derived from this extension's id:
// ari:cloud:ecosystem::extension/<appId>/<environmentId>/static/<moduleKey>
export async function appLinks() {
  const ctx = await view.getContext();
  const m = String(ctx.localId || '').match(/extension\/([^/]+)\/([^/]+)\//);
  if (!m) return { board: null, setup: null };
  return { board: `/jira/apps/${m[1]}/${m[2]}`, setup: `/jira/settings/apps/${m[1]}/${m[2]}` };
}

export const money = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
