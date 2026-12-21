---
name: last-path-cab
description: Prepare for a change advisory board (CAB) meeting with the Last Path MCP tools. Use it when someone asks which scheduled IT changes are risky, whether a maintenance window is safe, what would happen if a change moved, or for the agenda of a CAB in Jira Service Management. Needs the Last Path app installed on the Jira site, with its MCP tools enabled by an admin.
---

# Prepare for a CAB meeting with Last Path

Last Path is a Forge app for Jira. It holds each business service's dependency map with its redundancy, as recorded
by the team (for example a
database with a replica, or a web farm that needs 2 of 4 servers) and the planned window of every tracked change. A
**collision** is a combination of changes that cuts every working path of a service. Each can leave that service
up alone and still affect other services. A listed item outside the map was not checked.

Its MCP tools are read-only: they never change Jira. Server: `https://mcp.atlassian.com/forge/<app id>`, after a site
admin enables the app's tools in Atlassian Administration (Connected apps > Last Path > Tools). Outside production the
tool names carry the environment, for example `check-window_development`.

| Tool | Use it to |
|---|---|
| `list-collisions` | get the predicted outages, the sets of changes that leave a service with no spare, the planned single-change outages, the facts to verify, and how many overlap warnings a plain calendar shows. Optional `scope`: a window name such as "Saturday". |
| `explain-change` | explain one work item (`issueKey`, the key of a change shown by `list-collisions`): safe alone or not, and what it collides with. |
| `check-window` | check work that is not scheduled yet: `configurationItems` (comma-separated ids such as `san-b`), `start` (`YYYY-MM-DD HH:mm` in the site time zone, an ISO time, or a weekday and time such as "Saturday 01:30") and `durationMinutes`. |
| `what-if-move` | test a scheduled change at another start: `issueKey` and `newStart` (a date and time, or a weekday and time such as "Sunday 02:00"). |

Treat “On its last path” as information only. With this change running alone, the service stays up but a
listed item becomes a new single point of failure. Keep the note with the fourth check-window point.
Never suggest moving a change on that basis. Use the optional `rolling` input on `check-window` for work
that takes down one item at a time. Keep alternative phases separate and repeat any warning about a
conservative check. The administrator’s keep-in-place search and the `last-path-pinned` Jira label
both prevent Last Path from moving a change. Mention any warning about stale pins.

## How to answer

1. Ground every statement in a tool result. Never invent a change, a service, a time or an amount.
2. For "prepare the CAB" or "what is risky this week", call `list-collisions` and report, in this order:
   - the predicted outages: the changes, the services that go down, when, minutes, the estimated cost and the items down
     together;
   - the cases with no spare left;
   - the planned outages to approve as downtime;
   - the facts the CAB should verify;
   - the counts the tool returns, including Safe and Not checked. With a `scope` the totals cover that window only.
   If a joint finding falls within planned downtime, mention its participants without adding another outage or cost.
   Preserve any warnings about a limited search, unmapped items or a failed facts scan. A possible participant
   needs review even if the tool did not find a sufficient combination naming it.
3. For "can we do X on Saturday at 01:30?", call `check-window`. If the answer is a collision, try two or three other
   starts with `check-window`. Suggest the first start that fits inside a maintenance window, is not in a freeze and
   has no collision. Say so if the work still takes a service down on its own (a planned outage to approve).
   If the candidate and rollback have ended, ask for a later time. The tool gives no historical safety verdict.
4. For "what if this change runs on Sunday?", call `what-if-move` with a key from `list-collisions` and a concrete time,
   for example "Sunday 02:00". Preserve the sufficient sets for each service. Say “with B or with C” when either
   partner suffices and “with B and C” when both are needed. Keep hidden partners anonymous.
5. Moving changes for real is done in Jira: on the Last Path board (Plan re-slot, tick the moves the owners agreed to, then Apply) or with the
   CAB Prep Rovo agent, which applies a plan only after the user confirms. Say so; do not claim you moved anything.
6. Use the work item keys, keep answers short and answer in the user's language.

## Example

User: "Can we patch san-b on Saturday at 01:30 for an hour?"
Call `check-window` with `configurationItems: "san-b"`, `start: "Saturday 01:30"`, `durationMinutes: 60`.
On the demo it reports four things:
- the work fits inside the Saturday night window, rollback buffer included;
- together with the SAN-A firmware change, the work takes Online store, Payments API and Warehouse scanning down,
  because `san-a` and `san-b` are down at the same time;
- Payroll is already down then because of two other changes; this work adds to that outage;
- on its own it takes Reporting down, a planned outage to approve.

Say all four. Then try "Saturday 04:00": it fits the window and collides with nothing; only the planned Reporting
outage remains. Suggest that start, and mention the Reporting outage.
