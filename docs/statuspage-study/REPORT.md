# Overlap in public Statuspage maintenance calendars

The collector attempted HTTPS retrieval on 97 of 97 candidate hosts. Valid maintenance archives came from 93 hosts and usable windows came from 84. Successful responses included 9 empty maintenance lists. The number of hosts returning HTTP 403 or 429 was 1.

Archived HTTP responses were received between 2026-12-21T17:23:56+00:00 and 2026-12-21T17:24:26+00:00.

## Data and method

Candidates came from public API documentation found through web searches across developer tools, hosting, payments, communications and SaaS, and from Atlassian's published Statuspage examples. The appendix gives the discovery source for each host. This is a purposive sample of provider calendars from different sectors, including large platforms and specialist services.

Atlassian distinguishes its public page-level Status API from the authenticated management API. The public `/api/v2/scheduled-maintenances.json` endpoint documents up to 50 recent records, including completed maintenance. It gives the planned bounds in `scheduled_for` and `scheduled_until`. The analysis reads top-level maintenance `components[].id` when present and uses `/api/v2/summary.json` as a current component-name lookup. [Status API overview](https://support.atlassian.com/statuspage/docs/what-are-the-different-apis-under-statuspage/), [public endpoint documentation](https://status.atlassian.com/api/v2).

The collector requests only those two HTTPS paths, waits at least one second between requests to the same host, records redirects without following them, and stops on a 403 or 429. A response body is stored as received, with a UTC timestamp, HTTP metadata, byte count and SHA-256 digest alongside it. Transport errors and skipped requests have metadata of their own. Candidate outcomes were 84 has data, 3 http 404, 9 no records, 1 skipped after 403.

The analysis uses UTC and retains every status in the maintenance feed. It deduplicates page IDs in candidate order, then keeps the first usable record per maintenance ID on each page. It excludes missing or invalid windows, reversed or zero-length windows, windows longer than seven days, and explicitly labelled tests, demos and dry runs. The test-title rule matches standalone titles or clearly delimited leading markers, so product names and routine testing work are generally retained. Malformed records and unusable component schemas are recorded with a reason and the one-based list index. Blank and absent component lists remain eligible.

Two windows overlap when the later start precedes the earlier end. Windows meeting at a boundary have zero overlap. The numerator for the window share counts each member of an overlapping pair once. Each unordered pair belongs to one category. With two nonempty component lists, a shared ID puts the pair in the shared category, and disjoint IDs put it in the different-components category. If either list is empty or absent, the pair goes in the missing-list category.

The pooled results include pages with at least 5 usable windows. Pooling gives each window or pair equal weight. The median page gives each eligible page equal weight, using only pages with an overlapping pair for pair shares. Paired fractions in the median column show the two middle observations when the number of contributing pages is even. The 90th percentile interpolates at rank `0.9 × (n − 1)` in the sorted durations, starting at rank zero. The long-window threshold is strictly greater than 120 minutes.

## Reproduction

Run `python -B -X utf8 docs/statuspage-study/analyze.py` from the repository root to regenerate the published report offline. The [windows](maintenances.csv) supply dates and component IDs. [Page records](pages.csv) supply collection outcomes, retrieval times and reference totals. The [component catalogue](components.csv) lists labels at collection time. The original HTTP responses are unavailable for rechecking extraction.

A new collection uses the network and may yield different records. From the repository root, `python -B -X utf8 docs/statuspage-study/collect.py` requests the candidate hosts and preserves previous attempts. Run `python -B -X utf8 docs/statuspage-study/analyze.py --from-raw` to process those captures offline. Both commands keep the new study under `recollection/`.

## Overlap and window length

The pooled cohort contains 74 eligible pages, with 2,651 windows out of 2,674 kept across all pages. Records excluded from archived lists total 21.

Exclusions by reason are 21 over 7 days. [Excluded records](excluded.csv).

| Metric | Pooled | Median page |
| --- | ---: | ---: |
| Maintenance windows with an overlap | 523/2,651 (19.7%) | 4.0% (2/50 and 2/50, 74 pages) |
| Overlapping pairs | 551 | 1.0 (74 pages) |
| Pairs sharing a component | 91/551 (16.5%) | 1.6% (0/62 and 2/64, 38 pages) |
| Pairs with different components only | 439/551 (79.7%) | 76.4% (6/8 and 7/9, 38 pages) |
| Pairs with missing component lists | 21/551 (3.8%) | 0.0% (0/11 and 0/18, 38 pages) |
| Median window length (minutes) | 120.0 (n = 2,651) | 120.0 (74 pages) |
| 90th percentile window length (minutes) | 540.0 (n = 2,651) | 300.0 (74 pages) |
| Windows longer than 2 hours | 1,216/2,651 (45.9%) | 36.3% (11/31 and 13/35, 74 pages) |

## Coverage and overlap by page

Dates give the earliest and latest retained scheduled start in UTC. The pair columns use overlapping pairs as their denominator. Pages below the pooling threshold still appear here. The exact timestamps and counts are in [pages.csv](pages.csv).

| Host | Earliest start | Latest start | Overlap | Pairs | Shared | Different only | Missing | Median min | P90 min | >2 h | Pooled |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| status.atlassian.com | 2019-06-14 | 2025-04-30 | 0/7 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 7) | 180.0 (n = 7) | 3/7 (42.9%) | Yes |
| www.githubstatus.com | 2018-12-12 | 2025-05-29 | 6/34 (17.6%) | 6 | 0/6 (0.0%) | 0/6 (0.0%) | 6/6 (100.0%) | 375.0 (n = 34) | 2,574.0 (n = 34) | 28/34 (82.4%) | Yes |
| status.circleci.com | 2024-04-30 | 2026-12-16 | 18/50 (36.0%) | 9 | 1/9 (11.1%) | 7/9 (77.8%) | 1/9 (11.1%) | 480.0 (n = 50) | 1,440.0 (n = 50) | 34/50 (68.0%) | Yes |
| www.traviscistatus.com | 2015-11-23 | 2026-04-11 | 0/49 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 49) | 966.0 (n = 49) | 21/49 (42.9%) | Yes |
| www.buildkitestatus.com | 2014-09-18 | 2026-01-11 | 0/39 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 39) | 192.0 (n = 39) | 7/39 (17.9%) | Yes |
| status.postman.com | 2021-01-31 | 2026-11-21 | 0/50 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 50) | 240.0 (n = 50) | 16/50 (32.0%) | Yes |
| status.sentry.io | 2022-06-15 | 2026-12-10 | 0/48 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 48) | 198.0 (n = 48) | 13/48 (27.1%) | Yes |
| status.newrelic.com | 2020-01-26 | 2026-07-12 | 0/44 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 44) | 324.0 (n = 44) | 21/44 (47.7%) | Yes |
| grafanalabs.statuspage.io | 2026-11-03 | 2027-01-27 | 21/50 (42.0%) | 22 | 14/22 (63.6%) | 8/22 (36.4%) | 0/22 (0.0%) | 180.0 (n = 50) | 360.0 (n = 50) | 33/50 (66.0%) | Yes |
| status.vanta.com | 2022-07-24 | 2026-05-23 | 0/10 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 360.0 (n = 10) | 2,880.0 (n = 10) | 10/10 (100.0%) | Yes |
| status.1password.com | 2019-01-11 | 2026-06-24 | 2/50 (4.0%) | 1 | 0/1 (0.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 165.0 (n = 50) | 318.0 (n = 50) | 26/50 (52.0%) | Yes |
| status.smarty.com | 2020-02-11 | 2020-02-11 | 0/1 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 420.0 (n = 1) | 420.0 (n = 1) | 1/1 (100.0%) | No |
| mxtoolbox.statuspage.io | 2019-04-08 | 2026-09-01 | 0/6 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 180.0 (n = 6) | 3,000.0 (n = 6) | 4/6 (66.7%) | Yes |
| status.fortisase.com | 2026-09-24 | 2026-12-17 | 24/46 (52.2%) | 18 | 10/18 (55.6%) | 8/18 (44.4%) | 0/18 (0.0%) | 240.0 (n = 46) | 3,120.0 (n = 46) | 34/46 (73.9%) | Yes |
| xray.statuspage.io | 2020-02-15 | 2025-07-19 | 0/3 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 180.0 (n = 3) | 324.0 (n = 3) | 2/3 (66.7%) | No |
| status.digitalocean.com | 2025-12-03 | 2026-12-09 | 9/50 (18.0%) | 6 | 2/6 (33.3%) | 4/6 (66.7%) | 0/6 (0.0%) | 240.0 (n = 50) | 486.0 (n = 50) | 39/50 (78.0%) | Yes |
| www.cloudflarestatus.com | 2026-12-14 | 2027-01-26 | 41/50 (82.0%) | 64 | 2/64 (3.1%) | 62/64 (96.9%) | 0/64 (0.0%) | 240.0 (n = 50) | 486.0 (n = 50) | 42/50 (84.0%) | Yes |
| network.status-ovhcloud.com | 2026-12-17 | 2027-01-27 | 40/49 (81.6%) | 67 | 3/67 (4.5%) | 64/67 (95.5%) | 0/67 (0.0%) | 510.1 (n = 49) | 540.0 (n = 49) | 45/49 (91.8%) | Yes |
| status.scaleway.com | 2026-09-10 | 2026-12-17 | 34/47 (72.3%) | 28 | 7/28 (25.0%) | 20/28 (71.4%) | 1/28 (3.6%) | 420.0 (n = 47) | 2,664.0 (n = 47) | 32/47 (68.1%) | Yes |
| status.upcloud.com | 2026-07-09 | 2026-12-21 | 12/50 (24.0%) | 6 | 0/6 (0.0%) | 6/6 (100.0%) | 0/6 (0.0%) | 240.0 (n = 50) | 426.0 (n = 50) | 40/50 (80.0%) | Yes |
| status.kinsta.com | 2026-12-08 | 2026-12-21 | 43/50 (86.0%) | 36 | 0/36 (0.0%) | 36/36 (100.0%) | 0/36 (0.0%) | 180.0 (n = 50) | 180.0 (n = 50) | 48/50 (96.0%) | Yes |
| www.vercel-status.com | 2024-08-25 | 2024-08-25 | 0/1 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 45.0 (n = 1) | 45.0 (n = 1) | 0/1 (0.0%) | No |
| www.netlifystatus.com | 2020-01-11 | 2022-02-02 | 2/12 (16.7%) | 1 | 0/1 (0.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 90.0 (n = 12) | 174.0 (n = 12) | 2/12 (16.7%) | Yes |
| status.laravel.cloud | 2026-08-29 | 2026-11-18 | 0/4 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 150.0 (n = 4) | 222.0 (n = 4) | 2/4 (50.0%) | No |
| status.path.net | 2025-03-26 | 2026-12-16 | 2/50 (4.0%) | 1 | 1/1 (100.0%) | 0/1 (0.0%) | 0/1 (0.0%) | 240.0 (n = 50) | 360.0 (n = 50) | 41/50 (82.0%) | Yes |
| status.imgix.com | 2015-04-28 | 2024-12-15 | 2/24 (8.3%) | 1 | 0/1 (0.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 60.0 (n = 24) | 324.0 (n = 24) | 7/24 (29.2%) | Yes |
| status.quicknode.com | 2026-11-19 | 2026-12-22 | 44/50 (88.0%) | 62 | 0/62 (0.0%) | 62/62 (100.0%) | 0/62 (0.0%) | 1,439.0 (n = 50) | 1,439.0 (n = 50) | 41/50 (82.0%) | Yes |
| dn6mqn7xvzz3.statuspage.io | 2025-10-03 | 2027-01-16 | 10/50 (20.0%) | 5 | 2/5 (40.0%) | 3/5 (60.0%) | 0/5 (0.0%) | 120.0 (n = 50) | 372.0 (n = 50) | 23/50 (46.0%) | Yes |
| status.snowflake.com | 2020-05-02 | 2025-09-19 | 12/45 (26.7%) | 10 | 0/10 (0.0%) | 10/10 (100.0%) | 0/10 (0.0%) | 60.0 (n = 45) | 108.0 (n = 45) | 4/45 (8.9%) | Yes |
| status.mongodb.com | 2020-04-21 | 2026-08-12 | 4/44 (9.1%) | 2 | 2/2 (100.0%) | 0/2 (0.0%) | 0/2 (0.0%) | 60.0 (n = 44) | 180.0 (n = 44) | 6/44 (13.6%) | Yes |
| idrivehtbusiness.statuspage.io | 2023-12-27 | 2024-10-19 | 0/5 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 90.0 (n = 5) | 870.4 (n = 5) | 1/5 (20.0%) | Yes |
| status.marqeta.com | 2023-06-12 | 2026-01-08 | 0/3 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 3) | 204.0 (n = 3) | 1/3 (33.3%) | No |
| status.worldpay.com | 2024-10-29 | 2024-10-29 | 0/1 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 660.0 (n = 1) | 660.0 (n = 1) | 1/1 (100.0%) | No |
| status.ppro.com | 2026-12-12 | 2027-01-16 | 40/49 (81.6%) | 55 | 11/55 (20.0%) | 37/55 (67.3%) | 7/55 (12.7%) | 180.0 (n = 49) | 528.0 (n = 49) | 29/49 (59.2%) | Yes |
| status.chargebee.com | 2023-10-14 | 2026-09-19 | 0/50 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 300.0 (n = 50) | 300.0 (n = 50) | 42/50 (84.0%) | Yes |
| status.payfast.io | 2025-11-17 | 2026-11-08 | 12/50 (24.0%) | 8 | 2/8 (25.0%) | 6/8 (75.0%) | 0/8 (0.0%) | 180.0 (n = 50) | 375.0 (n = 50) | 37/50 (74.0%) | Yes |
| status.wise.com | 2019-03-11 | 2026-12-14 | 2/40 (5.0%) | 1 | 0/1 (0.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 60.0 (n = 40) | 600.0 (n = 40) | 9/40 (22.5%) | Yes |
| status.zeptopayments.com | 2021-05-01 | 2026-08-29 | 0/21 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 21) | 240.0 (n = 21) | 5/21 (23.8%) | Yes |
| status.spreedly.com | 2014-08-08 | 2026-07-31 | 0/31 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 31) | 360.0 (n = 31) | 11/31 (35.5%) | Yes |
| status.multisafepay.com | 2020-03-01 | 2026-08-19 | 0/19 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 180.0 (n = 19) | 255.0 (n = 19) | 10/19 (52.6%) | Yes |
| dlocal.statuspage.io | 2026-12-18 | 2027-10-29 | 22/50 (44.0%) | 24 | 3/24 (12.5%) | 21/24 (87.5%) | 0/24 (0.0%) | 180.0 (n = 50) | 300.0 (n = 50) | 27/50 (54.0%) | Yes |
| status.sezzle.com | 2024-10-26 | 2026-11-21 | 0/11 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 11) | 180.0 (n = 11) | 2/11 (18.2%) | Yes |
| status.twilio.com | 2026-12-10 | 2027-02-19 | 33/50 (66.0%) | 45 | 20/45 (44.4%) | 25/45 (55.6%) | 0/45 (0.0%) | 240.0 (n = 50) | 366.0 (n = 50) | 32/50 (64.0%) | Yes |
| status.sinch.com | 2026-12-07 | 2027-02-01 | 27/49 (55.1%) | 38 | 7/38 (18.4%) | 31/38 (81.6%) | 0/38 (0.0%) | 120.0 (n = 49) | 360.0 (n = 49) | 16/49 (32.7%) | Yes |
| vcc.statuspage.io | 2017-05-26 | 2023-09-12 | 2/26 (7.7%) | 1 | 0/1 (0.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 240.0 (n = 26) | 2,160.0 (n = 26) | 14/26 (53.8%) | Yes |
| status.dialpad.com | 2023-09-09 | 2024-07-11 | 0/3 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 3) | 168.0 (n = 3) | 1/3 (33.3%) | No |
| status.mypurecloud.com | 2026-03-19 | 2027-01-31 | 16/50 (32.0%) | 11 | 0/11 (0.0%) | 11/11 (100.0%) | 0/11 (0.0%) | 120.0 (n = 50) | 300.0 (n = 50) | 10/50 (20.0%) | Yes |
| status.proton.me | 2024-12-11 | 2026-11-18 | 4/46 (8.7%) | 2 | 0/2 (0.0%) | 2/2 (100.0%) | 0/2 (0.0%) | 60.0 (n = 46) | 1,440.0 (n = 46) | 10/46 (21.7%) | Yes |
| speakap.statuspage.io | 2018-06-11 | 2026-09-14 | 0/40 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 40) | 126.0 (n = 40) | 4/40 (10.0%) | Yes |
| status.constantcontact.com | 2022-11-08 | 2026-12-13 | 0/15 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 15) | 168.0 (n = 15) | 3/15 (20.0%) | Yes |
| status.omnisend.com | 2025-06-19 | 2025-06-19 | 0/1 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 1) | 60.0 (n = 1) | 0/1 (0.0%) | No |
| status.klaviyo.com | 2021-02-24 | 2026-08-07 | 2/50 (4.0%) | 1 | 1/1 (100.0%) | 0/1 (0.0%) | 0/1 (0.0%) | 145.0 (n = 50) | 300.0 (n = 50) | 26/50 (52.0%) | Yes |
| status.digitalpigeon.com | 2015-09-20 | 2026-05-09 | 0/11 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 11) | 180.0 (n = 11) | 2/11 (18.2%) | Yes |
| status.procedureflow.com | 2015-07-08 | 2026-09-26 | 0/23 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 30.0 (n = 23) | 60.0 (n = 23) | 1/23 (4.3%) | Yes |
| status.servicefusion.com | 2018-02-10 | 2025-03-19 | 0/12 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 210.0 (n = 12) | 375.0 (n = 12) | 7/12 (58.3%) | Yes |
| status.quickbooks.intuit.com | 2023-11-19 | 2026-12-11 | 7/50 (14.0%) | 5 | 1/5 (20.0%) | 4/5 (80.0%) | 0/5 (0.0%) | 120.0 (n = 50) | 240.0 (n = 50) | 14/50 (28.0%) | Yes |
| status.doorloop.com | 2024-01-21 | 2025-07-13 | 0/3 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 3) | 168.0 (n = 3) | 1/3 (33.3%) | No |
| www.harveststatus.com | 2014-11-11 | 2025-11-19 | 0/14 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 67.5 (n = 14) | 120.0 (n = 14) | 1/14 (7.1%) | Yes |
| status.hubspot.com | 2019-04-28 | 2023-01-22 | 0/7 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 30.0 (n = 7) | 60.0 (n = 7) | 0/7 (0.0%) | Yes |
| workable.statuspage.io | 2018-01-10 | 2026-10-05 | 0/50 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 50) | 246.0 (n = 50) | 9/50 (18.0%) | Yes |
| yokoy.statuspage.io | 2023-11-20 | 2025-11-14 | 0/3 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 3) | 108.0 (n = 3) | 0/3 (0.0%) | No |
| followupboss.statuspage.io | 2024-01-16 | 2026-12-11 | 0/50 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 50) | 240.0 (n = 50) | 13/50 (26.0%) | Yes |
| loyverse.statuspage.io | 2022-03-20 | 2026-11-13 | 0/14 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 30.0 (n = 14) | 60.0 (n = 14) | 0/14 (0.0%) | Yes |
| digitaled.statuspage.io | 2025-09-04 | 2026-07-22 | 2/11 (18.2%) | 1 | 0/1 (0.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 120.0 (n = 11) | 120.0 (n = 11) | 0/11 (0.0%) | Yes |
| yello.statuspage.io | 2020-07-18 | 2027-01-09 | 0/34 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 34) | 240.0 (n = 34) | 16/34 (47.1%) | Yes |
| www.shopifystatus.com | 2014-03-21 | 2022-12-09 | 0/27 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 27) | 132.0 (n = 27) | 3/27 (11.1%) | Yes |
| status.squarespace.com | 2015-11-17 | 2026-11-19 | 0/37 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 37) | 324.0 (n = 37) | 10/37 (27.0%) | Yes |
| status.hootsuite.com | 2024-06-13 | 2026-10-13 | 0/25 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 25) | 1,518.0 (n = 25) | 7/25 (28.0%) | Yes |
| status.contentstack.com | 2024-07-15 | 2026-12-14 | 4/50 (8.0%) | 2 | 0/2 (0.0%) | 2/2 (100.0%) | 0/2 (0.0%) | 240.0 (n = 50) | 426.0 (n = 50) | 36/50 (72.0%) | Yes |
| status.signable.co.uk | 2015-06-09 | 2026-10-25 | 0/14 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 14) | 282.0 (n = 14) | 3/14 (21.4%) | Yes |
| status.paperlesspost.com | 2014-06-19 | 2024-12-11 | 0/32 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 32) | 180.0 (n = 32) | 9/32 (28.1%) | Yes |
| status.activeprospect.com | 2018-10-31 | 2025-10-07 | 2/50 (4.0%) | 1 | 0/1 (0.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 90.0 (n = 50) | 180.0 (n = 50) | 6/50 (12.0%) | Yes |
| status.xero.com | 2024-11-16 | 2026-12-11 | 12/50 (24.0%) | 6 | 0/6 (0.0%) | 5/6 (83.3%) | 1/6 (16.7%) | 360.0 (n = 50) | 3,840.0 (n = 50) | 27/50 (54.0%) | Yes |
| status.replicon.com | 2025-06-29 | 2026-12-20 | 0/50 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 720.0 (n = 50) | 720.0 (n = 50) | 47/50 (94.0%) | Yes |
| status.zenduty.com | 2024-01-23 | 2026-08-25 | 0/13 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 120.0 (n = 13) | 240.0 (n = 13) | 5/13 (38.5%) | Yes |
| status.shippeo.com | 2025-03-18 | 2026-12-12 | 2/50 (4.0%) | 1 | 0/1 (0.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 60.0 (n = 50) | 120.0 (n = 50) | 1/50 (2.0%) | Yes |
| status.freshbooks.com | 2019-04-24 | 2026-12-10 | 2/35 (5.7%) | 1 | 0/1 (0.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 120.0 (n = 35) | 240.0 (n = 35) | 13/35 (37.1%) | Yes |
| status.dropbox.com | 2022-03-30 | 2026-11-11 | 2/50 (4.0%) | 1 | 1/1 (100.0%) | 0/1 (0.0%) | 0/1 (0.0%) | 60.0 (n = 50) | 63.0 (n = 50) | 2/50 (4.0%) | Yes |
| status.box.com | 2015-04-18 | 2026-12-20 | 2/40 (5.0%) | 1 | 0/1 (0.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 240.0 (n = 40) | 2,400.0 (n = 40) | 28/40 (70.0%) | Yes |
| status.airtable.com | 2021-10-16 | 2023-10-07 | 0/7 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 20.0 (n = 7) | 30.0 (n = 7) | 0/7 (0.0%) | Yes |
| www.vimeostatus.com | 2013-09-26 | 2026-05-19 | 0/22 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 22) | 720.0 (n = 22) | 9/22 (40.9%) | Yes |
| nexusmods.statuspage.io | 2024-06-17 | 2026-04-23 | 2/45 (4.4%) | 1 | 1/1 (100.0%) | 0/1 (0.0%) | 0/1 (0.0%) | 180.0 (n = 45) | 312.0 (n = 45) | 30/45 (66.7%) | Yes |
| reddit.statuspage.io | 2014-11-18 | 2023-11-29 | 0/42 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 30.0 (n = 42) | 60.0 (n = 42) | 2/42 (4.8%) | Yes |
| substack.statuspage.io | 2020-09-12 | 2026-05-14 | 0/30 (0.0%) | 0 | — (n = 0) | — (n = 0) | — (n = 0) | 60.0 (n = 30) | 240.0 (n = 30) | 7/30 (23.3%) | Yes |

## Limits

The endpoint is a recent-record snapshot, so the same record limit can cover very different calendar periods across hosts. Upcoming records may be revised and the feed can omit older overlapping entries. Companies choose which work to publish and may combine several changes into one notice. The candidate selection and minimum-window rule limit generalization.

Component granularity varies by page. A status-page component is a publisher-defined service label and cannot stand in for an infrastructure configuration item or a redundancy map. Two different labels can still depend on the same infrastructure. A planned-time overlap measures potential calendar alerts. This study cannot establish whether any overlap caused an outage or whether an alert was unnecessary.

## Appendix. Candidate hosts and provenance

| Host | Organization | Sector | Summary endpoint | Maintenance endpoint | Discovery source |
| --- | --- | --- | --- | --- | --- |
| status.atlassian.com | Atlassian | Developer tools | valid | valid | [Public API docs](https://status.atlassian.com/api/v2) |
| www.githubstatus.com | GitHub | Developer tools | valid | valid | [Public API docs](https://www.githubstatus.com/api) |
| status.circleci.com | CircleCI | Developer tools | valid | valid | [Public API docs](https://status.circleci.com/api) |
| www.traviscistatus.com | Travis CI | Developer tools | valid | valid | [Public API docs](https://www.traviscistatus.com/api) |
| www.buildkitestatus.com | Buildkite | Developer tools | valid | valid | [Public API docs](https://www.buildkitestatus.com/api) |
| status.postman.com | Postman | Developer tools | valid | valid | [Public API docs](https://status.postman.com/api) |
| status.sentry.io | Sentry | Developer tools | valid | valid | [Public API docs](https://status.sentry.io/api) |
| status.newrelic.com | New Relic | Developer tools | valid | valid | [Public API docs](https://status.newrelic.com/api) |
| status.datadoghq.com | Datadog | Developer tools | http 403 | skipped after 403 | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| grafanalabs.statuspage.io | Grafana Labs | Developer tools | valid | valid | [Public API docs](https://grafanalabs.statuspage.io/api) |
| status.vanta.com | Vanta | Developer tools | valid | valid | [Public API docs](https://status.vanta.com/api) |
| status.1password.com | 1Password | Developer tools | valid | valid | [Public API docs](https://status.1password.com/api) |
| status.smarty.com | Smarty | Developer tools | valid | valid | [Public API docs](https://status.smarty.com/api) |
| mxtoolbox.statuspage.io | MxToolbox | Developer tools | valid | valid | [Public API docs](https://mxtoolbox.statuspage.io/api) |
| status.fortisase.com | Fortinet | Developer tools | valid | valid | [Public API docs](https://status.fortisase.com/api) |
| xray.statuspage.io | Xray | Developer tools | valid | valid | [Public API docs](https://xray.statuspage.io/api) |
| status.digitalocean.com | DigitalOcean | Hosting and infrastructure | valid | valid | [Public API docs](https://status.digitalocean.com/api) |
| www.akamaistatus.com | Akamai | Hosting and infrastructure | valid | valid | [Public API docs](https://www.akamaistatus.com/api) |
| www.cloudflarestatus.com | Cloudflare | Hosting and infrastructure | valid | valid | [Public API docs](https://www.cloudflarestatus.com/api) |
| network.status-ovhcloud.com | OVHcloud | Hosting and infrastructure | valid | valid | [Public API docs](https://network.status-ovhcloud.com/api) |
| status.scaleway.com | Scaleway | Hosting and infrastructure | valid | valid | [Public API docs](https://status.scaleway.com/api) |
| status.upcloud.com | UpCloud | Hosting and infrastructure | valid | valid | [Public API docs](https://status.upcloud.com/api) |
| status.kinsta.com | Kinsta | Hosting and infrastructure | valid | valid | [Public API docs](https://status.kinsta.com/api) |
| www.vercel-status.com | Vercel | Hosting and infrastructure | valid | valid | [Public API docs](https://www.vercel-status.com/api) |
| www.netlifystatus.com | Netlify | Hosting and infrastructure | valid | valid | [Public API docs](https://www.netlifystatus.com/api) |
| status.laravel.cloud | Laravel | Hosting and infrastructure | valid | valid | [Public API docs](https://status.laravel.cloud/api) |
| status.path.net | Path Network | Hosting and infrastructure | valid | valid | [Public API docs](https://status.path.net/api) |
| status.imgix.com | imgix | Hosting and infrastructure | valid | valid | [Public API docs](https://status.imgix.com/api) |
| status.quicknode.com | Quicknode | Hosting and infrastructure | valid | valid | [Public API docs](https://status.quicknode.com/api) |
| dn6mqn7xvzz3.statuspage.io | Red Hat | Hosting and infrastructure | valid | valid | [Public API docs](https://dn6mqn7xvzz3.statuspage.io/api) |
| status.snowflake.com | Snowflake | Hosting and infrastructure | valid | valid | [Public API docs](https://status.snowflake.com/api) |
| status.mongodb.com | MongoDB | Hosting and infrastructure | valid | valid | [Public API docs](https://status.mongodb.com/api/v2) |
| idrivehtbusiness.statuspage.io | IDrive | Hosting and infrastructure | valid | valid | [Public API docs](https://idrivehtbusiness.statuspage.io/api) |
| status.marqeta.com | Marqeta | Payments | valid | valid | [Public API docs](https://status.marqeta.com/api) |
| status.worldpay.com | Worldpay | Payments | valid | valid | [Public API docs](https://status.worldpay.com/api) |
| status.ppro.com | PPRO | Payments | valid | valid | [Public API docs](https://status.ppro.com/api) |
| status.chargebee.com | Chargebee | Payments | valid | valid | [Public API docs](https://status.chargebee.com/api) |
| status.payfast.io | Payfast | Payments | valid | valid | [Public API docs](https://status.payfast.io/api) |
| status.wise.com | Wise | Payments | valid | valid | [Public API docs](https://status.wise.com/api) |
| status.zeptopayments.com | Zepto | Payments | valid | valid | [Public API docs](https://status.zeptopayments.com/api) |
| status.spreedly.com | Spreedly | Payments | valid | valid | [Public API docs](https://status.spreedly.com/api) |
| status.multisafepay.com | MultiSafepay | Payments | valid | valid | [Public API docs](https://status.multisafepay.com/api) |
| dlocal.statuspage.io | dLocal | Payments | valid | valid | [Public API docs](https://dlocal.statuspage.io/api) |
| status.sezzle.com | Sezzle | Payments | valid | valid | [Public API docs](https://status.sezzle.com/api) |
| status.recurly.com | Recurly | Payments | unexpected json shape | http 404 | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| www.issquareup.com | Square | Payments | unexpected json shape | http 404 | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| status.twilio.com | Twilio | Communications | valid | valid | [Public API docs](https://status.twilio.com/api) |
| status.sinch.com | Sinch | Communications | valid | valid | [Public API docs](https://status.sinch.com/api) |
| vcc.statuspage.io | Vonage | Communications | valid | valid | [Public API docs](https://vcc.statuspage.io/api) |
| status.dialpad.com | Dialpad | Communications | valid | valid | [Public API docs](https://status.dialpad.com/api) |
| status.mypurecloud.com | Genesys | Communications | valid | valid | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| status.streamyard.com | StreamYard | Communications | valid | valid | [Public API docs](https://status.streamyard.com/api) |
| status.proton.me | Proton | Communications | valid | valid | [Public API docs](https://status.proton.me/api) |
| speakap.statuspage.io | Speakap | Communications | valid | valid | [Public API docs](https://speakap.statuspage.io/api) |
| status.constantcontact.com | Constant Contact | Communications | valid | valid | [Public API docs](https://status.constantcontact.com/api) |
| status.omnisend.com | Omnisend | Communications | valid | valid | [Public API docs](https://status.omnisend.com/api) |
| status.klaviyo.com | Klaviyo | Communications | valid | valid | [Public API docs](https://status.klaviyo.com/api) |
| status.digitalpigeon.com | Digital Pigeon | Communications | valid | valid | [Public API docs](https://status.digitalpigeon.com/api) |
| status.procedureflow.com | ProcedureFlow | SaaS | valid | valid | [Public API docs](https://status.procedureflow.com/api) |
| status.servicefusion.com | Service Fusion | SaaS | valid | valid | [Public API docs](https://status.servicefusion.com/api) |
| status.quickbooks.intuit.com | Intuit | SaaS | valid | valid | [Public API docs](https://status.quickbooks.intuit.com/api) |
| status.vzconnect.com | Verizon Connect | SaaS | valid | valid | [Public API docs](https://status.vzconnect.com/api) |
| status.doorloop.com | DoorLoop | SaaS | valid | valid | [Public API docs](https://status.doorloop.com/api) |
| www.harveststatus.com | Harvest | SaaS | valid | valid | [Public API docs](https://www.harveststatus.com/api) |
| status.hubspot.com | HubSpot | SaaS | valid | valid | [Public API docs](https://status.hubspot.com/api) |
| workable.statuspage.io | Workable | SaaS | valid | valid | [Public API docs](https://workable.statuspage.io/api) |
| yokoy.statuspage.io | Yokoy | SaaS | valid | valid | [Public API docs](https://yokoy.statuspage.io/api) |
| followupboss.statuspage.io | Follow Up Boss | SaaS | valid | valid | [Public API docs](https://followupboss.statuspage.io/api) |
| loyverse.statuspage.io | Loyverse | SaaS | valid | valid | [Public API docs](https://loyverse.statuspage.io/api) |
| smartlook.statuspage.io | Smartlook | SaaS | valid | valid | [Public API docs](https://smartlook.statuspage.io/api) |
| newforma.statuspage.io | Newforma | SaaS | valid | valid | [Public API docs](https://newforma.statuspage.io/api) |
| digitaled.statuspage.io | DigitalEd | SaaS | valid | valid | [Public API docs](https://digitaled.statuspage.io/api) |
| yello.statuspage.io | Yello | SaaS | valid | valid | [Public API docs](https://yello.statuspage.io/api) |
| www.shopifystatus.com | Shopify | SaaS | valid | valid | [Public API docs](https://www.shopifystatus.com/api) |
| status.squarespace.com | Squarespace | SaaS | valid | valid | [Public API docs](https://status.squarespace.com/api) |
| status.contentsquare.com | Contentsquare | SaaS | valid | valid | [Public API docs](https://status.contentsquare.com/api) |
| status.wix.com | Wix | SaaS | valid | valid | [Public API docs](https://status.wix.com/api) |
| status.hootsuite.com | Hootsuite | SaaS | valid | valid | [Public API docs](https://status.hootsuite.com/api) |
| status.contentstack.com | Contentstack | SaaS | valid | valid | [Public API docs](https://status.contentstack.com/api) |
| status.signable.co.uk | Signable | SaaS | valid | valid | [Public API docs](https://status.signable.co.uk/api) |
| status.anthology.com | Anthology | SaaS | valid | valid | [Public API docs](https://status.anthology.com/api) |
| status.paperlesspost.com | Paperless Post | SaaS | valid | valid | [Public API docs](https://status.paperlesspost.com/api) |
| status.activeprospect.com | ActiveProspect | SaaS | valid | valid | [Public API docs](https://status.activeprospect.com/api) |
| status.xero.com | Xero | SaaS | valid | valid | [Public API docs](https://status.xero.com/api) |
| status.replicon.com | Replicon | SaaS | valid | valid | [Public API docs](https://status.replicon.com/api) |
| status.iternio.com | Iternio | SaaS | valid | valid | [Public API docs](https://status.iternio.com/api) |
| status.zenduty.com | Xurrent | SaaS | valid | valid | [Public API docs](https://status.zenduty.com/api) |
| status.shippeo.com | Shippeo | SaaS | valid | valid | [Public API docs](https://status.shippeo.com/api) |
| status.freshbooks.com | FreshBooks | SaaS | valid | valid | [Public API docs](https://status.freshbooks.com/api) |
| status.dropbox.com | Dropbox | SaaS | valid | valid | [Public API docs](https://status.dropbox.com/api) |
| status.box.com | Box | SaaS | valid | valid | [Public API docs](https://status.box.com/api) |
| status.airtable.com | Airtable | SaaS | valid | valid | [Public API docs](https://status.airtable.com/api) |
| www.vimeostatus.com | Vimeo | SaaS | valid | valid | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| status.wistia.com | Wistia | SaaS | unexpected json shape | http 404 | [Atlassian examples](https://www.atlassian.com/blog/statuspage/statuspage-examples-25-status-pages-showcasing-excellent-customization-design-incident-communication) |
| nexusmods.statuspage.io | Nexus Mods | SaaS | valid | valid | [Public API docs](https://nexusmods.statuspage.io/api) |
| reddit.statuspage.io | Reddit | SaaS | valid | valid | [Public API docs](https://reddit.statuspage.io/api) |
| substack.statuspage.io | Substack | SaaS | valid | valid | [Public API docs](https://substack.statuspage.io/api) |

## Submission paragraph

On 74 public Statuspage calendars, 523/2,651 (19.7%) planned windows overlapped another window on the same page. The median calendar's overlap rate was 4.0% (2/50 and 2/50, 74 pages). Of 551 overlapping pairs, 439 (79.7%) listed only different components.
