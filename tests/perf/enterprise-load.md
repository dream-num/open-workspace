# Enterprise API load

For a simultaneous office, Chat, Live, indexing and global search drill, see the [enterprise workday](enterprise-workday.md). It has its own traffic schedule, correctness probes and recovery checks.

Run from the repository root with Node 24 after `pnpm install`. The driver uses signed-in member sessions and real workspace HTTP capabilities. The defaults are 100,000 employees, 16 concurrent clients and ten rounds per client.

```sh
pnpm modules
node tests/perf/enterprise-load.mts --seats 300 --active 100 --concurrency 4 --rounds 2 --large --rates 50 --seconds 2 --drainRate 50
node tests/perf/enterprise-load.mts --concurrency 64 --rounds 70 > closed.jsonl
node tests/perf/enterprise-load.mts --large --active 5000 --concurrency 64 --rounds 30 --rates 500,1000,2000,4000 --seconds 20 --drainRate 500 > stages.jsonl
node tests/perf/enterprise-load.mts --large --active 5000 --concurrency 64 --rounds 30 --pool 12,6 --metrics --compare --rates 1000,2000,4000 --seconds 20 > pools.jsonl
```

The driver starts two API processes on loopback with 12 database connections each by default. Both use one new PostgreSQL database from the repository test fixture. By default the fixture starts embedded PostgreSQL. For a dedicated test server, set `WORKSPACE_TEST_DATABASE_URL` to an account that can create and drop test databases. Check free space first. Allow several GB for the default profile and tens of GB for the large profile, including indexes and write-ahead logs. The fixture drops the database after the run. No production workspace or credentials are needed.

Use `--pool` to compare connection limits per process. Each trial starts a fresh pair of processes after the previous pair has exited. They share the seeded database, including the updated contacts, event records and warmed database caches. Reverse the order on a fresh run to check for order effects. Each trial begins with its own record of counts and settings.

With `--compare`, the driver warms the mixed workload and tests one, two, two and one serving nodes in that order before the fixed-rate stages. The other process stays idle during each single-node pass. Compare the combined requests divided by combined elapsed time for each topology across the forward and reverse passes. Keep the post-drain run separate.

## Data

The seed uses PostgreSQL's seeded random generator and a Box–Muller transform. Each member gets one sample n from a normal distribution with mean 10 and standard deviation 3, rounded and clamped to at least one. Counts for the same member are correlated.

| Rows per member | Default | Large |
| --- | ---: | ---: |
| Events in the requested week | n | 10 × n |
| Open tasks | n | 5 × n |
| Personal contacts | n | 5 × n |
| Responses to one shared survey | n | 10 × n |
| Sites and draft versions | 1 site, n versions | 1 site, n versions |
| Pending decisions with one run each | 1 | 5 × n |
| Working decisions owned by the member | n | n |

At 100,000 members the large profile has about 37.1 million business records, excluding supporting rows such as workflow runs. It adds 1,000 departments with one primary assignment per member. Events share a UTC time slot, responses have empty answers, drafts contain no assets and working decisions have no attachments or options. The test exercises database work, authentication, authorization and serialization. It omits page rendering, background workers, login storms and external services.

## Traffic

After warming seven read operations on both nodes, a two-client read pass diagnoses costly queries. It is too short for percentile comparisons. In the closed model each client runs the seven reads and a version-checked contact edit in rotation. Clients start at different operations and switch API nodes each round. The reads cover a calendar week, tasks, the respondent's own submissions, site metadata, personal contacts, pending workflow decisions and working decisions filtered by owner. The driver checks identifiers, counts, edit access and contact versions.

Use `--workflowsOnly` to compare with the earlier six-read mix. It omits the working decision request and keeps the workflow inbox request. Both datasets are still populated. Compare the two mixes separately since the write share changes from one in seven to one in eight requests.

With `--rates`, the driver then schedules independent arrivals at each specified rate in requests per second for `--seconds` per rate. It rotates through `--active` signed-in sessions, defaulting to the closed concurrency. A session never has two simultaneous operations. At most 128 requests can be outstanding. When a session is busy, the in-flight limit is reached or the stage deadline has passed, the driver records a dropped arrival. It continues to the next stage and exits nonzero on any error or drop. Use a large enough session pool and inspect scheduling lag and peak in-flight requests before attributing drops to the service.

After the two-node passes, both nodes race to edit the same contact version. Exactly one edit must succeed and one must return HTTP 409. With `--drainRate`, a final fixed-rate stage redirects new traffic to the first node halfway through, waits for in-flight work and closes the second node. Without it the second node closes between passes. The survivor must see the winning edit and pass a single-node closed run. The driver checks the final versions of all modified contacts.

## Interpreting JSON lines

