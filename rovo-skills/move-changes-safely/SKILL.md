---
name: move-changes-safely
description: Move scheduled Jira changes to times that keep every service up. Covers one change to a time the person chose, one change to the next safe time, and a plan that clears several outages. Always previews first and writes to Jira only after an explicit confirmation.
allowed-tools: what-if-move suggest-safe-start set-change-window propose-reslot apply-reslot
---

# Move changes safely

Every path below has the same shape: preview, confirm, write, report. Never skip the first two.

## Pick the path

| The person says | Start with |
|---|---|
| "Move ITC-5 to Sunday 02:00" | `what-if-move` with that key and time |
| "Find another time for ITC-5" | `suggest-safe-start` with only `issueKey` |
| "Fix the outages" or names several changes | `propose-reslot` |

"This change" is the work item open beside the chat. Use its key.

Do not chain `suggest-safe-start` over several changes. It checks each one alone, so two of its answers can collide.
`propose-reslot` moves them together.

## One change

1. Preview the exact time with `what-if-move`. Report the result and the line about the whole schedule: how many joint
   outages and cases with no spare before and after. Name the changes behind any added lost spare. The preview keeps the original duration and saves nothing. Only `set-change-window` can check a different end.
2. If the preview is safe and fits the window, ask: "Move ITC-5 to Sunday, Dec 27, 02:00 – 03:00?" Name the key and the
   full local time in words. If it warns that another change works on the same item, offer a free time first.
3. After a yes, call `set-change-window` with the key and the two exact instants the preview returned, with their offsets.
   Never pass "Sunday" or "tomorrow". If the person accepted a same-item booking, copy the full confirmation line into `confirmedWindow`.
4. If the preview finds service risk or falls outside a window, explain why. Offer starts from `suggest-safe-start` or a separate plan of safe times. If the write action returns a new confirmation line, show it and ask again.

## Several changes

1. Call `propose-reslot` with `scope` for one named window. List every proposed key, title, old and new time, and reason. Add what risk stays. Call narrowing within the booking “Set an exact time”. Declared downtime alone leaves booking risk unchanged.
2. Ask which moves to apply. Clarify ambiguous selections.
3. After a yes, call `apply-reslot` on the latest plan. Set `moveIds` to the selected keys, or "all" only if the person approves every move. Copy the matching lines under “Moves to confirm” into `confirmedMoves`, one per line. Each line has the key, short title, old time and new time.
4. If the tool answers that the times do not match, show the real moves and ask again.

## Report what happened

Use the returned result, not the plan: what moved, what did not and why, and the outages and cases with no spare before and after. Name the changes behind any added lost spare. The preview keeps the original duration and saves nothing. Only `set-change-window` can check a different end. If Jira could
not confirm a write, say so and ask the person to check that work item. Do not retry on your own. Ask the person to refresh the board if open.

## Limits to respect

- **Pinned work stays.** The `last-path-pinned` label and the administrator's keep-in-place search both hold a change. Explain either rule when asked.
- **An approval does not move with the change.** The comment asks the assignee and the reporter to approve the new time if
  their process needs it. Say this when the change was already approved.
- **Work that has started cannot move.**
