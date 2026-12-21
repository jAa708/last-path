# What would a change manager review?

**All estimates are derived from real calendars and simulated maps.** No company piloted the app in this study. Only the published maintenance calendar and its component labels were observed.

The preselected **broad / some / mixed** scenario gives a median of **0 (-0.504–36.665) net minutes saved** per company per 30 days at five minutes per review. Of 74 calendars, 36 had no overlapping pair at all. The median therefore tells only part of the story. Among the 13 calendars with at least one assessable pair per 30 days, the same calculation gives **82.057 (5.19–273.535) minutes**. The narrower group was defined from dates and lists before drawing maps.

## The workload at the middle setting

Entries are medians with 10th–90th percentiles in parentheses. Counts and minutes are per company per 30 days. Shares have no time unit. The smaller group is a subset of the first column. Both use uniform group sizes from 2 through 5, a 25% chance of sharing within a block and uniform k from 1 through n − 1.

| Measure | All 74 pages · 14,800 draws | Busier 13 pages · 2,600 draws |
| --- | ---: | ---: |
| Calendar warnings (pairs) | 0.00778 (0–8.555) | 18.936 (1.089–54.707) |
| Windows with an overlap | 0.0156 (0–10.388) | 13.887 (2.09–38.824) |
| Same-component pairs | 0 (0–1.397) | 2.13 (0–8.416) |
| Pairs with an unknown list | 0 (0–0.011) | 0 (0–0.306) |
| Pairs with both lists | 0 (0–8.25) | 18.936 (1.089–54.707) |
| Outage cases | 0 (0–0.128) | 0.355 (0–1.749) |
| No redundancy left cases | 0 (0–0.034) | 0 (0–1.262) |
| Planned outage cases | 0 (0–0.229) | 0 (0–1.073) |
| Skippable pairs | 0 (0–7.027) | 14.728 (1.089–54.707) |
| Skippable / all warnings | 83.636% (0%–100%) | 95.455% (54.448%–100%) |
| Skippable / pairs with both lists | 98.438% (38.889%–100%) | 95.833% (54.545%–100%) |
| Calendar minutes at 5 min | 0.0389 (0–42.775) | 94.681 (5.447–273.535) |
| Last Path plus manual minutes at 5 min | 0.0763 (0–4.412) | 4.412 (0–22.741) |
| Net minutes saved at 5 min | 0 (-0.504–36.665) | 82.057 (5.19–273.535) |

For the all-page column, the all-warning share uses 38 pages (7,600 draws), and the share with both lists uses 32 (6,400 draws). A share with no denominator is undefined. All draws enter the count and time summaries, including zeros. Both shares in the busier column use all 2,600 draws.

At the middle setting, net review time fell in 4,752 of 14,800 draws (32.108%), stayed equal in 5,735 (38.75%) and rose in 4,313 (29.142%). A change that needs approval on its own can add work on a calendar with no overlaps.

## What the public calendars establish

The [Statuspage report](../../docs/statuspage-study/REPORT.md) describes the purposive sample retrieved on 21 December 2026. The recent-record endpoint returns up to 50 entries per page. We used every retained status on every page with at least five usable windows. The loader checks the membership, timestamps and overlap counts in the input `data/pages.csv` against `data/maintenances.csv`. Times are published UTC instants. An overlap requires a positive interval on the same page, so touching endpoints do not count.

| Observed quantity | Count | Calculation or source |
| --- | ---: | ---: |
| Pages and retained windows | 74 / 2,651 | Eligible hosts / retained records |
| Windows with an overlap | 523 (19.728%) | Distinct endpoints of overlapping pairs / all windows |
| Plain calendar warnings P | 551 | Unordered overlapping window pairs |
| Same-item warnings S | 91 | At least one common published ID |
| Both lists present and disjoint | 439 | M − S |
| Unknown pairs U | 21 | At least one list missing or empty |
| Comparable pairs M | 530 | P − U |
| Windows without components | 370 | Included only in the calendar and the time span |
| Windows sent to the engine | 2,281 | 2,651 − 370 |
| Pages without any mapped work | 1 | Empty engine schedule, zero assessed cases |
| Page-local service IDs | 6,059 | 6,059 in components.csv + 0 additional historical IDs |

