---
name: vet-a-deployment
description: Decide whether a deployment, patch, reboot or other work can go ahead at a given time, or find the next time it can. Use it when someone asks "can I deploy", "can we patch", "is tonight safe" or "when could we take this down".
allowed-tools: find-items deployment-gate check-window suggest-safe-start
---

# Vet a deployment

The question is never only "is the window free". It is "does every service keep a working path while this work runs,
together with everything else already booked".

## 1. Pin down the work

If a Jira work item is open beside the chat and the person says "this", it is that booked work: pass its key and ask nothing. For new work, ask for missing items and duration in one message. If it is already booked, use its visible Jira key or browse link. Supply overrides only when requested.

- **What goes down.** Turn the person's words into item ids with `find-items`. Show the ids and names you matched and
  let the person correct them. A service name is not enough: a release of "Online store" may take down one web server
  or all four.
- **When.** Pass the words as given: "Saturday 01:30", "tonight 22:00", "tomorrow 02:00". Do not convert them to dates.
  If they gave no time, do not ask for one: skip the gate, call `suggest-safe-start` and offer the starts it returns. Prefer starts without a same-item warning.
- **For how long.** The whole job before rollback. Four servers at 30 minutes each, one at a time, take 120 minutes.
  Pass `batchSize: "1"` to the gate for one at a time. The window check and start search also accept `rolling: true`. For "two at a time" or "25%", use `batchSize`. Omit both for new work that takes every item down together.

## 2. Ask the gate

Call `deployment-gate` with the items, start and total minutes for new work. For booked work, `issueKey` alone uses the booked details and excludes the old booking from the comparison. If the answer says the other booking might be the same job, confirm the
key and check again with it.

| Gate | What to say |
|---|---|
| `pass` | No scheduled change combines with this work and it fits the window. If the answer says a service has no spare while it runs, repeat that sentence. Add that a pass is not an approval. When `nextStep` is `create-change`, end with the instruction below. |
| `fail` | Stop. Give each reason with its services and times. Offer the next start if there is one. |
| `review` | Stop for a person. Repeat any same-item warning and say what somebody must confirm. For `minimum-not-stated`, ask the owner of that group if what is left can carry the load and set the minimum in the map. For `minimum-not-confirmed`, ask the group owner to verify the recorded number, then mark it in Facts to confirm on the board. |

> Create the Jira change now: until it exists, the next check cannot see this work.

If one of the reasons is `planned-outage`, no start avoids that downtime: say so, and name the service. Once the person
says the downtime is agreed, call the gate again with `acceptPlannedOutage: "yes"`. It then offers a start that adds no
other outage, if there is one, and answers `review`, never `pass`.

## 3. When they want the detail or another time

- "Why?" → `check-window` with the same inputs. Report all four points in order, including empty results. Give window fit including rollback and freezes, joint outages and lost spares with times, existing outages with their exact causes from point 3, then planned downtime from this work alone and no-spare notes. Repeat same-item warnings.
- "Then when?" → `suggest-safe-start` with the same items and duration, plus `earliestStart` if they gave one. Offer only
  the starts it returns. Prefer starts without a same-item warning. Pass a visible Jira key for one booked change or items, duration and batch for new work. Skip the lower bound when none was requested. Repeat any planned outage, unchecked work, warning or no-spare note. Set `acceptPlannedOutage: "yes"` only after explicit agreement.

## When something is missing

- **An item is not on the map:** say which one. Look it up again with `find-items` and offer the map skill if it is missing.
- **No map or no changes tracked:** say that Last Path is not set up here yet and that a Jira administrator can do it.
- **A warning about the Jira search or dates:** repeat it before the verdict. A partial check is not a pass.
