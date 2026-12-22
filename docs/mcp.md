# Last Path tools for Rovo and MCP

A coding agent or your MCP client can ask Last Path before you deploy. Look up the items the release takes offline,
check the requested time against Jira and test any suggested start. Last Path predicts outages from the recorded service
map and schedule. A verdict does not approve or reserve a deployment.
Check `ok` in the final JSON block. A tool refusal may arrive with MCP `isError: false`.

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
| `list-collisions` | `{"scope":"Saturday"}` | Compare overlap warnings with joint outages. Omit `scope` for the whole schedule. Set `includeNotes: true` for all no-spare notes. |
| `explain-change` | `{"issueKey":"ITC-1"}` | Identify the Payroll combination and the overlapping minutes. |
| `find-items` | `{"query":"storage array b"}` | Look up `san-b`, its services and the redundancy groups it belongs to. Omit `query` to browse the map. |
| `deployment-gate` | `{"configurationItems":"web-4","start":"Saturday 04:00","durationMinutes":60}` | Expect `fail` for Online store. Check `nextStart` at Sunday 00:00 before considering it. |
| `check-window` | `{"configurationItems":"san-b","start":"Saturday 01:30","durationMinutes":60}` | Separate the new SAN collision from existing Payroll and SSO outages. Reporting is planned downtime. |
| `suggest-safe-start` | `{"configurationItems":"web-4","earliestStart":"Saturday 03:00","durationMinutes":60}` | The first option is Sunday at midnight. Recheck its ISO start before deployment. |
| `what-if-move` | `{"issueKey":"ITC-1","newStart":"Saturday 03:00"}` | Test a different time for the patch without counting the old booking twice. |
| `map-health` | `{}` | Look for Reporting's single points of failure and the eight highest-impact items. Pass `service` by name or id for its item ids. |
| `propose-reslot` | `{}` | Compare `before` and `after`, then inspect the move sequence and reasons. Use `scope` for one named window. Nothing has moved. |
| `look-back` | `{"days":90}` | An invented quarter: 232 changes, 122 overlap warnings, 4 joint outages. Every key starts with `SAMPLE-`. |
| `draft-service-map` | `{"map":"type,id,name,extra\nservice,invoicing,Invoicing,\ndepends,invoicing,g-core"}` | One new service on the existing core switches, waiting for review in setup. Discard it there. |

### Check a deployment

Use `find-items` to look up words from an id, item type, location or service. Confirm which items go
down. A service's dependencies are only candidates. Pass their comma-separated ids in
`configurationItems` and the duration of the whole job before rollback in `durationMinutes`.
For four servers at 30 minutes each, one at a time, pass `120` and `batchSize: "1"`. The gate,
window check and start search accept a positive batch count or a percentage such as `"25%"`,
rounded up. All three accept `rolling: true` for one at a time. Omit both for simultaneous work.

Use a local weekday and time, `YYYY-MM-DD HH:mm` in the site zone, or an ISO instant with offset or Z.
Always include a clock time, for example `tomorrow 09:00`. Outside the demo, a weekday time already past today means
next week. "Next" plus today's weekday means seven days later. Use explicit offsets when clocks change.

For an already booked job, give `issueKey` alone to `deployment-gate` or `check-window`. The booked items, start, duration,
batch and rollback are used and its original booking is removed from the comparison. Supplied items, start, duration and mode
override these defaults. All actions that take a Jira key also accept lowercase keys and Jira `/browse/` links.
If you omit the key and a visible booking names the same items during the requested time, the reply asks you to confirm whether it is the same job.

Read `gate` and `reasons` together.

| Gate | Reason codes | Response |
|---|---|---|
| `pass` | None | The check found no blocker. When `nextStep` is `create-change`, create the Jira change now so the next check can see it. Follow normal approvals. |
| `fail` | `outage`, `no-redundancy`, `planned-outage`, `freeze`, `outside-window` | Stop. Review the risk or try another time. |
| `review` | `existing-outage`, `same-item`, `minimum-not-stated`, `minimum-not-confirmed`, `default-windows`, `incomplete-check`, `not-checked` | Stop for a person. Verify existing risks, missing items and warnings. |

