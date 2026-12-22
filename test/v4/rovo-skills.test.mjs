// The Rovo skills ship inside the app. Forge checks their shape only at deploy
// time and nothing checks that they still match the tools they describe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { importMap } from '../../src/engine/extras.js';
import { site, svc, store, jira, handlers, context, start, minute, map, time, destinations } from '../v3/site.mjs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
const manifest = read('manifest.yml');
const actions = [...manifest.split('\n  action:')[1].split('\n  rovo:mcp:')[0].matchAll(/^ {4}- key: (.+)$/gm)].map(([, key]) => key);
const agent = manifest.split('\n  rovo:agent:')[1].split('\n  rovo:skill:')[0];
const agentActions = agent.split('\n      actions:\n')[1].split('\n      skills:')[0].match(/[\w-]+(?=\n|$)/g);
const skills = manifest.split('\n  rovo:skill:')[1].split('\n  action:')[0].split('\n    - key: ').slice(1).map((block) => ({
  key: block.split('\n')[0], dir: block.match(/dir: (.+)/)[1], tools: block.split('tools:')[1].match(/- ([\w-]+)/g).map((s) => s.slice(2)),
}));

test('Rovo skills · each folder meets the Forge rules and declares exactly the tools it explains', () => {
  assert.ok(skills.length >= 3);
  assert.deepEqual(skills.map((s) => s.dir.split('/').at(-1)).sort(), readdirSync(new URL('rovo-skills/', root)).sort());
  for (const { key, dir, tools } of skills) {
    const text = read(dir + '/SKILL.md');
    const [, head, body] = text.match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/);
    const field = (name) => head.match(new RegExp(`^${name}: (.+)$`, 'm'))[1];
    assert.equal(field('name'), dir.split('/').at(-1));
    assert.equal(field('name'), key);
    assert.match(key, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(key.length <= 55);
    assert.ok(field('description').length >= 50 && field('description').length <= 1024);
    assert.doesNotMatch(field('description'), /: /, 'an unquoted colon breaks the frontmatter');
    assert.deepEqual(field('allowed-tools').split(' ').sort(), [...tools].sort());
    assert.ok(body.split('\n').length <= 500);
    for (const tool of tools) {
      assert.ok(actions.includes(tool), tool);
      assert.ok(agentActions.includes(tool), tool);
      assert.ok(body.includes('`' + tool + '`'), `${key} never explains ${tool}`);
    }
    const named = [...body.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map(([, name]) => name).filter((name) => actions.includes(name));
    assert.deepEqual(named.filter((name) => !tools.includes(name)), [], `${key} names a tool it cannot call`);
    for (const [, file] of body.matchAll(/`(references\/[^`]+)`/g)) assert.ok(existsSync(new URL(`${dir}/${file}`, root)), file);
  }
  assert.deepEqual(agent.split('\n      skills:\n')[1].match(/[\w-]+(?=\n|$)/g).sort(), skills.map((s) => s.key).sort());
});

test('Rovo skills · the prompt names every skill, and only reviewed skills may write to Jira', () => {
  for (const { key } of skills) assert.ok(agent.split('conversationStarters:')[0].includes(key), key);
  const writers = skills.filter((s) => s.tools.some((tool) => ['apply-reslot', 'set-change-window', 'create-cab-pack'].includes(tool)));
  assert.deepEqual(writers.map((s) => s.key).sort(), ['move-changes-safely', 'prepare-the-cab']);
  for (const { dir } of writers) assert.match(read(dir + '/SKILL.md'), /[Aa]fter a (?:clear )?yes/);
});

if (existsSync(new URL('rovo-skills/map-a-service/references/map-format.md', root))) {
  test('Rovo skills · the map example imports once the shared network it points to exists', () => {
    const example = read('rovo-skills/map-a-service/references/map-format.md').match(/```csv\n([\s\S]+?)```/)[1];
    const shared = 'ci,core-1,Core switch 1,\nci,core-2,Core switch 2,\ngroup,g-core,Core network,k=1\nmember,g-core,core-1\nmember,g-core,core-2\n';
    const result = importMap(example + shared);
    assert.deepEqual(result.report.errors, []);
    assert.equal(result.topology.services.length, 1);
    assert.equal(result.topology.groups.length, 3);
  });
}

site('Rovo · a plan is applied from its confirmed times, without anyone handling an internal id', async () => {
  await svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });
  const principal = { principal: context };
  assert.match(await handlers.actApplyReslot({ moveIds: 'all', confirmedMoves: 'x' }, principal), /no recent plan of yours/);
  const reply = await handlers.actProposeReslot({}, principal);
  const plan = await store.getPlan(await store.latestPlanId(context.accountId));
  assert.ok(!reply.includes(plan.id), 'the internal id never reaches the person');
  assert.match(reply, /^Proposed plan: 6 moves/);
  // Somebody else has no plan to apply, even in the same minute.
  assert.match(await handlers.actApplyReslot({ moveIds: 'all', confirmedMoves: destinations(plan.moves) }, { principal: { accountId: 'other' } }), /no recent plan of yours/);
  const wrong = await handlers.actApplyReslot({ moveIds: 'all', confirmedMoves: destinations(plan.moves).replace(/\d\d:\d\d/, '23:59') }, principal);
  assert.doesNotMatch(wrong, /^Applied/);
  const done = await handlers.actApplyReslot({ moveIds: 'all', confirmedMoves: destinations(plan.moves) }, principal);
  assert.match(done, new RegExp(`^Applied ${plan.moves.length} moves`));
  assert.match(done, /3 outages → 0\./);
});
