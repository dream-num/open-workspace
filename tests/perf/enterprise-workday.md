# One enterprise workday

This drill covers the discuss and review stages (RT1, W7, W14, DS1, KAT-01, GLB-048). It extends the [enterprise API fixture](enterprise-load.md). It measures the impact of simultaneous work on the same organization. The [dedicated Chat drill](chat-live.md) still owns the original Chat targets.

## Comparing dispatch, indexing and distribution

- Pair `--rates 20,50,200,20` with `--rateSeconds 60,60,10,30` to test a burst followed by lower demand. Use one positive duration per rate and omit `--soakSeconds`. The driver drains outstanding client work between stages and keeps the same sockets and worker queues. Compare the cutoff counts with the scheduled load before reading drained latencies.
- `rejected` counts sends refused explicitly before admission. These still fail acceptance. They have no delivery obligation. `unconfirmed` counts sends with an unknown result, which remain in the delivery checks. A late acknowledgement never raises the cutoff count. Use operation errors and misses to account for other calls.
- The strict driver probes a quiet socket after 5–7 seconds. A matching reply or other inbound frame within four seconds keeps the socket live. Both post-handshake `socketErrors` and `probeTimeouts` fail the run, even when no close arrived. Browser reconnection and replay are tested separately.
- Set `WORKSPACE_TEST_LIVE_NATIVE` to an absolute path to the optional `ows-live` Node-API artifact built with `native-bench` for the host. Compare `nativeSelections` per process with the same run without the setting. Only a successful native candidate lookup increments this counter. The normal installation and the final device checks stay the same.

To compare the [experimental Live transport](../../docs/decisions/0119-native-live-transport.md), run the same command again with `CHAT_LOAD_NATIVE` set to the absolute path of the release example built with `cargo build --locked --release --manifest-path engines/Cargo.toml --example live_gateway`. HTTP placement stays unchanged. Each API uses its own loopback gateway for WebSockets. Worker-only processes do not start a listener. The usual CPU and memory fields cover Node processes. Sample the reported `nativeLivePids` separately between `stopWall - stageMs` and `stopWall` (Unix milliseconds) and include them in the comparison. Check actual recipient counts, missed sends and disconnects before comparing latencies.

- Use `--sendLimit 32` for prior results or choose a bounded window up to 512. The report separates scheduled, admitted, completed before the deadline and drained work. Divide `cutoff.ack` by the duration, never the drained count. A larger window may trade missed arrivals for delay. `sampledLateMs` describes a late observation of queue depth. The three completion counters use the scheduled deadline.
- Compare `--searchMode off`, `idle` and `on` in fresh clones. The first omits Knowledge, the second indexes without the regular query stream and the third adds that stream. Drive's own search remains. `--searchEngine database` is the benchmark default. `tantivy` requests the local native engine, which can fall back while catching up. Use `--warmSearchSeconds 300` to poll each API before arrivals. If the wait expires, the report records `current: false` and proceeds as a catch-up trial. Check the actual search path before attributing a change to Rust.
- `--visibilitySeconds 25` allows additional checks of the last message after recovery. This measures time to observation including recovery. For a separate run with search on, `--probeEvery 2` probes one acknowledged post every two seconds at most, from its scheduled send time. It polls every 500 ms for up to 15 seconds and checks an unrelated employee after a hit. Only one probe runs at a time. Report timeouts and skipped probes alongside the successful sample count and p95. These probes add traffic.
- `groupsByNode` attributes each application driver call to one coarse group, including transaction control. A compound statement belongs to its first recognized group. The counters contain no parameter values or SQL. Report calls per successful post as a **whole workload** ratio alongside the absolute counts and the remaining work. A smaller ratio with a growing queue does not establish lower cost.
- To isolate the write tier, `--liveApi 0` holds all Live sessions on the first API while the gateway continues distributing writes. Omit it to spread sockets across APIs. A physical driver can supply a separate worker or secondary API factory to `workdayTrial`. Keep the database connection budget fixed and distinguish a remote worker from a second writer. Record whether tunnels, storage substitutes, external inference and media traffic were involved.

### Gateway and Live placement on 2026-12-15

Repeat the admission drill below on fresh copies of the same enterprise fixture. The control uses production sources from `a4ba72dde`. Keep the 24 application connections, database keyword search and the six suite operations per second. The database, driver and HTTP gateway share the first host. Remote traffic crosses SSH tunnels. The separate Live tunnel multiplexes the remote sockets. The driver connects WebSockets directly to the selected API so it can control placement. Check gateway balancing and failover independently with the gateway tests.

Keep Live on the first host (pinned) or split the 10,001 connections into 5,001 and 5,000, including one outside observer. Both two-host configurations have two conversation writers and a shared Redis bus. The single host uses the built-in bus. Keep every final visibility check. Use 200 scheduled posts/s for 60 seconds and a 256-send window. Each acknowledged post should lead to a list and a read mark. A refusal means an explicit response before execution. Record other missing responses separately. Count acknowledgements by the deadline, successful latencies from scheduled arrival, process RSS at the deadline and all driver calls through drain. The CPU column covers the APIs and embedded worker.

The first queue shared one waiting budget across all routes. The reserved queue limited each route's share. The wider version allowed other operations to overlap a write, a read and a mark while keeping the route and waiting limits. The final version also used occupancy for unpinned requests across multiple APIs.