An unknown item requires review. Call `find-items` to look it up. A service name in `configurationItems` returns its candidate items so you can confirm which ones go down. A failed check can also include reasons that need a person's attention.
The gate never passes when it lacks the facts. It asks for review when no change is tracked yet, when Jira was last read in full more
than two hours ago, when overlapping work lacks mapped items, when a change on the same services is overdue, has no usable dates or names its items only in the title, and
when the answer depends on a minimum nobody confirmed. `scheduleReadAt` gives the time of the last full read.
When `nextStart` is present, recheck its `start` with the gate. A null value offers no alternative.
Use `check-window` for the full breakdown of new and existing risks. `sameItem` lists warnings in that reply and in
`explain-change` and the change sidebar data. The overlap check includes rollback and gives no key, title or item for work you cannot see.

For daytime deployments, a Jira administrator opens **Last Path setup → Changes and windows**, sets the team's weekday and daytime hours under maintenance windows, and saves.
`minimum-not-stated` means the work leaves a group with the number Last Path assumed because the map gives none. Ask the owner if that
many can carry the load, then set the minimum in the map or confirm it on the board. `minimum-not-confirmed` means the recorded minimum needs the
owner's confirmation before an otherwise clear gate can pass. An administrator can mark that fact on the board for 90 days
or until the group changes. `toConfirm` carries the questions in the gate, detailed window check and change explanation.
The gate requires a confirmed minimum for a deployment decision. The board assesses the schedule using the stated minimum.

Until the examples are confirmed, work outside them gets `default-windows` review. After any explicit save, work outside the saved hours fails the gate.

### Find a start

For a visible Jira change, call `suggest-safe-start` with `{"issueKey":"ITC-1"}`. The search removes
the original booking and uses the change's items, duration, batch and rollback. For new work supply
`configurationItems` and `durationMinutes` instead. Use `earliestStart` for a lower bound.
A blank string or null leaves an optional input unset. Yes and no fields accept any letter case, and also true and false.

The [search](../src/backend/planningTools.js) offers up to three starts, one per opening, with room
for rollback and no overlap with a freeze. [Weekly rules](../src/backend/windows.js) cover four weeks
from now or the lower bound, whichever is later. The demo uses fixed windows. A no-spare note is
informational. A joint outage or joint lost spare rules out a start. The search lists starts without a same-item booking first.
If it returns a start that shares an item with another booking, `starts[].sameItem: true` marks that start for review.
The top-level `sameItem` lists bookings found during the search. If all returned starts have that warning, the verdict is `same-item`,
except when the work's accepted outage already makes the verdict `planned-outage`. Review those starts before using them.

The default `acceptPlannedOutage: "no"` also rules out work that takes a service down by itself.
If the team explicitly accepts that downtime for the search, use `"yes"`. Report the affected
services in `acceptedPlannedOutages`. The verdict remains `planned-outage` for that work. Check
existing outages separately and get the required approvals. An empty `starts` array offers no slot.

### Draft a service map

The agent that reads your infrastructure code already knows which servers exist. `draft-service-map` lets it write that down:
pass CSV or JSON in `map` and where it came from in `source`. One enclosing Markdown code fence is accepted. A draft adds or updates entries by id and can point to items
already on the map. In JSON, use `cis`, groups with `of` arrays and services with `structure`. Use `ci:<id>` and `grp:<id>`
for item and group references in `of` and `structure`.

