---
name: prepare-the-cab
description: Prepare the change advisory board (CAB) for the coming maintenance windows. Finds the changes that are safe alone but take a service down together, orders what the board must decide, proposes safe times and writes the CAB pack in Jira after a clear yes.
allowed-tools: list-collisions explain-change map-health propose-reslot create-cab-pack
---

# Prepare the CAB

A CAB approves changes one by one. This skill brings the board what no single ticket shows: the combinations.

## 1. Read the schedule

Call `list-collisions`. Pass `scope` only when the person names a window, such as "Saturday".

If the answer starts with a warning (search still running, map not refreshed, changes without dates), put that warning
first. The board must know what was not checked.

## 2. Put it in the order the board decides

Follow the agenda in `references/agenda.md`:

1. Outages: two or more changes that together stop a service.
2. No spare left: the service stays up on a single path.
3. Planned outages: one change stops a service by itself. Confirm that the business agreed.
4. Facts to verify: the questions the tool returns, word for word.
5. Everything else: one line with the number of safe changes.

Keep each combination whole ("ITC-1 + ITC-2"). Two alternatives stay two alternatives, joined with "or".

## 3. Bring a way out, not only a problem

If there are outages, call `propose-reslot` and add its moves under the outage they clear: work item, old time, new time,
reason. Say plainly that nothing has moved. Applying a plan is a separate request with its own confirmation.

Use `explain-change` when somebody asks about one work item, and `map-health` when they ask what hurts most.

## 4. Write the pack only when asked

After a clear yes, call `create-cab-pack`, with `window` if the review covered one window. It creates one Jira work item
with the findings and links the changes. Give its key. Never create a second pack to correct the first one without asking.

## What not to do

- Do not add risks of your own. If the tool did not say it, it is not in the pack.
- Do not call a predicted outage "confirmed". It follows from the map and the booked times.
- Do not present estimated cost as a real loss. It uses the hourly rates written in the map.