For each page, D is the number of 24-hour days from its first start through its last end, including gaps and windows lacking components. The extremes across the file are 2013-09-26 and 2027-10-29 UTC. Page spans have median 1,567.708 (84.846–3,979.305) days, with a minimum of 13.625 and a maximum of 4,618.208. Spans under 30 days (1 of 74) require extrapolation. Long gaps can lower a rate even when maintenance comes in bursts.

## How the simulated infrastructure works

The [registered plan](PLAN.md) fixes the following assumptions. Each of 27 settings uses 200 maps on each of 74 pages, or 14,800 page-maps per setting and 399,600 analyses. One draw represents the whole published span of one company. Maps and member choices are synthetic throughout.

| Assumption | Rule |
| --- | ---: |
| Service | One distinct component ID per page, including catalogue-only labels. All required groups must work. |
| Dependencies | One, two or three positions per service with equal probability. No nesting. |
| Sharing | At each position shuffle eligible services into balanced blocks of up to eight. A block shares one group with probability 0, 0.25 or 0.75. Otherwise each gets its own. Singletons stay private. |
| Size n | Discrete uniform on 2–3 (small), 2–5 (broad) or 4–5 (large). |
| Threshold k | Tight needs n − 1 live, mixed draws uniformly from 1 through n − 1, loose needs 1. Draw once per group. |
| Work | One change per listed window. For each named service pick a uniform group and one uniform member. Take the union down for the entire window. Repeated targets count once. |
| Timing | Half-open intervals to the millisecond. Zero rollback, no rolling phases, faults, delays or present-time filtering. |
| Randomness | Mulberry32 with base 20261221 for paired draws and 91000000 for the independent audit. PLAN.md specifies all streams and indices. |

Two services share a group at a given position with probability p if both have that position and land in the same block. Otherwise the probability there is zero. A pair can share at several positions. On pages with more than eight services the cap prevents any one group from serving the whole page. The realized share of dependency positions on common groups was none 0%, some 24.904%, high 74.856%. Pairing the draws holds that fraction fixed across size and threshold rules.

### From engine findings to a review queue

The unmodified Last Path `analyze` function receives the native map and real times. Its planning mode returns merged events with individual service slices. The plain baseline here tests dates only. The engine's own `naive` baseline also requires a common mapped service and would answer a different question.

* **Outage (R)** counts `collisions`. Joint work stops a service that each job alone would leave up.
* **No redundancy left (A)** counts `exposures`. Joint work creates a new critical live member while the service is up. A change using a spare alone is a note.
* **Planned outage (L)** counts `alone`. A multi-component job can take different members of one shared group down by itself.
* Count each returned primary event once across its affected services. Amber intervals attached to a red event (`runUps`) and joint causes already covered by planned downtime (`coveredCollisions`) stay in the analysis without a second review charge. Across 399,600 runs the corresponding detail counts were 2,672 and 2,296. Joint event entries with incomplete cause lists totaled 0.

For each pair in M, keep it if both keys occur in the participant list of any one joint event or attached detail (J). Keep any remaining pair touching a planned outage (G). This conservative rule includes hand-offs and possible participants in partial lists. Co-membership does not prove a pair is sufficient on its own. The remaining **N = M − J − G** are called noise. They are potentially skippable *as pair alerts* under that map. Missing lists never count as noise. The all-warning share is N/P and the comparable share is N/M.

## Sensitivity to the assumptions

All tables below are **derived from real calendars and simulated maps**. For each page and draw multiply each count by 30/D before taking percentiles. Every page has equal weight. Interpolate at rank (n − 1)p starting at zero. The intervals describe variation over calendars and maps. They do not measure statistical confidence. The median of a difference need not equal the difference of two medians.

### Cases per company per 30 days

Each row uses 14,800 draws for counts, 7,600 for N/P and 6,400 for N/M. Each cell gives the median (10th–90th percentiles). Calendar warnings, windows with an overlap and same-component pairs are fixed across settings. Their respective values are **0.00778 (0–8.555)**, **0.0156 (0–10.388)** and **0 (0–1.397)**.

