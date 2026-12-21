// Record only confirmed moves. Jira-sourced moves already requested the
// label in their date edit. A locally scheduled change needs a separate
// label edit, *after* its KVS transaction. Never replay a lost response.
import * as jira from './jira.js';
import { range } from './time.js';

function approvalRequest(ownerIds, actor) {
  const owners = new Set(ownerIds.filter((id) => typeof id === 'string' && id.trim() && id !== actor));
  const parts = [];
  for (const id of owners) {
    if (parts.length) parts.push(' and ');
    parts.push(jira.mention(id));
  }
  if (parts.length) parts.push(', please re-approve this change if your process requires it.');
  return parts;
}

export async function moveComments(moves, latest, tz, accountId, deadline, receipts, ownersAgreed) {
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
  const byKey = new Map(Object.values(facts).map((f) => [f.key, f]));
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
        const perm = await jira.myPermissions(['ADD_COMMENTS'], { issueId: m.id, deadline });
        if (!perm.ADD_COMMENTS) return;
        // This comment may be shared. Both Jira identities must still
        // see a related change as unrestricted in this exact project.
        const why = m.reason.replace(/[A-Z][A-Z0-9_]*-\d+|a work item you cannot see/g, (key) => {
          const item = byKey.get(key);
          const userItem = item && visible[item.id];
          return item?.restricted === false && item.projectKey === projectKey && userItem?.restricted === false
            && userItem.projectKey === projectKey && userItem.key === key ? key : 'a restricted change';
        });
        // The board applies only checked rows. Rovo confirms a selection
        // by text, so it cannot attest to a checkbox on the board.
        const who = ['Applied by ', jira.mention(accountId), ownersAgreed
          ? ' with Last Path. They confirmed “Owners agreed” on the board.' : ' with Last Path.'];
        const ask = approvalRequest(issue.ownerIds, accountId);
        const booking = range(m.from.start, m.from.end, tz);
        const when = m.kind === 'exact'
          ? `Last Path set an exact time inside the booked window (${booking}) for this change, ${m.toLabel} (${m.window}).`
          : `Last Path re-slot moved this change from ${booking} to ${m.toLabel} (${m.window}).`;
        sending = true;
        await jira.addComment(m.id, [when, why, who, ...(ask.length ? [ask] : [])], deadline);
        receipt.commented = true;
      } catch (e) {
        receipt.commentUnconfirmed = sending && jira.uncertainWrite(e);
        console.warn('comment failed', e.message);
      }
    }));
  }
  return applied;
}
