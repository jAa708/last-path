# Last Path

**Changes that are safe alone can take a service down together. Last Path sees it before Saturday.**

Last Path is a Forge app for Jira and Jira Service Management. It reads your changes straight from Jira: the work items
a JQL search returns, their planned start and end, and the items each one takes down (a text field, labels,
components, a select list or an Assets object field). It checks them against each
business service's redundancy (how many copies of each part must stay up, “k of n”). Read the map from Assets, edit
it in setup or import CSV or JSON. Then it tells the people who prepare a change advisory board (CAB) meeting
which changes are each harmless alone but together take a service down. It explains why, shows the downtime, the
affected users and an estimated cost, and proposes a re-slot (moving a change to another time slot). You review the
plan and apply it on the board, or through a Rovo agent that asks you to confirm first; applying writes the new planned
times back into the Jira work items.

The [demo](src/engine/demo.js) has 25 changes across four maintenance windows. A calendar flags **38 overlapping
pairs** on Saturday that share a service. Last Path finds **3 joint outages** with an estimated **$249,600 at risk**
at [illustrative off-hours rates](bench/RESULTS.md#e-demo-service-impact). The six-step plan clears all three.
Two steps set exact times for short reboots already booked for the same night.

## Why a calendar is not enough

Public post-mortems show the same shape again and again: redundancy removed in two places at once, during
maintenance. In the three below the second loss was a mistake, a fault or a bug, and Last Path would not have caught
them: it models planned work, not mistakes, overloads or common-cause failures. What it catches is the scheduled
version of that shape, days before: planned changes that together remove every working path of a service, and each
change that on its own leaves a service with a single point of failure ("on its last path").
- **AWS, April 2011.** During a planned network upgrade, traffic was shifted to the wrong network, which
  "disconnected both the primary and secondary network simultaneously". About 13 % of the storage volumes in the zone
  got stuck, 0.07 % could not be restored, and customers in the zone received a 10-day credit
  ([AWS summary](https://aws.amazon.com/message/65648/)).
- **Google Cloud, June 2019.** Maintenance began in one location, and in Google's words "Two normally-benign
  misconfigurations, and a specific software bug, combined" to take network control down in several regions at once
  ([incident report](https://status.cloud.google.com/incident/cloud-networking/19009)).
- **Cloudflare, November 2023.** Utility maintenance took out one power feed of a data centre; a fault then shut down
  the generators, and Cloudflare believes the remaining feed too. Its control plane was disrupted for almost two days
  ([post-mortem](https://blog.cloudflare.com/post-mortem-on-cloudflare-control-plane-and-analytics-outage/)).
- **The UK financial regulator (FCA)** found that change activity caused 17 % of the material incidents reported in
  2019, and 24 % of the high-severity ones ([Implementing technology change](https://www.fca.org.uk/publications/multi-firm-reviews/implementing-technology-change)).

A change calendar sees overlapping dates, not redundancy. It cannot tell an overlap that is harmless (two changes on
different copies of something you have three of) from one that removes the last copy.

We also compared Last Path with a plain overlap rule on 1,000 generated companies (`bench/`). These schedules are
synthetic and the generator plants two- and three-change outages on purpose, so the shares below describe the method,
not a forecast for a real team:
- most overlap warnings were not part of any outage (21 % were, with planned times; 26 % with a 30-minute buffer);
- with planned times only, 30.6 % of joint outages had no warning, because their changes overlap only during rollback;
- 20 % of joint outages needed three or more changes, which a pair rule cannot express.
What the benchmark proves is the exactness below. The calendar here is this reference rule, not any vendor's product.

## Evidence from real calendars

**Observed in public calendars.** Of [84 Statuspage calendars](docs/statuspage-study/REPORT.md), 74 listed
at least five windows. Of 2,651 windows, 523 (19.7%) overlapped and 1,216 (45.9%) exceeded two hours.
Median duration was 120 minutes. Of 551 overlapping pairs, 91 shared components, 439 listed disjoint
components and 21 lacked a list.

**Derived from real calendars and simulated maps.** For 13 calendars with at least one assessable pair
per 30 days, [middle-setting medians](bench/real-calendars/) per company per 30 days (10th–90th percentiles)
were 18.9 calendar warnings (1.1–54.7), 0.36 joint outages (0–1.75), 95.5% skippable warnings (54–100%) and
82 net minutes saved (5–274) at five minutes per review. Across all 74, median savings were zero.
The independent checker agreed on 3,942/3,942 sampled maps.

Public notices cannot establish actual dependencies, outages or time saved.

## How it works

1. **Service map with redundancy.** Each business service is a reliability block diagram: series dependencies plus
   redundancy groups such as "1 of 2 database paths" or "2 of 4 web servers". Groups can nest: a database path is the
   database server plus its storage array.
2. **Exact time sweep.** A change takes its items fully down for its whole planned window plus its rollback time. A
   rolling change takes down at most one batch at a time. Use `last-path-rolling` for one item, `last-path-batch-2`
   for two or `last-path-batch-25pct` for a quarter of the listed items, rounded up. The largest valid batch wins.
   Last Path checks the worst set in each time slice. The cost and users come from a consistent scenario, so
   alternatives that cannot happen together do not add up. The engine walks the schedule, adding a rollback buffer after each change (time kept
   free in case the change has to be undone: 30 minutes unless the site or the change sets another).
   In every time slice it evaluates each service's structure against the set of items that are down. The verdict is
   exact: no sampling, and any number of changes can combine into a finding. Rolling changes are checked exactly
   within a computation budget; past it, Last Path checks that time span as if all of the change's items were down,
   and says so on the finding. (Which changes take part is listed
   exactly; when more than seven changes are involved, Last Path flags every active change that touches a failed
   part, which can include one that was not needed; the outage card notes that other combinations may also be
   enough.)
3. **Verdicts.**
   - *Outage (red):* two or more changes together take the service down, while no single one of them does.
   - *No redundancy left (amber):* two or more changes together leave the service up but with no spare, so one more
     failure takes it down. One change using the redundancy it was built for is normal maintenance: it keeps its
     verdict, with a note.
   - *On its last path (a note, not a verdict):* on its own, while this change runs plus its rollback time, a service
     stays up but depends on single items: one more failure of any of them takes it down (the same rule as amber,
     for one change). The note names those items, because that is when a fault, a mistake or another change becomes
     an outage. It appears in the sidebar, the agent's answers, the MCP tools and the CAB pack, not in the board's
     counts.
   - *Planned outage:* one change takes a service down by itself. Approve it as downtime.
   - *Safe:* everything else, including most of what the calendar warns about.
   - *Not checked:* the change takes down an item that is not in the service map, so Last Path cannot judge that
     part. It is never shown as safe.
4. **Why.** For each finding Last Path lists the minimal sets of changes that cause it, for each service, and the
   items that are down together. When more than seven changes are involved, the list may be partial, and the outage
   card says other combinations may also be enough. It draws the service's redundancy groups as they stand in the scenario that causes the finding, with the
   change that took each member down.
5. **Re-slot.** Last Path first tries single moves, then pairs of moves (up to a fixed number of trials), and keeps
   the shortest plan that
   removes all joint outages and no-redundancy cases without making any step worse as the moves are applied one by
   one. Otherwise a greedy search tries nearby slots in allowed maintenance windows, earlier or later. The two
   demo reboots prefer exact times within their bookings if those slots resolve the risk at least as well as
   moving a whole booking. The planner never moves into a freeze, never moves a pinned change, and never moves a change that
   starts within 30 minutes. It removes outages first, then restores redundancy where it can do so without creating
   a new outage. It is a heuristic, not a guaranteed minimum (see the benchmark). It has a 15-second budget: a busy schedule gets a partial
   plan, labelled as such.
6. **Facts to verify.** Verdicts depend on the redundancy recorded in the map. For the groups that upcoming changes
   touch, Last Path tests one step stricter and one step looser, within a time budget, and shows up to five
   assumptions that would change a verdict.

All logic runs inside Forge. The app calls no external service.

## The benchmark

`bench/run_bench.js` builds 1,000 companies from a seeded generator, each with 20 to 40 changes. It compares the
engine minute by minute with a brute-force reference written separately (`bench/bruteforce.js`), which does not use the
engine.

| Check | Result |
|---|---|
| Verdict per service-minute (outage, no redundancy left, planned outage, fine) agrees with brute force | **10,196,700 of 10,196,700** (0 disagreements), of which 555,705 carry a risk |
| Every listed cause, for each service, re-checked against the brute force | 10,221 checked, 0 invalid |
| Addendum, after registration: the same companies with changes that take down 1 to 3 items, a third of the multi-item ones rolling | **10,196,700 of 10,196,700** agree; 20,763 causes, 0 invalid |
| Second addendum: 220 hard rolling schedules (repeated items, nested groups, rolling jobs on one large farm) | **35,701 of 35,701** agree; 3,684 causes, 0 invalid; none needed the all-items-down fallback |
| Re-slot vs an exhaustive search limited to 2 moves (outages only) | clears 231 of the 233 cases that search can clear (99.1 %); 243 of all 300 cases; same moves and displacement in 124 of 231 |
| Analysis time, 250 changes (95 % of runs, local) | 0.02116 s |

[Benchmark E](bench/RESULTS.md#e-demo-service-impact) passes with the registered SSO start times of 02:00
and 02:20 (28 warnings and 3 joint outages). It reports the current demo separately.

The service-minutes come from 296,439 distinct checks (one per time span and service), each weighted by its minutes.
Causes are listed exactly when up to seven changes are active on a service at once (`EXACT_LIMIT` in the engine);
above that the list may be partial, and the outage card says so.

Version 3 raised the limit to 1,000 tracked changes. `scripts/measure-v3.mjs` measures it locally with the same fake Jira
as the tests, which answers instantly; the 1,000 changes are 250 generated jobs repeated over four weeks. With 1,000
changes the board answered in 0.14 s (95 % of calls) and a re-slot took about 4.2 s (median), inside its 15-second
budget. Real Jira and Forge add network time that this does not include, so treat these as the app's own cost.

This is a consistency check: a second implementation of the same rules, by the same author and sharing no code with
the engine, agrees with it minute by minute. Both read the same map, so the importer and the Jira parsing are tested
separately (`test/`). It shows the engine computes the model exactly; it does not show that a real map is right, which is why the
board lists the facts to verify. What the benchmark does not cover: costs, diagrams, the screens, and re-slots with freezes or started changes. The
backend rules (permissions, visibility, plans, demo, import) have their own checks against a fake Jira in
`test/backend/`.

The first full run found a real bug: minutes without redundancy just before and after an outage were hidden. That
run, from an earlier internal commit, is kept in `bench/RESULTS_d1bbf69_before_fix.md`. The fix is in the engine and
in the tests. The file hashes in `bench/results.json` tie the current results to the current engine files.

## Three patterns from real post-mortems

In each incident below the second loss was a mistake, a fault or a bug, which no schedule shows. In the real
incidents the first step alone (one router, one power feed, one location) was safe by this model, so Last Path would
not have caught them. The replays are scheduled versions built to show what it does catch: a planned change that on
its own leaves a single point of failure is marked *on its last path* (and keeps its verdict), two planned changes
that leave no spare are amber, and a second planned change on the last path is an outage.

Each replay is a simplified pattern inspired by a public post-mortem, not the company's system; schedules are
illustrative. `node --test test/realworld.test.mjs` runs the engine on each imported map. In each, a plain overlap
check raises 4 warnings and Last Path finds one outage.

### Two networks, one storage service (AWS, April 2011)
During a planned upgrade of a zone's primary storage network, traffic was shifted by mistake onto the lower-capacity
secondary network, which "disconnected both the primary and secondary network simultaneously"
([AWS summary](https://aws.amazon.com/message/65648/)). Map: storage needs 1 of 2 networks; the secondary carries the
load only with both links up. **Outage:** the primary upgrade plus firmware on secondary link 1 (90 minutes with
rollback time; both primary routers and link 1 down together). **No redundancy left:** moving traffic off primary
router 1 while link 2 is recabled. **Safe:** a storage-node patch during the outage.
File: `samples/real-world/two-networks-storage.csv`.

### Two power feeds plus generators (Cloudflare, November 2023)
An unplanned utility maintenance event shut down one of a data centre's two power feeds; a ground fault then took down
the generators and, Cloudflare believes, the remaining feed
([post-mortem](https://blog.cloudflare.com/post-mortem-on-cloudflare-control-plane-and-analytics-outage/)). Map: two
services need 1 of feed A, feed B or the generators. **No redundancy left:** feed A maintenance plus a generator test
(feed B is the only source). **Outage:** feed A maintenance plus work on feed B and the generators (90 minutes, both
services; all three sources down). **Safe:** cooling work in the same window.
File: `samples/real-world/two-feeds-power.csv`.

### A control plane in several locations (Google Cloud, June 2019)
Routine maintenance began in one location; two misconfigurations and a software bug combined with it, descheduling
network control-plane jobs in several locations at once
([incident report](https://status.cloud.google.com/incident/cloud-networking/19009)). Map: 2 of 4 control-plane
clusters must run. **Outage:** maintenance in A plus an update in B and C (90 minutes, routing and storage; clusters A,
B and C down together). **No redundancy left:** A plus an upgrade in D. **Planned outage:** a storage cutover alone.
**Safe:** backbone firmware during the outage. File: `samples/real-world/control-plane-clusters.csv`.

Last Path reads the plan: the mistake, fault or bug in each incident shows in no schedule, so the replays show the
scheduled form of each pattern.

## Try it (judges: 3 minutes for steps 1-3, about 10 for the whole tour)

You need to be a Jira administrator on your site (to install the app and load the demo), and able to create, edit and
comment on work items in one project.

1. Install the app on your Jira Cloud site with the installation link from the submission.
2. Open **Apps > Last Path** and click **Open Last Path setup** (or go to **Settings (gear) > Marketplace apps > Last
   Path setup** in the left menu). Pick a throwaway project: the demo adds 25 work items to it. **Best: a Jira Service
   Management project made from the IT service management template.** Its Change work type has **Planned start** and
   **Planned end**, so the demo writes its times into those fields (and the items each change takes down as labels such
   as `ci:san-a`), and Last Path reads the demo changes from Jira, as it would read yours; applying a re-slot then
   writes the new times back into them. Any other project, for example a team-managed software project, also works:
   Last Path then keeps the demo times itself. (A brand-new site may have no project yet: create one first.) Then click
   **Load demo**. This creates 25 demo change work items (label `last-path-demo`) for the next weekend. It also loads a fictional
   two-data-centre company: 45 configuration items, 19 redundancy groups and 8 business services. If the site already
   has a service map, setup asks you to confirm that the demo replaces it. The board shows the exact dates and the
   time zone. On a fresh site, setup shows **25 tracked changes**. Use the default 30-minute rollback time
   and the demo map for the figures below. For a demo loaded before this update, use **Reset demo to its
   starting state** to restore the sample schedule with the new SSO bookings.
3. Open **Apps > Last Path** (the change board).
   - Compare **38 warnings** with **3 predicted outages**. Open **Details** for the **$249,600** estimate, 15 safe changes,
     one combination with no redundancy left (the two domain controllers) and one planned outage (Reporting).
   - Open the Saturday timeline to see the SSO reboots. Each has the label `last-path-downtime-40m` and needs
     40 minutes within its 00:00–05:30 booking. Until you set exact times, the 330 booked minutes and 30 minutes
     for rollback count through 06:00. One SSO card covers all 360 minutes of risk for Customer login
     and HR portal, an estimated [$183,600 combined](bench/RESULTS.md#e-demo-service-impact).
   - Each window has a timeline of changes at risk. Select **Show all changes** to expand a safe window.
     The outage cards show affected services, minutes, illustrative costs and a diagram of the items down
     together. The board also lists the facts to verify before the CAB.
4. Scroll to the third outage card, Payroll, click the key next to **Patch pay-db-2 (database security update)**, and
   expand **Last Path · Outage check** in the work item's right sidebar: its verdict, what it collides with (the SAN-A firmware upgrade) and
   the diagram.
5. In Jira's issue search, switch to JQL and run `lastPathVerdict = outage`: the 7 changes behind the 3 outages. Also
   try `lastPathServices ~ "Payroll"` (the services a change puts at risk) or `lastPathStart >= startOfWeek()`. If the index has not caught up yet, refresh
   after a minute.
6. Click **Create CAB pack** on the board, then open the work item from the **CAB pack created** message. It is the
   CAB's agenda: outages to resolve, cases with no spare left, planned outages and facts to verify, linked to the
   changes (up to 30 links, if you may link work items; long tables are shortened).
7. If your site has Rovo, click **Prepare the CAB with Rovo** on the board. Then ask "Can we patch san-b on Saturday at
   01:30 for an hour?". The work fits the window. Together with the SAN-A firmware upgrade it takes Online
   store, Payments API and Warehouse scanning down. Payroll is already down and the new work adds to that risk.
   The two SSO reboots already affect Customer login and HR portal. On its own the SAN-B work takes Reporting
   down, a planned outage. Also try "What if the pay-db-2 patch runs on Saturday at 03:00?" to clear the Payroll
   overlap in a simulation. These questions save nothing. The agent moves changes only after you confirm.
   Rovo lists an app's agent only after the app is installed; if you turned Rovo on
   after installing Last Path and CAB Prep is missing, reinstall the app.
8. Click **Plan re-slot**. The first two rows say **Set an exact time**. The reboots fit at 00:00–00:40 and
   01:10–01:50 on Saturday, allowing 30 minutes between them for rollback. The first step reduces the overlap.
   The second clears it. Review **Owners agreed** and untick any changes the owners have not agreed to.
   With all six selected, click **Apply 6 moves**. The [full plan](test/v4/demo.test.mjs) leaves 25 calendar
   warnings, zero joint outages, zero amber combinations and $0 at risk. Reporting still has its planned outage.
   Each moved work item shows its new window in the sidebar and a comment explaining why (if you may add
   comments). Last Path adds `last-path-moved`. The comment records who confirmed the selected rows on the board and
   mentions the assignee and reporter, except the person applying, to ask for re-approval if their process requires it.
   Last Path does not grant or reset Jira approvals. When the demo reads its changes from Jira, applying also writes
   the new **Planned start** and **Planned end** into each moved work item. **Reset demo to its starting state** in
   setup restores the map, demo times and the two duration labels. Comments, links and CAB packs stay in Jira.
9. After reset, in **Last Path setup > Redundancy groups**, switch **Domain controllers** from 1 of 3 to
   2 of 3. Click **Refresh** on the board. The [count rises to five](test/engine.test.js). The amber pair now
   takes Payroll and Email down and provides another way to lose Customer login. Login and HR portal now
   have different causes, so the board lists them separately. Set the group back to 1 of 3.

Everything except step 7 works without Rovo.

## Use it with your own changes (three steps)

Setup (**Settings (gear) > Marketplace apps > Last Path setup**) walks you through three steps and shows which are done.

1. **Service map.** Under **Your own service map**, choose **Read the map from Assets** (below), **Edit the map**
   or **Import CSV or JSON**. In the editor, add items, pick the members of each group, choose the minimum that
   must run and select everything each service needs. Enter users and hourly costs. Leave the off-hours rate
   blank to use the ordinary rate. In CSV, use the columns `type,id,name,extra` and rows `service`, `ci`, `group`,
   `member` and `depends`. The optional service setting is `offHoursCostPerHour`. See `samples/` for examples.
   **Preview** shows errors, warnings, additions, removals, edits and any tracked changes the new map cannot check.
   Click **Replace the service map** to save. **Current service map (CSV)** gives you a copy, including nested paths.
2. **Changes from Jira.** Write the JQL for your change work items (for example
   `issuetype = Change AND statusCategory != Done`) and pick the fields: **Planned start**, **Planned end**, and the
   field that names the items a change takes down (a text field such as **Affected hardware**, labels with a prefix
   such as `ci:san-a`, components, a select list, or an Assets object field such as **Impacted Configuration Items**,
   matched to the map by the object's label or key). Last Path suggests an Assets object field first when available.
   **Preview** shows the first matches as Last Path will read them, including names that are not in the service map.
   **Connect and sync** puts them on the schedule. Last Path checks work item events and syncs every hour and
   whenever the board, the agent or an MCP tool reads them. It leaves out declined and cancelled changes and
   writes re-slotted times back into the same fields. A work item outside the
   search can still be added by hand from its sidebar. For a 20-minute reboot booked inside a 6-hour window,
   add `last-path-downtime-20m`. The whole booking still counts until you set a time. The re-slot can set the start
   and end 20 minutes apart inside the booking if that clears the risk. It checks maintenance windows, freezes and
   rollback time and leaves pinned work alone.
   A change that must not move (vendor work, a fixed sequence) gets the label `last-path-pinned`, or matches the
   **Keep-in-place search (JQL, optional)** in setup (for example `status = "Awaiting implementation"`, so approved
   changes never move):
   the re-slot never moves it, and its sidebar says so. The keep-in-place search is a site rule that Last Path runs as
   the app; if it fails, the board keeps the last saved pins with a warning, and plans refuse to move a change whose
   pin cannot be confirmed. For patch waves, use the batch labels above. To keep restricted
   changes (for example embargoed security patches) out of Last Path, tick **Leave out work items that have an issue
   security level**.
3. **Maintenance windows and freezes.** Set the weekly windows when changes may run (a window may cross midnight)
   and the dated freezes when nothing may change. Verdicts and re-slots use them. **Rollback time** sets the minutes
   kept free after each change; one change can set its own from its sidebar.

### Read the map from Assets

Pick a schema and the business service type, or enter an AQL condition for the services in that schema. Pick
the number attributes for minimum running, users and rates. Setup suggests unique matches by name.
Change a suggestion or choose **Not mapped** to clear it. Last Path follows outgoing references
within that schema. Untick any that do not describe dependencies, such as an owner.

- A service needs everything it references.
- An object with a minimum set is a group. It needs that many distinct members running. A change cannot take
  the group itself down.
- Any other object is an item a change can take down. It also needs everything it references. A database and
  the storage it runs on therefore count as one path in a group.

Use the unique item label in Jira or its Assets key. Use the key for duplicate labels, for names with spaces in
Jira labels and whenever the preview says the name cannot be used as an id. Setup reads as you.
Click **Preview** to see the names and changes, including new Assets keys. Setup compares the saved and
proposed maps on the current schedule before you replace anything. After you save, the app reads again each hour. If a read or validation fails, the old map stays in use and setup
and the board show why. To update it now, edit in Assets, click **Read again**, preview and save. To keep the map
and stop those reads, click **Edit in Last Path instead** and **Stop reading from Assets**.

### Change workflow and CAB packs

When a change is created or its dates, items or labels change, Last Path checks it and updates the `last-path`
JQL property. A busy check can be deferred. Under **Change workflow**, you can turn on one comment per change
for an outage or loss of redundancy. It says what overlaps, when and which services are at risk, and links to the
board. Last Path updates that comment when the risk changes or clears. It skips pinned and done changes. The
switch starts off for your changes and on for demo work items.

Under **CAB pack destination**, choose the project and work type and click **Save CAB destination**. By default
Last Path uses the first project with a visible tracked change where you can create work items. If the selected
destination fails, it reports the error and stops.

[Use CAB Prep in Jira Automation](docs/automation-rovo-agent.md) to post a short risk check when a change reaches CAB approval.

## MCP tools (optional, Forge preview)

The `rovo:mcp` module exposes four tools that change nothing: `list-collisions`, `explain-change`, `check-window` and
`what-if-move`. External MCP access is off by default, and the site needs Rovo.
1. An admin opens Atlassian Administration > Apps > Sites > (the site) > Connected apps > Last Path, and under
   **Tools > Expose tools to MCP-compatible apps** clicks **Enable tools**.
2. An MCP client that supports OAuth connects to `https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd`.
   The user approves access in the browser and picks the site.
3. The client lists the four tools (outside production their names carry the environment, for example
   `check-window_development`).

We ran this live on 21-Dec-2026 (the saved answers are in `docs/mcp-live-run-2026-12-21.json`) with
`scripts/mcp-live-test.mjs` (needs Node.js 20 or later and a clone of this
repository: `node scripts/mcp-live-test.mjs <output folder>`),
a small client with OAuth 2.1, PKCE and streamable HTTP. All four tools answered. `skills/last-path-cab/SKILL.md`
teaches an MCP agent how to use them to prepare a CAB.

## Forge modules

| Module | Purpose |
|---|---|
| `jira:globalPage` | Change board: verdicts, diagrams, timeline, facts to verify, re-slot, CAB pack |
| `jira:issueContext` | Sidebar section “Outage check” on each work item: verdict lozenge, diagram, add to schedule, edit window |
| `jira:entityProperty` | JQL fields `lastPathVerdict` (outage, no-redundancy, planned-outage, safe, unchecked; the most severe verdict of the change's current occurrence), `lastPathStart`, `lastPathServices` (services at risk) |
| `trigger` and `scheduledTrigger` | Check changes on creation and edits, retry deferred work and refresh Jira and the selected Assets map hourly |
| `jira:adminPage` | Setup in three steps: service map (import, redundancy groups, map health), changes from Jira (JQL and fields), maintenance windows, freezes and rollback time; the demo |
| `rovo:agent` + 7 `action` modules | CAB Prep: list, explain, check a window, what-if move, propose, apply, CAB pack |
| `rovo:mcp` | The four tools that change nothing, for MCP clients |
| Forge KVS | Service map, windows and freezes, the JQL and field choices, change schedule, last verdicts, pending plan (one hour) |

The app uses `read:jira-work`, `write:jira-work` and `storage:app`. For Assets it uses `read:servicedesk-request`
to find the workspace and `read:cmdb-schema:jira`, `read:cmdb-type:jira`, `read:cmdb-attribute:jira` and
`read:cmdb-object:jira` to read the map. The Jira write scope covers
- the planned start, planned end and items fields of a change, when you save it in the sidebar or apply a re-slot
  (always as you, with your edit permission);
- demo work items (creating them, and deleting them on request with your own delete permission);
- the CAB pack;
- the moved label, comments on moved changes and optional workflow comments;
- issue links;
- the issue property `last-path`.

## Develop

You need Node.js 20 or later and Forge CLI 16.1.0 or later (the app uses the Forge Node.js 26 runtime).

```
npm install
node --test test/            # engine, extras, generator, syntax and backend checks
node bench/run_bench.js      # full benchmark (about a minute; Node.js and Git; rewrites bench/RESULTS.md and
                             # bench/results.json, so run it in a scratch clone); --quick for a smoke run
forge deploy
forge install
```

## Limits of this version

- Assets reads cover one schema and up to 200 objects, counting services and their dependencies. AQL conditions
  can use up to 2,000 characters without ORDER BY. The importer refuses cycles, empty services, impossible minimums,
  missing references and incomplete pages. The app never writes to Assets or to an Assets object field. Other CMDBs
  need a CSV or JSON export. The end-to-end checks used recorded Assets responses and a simulated Jira.
- Jira and Last Path do not share a transaction. Each move is written to Jira first. If Jira refuses a date (for
  example the field is not on the edit screen), that move is not applied, the result says why, and Last Path keeps
  Jira's dates. If Jira's answer is lost, Last Path reads the work item once more and never repeats a write blindly.
- Verdicts are deterministic: a service is down or it is not. Failure probabilities are not modelled.
- Up to 1,000 tracked changes per site. A change that ended more than 14 days ago leaves the schedule at the next
  housekeeping, which runs when someone opens the board (at most once an hour).
- A work item deleted in Jira (or hidden from the app by issue security) stays in the schedule, counted on the board,
  until a Jira administrator untracks it in setup, or until 14 days after it ends.
- Times use one time zone per site, shown on every page and chosen in setup (**Time zone**). Weekly windows keep
  their local hours when it changes; change and freeze dates keep the same instant.
- A batch limits how many items can be down at once. Its order is unknown. A batch covering all listed items
  counts as simultaneous work. A downtime label describes one continuous interruption, shorter than the booking.
- **Business hours** in setup gives the site one weekly schedule, Monday to Friday 08:00–18:00 by default.
  Each service can have an off-hours rate. Estimates split actual elapsed time at the local boundaries. Without a second rate the first applies all week. There is no holiday calendar.
  The [demo estimate](bench/RESULTS.md#e-demo-service-impact) uses off-hours rates. The $1,500 for Reporting's
  planned downtime is separate from joint risk.
- On very busy schedules the re-slot search stops after 15 seconds and says so. Applying the moves and planning again
  continues the search.
- The `last-path` issue property is informational. Anyone who can edit a work item can change it. The board always
  recomputes from Last Path's own data.
- Move and workflow comments are internal notes in Jira Service Management projects, and ordinary comments in other
  project types.

## Privacy

What Last Path stores, what it writes to Jira, and what people who cannot see a work item still see: see
[PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).

Built for Codegeist 2026 by Juan David Sabogal. MIT licence.
