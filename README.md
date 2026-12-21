# Last Path

**Two safe changes can make one outage. Last Path sees it before Saturday.**

Last Path is a Forge app for Jira and Jira Service Management. It knows each business service's redundancy and the
planned window of every change you track. Then it tells the change advisory board (CAB) which changes are each
harmless alone but together take a service down. It explains why, prices the risk and re-slots the changes, with one
click or through a Rovo agent.

A change calendar flags changes that overlap in time on the same service. In the demo that is **28 warnings**. Last
Path shows that **3** combinations of changes really cut every working path of a service, about $151,000 of downtime
at risk. It names the servers and storage that go down together. It also proposes a short set of moves that removes
the risk.

## Why a calendar is not enough

We measured it on 1,000 generated companies, each with its own service map and change schedule (`bench/`). The
companies are synthetic, not customer data. Here a "calendar warning" is a pair of changes whose planned windows
overlap and that touch a common business service.
- Only **21 %** of calendar warnings were pairs of changes involved in a real joint outage.
- **30.6 %** of real joint outages had **no calendar warning at all**. Their changes overlapped only within the rollback
  window, or a third change closed the gap.
- **20 %** of joint outages needed three or more changes, which a pairwise overlap check cannot express.

## How it works

1. **Service map with redundancy.** Each business service is a reliability block diagram: series dependencies plus
   redundancy groups such as "1 of 2 database paths" or "2 of 4 web servers". Groups can nest: a database path is the
   database server plus its storage array.
2. **Exact time sweep.** The engine walks the change schedule, adding a 30-minute rollback buffer after each change.
   In every time slice it evaluates each service's structure against the set of items that are down. The verdict is
   exact: no sampling, and any number of changes can combine into a finding.
3. **Verdicts.**
   - *Outage (red):* two or more changes together take the service down, while no single one of them does.
   - *No redundancy left (amber):* two or more changes together leave the service up but with no spare, so one more
     failure takes it down. One change using the redundancy it was built for is normal maintenance and stays green.
   - *Planned outage:* one change takes a service down by itself. Approve it as downtime.
   - *Safe:* everything else, including most of what the calendar warns about.
4. **Why.** For each finding Last Path lists the sets of changes that cause it, for each service, and the items that
   are down together. It draws the service's redundancy groups as they stand at that moment, with the change that
   took each member down.
5. **Re-slot.** A greedy search moves one change at a time into an allowed maintenance window. It never moves into a
   freeze, and never moves a change that has started. It tries the smallest delay first. It removes outages first,
   then restores redundancy where it can do so without creating a new outage. It is a heuristic, not a guaranteed
   minimum (see the benchmark).
6. **Facts to verify.** Verdicts depend on the redundancy recorded in the map. Last Path tests each group one step
   stricter and one step looser, and lists the assumptions that would change a verdict.

All logic runs inside Forge. The app calls no external service.

## The benchmark

`bench/run_bench.js` builds 1,000 companies from a seeded generator, each with 20 to 40 changes. It compares the
engine minute by minute with an independent brute-force reference (`bench/bruteforce.js`), which does not use the
engine.

| Check | Result |
|---|---|
| Verdict per service-minute (outage, no redundancy left, planned outage, fine) agrees with brute force | **10,196,700 of 10,196,700** (0 disagreements) |
| Every listed cause, re-checked: it really causes the finding | 0 invalid |
| Greedy re-slot vs exhaustive search with up to 2 moves | clears 228 of the 233 solvable cases (97.9 %); same number of moves as the optimum in about half of them |
| Analysis time, 250 changes (p95, laptop) | under 0.1 s |

What the benchmark does not cover: costs, diagrams, the screens, and re-slots with freezes or started changes. The
backend rules (permissions, visibility, plans, demo, import) have their own checks against a fake Jira in
`test/backend/`.

The first full run found a real bug: minutes without redundancy just before and after an outage were hidden. That
run is kept in `bench/RESULTS_d1bbf69_before_fix.md`. The fix is in the engine and in the tests.

## Try it (judges, about 5 minutes)

You need to be a Jira administrator on your site: to install the app, and to load the demo.

1. Install the app on your Jira Cloud site with the installation link from the submission.
2. Go to **Settings (gear) > Apps > Last Path setup**. Pick a project you do not mind using; a team-managed software
   project or a Jira Service Management project works without extra fields. Then click **Load demo**. This creates
   25 demo change work items (label `last-path-demo`) for the coming weekend. It also loads a fictional
   two-data-centre company: 45 configuration items, 19 redundancy groups and 8 business services.
3. Open **Apps > Last Path** (the change board). You see:
   - the 28 calendar warnings against the 3 real outages;
   - for each outage: the changes, the services, the minutes, the money at risk, the items down together, and a
     diagram of the redundancy groups;
   - a timeline for each maintenance window;
   - the facts to verify before the CAB.