| APIs / Live | Confirmed/s | Issued / refused / unknown | Send / push p95 (ms) | Read / marked | Search errors | Calls per ack | API cores / MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 / prior | 69.55 | 12000 / 7779 / 0 | 1037 / 1279 | 4157 / 4142 | 24 | 39.80 | 0.88 / 1576 |
| 2 / prior, pinned | 86.27 | 12000 / 6776 / 0 | 1372 / 1305 | 5207 / 5191 | 0 | 52.97 | 1.55 / 2493 |
| 2 / prior, split | 70.98 | 12000 / 7693 / 0 | 2222 / 2018 | 4205 / 4138 | 0 | 64.72 | 1.62 / 3003 |
| 1 / first queue | 131.53 | 12000 / 4020 / 0 | 1038 / 1332 | 6000 / 5699 | 70 | 25.29 | 1.04 / 1993 |
| 2 / first queue, pinned | 105.80 | 12000 / 5600 / 0 | 1639 / 1507 | 4544 / 3643 | 117 | 40.96 | 1.51 / 2951 |
| 2 / first queue, split | 99.13 | 11845 / 5813 / 9 | 1937 / 1802 | 4091 / 3265 | 146 | 53.83 | 1.57 / 3218 |
| 1 / reserved queue | 133.82 | 12000 / 3880 / 0 | 892 / 989 | 6479 / 6220 | 51 | 25.87 | 1.04 / 2037 |
| 1 / final | 111.05 | 12000 / 5246 / 0 | 1180 / 1380 | 6699 / 6658 | 5 | 29.79 | 1.03 / 1922 |
| 2 / wider, pinned | 96.20 | 12000 / 6148 / 0 | 2159 / 2081 | 4643 / 4560 | 14 | 48.49 | 1.48 / 2249 |
| 2 / wider, split | 90.38 | 12000 / 6512 / 0 | 2669 / 2537 | 3830 / 3662 | 42 | 45.81 | 1.43 / 3370 |
| 2 / final, pinned | 82.07 | 11999 / 6994 / 0 | 1929 / 1940 | 4945 / 4889 | 4 | 50.27 | 1.43 / 2251 |
| 2 / final, split | 88.20 | 12000 / 6616 / 0 | 2126 / 1948 | 5300 / 5212 | 7 | 53.29 | 1.48 / 2721 |

The final split hosts confirmed 7.5% more per second than the final pinned hosts. Both trailed one API. The pinned result regressed from 86.27/s to 82.07/s and its push p95 rose from 1305 to 1940 ms. The single API's push p95 rose from 1279 to 1380 ms. After drain the single, pinned and split trials confirmed 6754, 5005 and 5384 sends. All 103474, 77924 and 76600 expected Live deliveries arrived, with no duplicate, wrong recipient or socket reset observed. The slower read and mark paths still lost requests. A successful Live delivery does not establish that a later read succeeded.

On the split hosts, using occupancy instead of round robin for unpinned work reduced list failures from 1658 to 84 and global search errors from 42 to seven. Confirmations fell from 90.38/s to 88.20/s. Compare this with the prior split run at 70.98/s. Counting sends and read marks through the entire trial, the gateway forwarded 10598 requests compared with 26903 before the changes. Database calls during the mixed stage increased from 278770 to 286893 while calls per final acknowledgement dropped from 64.72 to 53.29. Lower work per acknowledgement did not eliminate the second host's overhead. The split trial had 4248 pending event tasks and 998 index tasks after drain. The single host left 15514 undispatched events. Both missed the first recovery search for the latest message.

The first shared queue on two Live hosts had nine unresolved sends and 90070 of 90586 expected deliveries at the 30-second drain cutoff. A separate two-host trial with reserved waiting space failed during the handshake ramp and produced no mixed samples. On one API that reservation admitted 8120 posts but only 6479 list calls succeeded. Allowing more independent routes to overlap brought successful lists to 6699 of 6754 and reduced search errors from 51 to five. Prioritize successful reads over a larger acknowledgement count.

Repeat with the 32-send window and 20, 50, 200 and 20 posts/s for 60, 60, 10 and 30 seconds respectively. Compare scheduled arrivals against 1200, 3000, 2000 and 600 for each row group.

| APIs | Offered/s | Issued / refused | Confirmed/s | Send / push p95 (ms) | Read / marked | Pending outbox / events / index |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 20 | 1200 / 0 | 19.95 | 234 / 169 | 1200 / 1200 | 5 / 6 / 134 |
| 1 | 50 | 2997 / 0 | 49.80 | 394 / 315 | 2997 / 2997 | 78 / 1915 / 994 |
| 1 | 200 | 880 / 0 | 84.80 | 499 / 365 | 880 / 880 | 1573 / 2414 / 986 |
| 1 | 20 | 600 / 0 | 19.90 | 310 / 194 | 600 / 600 | 4 / 3010 / 1000 |
| 2 / split | 20 | 1200 / 0 | 19.90 | 492 / 336 | 1200 / 1200 | 0 / 4 / 135 |
| 2 / split | 50 | 2996 / 0 | 49.73 | 673 / 539 | 2996 / 2996 | 2 / 1510 / 999 |
| 2 / split | 200 | 506 / 0 | 47.40 | 1374 / 1290 | 506 / 506 | 1 / 1871 / 1000 |
| 2 / split | 20 | 600 / 0 | 19.83 | 631 / 459 | 600 / 600 | 1 / 2170 / 1000 |

All issued sends in these two ramps were confirmed, delivered to the expected audience and read and marked once by the selected reader. At 50/s, the single and split drivers skipped three and four scheduled sends. At 200/s, 1120 and 1494 were never issued. The office schedule also skipped operations when an editor was still busy. The absence of refusals in these ramps does not establish capacity.

At 50/s, the two hosts used 292785 calls through drain against 215195 for one. Configuration added 18065 calls, transaction control 11541 and tasks 10342. Forms submission p99 reached 16695 ms on two hosts. Allow for the longer drain of 11421 ms against 259 ms on one. The final message became searchable after 10670 and 16223 ms from scheduled arrival, with zero matches for the outsider. The recovery snapshots still showed 2101 and 1696 event tasks and 801 and 999 index tasks, respectively. The recovery check is a single message probe.

These are individual observations on shared hardware. The physical comparison isolates neither the network nor PostgreSQL. No configuration met the 200/s delivery, read, backlog and recovery gates together. A 30-minute run at that rate remains unqualified.

### Admission and projection checks on 2026-12-15

