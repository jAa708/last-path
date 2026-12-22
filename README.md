# Last Path

**Catch the outages hiding in this weekend’s change calendar.**

A patch on one Payroll database is safe, because the other database keeps Payroll running. Work on that other
database’s storage is safe too. Book both for the same night and Payroll goes down. Each change passed its own
review, and nobody was asked about the pair.

Last Path is a Forge app for Jira Service Management. It reads your scheduled changes and your service map, shows the
combinations that cut every working path to a service, and finds times that keep it running.

![The Last Path board: three outages this week, the timeline, and the paths that stop working](docs/images/board.jpg)

| 25 changes in the [demo week](src/engine/demo.js) of a fictional company | |
|---|---|
| Pairs that overlap in time | **97** |
| Pairs that overlap on a service they share | **38** to review |
| Combinations that take a service down, found by Last Path | **3** |
| After applying the [re-slot plan](test/v4/demo.test.mjs) (six moves) | **0** |

Applying the plan takes predicted joint outages from **3 → 0**. The planned Reporting outage still needs approval.

## Who it is for

Teams that run services on redundant equipment and book enough work for changes to overlap. The person who approves them
usually sits on a change advisory board (CAB) and reads each change on its own.

It happens to teams that prepare. On 19 November 2026 a voice provider lost number lookups in one data centre for 72
minutes. Its [report](https://www.bandwidth.com/support/en/articles/19021934-rfo-20261119-voice-jfk) names the cause:
“overlapping maintenance activities on the two database nodes of a cluster”. The repository
[replays that pattern](samples/real-world/two-database-nodes.csv) with invented names and times. Cloudflare wrote
[its own scheduler](https://blog.cloudflare.com/building-our-maintenance-scheduler-on-workers/) to keep at least one edge
router active in an area while others are under maintenance.

**What Jira already does.** The change calendar shows changes, freezes and maintenance windows, and Atlassian’s risk view
[highlights concurrent changes](https://support.atlassian.com/jira-service-management-cloud/docs/incident-prevention-centre-in-service-collection/)
on overlapping services or assets. **What Last Path adds.** It counts, minute by minute, whether enough of each redundant
group is still up. Most overlaps drop out, and two changes on different items stay in when together they are the last two paths.

## What you can do with it

- **See it.** The board opens with this week’s problems in order. *Play the night* shows each path going dark, minute by
  minute, and which service falls with it.
- **Fix it.** *Find safe times* proposes the fewest moves it can find inside your maintenance windows. You choose which
  ones to apply, and Last Path writes the new dates to Jira. For a single change, use *Find a safe time* in its sidebar.
- **Watch it.** The board says what changed since you last looked. If a new risk appears, Last Path can leave one comment
  on the change and keep it up to date.
- **Look back.** Replay the changes you closed last quarter against your map and list the joint outages the calendar
  allowed. It tells you whether Last Path is worth it for your team before you rely on it.
- **Bring your own map.** Read it from Assets, choose a CSV or JSON file, or build it on screen. A coding agent can
  [draft it](docs/mcp.md#draft-a-service-map) from your infrastructure code. You always see what will change before saving.
- **Ask it.** CAB Prep answers in Rovo. Coding agents use eleven [MCP tools](docs/mcp.md).

![A change in Jira with the Last Path sidebar: outage, what fails, and Find a safe time](docs/images/sidebar.jpg)

## Try it in a sandbox

Use the installation link from the submission. You need a Jira administrator account and must be
able to create, edit and comment on work items in a disposable project.

1. Open **Apps → Last Path → Get started**, choose a project and click **Load demo**. It creates Jira work items
   labelled `last-path-demo`, with a fictional map and schedule. Where the project lacks date fields, Last Path keeps
   the demo times in the app.
2. Open **Apps → Last Path**. The first problem is there with the paths that fail. Use **Next problem** to reach
   Payroll and **Play the night** to watch it happen.
3. Open one of its changes in Jira and expand **Outage check** in the sidebar. In Jira search, try
   `lastPathVerdict = outage` or `lastPathServices ~ "Payroll"`.
4. Back on the board, click **Find safe times for 3 outages**. Two of the six moves say **Set an exact time**: the SSO
   reboots, with room for rollback between them. Tick the moves you want and choose **Apply**.
5. **Reset demo to its starting state** puts the sample map and dates back. Comments, links and CAB packs stay in Jira.
   Choose **Remove demo…** before connecting your own changes.

## Set it up for your team

You need two things: a map that says which items can cover for each other, and changes that name the items they take
down. Start with one service whose owner knows the answer. A service with two redundant pairs is about a dozen lines of
CSV. Setup has a tab for each step.

1. **Service map.** In Assets, choose a schema and your business service type, or filter with AQL. Follow outgoing
   dependency references only and untick unrelated links such as owners. When a service links to several items of the same
   type, Last Path suggests a group. Confirm it only if they really can replace each other. Otherwise the service needs
   every item. No Assets? Use the [sample files](samples/README.md), or the
   [starter schema](docs/assets-starter-schema.md) in a sandbox.
2. **Changes and windows.** Enter a JQL search such as `issuetype = Change AND statusCategory != Done`, then pick
   **Planned start**, **Planned end** and the field that names the items taken down: an Assets object field, text, labels
   with a prefix, components or a select list. Preview the matches and choose **Connect and sync**. Add your weekly
   maintenance windows and freezes.
3. **Costs and rules.** Set the time kept free after each change to undo it, the business hours for cost estimates and
   who can apply a plan.
4. **CAB and AI agents.** Choose where CAB packs are created and copy the MCP address.

Last Path reads up to [**2,000 objects**](src/backend/assetsMap.js) in one schema. The hourly refresh keeps the previous
map if a read fails or a confirmed group’s membership changes. Last Path never writes to Assets.

Jira Service Management’s **Affected services** field says which services a change concerns, not which items it takes
down. A change naming only services is **Not checked** until somebody adds the items. **Map health** counts those gaps.

## Use it at the CAB

| What you see | What to do |
|---|---|
| Outage | Separate the listed changes. Each can leave the service up on its own. |
| No redundancy left | The service still runs. Restore a spare before another failure can take it down. |
| On its last path (information only) | A single change leaves a new point of failure. Treat this as information, separate from the joint verdict. |
| Planned outage | One change takes the service down by itself. Arrange downtime approval. |
| Safe | No outage or joint loss of redundancy was found for this change. Check warnings and last-path notes. |
| Not checked | Supply missing items, fix unknown IDs or extend the service map. |

**Create CAB pack** writes an agenda in Jira with the decisions to take and links the changes. You can also
[use CAB Prep in Jira Automation](docs/automation-rovo-agent.md).

For rolling work, label a change `last-path-rolling` for one item at a time, `last-path-batch-2` for two or
`last-path-batch-25pct` for a quarter rounded up. For a short interruption inside a long booking, use a label such as
`last-path-downtime-20m`. Keep fixed work in place with `last-path-pinned`.

## Rovo and MCP

In Rovo, ask **CAB Prep (Last Path)** to explain a change, test a deployment or propose moves. It moves changes only after
you confirm, and `set-change-window` rechecks the time you asked for before saving it. We compared
[15 of its answers with the engine](docs/agent-eval.md), including the ones it got wrong.

Connect a coding agent with [MCP setup, examples and live results](docs/mcp.md) and the
[agent skill](skills/last-path-cab/SKILL.md). None of the eleven tools can edit Jira. One, `draft-service-map`, saves a
proposed map for an administrator to review. Before a deployment, `find-items` identifies the equipment and `deployment-gate` answers
`pass`, `fail` or `review`, with the reasons and a next start when there is one. For planning, use `suggest-safe-start`,
`check-window` and `what-if-move`. For the CAB, use `list-collisions`, `explain-change`, `map-health` and
`propose-reslot`. `look-back` checks closed changes. A pass still needs your normal approvals.

CAB Prep also carries four [Rovo skills](rovo-skills): vet a deployment, prepare the CAB, move changes safely and map a
service. Each one lists its steps and the only actions it may use.

## Evidence from real calendars

We read the public maintenance calendars of 74 companies. Overlap is concentrated: 36 of them had none, the median company
had 4% of its windows overlap, and ten companies hold 441 of the 551 overlapping pairs. Last Path is for calendars like those ten.

[Published maintenance windows](docs/statuspage-study/REPORT.md) supply the dates. The [simulation](bench/real-calendars/RESULTS.md)
assumes five minutes per review. These are medians per company per 30 days at the middle setting
(10–90 % of simulated maps in parentheses).

- **Busiest 13 calendars** with at least one assessable pair per 30 days — **0.36** joint outages (0–1.75) and **82** net review minutes saved (5–274).
- **All 74 calendars** including those 13 — **0** joint outages (0–0.13) and **0** net review minutes saved (−0.5–36.7). Review time rose in 29% of simulations.

No team ran a pilot in this study. Public notices cannot establish actual dependencies, outages or time saved.

### Would a simpler rule do?

A script can warn whenever two changes touch the same redundancy group. On 1,000 generated companies that rule missed none of
the 3,861 joint outages, and 77% of its warnings belonged to one. It gave about twice as many warnings as Last Path (7.6 per
company against 3.9). A stricter rule, that the pair takes a group below its minimum, gave no wrong warning and missed the 782
outages that needed three or more changes. Neither rule says which service stops, for how long, or when to run the change
instead. [Compare the rules](bench/simple-rules/RESULTS.md).

## Limits

- Last Path checks the recorded map and schedule. It cannot predict mistakes, overloads or unplanned failures.
  Costs use your rates and the model’s downtime estimates. Check the assumptions with the service owner.
- The [importer](src/engine/extras.js) also limits map size to 200,000 bytes, 100 services and 500 groups. A slow or
  complex Assets read can stop below the object cap. Narrow the service query and preview again.
- The [schedule](src/backend/store.js) holds up to 1,000 changes per site. An item hidden from the app can stay on the
  schedule until an administrator untracks it or routine cleanup removes it. See [retention and visibility](PRIVACY.md).
- The [engine](src/engine/index.js) evaluates each interval including rollback. Above seven active changes on a
  service, cause lists can be incomplete. If rolling simulations exceed their budget, the engine checks all
  the change’s items down together and warns you. The planner can return a partial plan and may miss a better one.
- Moving a change does not repeat Jira approval. Only the proposer can apply a [plan](src/backend/service.js), within one
  hour. Jira can accept some moves and reject others. Check the result before making further changes.

## Develop and verify

See the [Forge modules and permissions](manifest.yml). Run `node --test test/` from the repository root. The import checks
use recorded Assets responses and a simulated Jira. The [benchmark](bench/RESULTS.md) compares the engine with a separate
brute-force implementation on synthetic schedules. Run `node bench/run_bench.js` in a scratch clone because it rewrites
the result files. After editing `path-view/`, run `npm run build:path-view`.

[Changelog](CHANGELOG.md) · [Privacy](PRIVACY.md) · [Terms](TERMS.md) · [MIT licence](LICENSE) · Built for Codegeist 2026 by Juan David Sabogal.
