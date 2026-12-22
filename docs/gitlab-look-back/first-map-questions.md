# Facts the owner has to confirm: GitLab.com map, first draft

No file says how many members of anything must stay up, so the map has no such number. Until someone answers, Last Path assumes that one member of each group is enough. **For the 11 read replicas and the 9 CI database nodes that is probably too low, and Last Path could stay quiet when it should warn. Answer those two first.**

File names are inside `runbooks/` or `changes/`.

## Groups: the members are known, the number is not

| Name in the map | Question for the owner | Where I looked |
|---|---|---|
| Main database: read replicas (`g-db-main-read`) | At your busiest hour, how many of the 11 read replicas must stay up? | `changes/23381.md`. It keeps at least 7 untouched in every phase, but that is how the work was planned, not a stated need. |
| CI database (`g-db-ci`) | How many of the 9 nodes must stay up, and which of them can become the writer? | `changes/23583.md` |
| Main database: nodes that can be the writer (`g-db-main-write`) | Is one of the nodes 01, 03, 04 and 05 enough to keep writes working? | `changes/23381.md` |
| Security database (`g-db-sec`) | How many of the nodes 101, 103 and 104 must stay up? | `changes/23457.md`, `changes/23583.md` |
| Registry database (`g-db-registry`) | How many of the nodes 101, 103 and 104 must stay up? | `changes/23456.md`, `changes/23583.md` |

## Whole parts: the members are not known either

Each one is a single item in the map, so Last Path treats any work on it as if the whole part went down. Send the list of members with the answer and it becomes a group.

