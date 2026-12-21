# Last Path benchmark · full run

Ran `node bench\run_bench.js` on 2026-12-21T22:37:25.819Z with Node v26.15.1 (win32 x64).
Source commit `c708055102a30639019653579377d5aefbaf2d71`. Match the measured files by the SHA-256
hashes in `results.json` (computed with LF line endings, as the repository serves them).
Measurement time was 79.87 s. The rollback buffer was 30 min.

| Question | Result | Criterion | Verdict |
|:--|:--|:--|:--|
| A. Exactness across 1,000 companies | 0 of 10,196,700 service-minutes disagree, 0 invalid explanations | 0 disagreements and 0 invalid explanations | Pass |
| B. Planned calendar warnings per joint outage | 4.50 (2.20–9.00) median (p10–p90) | Descriptive | — |
| B. Calendar warnings per joint outage with 30 min rollback | 5.75 (3.00–11.25) median (p10–p90) | Descriptive | — |
| C. Planner clearance where bounded search succeeds | 99.14% (231/233) | Descriptive | — |
| D. analyze p95 with 250 changes | 0.04755 s | < 2 s | Pass |
| E. Demo as registered (SSO reboots at 02:00 and 02:20) | 28 warnings, 3 joint outages | 28 and 3 respectively | Pass |
| Shipped demo (both SSO reboots booked 00:00–05:30, 40 minutes declared each) | 38 warnings, 3 joint outages | Descriptive | — |

## A. Agreement by service-minute

Overall agreement was **100.0000%**. Differences occurred in 0 companies.
The 29,978 single-item jobs create 37,041 active spans. Summing spans × services within each company gives **296,439 distinct checks**. Weighting each check by elapsed minutes gives 10,196,700 service-minutes.
The engine enumerates minimal causes exactly through `EXACT_LIMIT = 7` active changes touching a service. Above that cap, cause lists may be partial and participants conservative. The verdict comparison is by service and time. It does not test completeness of the lists or single-change informational findings.
Both implementations use the same model and synthetic inputs. Agreement measures consistency within that model.
Each row compares membership in that state across all scored minutes. Recall uses only minutes in that reference state.

| State | Reference min | Reported min | Missed min | Extra min | Agreement | Recall |
|:--|--:|--:|--:|--:|--:|--:|
| outage-joint | 282,075 | 282,075 | 0 | 0 | 100.0000% | 100.00% |
| outage-alone | 60,000 | 60,000 | 0 | 0 | 100.0000% | 100.00% |
| no-redundancy-joint | 213,630 | 213,630 | 0 | 0 | 100.0000% | 100.00% |
| fine | 9,640,995 | 9,640,995 | 0 | 0 | 100.0000% | 100.00% |

Checked **10,221 alternatives by service** against actual time slices. Invalid explanations totaled 0.
These comprise 5,547 collision causes, 1,000 planned outage causes, 1,876 exposure causes, 1,798 run-up causes and 0 covered causes.
The collision checks also tested 12,113 individual members alone. The benchmark verifies listed causes and their event unions. For covered downtime it also verifies slice unions and enumerates every subset through seven active changes touching the service. Other lists may be incomplete.

## Post-registration addendum · multi-item and rolling changes

This extra run keeps the same maps, first items and times as A. Mulberry32 with seed 30000 + company seed draws a uniform size from 1 to 3, then extra distinct items uniformly without replacement. Each multi-item job rolls with probability 1/3. At most one of its items is down at once through rollback. The separate interpreter enumerates choices for each service and fault probe.
Of 29,978 jobs, 10,028 have one item, 9,986 two and 9,964 three. 6,703 are rolling.
The same comparison covers 37,041 active spans and **296,439 distinct span × service checks**. Agreement was **10,196,700/10,196,700 service-minutes** (0 disagreements). Of 20,763 listed service causes, 0 were invalid. Pass under the A thresholds.
All addendum rows, class counts, mismatches and invalid causes are separate under `addendum` in results.json.

