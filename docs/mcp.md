# Last Path tools for Rovo and MCP

A coding agent can look up the items a release takes offline, check the requested time against Jira
and test the next start the engine suggests. Last Path predicts outages from the recorded service
map and schedule. A verdict does not approve or reserve a deployment.

## Connect a client

1. Install Last Path on the Jira site and make sure Rovo is available. Custom agents in Rovo Studio
   can use the tools. External access is off by default.
2. A site or organization admin opens **Atlassian Administration → Apps → Sites → your site →
   Connected apps → Last Path → Tools → Expose tools to MCP-compatible apps → Enable tools**.
   Check that both new tools are enabled for this installation after upgrading.
   See [Atlassian’s Rovo MCP reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/).
3. Add the remote server to an OAuth 2.1 MCP client. For Claude Code, run the command below. Sign in
   interactively and select the intended site.

   ```sh
   claude mcp add --transport http last-path https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd
   ```

   If a visibility check fails, follow this message from Last Path.

   > Jira could not confirm what you can see. Open Last Path once in Jira with this account, allow access if asked, then try again.

4. Run `tools/list`. These are production names. Use the returned names in other environments
   (for example `check-window_development`). The caller's Jira visibility still applies.
   The client receives the results. Check [privacy and retention](../PRIVACY.md) first.

## Try the nine tools on the demo

Use the [reset demo](../src/engine/demo.js) before applying a plan. Start with the first row. For the two calls using `ITC-1`,
substitute the visible key for the `pay-db-2` patch returned in `changes`. Send the second column
as the `arguments` object of `tools/call`.

| Tool | Arguments | What to check |
|---|---|---|
| `list-collisions` | `{"scope":"Saturday"}` | Compare calendar warnings with joint outages. Omit scope for the whole schedule. |
| `explain-change` | `{"issueKey":"ITC-1"}` | Identify the Payroll combination and the overlapping minutes. |
| `find-items` | `{"query":"storage array b"}` | Look up `san-b` and its services. Omit `query` to browse the map. |
| `deployment-gate` | `{"configurationItems":"web-4","start":"Saturday 04:00","durationMinutes":60}` | Expect `fail` for Online store. Check `nextStart` at Sunday 00:00 before considering it. |
| `check-window` | `{"configurationItems":"san-b","start":"Saturday 01:30","durationMinutes":60}` | Separate the new SAN collision from existing Payroll and SSO outages. Reporting is planned downtime. |
| `suggest-safe-start` | `{"configurationItems":"web-4","earliestStart":"Saturday 03:00","durationMinutes":60}` | The first option is Sunday at midnight. Recheck its ISO start before deployment. |
| `what-if-move` | `{"issueKey":"ITC-1","newStart":"Saturday 03:00"}` | Test a different time for the patch without counting the old booking twice. |
| `map-health` | `{}` | Look for Reporting's single points of failure and the eight highest-impact items. Pass `service` by name or id for its item ids. |
| `propose-reslot` | `{}` | Compare `before` and `after`, then inspect the move sequence and reasons. Nothing has moved. |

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

## What is read-only

All nine [manifest](../manifest.yml) tools are GET actions. None writes to Jira or Assets. Reads can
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

The [production run on 21 December 2026](mcp-live-run-2026-12-21.json) called version 4.2 through a standard
MCP client. All nine tools passed, and so did the expected `unknown-item` refusal for `web-9`. The server listed
each tool with `readOnlyHint: true`. Earlier that day an [outside coding agent](mcp-external-agent-2026-12-21.md)
checked a storage deployment with the previous version. It had to try two times by hand; `suggest-safe-start` now
accepts the work's own planned downtime and answers that question in one call.

[15 questions to the Rovo agent](agent-eval.md), compared with the engine, cover the same tools from the chat side.

The [offline tests](../test/mcp-live.test.mjs) use simulated transport. To check a deployed release,
a reviewer with permission to edit the fictional demo changes can run `node scripts/mcp-live-test.mjs`
from the repository on a demo-only site. Approve the URL in `.forge/mcp-live/AUTH_URL.txt`. Use an
optional private working folder as the argument. The [client](../scripts/mcp-live-test.mjs) checks
all nine tools plus one expected `unknown-item` refusal for `web-9`, recording the server response
including any `isError` flag. It saves diagnostics as `result.json` there. A complete run also writes
`docs/mcp-live-run-YYYY-MM-DD.json` (UTC), preserving any same-day predecessor in the working folder.
Review the transcript for names, visible keys, times and plan details before sharing it. No token
is written to the transcript.