The [commit and delivery experiment](../../docs/decisions/0118-chat-burst-admission-and-commit.md) used fresh copies of the 100,000-person fixture with 10,000 connected members, one observer and database search. Use the office mix, 48 ordinary operations/s, eight searches/s, six suite activities/s and no external agent. The single API had 24 connections. The two physical hosts had 12 each, two conversation writers, Live and the embedded worker on the first, Forms on the second and shared PostgreSQL, object storage and Redis. Remote traffic used SSH tunnels. The driver shared the first host. The control used production sources from `1552dea16`.

Run 20, 50, 200 and 20 scheduled posts/s for 60, 60, 10 and 30 seconds with a 32-send window. Compare the quieter runs below. Counts exclude acknowledgements after the scheduled end. Latencies are milliseconds from scheduled arrival, including completions during drain. Driver calls include every workload through drain.

| APIs | Scheduled/s | Confirmed/s before → after | Send p95 before → after | Push p95 before → after | Calls per final acknowledgement before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 50 | 49.48 → 49.53 | 533 → 468 | 672 → 370 | 71.94 → 73.23 |
| 2 | 50 | 47.85 → 49.20 | 1147 → 757 | 761 → 548 | 111.71 → 92.32 |
| 1 | 200 | 77.90 → 75.20 | 537 → 603 | 780 → 460 | 43.42 → 43.34 |
| 2 | 200 | 48.50 → 54.40 | 1277 → 1036 | 1119 → 1149 | 94.58 → 77.05 |

At 50/s, queued event tasks fell from 2682 to 1969 on one API and rose from 1342 to 1925 on two. The two-host push p95 at 20/s also rose from 353 to 542 ms. The burst started only 781 and 576 of 2000 sends on one and two optimized APIs. The completed pushes alone cannot establish capacity.

In the separate 60-second 200/s trial with a 256-send window, every rejected send remained an error. The numbers below are one run per placement. Native means the optional local candidate selector. Each arm ran the same final session and permission checks. The accepted message mix and device fan-out varied.

| APIs | Selector | Confirmed/s | Issued / rejected | Send p95 | Push p95 | Deliveries received / expected for admitted sends | API cores | RSS MiB | Calls per final acknowledgement |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | JS | 81.88 | 12000 / 7041 | 787 | 1375 | 63984 / 63984 | 1.03 | 2146 | 37.97 |
| 1 | Native | 70.20 | 12000 / 7742 | 922 | 2916 | 72030 / 72030 | 1.02 | 2095 | 42.85 |
| 2 | JS | 61.55 | 12000 / 8259 | 1606 | 2200 | 57648 / 57648 | 1.55 | 2449 | 63.43 |
| 2 | Native | 66.28 | 11582 / 7556 | 2214 | 2185 | 64088 / 64088 | 1.52 | 2388 | 61.09 |

With concurrent test jobs on the driver host, one single-API run reached only 20.07 confirmations/s. A separate two-host native trial exited before all sockets connected. Repeating after draining loopback connections did not establish the cause. Treat the measurements as host-specific observations. Scheduled sends, successful reads, queue recovery and search visibility did not jointly pass. No trial qualified for a 30-minute acceptance run.

### Dispatch and search checks on 2026-12-15

The fixture had 100,000 employees, 110,201 conversations, 10,000 connected members and one observer. It included 200,000 private searchable calendar and to-do passages. The driver used the office distribution, the HTTP gateway, 48 ordinary operations/s, eight global queries/s where enabled and six suite activities/s. Those activities covered an Office sheet, Forms, Meet control operations, Calendar, Flows and Sites. The object store was a shared S3 stand-in. No media streams or full browser rendering were measured. One synthetic interactive agent run was isolated from the placement comparison.

Each row is a short diagnostic run. Each step lasted ten seconds with 32 outstanding sends allowed. Acknowledgements/s count only completions during that window. Send and push p95 are measured in ms from scheduled arrival and include the drain. Calls per acknowledgement include all application traffic through the drain. CPU is the sum of application cores, including a dedicated worker where present. RSS in MiB is the sum of the sampled processes. The driver, PostgreSQL, Redis and SSH are outside both numbers. The machines were shared. Treat comparisons as observations and repeat on reserved hosts before sizing a deployment.

PostgreSQL 15 ran in WSL with five CPUs, a 4 GiB container limit, fsync and synchronous commits. All placements shared 24 application connections. The first placement comparison ran 100 then 200 posts/s with indexing and search enabled. Both two-writer placements kept Office on API 0 and Forms on API 1. A pinned Live tier put all sockets on API 0. Otherwise the driver assigned sockets alternately. The physical secondary connected through loopback SSH forwards over the LAN. This includes the cost of forwarding and cannot estimate direct LAN scaling.

| Placement at 200/s | Ack/s | Send p95 | Push p95 | Calls/ack | Cores | RSS | Peak wait by API | Outbox pending | Index queued |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| One API and a dedicated local worker, 18 + 6 | 65.6 | 749 | 676 | 68.12 | 1.55 | 2675 | 21 | 5 | 138 |
| Two local APIs, pinned Live, 12 + 12 | 100.2 | 801 | 989 | 52.62 | 1.90 | 2558 | 38 / 1 | 4233 | 770 |
| Two local APIs, spread Live, 12 + 12 | 85.0 | 672 | 452 | 53.59 | 1.97 | 2983 | 23 / 23 | 2602 | 969 |
| Second API on another machine, pinned Live, 12 + 12 | 46.8 | 2034 | 1604 | 103.72 | 1.44 | 2395 | 22 / 77 | 1 | 152 |

Spreading Live reduced the peak connection wait imbalance and push delay. All four placements skipped arrivals. In the fastest window, 1,002 of 2,000 scheduled posts completed on time. Only 1,034 entered the server. All 23,646 expected notifications for those admitted posts arrived after allowing the drain. The three completed Office edits out of ten and the 4,233 outstanding events rule out a sustained throughput claim.

A separate probe used committed Redis notifications to wake an idle dedicated worker in addition to polling. At 200/s that run acknowledged 58.8/s with 78.12 calls/ack and a 1,247 ms push p95. Keep polling as the recovery mechanism. The test-only wakeup was omitted. A Redis Streams transport drill reclaimed 100/100 abandoned identifiers on another consumer and ended with zero pending. This did not exercise database commits, replay or access checks.

