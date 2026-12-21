// The UI can review or save an Assets selection but never choose the
// calling identity. Only the hourly trigger reads the saved selection as
// the app. No raw AQL page is retained between invocations.
import { importMap } from '../engine/extras.js';
import { isDeepStrictEqual } from 'node:util';
import { assetsReader, configuration } from './assets.js';
import { previewMap, replaceMap } from './features.js';
import { requireAdmin } from './service.js';
import * as store from './store.js';

// A large schema can have thousands of attributes. Never truncate the
// reference list (it determines which dependencies the admin can exclude).
// Leave room under the 5 MB Forge response limit for the resolver envelope.
function forSetup(result) {
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 4_500_000) {
    throw new Error('The Assets result is too large to show. Choose a smaller schema or narrow the service query.');
  }
  return result;
}

export async function assetsSchemas() {
  await requireAdmin();
  return forSetup(await assetsReader().schemas());
}

export async function assetsOptions(schemaId) {
  await requireAdmin();
  return forSetup(await assetsReader().options(schemaId));
}

const sameSource = (a, b) => a?.mapSource === 'assets' && b?.mapSource === 'assets'
  && a.topologyVersion === b.topologyVersion && a.assets?.readAt === b.assets?.readAt
  && isDeepStrictEqual(a.assets?.config, b.assets?.config);

// Don't let a slow or aborted read change the state of a newer selection.
// A successful read of the same graph shouldn't invalidate a reviewed plan.
async function receipt(snapshot, patch) {
  await store.withWriter(async () => {
    const live = await store.getSettings();
    if (sameSource(snapshot, live)) await store.setSettings({ ...live, assets: { ...live.assets, ...patch } });
  });
}

async function failure(snapshot, error) {
  // No raw Jira errors, query text or storage diagnostics on the board.
  const message = String(error?.message || '');
  const reason = /^(Assets |An excluded Assets |The Assets |No Assets |Too many dependencies under Assets |The selected Assets |The map has errors\.|Jira could not confirm the items|\d+ tracked change|The schedule changed)/.test(message)
    ? message.slice(0, 380) : 'The map could not be saved. Check the settings and try again.';
  const warning = `Assets map refresh failed. Last Path kept the previous map. ${reason}`;
  try { await receipt(snapshot, { error: warning }); }
  catch { console.warn('Could not save the Assets refresh warning.'); }
}

async function fromSetup(payload, apply) {
  // Forge's UI deadline is 25 s. Stop the entire Assets read at 13 s,
  // reserve 8 s for rebinding/validation and leave room for the response.
  const deadline = Date.now() + 21_000;
  await requireAdmin();
  const config = configuration(payload.config);
  const snapshot = await store.getSettings();
  // Older saved selections have neither text fields nor overrides.
  const rereading = snapshot.mapSource === 'assets' && snapshot.assets?.config &&
    isDeepStrictEqual(configuration(snapshot.assets.config), config);
  let assets;
  try {
    assets = await assetsReader({ deadline: deadline - 8000 }).map(config);
    // Bind both the contents and the choices (including excluded attributes)
    // to the same map version and orphan set as a CSV preview.
    const token = JSON.stringify([config, assets.schemaName, assets.topology, assets.warnings, assets.suggestions]);
    if (apply) return await replaceMap(token, { assets, deadline, previewHash: payload.previewHash || '',
      force: payload.force, browserTz: payload.tz });
    const preview = await previewMap(token, { assets, deadline: deadline - 1000 });
    if (!preview.ok && rereading) {
      await failure(snapshot, new Error('The map has errors. ' + preview.report.errors.slice(0, 3).join(' ')));
    }
    return forSetup({ ...preview, notRead: assets.notRead, suggestions: assets.suggestions });
  } catch (error) {
    if (rereading) await failure(snapshot, error);
    throw error;
  }
}
export const assetsPreview = (payload) => fromSetup(payload, false);
export const assetsApply = (payload) => fromSetup(payload, true);

export async function switchMapSource(version) {
  await requireAdmin();
  return store.withWriter(async () => {
    const { settings, topology } = await store.readState();
    if (settings.mapSource !== 'assets' || version !== settings.topologyVersion) {
      throw new Error('The map source changed. Reload Last Path setup.');
    }
    const next = { ...settings, mapSource: 'import', topologyVersion: version + 1 };
    delete next.assets;
    let team;
    if (settings.seeded) {
      team = { ...(await store.teamSetup()).settings, mapSource: 'import' };
      delete team.assets;
    }
    await store.commitMap(topology, next, undefined, team);
    return {};
  });
}

export async function refreshAssets(snapshot, deadline) {
  if (snapshot.mapSource !== 'assets' || !snapshot.assets?.config) return;
  try {
    const assets = await assetsReader({ scheduled: true, deadline: deadline - 4000 }).map(snapshot.assets.config);
    const current = await store.getTopology();
    // The stored graph has been through the common importer. Compare against
    // its normalised representation so absent/default fields don't cause churn.
    const { topology, ok, report } = importMap(assets.topology);
    if (!ok) throw new Error('The map has errors. ' + report.errors.slice(0, 3).join(' '));
    if (isDeepStrictEqual(current, topology)) {
      await receipt(snapshot, { readAt: Date.now(), schemaName: assets.schemaName, error: '' });
      return;
    }
    // No administrator is present to confirm orphaning an existing change.
    await replaceMap('', { assets, scheduled: snapshot, deadline });
  } catch (error) { await failure(snapshot, error); }
}
