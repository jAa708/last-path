# Overlap rules versus Last Path

Post-hoc comparison on the existing benchmark inputs.

## 1,000 generated companies · 30-minute rollback

| Rule | Warnings per company | Warnings | Belonging | Share belonging | Missed | Cause of 2: B / M | Cause of 3+: B / M |
|:--|--:|--:|--:|--:|--:|--:|--:|
| R0 · Any overlap | 58.69 | 58,685 | 6,183 | 10.54% | 0 | 3,747 / 0 | 2,436 / 0 |
| R1 · Same service | 24.06 | 24,055 | 6,183 | 25.70% | 0 | 3,747 / 0 | 2,436 / 0 |
| R2 · Same item | 0.00 | 0 | 0 | — | 3,861 | 0 / 3,079 | 0 / 782 |
| R3 · Same redundancy group | 7.60 | 7,599 | 5,843 | 76.89% | 0 | 3,407 / 0 | 2,436 / 0 |
| R4 · Below group minimum | 3.28 | 3,278 | 3,278 | 100.00% | 782 | 3,278 / 0 | 0 / 782 |
| Last Path | 3.86 | 3,861 | 3,861 | 100.00% | 0 | 3,079 / 0 | 782 / 0 |

3,861 joint outages: 3,079 with a shortest cause of two changes and 782 of three or more. B = warnings belonging to an outage. M = outages with no warning.
R1 gives 19,097 planned warnings (19.10 per company) and 24,055 with rollback (24.06), matching [Part B](../RESULTS.md#b-what-the-calendar-flags).

## Shipped demo and pattern replays

| Rule | Demo W / B / M | Demo 2: B / M | Demo 3+: B / M | Four patterns W / B / M | Patterns 2: B / M | Patterns 3+: B / M |
|:--|--:|--:|--:|--:|--:|--:|
| R0 · Any overlap | 131 / 5 / 0 | 2 / 0 | 3 / 0 | 15 / 4 / 0 | 4 / 0 | 0 / 0 |
| R1 · Same service | 50 / 5 / 0 | 2 / 0 | 3 / 0 | 15 / 4 / 0 | 4 / 0 | 0 / 0 |
| R2 · Same item | 0 / 0 / 3 | 0 / 2 | 0 / 1 | 0 / 0 / 4 | 0 / 4 | 0 / 0 |
| R3 · Same redundancy group | 6 / 5 / 0 | 2 / 0 | 3 / 0 | 7 / 4 / 0 | 4 / 0 | 0 / 0 |
| R4 · Below group minimum | 2 / 2 / 1 | 2 / 0 | 0 / 1 | 4 / 4 / 0 | 4 / 0 | 0 / 0 |
| Last Path | 3 / 3 / 0 | 2 / 0 | 1 / 0 | 4 / 4 / 0 | 4 / 0 | 0 / 0 |

| Pattern · W / B / M | R0 | R1 | R2 | R3 | R4 | Last Path |
|:--|--:|--:|--:|--:|--:|--:|
| [two networks storage](../../samples/real-world/two-networks-storage.csv) | 4 / 1 / 0 | 4 / 1 / 0 | 0 / 0 / 1 | 2 / 1 / 0 | 1 / 1 / 0 | 1 / 1 / 0 |
| [two feeds power](../../samples/real-world/two-feeds-power.csv) | 4 / 1 / 0 | 4 / 1 / 0 | 0 / 0 / 1 | 2 / 1 / 0 | 1 / 1 / 0 | 1 / 1 / 0 |
| [control plane clusters](../../samples/real-world/control-plane-clusters.csv) | 4 / 1 / 0 | 4 / 1 / 0 | 0 / 0 / 1 | 2 / 1 / 0 | 1 / 1 / 0 | 1 / 1 / 0 |
| [two database nodes](../../samples/real-world/two-database-nodes.csv) | 3 / 1 / 0 | 3 / 1 / 0 | 0 / 0 / 1 | 1 / 1 / 0 | 1 / 1 / 0 | 1 / 1 / 0 |

W = warnings. The demo has 2 two-change outages and 1 three-or-more-change outage. Each replay has one two-change outage. The maps and schedules are illustrative.

## What the numbers measure

R3 counts a pair when both jobs touch a common mapped threshold group in a service dependency tree. A threshold group specifies a minimum number of live members. Named and inline groups count at every nesting level, including explicit groups that require all members. An item belongs to every group above it, through nested groups and through series branches. Two items in the same series branch also qualify for R3. A series branch is a single member of its parent and needs all its children. R4 asks whether taking only the pair's items down puts any shared group below its minimum, evaluating nested thresholds recursively. When work rolls one item at a time, a feasible combination of phases must breach the threshold.

All rules use half-open booked windows plus rollback for scoring. The planned R1 check uses the engine's `naive` pairs. Each pair rule produces one warning per unordered pair, even across services or groups. Last Path produces one warning per joint-outage finding, including findings that span services. Planned outages and loss-of-redundancy findings are tracked separately by the engine.

Pair membership follows Part B. Both tickets must appear in the combined list for the same reference event. A pair counts once overall and may count in both shortest-cause columns if it matches both kinds of event. A warning with no matching outage has no shortest cause. Requiring both tickets to appear together in one minimal alternative credits 5,753 R3 warnings and 3,278 R4 warnings. See [results.json](results.json) for every pair rule.

For the companies, [brute force](../bruteforce.js) supplies joint service-time slices. We enumerate their minimal causes, join adjacent slices on each service and group segments with the same participant list across services. A Last Path alert matches an event with the same participants and a positive time overlap on a common service. The shipped demo and the [four replay schedules](../../test/realworld.test.mjs) use engine findings as truth, so Last Path's own match rate there follows by construction. The demo includes unfixed bookings.

## When a group warning helps

R4 caught every two-change outage and all four pattern replays with 100.00% of its generated warnings belonging to an outage. Last Path also caught the 782 generated outages (20.25%) that needed three or more changes and R4 missed. The [generator](../../src/engine/generator.js) plants both kinds of outage and avoids overlapping work on the same item, which explains the absence of R2 warnings in this workload. These shares describe the generated schedules.

R3 and R4 flag a pair from a common group and a booking overlap. Last Path can tell the manager which services actually stop, for how many minutes, which minimal combinations of changes cause each outage, and which surviving items would take the service down if they failed. For example, the unfixed SSO reboots put Customer login and HR at risk for up to 70 minutes each. The separate domain-controller finding names the one controller left for Payroll and Email. See the [shipped demo benchmark](../RESULTS.md#e-demo-service-impact).

## Small cases checked independently

- **One server is enough.** R3 warns about work on A and B. Server C keeps the service up and becomes the only one left. R4 is silent.
- **Two jobs take out the same path.** A and B are both required on the first path, and C is an independent path. R3 warns when jobs touch A and B. Either job already leaves the service on C, so the pair causes no joint outage or joint loss of redundancy. R4 is silent.
- **The primary group fails and the fallback holds.** The primary pool runs on either A or B. Work on both takes it down, so R3 and R4 warn. The service stays up through its independent fallback C, now the sole remaining path.
- **The third job trips the threshold.** One of A, B and C is enough to run the service. All three jobs together take it down. R3 warns on all three pairs. Each pair leaves one server available, so R4 misses the outage.

R3 warned on every joint outage in the measured schedules and the small cases. In this model, follow a failed service through its required series links to the first failed threshold. If only one job touched that threshold, that job alone would stop the service. Therefore at least two contemporaneous jobs touch the same group. With exactly two necessary jobs, that group also passes R4’s breach test.

Run `node bench/simple-rules/run.js` from the repository root. [Raw results](results.json) include every seed in order, both R1 checks, per-pattern counts and the four fixture inputs and reference slices.