In a separate 20/s run with a compatible external model relay, one agent completed the requested read-only Drive action in 9.23 s. Both upstream calls succeeded. The 200 admitted posts and 12,020 deliveries completed, but only six of ten sheet edits started. Three successful visibility probes had a p95 of 4.76 s and two probes were skipped. The sample is too small to qualify freshness.

For two disjoint groups of 1,024 small originals in the same database, fetching each original separately used 4,096 application queries in 1,662 and 1,579 ms. Exporting pages of 128 used 32 in 33 and 36 ms, with the order reversed for the second group. Every returned field matched. The comparison excludes per-original access projections, native commits and ranking. Run the access, deletion, corruption recovery and repeated rebuild tests separately.

A single API with an embedded worker used fresh clones for each search mode. The steps were 20, 100 and 200 posts/s. The entries below use the 200/s step. The global queries were the only extra user operations in the third run. At 20/s with queries, all 200 posts completed and the expected 12,020 deliveries arrived, but only five of ten sheet edits started.

| Knowledge mode | Ack/s | Send p95 | Push p95 | Calls | Calls/ack | Cores | RSS | Outbox pending | Index queued |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Off | 90.6 | 584 | 607 | 30484 | 32.53 | 1.08 | 2069 | 1596 | 0 |
| Indexing only | 85.6 | 643 | 593 | 32158 | 36.46 | 1.09 | 2114 | 2051 | 962 |
| Indexing and queries | 59.4 | 830 | 724 | 31672 | 50.84 | 1.04 | 1950 | 1461 | 962 |

None of the 100/s or 200/s configurations qualified for the 30-minute run. Require all scheduled operations to start, verify access and delivery, and check the age and growth of every queue before extending the run. Keep cold rebuild measurements separate from steady-state native ranking.

A cold PostgreSQL change feed exposed two independent issues. The database sorted equal versions by its locale while the writer compared keys as bytes. A page from the exact committed cursor now follows source order within the version. The native test covers both a legitimate inversion and a stale writer. An interrupted page also gets a single deferred retry. A discrepancy between disk and SQL on that retry leaves the index untouched until a fresh notification or poll.

The full union of content, erasure and access changes could scan the entire backlog to serve a page. Each stream now limits its ordered candidates before the final merge. In a read-only PostgreSQL repeatable-read snapshot, 32 consecutive pages of 128 starting at version 1 took 3,639 and 3,440 ms with the original query and 10.06 and 9.32 ms with the bounded query. The experiment ran original, bounded, bounded, original and matched the rolling digest of all 4,096 ordered rows in each pass. This measures server-side cursor reads and digesting only. It excludes export, projection, native commits and request latency. The load tables above predate this query change and the interrupted-page retry.

## Deployment qualification

With a shared bus and `--httpGateway`, compare `--apiCount 2 --primaryWriter` with `--apiCount 2 --writers 2` at the same total connection budget. The latter uses the gateway's production conversation routing. Check `gatewayWrites` for the actual distribution of forwarded writes, including read markers. One hot conversation still has one owner. Use `--splitForms` with the suite to place Forms on the second API while keeping the Office sheet and interactive agent on the first. Compare one to four APIs and adjust the per-API pool for each trial.

Agent traffic is opt-in. The loopback relay speaks the compatible wire protocol. Select the upstream connection, credential and supported model together for the intended use. Never infer a vendor from the key or put an upstream key in the workload report. Keep agent traffic off when isolating database and gateway effects.

On 2026-12-14 the local drill used 100,000 accounts and 10,000 active employees plus an observer, the office profile, a shared test S3 endpoint, the HTTP gateway, one designated writer, database search, 48 base actions/s, eight searches/s and six suite activities/s. The 30 and 200 post/s stages each ran for 12 seconds. PostgreSQL 15 had synchronous commits and fsync enabled. The API pool budget was 24 connections across roles on one physical host. The driver, gateway, stores and service processes shared that host.

At 200 scheduled posts/s, two APIs sharing 12 + 12 connections with an embedded worker confirmed 851 posts within 12 seconds with per-event lookups. A trial prefetching agent appointments and forwarding sources for the whole dispatch page confirmed 611. Pending outbox records after draining fell from 2,199 to 557, but the additional downstream work coincided with a peak of 41 pool waiters on the writer. With a separate worker (8 + 12 + 4 connections), prefetch confirmed 789 posts and left two outbox records, 178 queued event deliveries and 158 queued index jobs. The sender limit skipped 1,580 planned posts in that run. The search probe found the last admitted post and returned no result to the observer.

Keep embedded workers on demand-driven lookups. Only a dedicated worker prefetches candidates per workspace, type and dispatch page. Every delivery still checks current access. The comparison does not isolate process placement from query scheduling, and the separate worker consumes additional CPU. None of these high-rate trials met the arrival target. Report the misses and the downstream queues even when every admitted post arrives. Sustained capacity and cross-host scaling are unqualified.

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

For a shared object store, set `WORKSPACE_TEST_S3_ENDPOINT` and `WORKSPACE_TEST_S3_BUCKET` on the driver. Use only an isolated test bucket. All local roles in one trial share `workday/<test-database>` within it. Use the same settings on the single-server control. Remove the test prefixes after the run. Without this fixture, the driver keeps local directories and cannot qualify shared storage.

Repeat each placement on fresh clones with the same duration, session set, schedule and total connection budget. Use `--searchMode on` for the default workload, `--searchMode idle` for indexing with only preflight and recovery probes, and `--searchMode off` to omit Knowledge on every API and worker. The office stream still includes Drive search. The search stage keeps its duration in every mode. An external primary factory must apply the same module choice. Report missing search measurements as unavailable.

Use `--primaryWriter` separately to model a gateway choosing one API for sends and read marks. This changes only the destination of those HTTP requests. It excludes the gateway hop. Readers, Live sockets, other APIs and final authorization stay in place. Compare `callsByNode` and queue completions with the overall driver calls. Calls include draining. Divide by drained acknowledgements for a workload ratio, and report cutoff throughput separately. Changes in background indexing and missed arrivals affect the ratio.

