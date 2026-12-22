// The map a coding agent wrote from samples/terraform-ticket-shop/main.tf in a rehearsal on 21 December 2026.
// Its first draft gave the minimum as a bare "2", which the reply used to drop without a word.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { context, handlers, site, svc } from '../v3/site.mjs';

const map = (minimum, extraRow = '') => `type,id,name,extra
ci,tix-web-1,Ticket shop web server,
ci,tix-web-2,Ticket shop web server,
ci,tix-web-3,Ticket shop web server,
ci,tix-lb,Ticket shop load balancer,
ci,tix-db-a,Ticket shop database (PostgreSQL),
ci,tix-db-b,Ticket shop database (PostgreSQL),
group,g-tix-web,Ticket shop web servers,${minimum}
member,g-tix-web,tix-web-1
member,g-tix-web,tix-web-2
member,g-tix-web,tix-web-3
group,g-tix-db,Ticket shop database (primary / standby),
member,g-tix-db,tix-db-a
member,g-tix-db,tix-db-b
service,tix-shop,Ticket shop,
depends,tix-shop,tix-lb
depends,tix-shop,g-tix-web
depends,tix-shop,g-tix-db
${extraRow}`;

const read = (raw) => {
  const [prose, block] = raw.split('```');
  return { prose, data: JSON.parse(block.slice(5)) };
};
const principal = { principal: { accountId: 'agent' } };
const draft = async (text) => read(await handlers.actDraftServiceMap({ map: text, source: 'main.tf' }, principal));
const seed = () => svc.seed({ projectKey: 'OPS', tz: 'America/Bogota', confirmReplace: true });

site('a draft with a bare minimum keeps it, and the reply repeats what each service needs', async () => {
  await seed();
  const { prose, data } = await draft(map('2'));
  assert.equal(data.verdict, 'draft-saved');
  assert.deepEqual(data.warnings, []);
  assert.deepEqual(data.groups.map((g) => [g.id, g.minimum, g.members, g.assumed]), [['g-tix-web', 2, 3, false], ['g-tix-db', 1, 2, true]]);
  assert.match(prose, /What each service needs\nTicket shop needs tix-lb, Ticket shop web servers \(2 of 3\), Ticket shop database \(primary \/ standby\) \(1 of 2\)\./);
  assert.match(prose, /tix-web-1 “Ticket shop web server”, tix-web-2 “Ticket shop web server”/, 'items with the same name are told apart');
  assert.doesNotMatch(prose, /\\\(/, 'no stray backslashes');
  assert.match(prose, /The draft waits for 14 days\./);
  assert.ok(data.details.some((line) => line.startsWith('Ticket shop needs ')));
});

site('a value the importer ignores is a warning in the reply, in both views', async () => {
  await seed();
  const { prose, data } = await draft(map('two at least'));
  assert.equal(data.ok, true);
  assert.equal(data.groups[0].assumed, true);
  assert.equal(data.warnings.filter((w) => /“two at least” was ignored\. Write k=…\./.test(w)).length, 1);
  assert.match(prose, /Check these lines of the draft\nLine \d+: “two at least” was ignored/);
});

site('an item in a saved draft is still unknown until the map includes it', async () => {
  await seed();
  await draft(map('2'));
  const ask = (tool, configurationItems) => tool({ configurationItems, start: 'Saturday 02:00', durationMinutes: 20 }, principal);
  for (const tool of [handlers.actDeploymentGate, handlers.actCheckWindow]) {
    const waiting = read(await ask(tool, 'tix-db-a'));
    assert.equal(waiting.data.ok, false);
    assert.equal(waiting.data.error.code, 'unknown-item');
    assert.match(waiting.prose, /Unknown items include tix-db-a\. Look up the item names or IDs/);
    const unknown = read(await ask(tool, 'tix-db'));
    assert.match(unknown.prose, /Unknown items include tix-db\. Look up the item names or IDs on the service map\./);
    assert.doesNotMatch(unknown.prose, /map draft/);
  }
  assert.equal(read(await handlers.actDeploymentGate({ configurationItems: 'tix-db-a', start: 'Saturday 02:00', durationMinutes: 20 }, principal)).data.gate, 'review');
  const mixed = await handlers.actDeploymentGate({ configurationItems: 'web-4, tix-db-a', start: 'Saturday 04:00', durationMinutes: 60 }, principal);
  assert.notEqual(read(mixed).data.gate, 'pass');
});

site('the sample stack in the repository names the items the rehearsal used', async () => {
  const tf = readFileSync(new URL('../../samples/terraform-ticket-shop/main.tf', import.meta.url), 'utf8');
  for (const name of ['tix-web-${count.index + 1}', 'tix-lb', 'tix-db-${each.key}', 'tix-refund-1', 'tix-vpn-${each.key}']) assert.ok(tf.includes(name), name);
  assert.doesNotMatch(tf, /AKIA|password|secret_key|provider "aws"/i);
  assert.ok(context);
});