| Size / sharing / rule | Calendar | Outage | No redundancy left | Planned | Noise pairs | N/P | N/M |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small / none / tight | 0.00778 (0–8.555) | 0 (0–0.19) | 0 (0–0) | 0 (0–0) | 0 (0–7.027) | 89.474% (0%–100%) | 100% (54.545%–100%) |
| small / none / mixed | 0.00778 (0–8.555) | 0 (0–0.128) | 0 (0–0) | 0 (0–0) | 0 (0–7.027) | 89.474% (0%–100%) | 100% (55.556%–100%) |
| small / none / loose | 0.00778 (0–8.555) | 0 (0–0.0638) | 0 (0–0.0805) | 0 (0–0) | 0 (0–7.027) | 89.474% (0%–100%) | 100% (55.556%–100%) |
| small / some / tight | 0.00778 (0–8.555) | 0 (0–0.698) | 0 (0–0) | 0 (0–0.382) | 0 (0–6.722) | 83.333% (0%–100%) | 95.833% (0%–100%) |
| small / some / mixed | 0.00778 (0–8.555) | 0 (0–0.19) | 0 (0–0.0178) | 0 (0–0.302) | 0 (0–6.722) | 83.333% (0%–100%) | 96.875% (33.333%–100%) |
| small / some / loose | 0.00778 (0–8.555) | 0 (0–0.084) | 0 (0–0.095) | 0 (0–0.191) | 0 (0–6.749) | 83.333% (0%–100%) | 97.015% (36.364%–100%) |
| small / high / tight | 0.00778 (0–8.555) | 0 (0–0.917) | 0 (0–0) | 0.0627 (0–0.945) | 0 (0–6.038) | 77.273% (0%–100%) | 87.5% (0%–100%) |
| small / high / mixed | 0.00778 (0–8.555) | 0 (0–0.698) | 0 (0–0.034) | 0.0433 (0–0.782) | 0 (0–6.111) | 77.778% (0%–100%) | 87.5% (0%–100%) |
| small / high / loose | 0.00778 (0–8.555) | 0 (0–0.243) | 0 (0–0.306) | 0.026 (0–0.537) | 0 (0–6.416) | 80% (0%–100%) | 90% (0%–100%) |
| broad / none / tight | 0.00778 (0–8.555) | 0 (0–0.355) | 0 (0–0) | 0 (0–0) | 0 (0–6.749) | 87.5% (0%–100%) | 100% (50%–100%) |
| broad / none / mixed | 0.00778 (0–8.555) | 0 (0–0.0805) | 0 (0–0.0151) | 0 (0–0) | 0 (0–7.333) | 94.737% (0%–100%) | 100% (61.111%–100%) |
| broad / none / loose | 0.00778 (0–8.555) | 0 (0–0) | 0 (0–0) | 0 (0–0) | 0 (0–7.638) | 100% (0%–100%) | 100% (77.778%–100%) |
| broad / some / tight | 0.00778 (0–8.555) | 0 (0–0.71) | 0 (0–0) | 0 (0–0.421) | 0 (0–6.416) | 80% (0%–100%) | 93.75% (0%–100%) |
| **broad / some / mixed** | 0.00778 (0–8.555) | 0 (0–0.128) | 0 (0–0.034) | 0 (0–0.229) | 0 (0–7.027) | 83.636% (0%–100%) | 98.438% (38.889%–100%) |
| broad / some / loose | 0.00778 (0–8.555) | 0 (0–0) | 0 (0–0.0268) | 0 (0–0.0951) | 0 (0–7.638) | 95.833% (0%–100%) | 100% (50%–100%) |
| broad / high / tight | 0.00778 (0–8.555) | 0 (0–1.066) | 0 (0–0) | 0.0704 (0–1.045) | 0 (0–5.805) | 71.053% (0%–100%) | 83.333% (0%–100%) |
| broad / high / mixed | 0.00778 (0–8.555) | 0 (0–0.355) | 0 (0–0.0805) | 0.0312 (0–0.612) | 0 (0–6.416) | 80% (0%–100%) | 91.667% (0%–100%) |
| broad / high / loose | 0.00778 (0–8.555) | 0 (0–0.034) | 0 (0–0.068) | 0 (0–0.302) | 0 (0–7.333) | 88.889% (0%–100%) | 100% (38.889%–100%) |
| large / none / tight | 0.00778 (0–8.555) | 0 (0–0.537) | 0 (0–0) | 0 (0–0) | 0 (0–6.722) | 84.444% (0%–100%) | 100% (45.455%–100%) |
| large / none / mixed | 0.00778 (0–8.555) | 0 (0–0.0312) | 0 (0–0.0268) | 0 (0–0) | 0 (0–7.333) | 97.015% (0%–100%) | 100% (66.667%–100%) |
| large / none / loose | 0.00778 (0–8.555) | 0 (0–0) | 0 (0–0) | 0 (0–0) | 0 (0–8.25) | 100% (0%–100%) | 100% (100%–100%) |
| large / some / tight | 0.00778 (0–8.555) | 0 (0–0.71) | 0 (0–0) | 0.00325 (0–0.476) | 0 (0–6.394) | 80% (0%–100%) | 91.667% (0%–100%) |
| large / some / mixed | 0.00778 (0–8.555) | 0 (0–0.068) | 0 (0–0.0476) | 0 (0–0.17) | 0 (0–7.333) | 87.5% (0%–100%) | 100% (38.889%–100%) |
| large / some / loose | 0.00778 (0–8.555) | 0 (0–0) | 0 (0–0) | 0 (0–0) | 0 (0–8.25) | 100% (0%–100%) | 100% (100%–100%) |
| large / high / tight | 0.00778 (0–8.555) | 0 (0–1.222) | 0 (0–0) | 0.0774 (0–1.111) | 0 (0–5.5) | 66.667% (0%–100%) | 80.645% (0%–100%) |
| large / high / mixed | 0.00778 (0–8.555) | 0 (0–0.095) | 0 (0–0.0937) | 0.0151 (0–0.489) | 0 (0–6.749) | 82.258% (0%–100%) | 95.161% (0%–100%) |
| large / high / loose | 0.00778 (0–8.555) | 0 (0–0) | 0 (0–0) | 0 (0–0.00791) | 0 (0–8.25) | 100% (0%–100%) | 100% (87.5%–100%) |

