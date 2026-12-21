import assert from 'node:assert/strict';
import { site as S, acceptSave } from './h.mjs';

const { item, enable, site, from, payload, context, handlers, stored, start } = S;
const call = async (i) => {
  const { tz, changeVersion } = await S.svc.issueView(S.subject(i));
  return handlers.uiHandler.saveChange({
    context: { ...context, extension: { issue: { id: i.id, key: i.key } } }, payload: { ...payload, tz, changeVersion },
  });
};

const render = (view) => {
  if (view.isCabPack) return 'cab';
  if (!view.tracked) return view.cis.length ? 'untracked' : 'no-map';
  return 'tracked';
};

site('F1a: after Jira refuses a field, the data handed to the sidebar can still be rendered', async () => {
  const i = item();
  i.blocked = [from]; // Planned start is not on the edit screen (the case CONTRATO §1 names)
  await enable();
  const res = await call(i);
  assert.equal(res.ok, true); // wrap() reports success, so call() resolves and the Editor calls onSaved(res.data)
  let view = await S.svc.issueView(S.subject(i));
  let message;
  acceptSave(res.data, (r) => { view = r; }, (error) => { message = error; });
  assert.equal(render(view), 'tracked');
  assert.match(message, /Planned start.*edit screen/);
});

site('F1b: the sidebar does not say "Saved in Last Path" when nothing was saved', async () => {
  const i = item();
  i.blocked = [from];
  await enable();
  const r = (await call(i)).data;
  assert.equal(stored(i).start, start, 'local row really is unchanged');
  let notice;
  acceptSave(r, () => { notice = 'Saved'; }, (message) => { notice = message; });
  assert.doesNotMatch(notice, /Saved/);
  assert.match(notice, /edit screen/);
});
