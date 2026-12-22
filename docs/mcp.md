# Last Path tools for Rovo and MCP

A coding agent can look up the items a release takes offline, check the requested time against Jira
and test the next start the engine suggests. Last Path predicts outages from the recorded service
map and schedule. A verdict does not approve or reserve a deployment.

## Connect a client

1. Install Last Path on the Jira site and make sure Rovo is available. Custom agents in Rovo Studio
   can use the tools. External access is off by default.
2. A site or organization admin opens **Atlassian Administration → Apps → Sites → your site →
   Connected apps → Last Path → Tools → Expose tools to MCP-compatible apps → Enable tools**.
   After an upgrade, check that every tool in the table below is enabled.
   See [Atlassian’s Rovo MCP reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/).
3. Add the remote server to an OAuth 2.1 MCP client. For Claude Code, run the command below. Sign in
   interactively and select the intended site.

   ```sh
   claude mcp add --transport http last-path https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd
   ```

   If a visibility check fails, follow this message from Last Path.

   > Jira could not confirm what you can see. Open Last Path once in Jira with this account, allow access if asked, then try again.

4. Give the agent the workflow. For Claude Code, copy the [coding-agent skill](../skills/last-path-cab/SKILL.md) to
   `.claude/skills/last-path-cab/SKILL.md` in your repository. Other clients can load the same file as instructions.
5. Run `tools/list`. These are production names. Use the returned names in other environments
   (for example `check-window_development`). The caller's Jira visibility still applies.
   The client receives the results. Check [privacy and retention](../PRIVACY.md) first.

## Try the eleven tools on the demo

Use the [reset demo](../src/engine/demo.js) before applying a plan. Start with the first row. For the two calls using `ITC-1`,
substitute the visible key for the `pay-db-2` patch returned in `changes`. Send the second column
as the `arguments` object of `tools/call`.

| Tool | Arguments | What to check |
|---|---|---|
| `list-collisions` | `{"scope":"Saturday"}` | Compare overlap warnings with joint outages. Omit scope for the whole schedule. |
| `explain-change` | `{"issueKey":"ITC-1"}` | Identify the Payroll combination and the overlapping minutes. |
| `find-items` | `{"query":"storage array b"}` | Look up `san-b`, its services and the redundancy groups it belongs to. Omit `query` to browse the map. |
| `deployment-gate` | `{"configurationItems":"web-4","start":"Saturday 04:00","durationMinutes":60}` | Expect `fail` for Online store. Check `nextStart` at Sunday 00:00 before considering it. |
| `check-window` | `{"configurationItems":"san-b","start":"Saturday 01:30","durationMinutes":60}` | Separate the new SAN collision from existing Payroll and SSO outages. Reporting is planned downtime. |
| `suggest-safe-start` | `{"configurationItems":"web-4","earliestStart":"Saturday 03:00","durationMinutes":60}` | The first option is Sunday at midnight. Recheck its ISO start before deployment. |
| `what-if-move` | `{"issueKey":"ITC-1","newStart":"Saturday 03:00"}` | Test a different time for the patch without counting the old booking twice. |
| `map-health` | `{}` | Look for Reporting's single points of failure and the eight highest-impact items. Pass `service` by name or id for its item ids. |
| `propose-reslot` | `{}` | Compare `before` and `after`, then inspect the move sequence and reasons. Nothing has moved. |
| `look-back` | `{"days":90}` | An invented quarter: 232 changes, 122 overlap warnings, 4 joint outages. Every key starts with `SAMPLE-`. |
| `draft-service-map` | `{"map":"type,id,name,extra\nservice,invoicing,Invoicing,\ndepends,invoicing,g-core"}` | One new service on the existing core switches, waiting for review in setup. Discard it there. |

### Check a deployment

Use `find-items` to look up words from an id, item type, location or service. Confirm which items go
down. A service's dependencies are only candidates. Pass their comma-separated ids in
`configurationItems` and the duration of the whole job before rollback in `durationMinutes`.
For four servers at 30 minutes each, one at a time, pass `120` and `batchSize: "1"`. The gate,
window check and start search accept a positive batch count or a percentage such as `"25%"`,
rounded up. The last two also accept `rolling: true` for one at a time. Omit both for simultaneous work.

Use a local weekday and time, `YYYY-MM-DD HH:mm` in the site zone, or an ISO instant with offset or Z.
Outside the demo, a weekday time already past today means next week. Use explicit offsets when clocks change.

Read `gate` and `reasons` together.

| Gate | Reason codes | Response |
|---|---|---|
| `pass` | None | The check found no blocker. Follow normal approvals. |
| `fail` | `outage`, `no-redundancy`, `planned-outage`, `freeze`, `outside-window` | Stop. Review the risk or try another time. |
| `review` | `existing-outage`, `incomplete-check`, `not-checked` | Stop for a person. Verify existing risks, missing items and warnings. |

An unknown item requires review. A failed check can also include reasons that need a person's attention.
When `nextStart` is present, recheck its `start` with the gate. A null value offers no alternative.
Use `check-window` for the full breakdown of new and existing risks.

### Find a start

For a visible Jira change, call `suggest-safe-start` with `{"issueKey":"ITC-1"}`. The search removes
the original booking and uses the change's items, duration, batch and rollback. For new work supply
`configurationItems` and `durationMinutes` instead. Use `earliestStart` for a lower bound.

