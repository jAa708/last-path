# Last Path

**Catch the outages hiding in this weekend’s change calendar.** A database patch can be safe on its own.
So can work on the other database’s storage. Together they can take Payroll down. Last Path is a Forge app for
Jira Service Management. It shows the change advisory board (CAB) which work to separate and why.

On the [demo schedule](src/engine/demo.js), applying the [full re-slot plan](test/v4/demo.test.mjs) reduces
predicted joint outages from **3 → 0**. The planned Reporting outage still needs approval.

## Start with Assets

Install Last Path on your Jira Cloud site. A Jira administrator can open **Apps → Last Path → Open Last Path
setup**. Start with a service whose owner knows which machines can cover for each other.

1. **Read the map from Assets.** Choose a schema and a business service object type, or filter services with
   AQL. Follow outgoing dependency references only. Untick unrelated links such as owners. Already have
   redundancy groups? Map **Minimum running**. Optionally match item type, location, users and hourly rates.
   For a sandbox, the [starter schema and demo data](docs/assets-starter-schema.md) include the import files.
   You can also edit the map in Last Path or [import CSV or JSON](samples/README.md).
2. **Preview.** When a service links directly to several items of the same object type, Last Path suggests
   a group. Confirm a minimum only if the items really are interchangeable. Choose **Update preview** to see
   the effect. Otherwise the service needs every item. Review any changes the map would leave unchecked
   before clicking **Replace the service map**.
3. **Connect changes.** In setup, enter a JQL search such as `issuetype = Change AND statusCategory != Done`.
   Select **Planned start**, **Planned end** and the field naming the items taken down. Use an Assets object
   field, text, labels with a prefix, components or a select list. Use the Assets key if the label is ambiguous.
   Preview the matches and choose **Connect and sync**.
4. **Set the time zone, maintenance windows, freezes and rollback time.** Include enough room after each change
   to undo it. In **Business hours**, set the days and hours when the regular rate applies. Without an off-hours
   rate Last Path uses that service’s regular rate throughout the week.

Last Path reads up to [**2,000 objects**](src/backend/assetsMap.js) in one schema, counting services and reachable dependencies. Setup reads
with your access. The hourly refresh runs as the app and reapplies confirmed group choices stored in Last Path.
It keeps the previous map if the read fails or a confirmed group’s membership changes. Use **Read again** to
review a refresh. Last Path never writes to Assets.

Jira Service Management’s **Affected services** field tells you which services a change concerns. The sidebar
matches those services by ID or name. A change naming only services is **Not checked**. Add the actual items to
the configured Jira field and check again. **Map health** counts visible tracked changes with this gap.

## Evidence from real calendars

[Published maintenance windows](docs/statuspage-study/REPORT.md) supply the dates. The [simulation](bench/real-calendars/RESULTS.md)
assumes five minutes per review. These are medians per company per 30 days at the middle setting
(10–90 % of simulated maps in parentheses).

- **Busiest 13 calendars** with at least one assessable pair per 30 days — **0.36** joint outages (0–1.75) and **82** net review minutes saved (5–274).
- **All 74 calendars** including those 13 — **0** joint outages (0–0.13) and **0** net review minutes saved (−0.5–36.7). Review time rose in 29% of simulations.

No team ran a pilot in this study. Public notices cannot establish actual dependencies, outages or time saved.

## Limits

- Last Path checks the recorded map and schedule. It cannot predict mistakes, overloads or unplanned failures.
  Costs use your rates and the model’s downtime estimates. Check the assumptions with the service owner.
- The [importer](src/engine/extras.js) also limits map size to 200,000 bytes, 100 services and 500 groups.
  A slow or complex read can stop below the object cap. Narrow the service query and preview again.
  The automated import checks use recorded Assets responses and a simulated Jira.
- The [schedule](src/backend/store.js) holds up to 1,000 changes per site. Check any partial-search or stale-data
  warning before acting. An item hidden from the app can stay on the schedule until an administrator untracks
  it or routine cleanup removes it. See [retention and visibility](PRIVACY.md).
- The [engine](src/engine/index.js) evaluates each interval including rollback. Above seven active changes on a
  service, cause lists can be incomplete. If rolling simulations exceed their budget, the engine checks all
  the change’s items down together and warns you. The planner can return a partial plan and may miss a better one.
- Moving a change does not repeat Jira approval. Follow your team’s re-approval process. Jira can accept some
  moves and reject others. Check the result and refresh the board before making further changes.

## Try it in a sandbox

Use the installation link from the submission. You need a Jira administrator account and must be
able to create, edit and comment on work items in a disposable project.

1. In setup, choose a Jira Service Management project with the Change work type and planned date fields.
   **Load demo** creates Jira work items labelled `last-path-demo` and loads the fictional map and schedule.
   Where the project lacks suitable date fields, Last Path keeps the demo times in the app.
2. On **Apps → Last Path**, compare calendar warnings with joint outages. Open the Payroll finding,
   follow a change key and expand **Outage check** in the sidebar to see how the paths fail together.
   In Jira search try `lastPathVerdict = outage` or `lastPathServices ~ "Payroll"`.
3. Open **Plan re-slot**. Find **Set an exact time** on the SSO reboots. Check that rollback still fits between
   them. Review the proposed dates and select only the moves the owners agreed to. **Apply** writes new dates
   for Jira-backed changes. Only the proposer can apply the [plan](src/backend/service.js), within one hour,
   subject to edit permissions and a fresh schedule check. Verify the dates and remaining planned downtime.
4. **Reset demo to its starting state** restores the sample map and dates. Comments, links and CAB packs stay
   in Jira. Choose **Remove demo…** before connecting your own changes.

## Use it at the CAB

| What you see | What to do |
|---|---|
| Outage | Separate the listed changes. Each can leave the service up on its own. |
| No redundancy left | The service still runs. Restore a spare before another failure can take it down. |
| On its last path | A single change leaves a new point of failure. Treat this as information, separate from the joint verdict. |
| Planned outage | One change takes the service down by itself. Arrange downtime approval. |
| Safe | No outage or joint loss of redundancy was found for this change. Check warnings and last-path notes. |
| Not checked | Supply missing items, fix unknown IDs or extend the service map. |

For rolling work, label a change `last-path-rolling` for one item at a time, `last-path-batch-2` for two or
`last-path-batch-25pct` for a quarter rounded up. To declare a shorter interruption inside a long booking,
use a duration label such as `last-path-downtime-20m`. The booking remains the risk window until an exact
time is set. Pin fixed work with `last-path-pinned` or the keep-in-place JQL search.

**Create CAB pack** writes an agenda in Jira and links eligible changes. You can set its destination in setup,
enable workflow comments or [use CAB Prep in Jira Automation](docs/automation-rovo-agent.md).
In Rovo, ask **CAB Prep (Last Path)** to explain a change, test a deployment or propose moves. Applying a
plan requires confirmation. For a coding agent or deployment pipeline, follow the
[MCP setup and examples](docs/mcp.md) and [agent skill](skills/last-path-cab/SKILL.md).
MCP tools can plan and check work. They cannot edit Jira.

## Develop and verify

See the [Forge modules and permissions](manifest.yml). Run `node --test test/` from the repository root.
The [benchmark](bench/RESULTS.md) compares the engine with a separate brute-force implementation on synthetic
schedules. Run `node bench/run_bench.js` in a scratch clone because it rewrites the result files.

[Privacy](PRIVACY.md) · [Terms](TERMS.md) · [MIT licence](LICENSE) · Built for Codegeist 2026 by Juan David Sabogal.
