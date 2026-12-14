# One enterprise workday

This drill covers the discuss and review stages (RT1, W7, W14, DS1, KAT-01, GLB-048). It extends the [enterprise API fixture](enterprise-load.md). It measures the impact of simultaneous work on the same organization. The [dedicated Chat drill](chat-live.md) still owns the original Chat targets.

## Installation, modules and roles

The feature manifests in this checkout define seven core installation features (identity, organization, authorization, localization, region, admin and drive) and 22 optional ones. The generator builds the installed contributions. A deployment may limit which installed server modules it starts with `WORKSPACE_MODULES`. Organizations can disable supported modules. These decisions happen at different boundaries. Removing a feature may require removing dependents, regenerating the lists and rebuilding. The repository still installs shared dependencies together.

Chat, Knowledge, Office and Approvals are optional. Forms requires Office and Drive. Meet requires RTC. Knowledge discovers participating sources through the platform. It does not require every producer to be installed. A native ranker, external search backend and dedicated search role are separate deployment choices. Role selection changes the work a process accepts. It does not give different processes conflicting versions of the organization's access rules.

## Event flow and failure boundaries

```mermaid
flowchart LR
    C[Caller] --> A[API and Authorization] --> M[Owning module]
    M --> T[Data and outbox transaction]
    T -->|Commit| ACK[Send acknowledgement]
    T -->|Committed event| B[Memory or Redis bus]
    B --> L[Live routing] --> V[Final visibility check] --> S[Socket]
    T --> W[Worker dispatch] --> D[Delivery per subscriber]
    D -->|Knowledge enabled| I[Index task] --> R[Ranked candidates]
    D --> O[Other installed subscribers]
    R --> P[Current source rights and revision] --> Q[Search response]
```

1. The API authenticates the caller. The owning module authorizes the change and persists it, with durable events in the transactional outbox. Measure the send acknowledgement separately from recipient activity.
2. The Live hub receives committed changes locally or over the cluster bus. Routing narrows candidates. Identity, subscriptions and current visibility still govern release. A reconnect can resume from the outbox.
3. The worker dispatches matching outbox events to installed subscribers. A delivery is keyed by event and subscriber. Knowledge enqueues an interactive resource update with the event and resource key. A full target queue leaves the opted-in, idempotent handoff waiting. Initial backfill pages use batch priority. Observe undelivered events, waiting deliveries and index jobs independently.
4. Search ranks candidates. The original module checks current rights and revisions before a result leaves the server. Authorization and freshness have separate checks. A slow index may hide a new message. A revoked grant must stop revealing it immediately.

Keep single-server delivery in process. Use the existing PostgreSQL task and event stores plus the configured bus in a cluster. Neither the in-memory bus nor Redis replaces durable task records. Dedicated workers and search replicas can be sized separately. A shared database, queue limits and per-organization concurrency can still constrain the whole installation.

## Running the drill

Use Node 24 and the same isolated PostgreSQL fixture as the parent drill. Allow several GB for tables and extra space for WAL. Use a dedicated Redis test instance for the two-API run. Neither a production database nor a real user login is needed.

```sh
pnpm modules
node tests/perf/enterprise-load.mts --workday --seats 300 --active 100 --seconds 4 --baseRate 12 --searchRate 2 --rates 5 --metrics
node tests/perf/enterprise-load.mts --workday --seats 100000 --active 10000 --pool 24 --seconds 30 --baseRate 48 --searchRate 8 --rates 30,60,100,200
```

Repeat the last command with `ENTERPRISE_TEST_REDIS` set in the environment and `--pool 12`. This starts two local APIs sharing Redis with one embedded worker on the first API. The single API uses the memory bus and embeds its worker. Keep the total database pool at 24 for this comparison. These are colocated processes. They do not measure independent machines, network partitions or node loss. Use `--rates 5,10,20` on a fresh fixture for lower loads and `--profile challenge --rates 200` for the heavier Chat room mix. The latter reuses the traffic distribution, with the office workload and one recipient read per message. Keep its numbers separate from the dedicated Chat test.

## Population and traffic

- 100,000 employees, 1,000 directory departments and 10,000 active employee sockets plus one observer outside the tested rooms. The remaining employees have data without a Live session. The test uses existing sessions and excludes an identity-provider login storm.
- Each of calendar events, tasks, personal contacts, survey responses, site versions and working decisions has 1,000,108 rows. There are 100,002 file entries, 100,000 workflow runs with pending decisions and 100,000 sites. The profile excludes large attachments, interactive editing, media and external providers.
- 100,000 direct conversations, 10,000 teams of ten, 200 spaces of 500 and one 10,000-person space. There are 410,000 memberships. Historical Chat messages start empty. The office mix uses approximately 90% direct, 8% team and 2% department sends, replacing one slot at the start and every 60 seconds with a company post.
- 200,000 seeded passages reference private calendar events and tasks. Each term occurs across up to 32 employees. Four queries in five must return just the caller's two originals. The fifth uses another cohort's term and must return nothing. The benchmark calls the global `knowledge.search` capability with database keyword ranking. It does not test embeddings, external search or the local native ranker.
- Each stage schedules independent streams against elapsed time. The base stream rotates through the calendar, tasks, forms, sites, contacts (including edits), automation inbox, working decisions, Drive search, conversation list and department members. Next add global search, then one mixed stage per Chat rate. Each message causes a real recipient to open the conversation and mark it read. Finally the base stream continues alone during recovery.

