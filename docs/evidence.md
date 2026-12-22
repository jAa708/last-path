# Evidence and limits

## Evidence from real maintenance

**One year at Wikimedia, on its real server map.** The [plan](../bench/wikimedia/PLAN.md) was fixed before counting, and a
[second program](../bench/wikimedia/check.py) recounted every figure.

| December 2025 to November 2026 | All pools | Without the two largest |
|---|---:|---:|
| Pairs of maintenance jobs that overlapped | 15,119 | 898 |
| On servers that cover for each other | 12,537 | 280 |
| **That used up a pool’s last spare or more** | **104** | **104** |

In 14 stretches the pool was below the minimum its own load balancer is told to keep. They are not known outages, and in 13 of them one
person had started all the jobs. [Read the study](../bench/wikimedia/README.md) or [import one of the real maps](../samples/real-world/wikimedia-ulsfo.csv).

**The calendars of 74 companies.** We read the public maintenance calendars of 74 companies. [How busy a calendar is](../bench/real-calendars/BY_VOLUME.md) decides whether
Last Path is worth it. Each figure is the median calendar of its row, per 30 days.

| Maintenance windows a month | Calendars | With any overlap | Overlapping pairs | Joint outages (simulated) |
|---|---:|---:|---:|---:|
| Fewer than 5 | 63 | 27 | 0 | 0 |
| 5 to 10 | 1 | 1 | 1.1 | 0 |
| **10 or more** | **10** | **10** | **32.5** | **0.64**, about two a quarter |

The windows and overlaps are observed. The redundancy behind the last column is simulated, because public calendars do not publish
it, and we drew the ten-a-month line after seeing the results. **Look back** gives you the number for your own team, and it also reads items from the titles of closed changes.

[Published maintenance windows](statuspage-study/REPORT.md) supply the dates. The [simulation](../bench/real-calendars/RESULTS.md)
assumes five minutes per review. These are its registered results: medians per company per 30 days at the middle setting
(10–90 % of simulated maps in parentheses).

- **Busiest 13 calendars** with at least one assessable pair per 30 days — **0.36** joint outages (0–1.75) and **82** net review minutes saved (5–274).
- **All 74 calendars** including those 13 — **0** joint outages (0–0.13) and **0** net review minutes saved (−0.5–36.7). Review time rose in 29% of simulations.

No team ran a pilot in this study. Public notices cannot establish actual dependencies, outages or time saved.

### Would a simpler rule do?

A script can warn whenever two changes touch the same redundancy group. On 1,000 generated companies that rule missed none of
the 3,861 joint outages, and 77% of its warnings belonged to one. It gave 7.6 warnings per company. Last Path
gave 3.9 outages, and lists planned downtime and lost spares apart. A stricter rule, that the pair takes a group below its minimum, gave no wrong warning and missed the 782
outages that needed three or more changes. Neither rule says which service stops, for how long, or when to run the change
instead. [Compare the rules](../bench/simple-rules/RESULTS.md).

## Limits

- Last Path checks the recorded map and schedule. It cannot predict mistakes, overloads or unplanned failures.
  Costs use your rates and the model’s downtime estimates. Check the assumptions with the service owner.
- The [importer](../src/engine/extras.js) also limits map size to 200,000 bytes, 100 services and 500 groups. A slow or
  complex Assets read can stop below the object cap. Narrow the service query and preview again.
- The [schedule](../src/backend/store.js) holds up to 1,000 changes per site. An item hidden from the app can stay on the
  schedule until an administrator untracks it or routine cleanup removes it. See [retention and visibility](../PRIVACY.md).
- The [engine](../src/engine/index.js) evaluates each interval including rollback. Above seven active changes on a
  service, cause lists can be incomplete. If rolling simulations exceed their budget, the engine checks all
  the change’s items down together and warns you.
- Maintenance windows repeat every week, or on the first, second, third, fourth or last such weekday of the month. The whole site shares them. The
  board and the safe times look 28 days ahead, or 100 when a window is monthly.
- The deployment gate asks for review when another booking holds the same item at that time, rollback included, even if the
  service stays up. It also asks when the work leaves a group with a number the map never stated.
- Last Path cannot measure load. It knows how many members must stay up only because somebody said so.
- Everyone who can use the app sees the whole service map. Work item keys and titles follow each person’s Jira permissions.
- A plan has at most 12 moves. It can be partial and may miss a better one. It leaves the rollback time between two
  changes and nothing more, and it does not know who is on shift. Ask the owners before you apply it.
- Moving a change does not repeat Jira approval. Only the proposer can apply a [plan](../src/backend/service.js), within one
  hour. A reboot booked for the whole night gets its exact minutes, so its booking in Jira becomes that short. Jira can accept some moves and reject others. Check the result. After any move, propose new times for the ones that are left.
