# How long does a first map take?

Every check depends on a service map, so the first question from a new team is what it costs to make one. We timed it
once, on public files, on 22 December 2026.

**The task.** An AI agent that had never seen Last Path got our guides and an example map, GitLab's public service definitions
(130 files) and four of its public change requests. It had to draft a map of GitLab.com, run it through the real importer
and list what only the owner can answer. It worked from files, with no Jira site and no help.

| | Result |
|---|---|
| Time from receiving the files to a map that imports | about 6 minutes |
| Services | 9, with every dependency their files declare |
| Items | 81, of which 33 are named database servers |
| Redundancy groups | 5 |
| Import errors on the map it handed over | 0 |
| Groups whose files say how many must stay up | **0 of 5** |
| Questions left for the owner | 53: 5 about groups, 48 about parts whose members no file names |

[The map](first-map.csv) and [its questions](first-map-questions.md) are as the agent left them.

## What this says
- **Writing the map was the quick part.** The files name the services, what they need and many of the machines.
- **The number that decides the answer was in none of them.** How many of the 11 read replicas, or of the 9 CI database
  servers, must stay up? Last Path assumes one until the owner answers, and says so wherever a verdict rests on it. That
  same kind of number was behind the [incident of 3 December](REPORT.md).
- **Start smaller.** Nobody should answer 53 questions on the first day. One service with two redundant pairs needs two.

## What it does not say
- It is one trial by one agent. How long the owner takes to answer was not measured.
- Nobody at GitLab has checked this map. The agent matched some load balancers to services by name, and linked the
  security database only to background jobs because no file says who else uses it.

## What we changed because of it
The agent also wrote down where our guide failed it. The [map guide](../../rovo-skills/map-a-service/references/map-format.md)
now says what to do when a service needs another service, when nobody names the members of a shared part, and when one
cluster does two jobs. The guide also says which questions to ask first.
