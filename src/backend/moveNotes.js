// Record only confirmed moves. Jira-sourced moves already requested the
// label in their date edit. A locally scheduled change needs a separate
// label edit, *after* its KVS transaction. Never replay a lost response.
import * as jira from './jira.js';
import { range } from './time.js';
import { stillAffected } from '../engine/index.js';

const list = new Intl.ListFormat('en-US');

// A proposal explains each prefix because the user can select a subset.
// A permanent comment must describe the actual receipts, including a
// partner's refusal. Check each original service separately: another
// outage on an unrelated service says nothing about this move.
function outcome(move, moves, before, after, name) {
  if (move.kind === 'requested') return "This change was moved at the user's request after a safe check.";
  if (!after || after.rollingFallback) return 'The final risk could not be confirmed. Check the schedule on the board.';
  const notes = [];
  for (const outage of [true, false]) {
    const events = outage ? before.collisions : before.exposures;
    const remaining = (outage ? [...after.collisions, ...after.coveredCollisions]
      : [...after.exposures, ...after.runUps]).filter((e) => !e.past);
    for (const event of events) {
      if (event.past || !event.changes.includes(move.id)) continue;
      const services = event.services.filter((s) => !s.alternativesComplete || s.alternatives.some((a) => a.includes(move.id)));
      if (!services.length) continue;
      const cleared = [], open = [];
      for (const service of services) {
        const remains = stillAffected({ ...event, services: [service] }, remaining);
        (remains ? open : cleared).push(service.name);
      }
      const partners = moves.filter((m) => m.id !== move.id && event.changes.includes(m.id));
      const exact = move.kind === 'exact' && partners.length === 1 && partners[0].kind === 'exact';
      if (!exact) notes.push(cause(event, move, [...cleared, ...open], outage, name));
      const subject = exact ? `Together with ${name(partners[0].id)}'s exact time, this` : 'The applied plan';
      if (cleared.length) {
        notes.push(`${subject} ${outage ? 'clears the outage on' : 'restores redundancy for'} ${list.format(cleared)}.`);
      }
      if (open.length) notes.push(`Some ${outage ? 'outage' : 'loss of redundancy'} risk remains for ${list.format(open)}.`);
      if (notes.join(' ').length > 1800) return 'See the board for the full result of the applied moves.';
    }
  }
  if (notes.length) return notes.join(' ');
  // A prerequisite may have no finding of its own. Only identify the
  // intended beneficiary when Jira also confirmed that move.
  const freed = moves.find((m) => m.id === move.freesFor);
  if (freed) return `Frees the slot for ${name(freed.id)}. The plan applied both moves.`;
  return 'This move made room in the schedule. See the board for the result of the applied moves.';
}

// Name the partners first: the owner of this change may never have heard of
// them. "Together" is only true when the finding has a single known cause.
function cause(event, move, services, outage, name) {
  const others = list.format(event.changes.filter((id) => id !== move.id).map(name));
  const single = event.alternativesComplete && event.alternatives.length === 1 && !event.rollingAlternatives;
  if (!others || !single) return `At the old times, this change was part of ${outage ? 'an outage' : 'a loss of redundancy'} finding${others ? ` with ${others}` : ''}.`;
  return `At the old times, this change and ${others} ${event.unfixed ? 'could' : 'would'} together ${outage
    ? `take down ${list.format(services)}` : `leave ${list.format(services)} with no redundancy`}.`;
}

async function approvalRequest(issue, actor, deadline) {
  const owners = new Set(issue.ownerIds.filter((id) => typeof id === 'string' && id.trim() && id !== actor));
  if (!owners.size) return [];
  // The visibility check keeps only account IDs. Verify the account type
  // as the same user before pinging anyone. An unavailable field or a
  // reassignment must never turn into a request to the wrong account.
  const current = await jira.issueFields(issue.id, ['assignee', 'reporter'], deadline - 1000).catch(() => null);
  if (current?.key !== issue.key) return [];
  const people = [current.fields.assignee, current.fields.reporter]
    .filter((person) => person?.accountType === 'atlassian').map((person) => person.accountId);
  const parts = [];
  for (const id of owners) {
    if (!people.includes(id)) continue;
    if (parts.length) parts.push(' and ');
    parts.push(jira.mention(id));
  }
  if (parts.length) parts.push(', please re-approve this change if your process requires it.');
  return parts;
}

export async function moveComments(moves, latest, tz, accountId, deadline, receipts, ownersAgreed, before, after) {
  const applied = moves.map(({ key, kind, toLabel }, i) => ({
    key, toLabel, ...(kind === 'exact' ? { kind } : {}), labelled: false, ...receipts[i], commented: false, commentUnconfirmed: false,
  }));
  if (!applied.length || Date.now() + 1500 >= deadline) return applied;
  const ids = new Set(moves.map((m) => m.id));
  const [moved, others, facts] = await Promise.all([
    jira.visibleIssues([...ids], { deadline, owners: true }).catch(() => ({})),
    jira.visibleIssues(latest.filter((c) => !ids.has(c.id)).map((c) => c.id), { deadline }).catch(() => ({})),
    jira.visibleIssues(latest.map((c) => c.id), { asUserIdentity: false, deadline }).catch(() => ({})),
  ]);
  const visible = { ...others, ...moved };
  for (let i = 0; i < moves.length && Date.now() + 1500 < deadline; i += 5) {
    await Promise.all(moves.slice(i, i + 5).map(async (m, j) => {
      const issue = moved[m.id];
      const receipt = applied[i + j];
      if (issue?.key !== m.key) return;
      if (issue.labels.includes(jira.MOVED)) receipt.labelled = true;
      else if (!receipt.jiraUpdated) {
        receipt.labelled = await jira.markManualMove(m.id, deadline).catch(() => false);
      }
      const projectKey = facts[m.id]?.projectKey;
      if (!projectKey || issue.projectKey !== projectKey || facts[m.id].key !== m.key) return;
      let sending = false;
      try {
        const [perm, ask] = await Promise.all([
          jira.myPermissions(['ADD_COMMENTS'], { issueId: m.id, deadline }),
          approvalRequest(issue, accountId, deadline),
        ]);
        if (!perm.ADD_COMMENTS) return;
        // This comment may be shared. Both Jira identities must still
        // see a related change as unrestricted in this exact project.
        const why = outcome(m, moves, before, after, (id) => {
          const item = facts[id];
          const userItem = visible[id];
          return item?.restricted === false && item.projectKey === projectKey && userItem?.restricted === false
            && userItem.projectKey === projectKey && userItem.key === item.key ? item.key : 'a restricted change';
        });
        // The board applies only checked rows. Rovo confirms a selection
        // by text, so it cannot attest to a checkbox on the board.
        const who = ['Applied by ', jira.mention(accountId), ownersAgreed
          ? ' with Last Path. They confirmed “Owners agreed” on the board.' : ' with Last Path.'];
        const booking = range(m.from.start, m.from.end, tz);
        const when = m.kind === 'exact'
          ? `Last Path set an exact time inside the booked window (${booking}) for this change, ${m.toLabel} (${m.window}).`
          : `Last Path moved this change from ${booking} to ${m.toLabel} (${m.window}).`;
        sending = true;
        // Nobody else to ask: still say what a later reader must know.
        await jira.addComment(m.id, [when, why, who, ask.length ? ask : 'If this change was already approved, that approval was for the old time.'], deadline);
        receipt.commented = true;
      } catch (e) {
        receipt.commentUnconfirmed = sending && jira.uncertainWrite(e);
        console.warn('comment failed', e.message);
      }
    }));
  }
  return applied;
}
