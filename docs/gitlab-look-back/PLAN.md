# Looking back at a real team's changes: rules written before the count

Written on 22 December 2026, before the full set was read. GitLab publishes the change requests of the team that runs
GitLab.com, and the map of which service needs which. This study replays the first on the second. GitLab did not take
part, has not reviewed it and does not use Last Path.

**Seen before writing these rules.** A feasibility check on 125 changes created since September 2026: 91 had a readable
start and length, 42 pairs overlapped, 33 of them between different people, and none named the same service. The
checks below were chosen knowing that, but without knowing any figure for the full set.

## Sources
- Changes: public issues labelled `change` in `gitlab-com/gl-infra/production`, read through the public API on
  22 December 2026.
- Map: `serviceDependencies` in `metrics-catalog/services` and `services/service-catalog.yml`, both in
  `gitlab-com/runbooks` (MIT licence), at the commit recorded with the results.
- Comments: only on the changes that need a closer look, from their public pages. Incident pages are not read,
  because the site asks automated readers not to.

## Which changes count
1. Scheduled start from 1 January 2025 to 21 December 2026, in UTC, from the field "Scheduled Date and Time". The
   template has asked for it since late 2024. A date without a time does not count.
2. Length from the field "Time tracking". No readable length, no count. The main figure uses changes of 24 hours or
   less; the figure with longer ones is given next to it.
3. Changes labelled `change::aborted` are kept apart and read for the reason. Changes that name only a test
   environment are left out.
4. Services come from the `Service::` labels and the field "Services Impacted", matched to the service catalog.

## What is counted
1. **Overlap.** Pairs of changes whose windows cross. This is what a shared calendar shows.
2. **Same service.** Pairs that name at least one service in common.
3. **Shared dependency.** Pairs in which one service needs both, following the published map to the end.
4. **Something stops.** Changes whose "Downtime Component" says that something stops or fails. Every answer other
   than none, no, zero or not applicable is read by hand and quoted in the results.
5. **Needs a person.** Pairs in 2 or 3 in which both changes stop something. This is what Last Path would raise with
   this map.
6. **Handled by hand.** Among pairs in 2 and 5 and the aborted changes, those whose own text says that the change was
   moved, paused or cancelled because of another change. Each one is read and quoted.

## What this cannot show
- GitLab publishes which service needs which, not how many copies of each part must stay up. Without that number no
  replay can prove that a pair used up the last spare, so no pair is called an outage here.
- A booking is not the real start and end. A field that nobody filled in is missing, not zero.

## How it is reported
Every count above is published, including zeros. People are compared only to know if two changes had different owners;
no name is stored or published.