Add `--httpGateway` to route HTTP requests through the built-in gateway in the driver process with a fixed roster. Live sockets still connect directly. With `--primaryWriter` the gateway selects API zero using the conversation key, equivalent to `WORKSPACE_CHAT_WRITER_NODE` set to its roster ID and `WORKSPACE_CHAT_WRITERS=1`. Without it the gateway rotates requests. Check `gatewayWrites` for sends and read marks across the whole run. HTTP timings include the extra hop. API process CPU and RSS exclude the driver and its gateway. A production rollout needs a separate check with roster discovery and failover.

With Redis, add `--workerPool 4` to move the worker into a separate process and assign it four connections from the first API's budget. With `--pool 12` that leaves eight on the first API and twelve on the second. A physical drill supplies a primary factory for the first API and the worker on the database host. The CLI by itself starts the processes locally.

Use `--soakSeconds 1800 --rates 30 --seconds 30` to hold one mixed rate for 30 uninterrupted minutes. The other stages retain their 30-second windows. Minute observations sample cumulative acknowledgements, receipts, latency, outstanding work, process CPU time, RSS and queues without draining. For interval throughput subtract consecutive acknowledgement counts and divide by elapsed seconds. Check the final cutoff, then the drain and recovery separately. A missed scheduled arrival still fails the drill even when every admitted post arrives.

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

Inspect startup and connection time separately. A closed socket no longer occupies a pending broadcast slot once all remaining recipients receive it. The expected delivery count still includes the closed socket. Disconnects, resets and missing deliveries still fail the run. Inspect the close codes and reset categories alongside the minute samples. The warm company post must reach every expected socket. In each stage, compare offered sends with `sent`, `cutoff.ack` and `ack`. Compare planned deliveries with expected deliveries for actual sends, receipts at cutoff and receipts after drain. A missing scheduled slot is a failed load target even when every admitted message arrived. The driver caps outstanding HTTP work at 128 at admission, sends at 32 and incomplete broadcasts at 96. The report separates deadline, capacity and conflicting edit skips. A cap limits observed throughput. It is not a server error.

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

## Search and placement comparison on 2026-12-14

The physical drill used the office distribution, 48 scheduled office operations/s, 8 global queries/s when enabled, one worker on the database host and the same 24 application connections in total. Both machines also ran other workloads. Each row below comes from a fresh clone and the 200/s window after the 30/s window. The baseline is `314488a99` with the same driver. Each 12-second window offered 2,400 sends. The first two columns after placement show acknowledgements/s at cutoff. Driver calls per drained acknowledgement include the concurrent office, worker and search operations. The index completion rate differs across placements.

| APIs and search | Baseline | Changed | Baseline calls/ack | Changed calls/ack |
| --- | ---: | ---: | ---: | ---: |
| One, off | 55.83 | 80.92 | 32.62 | 27.00 |
| One, on | 46.50 | 69.33 | 47.92 | 38.46 |
| Two, off | 34.25 | 42.33 | 70.73 | 62.32 |
| Two, on | 29.33 | 37.08 | 153.71 | 115.18 |

One-API repeats measured 89.33/s with search off and 26.92/s with search on. In the two search-enabled trials, statements containing advisory locks averaged 3.00 and 6.67 ms from PostgreSQL statement totals, including the work of those statements. With indexing enabled but no scheduled global queries, one and two APIs measured 55.67 and 44.58/s. These short samples cannot establish a stable improvement on one machine.

Directing sends and read marks to the API near PostgreSQL with a second API serving its share of other work gave 78.67/s with search on and 108.08/s with it off. In a separate 30-second window with search on, 2,543 of 6,000 scheduled sends were acknowledged by cutoff. All 2,575 issued sends were confirmed after drain. All 41,182 expected deliveries for those sends arrived. Send and push p95 were 478 and 1,433 ms. After the 30-second recovery there were still 1,000 queued index tasks, 1,464 queued event tasks and 459 waiting event tasks. The latest admitted message was absent at the 31.39-second probe. No outsider saw it.

The built-in HTTP gateway ran with a static roster in the driver on host B. The gateway's write counts include warm-up, sends and read marks in both windows. The old in-memory gateway chose B for all 1,040 writes and measured 19.50 acknowledgements/s with search on. After reloading the changed gateway with A preferred, A received all 2,428 writes and the rate was 68.50/s. The 200/s window used 43,550 calls for 853 drained acknowledgements. Push p95 was 1,776 ms. With search off and the same preferred API, the gateway reported 3,030 writes to A and the rate was 93.92/s. The 200/s window used 37,766 calls for 1,154 drained acknowledgements. Push p95 was 909 ms. Live connections remained direct.

A temporary test raised the per-organization index share from one to two. In the same gateway layout it completed 139 index jobs instead of 59 in the 12-second window and acknowledged 75.00/s. Push p95 fell to 1,013 ms but send p95 rose from 602 to 785 ms. The recovery check still missed the latest message with 793 jobs queued. Leave the default share at one. More simultaneous publications contend for the Knowledge lock. Batching the admission of a backfill page does not batch the publications of independent posts. No trial met the 200/s and recovery requirements.

## Batched publication and recovery on 2026-12-14

This follow-up used a fresh copy of the 100,000-seat fixture per run, 1,000 departments, 110,201 conversations, 200,000 indexed private originals, 10,000 active employee sockets and one observer socket. The office profile sends to the 10,000-person room once a minute, starting at slot zero. It sends the remaining messages to pairs, teams of ten and departments of 500. This is a mixed enterprise challenge. It does not deliver 200 broadcasts a second to the whole organization.

The driver on B ran the HTTP gateway with a fixed roster. It sent writes and read marks to A and connected sockets directly. A ran PostgreSQL and the first API. The single API used the memory bus and an embedded worker with 24 database connections in total. Both dual placements used Redis and added an API on B. The dual control kept the worker in A's API with 12 connections per API. The split placement assigned 8 to A's API, 4 to its independent worker and 12 to B's API. Both computers had other workloads. The driver shares B with the second API, so these comparisons include placement, worker scheduling and network effects. CPU and resident memory cover API and worker processes only.

