# Looking back at a real team's changes

GitLab publishes the change requests of the team that runs GitLab.com, and the map of which service needs which. This
study asks what Last Path would have shown that team in 2025 and 2026. The [rules](PLAN.md) were written first. GitLab
did not take part, has not reviewed this and does not use Last Path.

## In short
- **The calendar was mostly quiet.** 514 changes of a day or less gave 41 overlapping pairs in two years, 32 of them
  between different owners. Ten touched parts that one service needs, and in none did both changes say that something
  stops. With this map, Last Path would have raised none of the 41 as an outage.
- **It was quiet because people keep it that way.** In 14 changes somebody moved, held or reordered the work because of
  another change (6) or a release (8). Since April 2025 the team's template asks a person to confirm by chat
  that a risky change does not overlap a release. Of 120 completed risky changes that carried the step, 39 were closed
  with the box empty. An empty box does not prove that nobody asked.
- **One number that nobody asked for caused an incident.** On 3 December 2026 the team restarted the members of a
  database cluster one at a time. Two of them served reads, and one was not enough.

## Three cases from the record

### Two changes on the same four machines, found by a reader
On 25 November 2026 a disk change was requested for 2 December at 04:00 UTC. Another person's
[change](https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/23456) was already booked from 04:00 to 06:00 on
the same four members of `patroni-registry-v18`, to restart them. Seven minutes later the requester
[noticed it](https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/23583) and moved the new change to 07:00.
Asked for the same work at 04:00, the deployment gate answers *review*, names the other change and offers 06:30. A
[test](../../test/v4/real-team-cases.test.mjs) runs that request.

What it answers depends on how many of the four must stay up. If the two rolling changes meet, two members can be out at once:

| Members that must stay up | Answer |
|---|---|
| 1 of 4 | Safe |
| 2 of 4 | No spare left |
| 3 of 4 | Outage |

### One replica at a time, and one was not enough
The restart of `patroni-sec-v18` on 3 December took one member out at a time. The team's
[correction](https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/23457) on the same page explains the incident
that followed: two members served reads, and each time one left, "the remaining one took all the reads". Its connection
table filled up, from 08:18 until about 10:03 UTC. The steps did not check the room on the other replica. They do now.

[This sample](../../samples/real-world/gitlab-read-pool.csv) holds those two replicas. The import asks for the number the
change did not state: is one of the two enough? Until somebody answers, the deployment gate says *review* to each restart. If
the owner says yes, the board shows the service on its last path while it runs. If the owner says that both are needed, each
restart becomes downtime to approve. [Tests](../../test/v4/gitlab-read-pool.test.mjs) run each answer.

Last Path would not have known that one replica was too few. It cannot measure load. It would have put the question in
front of the person who does know.

### Two changes to the same rules
On 10 December 2026 a feature flag was booked while another person's rollout was still changing the same rate limits.
The two people agreed in the [comments](https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/23717) that they
should not overlap, and the flag moved by seven hours. Nothing would have gone down. If something had gone wrong, nobody
could have told which change did it.

### What Last Path would have missed
On 28 August 2026 a planned repack of a large table met an automatic cleanup that the database had started on the same
table. The [review](https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/22413) on that page says the job queue for
one type of runner grew to about 5,200. The cleanup was in no calendar, so Last Path could not have seen it.

## The counts

| | 24 hours or less | Any length |
|---|---|---|
| Changes with a readable start and length | 514 | 548 |
| Pairs that overlap | 41 | 167 |
| … with different owners | 32 | 137 |
| … that name the same service | 3 | 7 |
| … with a service that needs both | 10 | 41 |
| … where both changes stop something | 0 | 0 |

`python count.py` prints these from the CSV files in this folder.

## Kept apart by hand
The rules asked to read the pairs on the same service and the aborted changes. Among them, one change was moved because of
another (23583). None of the 57 aborted changes gives an overlap as its reason.

After that count we also read the comments of every change with a start in the period, 817 in all. That was not in the rules.
[by-hand.csv](by-hand.csv) lists the 14 changes where a person says that the work moved, waited or got an order because of
other planned work, with the date and the reason in our words. A search for words such as *overlap*, *conflict* and
*reschedule* found the candidates, and each one was read. Other cases may be worded differently, or may have been settled in
chat. Changes moved because of an incident are not on the list.

## Limits
- 1,119 change requests were created from January 2025. 548 counted: the others had no readable start or length, touched
  only a test environment or were aborted.
- Services come from labels and one field. 126 of the 548 name none that the catalog knows.
- A booking is not the real start and end. One pair, on 3 December, names the same cluster, but when it ran the two
  changes were on different machines.
- GitLab publishes which service needs which, not how many copies must stay up. That is why the count of pairs that both
  stop something is the strongest claim this data supports.

## Files
`changes.csv` has each change with its booking, services and title. `same-owner.csv` says only if two overlapping changes
had the same owner. `service-map.csv` is the published map at commit `613e8ad` of `gitlab-com/runbooks` (MIT licence).
`overlap-step.csv` lists the changes that carried the manual step, and `by-hand.csv` the work that people kept apart. No person is named in any of them.
