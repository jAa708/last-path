# An outside agent plans a deployment with Last Path's MCP tools

On 21 December 2026 a general-purpose coding agent (Claude Code, connected to Last Path's MCP server at
`https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd` over OAuth, production app, demo project ITC)
got a platform team's question and nothing else. It was told to use only the `last-path` MCP tools: no files, no
other tools, no web, and no changes in Jira.

> "We want to take the storage array san-b down for a firmware update this Saturday at 01:30 for one hour. Is that
> safe? If it is not, what is the first safe time inside our maintenance windows, and what else is already risky on
> Saturday night that the CAB should know about? Do not change anything in Jira."

## The calls it made

| # | Tool | Arguments | Verdict in the JSON block |
|---|---|---|---|
| 1 | `check-window` | `{"configurationItems": "san-b", "durationMinutes": 60, "start": "Saturday 01:30"}` | `outage`, about $148,500 at risk |
| 2 | `suggest-safe-start` | `{"configurationItems": "san-b", "durationMinutes": 60, "earliestStart": "Saturday 01:30"}` | `planned-outage`, no start (san-b alone takes Reporting down) |
| 3 | `list-collisions` | `{"scope": "Saturday"}` | `outage`: 3 outages, up to $101,700 |
| 4 | `map-health` | `{"service": "Reporting"}` | single points of failure dwh-1 and san-b |
| 5 | `check-window` | `{"configurationItems": "san-b", "durationMinutes": 60, "start": "Saturday 03:00"}` | `planned-outage` only: no combination with scheduled work |
| 6 | `check-window` | `{"configurationItems": "san-b", "durationMinutes": 60, "start": "Saturday 00:00"}` | `planned-outage` only: no combination with scheduled work |

It read the JSON block at the end of each answer for the verdict, the times and the amounts.

## Its answer to the team (verbatim)

1. **Not safe.** Taking san-b down on Sat 26 Dec from 01:30 to 02:30 (plus 30 min rollback) collides with ITC-2, the
   san-a work. Together they cut every path for Online store, Payments API, Warehouse scanning and Payroll from 01:30
   to 03:00. That puts about $148,500 at risk, using the tool's illustrative rates.
2. **No time is fully safe.** san-b and dwh-1 are single points of failure for Reporting, so Reporting goes down
   whenever san-b is down. `suggest-safe-start` returned no start and the verdict "planned-outage".
3. **First clean start if you accept Reporting downtime: Sat 00:00**, which is when the Saturday night window opens;
   with rollback it runs to 01:30. Sat 03:00 (to 04:30) is also clean. At both times nothing combines with san-b into
   an outage, and only Reporting goes down. While san-b is down, Payroll, Online store, Payments API and Warehouse
   scanning have their last path through san-a.
4. **Already risky on Saturday, without san-b:**
   - ITC-5 + ITC-6 + ITC-7 take down Online store from 04:10 to 05:30 (about $60,000).
   - ITC-3 + ITC-4 take down Customer login (SSO) and HR portal for up to 70 min, somewhere between 00:00 and 06:00
     (up to $35,700). Each needs only 40 minutes, so setting exact times could clear this.
   - ITC-1 + ITC-2 take down Payroll from 01:30 to 03:00 (about $6,000).
   - ITC-8 + ITC-9 leave Payroll and Email with no spare from 03:30 to 04:30: only ad-dc-3 is left.
5. **For the CAB:** 22 changes are tracked: 3 predicted outages (up to $101,700), 1 case with no redundancy left, and
   13 safe. The tool shortened its response, so check the full Last Path board. Also confirm whether the redundancy
   groups need only 1 of 2 items up: Store database, Load balancers, Internet uplinks, Core switches and DNS servers.
   If any needs both up, the tool predicts more outages.
6. Nothing was changed in Jira. Every check reported "Nothing was saved", and I did not use `propose-reslot`.

## How we checked it

Every figure above appears in the tool results it received (times, keys, $148,500, $101,700, $60,000, $35,700,
$6,000, ad-dc-3, the five groups). Nothing in Jira changed. One thing we learned: because san-b alone always takes
Reporting down, `suggest-safe-start` had no fully safe start to offer, and the agent probed two times by hand. Version
4.2 adds an option to search for starts that accept the work's own planned outage, so an agent gets that answer in one
call.