The table uses the 12-second 200/s stage immediately after the 12-second 30/s stage. Both had 48 scheduled office operations/s. Search on added eight global queries/s. Search off omitted Knowledge on every process and kept ordinary Drive search. Send and push p95 start at the scheduled send time. The driver marks missed arrivals as failures. Only admitted posts are eligible for the drain check. All 2,400 planned arrivals count toward the challenge.

| Placement | Sent | Confirmed at cutoff | Confirmed/s | Send p95 ms | Push p95 ms | Global p95 ms | Calls/ack | CPU cores | RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Single control, on | 792 | 761 | 63.42 | 603 | 466 | 1,018 | 40.00 | 1.04 | 1,409 |
| Dual control, on | 939 | 926 | 77.17 | 729 | 987 | 4,403 | 52.20 | 1.52 | 2,923 |
| Single, on | 882 | 850 | 70.83 | 603 | 482 | 1,030 | 38.50 | 1.03 | 1,445 |
| Dual split, on | 1,095 | 1,065 | 88.75 | 435 | 389 | 1,861 | 68.41 | 1.98 | 3,509 |
| Single, off | 1,048 | 1,020 | 85.00 | 601 | 503 | — | 27.33 | 0.99 | 1,589 |
| Dual split, off | 1,353 | 1,334 | 111.17 | 390 | 319 | — | 33.31 | 1.48 | 2,593 |

All issued sends were acknowledged, delivered to the expected recipients and read by the designated reader after drain. The four changed placements above received respectively 23,776, 25,454, 22,670 and 27,528 deliveries. No misdelivery, duplicate, disconnect or reset was recorded. The dual split run with search on issued 1,095 sends, 571 office calls and 95 searches. Of 1,305 missed sends, 1,283 hit the 32-sender limit and 22 hit the overall limit of 128 requests. An intermediate dual run reached 104/s but global p95 reached 3,123 ms. Short runs varied substantially.

With search on, single and dual controls completed 37 and 84 index jobs during the 200/s window. Changed runs completed 264 and 1,355. Mean execution time for statements containing advisory locks fell from 3.64 to 1.42 ms on one API and from 1.76 to 0.45 ms on two. These figures include statement work. In the dual split run 41,106 database calls came from the two APIs and 33,798 from the worker. That is 37.54 plus 30.87 per drained acknowledgement. The single API includes worker calls. Comparing only the dual APIs to the combined single process would understate the cost of keeping search current.

After 12 seconds of continued office traffic the controls still had 276 and 124 queued or waiting event tasks, with 1,000 and 996 index jobs queued. Both missed the last post. The changed runs had zero queued or waiting event tasks, one undispatched outbox event each and 139 and 161 queued index jobs. Both recipient probes found the last message and the observer saw nothing. This checks a single post at recovery and does not establish freshness for all originals.

The single API repeated the 30/s stage at 29.00/s with all 360 issued, after an earlier 20.42/s with only 277 issued. Its repeated 200/s stage fell to 37.42/s. Send and push p95 reached 1,331 and 2,037 ms. Mean time for advisory lock statements rose to 2.96 ms. A separate dual run kept the embedded worker with the changed code and reached only 31.67/s. It saw a 422 ms send p95, a 15,024 ms push p95 and a 13,812 ms global search p95. The limit of 96 incomplete broadcasts accounted for 1,490 missed sends. It took another 10.73 seconds to drain. Its 0.48 ms mean for advisory lock statements alone cannot explain this stall. These short measurements do not isolate the worker's effect.

### Increasing the rate

In a separate dual split run with search on, each plateau lasted 20 seconds. Between stages the driver drained requests while the worker continued. The Windows hosts shared the same database budget. A second attempt to finish an expired lease in the same completion page now leaves an empty result for that owner. This safeguard was in place for the ramp and the subsequent runs.

| Offered/s | Confirmed/s | Missed sends | Send p95 ms | Push p95 ms | Search p95 ms | Queued index jobs |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 29.70 | 0 | 447 | 316 | 774 | 135 |
| 50 | 49.20 | 6 | 601 | 443 | 1,136 | 153 |
| 75 | 57.35 | 321 | 785 | 517 | 1,288 | 164 |
| 100 | 66.95 | 629 | 657 | 451 | 1,243 | 163 |
| 200 | 72.25 | 2,525 | 640 | 490 | 1,364 | 147 |

All 2,525 missed sends at 200/s hit the sender bound. At that concurrency, 200/s requires mean occupancy of at most 160 ms per send. The observed median from scheduled time was 419 ms. API A used 1.01 cores, API B 0.30 and the worker 0.60. Every send and mark still passed through A. Adding readers alone cannot distribute this write work. At recovery the last message was visible to its reader, with zero queued events and 160 index jobs still queued. The oldest was 2.66 seconds old.

### Continuous mixed traffic

The dual split placement held the highest ramp step with no missed arrivals, 30/s, for 1,800 seconds with search on. The run failed the no-misses gate. Use the following for the colocated equivalent with a disposable PostgreSQL fixture and `ENTERPRISE_TEST_REDIS` set. For the physical placement, supply both primary roles on the database host through `workdayTrial`.

```sh
node tests/perf/enterprise-load.mts --workday --seats 100000 --active 10000 --profile office --pool 12 --workerPool 4 --baseRate 48 --searchRate 8 --searchMode on --seconds 30 --rates 30 --soakSeconds 1800 --httpGateway --primaryWriter
```

| Measure | Result |
| --- | --- |
| Scheduled, issued, acknowledged at cutoff | 54,000, 52,656, 52,655 (29.25/s) |
| Scheduled, expected for issued posts, received after drain | 965,400, 948,908, 948,908 |
| Missing scheduled operations | 1,344 sends, 543 office operations, 92 global searches |
| Send and push p95 / p99 | 782 / 1,562 ms and 805 / 1,822 ms |
| Open, mark, ordinary and search p95 | 979, 1,352, 419 and 1,430 ms |
| Database calls including drain | 7,815,132 across A, B and worker (3,213,965, 1,609,728 and 2,991,439) |
| Application CPU and RSS | 1.54 cores on average, 2,275 to 3,655 MiB at minute boundaries |
| Completed event tasks and index tasks | 63,389 and 96,432 |

