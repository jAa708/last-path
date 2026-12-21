# Last Path benchmark · full run

Ran `node bench\run_bench.js` on 2026-12-21T05:28:46.219Z with Node v26.15.1 (win32 x64).
Measured from an internal commit; the public history is squashed, so match the measured files by the SHA-256
hashes in `results.json` (computed with LF line endings, as the repository serves them).
The protocol was later renamed from `PREREGISTRO.md` to `PREREGISTRATION.md` (an English file name); its content
and hash are unchanged, so `results.json` still lists it under the old name.
Measurement time was 122.38 s. The rollback buffer was 30 min.

| Question | Result | Criterion | Verdict |
|:--|:--|:--|:--|
| A. Exactness across 1,000 companies | 0 of 10,196,700 service-minutes disagree, 0 invalid explanations | 0 disagreements and 0 invalid explanations | Pass |
| B. Planned calendar warnings per joint outage | 4.50 (2.20–9.00) median (p10–p90) | Descriptive | — |
| B. Calendar warnings per joint outage with 30 min rollback | 5.75 (3.00–11.25) median (p10–p90) | Descriptive | — |
| C. Greedy clearance where bounded search succeeds | 97.85% (228/233) | Descriptive | — |
| D. analyze p95 with 250 changes | 0.05532 s | < 2 s | Pass |
| E. Demo | 28 warnings, 3 joint outages | 28 and 3 respectively | Pass |

## A. Agreement by service-minute

Overall agreement was **100.0000%**. Differences occurred in 0 companies.
Each row compares membership in that state across all scored minutes. Recall uses only minutes in that reference state.

| State | Reference min | Reported min | Missed min | Extra min | Agreement | Recall |
|:--|--:|--:|--:|--:|--:|--:|
| outage-joint | 282,075 | 282,075 | 0 | 0 | 100.0000% | 100.00% |
| outage-alone | 60,000 | 60,000 | 0 | 0 | 100.0000% | 100.00% |
| no-redundancy-joint | 213,630 | 213,630 | 0 | 0 | 100.0000% | 100.00% |
| fine | 9,640,995 | 9,640,995 | 0 | 0 | 100.0000% | 100.00% |

Checked **10,221 alternatives by service** against actual time slices. Invalid explanations totaled 0.
These comprise 5,547 collision causes, 1,000 planned outage causes, 1,876 exposure causes and 1,798 run-up causes.
The collision checks also tested 12,113 individual members alone. The benchmark verifies listed causes and their event unions. Other possible causes may be absent.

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

The exhaustive search evaluated 244,466 schedules in 300 instances.
It could clear 233 instances with at most two moves. The greedy plan cleared 228 of them (97.85%).
It also cleared 12 outside that set with a larger move budget.

On the 228 common successes, both move count and displacement matched the optimum in 120 cases (52.63%).
Differences include optional redundancy work. Negative minutes mean less displacement, which can come at the price of more moves.

| Greedy minus bounded optimum | Mean | p10 | Median | p90 |
|:--|--:|--:|--:|--:|
| Changed jobs | 0.46 | 0.00 | 0.00 | 1.00 |
| Total absolute displacement (min) | 426.71 | 0.00 | 0.00 | 1,440.00 |

## D. Local wall time

Calls per function and size total 30. Scheduling uses a dedicated Friday make-up window.
Times include compilation. Machine load and the available slots affect these numbers.

| Changes | Median CIs | analyze p50 (ms) | analyze p95 (ms) | proposeReslot p50 (ms) | proposeReslot p95 (ms) |
|--:|--:|--:|--:|--:|--:|
| 25 | 208.0 | 3.716 | 7.358 | 67.243 | 155.242 |
| 100 | 208.0 | 17.299 | 23.761 | 647.953 | 1,496.483 |
| 250 | 208.0 | 41.694 | 55.322 | 2,571.715 | 4,905.899 |

## E. Demo service impact

Saturday starts at 2027-01-02T05:00:00.000Z. The engine reports 28 calendar warnings and 3 joint outages.
Rounded joint outage cost totals 151,167 illustrative currency units.
The amount is hourly rate times minutes divided by sixty for downtime. Exposure minutes carry no downtime cost. Only affected services appear.

| State | Changes | Service | Minutes | Hourly rate | Amount |
|:--|:--|:--|--:|--:|--:|
| outage-joint | D05 + D06 + D07 | Online store | 80 | 65,000 | 86,666.67 |
| outage-joint | D03 + D04 | Customer login (SSO) | 50 | 42,000 | 35,000.00 |
| outage-joint | D03 + D04 | HR portal | 50 | 3,000 | 2,500.00 |
| outage-joint | D01 + D02 | Payroll | 90 | 18,000 | 27,000.00 |
| outage-alone | D23 | Reporting | 150 | 1,500 | 3,750.00 |
| no-redundancy-joint | D08 + D09 | Customer login (SSO) | 60 | 42,000 | 0.00 |
| no-redundancy-joint | D08 + D09 | Payroll | 60 | 18,000 | 0.00 |
| no-redundancy-joint | D08 + D09 | Email | 60 | 9,000 | 0.00 |
| no-redundancy-joint | D05 + D06 | Online store | 10 | 65,000 | 0.00 |

See [the protocol](PREREGISTRATION.md), [methods and limitations](README.md) and [all observations](results.json).