The [search](../src/backend/planningTools.js) offers up to three starts, one per opening, with room
for rollback and no overlap with a freeze. [Weekly rules](../src/backend/windows.js) cover four weeks
from now or the lower bound, whichever is later. The demo uses fixed windows. A last-path note is
informational. A joint outage or joint loss of redundancy rules out a start.

The default `acceptPlannedOutage: "no"` also rules out work that takes a service down by itself.
If the team explicitly accepts that downtime for the search, use `"yes"`. Report the affected
services in `acceptedPlannedOutages`. The verdict remains `planned-outage` for that work. Check
existing outages separately and get the required approvals. An empty `starts` array offers no slot.

### Draft a service map

The agent that reads your infrastructure code already knows which servers exist. `draft-service-map` lets it write that down:
pass CSV or JSON in `map` and where it came from in `source`. A draft adds or updates entries by id and can point to items
already on the map.

```csv
type,id,name,extra
service,invoicing,Invoicing,
ci,inv-db-1,Invoicing database 1,type=Database
ci,inv-db-2,Invoicing database 2,type=Database
group,g-inv-db,Invoicing databases,
member,g-inv-db,inv-db-1
member,g-inv-db,inv-db-2
depends,invoicing,g-inv-db
depends,invoicing,g-core
```

Repeating an item only to point at it is safe: its saved name, type and data centre stay. A new group with the same members
and minimum as a saved one is not added twice. The draft points to the saved group, and `reusedGroups` names it.
A draft that knows less than the map does not remove detail: if the saved database pair also names the storage each copy
needs and the draft lists only the databases, the saved members stay and `keptGroups` names the group. If the draft makes a
service need two items that cover for each other on the map, a warning names the group to depend on instead.
`schedule` compares the verdicts before and after. `newlyDown` names each service the draft adds to an outage, with the time,
`noLongerDown` names the ones that leave it and `noLongerChecked` the ones that are not on the new map.

The reply lists what the draft adds and changes, each new group with its minimum, and how the verdicts on the current
schedule would change. Here the minimum is missing, so the draft assumes that one database is enough and says so. Errors
come back with their line. The draft waits in **Last Path setup → Service map** for a Jira administrator, who sees the
usual preview before adding it.

### Look back at closed changes

`look-back` replays past changes against today's map. An administrator first runs it in **Last Path setup → Changes and
windows**, which saves the search. The tool then repeats that search with the caller's own Jira access for 30, 90 or 180
`days`. It uses planned times, so it says what the calendar allowed. It cannot tell whether an outage happened.

## What each tool can save

Ten of the eleven [manifest](../manifest.yml) tools are GET actions. `draft-service-map` is a CREATE action: it saves
a draft in Forge storage and cannot change the map in use. No tool writes to Jira or Assets. Reads can
refresh the app’s schedule cache. Proposing can save a one-hour plan in Forge storage for the proposer.
The board and CAB Prep can apply a plan after confirmation and permission checks. CAB Prep's
`apply-reslot`, `set-change-window` and `create-cab-pack` actions stay outside MCP.

The [action response](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/)
is text. Read the prose and then the single final fenced `json` block. It includes `tool`, `ok`,
`verdict`, `warnings` and `truncated`, plus the fields relevant to the call. A refusal has `ok: false`
and an `error` object with `code`, `field` and `retryable`. Only `time-limit` and `jira-unavailable`
are retryable. Warnings, missing data and truncated answers need review even on a successful call.

Prose uses local time. The [JSON](../src/backend/toolReport.js) gives UTC instants and the site
`zone`. For a job, `end` is the finish time and `rollbackEnd` includes the buffer. Risk intervals
already include relevant rollback. For an `unfixed` existing outage, `minutes` spans the possible
overlap and `maxMinutes` bounds the predicted downtime. Costs are rounded estimates at the stated rates.
Read `totals.calendarWarnings` for the plain calendar count and `item` or `items` in map health.
The original `naive`, `ci` and `cis` fields remain available.
The [coding-agent skill](../skills/last-path-cab/SKILL.md) includes parsing and pre-deploy checks.

## Evidence

The [production run of 22 December 2026 (UTC)](mcp-live-run-2026-12-22.json) called version 4.3 through a standard
MCP client. All eleven tools passed, and so did the expected `unknown-item` refusal for `web-9`. The server listed
ten tools with `readOnlyHint: true`. The eleventh, `draft-service-map`, stores a draft for an administrator to review.
The [version 4.2 run](mcp-live-run-2026-12-21.json) stays for comparison. On 21 December an [outside coding agent](mcp-external-agent-2026-12-21.md)
checked a storage deployment with an earlier version. It had to try two times by hand; `suggest-safe-start` now
accepts the work's own planned downtime and answers that question in one call.

[15 questions to the Rovo agent](agent-eval.md), compared with the engine, cover the same tools from the chat side.

The [offline tests](../test/mcp-live.test.mjs) use simulated transport. To check a deployed release,
a reviewer with permission to edit the fictional demo changes can run `node scripts/mcp-live-test.mjs`
from the repository on a demo-only site. Approve the URL in `.forge/mcp-live/AUTH_URL.txt`. Use an
optional private working folder as the argument. The [client](../scripts/mcp-live-test.mjs) checks
all eleven tools plus one expected `unknown-item` refusal for `web-9`, recording the server response
including any `isError` flag. It saves diagnostics as `result.json` there. A complete run also writes
`docs/mcp-live-run-YYYY-MM-DD.json` (UTC), preserving any same-day predecessor in the working folder.
Review the transcript for names, visible keys, times and plan details before sharing it. No token
is written to the transcript.