The 1,979 missed operations hit the total in-flight cap 984 times, sender cap 831 times and incomplete broadcast cap 164 times. After 857 ms of drain every issued send was acknowledged, opened and marked. No issued operation returned an error. No duplicate, misdelivery, reset or disconnect was observed. The first ten minutes averaged 29.91 confirmations/s and the last ten 27.99/s. The final minute measured 22.17/s. The cumulative push p95 increased from 413 ms at ten minutes to 805 ms at the end.

Minute samples reached 226 pending event tasks and an oldest index age of 41.57 seconds. There were 135 queued index tasks at drain. After another 30 seconds of office traffic, one event was undispatched, no event tasks were waiting and 164 index tasks were queued. The oldest outstanding task was 5.36 seconds old. Neither queue recorded a terminal failure. A probe 32.09 seconds after the last admitted send found it for its reader alone.

Across 1,763 PostgreSQL snapshots roughly one second apart, active connections waiting on WALWrite or WALSync contributed 2,422 observations and advisory locks 383. These are sampled connection counts. They cannot be converted into a fraction of end-to-end latency. During a 1,046-second portion of the mixed stage, statement statistics for the fixture reported 3,471 MiB of write-ahead log. Grouping statements by the tables they modify attributed roughly 53% to Knowledge, 20% to tasks, 9% to the outbox and 11% to Chat. Checkpoints and full-page images affect that split. Synchronous commit and fsync stayed enabled.

Available physical memory on the Windows database host fell to about 304 MiB near the end while WSL also hosted PostgreSQL. A shrinking application working set under that pressure does not demonstrate a lower memory requirement. The next comparison needs reserved host memory and a separate load generator. Measure WAL per completed original and per admitted event, checkpoint activity and the write API's CPU before expanding the reader pool. Retain durable commit, per-lease recovery and final authorization in every comparison.

## Concurrent editing, meetings and interactive agents (BP26, W7, W14, RT1)

The carry out and review stages share the same accounts, database, authorization and queue workers as the workday above. The suite uses the authenticated capability endpoint. It is off by default. Enable it on a fresh test database with the optional applications installed.

```sh
node tests/perf/enterprise-load.mts --workday --seats 100000 --active 10000 --pool 24 --baseRate 48 --searchRate 8 --profile office --searchMode on --seconds 12 --rates 30,200 --suiteRate 6 --httpGateway --primaryWriter
```

Repeat with `--searchMode off` to omit Knowledge and its search requests. Drive name search stays enabled. Set `ENTERPRISE_TEST_REDIS` and use `--pool 12` to run two API processes with the same total connection budget. Two local processes do not establish physical scaling. The physical drill uses the same trial function with a remote primary and an isolated database clone for each case. Use one pool per invocation so each run starts from identical state.

The six operations rotate on a separate open-loop clock in each mixed stage. A rate of six schedules one of each per second. The fixture creates the shared originals, publishes the form, activates the flow and warms the spreadsheet before measurement. The ordinary workday read stream remains active. The clock counts missed arrivals even when the same sheet or site is still being edited.

| Job | Completion evidence |
| --- | --- |
| Office | Write two cells and read back the unique marker and sequence. One shared sheet has a single writer. |
| Meet | Create a trusted meeting, join two members to the same call, submit a question and end the call. This measures signaling and persistence. Media, recording and transcoding require a separate drill. |
| Calendar | Schedule a timed event with an attendee and read back its unique title. |
| Flow | Execute a published two-step flow and check both completed steps and the returned marker. |
| Sites | Update the actual draft and check that its version advances exactly once. |
| Forms | Submit as an organization member and require both a response id and its backing table record id. |
| Agent | Start an interactive run and poll for completion. Require exactly one successful read-only Drive file search. A model response alone does not pass. |

### Optional external inference

Add `--agentEvery 12` to schedule one interactive run at the start of each 12-second mixed stage. A longer stage schedules one every 12 seconds. This option may incur model charges. It requires a dedicated OpenAI-compatible test relay on the primary API's loopback, a synthetic test workspace and the Models and Copilot modules. Configure the test driver with `ENTERPRISE_TEST_AGENT_URL` (`http://127.0.0.1:<port>/v1`), `ENTERPRISE_TEST_AGENT_MODEL` and a disposable `ENTERPRISE_TEST_AGENT_TOKEN` issued by the relay. Keep the upstream credential at the relay. Restrict egress to the selected provider, the one read-only tool and synthetic prompts. Bound attempts, output length and runtime. Track per-call duration, status, tokens and cost separately. Never retain prompts, answers, credentials or tool data in performance logs.

The model provider runs outside the application. The interactive API still needs a local queue worker. This trial rejects `--workerPool` for interactive runs. The suite uses the gateway's affinity hook to route interactive runs and requests for its single in-process editing host and backing table to API 0. Other reads retain normal routing. This test placement is specific to the fixture. A production deployment must provide compatible routing and document ownership. Direct WebSocket connections remain divided between the APIs.

`operations` reports each business job including polling, reads and assertions. `suiteRequests` times the underlying HTTP requests, including failures. Do not sum their p95s. A single completed agent job is one observation. The driver records skipped arrivals, completion after the deadline, duplicate and unexpected deliveries, and the post-stage backlog independently. The last-message search probe is separate from socket drain. WAL counters cover the isolated PostgreSQL instance including drain and background workers. Resets invalidate a sample. A server without a sync counter reports null.

### Physical drill with external inference, 2026-12-14