## Reading the result

Inspect startup and connection time separately. The warm company post must reach every expected socket. In each stage, compare offered sends with `sent`, `cutoff.ack` and `ack`. Compare planned deliveries with expected deliveries for actual sends, receipts at cutoff and receipts after drain. A missing scheduled slot is a failed load target even when every admitted message arrived. The driver caps outstanding HTTP work at 128 at admission, sends at 32 and incomplete broadcasts at 96. The report separates deadline, capacity and conflicting edit skips. A cap limits observed throughput. It is not a server error.

Latencies run from scheduled arrival, including driver lag. Push percentiles weight each recipient equally. `ordinary` includes conversation lists, excludes message operations, read marks and global search. `calls` counts PostgreSQL driver calls in the API processes including worker and drain. It excludes the separate queue sampler. CPU is average process cores over the window. RSS is measured at cutoff and the process high-water mark accumulates across stages. Neither includes the load generator, database or Redis.

Inspect `queues` and the final search probe. The latest admitted message must appear for its reader and stay hidden from the observer. The probe reports elapsed time to the check, not a measured indexing latency. A missed operation, error, failed task, incorrect audience, missing receipt or failed search probe fails the drill. A rising backlog still requires investigation even if those checks pass. Run a steady plateau long enough to verify that each queue drains before making any capacity claim.

## Local evidence on 2026-12-14

This is a development measurement on one Windows computer with PostgreSQL 15 and Redis in local WSL containers. The driver, database and API processes share the machine. The 30-second ramps started from independently seeded fixtures with an empty task queue. The index was backfilling while the tests ran. Both used 48 ordinary requests/s and eight global keyword searches/s. The sender limit was 32. CPU and memory cover the API processes including one embedded worker. Compare the same stage across rows. This is one run in each configuration.

### Isolating search cost

The original API timed out twice when the search readiness probe enumerated complete Decisions rows. All timing comparisons start after fixing discovery, using the ID cursor. The following exploratory 12-second passes reused the index and task backlog. They show where to investigate, with no statistical confidence interval.

| Single API change | Drive p95, office only | Global p95, office plus search | Global p95 at 30 posts/s | Posts sent of 360 | Push p95 at 30 posts/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Startup fix only | 602 ms | 5,526 ms | 9,839 ms | 286 | 2,029 ms |
| Also narrow the Drive catalog | 54 ms | 901 ms | 2,183 ms | 360 | 248 ms |
| Also batch calendar and task candidates | 59 ms | 223 ms | 503 ms | 360 | 357 ms |

An isolated warm global keyword request with the worker off fell from 238 to 55 driver calls. It returned the same two visible originals among 64 candidates. The extra reduction in search cost did not consistently reduce push latency. Whole-stage database counts can increase when more requests reach the API.

### Mixed load after queue isolation

Latency columns are p95 in milliseconds. The acknowledgement rate counts only responses inside the 30-second window. Admitted posts and delivery totals include drain. The first API in the two-API row also runs the worker.

| APIs | Target/s | Sent / offered | ACK/s | Send | Push | Office | Global | PG calls | CPU cores | RSS MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 30 | 900 / 900 | 29.7 | 398 | 235 | 203 | 545 | 103,597 | 1.01 | 2,008 |
| 2 | 30 | 890 / 900 | 29.6 | 386 | 205 | 270 | 642 | 143,418 | 1.67 | 3,443 |
| 1 | 60 | 1,656 / 1,800 | 54.4 | 688 | 597 | 368 | 1,038 | 89,135 | 1.04 | 1,996 |
| 2 | 60 | 1,737 / 1,800 | 57.6 | 539 | 475 | 335 | 778 | 158,918 | 1.94 | 3,515 |
| 1 | 100 | 2,135 / 3,000 | 70.1 | 680 | 528 | 357 | 1,064 | 90,579 | 1.05 | 1,985 |
| 2 | 100 | 2,422 / 3,000 | 80.0 | 708 | 490 | 308 | 1,139 | 146,700 | 2.03 | 3,529 |
| 1 | 200 | 2,175 / 6,000 | 71.4 | 662 | 558 | 510 | 1,257 | 89,902 | 1.04 | 1,982 |
| 2 | 200 | 2,317 / 6,000 | 76.2 | 713 | 526 | 327 | 1,114 | 131,230 | 2.03 | 3,501 |