Zero quantiles can hide nonzero counts. Under tight redundancy, losing one member already exhausts the spare, so two changes cannot jointly create an amber condition that neither induced alone. Without sharing, one draw per named service cannot remove two members of a group in a single change. Planned cases are then impossible by construction.

### Review minutes per company per 30 days

One review takes t minutes. The change advisory board reviews P pairs with the calendar and U + R + A + L items with Last Path, keeping unknown pairs in the manual queue. Net minutes saved equal **t × (P − U − R − A − L) × 30/D**. The gross value t × N × 30/D measures pair filtering alone. Cases can combine several pairs or add a review where there was no pair. Gross and net answer different questions.

| Minutes per review | Calendar, all settings | Middle setting with manual review | Middle net saved | Middle gross filtered |
| --- | ---: | ---: | ---: | ---: |
| 3 | 0.0233 (0–25.665) | 0.0458 (0–2.647) | 0 (-0.303–21.999) | 0 (0–21.082) |
| 5 | 0.0389 (0–42.775) | 0.0763 (0–4.412) | 0 (-0.504–36.665) | 0 (0–35.137) |
| 10 | 0.0778 (0–85.551) | 0.153 (0–8.824) | 0 (-1.008–73.329) | 0 (0–70.274) |

Each cell below uses 14,800 draws and gives the median (10th–90th percentiles) in minutes. “With” includes manual review. Savings are computed separately on each draw and can be negative.

