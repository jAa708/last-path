# Last Path tools for Rovo and MCP

A coding agent can check a release before booking it. The Jira board's engine checks the recorded
map and schedule. A verdict does not approve or reserve a deployment.

## Connect a client

1. Install Last Path on the Jira site and make sure Rovo is available. Custom agents in Rovo Studio
   can use the tools. External access is off by default.
2. A site or organization admin opens **Atlassian Administration → Apps → Sites → your site →
   Connected apps → Last Path → Tools → Expose tools to MCP-compatible apps → Enable tools**.
   Enable the tools for this installation. See [Atlassian’s Rovo MCP reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/).
3. Add this remote server to an OAuth 2.1 MCP client and approve the correct site in the consent screen.

   ```text
   https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd
   ```

4. Run `tools/list`. These are production names. Use the returned names in other environments
   (for example `check-window_development`). The caller's Jira visibility still applies.
   The client receives the results. Check [privacy and retention](../PRIVACY.md) first.

## Judge walkthrough

Use a reset demo before applying a plan. Start with the first row. For the two calls using `ITC-1`,
substitute the visible key for the `pay-db-2` patch returned in `changes`. Send the second column
as the `arguments` object of `tools/call`.

| Tool | Arguments | What to check |
|---|---|---|
| `list-collisions` | `{"scope":"Saturday"}` | Compare calendar warnings with joint outages. Omit scope for the whole schedule. |
| `explain-change` | `{"issueKey":"ITC-1"}` | Identify the Payroll combination and the overlapping minutes. |
| `check-window` | `{"configurationItems":"san-b","start":"Saturday 01:30","durationMinutes":60}` | Separate the new SAN collision from existing Payroll and SSO outages. Reporting is planned downtime. |
| `suggest-safe-start` | `{"configurationItems":"web-4","earliestStart":"Saturday 03:00","durationMinutes":60}` | The first option is Sunday at midnight. Recheck its ISO start before deployment. |
| `what-if-move` | `{"issueKey":"ITC-1","newStart":"Saturday 03:00"}` | Test a different time for the patch without counting the old booking twice. |
| `map-health` | `{}` | Look for Reporting's single points of failure and the eight highest-impact items. Pass `service` by name or id for its item ids. |
| `propose-reslot` | `{}` | Compare `before` and `after`, then inspect the move sequence and reasons. Nothing has moved. |

`configurationItems` takes comma-separated map item ids. A service alone cannot identify what goes
down. Pass whole minutes before rollback. Both new-work tools accept `batchSize` as a positive count
or percentage string rounded up, for example `"25%"`. Omit it for all together. Use `YYYY-MM-DD HH:mm`
in the site zone or an ISO instant with offset or Z. Use explicit offsets at clock changes.

The search checks the earliest allowed start in each of up to three distinct openings. It considers
the supplied lower bound, window openings and the ends of freezes and buffered changes. It covers
weekly windows over four weeks from that bound or today, whichever is later. The demo uses its
fixed windows. Work and rollback must fit together. Any outage or loss of redundancy caused by
the work disqualifies a start, including a solo last-path note. Check existing outages
separately. An empty `starts` array offers no slot.

## What is read-only

All seven [manifest](../manifest.yml) tools are GET actions. None writes to Jira or Assets. Reads can
refresh the app’s schedule cache. Proposing can save a one-hour plan in Forge storage for the proposer.
Only the board or CAB Prep's separate **UPDATE** action in Rovo can apply moves after confirmation and
permission checks. Creating a CAB pack is also outside MCP.

The [action response](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/)
is text. Read the prose and then the single final fenced `json` block. It includes `tool`, `ok`,
`verdict`, `warnings` and `truncated`, plus the fields relevant to the call. Timestamps are ISO UTC,
with the site `zone` alongside. Costs are rounded dollar estimates at the stated rate basis.
Never treat transport success, missing results, abbreviated lists or incomplete searches as clearance.
The [coding-agent skill](../skills/last-path-cab/SKILL.md) includes parsing and pre-deploy checks.

## Evidence

The [archived four-tool run](mcp-live-run-2026-12-21.json) records an older development build.
The [offline tests](../test/mcp-live.test.mjs) use simulated transport. Neither verifies this release
on production. After deployment, a reviewer with permission to edit the fictional demo changes can
run `node scripts/mcp-live-test.mjs` from the repository on a demo-only site. Approve the URL in
`.forge/mcp-live/AUTH_URL.txt`. Use an optional private working folder as the argument. The client
checks all seven replies and saves diagnostics as `result.json` there. A complete run also writes
`docs/mcp-live-run-YYYY-MM-DD.json` (UTC), preserving any same-day predecessor in the working folder.
Review the transcript for names, visible keys, times and plan details before sharing it. No token
is written to the transcript.