4. Open the work item **Patch pay-db-2 (database security update)**. The **Last Path** section in the right sidebar
   shows its verdict, what it collides with (the SAN-A firmware upgrade) and the diagram.
5. Search Jira with JQL: `lastPathVerdict = outage`, `lastPathServices ~ "Payroll"` or
   `lastPathStart >= startOfWeek()`.
6. Click **Create CAB pack** on the board. Last Path writes one work item with the outages, the cases with no spare
   left, the planned outages and the facts to verify. It is linked to the changes involved.
7. In **Last Path setup**, set **Domain controllers** from 1 of 3 to 2 of 3. Every verdict is recomputed, and the amber
   pair on Saturday becomes an outage (4 outages). Set it back to 1 of 3.
8. If your site has Rovo, open the **CAB Prep (Last Path)** agent and ask:
   - "Prepare this week's CAB";
   - "Can we patch san-b on Saturday at 01:30 for an hour?";
   - "Find a safe time for the pay-db-2 patch".

   It checks times without saving anything. It moves changes only after you confirm. If you turn Rovo on after
   installing Last Path, reinstall the app to see the agent (a known Rovo issue).
9. Last, on the board, click **Plan re-slot**, review the moves, and click **Apply all moves**. The planned windows
   change and each moved work item gets a comment explaining why. **Reset demo** in setup puts everything back.

Everything except step 8 works without Rovo.

## Bring your own map

In **Last Path setup > Your own service map**, paste a CSV with the columns `type,id,name,extra`. Rows are `service`,
`ci`, `group`, `member` and `depends`. A JSON export of the same model also works. Most teams can export this from a
CMDB, Assets, a monitoring tool or a spreadsheet.

**Preview** shows what was read, the errors and the warnings, and the groups whose redundancy (k) it had to assume. It
also suggests redundancy the map does not record, such as `app-1` and `app-2` that look like a pair. Nothing changes
until you click **Replace the service map**.

On a site without the demo, Last Path adds two night maintenance windows for the coming weekend, so re-slot has
somewhere to move changes. See `samples/` for a tiny map and the full demo map.

## MCP tools (optional, Forge preview)

The `rovo:mcp` module exposes four tools that change nothing: `list-collisions`, `explain-change`, `check-window` and
`what-if-move`. External MCP access is off by default. A site or organization admin turns it on in Atlassian
Administration, under the app's connected-apps settings. Then an MCP client connects to the Atlassian MCP server for
this app. `skills/last-path-cab/SKILL.md` teaches an MCP agent how to use the tools to prepare a CAB.

## Forge modules

| Module | Purpose |
|---|---|
| `jira:globalPage` | Change board: verdicts, diagrams, timeline, facts to verify, re-slot, CAB pack |
| `jira:issueContext` | Sidebar section for each work item: verdict lozenge, diagram, add to schedule, edit window |
| `jira:entityProperty` | JQL fields `lastPathVerdict`, `lastPathStart`, `lastPathServices` |
| `jira:adminPage` | Setup: demo, redundancy groups, map health, import or export the service map |
| `rovo:agent` + 7 `action` modules | CAB Prep: list, explain, check a window, what-if move, propose, apply, CAB pack |
| `rovo:mcp` | The four tools that change nothing, for MCP clients |
| Forge KVS | Service map, windows, change schedule, last verdicts, pending plan (one hour) |

Scopes: `read:jira-work`, `write:jira-work` and `storage:app`. The write scope is used for:
- demo work items (creating them, and deleting them on request with your own delete permission);
- the CAB pack;
- comments on moved changes;
- issue links;
- the issue property `last-path`.

## Develop

```
npm install
node --test test/            # engine, extras, generator, syntax and backend checks
node bench/run_bench.js      # full benchmark (about 3 minutes); --quick for a smoke run
forge deploy
forge install
```

## Limits of this version

- The service map is imported (CSV or JSON). It does not sync live from Assets or a CMDB yet.
- Last Path keeps its own planned window for each change. It mirrors that window in the issue property `last-path`,
  but does not read or write the Jira Service Management change dates.
- Verdicts are deterministic: a service is down or it is not. Failure probabilities are not modelled.
- Up to 250 tracked changes per site. A change leaves the schedule 14 days after it ends.
- A work item deleted in Jira (or hidden from the app by issue security) stays in the schedule, and is counted on the
  board, until a Jira administrator untracks it in setup.
- Times use one time zone per site: the time zone of the administrator who loaded the demo (shown on every page).
- On very busy schedules the re-slot search stops after 15 seconds and says so. Applying the moves and planning again
  continues the search.
- The `last-path` issue property is informational. Anyone who can edit a work item can change it. The board always
  recomputes from Last Path's own data.
- Comments on moved changes are internal notes in Jira Service Management projects, and ordinary comments in other
  project types.

## Privacy

What Last Path stores, what it writes to Jira, and what people who cannot see a work item still see: see
[PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).

Built for Codegeist 2026 by Juan David Sabogal. MIT licence.