| Size / sharing / rule | With at 3 | Saved at 3 | With at 5 | Saved at 5 | With at 10 | Saved at 10 | Gross at 5 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small / none / tight | 0 (0–0.57) | 0 (0–22.378) | 0 (0–0.95) | 0 (0–37.296) | 0 (0–1.9) | 0 (0–74.593) | 0 (0–35.137) |
| small / none / mixed | 0 (0–0.725) | 0 (0–22.378) | 0 (0–1.208) | 0 (0–37.296) | 0 (0–2.416) | 0 (0–74.593) | 0 (0–35.137) |
| small / none / loose | 0 (0–0.725) | 0 (0–22.378) | 0 (0–1.208) | 0 (0–37.296) | 0 (0–2.416) | 0 (0–74.593) | 0 (0–35.137) |
| small / some / tight | 0.0992 (0–3.219) | 0 (-0.509–21.312) | 0.165 (0–5.365) | 0 (-0.849–35.52) | 0.331 (0–10.73) | 0 (-1.698–71.041) | 0 (0–33.609) |
| small / some / mixed | 0.0781 (0–3.135) | 0 (-0.386–21.312) | 0.13 (0–5.226) | 0 (-0.643–35.52) | 0.26 (0–10.451) | 0 (-1.286–71.041) | 0 (0–33.609) |
| small / some / loose | 0.0458 (0–2.647) | 0 (-0.261–21.312) | 0.0763 (0–4.412) | 0 (-0.435–35.52) | 0.153 (0–8.824) | 0 (-0.87–71.041) | 0 (0–33.744) |
| small / high / tight | 0.274 (0–5.294) | -0.0666 (-1.066–20.165) | 0.457 (0–8.824) | -0.111 (-1.777–33.609) | 0.915 (0–17.647) | -0.222 (-3.555–67.218) | 0 (0–30.192) |
| small / high / mixed | 0.229 (0–5.041) | -0.0391 (-0.891–20.247) | 0.381 (0–8.401) | -0.0652 (-1.486–33.744) | 0.762 (0–16.803) | -0.13 (-2.971–67.489) | 0 (0–30.554) |
| small / high / loose | 0.169 (0–4.537) | -0.0224 (-0.725–20.247) | 0.281 (0–7.561) | -0.0373 (-1.208–33.744) | 0.563 (0–15.123) | -0.0745 (-2.416–67.489) | 0 (0–32.081) |
| broad / none / tight | 0 (0–1.066) | 0 (0–21.999) | 0 (0–1.776) | 0 (0–36.665) | 0 (0–3.552) | 0 (0–73.329) | 0 (0–33.744) |
| broad / none / mixed | 0 (0–0.725) | 0 (0–22.378) | 0 (0–1.208) | 0 (0–37.296) | 0 (0–2.416) | 0 (0–74.593) | 0 (0–36.665) |
| broad / none / loose | 0 (0–0.252) | 0 (0–23.444) | 0 (0–0.42) | 0 (0–39.073) | 0 (0–0.84) | 0 (0–78.145) | 0 (0–38.192) |
| broad / some / tight | 0.11 (0–3.781) | 0 (-0.563–21.082) | 0.183 (0–6.301) | 0 (-0.939–35.137) | 0.366 (0–12.602) | 0 (-1.878–70.274) | 0 (0–32.081) |
| **broad / some / mixed** | 0.0458 (0–2.647) | 0 (-0.303–21.999) | 0.0763 (0–4.412) | 0 (-0.504–36.665) | 0.153 (0–8.824) | 0 (-1.008–73.329) | 0 (0–35.137) |
| broad / some / loose | 0 (0–1.512) | 0 (-0.104–22.915) | 0 (0–2.52) | 0 (-0.174–38.192) | 0 (0–5.041) | 0 (-0.347–76.384) | 0 (0–38.192) |
| broad / high / tight | 0.284 (0–5.797) | -0.078 (-1.148–19.181) | 0.474 (0–9.662) | -0.13 (-1.913–31.968) | 0.947 (0–19.323) | -0.26 (-3.825–63.937) | 0 (0–29.026) |
| broad / high / mixed | 0.187 (0–4.285) | -0.0224 (-0.783–21.082) | 0.312 (0–7.141) | -0.0373 (-1.305–35.137) | 0.624 (0–14.282) | -0.0745 (-2.609–70.274) | 0 (0–32.081) |
| broad / high / loose | 0.084 (0–2.647) | 0 (-0.42–22.378) | 0.14 (0–4.412) | 0 (-0.699–37.296) | 0.28 (0–8.824) | 0 (-1.399–74.593) | 0 (0–36.665) |
| large / none / tight | 0 (0–1.61) | 0 (0–21.312) | 0 (0–2.683) | 0 (0–35.52) | 0 (0–5.365) | 0 (0–71.041) | 0 (0–33.609) |
| large / none / mixed | 0 (0–0.504) | 0 (0–22.915) | 0 (0–0.84) | 0 (0–38.192) | 0 (0–1.68) | 0 (0–76.384) | 0 (0–36.665) |
| large / none / loose | 0 (0–0.0391) | 0 (0–24.749) | 0 (0–0.0652) | 0 (0–41.248) | 0 (0–0.13) | 0 (0–82.495) | 0 (0–41.248) |
| large / some / tight | 0.119 (0–4.19) | 0 (-0.605–20.247) | 0.198 (0–6.984) | 0 (-1.008–33.744) | 0.395 (0–13.967) | 0 (-2.016–67.489) | 0 (0–31.968) |
| large / some / mixed | 0.0237 (0–2.131) | 0 (-0.197–22.378) | 0.0396 (0–3.552) | 0 (-0.329–37.296) | 0.0791 (0–7.104) | 0 (-0.658–74.593) | 0 (0–36.665) |
| large / some / loose | 0 (0–0.119) | 0 (0–24.749) | 0 (0–0.198) | 0 (0–41.248) | 0 (0–0.395) | 0 (0–82.495) | 0 (0–41.248) |
| large / high / tight | 0.312 (0–6.391) | -0.0894 (-1.209–19.181) | 0.52 (0–10.651) | -0.149 (-2.016–31.968) | 1.041 (0–21.302) | -0.298 (-4.031–63.937) | 0 (0–27.498) |
| large / high / mixed | 0.129 (0–3.99) | 0 (-0.649–21.312) | 0.214 (0–6.651) | 0 (-1.081–35.52) | 0.429 (0–13.302) | 0 (-2.162–71.041) | 0 (0–33.744) |
| large / high / loose | 0 (0–0.167) | 0 (0–24.749) | 0 (0–0.278) | 0 (0–41.248) | 0 (0–0.556) | 0 (0–82.495) | 0 (0–41.248) |

