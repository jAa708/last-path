# Last Path

**Two safe changes can make one outage. Last Path sees it before Saturday.**

Last Path is a Forge app for Jira (and Jira Service Management) that reads each business service's redundancy and the
planned window of every change, and tells the change advisory board (CAB) which combinations of changes, each harmless
on its own, will together take a service down. Then it re-slots them, with one click or through a Rovo agent.

A change calendar flags every overlap in time. In the demo that is **28 warnings**. Last Path shows that only **3**
of them cut the last working path to a service, explains why (the exact servers and storage that go down together),
prices the risk, and proposes the smallest move that removes it.

## How it works

1. **Service map with redundancy.** Each business service is a reliability block diagram: series dependencies and
   redundancy groups such as "1 of 2 database paths" or "2 of 4 web servers".
2. **Minimal cut sets.** For every service the engine computes the smallest sets of configuration items whose
   simultaneous outage takes it down (up to 3 items), the same maths used in reliability engineering and fault trees.
3. **Interval sweep.** It walks the change schedule (plus a 30-minute rollback buffer) and, in every time slice,
   checks which cut sets are fully covered by changes that are down at the same time.
4. **Verdicts.**
   - *Outage (red):* two or more changes jointly cover a cut set while no single one does.
   - *No redundancy left (amber):* changes jointly remove all spare capacity; the service is up on a single path.
   - *Planned outage:* a single change takes a service down by itself (approve it as downtime).
   - *Safe:* everything else, including most of what the calendar warns about.
5. **Re-slot.** A greedy search moves one change at a time into allowed maintenance windows (never into a freeze),
   choosing the move that removes the most outage cost with the least delay, until no outage remains.

All logic runs inside Forge. No external services, no data egress.

## Try it (judges)

1. Install the app on your Jira Cloud site with the installation link from the submission.
2. Go to **Settings (gear) > Apps > Last Path setup** (Jira administration > Apps). Pick any project and click
   **Load demo**. It creates 25 demo change work items (label `last-path-demo`) for next Saturday night onward, plus a
   fictional two-data-centre company: 45 configuration items, 19 redundancy groups, 8 business services.
3. Open **Apps > Last Path** (the change board). You will see the calendar's overlap warnings against the real
   outages, each with the changes involved, the services that go down, minutes, users and money at risk, and the
   last path that is cut.
4. Click **Plan re-slot**, review the moves, then **Apply all moves**. The planned windows change and each moved work
   item gets a comment explaining why.
5. Open any demo work item: the **Last Path** panel shows whether it is safe on its own and what it collides with.
   On a work item that is not a change yet, click **Add to change schedule**, pick a time and, for example, `san-b`
   during the SAN-A firmware window, and watch it turn red.
6. In **Last Path setup**, change a redundancy group (for example the store web farm from 2 of 4 to 1 of 4) and the
   board recomputes every verdict. **Reset demo** puts everything back.
7. If your site has Rovo, open Rovo Chat and choose the **CAB Prep (Last Path)** agent: "Prepare the CAB", "Which
   changes take a service down together?", "Fix the collisions". It proposes moves and applies them only after you
   confirm.

## Forge modules

| Module | Purpose |
|---|---|
| `jira:globalPage` | Change window board: verdicts, risk, re-slot plan and apply |
| `jira:issuePanel` | Verdict for one change; add a work item to the schedule |
| `jira:adminPage` | Setup: load or reset the demo, edit redundancy groups |
| `rovo:agent` + 4 `action` modules | CAB Prep: list collisions, explain a change, propose and apply a re-slot |
| Forge KVS | Service map, windows, change schedule, pending plan |

Scopes: `read:jira-work`, `write:jira-work` (demo work items, comments, issue property `last-path`), `storage:app`.

## Develop

```
npm install
node --test test/      # engine tests: cut sets, sweep, demo verdicts, re-slot
forge deploy
forge install
```

## Limits of this version

- The service map comes from the built-in demo; importing it from Assets/CMDB is the next step.
- Verdicts are deterministic (a service is down or not); failure probabilities are not modelled.
- Times are shown in the time zone of the admin who loaded the demo.

## Privacy

Last Path stores no personal data. See [PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).

Built for Codegeist 2026 by Juan David Sabogal. MIT licence.
