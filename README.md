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

**The developer who wants to release this weekend, and the change manager who has to say yes.** It pays off where servers are paired and there
are about ten maintenance windows a month or more. These outages are rare, expensive and cheap to check.

- **It happens to teams that prepare.** On 19 November 2026 a voice provider lost some calls for 72 minutes. Its
  [report](https://www.bandwidth.com/support/en/articles/19021934-rfo-20261119-voice-jfk) gives the cause: “overlapping maintenance activities on the two database nodes of a cluster”.
  *Replay a real outage* on the board shows that afternoon.
- **It happens to software teams.** GitLab publishes the changes behind GitLab.com. In November 2026 two of them were requested for the same four database servers at the
  same hour, and a person noticed seven minutes later. In two years, people moved or held 14 changes because of other planned work. We read 514 of those changes: 41 pairs overlapped, and
  Last Path would have called none an outage. [The study](docs/gitlab-look-back/REPORT.md) also says what it would have missed.
- **Most overlaps are harmless.** In [one year of Wikimedia’s public maintenance](bench/wikimedia/README.md), 104 of 12,537 pairs used up a group’s last spare. They came in bursts, most of them during one campaign in March.

GitLab and Wikimedia have not reviewed this and do not use Last Path. No team has piloted it yet. **Look back** tells you what it would have found in your own last quarter.

**What Jira already does.** The change calendar shows changes, freezes and maintenance windows, and Atlassian’s risk view
[highlights concurrent changes](https://support.atlassian.com/jira-service-management-cloud/docs/incident-prevention-centre-in-service-collection/)
on overlapping services or assets. **What Last Path adds.** It counts, minute by minute, whether enough is left running. Most overlaps drop out. Two
changes on different servers stay in when together they take the last spare.

## What you can do with it

- **See it.** The board opens with this week’s problems in order. *Play the night* shows each path going dark, and the service that falls with it.
- **Fix it.** *Find safe times* proposes the fewest moves it can find inside your maintenance windows. You choose which ones to apply, and Last Path writes the new dates to Jira.
- **Watch it.** The board says what changed since you last looked. Last Path can also leave one comment on a change that becomes risky.
- **Look back.** Replay the changes you closed last quarter against your map. It is read-only.
- **Bring your own map.** Read it from Assets, choose a CSV or JSON file, or build it on screen. A coding agent can [draft it](docs/mcp.md#draft-a-service-map).
- **Ask it.** CAB Prep answers in Rovo. Coding agents use eleven [MCP tools](docs/mcp.md).

![A change in Jira with the Last Path sidebar: outage, what fails, and Find a safe time](docs/images/sidebar.jpg)

## Try it in a sandbox

Use the installation link from the submission. You need a Jira administrator account and must be
able to create, edit and comment on work items in a disposable project.

1. Open **Apps → Last Path → Get started**, choose a project and click **Load demo**. It creates Jira work items
   labelled `last-path-demo`, with a fictional map and schedule. Where the project lacks date fields, Last Path keeps
   the demo times in the app.
2. Open **Apps → Last Path**. It opens on Payroll, the first certain outage of the week, with the paths that fail. **Play the night**
   shows it happen, and **Next problem** goes to the next one.
3. Open one of its changes in Jira and expand **Outage check** in the sidebar. In Jira search, try
   `lastPathVerdict = outage` or `lastPathServices ~ "Payroll"`.
4. Back on the board, click **Find safe times for 3 outages**. Two of the six moves say **Set an exact time**: the SSO
   reboots, with room for rollback between them. Untick one and the plan says what would still go down. Tick it again and
   click **Apply 6 moves**. Tick **The owners of these changes agreed**, then click **Move 6 changes**.
5. **Reset demo to its starting state** puts the sample map and dates back. Comments, links and CAB packs stay in Jira.
   Choose **Remove demo…** before connecting your own changes.

Then [set it up for your team](docs/setup.md): a map of what covers for what, and changes that name the servers they take down. Start with one service.

## Rovo and MCP

![Three moments of one chat beside ITC-2: the question, the preview that takes the week from 3 outages to 2, and Rovo's review card before anything is written](docs/images/rovo.jpg)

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

A Jira Automation rule can call CAB Prep when a change reaches approval. [How to set it up](docs/automation-rovo-agent.md).

## Evidence and limits

| Check | Result |
|---|---|
| Every verdict against a separate brute-force program | [296,439 checks, 0 disagreements](bench/RESULTS.md) |
| Outages found in 1,000 generated companies | [All 3,861](bench/simple-rules/RESULTS.md). A rule that warns on every shared group finds them too, but cannot say which service stops or when to move the work |
| Maintenance calendars of 74 companies, redundancy simulated | [About two joint outages a quarter in the ten busiest, none in the median one](bench/real-calendars/BY_VOLUME.md) |
| First map of GitLab.com by an agent new to Last Path | [Six minutes, 81 items, 53 questions for the owner](docs/gitlab-look-back/MAP_TRIAL.md) |

Last Path checks the recorded map and schedule. It cannot measure load or predict mistakes, and it only knows about work that is in Jira. [All the evidence and every limit](docs/evidence.md).

## Develop and verify

See the [Forge modules and permissions](manifest.yml). Run `node --test test/` from the repository root. The import checks
use recorded Assets responses and a simulated Jira. The [benchmark](bench/RESULTS.md) compares the engine with a separate
brute-force implementation on synthetic schedules. Run `node bench/run_bench.js` in a scratch clone because it rewrites
the result files. After editing `path-view/`, run `npm run build:path-view`.

[Changelog](CHANGELOG.md) · [Privacy](PRIVACY.md) · [Terms](TERMS.md) · [MIT licence](LICENSE) · Built for Codegeist 2026 by Juan David Sabogal.
