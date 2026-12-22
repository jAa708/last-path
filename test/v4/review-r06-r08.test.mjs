import assert from 'node:assert/strict';
import { api, context, enable, evaluationDemo, features, handlers, item, jira, memory, minute, site } from '../v3/site.mjs';

const packByKey = (key) => [...jira.issues.values()].find((issue) => issue.key === key);
const paragraph = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

site('R06 keeps CAB notes in order across refreshes and offers a new pack if the description is unreadable', async (t, advance) => {
  item('a');
  item('b');
  await enable();
  const first = await features.cabPack(context);
  const pack = packByKey(first.key);
  const firstNote = paragraph('Call the duty manager.');
  const secondNote = paragraph('Use the standby after approval.');
  pack.description.content.splice(1, 0, firstNote);
  pack.description.content.push(secondNote);
  // The link receipt expires first. The block digests still identify generated content.
  for (const key of memory.keys()) if (key.startsWith('cab:recent:')) memory.delete(key);
  for (let refresh = 0; refresh < 2; refresh++) {
    advance(minute);
    const updated = await features.cabPack(context);
    assert.deepEqual([updated.key, updated.updated], [first.key, true]);
    const blocks = pack.description.content;
    assert.deepEqual(blocks.slice(-3), [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Notes added by your team' }] },
      firstNote, secondNote,
    ]);
    assert.equal(blocks.filter((block) => block.type === 'panel').length, 1);
    for (const note of [firstNote, secondNote]) assert.equal(blocks.filter((block) =>
      JSON.stringify(block) === JSON.stringify(note)).length, 1);
  }

  const client = api.asUser();
  t.mock.method(api, 'asUser', () => ({ async requestJira(path, options) {
    const response = await client.requestJira(path, options);
    if (!path.includes(`/issue/${pack.id}?fields=`) || !decodeURIComponent(path).includes('description')) return response;
    const body = JSON.parse(await response.text());
    delete body.fields.description;
    return { ...response, text: async () => JSON.stringify(body) };
  } }));
  const description = structuredClone(pack.description);
  const blocked = await handlers.uiHandler.cabPack({ context });
  assert.ok(blocked.ok, blocked.error);
  assert.match(blocked.data.descriptionProblem, /could not read the CAB pack description/);
  assert.deepEqual(pack.description, description);
  const replacement = await handlers.uiHandler.cabPack({ context, payload: { newPackFor: pack.key } });
  assert.ok(replacement.ok, replacement.error);
  assert.notEqual(replacement.data.key, pack.key);
  assert.deepEqual(pack.description, description);
});

// What Jira Cloud did to a stored pack on 22 December 2026: table and cell attributes, new task ids, split text.
function storedByJira(node) {
  if (node.type === 'table') node.attrs = { isNumberColumnEnabled: false, layout: 'default', ...node.attrs };
  if (node.type === 'tableHeader' || node.type === 'tableCell') node.attrs = { ...node.attrs };
  if (node.attrs?.localId) node.attrs.localId = `jira-${node.attrs.localId.length}-${Math.random()}`;
  if (node.content) node.content = node.content.flatMap((child) => child.type === 'text' && child.text.length > 20 && !child.marks
    ? [{ type: 'text', text: child.text.slice(0, 9) }, { type: 'text', text: child.text.slice(9) }] : [child]);
  for (const child of node.content || []) storedByJira(child);
}

site('A full CAB pack that Jira reformatted is updated in place and makes room for the notes', async (_, advance) => {
  await evaluationDemo(advance);
  delete jira.createFields;
  const first = await features.cabPack(context);
  const pack = packByKey(first.key);
  storedByJira(pack.description);
  advance(minute);
  const again = await features.cabPack(context);
  assert.deepEqual([again.key, again.updated, again.descriptionProblem], [first.key, true, undefined]);
  assert.doesNotMatch(JSON.stringify(pack.description), /Notes added by your team/);
  const count = pack.description.content.length;

  const notes = Array.from({ length: 12 }, (_, i) => paragraph(`Decision ${i + 1}. ${'The night team covers this step. '.repeat(8)}`));
  pack.description.content.push(...structuredClone(notes));
  for (let refresh = 0; refresh < 2; refresh++) {
    storedByJira(pack.description);
    advance(minute);
    assert.equal((await features.cabPack(context)).updated, true);
    const text = JSON.stringify(pack.description);
    assert.equal(text.split('Notes added by your team').length, 2);
    for (let i = 1; i <= notes.length; i++) assert.equal(pack.description.content.filter((b) =>
      b.type === 'paragraph' && b.content.map((c) => c.text).join('').startsWith(`Decision ${i}. `)).length, 1);
    assert.ok(Buffer.byteLength(text) <= 32_000, String(Buffer.byteLength(text)));
    assert.ok(pack.description.content.length <= count + notes.length + 2);
  }
});

site('R08 general tool answers are identical before and after another user saves a draft', async () => {
  const query = { configurationItems: 'draft-item', start: '2027-01-05 02:00', durationMinutes: 30 };
  const reader = { principal: { accountId: 'viewer' } };
  const answers = () => Promise.all([handlers.actCheckWindow(query, reader), handlers.actDeploymentGate(query, reader),
    handlers.actSuggestSafeStart({ ...query, earliestStart: query.start }, reader)]);
  const before = await answers();
  const map = ['type,id,name', 'ci,draft-item,Draft item', 'service,draft-service,Draft service',
    'depends,draft-service,draft-item'].join('\n');
  const draft = await handlers.actDraftServiceMap({ map }, { principal: { accountId: 'author' } });
  assert.match(draft, /draft-saved/);
  assert.deepEqual(await answers(), before);
  for (const answer of before) assert.match(answer, /Unknown items include draft-item/);
});