## Second post-registration addendum · overlapping rolling phases

A separate stream uses Mulberry32 with 60000 + seed. Cases start at seed 1 per row. The first two rows use five overlapping jobs, four rolling, with shared nested groups. The repeat row duplicates an item within each job. The nested row includes an individually fatal phase. The pool row uses three rolling jobs on the same 16 servers for 30 to 60 minutes per job. Buffers cycle through 0, 15 and 30 minutes.
The 220 schedules contain 1060 changes, 860 rolling. The independent interpreter checked 3,700 span × service pairs and 35,701 service-minutes. Disagreements totaled 0 minutes. Of 3,684 causes (772 covered), 0 checks failed. Pass. Raw cases are under `hardRolling` in results.json.
A covered cause is checked during planned downtime without adding minutes. Each rolling alternative must be minimal with the same phase assignments. Conservative fallback fails this exact comparison.

| Shape | Cases | Span × service checks | analyze p50 (ms) | analyze p95 (ms) |
|:--|--:|--:|--:|--:|
| repeat | 100 | 1,800 | 4.339 | 6.343 |
| nested | 100 | 1,800 | 3.890 | 5.368 |
| pool | 20 | 100 | 0.727 | 1.278 |

## B. What the calendar flags

**These shares describe the generated schedules.** The generator sets the mix by planting two- and three-change outages,
including pairs with zero planned overlap ([generator.js, lines 142–153](../src/engine/generator.js#L142-L153)),
and adding background work ([lines 164–179](../src/engine/generator.js#L164-L179)). Real schedules may differ.

Both calendars flag each overlapping pair on a shared service once. A warning belongs to a joint outage
when both jobs appear in the finding. A warning alone does not establish that the pair can take a service down.
The supplementary calendar adds the engine’s 30-minute rollback buffer to every planned end.

Across 3,861 joint outages, 782 had at least three changes in their shortest listed cause.
With planned times, 4,010 of 19,097 warnings belonged to outages and 1,183 outages had no warning.
With rollback, 6,183 of 24,055 warnings belonged to outages and 0 outages had no warning.

Percentiles give companies equal weight. The last column divides pooled counts, using means for warnings and joint outages.

| Per company | Calendar | n | p10 | Median | p90 | Pooled |
|:--|:--|--:|--:|--:|--:|--:|
| Warnings | Planned | 1,000 | 8.00 | 17.00 | 34.10 | 19.10 |
| Warnings | +30 min rollback | 1,000 | 11.00 | 21.00 | 42.00 | 24.06 |
| Joint outages | Planned | 1,000 | 2.00 | 4.00 | 5.00 | 3.86 |
| Joint outages | +30 min rollback | 1,000 | 2.00 | 4.00 | 5.00 | 3.86 |
| Warnings per outage | Planned | 1,000 | 2.20 | 4.50 | 9.00 | 4.95 |
| Warnings per outage | +30 min rollback | 1,000 | 3.00 | 5.75 | 11.25 | 6.23 |
| Warnings belonging to outages | Planned | 1,000 | 7.69% | 22.22% | 46.21% | 21.00% |
| Warnings belonging to outages | +30 min rollback | 1,000 | 12.50% | 27.27% | 53.85% | 25.70% |
| Outages with no warning | Planned | 1,000 | 0.00% | 25.00% | 66.67% | 30.64% |
| Outages with no warning | +30 min rollback | 1,000 | 0.00% | 0.00% | 0.00% | 0.00% |
| Outages with a shortest cause of at least three changes | Planned | 1,000 | 0.00% | 20.00% | 50.00% | 20.25% |
| Outages with a shortest cause of at least three changes | +30 min rollback | 1,000 | 0.00% | 20.00% | 50.00% | 20.25% |

## C. Moving work within allowed windows

The shipped planner first looks for one move, then two that clear both joint outages and no-redundancy findings. It tries a deterministic number of candidates before the greedy fallback and checks intermediate safety. Historical JSON fields beginning with “greedy” measure the shipped planner.
The registered simultaneous reference found 233 feasible cases. The planner cleared 231 and tied both objectives in 124. The following post-registration comparison requires a safe write order for the reference too. It rejects 27 otherwise clear pairs that would add downtime in either order. This changes feasibility or the optimum in 0 instances.
The independent interpreter replayed all 529 proposed steps in order, checking each prefix for new service downtime and both final risk classes. This measures schedule safety. It cannot establish live Jira permissions, write success or network timing.
The exhaustive search evaluated 244,466 schedules in 300 instances.
It could clear 233 instances with at most two moves. The shipped plan cleared 231 of them (99.14%).
It also cleared 12 outside that set with a larger move budget. Overall, it cleared outages in **243/300** cases and both types of risk in 198.

The planner used more moves than the outage-only optimum in 103 of 231 common successes.
On the 231 common successes, both move count and displacement matched the optimum in 124 cases (53.68%).
This measures ties against an outage-only search of up to two moves. It does not establish general planner optimality. Differences include optional redundancy work. Negative minutes mean less displacement, which can come at the price of more moves.

| Planner minus bounded optimum | Mean | p10 | Median | p90 |
|:--|--:|--:|--:|--:|
| Changed jobs | 0.45 | 0.00 | 0.00 | 1.00 |
| Total absolute displacement (min) | 432.47 | 0.00 | 0.00 | 1,440.00 |

## D. Local wall time

Calls per function and size total 30. Scheduling uses a dedicated Friday make-up window.
Times include compilation. Machine load and the available slots affect these numbers.

| Changes | Median CIs | analyze p50 (ms) | analyze p95 (ms) | proposeReslot p50 (ms) | proposeReslot p95 (ms) |
|--:|--:|--:|--:|--:|--:|
| 25 | 208.0 | 1.992 | 3.149 | 22.949 | 207.822 |
| 100 | 208.0 | 6.731 | 10.511 | 159.011 | 290.580 |
| 250 | 208.0 | 32.452 | 47.553 | 1,207.983 | 2,050.581 |

## E. Demo service impact

E was registered for the demo as it was then: two 40-minute SSO reboots booked at 02:00 and 02:20.
Its criterion is checked on that demo: 28 warnings, 3 joint outages and 91,500 at risk.
In the shipped demo, both reboots book 00:00–05:30 on Saturday. Including rollback, overlap is possible through 06:00. Each declares 40 minutes of downtime plus 30 minutes of rollback. The joint outage can last up to 70 minutes while the times are unfixed.
The shipped demo is described below. It is not a registered result.

Saturday starts at 2027-01-02T05:00:00.000Z. For the shipped demo the engine reports 38 calendar warnings and 3 joint outages.
Rounded joint outage cost is up to 101,700 illustrative currency units.
All demo outages fall outside business hours in America/Bogota. The amount is the illustrative off-hours rate times downtime minutes divided by sixty. Exposure minutes carry no downtime cost. Only affected services appear.

| State | Changes | Service | Minutes | Off-hours rate / h | Amount |
|:--|:--|:--|--:|--:|--:|
| outage-joint | D05 + D06 + D07 | Online store | 80 | 45,000 | 60,000.00 |
| outage-joint | D03 + D04 | Customer login (SSO) | up to 70 | 30,000 | up to 35,000.00 |
| outage-joint | D03 + D04 | HR portal | up to 70 | 600 | up to 700.00 |
| outage-joint | D01 + D02 | Payroll | 90 | 4,000 | 6,000.00 |
| outage-alone | D23 | Reporting | 150 | 600 | 1,500.00 |
| no-redundancy-joint | D08 + D09 | Payroll | 60 | 4,000 | 0.00 |
| no-redundancy-joint | D08 + D09 | Email | 60 | 3,000 | 0.00 |
| no-redundancy-joint | D05 + D06 | Online store | 10 | 45,000 | 0.00 |

See [the protocol](PREREGISTRATION.md), [methods and limitations](README.md) and [all observations](results.json).