At 200 posts/s the projected audience was 85,100 deliveries. All 37,636 and 38,924 deliveries for admitted sends arrived by drain. The single API missed 37 ordinary requests at the admission cap. Both completed all 240 global searches. Neither topology saw an unexpected recipient, duplicate, reset or disconnect. The two-API run gained 6.6% in window acknowledgements at a cost of 46% more PostgreSQL calls. This is a failed load target.

### Lower rates and heavier fan-out

The 300-seat CLI smoke test with metrics, 100 online employees, 12 office requests/s, two searches/s and five posts/s passed. All 154 expected deliveries for the 20 mixed-stage sends arrived. At the recovery check 4.28 seconds after the last scheduled send, the reader found that message and the observer saw nothing. This is the positive control for the same check under load.

A single API on a clean copy of the original 100,000-person fixture ran a separate 20-second ramp. It admitted every office, global search and Chat slot. The index queue includes initial backfill. No probe measured the age of individual entries in the queue.

| Target/s | Sent | Confirmed at cutoff | Send p95 | Push p95 | Global p95 | Queued index jobs | Undispatched events |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 100 | 100 | 270 ms | 355 ms | 371 ms | 134 | 1 |
| 10 | 200 | 200 | 250 ms | 164 ms | 298 ms | 275 | 5 |
| 20 | 400 | 398 | 406 ms | 212 ms | 527 ms | 515 | 526 |

After 20 seconds of recovery only one outbox event remained, yet 510 index jobs were queued and the last post was absent from global search. The canary runs once after the final stage. This does not establish an indexing latency at 5 or 10 posts/s.

Reusing that database with a fresh single API and the challenge room distribution, the 12-second 200/s stage planned 358,080 recipients across 2,400 sends. The driver admitted 656 sends and confirmed 625 in the window (52.1/s). All 112,808 expected receipts for admitted posts arrived by drain. Send, push, opening the message and completing the read mark took 920, 1,272, 1,657 and 1,913 ms respectively at p95 from the scheduled start. This is a separate high fan-out case.

### Recovery and next decisions

A preliminary 30-second ramp with an inherited backlog grew from 51 to 414 failed event deliveries. All 414 recorded the organization limit for `knowledge.index`. Sampling PostgreSQL advisory locks every 150 ms during that trial found 1,664 waiting connections across 1,540 samples, all on the shared tasks store. After queue isolation, the single API recorded 486 waits in 1,518 samples on the individual task queues. Different initial backlogs preclude attributing that difference entirely to the lock change.

Both fresh ramps ended without a terminal failure in the sampled queues. After 30 seconds of continued office traffic, the single API still had 16,619 undispatched events at shutdown and the pair had 13,830 at the end of recovery. This includes notifications and read marks. The counts for message creation alone were 4,448 and 3,379 respectively. Both index queues held 1,000 waiting resources. The recipient could not find the last post after about 31 seconds. The observer saw no result. These runs fail freshness even though ordinary p95 recovered to 127 and 92 ms.

Prioritize batch admission from the outbox with one quota check per queue and replay-safe keys per event and subscriber. Measure the oldest pending event, dispatch rate and index completion rate independently. Preserve every event carrying distinct facts, current permissions, queue fairness and crash recovery. Exercise a second worker with the same API and database budgets before adding API nodes. Measure steady plateaus and recovery on independent machines before declaring a supported rate.

## Physical placement and recovery drill

The exported `workdayTrial` accepts a primary process factory. For a physical comparison put that process, its worker, PostgreSQL and the cluster broker on host A. Host B runs the HTTP and WebSocket driver. Keep the primary alone with 24 application connections and an in-memory bus for the control. Then give each API 12 connections, add the second API on B and use Redis. Repeat with `secondWorker` enabled. Use the host control channel only for startup, resources and shutdown. Use direct LAN connections for application traffic. Restore a new clone of the same seed before each run. The second API shares hardware with the driver, so report this placement explicitly.

Compare admissions within the measurement window and again after draining. Sample outstanding work, its oldest age, completed index tasks and dispatched events after each phase. Compute differences between consecutive observations for completion rates. Report search visibility of the latest acknowledged post independently of transport completion. A fresh index requires both a positive result for the recipient and no result for an unrelated observer.

A separate Redis Streams probe on the LAN submitted 40 batches of 100 synthetic identifiers. Median batch timings were 5.19 ms for enqueue, 3.88 ms for group read and 2.50 ms for acknowledgement. A replacement consumer reclaimed all 100 deliberately unacknowledged entries. This measures transport alone. The PostgreSQL commit, replay keys and authorization checks would still be required. No end-to-end gain has been demonstrated, so no additional queue service is installed.
