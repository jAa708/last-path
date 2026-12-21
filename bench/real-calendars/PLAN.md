# Real public calendars and simulated maps

Registered on 2026-12-21 before data calculations, tests or simulation. The supplied
Statuspage report, CSV schema and examples, engine and benchmark were available
when choosing this design. The published overlap figures below are input checks.
There is no pilot, outcome target, power claim or tuning step.

## Population and clock

* Read the frozen UTF-8 files in `material/calendarios`. Use the report's one host
  per page, all retained statuses and at least five usable windows per page.
  Check membership, bounds and counts against `pages.csv`. Check the report's
  74 pages, 2,651 windows, 523 windows with an overlap, 551 pairs, 91 with
  common IDs, 439 disjoint and 21 missing lists. Preserve the original planned
  bounds from `maintenances.csv` as UTC epoch milliseconds. Use half-open
  intervals throughout. Back-to-back work has no overlap.
* One page represents one company. One distinct page-local component ID in
  the union of the current catalogue (`components.csv`) and the retained
  notices represents one customer service. This keeps historical IDs and lets
  otherwise unmentioned services depend on shared infrastructure. Never pool by
  name. Report catalogue coverage, missing-list windows and pages without any
  mappable work. Empty lists stay in the calendar only. Call the engine even
  for an empty schedule. Zero cases there means zero assessed cases.
* D = (latest end − earliest start) / 86,400,000 on **all** retained windows
  of a page. Include gaps, future dates and work without components. No
  rollback, padding to a month, truncation at retrieval or active-day filter.
  Report coverage spread and counts under 30 days. Short spans extrapolate
  and long ones dilute bursts. These are rates over the published span.

## Assumptions fixed for the sweep

Use the full product in the order below, leftmost factor slowest. Run 200
replicates numbered 0–199 for each page and setting, 74 × 200 = 14,800
page-maps per setting, 27 settings and 399,600 engine calls. The headline
setting is **broad / some / mixed**, selected as the middle of the design.
No scenario is a fitted probability distribution for actual companies.

| Factor | Values and meaning |
| --- | --- |
| Group size | small = uniform {2,3}, broad = uniform {2,3,4,5}, large = uniform {4,5} members per group |
| Sharing | none = 0, some = 0.25, high = 0.75 chance of sharing within an eligible block |
| Required live members | tight = n − 1, mixed = discrete uniform 1 through n − 1, loose = 1, drawn per physical group |

1. Each service independently needs 1, 2 or 3 groups with equal probability,
   in series. Label the dependency positions 1 through its draw. All groups
   have distinct, initially healthy members. No nesting, pre-existing failures,
   standby delays, planted cases, singletons, rolling work or common faults.
   At n = 2 all three rules coincide.
2. At each position independently shuffle the services having that position
   (descending Fisher–Yates). For m > 0 divide this list in order into
   ceil(m / 8) balanced blocks, larger blocks first. For each block of at
   least two services, with probability p use **one** common group, otherwise
   one private group per service. A singleton gets a private group. This
   models local shared infrastructure without a mandatory company-wide
   dependency on a large public page. Eight is an assumed cap. p applies to
   a block, not to arbitrary pairs. Report the realized fraction of all
   service positions on shared groups. Blocks never cross pages or positions.
3. One notice with a nonempty list is one simultaneous change. For each
   distinct listed ID independently pick a uniform position, then one
   uniform member of its group, with replacement across picks. Fail the
   union for the whole published window. Identical picks take down one
   member once. A multi-service job can remove several distinct members
   of a shared group and cause planned downtime. A window does not prove
   downtime. Assume a static map even for a long span.
4. Use the engine's Mulberry32 generator. Sort hosts and component IDs by
   JavaScript string order, changes by start, end and then maintenance ID.
   With zero-based host index h, replicate r, stream s, use seed
   20261221 + 8 × (200h + r) + s. Stream 0 draws dependency counts, 1
   shuffles, 2 draws one sharing uniform per block, 3 and 4 draw size
   and threshold uniforms per position in shuffled order, 5 and 6 draw
   position and member uniforms per listed ID in sorted order within change.
   Shared groups use the first position's size and threshold draws. Consume
   uniforms even when a rule ignores them. Convert U to a zero-based choice
   by floor(U × number of choices). Reuse these uniform draws across settings
   to isolate assumption effects. No map selection by result.

## Counting the workload

* P counts all unordered overlapping pairs on one page, once per pair.
  Count distinct windows in any such pair. S counts pairs sharing at least
  one published component ID. U counts pairs with either list absent or
  empty. M = P − U counts comparable pairs. Only M − S have two known,
  disjoint lists. Compute these fixed quantities once per page. The engine's
  `naive` requires a common mapped service, a different rule.
* Run the unmodified `analyze` on every page-map, with `bufferMin: 0`,
  `now: null`, `includeSlices: true` and `planning: true`. This returns
  the full event arrays and skips unrelated display work. Build native
  topology objects for the engine directly. Report pages beyond the
  importer service count limit. This experiment tests the engine only.