```csv
type,id,name,extra
service,invoicing,Invoicing,
ci,inv-db-1,Invoicing database 1,type=Database
ci,inv-db-2,Invoicing database 2,type=Database
group,g-inv-db,Invoicing databases,k=1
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
`noLongerDown` names the ones that leave it and `noLongerChecked` the ones absent from the new map. `schedule.outageSummary` gives the counts and names existing outages that extend to more services. `newlyDown[].partOfExistingOutage` marks those services.

The reply lists what the draft adds and changes, each new group with its minimum, and how the verdicts on the current
schedule would change. It also repeats what each service needs, so you can check that it was read as you meant. The last
column of a group row is its minimum, `k=1` here. Leave it empty if nobody knows it. The draft then assumes that one is
enough and says so. Errors and ignored values come back with their line.

A saved draft returns `verdict: "draft-saved"` and waits 14 days in **Last Path setup → Service map** for a Jira
administrator, who sees the usual preview before adding it. Its items count for the other tools only after that. Each
person can have one draft waiting. A new one replaces it and names its services in `replacedDraft.services`.

### Look back at closed changes

`look-back` replays past changes against today's map. An administrator first runs it in **Last Path setup → Changes and
windows**, which saves the search. The tool then repeats that search with the caller's own Jira access for 30, 90 or 180
`days`. It uses planned times, so it says what the calendar allowed. It cannot tell whether an outage happened.
When a closed change lists no items, `look-back` reads the ones its title names. `readFromTitle` counts those changes and
`itemsFromTitle` marks them in each finding. `findings[].serviceMinutes` gives each service’s name and minutes,
with `unfixed: true` for an upper bound. `minutes` and `outageMinutes` still add up durations across services.
Downtime and cost estimates can include simultaneous rollback.

### Plan a window or try a move

`propose-reslot.scope` accepts the same unique name or ID as `list-collisions.scope`. The reply's `scope` names the
selected window. Only bookings in it can move. Destinations and the before/after totals use the complete schedule.
An empty scope keeps the entire schedule in view. An unknown or ambiguous scope returns `unknown-window`.
`nothing-to-fix` with `ok: true` means the checked changes have no joint outage or combination with no spare.
Each proposed move includes a short `title` and a `confirmation` line with its key, title, old time and new time.
In Rovo, `apply-reslot.confirmedMoves` accepts those lines or the older key and target time format.
`list-collisions.facts` returns up to five questions. The board can show up to eight.

For `what-if-move`, `schedule.before.servicesWithNoSpare` and `schedule.after.servicesWithNoSpare` count distinct
services in joint no-spare findings. `schedule.newNoSpare` lists the affected services and changes when a move
increases the number of no-spare combinations or services. The preview can return `no-redundancy` for that effect
even when the moved change itself has no joint risk at its destination.

## What each tool can save

Ten of the eleven [manifest](../manifest.yml) tools are GET actions. `draft-service-map` is a CREATE action: it saves
a draft in Forge storage and cannot change the map in use. No tool writes to Jira or Assets. Reads can
refresh the app’s schedule cache. Proposing can save a one-hour plan in Forge storage for the proposer.
The board and CAB Prep can apply a plan after confirmation and permission checks. CAB Prep's
`apply-reslot`, `set-change-window` and `create-cab-pack` actions stay outside MCP.

The [action response](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/)
is text. Read the prose and then the single final fenced `json` block. It includes `tool`, `ok`,
`verdict`, `warnings` and `truncated`, plus the fields relevant to the call. A refusal has `ok: false`
and an `error` object with `code`, `field` and `retryable`. `time-limit`, `jira-unavailable`, `map-changed`, `draft-unavailable`
and an unexpected `failed` error can be retried. `schedule-too-large` asks you to reduce the schedule before planning again. `no-map` means there is no service map yet and
`no-changes` that nothing is tracked. In `list-collisions`, `truncated` means that a finding was left out, while
`omittedSafe` only counts safe changes without their details. `lastPathTotal` counts all information-only notes, and
`lastPaths` contains the first three by default. `includeNotes: true` requests all notes up to the reply size limit.
A shorter notes list alone does not set `truncated`. Warnings, missing data and truncated answers need review
even on a successful call.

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
ten tools with `readOnlyHint: true`. The eleventh, `draft-service-map`, stores a draft for an administrator to review. In that run a stored draft answered
`unchecked` with its `draftId`; we repeated it on the final build that day and it answers `draft-saved`.
The [version 4.2 run](mcp-live-run-2026-12-21.json) stays for comparison. On 21 December an [outside coding agent](mcp-external-agent-2026-12-21.md)
checked a storage deployment with an earlier version. It had to try two times by hand; `suggest-safe-start` now
accepts the work's own planned downtime and answers that question in one call.

[15 questions to the Rovo agent](agent-eval.md), compared with the engine, cover the same tools from the chat side.

The shortest one to read is [a coding agent asked to deploy to web-4](mcp-agent-run-2026-12-22.md): one call, a refusal with reasons, and the next start.

The [offline tests](../test/mcp-live.test.mjs) use simulated transport. To check a deployed release,
a reviewer with permission to edit the fictional demo changes can run `node scripts/mcp-live-test.mjs`
from the repository on a demo-only site. Approve the URL in `.forge/mcp-live/AUTH_URL.txt`. Use an
optional private working folder as the argument. The [client](../scripts/mcp-live-test.mjs) checks
all eleven tools plus one expected `unknown-item` refusal for `web-9`, recording the server response
including any `isError` flag. It saves diagnostics as `result.json` there. A complete run also writes
`docs/mcp-live-run-YYYY-MM-DD.json` (UTC), preserving any same-day predecessor in the working folder.
Review the transcript for names, visible keys, times and plan details before sharing it. No token
is written to the transcript.
