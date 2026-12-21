# Changelog

Last Path was built for Codegeist 2026, from 20 to 22 December 2026. The public repository is published as squashed
snapshots; this log keeps the dates (UTC-5) of each version that reached production.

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

## Version 3.1 · 21-Dec-2026 05:53 (Forge production 2.10.0)
- A change whose work item carries the label `last-path-pinned` never moves.
- The re-slot plan has one checkbox per move; "Apply N moves" applies only the ticked ones.
- The Jira search runs every hour (scheduled trigger), so verdicts stay fresh without opening the board.
- CAB Prep names every change in a finding exactly ("ITC-1 + ITC-2") and answers a window check in four points.
- The board shows the estimated cost at risk.

## Version 3 · 21-Dec-2026 05:06 (Forge production 2.9.0)
- Reads changes from Jira: a JQL search, Planned start and Planned end, and the field that names the items each change
  takes down. Applying a re-slot writes the new dates back into Jira as the user.
- Weekly maintenance windows, dated freezes and a rollback time per site or per change.
- Up to 1,000 tracked changes.
- Three replays of the scheduled form of public post-mortem patterns (`samples/real-world`).

## Version 2 · 21-Dec-2026 01:32 (Forge production 2.4.0)
- Fixes from four independent review rounds; redesigned board, sidebar, setup and plan screens.

## Version 1 · 20-Dec-2026 22:19 (Forge production 2.1.0)
- First version in production: the exact engine, change board, sidebar verdict, JQL fields, CAB pack, the Rovo agent
  CAB Prep with seven actions, four MCP tools and the benchmark against brute force.

## Start · 20-Dec-2026 18:07
- Forge app created with `forge create` (UI Kit issue panel template); work on the engine begins.
