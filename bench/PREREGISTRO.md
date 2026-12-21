# Last Path benchmark pre-registration

Registered on 2026-12-20 (Bogotá), before running any tests or measurements.
This is the protocol for the full run. Keep failed results. Append a dated
Amendment here if the protocol has to change. Never select seeds by outcome.

## Inputs and conventions

All distributions are synthetic assumptions. Use Mulberry32, integer seeds,
inclusive uniform integer ranges and uniform choices unless specified. Convert
Saturday-relative local times to integer minutes at a fixed UTC−05:00, starting
2027-01-02 00:00. Intervals are half open. A change removes all its CIs for
its duration plus 30 minutes of rollback. Calendar warnings use planned time
only. For scheduling, now is one day before Saturday, lead and grid are both
30 minutes. Keep durations and fit the whole buffered interval in a permitted
window. No locks or freezes in these experiments. Report sample percentiles
by linear interpolation at (n − 1) p, omit undefined ratios and give counts.

**Ordinary company, A and B.** Seeds 1 through 1000, one company per seed.
One business unit in two data centres. Draw 6–10 services, each in series
over shared infrastructure (core plus a selection of the other three pairs),
one dedicated group and a share of 2–7 additional groups. Cover all groups.
Include a standalone dependency on one service. Use 1-of-2 pairs, 2-of-3 and
2-of-4 clusters, and 1-of-2 database paths each needing a database and local
storage. Include each kind and at least two 2-of-4 groups, draw remaining
dedicated and additional shapes from the four kinds. This fits 10–25 groups
and 30–80 CIs. Draw users in hundreds from 300 to 120000 and hourly cost in
hundreds from 1500 to 65000. Treat costs as illustrative currency units.

Draw 20–40 changes. Plant 2–4 joint outages on distinct non-infrastructure
groups, taking one CI per required failed member, in successive three-hour
blocks on Saturday and Sunday (00:00–06:00). Use staggered hour-long jobs
including planned overlaps and possible buffer-only pairs. On Tuesday
(20:00–24:00) put two changes in a separate 2-of-4 group, two harmless
overlapping jobs on different groups and an isolated single-point outage.
Fill the rest with individual CI work on redundant groups across Saturday,
Sunday, Wednesday and Thursday (weekday windows 20:00–24:00). Use 15-minute
steps, durations 15–180 minutes. Other collisions and merged causes can
arise naturally. Planted labels are never the reference.

## A. Does the engine agree with independent evaluation?

Compare analyze with a separate interpreter of the raw service grammar on
every exact event slice, weighted by elapsed minutes. Count every service
while at least one change anywhere is active including rollback. Include
any spurious reported time outside that union. Reconstruct reported states
from each service's interval union, not the enclosing event bounds.

* Down with any active change sufficient by itself is outage-alone.
  Otherwise down is outage-joint.
* While up, try failing each remaining CI. A new single point absent at
  baseline and not created by any one active change on its own gives
  no-redundancy-joint. Otherwise the state is fine.
* Apply no presentation filters to the reference. In particular, analyze
  can suppress an exposure around a collision. Count that difference.

Report overall and per-class binary agreement, counts in each direction,
and every mismatch as a seed, service, time range and verdict pair.
Independently take down the CIs of every reported collision alternative
for each listed service. Require failure together and survival for every
member alone. Missing alternatives also fail. **Pass only with zero
disagreeing service-minutes (100% agreement) and zero invalid explanations.**

## B. How noisy is a plain calendar?

Reuse exactly the A runs. A warning is one unordered pair of planned
overlaps touching a common service (analyze.naive). A real outage is one
reported joint collision event, even across several services. A warning
belongs if both keys occur in the event. Count a pair at most once. An
outage is missed if no such pair exists, including buffer-only collisions.
An outage needs three or more changes if its smallest alternative has
size at least three, irrespective of how many keys are in the union.

Report per-company median, p10, p90 for warnings, outages, warnings per
outage, fraction of warnings belonging, fraction of outages missed and
fraction needing at least three changes. Also give pooled counts and
ratios. **Descriptive only.**

