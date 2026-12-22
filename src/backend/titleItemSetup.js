import { ciMatcher, ciValue, itemFieldBlank, sameItems } from './fields.js';
import * as jira from './jira.js';
import { changesWithoutDates, refreshIfDue, requestRecheck } from './source.js';
import * as store from './store.js';
import { titleItemReader, titleRow } from './titleItems.js';

const limit = 20;
const urlSafeId = /^\d+$/;
const changed = 'The service map or change source changed. Reload setup and review the titles again.';
const enabled = (settings) => settings.source?.mode === 'jira' && settings.source.ciField &&
  !settings.seeded && !settings.demoSource && !settings.pendingDemo && !settings.resetting && !settings.removal;
const stampOf = (settings) => JSON.stringify([settings.sourceVersion ?? null, settings.topologyVersion ?? null]);
const jiraRow = (row) => row.origin === 'jira' && !row.demo;

export function titleReviewIds({ settings, changes }) {
  if (!enabled(settings)) return [];
  // The unchecked placeholder also admits rows synced before the blank
  // flag existed. The caller's read confirms the actual field below.
  return [...new Set([...changes.filter((row) => titleRow(row) ||
    (jiraRow(row) && row.cis.includes('(no configuration items)'))).map(({ id }) => id),
  ...changesWithoutDates(settings.source.lastSync)])];
}

export function titleReview({ settings, topology }, ids, visible) {
  if (!enabled(settings) || !visible) return;
  const source = settings.source;
  const editable = source.ciField.kind !== 'assets';
  const readTitle = titleItemReader(topology);
  const rows = [];
  let missing = 0, named = 0;
  for (const id of ids) {
    const issue = visible[id];
    if (!issue?.key || !itemFieldBlank(issue.itemFieldValue, source)) continue;
    missing++;
    const { items, unclear } = readTitle(issue.summary);
    if (!items.length) continue;
    named++;
    if (editable && rows.length < limit) rows.push({ id, key: issue.key, title: issue.summary, items, unclear });
  }
  return { missing, named, editable, rows, stamp: stampOf(settings) };
}

async function addOne({ id, items, unclear }, { source, matcher, readTitle, stamp, deadline }) {
  let key;
  const skipped = (reason, extra) => ({ id, ...(key && { key }), reason, ...extra });
  try {
    return await store.withClaim('edit:' + id, async () => {
      const field = source.ciField;
      const fields = ['summary', field.id];
      const latest = () => jira.issueFields(id, fields, deadline);
      const check = (issue) => {
        if (issue.fields[field.id] === undefined) return 'Jira did not return the item field.';
        if (!itemFieldBlank(issue.fields[field.id], source)) return 'The item field already lists items.';
        const named = readTitle(issue.fields.summary);
        if (!sameItems(named.items, items) || named.unclear !== unclear) return 'The title changed. Review the items again.';
      };
      const before = await latest();
      key = before.key;
      const p = await jira.myPermissions(['BROWSE_PROJECTS', 'EDIT_ISSUES'], { issueId: id, deadline });
      if (!p.BROWSE_PROJECTS) { key = undefined; return skipped('You cannot see this change.'); }
      if (!p.EDIT_ISSUES) return skipped('You cannot edit this change.');
      const refuse = check(before);
      if (refuse) return skipped(refuse);
      const metadata = ['options', 'components'].includes(field.kind) ? (await jira.editFields(id, deadline))?.fields?.[field.id] : null;
      if ((field.kind === 'options' && !metadata) || (metadata?.operations && !metadata.operations.includes('set'))) {
        return skipped('The item field cannot be edited on this change.');
      }
      const settings = await store.getSettings();
      if (!enabled(settings) || stamp !== stampOf(settings)) return skipped(changed);
      // Keep the last user read next to the PUT, after permission and edit
      // metadata requests. Jira has no conditional update for this field.
      const live = await latest();
      key = live.key;
      const conflict = check(live);
      if (conflict) return skipped(conflict);
      let value;
      try { value = ciValue(source, { cis: items }, live.fields[field.id], metadata, matcher); }
      catch (error) { return skipped(error.message); }
      try {
        if (field.id === 'labels') {
          // Incremental system labels preserve an unrelated label added at
          // the same time, while the blank check still governs CI labels.
          const present = new Set(live.fields.labels || []);
          await jira.updateFields(id, {}, deadline - 1500, false, value.filter((label) => !present.has(label)).map((add) => ({ add })));
        } else await jira.updateFields(id, { [field.id]: value }, deadline - 1500);
      }
      catch (error) {
        if (!jira.uncertainWrite(error)) {
          if (error.status === 403) return skipped('Jira refused permission to edit this change.');
          if (error.status === 404) { key = undefined; return skipped('You cannot see this change.'); }
          if (error.body?.errors?.[field.id]) return skipped('Jira refused the item field on this change.');
          if (error.deferred) return skipped('Jira needed more time. Try again.');
          return skipped('Jira could not save the items.');
        }
        const receipt = await latest().catch(() => null);
        const current = receipt && matcher.parse(receipt.fields[field.id], source);
        if (!current || current.unknown.length || !sameItems(current.cis, items)) {
          return skipped('Jira did not confirm the save. Check the item field in Jira before trying again.', { unconfirmed: true });
        }
      }
      return { id, key, written: true };
    }, { optional: true }) ?? skipped('An edit is in progress. Try again.');
  } catch (error) {
    if ([403, 404].includes(error.status)) { key = undefined; return skipped('Jira could not confirm you can see this change.'); }
    return skipped(error.deferred || Date.now() >= deadline ? 'Jira needed more time. Try again.' : 'Jira could not check this change.');
  }
}

export async function addTitleItems({ rows, stamp }, state) {
  const { settings, changes, topology } = state;
  if (!enabled(settings) || settings.source.ciField.kind === 'assets') throw new Error('Add the items in Jira.');
  if (stamp !== stampOf(settings)) throw new Error(changed);
  if (!Array.isArray(rows) || !rows.length || rows.length > limit || rows.some((row) =>
    typeof row?.id !== 'string' || !urlSafeId.test(row.id) || typeof row.unclear !== 'boolean' || !Array.isArray(row.items) || !row.items.length ||
    row.items.some((id) => typeof id !== 'string')) || new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error('Choose up to 20 changes from the list.');
  }
  const { source } = settings;
  const matcher = ciMatcher(topology);
  const readTitle = titleItemReader(topology);
  const eligible = new Set([...changes.filter(jiraRow).map(({ id }) => id), ...changesWithoutDates(source.lastSync)]);
  const deadline = Date.now() + 18_000;
  const results = [];
  for (let i = 0; i < rows.length; i += 4) {
    results.push(...await Promise.all(rows.slice(i, i + 4).map((row) => eligible.has(row.id)
      ? addOne(row, { source, matcher, readTitle, stamp, deadline }) : { id: row.id, reason: 'This change is no longer in the list.' })));
  }
  const written = results.filter((row) => row.written).length;
  if (written || results.some((row) => row.unconfirmed)) {
    await requestRecheck().catch(() => {});
    if (Date.now() + 500 < deadline) await refreshIfDue({ deadline: Math.min(deadline, Date.now() + 1600) }).catch(() => {});
  }
  return { written, skipped: results.filter((row) => !row.written) };
}
