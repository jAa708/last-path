# A year of real maintenance on a real server map

Wikimedia runs Wikipedia in public. Its log says which server was taken out of work and when. Its configuration says which
servers cover for each other, and how many the load balancer must keep. We replayed one year of that work, December 2025 to
November 2026, with the Last Path engine unchanged.

This is an independent replay of public records. Wikimedia has not reviewed it, does not use Last Path and is not affiliated with it.

## Results

| One year, servers taken out of work | All pools | Without the two largest pools |
|---|---:|---:|
| Maintenance jobs on servers in the map | 4,241 | 1,437 |
| Pairs of jobs that overlapped in time | 15,119 | 898 |
| Of those, on servers that cover for each other | 12,537 | 280 |
| **Of those, pairs that used up a pool's last spare or more** | **104** | **104** |

- **About 34 pairs a day share a pool. 104 in the whole year deserve a look.** They came in bursts, in 10 weeks of the year,
  most of them during one campaign in March. A rule that warns whenever two jobs touch the same redundancy
  group would give 12,537 warnings. Last Path keeps the 104 that left a pool at its minimum or below it.
- **14 times, two or more jobs together left a pool below its published minimum**, for 272 minutes in all. No job did it alone.
  They fall on six days, in eleven pools: web caches, a query service, a proxy and a statistics database.
- **71 times, they left a pool exactly at its minimum**, with no spare, for 2,273 minutes in all.
- The two largest pools, with hundreds of Kubernetes servers each, hold most of the pairs and none of the 104. We added
  the second column after seeing the results, so that they do not flatter the comparison.

**Booked windows.** The log also records how long each server was booked for, which is closer to what a change calendar shows. On 596 booked windows there
were 1,023 overlapping pairs, 534 on servers that share a pool and 158 that used up the last spare or more. 29 times a pool would have been below its
minimum. Bookings are longer than the work, so they overlap more.

## What this does and does not show

- **It is not a list of outages.** "Below its minimum" means fewer servers left than the load balancer is told to keep in service. The
  log does not say what users noticed, and other sites can carry the traffic.
- **Most of these were batches, not collisions between teams.** One person started all the jobs in 13 of the 14. They may well have
  known. In Jira, such a batch would be one change or several, and Last Path says before it starts how many servers can go at once.
- **Work done in batches is what makes the difference.** We moved each job to a random day of the same month, 1,000 times. On average that
  gave one stretch below the minimum in the year (0 to 3 in 90 % of draws), against 14 in reality.
- It is one organization with unusual tools and unusually public records. It does not say how often this happens elsewhere.
- Servers taken out by hand are not in the log. Neither is how many servers were already out for other reasons.

## How it was done

[PLAN.md](PLAN.md) fixed the sources, the rules and the counts. It was committed before any overlap was counted, and it said
that we expected few findings or none. Three notes on how it was applied:

- 167 jobs started and ended in the same minute. The log has no seconds, so they cannot overlap anything and are left out.
- 28 jobs longer than 24 hours, and 144 servers taken out and not returned within 7 days, are left out, as planned.
- The count of batches and the column without the largest pools came after the results.

The map is the one in force on each day: 137 versions, 117 pools over the year and 1,116 servers on the last day.
On that day, 53 of the 115 pools could lose one server and no more.

[check.py](check.py) recounts everything minute by minute, without the Last Path engine. Every figure is the same. The simulated years use other
random numbers, and their averages agree within the expected noise. Both programs were written by the author of Last Path.

## Try it

- Import [wikimedia-ulsfo.csv](../../samples/real-world/wikimedia-ulsfo.csv) in **Last Path setup → Service map**: the real pools of one site as
  they were on 12 March 2026. That evening three cache servers were being reinstalled at once, one more than the pool can spare.
- Run `node bench/wikimedia/run.js` for the results and `python bench/wikimedia/check.py` for the second count. They need no network.
- To rebuild the data from the sources, see [collect.py](collect.py).

## Data and licences

`data/jobs.csv` holds the server, the kind of job, the start and the end. `data/pools.json` holds each pool, its servers and its minimum, by date.
No operator names or free-text reasons are stored.

- The jobs come from the [Server Admin Log](https://wikitech.wikimedia.org/wiki/Server_Admin_Log), archives 100 to 112, by Wikitech contributors, under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). We selected, matched and reformatted the entries. `jobs.csv` keeps that licence.
- The pools come from [operations/puppet](https://github.com/wikimedia/operations-puppet), mostly under the Apache 2.0 licence, up to commit
  `f122ffcd`.