### How often did the rules disagree?

In the middle setting, an average of **4.93 of 439** disjoint-label pairs belonged to a joint finding per replay of the full cohort. A same-component check could not flag those pairs. Of 551 calendar warnings, 48.285 belonged to joint findings, 9.97 more touched a planned outage, 21 were unknown and 471.745 were noise. This gives a pooled fraction of 85.616%. Busy pages contribute more pairs to that fraction.

The next table uses raw totals across all 74 calendars divided by 200 draws. Units are events or pairs per replay of the published histories, **without** 30-day scaling. J different is the subset of J with disjoint labels. M − J precedes the planned safeguard. The pooled noise share divides average N by 551.

| Size / sharing / rule | R | A | L | J | J different | M − J | G | N | N/P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small / none / tight | 34.66 | 0 | 0 | 48.825 | 0 | 481.175 | 0 | 481.175 | 87.328% |
| small / none / mixed | 26.675 | 12.075 | 0 | 48.405 | 0 | 481.595 | 0 | 481.595 | 87.404% |
| small / none / loose | 18.69 | 20.845 | 0 | 47.985 | 0 | 482.015 | 0 | 482.015 | 87.48% |
| small / some / tight | 38.235 | 0 | 203.88 | 53.12 | 5.415 | 476.88 | 13.48 | 463.4 | 84.102% |
| small / some / mixed | 29.555 | 13.05 | 167.36 | 53.05 | 5.495 | 476.95 | 10.975 | 465.975 | 84.569% |
| small / some / loose | 20.655 | 22.97 | 122.915 | 52.915 | 5.535 | 477.085 | 8.81 | 468.275 | 84.986% |
| small / high / tight | 45.57 | 0 | 428.54 | 62.02 | 16.18 | 467.98 | 24.955 | 443.025 | 80.404% |
| small / high / mixed | 35.505 | 14.795 | 362.205 | 62.18 | 15.995 | 467.82 | 19.68 | 448.14 | 81.332% |
| small / high / loose | 25.23 | 26.66 | 280.76 | 62.43 | 16.04 | 467.57 | 14.965 | 452.605 | 82.142% |
| broad / none / tight | 38.755 | 0 | 0 | 53.57 | 0 | 476.43 | 0 | 476.43 | 86.466% |
| broad / none / mixed | 22.01 | 13.72 | 0 | 43.905 | 0 | 486.095 | 0 | 486.095 | 88.221% |
| broad / none / loose | 10.8 | 13.05 | 0 | 30.39 | 0 | 499.61 | 0 | 499.61 | 90.673% |
| broad / some / tight | 42.605 | 0 | 220.945 | 58.335 | 6.055 | 471.665 | 13.625 | 458.04 | 83.129% |
| **broad / some / mixed** | 24.2 | 15.11 | 140.53 | 48.285 | 4.93 | 481.715 | 9.97 | 471.745 | 85.616% |
| broad / some / loose | 11.89 | 14.47 | 71.43 | 33.28 | 3.1 | 496.72 | 7.925 | 488.795 | 88.711% |
| broad / high / tight | 50.695 | 0 | 458.14 | 68.125 | 18.07 | 461.875 | 26.43 | 435.445 | 79.028% |
| broad / high / mixed | 29.075 | 18.085 | 312.325 | 57.715 | 14.27 | 472.285 | 17.29 | 454.995 | 82.576% |
| broad / high / loose | 14.835 | 17.405 | 173.52 | 40.42 | 8.885 | 489.58 | 11.735 | 477.845 | 86.723% |
| large / none / tight | 42.205 | 0 | 0 | 57.55 | 0 | 472.45 | 0 | 472.45 | 85.744% |
| large / none / mixed | 16.64 | 15.665 | 0 | 39.94 | 0 | 490.06 | 0 | 490.06 | 88.94% |
| large / none / loose | 0.055 | 1.975 | 0 | 7.41 | 0 | 522.59 | 0 | 522.59 | 94.844% |
| large / some / tight | 46.65 | 0 | 237.88 | 63.055 | 6.78 | 466.945 | 14.16 | 452.785 | 82.175% |
| large / some / mixed | 18.8 | 17.595 | 108.93 | 44.85 | 4.56 | 485.15 | 8.635 | 476.515 | 86.482% |
| large / some / loose | 2.25 | 4.89 | 5.4 | 10.97 | 0.565 | 519.03 | 3.86 | 515.17 | 93.497% |
| large / high / tight | 55.785 | 0 | 485.645 | 73.985 | 20.195 | 456.015 | 27.745 | 428.27 | 77.726% |
| large / high / mixed | 22.755 | 21.465 | 255.37 | 53.595 | 12.995 | 476.405 | 14.375 | 462.03 | 83.853% |
| large / high / loose | 3.465 | 7.53 | 13.68 | 15.155 | 1.84 | 514.845 | 4.995 | 509.85 | 92.532% |

