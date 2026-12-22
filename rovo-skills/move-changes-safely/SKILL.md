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

Do not chain `suggest-safe-start` over several changes. It checks each one alone, so two of its answers can collide.
`propose-reslot` moves them together.

## One change

1. Preview the exact time with `what-if-move`. Report the result and the line about the whole schedule: how many joint
   outages before and after.
2. If the preview is safe and fits the window, ask: "Move ITC-5 to Sunday, Dec 27, 02:00 – 03:00?" Name the key and the
   full local time.
3. After a yes, call `set-change-window` with that key and start. Send `end` only if the person asked for another length.
4. If the preview is not safe, explain why and offer the starts from `suggest-safe-start`.

## Several changes

1. Call `propose-reslot`. List every move with its key, old time, new time and reason. Add what risk stays.
2. Ask which moves to apply: all, or only some keys.
3. After a yes, call `apply-reslot`. Put "all" or the chosen keys in `moveIds`. In `confirmedMoves` copy each chosen key
   and its new time exactly as the proposal shows them, separated by semicolons.
4. If the tool answers that the times do not match, show the real moves and ask again.

## Report what happened

Use the returned result, not the plan: what moved, what did not and why, and the outages before and after. If Jira could
not confirm a write, say so and ask the person to check that work item. Do not retry on your own.

## Limits to respect

- **Pinned work stays.** The `last-path-pinned` label and the administrator's keep-in-place search both hold a change.
- **An approval does not move with the change.** The comment asks the assignee and the reporter to approve the new time if
  their process needs it. Say this when the change was already approved.
- **Work that has started cannot move.**