| Name in the map | Question for the owner | Where I looked |
|---|---|---|
| Gitaly repository storage (`gitaly`) | Which servers store the repositories, and does any of them have a second copy? | `gitaly.jsonnet`. It says each node is a single point of failure for part of the repositories, so without second copies every node must stay up. |
| Kubernetes clusters (`kube`) | Which clusters run each service, and how many of them must stay up? | `kube.jsonnet` and `provisioning` in each service file |
| Consul (`consul`) | How many Consul servers are there, and how many must stay up? | `consul.jsonnet` |
| Main database connection pooler (`pgbouncer`) | How many pooler servers does the main database have, and how many must stay up? | `pgbouncer.jsonnet` |
| CI database connection pooler (`pgbouncer-ci`) | How many pooler servers does the CI database have, and how many must stay up? | `pgbouncer-ci.jsonnet` |
| Security database connection pooler (`pgbouncer-sec`) | How many pooler servers does the security database have, and how many must stay up? | `pgbouncer-sec.jsonnet` |
| Registry database connection pooler (`pgbouncer-registry`) | How many pooler servers does the registry database have, and how many must stay up? | `pgbouncer-registry.jsonnet` |
| Persistent Redis (`redis`) | How many servers does it have, and how many must stay up? | `redis.jsonnet` |
| Redis Sidekiq (`redis-sidekiq`) | How many servers does each of its shards have, and how many must stay up per shard? | `redis-sidekiq.jsonnet`. It names three shards and no servers. |
| Redis Pub/Sub (`redis-pubsub`) | How many copies does it run, and how many must stay up? | `redis-pubsub.jsonnet` |
| Redis ActionCable (`redis-actioncable`) | How many servers does it have, and how many must stay up? | `redis-actioncable.jsonnet` |
| Redis Cluster Cache (`redis-cluster-cache`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-cache.jsonnet` |
| Redis Cluster Chat Cache (`redis-cluster-chat-cache`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-chat-cache.jsonnet` |
| Redis Cluster Database Loadbalancing (`redis-cluster-database-lb`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-database-lb.jsonnet` |
| Redis Cluster Feature Flag (`redis-cluster-feature-flag`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-feature-flag.jsonnet` |
| Redis Cluster Queues Meta (`redis-cluster-queues-meta`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-queues-meta.jsonnet` |
| Redis Cluster RateLimiting (`redis-cluster-ratelimiting`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-ratelimiting.jsonnet` |
| Redis Cluster Registry (`redis-cluster-registry`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-registry.jsonnet` |
| Redis Cluster Repo Cache (`redis-cluster-repo-cache`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-repo-cache.jsonnet` |
| Redis Cluster Sessions (`redis-cluster-sessions`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-sessions.jsonnet` |
| Redis Cluster SharedState (`redis-cluster-shared-state`) | How many shards and servers does it have, and how many must stay up per shard? | `redis-cluster-shared-state.jsonnet` |
| Memorystore Redis TraceChunks (`memorystore-redis-tracechunks`) | Does this Google-managed Redis have a second copy that takes over? | `memorystore-redis-tracechunks.jsonnet` |
| Memorystore Redis Concurrency Limit (`memorystore-redis-concurrency-limit`) | Does this Google-managed Redis have a second copy that takes over? | `memorystore-redis-concurrency-limit.jsonnet` |
| Memorystore Redis Sidekiq Quarantine (`memorystore-redis-sk-quarantine`) | Does this Google-managed Redis have a second copy that takes over? | `memorystore-redis-sk-quarantine.jsonnet` |
| Google Cloud Storage (`google-cloud-storage`) | Which buckets does each service use, and can it work without any of them? | `google-cloud-storage.jsonnet` |
| Global Search on Elasticsearch (`search`) | How many search nodes are there, and how many must stay up? | `search.jsonnet` |
| Exact code search (`zoekt`) | How many Zoekt nodes are there, and how many must stay up? | `zoekt.jsonnet` |
| ClickHouse Cloud (`clickhouse`) | How many ClickHouse instances does the web service use, and how many must stay up? | `clickhouse-cloud.jsonnet` |
| External Pipeline Validation Service (`ext-pvs`) | How many copies or regions does it run in, and how many must stay up? | `ext-pvs.jsonnet` |
| Cloudflare (`cloudflare`) | Is there a way in for users if Cloudflare is down? | `cloudflare.jsonnet` |
| HAProxy main-http (`haproxy-main-http`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| HAProxy main-ssh (`haproxy-main-ssh`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| HAProxy main-kas (`haproxy-main-kas`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| HAProxy registry (`haproxy-registry`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| HAProxy pages (`haproxy-pages`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| HAProxy ci (`haproxy-ci`) | How many copies run at the busiest hour, and how many must stay up? | `haproxy.jsonnet` |
| Registry CDN load balancer (`gprd-registry-cdn`) | Can people still pull images if this load balancer is down? | `registry.jsonnet` |
| Web pods (`deploy-web`) | How many copies run at the busiest hour, and how many must stay up? | `web.jsonnet` |
| API pods (`deploy-api`) | How many copies run at the busiest hour, and how many must stay up? | `api.jsonnet` |
| Internal API pods (`deploy-internal-api`) | How many copies run at the busiest hour, and how many must stay up? | `internal-api.jsonnet` |
| Git over HTTPS pods (`deploy-git-https`) | How many copies run at the busiest hour, and how many must stay up? | `git.jsonnet` |
| Git over SSH pods (`deploy-gitlab-shell`) | How many copies run at the busiest hour, and how many must stay up? | `git.jsonnet` |
| Registry pods (`deploy-registry`) | How many copies run at the busiest hour, and how many must stay up? | `registry.jsonnet`, `service-archetypes/registry-archetype.libsonnet` |
| Sidekiq pods (`deploy-sidekiq`) | Which Sidekiq shards must keep running, and with how many copies each? | `sidekiq.jsonnet`. It has one Deployment per shard; the full list of shards is in a file I do not have. |
| Pages pods (`deploy-web-pages`) | How many copies run at the busiest hour, and how many must stay up? | `web-pages.jsonnet` |
| Websockets pods (`deploy-websockets`) | How many copies run at the busiest hour, and how many must stay up? | `websockets.jsonnet` |
| KAS pods (`deploy-kas`) | How many copies run at the busiest hour, and how many must stay up? | `kas.jsonnet` |
| CI runner managers (`ci-runner-managers`) | Which groups of runner managers must keep running, and with how many managers each? | `ci-runners.jsonnet` |

## Links I read between the lines

The files point to these but do not say them outright. Correct any that are wrong.

1. **Who uses the security database?** No file names the services. I linked it only to Sidekiq, because its pooler carries the same tag as the poolers Sidekiq uses. If web and the API need it too, add them: today the map would not show them as affected.
2. **Which services stop, and which only lose a feature?** The files list ClickHouse, search, exact code search and the caches next to the main database, with no difference between them. The map treats all of them as essential, so it will call some partial losses an outage.
3. **Does Git over HTTPS need the CI database?** The files name web, the API and websockets as its users, and Git has the same tag. I left it out of Git.
4. **What else does the registry need from the API?** A service cannot depend on another service in this map. For the registry, Pages, KAS and the CI runners I added the API pods and the main database, its pooler and Consul. I did not add the API's caches or its search.
5. **Which HAProxy serves web, API, Git and websockets?** Their files only say "main-". I matched main-http, main-ssh and main-kas by name.
6. **Do the backup copies of the CI, security and registry databases take read traffic?** The files say "no traffic" only for the main database. I assumed the same for the other three.
7. **Is "Redis Registry Cache" still in use?** The catalog lists it for the registry. The registry's own file lists Redis Cluster Registry instead, which has a cache in it. I used the second one.

## The one warning from the check

"6 items are not used by any service" is expected. They are the database backup copies: main 02 and 102, CI 01 and 20, security 102 and registry 102. No service needs them to work. They stay on the map so that a change that names them is recognized.

## Left out on purpose

- **HTTP router and Cloud NAT** (`http-router.jsonnet`, `nat.jsonnet`): both are part of the network path, but no file says which services use them. Tell us which ones do and they go in.
- **HAProxy main-internal-http and main-internal-kas**: no file says which service goes through them.
- **The 8 disaster recovery databases** in `changes/23583.md`: it says they have no user traffic. Work on them will show as unknown items.
- **`patroni-ci-v18-105` and the three `postgres-main-v17-pitr` servers**: `changes/23583.md` lists them apart from the clusters in use.
- **Other services people may use**: incoming email, AI-Assisted, Duo Agent Platform and CustomersDot. They can be added next.
- **Users and cost per hour**: no file gives them, so the map shows no money at risk.
