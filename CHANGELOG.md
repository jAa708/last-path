# Changelog

Last Path was built for Codegeist 2026. The public repository uses squashed snapshots. Dates use UTC−5.
[Forge production versions](https://developer.atlassian.com/platform/forge/versions/) count deployments to
production, with the major number increasing for changes such as adding or removing permission scopes.

## Version 4.3 · 21-Dec-2026
- **Look back.** Replay the changes you closed in the last 30, 90 or 180 days against today's map and list the joint outages
  the calendar allowed. Read-only, in setup, in Rovo and over MCP. The demo includes an invented quarter.
- **Map drafts.** A coding agent or CAB Prep writes a service map from infrastructure code, a wiki page or a description. Last
  Path validates it, says which minimums it assumed and how the verdicts would change, and leaves it in setup for an
  administrator, who sees what each service needs and how many of each group must stay up before using it. A draft that only
  mentions an item keeps its saved name, type and data centre. A group that is already on the map, with the same members or
  more detail, stays as it is. If a new map predicts fewer outages, the preview says that only the map changed.
  The item search also lists the redundancy groups each item belongs to, so an agent can reuse them. The preview names the
  services that a new map adds to an outage, and when.
- **Rovo skills.** *Vet a deployment*, *prepare the CAB*, *move changes safely* and *map a service* are packaged steps that
  declare the actions they may use.
- **Fewer false "Safe" answers.** The panel, the board, the agent and the gate now say *Not checked* or name the problem when:
  - another change on the same services has incomplete or invalid dates in Jira;
  - a change, or its rollback, runs into a freeze;
  - its rollback ends after the maintenance window closes;
  - an item is in the catalog but no service on the map depends on it;
  - an earlier change on the same services was due to end and is still open in Jira.
- **A clearer board.** It opens on the first confirmed outage of the week. Pairs that only overlap are called *overlap
  warnings*. A step that needs the rest of the plan says *Part of the fix*. The board says when setup still uses the
  default maintenance windows.
- A device inventory pasted as a map gets directions for turning it into one.
- In the sidebar, services left with no spare in the same hours share one short list.
- When a busy page loses a request, the screens ask again once (never for something that edits Jira or the settings) and then
  say what to do in plain words.
- The deployment gate accepts work whose own downtime is agreed and then asks for a person's review, takes rolling jobs, names
  the items it could not find and says when a service has no spare while the work runs. When no start can avoid the downtime,
  it says so and how to check again once that downtime is agreed.
- The tools understand "tonight 22:00", "tomorrow morning" and "next Saturday", and find items from everyday words.
- `what-if-move` compares the whole schedule before and after the move.
- CAB Prep applies your latest plan from its confirmed times. The confirmation card no longer shows a plan id.
- A fourth public incident pattern: two database nodes under maintenance at once (November 2026).

## Version 4.2 · 21-Dec-2026
- **New board.** This week’s problems come first, one at a time, with the paths that fail. *Play the night* moves along
  the timeline and shows each path going dark and the service that falls with it.
- **Since you last looked.** The board lists new and cleared risks and moved changes since your last visit.
- **Find a safe time from the sidebar.** See up to three starts for one change and move it there, whether its dates live in
  Jira or in Last Path. When you edit a time, *Check first* shows the result before saving.
- **Import a file.** Choose or drop a CSV or JSON map ([samples](samples/README.md)). The preview says what changes on the map and in the schedule’s verdicts.
- **Setup in five tabs:** start, service map, changes and windows, costs and rules, CAB and AI agents.
- CAB packs open with the decisions to take. Last Path asks before rewriting a pack whose decisions are already marked.
- Text fields keep every letter when you type fast.
- The note on a moved change says which other change it clashed with, which service would have gone down and who applied it.
- The map preview shows outages before and after in one small table, in red when they grow.
- CAB Prep and [MCP](docs/mcp.md) add `find-items` and `deployment-gate` with reasons and a next start when available.
- `suggest-safe-start` now checks existing Jira changes and rolling jobs, and can allow named planned downtime on request.
- All nine MCP tools remain read-only for Jira. Replies use local times in prose and include error codes for refusals.
- Ask CAB Prep to find safe times for several outages and it proposes one joint plan, the same as the board.
- CAB Prep shows each proposed move verbatim and checks every confirmed destination before applying any moves.
- In Rovo, check and confirm one requested Jira window with `set-change-window`. MCP remains read-only for Jira.
- Move comments ask only human assignees and reporters other than the person making the move to re-approve.
- Clearer words for bookings without an exact time and for changes that leave a service on its last path.
- Assets import suggests redundancy groups by item type, and the preview tells linked items from changed ones.

## Version 4.1 · 21-Dec-2026 (Forge production 3.3.0)
- Start with direct links from business services to items in Assets. Confirm suggested redundancy groups in
  Last Path or keep every item required. Map item type and location, preview the effect and refresh up to
  2,000 objects. A failed read leaves the saved map in place. Added an [Assets starter schema](docs/assets-starter-schema.md).
- See Jira Service Management’s **Affected services** in the sidebar. Map health counts visible tracked
  changes that still need the individual items they take down.
- CAB Prep and [MCP clients](docs/mcp.md) can search for a safe start and check map health. MCP clients can
  also propose a re-slot. Each tool returns a text explanation followed by JSON. Applying a plan still needs
  confirmation on the board or in Rovo. No new scopes.

## Version 4.0 · 21-Dec-2026 (Forge production 3.0.0 to 3.2.0, new read-only Assets scopes)
- Assets setup suggests number attributes by name and keeps each selector on its own row. Preview compares
  verdicts on the current schedule, matches groups and services by name across ID changes and explains item edits.
- The board, re-slot plan and sidebar wrap long verdicts. A second card for the same outage explains the shared count.
- The demo books both SSO reboots for Saturday 00:00–05:30, leaving 30 minutes for rollback before 06:00.
  One outage card explains both declarations together. Two of six moves set exact 40-minute slots.
  [Benchmark E](bench/RESULTS.md#e-demo-service-impact) checks the original 28 warnings and three outages.
  The 4.0 demo had 38 warnings, three joint outages and an estimated $249,600 at risk.
- Added the [public maintenance study](docs/statuspage-study/REPORT.md), [simulated maps on real calendars](bench/real-calendars/)
  and [CAB Prep automation guide](docs/automation-rovo-agent.md).
- Rolling changes can take down a count or percentage of the listed items in each batch.
- Set business hours and an optional off-hours rate per service for downtime estimates.
- Declare downtime within a longer booking. The re-slot can set an exact time inside it to clear a joint risk.
- Read a service map from Assets by schema and type or AQL. Preview the differences and refresh hourly, keeping
  the previous map on failure.
- Edit items, group membership and minimums, service dependencies, users and both hourly rates in setup. CSV
  and JSON use the same preview. An Assets object field is suggested first for changes.
- Check created and edited work items immediately. Optionally update a single Jira comment when risk appears,
  changes or clears.
- Choose the CAB project and work type. Re-slots add `last-path-moved`, record who confirmed the selected moves
  on the board and ask the assignee and reporter to re-approve if required.
- The board opens with the headline and timeline. Details holds the extra figures. Amber counts combinations.

## Version 3.2 · 21-Dec-2026 (Forge production 2.11.0 to 2.13.0)
- *On its last path:* a change that on its own leaves a service with a single point of failure says so, in the
  sidebar, the agent's answers, the MCP tools and the CAB pack. It is a note, not a verdict.
- Rolling changes (label `last-path-rolling`): one item down at a time, checked at the worst one, within a budget.
- Keep-in-place search (JQL) in addition to the `last-path-pinned` label; a setup checkbox leaves out work items that
  have an issue security level.
- Assets object fields can name the items a change takes down (matched by object label or key; never written).
- Time zone setting in setup; the current service map can be copied as CSV.
- The re-slot tries one and two moves before its greedy search; plans apply in the order they were checked.
- Rovo applies a plan only with an explicit selection (`all` or the move keys), after Rovo's own confirmation.
- Benchmark rerun on the shipped code, with two post-registration addenda for multi-item and rolling changes.
- Stable releases of the Forge UI packages (`@forge/react` 12.6.2, `@forge/bridge` 7.5.1); package version 3.2.0.

## Version 3.1 · 21-Dec-2026 (Forge production 2.10.0)
- A change whose work item carries the label `last-path-pinned` never moves.
- The re-slot plan has one checkbox per move; "Apply N moves" applies only the ticked ones.
- The Jira search runs every hour (scheduled trigger), so verdicts stay fresh without opening the board.
- CAB Prep names every change in a finding exactly ("ITC-1 + ITC-2") and answers a window check in four points.
- The board shows the estimated cost at risk.

## Version 3 · 21-Dec-2026 (Forge production 2.9.0)
- Reads changes from Jira: a JQL search, Planned start and Planned end, and the field that names the items each change
  takes down. Applying a re-slot writes the new dates back into Jira as the user.
- Weekly maintenance windows, dated freezes and a rollback time per site or per change.
- Up to 1,000 tracked changes.
- Three replays of the scheduled form of public post-mortem patterns (`samples/real-world`).

## Version 2 · 21-Dec-2026 (Forge production 2.4.0)
- Fixes from four independent review rounds; redesigned board, sidebar, setup and plan screens.

## Version 1 · 20-Dec-2026 (Forge production 2.1.0)
- First version in production: the exact engine, change board, sidebar verdict, JQL fields, CAB pack, the Rovo agent
  CAB Prep with seven actions, four MCP tools and the benchmark against brute force.

## Start · 20-Dec-2026
- Forge app created with `forge create` (UI Kit issue panel template); work on the engine begins.