## C. Can the greedy scheduler clear what a two-move search can clear?

Seeds 10001–10300, 300 small instances. Two services share a 2-of-3
cluster and each has a private group (a pair or a 2-of-4). Draw 4–8
distinct CI jobs of 30 or 60 minutes, 1–3 nightly windows on consecutive
days, each 120, 150 or 180 minutes. Plant a minimum outage in a random
group at the first window's start. Place remaining jobs on random legal
30-minute slots. All jobs are individually safe.

Enumerate the unchanged plan, every legal single move and every simultaneous
pair of moves on different keys, including moves earlier and intermediate
steps that would not improve the score. Check closure by direct independent
evaluation. Among schedules with no joint outages minimize changed keys
then summed absolute start displacements in minutes. Replay the full
proposeReslot plan with its default budget of eight, including any optional
redundancy moves. Report the fraction clearing all outages among cases the
bounded search can clear. On common successes report greedy minus optimum
in changed keys and total absolute displacement, with means and percentiles.
Keep signed differences. Also give the exact tie rate on both objectives.
**Descriptive only.** The two-move limit applies to the reference.

## D. How long do the public functions take locally?

Scale the ordinary company to four business units of eight services and
five extra groups each (about 200 CIs in two data centres). Use 25, 100,
250 changes company-wide, the same plants and windows, with 30-minute
steps for background starts and durations (30–180 minutes). For re-slotting
offer one dedicated Friday 00:00–04:00 make-up window and the default
eight-move budget. The search cost depends on the available slots.

Use seeds 20001–20030 at each size, one timed call of each function per
seed (30 each). Time synchronous calls with a monotonic wall clock,
including compilation, excluding input generation and reporting. Run
serially in ascending size and seed order, analyze then proposeReslot.
Warm up both once on seed 20000 at 25 changes. Retain all samples, give
p50 and p95. **Pass if analyze p95 at 250 is strictly below 2 seconds.**
No timing threshold for proposeReslot.

## E. Does the fixed demo still match?

Run demo.js once with the same Saturday, buffer and ref-to-key mapping
as the engine tests. **Expect 28 warnings and 3 joint outages.** Print
per-service minutes and money (minutes × hourly rate / 60), distinguishing
joint outages, planned outages and exposures. Exposures have no downtime.

## Running and recording

From the repository root use `node bench/run_bench.js`. Record command,
date, Node version and git HEAD. Produce both RESULTS.md and results.json
from that run. Target under 20 minutes. The `--quick` check uses only the
first 10 A/B seeds, first 5 C seeds and first timed D seed per size, the
same warm-up and the same E. Target under 60 seconds. Quick results are
provisional and never substitute for the full run.

## Amendment · 2026-12-20 (Bogotá), before the service-level rerun

For A, check each service's own alternatives. The event list must equal
their union. Keep the collision and individual-job counts and also score
planned outages, exposures and run-ups. Every alternative needs a real
reference slice with the same service and state, overlapping its reported
service intervals and all its buffered jobs for a positive duration. Require
the subset to cause the outage, or to leave the service up with one of
that slice's reported joint single points. Removing any member must undo
that outage or that specific single point. Require zero invalid explanations,
including missing lists and incorrect event unions. This checks listed
causes only. Seeds, minute scoring and thresholds stay unchanged.

For C and D, the runner uses the engine default. Its current
limit is 12 distinct moved jobs. The original text called the default eight.
Keep the same calls so the measured search remains the public default.

## Scheduling note · 2026-12-20 (Bogotá), before the final rerun

After the first service-level run, a comparison with the previous version
showed that evaluating all destinations could favour a shorter outage over
freeing the moved job when outage counts and costs tied. The engine now
uses a free destination to break that tie before comparing exposure counts.
Repeat the entire protocol with the same seeds and thresholds. Experiment C
remains descriptive and includes the cases that prompted this adjustment.