### Mean rates and the direction of the time change

Here the mean instead gives each of the 14,800 page-maps equal weight after 30-day scaling. The mean calendar rate is 4.634 warnings. The final three columns count draws with higher, equal and lower review time as shares of the same 14,800 draws. Their signs are invariant to the assumed positive cost per review.

| Size / sharing / rule | Mean R | Mean A | Mean L | Mean noise pairs | Mean min saved at 5 | More time | Equal | Less time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small / none / tight | 0.174 | 0 | 0 | 4.293 | 21.859 | 0% | 59.682% | 40.318% |
| small / none / mixed | 0.132 | 0.0567 | 0 | 4.295 | 21.781 | 0.439% | 59.243% | 40.318% |
| small / none / loose | 0.0909 | 0.101 | 0 | 4.297 | 21.769 | 0.527% | 59.155% | 40.318% |
| small / some / tight | 0.199 | 0 | 0.134 | 4.192 | 21.06 | 36.561% | 33.203% | 30.236% |
| small / some / mixed | 0.153 | 0.0627 | 0.111 | 4.209 | 21.097 | 33.291% | 35.689% | 31.02% |
| small / some / loose | 0.103 | 0.115 | 0.0837 | 4.221 | 21.216 | 28.845% | 39.047% | 32.108% |
| small / high / tight | 0.258 | 0 | 0.267 | 4.046 | 20.098 | 56.878% | 17.351% | 25.77% |
| small / high / mixed | 0.196 | 0.0777 | 0.221 | 4.082 | 20.252 | 54.257% | 19.412% | 26.331% |
| small / high / loose | 0.133 | 0.145 | 0.169 | 4.111 | 20.489 | 50.419% | 22.128% | 27.453% |
| broad / none / tight | 0.195 | 0 | 0 | 4.268 | 21.754 | 0% | 60.182% | 39.818% |
| broad / none / mixed | 0.107 | 0.066 | 0 | 4.319 | 21.862 | 0.399% | 59.054% | 40.547% |
| broad / none / loose | 0.0519 | 0.0615 | 0 | 4.391 | 22.16 | 0.155% | 58.338% | 41.507% |
| broad / some / tight | 0.224 | 0 | 0.145 | 4.161 | 20.883 | 37.534% | 32.703% | 29.764% |
| **broad / some / mixed** | 0.122 | 0.076 | 0.0948 | 4.241 | 21.265 | 29.142% | 38.75% | 32.108% |
| broad / some / loose | 0.0577 | 0.071 | 0.0551 | 4.336 | 21.808 | 18.682% | 45.784% | 35.534% |
| broad / high / tight | 0.293 | 0 | 0.289 | 3.994 | 19.819 | 57.581% | 17.014% | 25.405% |
| broad / high / mixed | 0.158 | 0.0961 | 0.191 | 4.125 | 20.501 | 50.432% | 22.209% | 27.358% |
| broad / high / loose | 0.0753 | 0.0902 | 0.111 | 4.27 | 21.345 | 38.095% | 31.115% | 30.791% |
| large / none / tight | 0.214 | 0 | 0 | 4.245 | 21.657 | 0% | 60.5% | 39.5% |
| large / none / mixed | 0.0797 | 0.0751 | 0 | 4.34 | 21.953 | 0.358% | 58.851% | 40.791% |
| large / none / loose | 0.000264 | 0.011 | 0 | 4.505 | 22.67 | 0% | 56.757% | 43.243% |
| large / some / tight | 0.248 | 0 | 0.155 | 4.128 | 20.71 | 38.514% | 32.054% | 29.432% |
| large / some / mixed | 0.0941 | 0.0877 | 0.0774 | 4.267 | 21.431 | 23.885% | 42.243% | 33.872% |
| large / some / loose | 0.0104 | 0.0231 | 0.0113 | 4.472 | 22.503 | 2.5% | 54.973% | 42.527% |
| large / high / tight | 0.326 | 0 | 0.308 | 3.944 | 19.556 | 58.446% | 16.412% | 25.142% |
| large / high / mixed | 0.121 | 0.111 | 0.157 | 4.173 | 20.779 | 44.932% | 25.953% | 29.115% |
| large / high / loose | 0.0157 | 0.0327 | 0.0211 | 4.449 | 22.379 | 7.318% | 51.75% | 40.932% |