The dataset had 100,000 employees, 10,000 online members and one observer. Machine A hosted PostgreSQL 15 in WSL, an API with an embedded worker and Redis for the two-host trials. Machine B hosted the driver, gateway, test relay and the second API when enabled. All APIs used native Node and the existing in-process editor runtime. The same 24 database slots were allocated as 24 or 12 + 12. The relay sent only synthetic requests to OpenRouter's `qwen/qwen3-30b-a3b-instruct-2507` and allowed one Drive search. The primary API reached the relay over SSH. No local inference or additional installation dependency was required.

The trial used the command above plus `--agentEvery 12`. Each case ran one 12-second mixed stage at 30/s, then one at 200/s. The office distribution spans direct messages, teams, departments and a company broadcast. These are short overload observations. Machine B also ran the load generator. Neither a linear scaling factor nor stable capacity can be inferred. The first attempt at two hosts with search disabled failed during WebSocket setup and was repeated from a fresh clone. The first single-host warm-up acknowledged its message after the one-second cutoff.

| APIs | Knowledge | Offered/s | Issued / planned | Acknowledged by cutoff/s | Send / push p95 ms | DB calls | API cores / RSS MiB | WAL MiB |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | on | 30 | 241 / 360 | 17.50 | 2281 / 5046 | 30514 | 1.01 / 1679 | 11.2 |
| 1 | on | 200 | 327 / 2400 | 24.58 | 1814 / 3181 | 32303 | 1.05 / 2009 | 11.7 |
| 2 | on | 30 | 311 / 360 | 24.58 | 1723 / 901 | 54592 | 1.46 / 3125 | 19.3 |
| 2 | on | 200 | 487 / 2400 | 37.92 | 1266 / 949 | 46248 | 1.43 / 3169 | 15.4 |
| 2 | off | 30 | 324 / 360 | 25.75 | 1477 / 930 | 39300 | 1.42 / 2659 | 13.2 |
| 2 | off | 200 | 584 / 2400 | 46.00 | 1205 / 599 | 38003 | 1.34 / 2734 | 13.1 |
| 1 | off | 30 | 350 / 360 | 27.92 | 1145 / 869 | 28559 | 1.07 / 1828 | 11.6 |
| 1 | off | 200 | 548 / 2400 | 43.25 | 1241 / 2107 | 29148 | 1.04 / 2029 | 13.4 |

All 3,172 admitted messages were acknowledged and read back after drain. All 125,662 expected socket deliveries arrived, without observed duplicates, wrong audiences, closed sockets or resets. The planned fan-out was 216,704. On two hosts with search on, 1,912 slots at 200/s hit the 32-sender limit. The last scheduled arrival missed the deadline. Database calls include the worker, background publishing and drain. CPU and RSS cover application processes only. PostgreSQL advisory lock statements accounted for 54.5% of cumulative SQL execution time in that stage. An independent half-second sample saw an average of 0.81 sessions waiting on those locks. These measurements are different from CPU or elapsed time shares.

With search enabled, the single and dual trials still had 1,317 and 991 pending or running event tasks respectively after recovery, and 320 index tasks each. The final message was missing from authorized search at 18.6 and 16.9 seconds respectively. Neither outside observer found it. Disabling Knowledge removed the search traffic as well as its subscribers. Background work, cold starts and the small sample prevent attributing the entire difference to indexing.

| Completed and checked | Office | Meet | Calendar | Flow | Sites | Forms | Agent |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| All eight stages | 11/96 | 93/96 | 94/96 | 94/96 | 78/96 | 96/96 | 6/8 |

No late arrival was silently rescheduled. The six regular jobs missed 110 scheduled starts, including 85 edits of one busy sheet. All sixteen upstream requests returned HTTP 200. Six complete agent jobs took 12.54–16.72 seconds, including 4.11–7.11 seconds in the external calls. The remaining 7.20–12.40 seconds include polling and network, queueing, model orchestration, authorization and tool execution. Both failed jobs had an unsuccessful tool step. An invalid first-page cursor was confirmed in one of them and again in the separate Forms trial. The trial kept the rejection. The usage fields for the sixteen requests summed to about USD 0.00336, excluding setup and exploratory trials.

### Isolating the editor queue

An earlier setup spent over a minute creating its flow before entering the mixed stage. The Drive contributor rebuilt the entire catalog index per file. Reusing the index within a measurement and reducing the catalog read on save allowed the drill to start. The PostgreSQL pooled total and seat count further reduced the observed single-host setup from 8.20 to 3.90 seconds with Knowledge enabled. Setup timings include the editor warm-up and are not a throughput comparison.

A split worker with API-only hosts returned HTTP 503 on an interactive model run. Routing requests for one table to different in-process editing hosts also produced a write conflict. In the final comparison, one API with a worker owned the interactive runs and the editable objects. An additional `--splitForms` trial placed the synthetic table on API 1 behind a second local gateway listener. It kept one gateway hop and the ordinary session and authorization checks. It made no change to production routing or queue concurrency.

Under 200/s with search enabled, this extra run acknowledged 48.75/s, with a 625 ms push p95, three verified sheet edits, twelve form submissions and one failed agent tool step. It skipped the 30/s stage and cannot establish a causal gain. The follow-up isolates the two placements with `--rates 200 --suiteRate 6`, no interactive agent, the same two APIs and fresh clones. The in-process Univer runtime serializes work through `withUniver`, and a form submission holds that turn through the collaboration read and record write. Compare time spent waiting for a turn with the database lock statements before changing either concurrency guarantee.

| Forms host, agent disabled | Acknowledged/s | Push p95 ms | Sheet edits | Edit p95 ms | Forms | Submit p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| API 0 with the interactive editor | 53.67 | 2,396 | 3/12 | 4,362 | 10/12 | 2,509 |
| API 1 with `--splitForms` | 71.17 | 787 | 4/12 | 3,119 | 12/12 | 7,999 |

The split increased the number of completed operations and moved latency into Forms. Each placement was tested once and the percentiles omit missed arrivals. Keep this as a diagnostic option. Before promoting it, repeat in alternating order with reserved resources, more independent files, measured per-unit queue wait and a separate media load. A run with missed arrivals or a stale search probe fails the 200/s acceptance gate. The short runs did not qualify for another 30-minute soak.
