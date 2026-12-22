# Plan: a year of real server maintenance against the real server map

Written on 22 December 2026, before any overlap was counted. The commit that adds this file has no results in it.

## Question

Our [study of public calendars](../real-calendars/README.md) uses real maintenance windows, but the redundancy is simulated,
because companies do not publish theirs. Wikimedia publishes both halves. So: **in one real year, how many overlaps between
maintenance jobs mattered to a redundant service, and would Last Path have told them apart from the rest?**

This is an independent replay of public records. Wikimedia has not reviewed it, does not use Last Path and is not affiliated with it.

## Sources

- **The work.** The [Server Admin Log](https://wikitech.wikimedia.org/wiki/Server_Admin_Log), archives 100 to 112. Its automated
  entries give a job's type, its servers, and the minute it started and ended.
- **The map.** The public configuration repository [operations/puppet](https://github.com/wikimedia/operations-puppet).
  `conftool-data/node/<site>.yaml` lists the servers in each load-balanced pool. `hieradata/common/service.yaml` gives each service
  its pool and its `depool_threshold`: the share of the pool that the load balancer keeps in service even if checks fail.
- **Period.** Jobs that started from 1 December 2025 up to, but not including, 1 December 2026, in UTC.

**What we knew when we wrote this.** We had read the line formats, counted jobs by type, and read today's pools and
thresholds. We had not matched jobs to pools and had not counted any overlap.

## The map

- One service for each pool: site, cluster and pool service. Only entries whose state is `production` and that have a load balancer count.
- One redundancy group for each pool, with every server listed. The minimum is `depool_threshold` × servers, rounded up. If
  several services share a pool, the highest threshold wins.
- The map changes over the year. Each day uses the files as they stood at 00:00 UTC that day.
- A pool with one server has no redundancy and takes no part in the joint counts.

## The jobs

**Main reading: servers taken out of work.** From the start entry to the end entry of:

- `sre.hosts.reboot-single`, `sre.ganeti.reboot-vm` and `sre.hosts.reimage`;
- `sre.hardware.upgrade-firmware`, when it names one server;
- `sre.k8s.pool-depool-node`: from the end of a *depool* to the start of the next *pool* of the same server, if it comes within 7 days.

A start is matched to the next end with the same operator, job type and text, whether the job passed or failed. Starts with no end
and jobs longer than 24 hours (often a prompt left open) are left out and counted. Rolling jobs that name a group instead of
servers are left out too: they already pace themselves.

**Second reading: booked windows.** Entries of `sre.hosts.downtime` say how long a server is booked for. The window runs from the
entry for the booked length, or until `sre.hosts.remove-downtime` for that server. This is closer to what a change calendar holds, and longer than the
real work. Entries that say "16 hosts" without naming them are left out and counted. The same 24-hour limit applies.

Jobs that overlap on the same server are steps of one job, so they are joined.

## What is counted, for each reading

1. Jobs on servers that are in the map that day.
2. Pairs of jobs, on different servers, that overlap in time.
3. Of those, pairs whose servers share a pool. This is what the simple rule "same redundancy group" would flag.
4. **Below the floor:** moments when two or more jobs together leave a pool with fewer working servers than its published minimum, and
   no job does it alone. This is not an outage: the other site may carry the traffic, and the log does not record the effect on users.
5. **No spare left:** the same, when the pool is exactly at its minimum.
6. Pairs that take part in 4 or 5. The rest are overlaps that a person would not need to read.

The unmodified Last Path engine produces 4, 5 and 6. A second program, written separately in Python, must agree on every figure.

**Servers being added or retired.** The map does not say whether a listed server was serving traffic. Findings of type 4 and 5 are
also counted without jobs on a server that entered the pool's list less than 14 days before, or left it less than 14 days after.

**Compared with chance (secondary, simulated).** 1,000 times, each job of the main reading keeps its server, length and time of
day and moves to a random day of the same month, weekdays with weekdays and weekends with weekends. We report how many
findings of type 4 and 5 appear, next to the real number. It shows how much of the calm comes from people coordinating by hand.

## What we expect, and what we will publish

These are careful operators with large pools and good tools. We expect few findings below the floor, perhaps none. Whatever
comes out is published, zero included. No operator names or free-text reasons are stored.

## Known limits, before starting

- Servers taken out by hand, or by automation that does not write to the log, are not in it.
- The live pool state (weights, servers already out) is not public history, so a pool may have had fewer servers than listed.
- A map of servers per pool says nothing about databases, networks, power or software releases.
- One organization, with unusually public operations. It does not say how often this happens elsewhere.
