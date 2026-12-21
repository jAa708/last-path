# Real calendars and simulated service maps

**Observed in public calendars.** The [Statuspage study](../../docs/statuspage-study/REPORT.md)
found 551 overlapping pairs among 2,651 maintenance windows on 74 pages. The dates
and component lists come from public notices. Each pair on the same page counts
as a calendar warning, even when the notices list different components. The demo
board uses a different rule that also requires a shared service.

**Derived from real calendars and simulated maps.** Publishers do not show us
their redundancy maps. For each calendar we generate possible dependencies and
pick the members taken down by each change. We run the [Last Path engine](../../src/engine/)
on the published times, with no rollback buffer. A pair missing a component list
stays in the manual review queue.

At the [preselected middle setting](RESULTS.md#the-workload-at-the-middle-setting),
13 calendars had at least one pair with both lists per 30 days. Their medians
per company per 30 days were 18.9 calendar warnings and 0.36 predicted joint
outages. The median share of warnings a reviewer could skip was 95.5%.
Assuming five minutes per review, the median net saving was 82 minutes for
these 13 calendars and zero across all 74. The estimates depend on the
simulated maps and review times. Actual outages and time spent by change
teams were unknown.

## Reproduce the study offline

From the repository root, with Node.js 20 or later, run

```sh
node bench/real-calendars/run.js
```

The command uses only Node built-ins and the engine. It runs [synthetic tests](test.js),
checks the [input CSVs](data/), then runs 74 calendars × 27 settings × 200 maps.
The [independent checker](oracle.js) compares every active service interval for
two sampled maps per setting on each of 73 calendars with mapped work.

The run rewrites the [report](RESULTS.md), [unrounded results](results.json),
[page counts](pages.csv), [draws](draws.csv.gz) and [sample checks](checks.csv).
The input [pages.csv](data/pages.csv) contains the source records, including
hosts outside the study cohort. The output page counts cover only eligible
calendars. The source hashes use UTF-8 text with LF line endings.

The [registered plan](PLAN.md) is preserved verbatim. Its original input path
corresponds to [data/](data/) here. Use the repository command above to rerun it.