* Count merged event cards, once per returned entry across affected services.
  R = collisions (joint Outage), A = exposures (joint No redundancy left),
  L = alone (Planned outage). Also tally runUps folded into red and
  coveredCollisions coinciding with planned downtime. Neither is an extra
  primary card. A single job using a spare is not a joint case.
* For each pair in M, keep it if both keys appear together in the participant
  list of any one red or amber event, including its run-ups and covered
  joint causes. Call this set J. Use the benchmark's conservative event
  membership convention, including hand-offs and possible participants of
  incomplete cause lists. Membership does not imply the pair alone suffices.
  Count J with disjoint published lists separately. Also retain any remaining
  pair touching a planned outage, even though one job alone triggers that
  case. N is the rest of M. Report N as the number of warnings in none
  of the three classes. No missing-list pair is noise. Also expose M − |J|
  before the planned safeguard. Count events with incomplete alternatives.
* Primary noise share = N/P where P > 0, the share of **all** warnings
  potentially skippable under the map. Show N/M where M > 0 separately.
  Undefined shares are omitted with their denominators stated. No rate or
  count drops zero-overlap pages. Skipping a pair does not approve a change.
* A CAB spends t = 3, 5 (headline) or 10 minutes per review, assumed equal
  for pairs and cases. Plain load = tP. With Last Path review U manually and
  each primary case once, load = t(U + R + A + L). Net saving =
  t(P − U − R − A − L), including negative values. Also show tN as gross
  pair filtering alone. Neither is measured time. Ignore setup, case
  complexity, rescheduling, follow-up and map maintenance.

## Distributions and audit

All modeled outputs carry the label “derived from real calendars and simulated
maps”. Multiply counts and review minutes by 30/D **before** summarizing.
Keep shares unscaled. For every setting give median and 10th–90th percentiles
over equally weighted page × replicate rows, interpolating at zero-based
(n − 1)p. Compute paired differences before quantiles. Preserve full precision
until display. Repeated calendars are not independent companies or months.

As sparse calendars can hide the effect of the assumptions, also give
equal-weight means and pooled raw pair and event totals per sweep of all
pages (sum across draws divided by 200). Pooled shares divide raw sums.
For the headline setting show the same rates for a fixed secondary subset
with at least one evaluable warning per 30 days (30M/D ≥ 1), identified
from calendars alone. Report the fractions with negative, zero and positive
net saving. End with three short judge sentences covering calendar volume,
noise and net review time, with the population and n clear. Save auditable
per-page counts, per-draw counts, settings, sample identities, checks,
unrounded summaries and source digests alongside the English report.
The command from this workspace is `node sim/run.js`.

## Independent test and bug policy

For every setting index j (zero based) and page h with mapped work, select
two distinct replicates uniformly without replacement using a separate
Mulberry32 seed 91000000 + 100j + h. Draw the first in [0,199], then
draw in [0,198] and skip the first. Avoid counting empty schedules as
agreements. Compare every service over every active interval between
successive exact change boundaries, including unaffected services. This
checks every minute and sub-minute because the failed set cannot change
between boundaries. Check for extra reported intervals in gaps as well.

Use a separate brute-force interpreter of the raw flat groups in this
folder, equivalent to `bench/bruteforce.js` for this model, so the runnable
study needs only Node and the engine. Recount live members under the union
and under each job alone. Down under one job means planned, otherwise
down means joint. Check for a covered joint cause after dropping jobs
fatal alone. While up, test each additional live member loss, excluding
baseline and individually induced critical items. Any remaining critical
item means joint amber, including run-ups. Otherwise the state is fine.
Compare primary labels, covered flags and joint critical items. A sampled
company agrees only if **all** checks agree. Report by state and company.

Failures include incorrect cohort or pair reconciliation, lost or rounded
boundaries, unknown members, invalid k or group sharing, unassigned listed
components, duplicate pair counting, inclusion of unknown pairs in noise,
unexplained missing runs, unstable seeded results, rolling fallback, wrong
denominators or any reference discrepancy. Check synthetic edge cases as well
as the real data. A disagreement must be exposed and traced, never discarded.
Do not edit the engine. Only correct implementation bugs after initial results,
log each below and rerun affected calculations with the same protocol.
Zeros, small effects and increased review load are valid outcomes.

## Changes after first run

2026-12-21. The first run used this plan with SHA-256
`57fea54652bb800c6adf897358048d27b70aa0835a738b5360154ebca5ba2c61`.
Two reporting bugs were corrected after that run.

* The text overstated how blocking lowers the probability that a pair
  shares a group. When all eligible services fit in one block the conditional
  probability at that position is p, and there can be multiple positions.
  Specify the conditioning and the exact scope of the eight-service cap.
* The source report link assumed the original workspace layout and would
  break under `bench/real-calendars/`. Generate the relative link from
  the detected source directory and identify the input CSVs explicitly
  to distinguish them from the exported page counts.

No inputs, simulation rules, seeds, metrics, sample selections or thresholds
changed. Repeat the entire sweep and check the audit files against the first run.
