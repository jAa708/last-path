# Reproducing the Last Path benchmark

Run this from the repository root with Node.js 26 and Git on the path.

```powershell
node bench\run_bench.js
```

The command replaces [RESULTS.md](RESULTS.md) and [results.json](results.json).
Use `node bench\run_bench.js --quick` for a smaller check. It writes the same
files, so run the full command last. A failed benchmark criterion stays in
the report. A script error stops the run. No packages, network or Forge
installation are needed.

Run `node --test test\` for the engine and generator tests. Run
`node bench\repro_exposure.js` for the small example of missing exposure
minutes. The [pre-registration](PREREGISTRATION.md) fixes the questions, seeds,
sample sizes, calculation rules and thresholds.

### Repeating the run in a restricted Windows shell

This worktree was tested with Node at `C:\Program Files\nodejs\node.exe`.
If Node cannot start child processes, these session settings let PowerShell
supply the commit and let the test runner use one process. Set the commit
again after changing revisions.

```powershell
$env:Path = 'C:\Program Files\nodejs;' + $env:Path
$env:LAST_PATH_GIT_HEAD = git rev-parse HEAD
$env:NODE_OPTIONS = '--test-isolation=none'
node --test test\
node bench\run_bench.js --quick
node bench\run_bench.js
```

The JSON records the source of the commit, UTC time, Node version and SHA-256
digests of the actual input code and protocol. This matters in a worktree
with new files outside the recorded commit. The schedule uses the same fixed
clock on every machine. Elapsed time will vary.

## What was generated

All distributions, service sizes, costs and scheduling choices are synthetic
assumptions. The source for the units and ranges is the [protocol](PREREGISTRATION.md).
The [demo](../src/engine/demo.js) supplies only the fixed comparison case
and an example of the topology format. No customer observations or external
economic figures enter the benchmark.

[generateCompany](../src/engine/generator.js) uses a private Mulberry32
sequence. Its safe integer seed is reduced modulo 2³². To inspect a single
company from the repository root, run

```powershell
node -e "console.log(JSON.stringify(require('./src/engine/generator').generateCompany(3), null, 2))"
```

* The default has 6–10 services. Each uses the core pair, one to three
  other shared pairs, and a dedicated group. Each of 2–7 extra groups serves
  one or two services. One service also needs a single batch host.
* Four infrastructure pairs, a group per service and the extra groups give
  12–21 groups. The mandatory local shapes use 2 + 3 + 4 + 4 + 4 CIs.
  The other 3–12 local groups use 2–4 each. Including the eight infrastructure
  CIs and the batch host gives 32–74 CIs. A database path requires its own
  server and local storage. The other path runs in the other data centre.
* Each service draws users and cost per hour independently in steps of 100
  from the protocol ranges. Costs are illustrative, with no currency implied.
* Without options the generator draws 20–40 jobs. Set `{ changeCount: 30 }`
  to fix a count within that range. Each job removes one CI. Local day zero
  is Saturday. The runner converts the day and fractional start hour to minutes
  since Saturday midnight at UTC−05:00, sets the engine key to the job ref
  and adds the planned duration. The generator itself does no zone conversion.
* The arrays in `planted.collisions` and `planted.exposures` contain lists
  of job refs. Each planted outage needs either two jobs starting 30 or 60
  minutes apart with equal probability, or three starting at offsets of 0,
  30 and 60 minutes. Each lasts an hour. Tuesday contains a two-job exposure
  on a 2-of-4 cluster, safe overlapping work on different pairs, then a
  planned outage of the batch host. Other jobs use the remaining nights,
  with 15-minute steps and 15–180 minute durations. They draw from redundant
  CIs available throughout the buffered job. The generator caps jobs per
  window at the size of this pool, which guarantees an available CI.
* `{ scaled: true, changeCount: 250 }` creates four independent units on
  the same two sites. Each has eight services, five extra groups and one
  batch host. The CI bounds are four times 42–58. The allowed job count is
  25–250, default 250. Background work uses half-hour steps and lasts 30–180
  minutes. The same seed at each size gives the same topology.

## Reading the results

### A. What counts as a correct minute

The [independent reference](bruteforce.js) reads the original dependency
tree. It counts failed branches against each group's spare capacity.
It probes the loss of one more live CI to test for new single points of
failure. It never calls the engine or reads the planted answers.

A change removes its CIs from its start up to, but excluding, the planned end
plus 30 minutes. Between successive starts and buffered ends the active jobs
cannot change. Each such span contributes its length in minutes for every
service, including unaffected services. Idle gaps contribute nothing unless
the engine reports something there. The runner checks the reference coverage
against a separate union of job intervals. It compares each service's own
reported intervals so that gaps between events stay visible.

A service down under any single active job is `outage-alone`. A service down
only under several jobs is `outage-joint`. An available service is
`no-redundancy-joint` if at least one live CI has become indispensable and
neither the baseline nor any job alone made that CI indispensable. The
remaining state is `fine`.

Overall agreement is one minus differing minutes divided by all scored
service-minutes. For each state, subtract both missed and extra minutes from
the total before dividing by it. Recall divides correctly flagged minutes
by reference minutes in that state. Recall helps spot misses when most
minutes are fine. A wrong label counts once overall. The difference log
uses minute offsets and exclusive end times.

The [engine](../src/engine/index.js) groups some exposures under an outage
on the same service. These periods appear in `runUps` and count as exposed
minutes. The [reproduction](repro_exposure.js) shows the two exposed periods
around a shorter outage. The [first run](RESULTS_d1bbf69_before_fix.md)
records the missing minutes before the engine kept these periods.

### A. Checking causes by service and interval

Each alternative counts once per event and service. The runner intersects
the buffered jobs with that service's reported intervals and the independent
reference slices for the same service and state. At least one intersection
must have positive duration. A merged finding can have a different cause
in each slice. Its enclosing start and end can also cover quiet gaps.

* For a collision, the listed jobs together must take this service down and
  each job alone must leave it up. A planned outage needs exactly one job
  sufficient on its own.
* For an exposure or run-up, the jobs must leave the service up. Failing one
  additional CI must take it down. That CI must appear among the service's
  reported single points and among the reference's joint single points in
  the same slice.
* For every type, removing each job in turn must undo the outage or the
  loss of that specific spare path. Monotonicity of failure for a fixed
  set of CIs makes this enough to show minimality. A smaller set might
  still expose another CI.

Missing service lists and incorrect event unions fail the check. An event
can include a cause valid for just one service. These checks establish the
validity of the listed causes. They cannot prove that every possible cause
was listed. The engine sets `alternativesComplete` to false when it used
greedy reduction.

### B. What a calendar sees

A warning is an unordered pair of overlapping planned jobs touching a common
service, as returned by `analyze.naive`. A joint collision is one outage,
even if it affects several services. A warning belongs when both keys are
in a collision's combined list. Each pair counts once. Neither planned
outages nor exposures are joint outages.

Divide warnings by outages for the noise ratio. Divide matching warnings by
all warnings for their share. Divide events with no matching warning by all
joint outages for the missed share. An event needs at least three jobs only
if its shortest reported alternative does. A pair within a triple can trigger
a calendar warning even when rollback is necessary for the triple to coincide.
The missed share measures complete silence from the calendar. It does not count
every outage that would disappear with zero buffer.

Percentiles use company-level values, interpolating between sorted observations
at index (n − 1) × p, starting at zero. A zero denominator removes that ratio
from the sample. Pooled percentages divide the summed counts, giving busier
companies more weight. The planted overlaps shape these figures. They cannot
estimate how common outages are in a real change queue.

### C. What counts as a good move

The [runner](run_bench.js) builds a separate small problem with a shared
2-of-3 group, a private pair and a private 2-of-4 group. Each of 4–8 jobs
touches a different CI and is safe alone. Each of 1–3 windows starts at
midnight. A job plus rollback must fit on the 30-minute grid. The exhaustive
search evaluates the original schedule, every single move and every pair on
different keys. It preserves the registered simultaneous comparison in
`reslot.simultaneous`. A second, post-registration comparison checks the
write order under the same rule as the independent replay of the shipped
plan. A first step may leave existing downtime in place. Every step must
avoid new downtime for each service and outage class. A pair qualifies
if at least one order passes both steps.

The reference first minimizes changed jobs among plans with no joint outage,
then minimizes the sum of absolute start shifts in minutes. Moving earlier
also counts. The runner checks destinations and replays the greedy plan
independently. The clearance percentage uses cases solvable with at most
two moves in a safe order. Exact ties and mean extras use cases both methods
cleared. Each row records an `optimalOrder` where one exists. A
`matchesOptimum` value of true requires equality on both objectives.
The greedy plan can move up to twelve jobs and can spend moves restoring
redundancy. A two-move search says nothing about the minimum for cases
where it found no solution.

The scheduler evaluates the full schedule for each tried destination.
It accepts a clean improvement immediately. For other improvements tied
on joint outage count and cost, it prefers to get the moved job out of
the outage, then considers exposure count and delay. The search tries up
to 48 distinct destinations per target on the current schedule. It reports
any trial cutoff in `searchLimited` and a time cutoff in `truncated`.
Remaining targets with incomplete searches appear in `untried`.
If the initial analysis itself times out, the engine has no target ids
yet and reports unknown counts and cost as `null` in both summaries.

### D. What the stopwatch includes

Each timed call recompiles the map. The runner measures elapsed time around
each public function, leaving generation, reference checks and writing outside
the timer. It offers one Friday make-up window from 00:00 to 04:00 for moves.
More candidate slots, denser sharing or more simultaneous failures can change
the cost considerably. The local threshold applies to `analyze` alone.
No Jira, network or hosted execution time is included.

### E. How demo money is counted

The runner loads the demo on 2027-01-02 at midnight UTC−05:00,
matching the [engine tests](../test/engine.test.js). It checks that all
findings fall outside business hours in America/Bogota. Each amount is
service minutes × illustrative off-hours rate / 60. The runner checks the
rounded sum against the engine’s joint cost. Planned downtime is separate.
Exposure means the service stays up, so its downtime amount is zero.

E checks the registered 28 warnings and three joint outages on
`demo.originalBookings`, with the two 40-minute SSO reboots starting at
02:00 and 02:20. That replay determines `demo.pass`. The same engine and rates
also measure the [current demo](RESULTS.md#e-demo-service-impact) separately.
Both reboots book 00:00–05:30 on Saturday and declare 40 minutes each.
Their 330 booked minutes plus 30 minutes of rollback fill the 360-minute
maintenance window. A joint outage is possible anywhere in it, for at
most 40 + 30 = 70 minutes. The two affected services cost up to
(30,000 + 600) × 70 / 60 = 35,700, so the joint total is at most
60,000 + 35,700 + 6,000 = 101,700. Rows with this limit have
`unfixed: true`. The [real-calendar study](real-calendars/) is independent of E.

## Auditing the JSON

`rows` contains each company's size, classification matrix (reference rows,
engine columns), alternative checks and calendar counts. `exactness` holds
the consolidated state counts, every interval mismatch and every invalid
explanation. Its `serviceChecks` is the sum of `checksByType` across
collisions, planned outages, exposures and run-ups. The original `checks`
and `singles` fields count collision alternatives by service and the
individual jobs tested for those collisions. `noise` holds distributions
and pooled counts. `reslot.rows`
gives each instance's seed, schedules searched and both outcomes.
`speed.sizes[].rows` contains every measured call in milliseconds. `demo.rows`
gives the service amounts before display rounding. Ratios in JSON are fractions.
