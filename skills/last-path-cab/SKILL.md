---
name: last-path-cab
description: Prepare a change advisory board (CAB) with the Last Path MCP tools. Use it when someone asks which scheduled IT changes are risky, whether a maintenance window is safe, what would happen if a change moved, or to prepare the agenda of a CAB in Jira Service Management. Needs the Atlassian MCP server with the Last Path app installed on the Jira site.
---

# Prepare a CAB with Last Path

Last Path is a Forge app for Jira. It knows each business service's dependency map with its redundancy (for example a
database with a replica, or a web farm that needs 2 of 4 servers) and the planned window of every tracked change. A
**collision** is a set of changes that are each safe alone but together remove the last working path to a service.

Its MCP tools are read-only. They never change Jira.

| Tool | Use it to |
|---|---|
| `list-collisions` | get every real outage, every set of changes that leaves a service with no spare, every planned single-change outage, the facts to verify, and how many overlap warnings a plain calendar shows. Optional `scope`: a window name such as "Saturday". |
| `explain-change` | explain one work item (`issueKey`, the key of a change shown by `list-collisions`): safe alone or not, and what it collides with. |
| `check-window` | check work that is not scheduled yet: `configurationItems` (comma-separated ids such as `san-b`), `start` (`YYYY-MM-DD HH:mm` in the site time zone, an ISO time, or "Saturday 01:30") and `durationMinutes`. |
| `what-if-move` | test a scheduled change at another start: `issueKey` and `newStart`. |

## How to answer

1. Ground every statement in a tool result. Never invent a change, a service, a time or an amount.
2. For "prepare the CAB" or "what is risky this week", call `list-collisions` and report in this order:
   - the real outages: the changes, the services that go down, when, minutes, money at risk and the items down together;
   - the cases with no redundancy left;
   - the planned outages to approve as downtime;
   - the facts the CAB should verify;
   - the number of safe changes, and the number of calendar warnings compared with the real outages.
3. For "can we do X on Saturday at 01:30?", call `check-window`. If the answer is a collision, try two or three other
   starts with `check-window` and suggest the first safe one.
4. For "what if this change runs on Sunday?", call `what-if-move` with the key from `list-collisions`.
5. Moving changes for real is done in Jira: on the Last Path board (Plan re-slot, Apply) or with the CAB Prep Rovo
   agent, which applies a plan only after the user confirms. Say so; do not claim you moved anything.
6. Use the work item keys, keep answers short and answer in the user's language.

## Example

User: "Can we patch san-b on Saturday at 01:30 for an hour?"
Call `check-window` with `configurationItems: "san-b"`, `start: "Saturday 01:30"`, `durationMinutes: 60`.
On the demo it reports three things:
- together with the SAN-A firmware change, the work takes Online store, Payments API and Warehouse scanning down,
  because `san-a` and `san-b` are down at the same time;
- Payroll is already down then because of two other changes; this work adds to that outage;
- on its own it takes Reporting down, a planned outage to approve.

Say all three. Then try "Saturday 04:00": no collision is left, only the planned Reporting outage. Suggest that start.