## Engine versus brute force

**3,942 of 3,942 sampled company-maps agreed on every check.** The audit draws two distinct random replicates per setting on each of 73 pages with mapped work (73 × 27 × 2). It excludes the 1 empty schedule from the agreement denominator.

The independent [interpreter](oracle.js) reads the raw flat groups, counts live members under the union of jobs and under each job separately, then probes one more live member failure while up. It compares primary states, covered joint causes and the set of new jointly critical members. It uses each service's intervals and slices, including run-ups, and checks for reports in idle gaps. Testing every interval between consecutive change boundaries covers every minute and fraction of a minute because no input changes inside it.

| Reference state | Service intervals examined |
| --- | ---: |
| Fine | 15,090,317 |
| Outage | 16,953 |
| No redundancy left | 6,083 |
| Planned outage | 137,705 |
| All active service intervals | 15,251,058 |
| Covered joint flag within planned intervals | 107 |
| Disagreements including extra intervals | 0 |

Agreement checks the computation conditional on the same inputs. It cannot validate a provider’s actual dependencies or the accuracy of a published schedule.

## Reproduction and limits

Run `node bench/real-calendars/run.js` from the repository root (tested with v26.15.1). Only Node built-ins and the app engine are required. The command runs synthetic checks, reloads the CSVs from [data](data/) and regenerates the report and audit files.

* [Calendar counts](pages.csv) contain the denominators, UTC bounds in milliseconds, span and subset indicator for each host index h. The UTF-8 [draw file](draws.csv.gz) is a gzip-compressed CSV keyed by setting j, page h and replicate r. Its counts cover the entire recorded span. Join it to pages by h to recompute the rates.
* [Audit draws](checks.csv) identify every sampled map and its reference counts. [Unrounded results](results.json) contain settings, quantiles, means, pooled values, checks and SHA-256 digests of the inputs and code. See [the plan](PLAN.md) for exact random streams and decision rules.

Public components are publisher-defined service labels. They do not identify infrastructure configuration items. The actual redundancy maps, change targets and any changes to those maps over time are unknown. The engine accepted in-memory topologies directly. 16 pages exceed the setup importer's service-count limit of 100 (`extras.js`). Other import and storage constraints were not tested.

The recent snapshot can omit older overlaps. Future schedules can change, publishers choose what to publish and one notice can bundle several operations. Unlisted work may itself cause risks. Planned windows do not establish downtime. The simulated outages are conditional predictions. Selection, unequal time spans and repeated maps prevent extrapolation to a population of teams. Review time excludes configuration, maintenance of maps, differences in case complexity and follow-up work. No review duration or saving was observed.

## For the judge

Middle setting, per company per 30 days. Medians (10th–90th percentiles), with n counting page-maps.

With simulated maps, calendar warnings were 0.00778 (0–8.555) (n = 14,800).
With simulated maps, 83.636% (0%–100%) of warnings were skippable (n = 7,600).
With simulated maps, five-minute reviews saved 0 (-0.504–36.665) minutes net (n = 14,800).
