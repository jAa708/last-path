---
name: vet-a-deployment
description: Decide whether a deployment, patch, reboot or other work can go ahead at a given time, or find the next time it can. Use it when someone asks "can I deploy", "can we patch", "is tonight safe" or "when could we take this down" for work that is not a Jira change yet.
allowed-tools: find-items deployment-gate check-window suggest-safe-start
---

# Vet a deployment

The question is never only "is the window free". It is "does every service keep a working path while this work runs,
together with everything else already booked".

## 1. Pin down the work

You need three facts. Ask for the first and the last if they are missing, in a single message.

- **What goes down.** Turn the person's words into item ids with `find-items`. Show the ids and names you matched and
  let the person correct them. A service name is not enough: a release of "Online store" may take down one web server
  or all four.
- **When.** Pass the words as given: "Saturday 01:30", "tonight 22:00", "tomorrow 02:00". Do not convert them to dates.
  If they gave no time, do not ask for one: skip the gate, call `suggest-safe-start` and offer the starts it returns.
- **For how long.** The whole job before rollback. Four servers at 30 minutes each, one at a time, take 120 minutes.
  Pass `rolling: true` for one at a time, or `batchSize` for "two at a time" or "25%".

## 2. Ask the gate

Call `deployment-gate` once with the items, the start and the total minutes.

| Gate | What to say |
|---|---|
| `pass` | No scheduled change combines with this work and it fits the window. If the answer says a service has no spare while it runs, repeat that sentence. Add that a pass is not an approval. |
| `fail` | Stop. Give each reason with its services and times. Offer the next start if there is one. |
| `review` | Stop for a person. Say what could not be checked, or what somebody must confirm. |

If one of the reasons is `planned-outage`, no start avoids that downtime: say so, and name the service. Once the person
says the downtime is agreed, call the gate again with `acceptPlannedOutage: "yes"`. It then offers a start that adds no
other outage, if there is one, and answers `review`, never `pass`.

## 3. When they want the detail or another time

- "Why?" → `check-window` with the same inputs. Report its four points in order, including the empty ones.
- "Then when?" → `suggest-safe-start` with the same items and duration, plus `earliestStart` if they gave one. Offer only
  the starts it returns.

## When something is missing

- **An item is not on the map:** say which one. The check cannot cover it. Suggest drafting it with the map skill.
- **No map or no changes tracked:** say that Last Path is not set up here yet and that a Jira administrator can do it.
- **A warning about the Jira search or dates:** repeat it before the verdict. A partial check is not a pass.
