'use strict';

// Render from the unrounded summaries. Retain significant digits for
// rates far below one event per span of 30 days.
function number(x) {
  if (x == null) return '—';
  if (Number.isInteger(x)) return x.toLocaleString('en-US');
  const digits = Math.max(3, 2 - Math.floor(Math.log10(Math.abs(x))));
  return x.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function percent(x) {
  return x == null ? '—' : number(100 * x) + '%';
}

function range(d, pct = false) {
  if (!d.n) return '—';
  const f = pct ? percent : number;
  return `${f(d.p50)} (${f(d.p10)}–${f(d.p90)})`;
}

function table(headings, rows) {
  const line = cells => '| ' + cells.join(' | ') + ' |';
  return [line(headings), line(headings.map((_, i) => i ? '---:' : '---')), ...rows.map(line)].join('\n');
}

function report(data) {
  const { cohort: c, checks: check, settings, reps, busy, label } = data;
  const reference = settings[data.headline];
  const { per30: q, pooled, draws, netSign } = reference;
  const f = number, p = percent, r = range;
  const name = s => [s.size, s.sharing, s.rule].join(' / ');
  const scenario = s => s.j === reference.j ? '**' + name(s) + '**' : name(s);
  const bySetting = (headers, view) => table(['Size / sharing / rule', ...headers],
    settings.map(s => [scenario(s), ...view(s.per30, s.pooled, s)]));
  const measures = [
    ['Calendar warnings (pairs)', 'warnings'], ['Windows with an overlap', 'overlappingWindows'],
    ['Same-component pairs', 'same'], ['Pairs with an unknown list', 'unknown'],
    ['Pairs with both lists', 'comparable'], ['Outage cases', 'red'],
    ['No redundancy left cases', 'amber'], ['Planned outage cases', 'planned'],
    ['Skippable pairs', 'noise'], ['Skippable / all warnings', 'noiseAll', true],
    ['Skippable / pairs with both lists', 'noiseComparable', true],
    ['Calendar minutes at 5 min', 'before5'], ['Last Path plus manual minutes at 5 min', 'after5'],
    ['Net minutes saved at 5 min', 'saved5'],
  ];
  const sensitivity = settings.filter(s => s.size === reference.size && s.rule === reference.rule);
  const fold = ['runUps', 'covered', 'partial'].map(key =>
    Math.round(settings.reduce((sum, s) => sum + s.pooled[key] * reps, 0)));
  return `# What would a change manager review?

**All estimates are ${label}.** No company piloted the app in this study. Only the published maintenance calendar and its component labels were observed.

The preselected **${name(reference)}** scenario gives a median of **${r(q.saved5)} net minutes saved** per company per 30 days at five minutes per review. Of ${c.pages} calendars, ${c.pages - c.withWarnings} had no overlapping pair at all. The median therefore tells only part of the story. Among the ${busy.pages} calendars with at least one assessable pair per 30 days, the same calculation gives **${r(busy.per30.saved5)} minutes**. The narrower group was defined from dates and lists before drawing maps.

## The workload at the middle setting

Entries are medians with 10th–90th percentiles in parentheses. Counts and minutes are per company per 30 days. Shares have no time unit. The smaller group is a subset of the first column. Both use uniform group sizes from 2 through 5, a 25% chance of sharing within a block and uniform k from 1 through n − 1.

${table(['Measure', `All ${c.pages} pages · ${f(draws)} draws`, `Busier ${busy.pages} pages · ${f(busy.draws)} draws`],
    measures.map(([title, key, pct]) => [title, r(q[key], pct), r(busy.per30[key], pct)]))}

For the all-page column, the all-warning share uses ${c.withWarnings} pages (${f(q.noiseAll.n)} draws), and the share with both lists uses ${c.withComparable} (${f(q.noiseComparable.n)} draws). A share with no denominator is undefined. All draws enter the count and time summaries, including zeros. Both shares in the busier column use all ${f(busy.draws)} draws.

At the middle setting, net review time fell in ${f(netSign.positive)} of ${f(draws)} draws (${p(netSign.positive / draws)}), stayed equal in ${f(netSign.zero)} (${p(netSign.zero / draws)}) and rose in ${f(netSign.negative)} (${p(netSign.negative / draws)}). A change that needs approval on its own can add work on a calendar with no overlaps.

## What the public calendars establish

The [Statuspage report](../../docs/statuspage-study/REPORT.md) describes the purposive sample retrieved on 21 December 2026. The recent-record endpoint returns up to 50 entries per page. We used every retained status on every page with at least five usable windows. The loader checks the membership, timestamps and overlap counts in the input \`data/pages.csv\` against \`data/maintenances.csv\`. Times are published UTC instants. An overlap requires a positive interval on the same page, so touching endpoints do not count.

${table(['Observed quantity', 'Count', 'Calculation or source'], [
    ['Pages and retained windows', `${c.pages} / ${f(c.windows)}`, 'Eligible hosts / retained records'],
    ['Windows with an overlap', `${f(c.overlapWindows)} (${p(c.overlapWindows / c.windows)})`, 'Distinct endpoints of overlapping pairs / all windows'],
    ['Plain calendar warnings P', f(c.pairs), 'Unordered overlapping window pairs'],
    ['Same-item warnings S', f(c.same), 'At least one common published ID'],
    ['Both lists present and disjoint', f(c.comparable - c.same), 'M − S'],
    ['Unknown pairs U', f(c.unknown), 'At least one list missing or empty'],
    ['Comparable pairs M', f(c.comparable), 'P − U'],
    ['Windows without components', f(c.unlisted), 'Included only in the calendar and the time span'],
    ['Windows sent to the engine', f(c.windows - c.unlisted), `${f(c.windows)} − ${f(c.unlisted)}`],
    ['Pages without any mapped work', f(c.noJobs), 'Empty engine schedule, zero assessed cases'],
    ['Page-local service IDs', f(c.services), `${f(c.catalogue)} in components.csv + ${f(c.historicalOnly)} additional historical IDs`],
  ])}

For each page, D is the number of 24-hour days from its first start through its last end, including gaps and windows lacking components. The extremes across the file are ${c.start.slice(0, 10)} and ${c.end.slice(0, 10)} UTC. Page spans have median ${r(c.days)} days, with a minimum of ${f(c.minDays)} and a maximum of ${f(c.maxDays)}. Spans under 30 days (${c.short} of ${c.pages}) require extrapolation. Long gaps can lower a rate even when maintenance comes in bursts.

## How the simulated infrastructure works

The [registered plan](PLAN.md) fixes the following assumptions. Each of ${settings.length} settings uses ${reps} maps on each of ${c.pages} pages, or ${f(draws)} page-maps per setting and ${f(settings.length * draws)} analyses. One draw represents the whole published span of one company. Maps and member choices are synthetic throughout.

${table(['Assumption', 'Rule'], [
    ['Service', 'One distinct component ID per page, including catalogue-only labels. All required groups must work.'],
    ['Dependencies', 'One, two or three positions per service with equal probability. No nesting.'],
    ['Sharing', 'At each position shuffle eligible services into balanced blocks of up to eight. A block shares one group with probability 0, 0.25 or 0.75. Otherwise each gets its own. Singletons stay private.'],
    ['Size n', 'Discrete uniform on 2–3 (small), 2–5 (broad) or 4–5 (large).'],
    ['Threshold k', 'Tight needs n − 1 live, mixed draws uniformly from 1 through n − 1, loose needs 1. Draw once per group.'],
    ['Work', 'One change per listed window. For each named service pick a uniform group and one uniform member. Take the union down for the entire window. Repeated targets count once.'],
    ['Timing', 'Half-open intervals to the millisecond. Zero rollback, no rolling phases, faults, delays or present-time filtering.'],
    ['Randomness', 'Mulberry32 with base 20261221 for paired draws and 91000000 for the independent audit. PLAN.md specifies all streams and indices.'],
  ])}

Two services share a group at a given position with probability p if both have that position and land in the same block. Otherwise the probability there is zero. A pair can share at several positions. On pages with more than eight services the cap prevents any one group from serving the whole page. The realized share of dependency positions on common groups was ${sensitivity.map(s => s.sharing + ' ' + p(s.pooled.realizedSharing)).join(', ')}. Pairing the draws holds that fraction fixed across size and threshold rules.

### From engine findings to a review queue

The unmodified Last Path \`analyze\` function receives the native map and real times. Its planning mode returns merged events with individual service slices. The plain baseline here tests dates only. The engine's own \`naive\` baseline also requires a common mapped service and would answer a different question.

* **Outage (R)** counts \`collisions\`. Joint work stops a service that each job alone would leave up.
* **No redundancy left (A)** counts \`exposures\`. Joint work creates a new critical live member while the service is up. A change using a spare alone is a note.
* **Planned outage (L)** counts \`alone\`. A multi-component job can take different members of one shared group down by itself.
* Count each returned primary event once across its affected services. Amber intervals attached to a red event (\`runUps\`) and joint causes already covered by planned downtime (\`coveredCollisions\`) stay in the analysis without a second review charge. Across ${f(draws * settings.length)} runs the corresponding detail counts were ${f(fold[0])} and ${f(fold[1])}. Joint event entries with incomplete cause lists totaled ${f(fold[2])}.

For each pair in M, keep it if both keys occur in the participant list of any one joint event or attached detail (J). Keep any remaining pair touching a planned outage (G). This conservative rule includes hand-offs and possible participants in partial lists. Co-membership does not prove a pair is sufficient on its own. The remaining **N = M − J − G** are called noise. They are potentially skippable *as pair alerts* under that map. Missing lists never count as noise. The all-warning share is N/P and the comparable share is N/M.

## Sensitivity to the assumptions

All tables below are **${label}**. For each page and draw multiply each count by 30/D before taking percentiles. Every page has equal weight. Interpolate at rank (n − 1)p starting at zero. The intervals describe variation over calendars and maps. They do not measure statistical confidence. The median of a difference need not equal the difference of two medians.

### Cases per company per 30 days

Each row uses ${f(draws)} draws for counts, ${f(q.noiseAll.n)} for N/P and ${f(q.noiseComparable.n)} for N/M. Each cell gives the median (10th–90th percentiles). Calendar warnings, windows with an overlap and same-component pairs are fixed across settings. Their respective values are **${r(q.warnings)}**, **${r(q.overlappingWindows)}** and **${r(q.same)}**.

${bySetting(['Calendar', 'Outage', 'No redundancy left', 'Planned', 'Noise pairs', 'N/P', 'N/M'],
    x => [r(x.warnings), r(x.red), r(x.amber), r(x.planned), r(x.noise), r(x.noiseAll, true), r(x.noiseComparable, true)])}

Zero quantiles can hide nonzero counts. Under tight redundancy, losing one member already exhausts the spare, so two changes cannot jointly create an amber condition that neither induced alone. Without sharing, one draw per named service cannot remove two members of a group in a single change. Planned cases are then impossible by construction.

### Review minutes per company per 30 days

One review takes t minutes. The change advisory board reviews P pairs with the calendar and U + R + A + L items with Last Path, keeping unknown pairs in the manual queue. Net minutes saved equal **t × (P − U − R − A − L) × 30/D**. The gross value t × N × 30/D measures pair filtering alone. Cases can combine several pairs or add a review where there was no pair. Gross and net answer different questions.

${table(['Minutes per review', 'Calendar, all settings', 'Middle setting with manual review', 'Middle net saved', 'Middle gross filtered'],
    [3, 5, 10].map(t => [t, ...['before', 'after', 'saved', 'gross'].map(key => r(q[key + t]))]))}

Each cell below uses ${f(draws)} draws and gives the median (10th–90th percentiles) in minutes. “With” includes manual review. Savings are computed separately on each draw and can be negative.

${bySetting(['With at 3', 'Saved at 3', 'With at 5', 'Saved at 5', 'With at 10', 'Saved at 10', 'Gross at 5'],
    x => ['after3', 'saved3', 'after5', 'saved5', 'after10', 'saved10', 'gross5'].map(key => r(x[key])))}

### How often did the rules disagree?

In the middle setting, an average of **${f(pooled.disjointLinked)} of ${c.comparable - c.same}** disjoint-label pairs belonged to a joint finding per replay of the full cohort. A same-component check could not flag those pairs. Of ${c.pairs} calendar warnings, ${f(pooled.linked)} belonged to joint findings, ${f(pooled.plannedOnly)} more touched a planned outage, ${c.unknown} were unknown and ${f(pooled.noise)} were noise. This gives a pooled fraction of ${p(pooled.noiseAll)}. Busy pages contribute more pairs to that fraction.

The next table uses raw totals across all ${c.pages} calendars divided by ${reps} draws. Units are events or pairs per replay of the published histories, **without** 30-day scaling. J different is the subset of J with disjoint labels. M − J precedes the planned safeguard. The pooled noise share divides average N by ${c.pairs}.

${bySetting(['R', 'A', 'L', 'J', 'J different', 'M − J', 'G', 'N', 'N/P'],
    (_, t) => [...['red', 'amber', 'planned', 'linked', 'disjointLinked', 'unlinked', 'plannedOnly', 'noise'].map(k => f(t[k])), p(t.noiseAll)])}

### Mean rates and the direction of the time change

Here the mean instead gives each of the ${f(draws)} page-maps equal weight after 30-day scaling. The mean calendar rate is ${f(q.warnings.mean)} warnings. The final three columns count draws with higher, equal and lower review time as shares of the same ${f(draws)} draws. Their signs are invariant to the assumed positive cost per review.

${bySetting(['Mean R', 'Mean A', 'Mean L', 'Mean noise pairs', 'Mean min saved at 5', 'More time', 'Equal', 'Less time'],
    (x, _, s) => [...['red', 'amber', 'planned', 'noise', 'saved5'].map(k => f(x[k].mean)),
      ...['negative', 'zero', 'positive'].map(k => p(s.netSign[k] / s.draws))])}

## Engine versus brute force

**${f(check.agree)} of ${f(check.n)} sampled company-maps agreed on every check.** The audit draws two distinct random replicates per setting on each of ${check.eligible} pages with mapped work (${check.eligible} × ${settings.length} × 2). It excludes the ${c.noJobs} empty schedule from the agreement denominator.

The independent [interpreter](oracle.js) reads the raw flat groups, counts live members under the union of jobs and under each job separately, then probes one more live member failure while up. It compares primary states, covered joint causes and the set of new jointly critical members. It uses each service's intervals and slices, including run-ups, and checks for reports in idle gaps. Testing every interval between consecutive change boundaries covers every minute and fraction of a minute because no input changes inside it.

${table(['Reference state', 'Service intervals examined'], [
    ['Fine', f(check.states.fine)], ['Outage', f(check.states['outage-joint'])],
    ['No redundancy left', f(check.states['no-redundancy-joint'])],
    ['Planned outage', f(check.states['outage-alone'])],
    ['All active service intervals', f(check.rows)],
    ['Covered joint flag within planned intervals', f(check.covered)],
    ['Disagreements including extra intervals', f(check.mismatches)],
  ])}

${check.mismatches ? 'The audit failed. The examples in results.json identify affected draws. Treat the workload estimates as unverified.' : 'Agreement checks the computation conditional on the same inputs. It cannot validate a provider’s actual dependencies or the accuracy of a published schedule.'}

## Reproduction and limits

Run \`node bench/real-calendars/run.js\` from the repository root (tested with ${data.node}). Only Node built-ins and the app engine are required. The command runs synthetic checks, reloads the CSVs from [data](data/) and regenerates the report and audit files.

* [Calendar counts](pages.csv) contain the denominators, UTC bounds in milliseconds, span and subset indicator for each host index h. The UTF-8 [draw file](draws.csv.gz) is a gzip-compressed CSV keyed by setting j, page h and replicate r. Its counts cover the entire recorded span. Join it to pages by h to recompute the rates.
* [Audit draws](checks.csv) identify every sampled map and its reference counts. [Unrounded results](results.json) contain settings, quantiles, means, pooled values, checks and SHA-256 digests of the inputs and code. See [the plan](PLAN.md) for exact random streams and decision rules.

Public components are publisher-defined service labels. They do not identify infrastructure configuration items. The actual redundancy maps, change targets and any changes to those maps over time are unknown. The engine accepted in-memory topologies directly. ${c.overLimit} pages exceed the setup importer's service-count limit of ${c.serviceLimit} (\`extras.js\`). Other import and storage constraints were not tested.

The recent snapshot can omit older overlaps. Future schedules can change, publishers choose what to publish and one notice can bundle several operations. Unlisted work may itself cause risks. Planned windows do not establish downtime. The simulated outages are conditional predictions. Selection, unequal time spans and repeated maps prevent extrapolation to a population of teams. Review time excludes configuration, maintenance of maps, differences in case complexity and follow-up work. No review duration or saving was observed.

## For the judge

Middle setting, per company per 30 days. Medians (10th–90th percentiles), with n counting page-maps.

With simulated maps, calendar warnings were ${r(q.warnings)} (n = ${f(draws)}).
With simulated maps, ${r(q.noiseAll, true)} of warnings were skippable (n = ${f(q.noiseAll.n)}).
With simulated maps, five-minute reviews saved ${r(q.saved5)} minutes net (n = ${f(draws)}).
`;
}

module.exports = { report, number, range };