- Closed latency includes the HTTP round trip, response parsing and validation. Open latency starts at the scheduled arrival, including client dispatch lag. Both report milliseconds for successes only. Counts distinguish unsuccessful requests from dropped arrivals.
- Open stages report the offered rate, achieved successful RPS including final in-flight completion, per-operation histograms, peak concurrency and dispatch lag. The planned drain time includes finishing outstanding work and process shutdown. It does not measure outage duration or automatic failure detection.
- The `missed` counters assign one reason per dropped arrival in priority order of capacity, busy session and deadline. Runs longer than a minute also emit cumulative progress at minute boundaries. These snapshots include in-flight work. Use the final stage record for totals.
- With `--metrics`, each API enables its loopback metrics endpoint. The driver samples the pool and event loop once per second during fixed-rate stages. Each entry in `resources` gives a node's sample count, scrape errors, peak sampled busy connections and waiting calls, and the highest sampled P99 event loop delay in milliseconds. The event loop monitor has 20 ms resolution. Brief spikes between samples can go unseen.
- Compare like-for-like datasets, hardware, traffic and topology. Short rate stages locate overload. To test sustained load, rerun an individual rate for the required interval, for example `--rates 1000 --seconds 1800`. Keep the combined stages within the 12-hour test session lifetime.
- Two processes on one machine share CPU, disk and one primary. Cluster registration and database failover simulations have separate tests in `apps/api/src/cluster.test.ts` and `platform/database/src/postgres/cluster-database.test.ts`. Multi-host scaling and production availability need independent infrastructure.

## Shared authorization and configuration reads (RT1)

Use `--pgCalls` to add `postgresCalls` to each closed stage. The counter sums driver calls in the participating API processes, including transaction control and background work during the interval. It records no SQL, arguments or results. Read the counters outside the timed loop. Divide by `overall.count` for calls per request when there are no errors. A call can carry several statements.

```sh
node --experimental-strip-types tests/perf/enterprise-load.mts --seats 10000 --active 1000 --concurrency 16 --rounds 50 --compare --pgCalls
```

On 2026-12-13 the baseline was the RT1 worktree rebased on `871170770`, before [0113](../../docs/decisions/0113-shared-authorization-inputs.md). It already included the main branch's identity and configuration changes and the RT1 live reader cache. The candidate added combined grant and setting reads to ordinary checks and lists, and batched independent configuration scope lists. Both used a local PostgreSQL primary and 12 pool slots per API. The closed workload sampled 16 sessions from 1,000 active accounts in a 10,000-person dataset. It exercised seven reads and one contact update per cycle.

The first pair ran the candidate first with temporary driver counters that also classified queries. The second ran the baseline first with the built-in counter. Each pair ran one, two, two and one serving APIs in that order in each version. Only the forward and reverse windows are included. Rates divide total successes by combined elapsed time. Each p95 is for a separate window, in run order.

| Rounds | APIs | Requests per version | Calls/request before → after | Successful requests/s before → after | p95 ms before → after |
| ---: | ---: | ---: | ---: | ---: | --- |
| 26 | 1 | 6,656 | 10.44 → 9.43 | 1,117 → 1,244 | 22.58 / 19.44 → 21.92 / 18.41 |
| 26 | 2 | 6,656 | 11.89 → 11.21 | 1,477 → 1,568 | 21.99 / 16.19 → 20.43 / 16.43 |
| 50 | 1 | 12,800 | 10.54 → 9.48 | 1,244 → 1,234 | 21.43 / 19.40 → 22.89 / 19.18 |
| 50 | 2 | 12,800 | 11.92 → 11.15 | 1,738 → 1,648 | 17.87 / 15.14 → 19.86 / 14.91 |

After serializing joined authorization reads on one transaction client, the same 50-round command ran again with the built-in counter on the final code. One API made 121,318 calls for 12,800 requests (9.48 per request) at 1,286 requests/s, with p95 of 20.18 and 18.08 ms. Two APIs made 142,609 calls for 12,800 requests (11.14 per request) at 1,725 requests/s, with p95 of 17.78 and 14.35 ms. This repeat had no simultaneous control.

In the 26-round pair the temporary counter classified calls by the first table in each query. Calls attributed to grants or resource settings fell from 5,352 to 2,737 on one API and from 6,252 to 3,118 on two APIs. Configuration calls fell from 10,510 to 7,304 and from 11,862 to 10,447 respectively. A combined statement still queries both authorization tables. These counts measure driver traffic and say nothing about rows scanned or primary CPU.

All comparison windows had zero errors. Every edit race yielded one success and one conflict. The surviving API saw the winning version. Calls per request fell in both pairs. The throughput and p95 changes varied with run order. The digest still costs primary CPU and separate API processes see less overlap. These short windows establish no latency guarantee. A Chat broadcast, a large grant set and sustained multi-host traffic require separate tests.

## Transactional revisions and session inputs (RT1)

On 2026-12-13 repeat the 50-round command above on the same development host with [0114](../../docs/decisions/0114-authorization-revisions.md), including the sign-out lookup for the default workspace and batched group and department lookups. The comparison uses the previous 50-round repeat of 0113. This is a sequential diagnostic, with no simultaneous control.

| APIs | Requests per build | Calls/request before → after | Requests/s before → after | p95 ms before → after |
| ---: | ---: | ---: | ---: | --- |
| 1 | 12,800 | 9.48 → 8.22 | 1,286 → 1,142 | 20.18 / 18.08 → 22.85 / 29.42 |
| 2 | 12,800 | 11.14 → 9.48 | 1,725 → 1,718 | 17.78 / 14.35 → 18.65 / 16.30 |

The candidate made 105,167 and 121,375 client calls respectively. There were no request errors in these windows. The concurrent edits returned 200 and 409 and the surviving API read the winner. Both topologies made fewer calls. Single-API latency rose, especially in the reverse window. The run cannot establish a general response-time improvement. See the [separate Chat measurements](chat-live.md#transactional-revisions-and-web-sessions-rt1-auth-09-adp-003-chat-031) for delivery, read marks and admission under load.
