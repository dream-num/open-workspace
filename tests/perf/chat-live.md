# RT1 built-in Chat measurements

## Company profiles and host placement

RT1, CAT-27, CHAT-015, CHAT-031 and CHAT-174, discuss stage. Run the [company probe](chat-company.mts) with `node --experimental-strip-types --test --test-concurrency=1 tests/perf/chat-company.mts`. Use only disposable databases and a private test bus. Select `CHAT_COMPANY_FULL=1` for the 10,000-person fixture, `CHAT_COMPANY_STAGE=focus` for foreground delivery and `CHAT_COMPANY_PAGING=1` for 55 focused readers in the company room. Set `CHAT_COMPANY_PG_CALLS=1` to count driver calls through drain. An isolated write, push or notify stage can narrow down a regression.

The [traffic generator](chat-traffic.mts) separates `CHAT_COMPANY_PROFILE` from the inspection stage and `CHAT_LOAD_RATE`. The following are proposed OWS experiments. They establish no deployment limit.

| Profile | Suggested offers/s | Mix per hundred before a timed notice (pair / team / department) | Company room |
| --- | ---: | --- | --- |
| legacy (default) | 200 | 60 / 30 / 9 | Every hundredth admitted post, starting at zero |
| challenge | 200 | 60 / 30 / 9 | Every hundredth scheduled post, starting at zero |
| office | 10 | 90 / 8 / 2 | Every 60 s |
| busy | 30 | 60 / 30 / 10 | Every 12 s |
| heavy | 50 | 60 / 30 / 10 | Every 5 s |
| peak | 100 | 60 / 30 / 10 | Every second |
| hot-room | 1 to 50 | None | Every post |

Timed notices replace the scheduled post, starting at zero. Use whole minutes for sustained estimates. A short run includes the initial burst. Legacy repeats the historical nine departments and preserves its admitted prefix when a slot is missed. Challenge rotates through all 100 departments over 3,000 offers with the same planned 447,600 deliveries. Both exercise lists and summary checks on every group message. Other profiles keep direct checks and group counts but open lists only on a deterministic sample of scheduled slots (one in 101). This is a sensitivity control. The real page [batches visible bubbles](../../modules/chat/client/Receipts.tsx) and retrieves names on demand. The probe models a focused device and does not measure browser rendering or replay an observed click rate.

The split between isolated operations and user scenarios follows [Mattermost's controllers](https://github.com/mattermost/mattermost-load-test-ng/blob/master/docs/controllers.md). The office direct share, independent large-room schedule and separate hot-room test draw on [WuKongIM's lifecycle fixture](https://github.com/WuKongIM/WuKongIM/blob/main/configs/wkbench/chat-lifecycle/formal.yaml) and [capacity probes](https://github.com/WuKongIM/WuKongIM/blob/main/cmd/wkcli/internal/benchmark/README.md). Their published configurations imply no measured OWS throughput.

Keep the original challenge at `CHAT_LOAD_RATE=200`, `CHAT_LOAD_SECONDS=15`, `CHAT_LOAD_ACK_P95_MS=200` and `CHAT_LOAD_PUSH_P95_MS=200`. Report both scheduled and actual latencies. A skipped offer fails qualification even when every admitted message drains. Compare planned deliveries, received by cutoff, expected for actual submissions and received after drain separately. ACK means the server replied to the send. Read marks, reader lists and body visibility have their own checks. Test publication, missed messages, duplicates and an outsider on each socket node. A passing short test precedes a 30-minute soak.

On 2026-12-12 a Windows development machine ran Node 24.14.1 and a disposable PostgreSQL 15.20 in WSL, with 30 application pool slots. This is a short diagnostic run for [RT1](../../modules/chat/PLAN.md#rt1-live-delivery). [CAT-27](chat-deployment.md) remains open.

The 2026-12-13 rebase reserves migration ids 848 and 849 for the upstream changes. The unpublished Chat migrations now use 850 and 851. Start a new disposable fixture for these runs. A database with the earlier branch-only migration history needs a separate migration review before reuse.

### Comparing the same database across two hosts

The December 13 run on the RT1 tree at `871170770` used the laboratory driver and a restored PostgreSQL 15 fixture per arm. It reused the profile generator above, the API test factory, HTTP capabilities and the Live protocol. The standalone repository probe builds empty rooms and runs one window. The lab started at company position 170, warmed one post of each type and ran consecutive windows with drains. Both paths require current authorization for every delivery. The subsequent CL-07 change to measure failover deadlines with a monotonic clock was made after these measurements. Administrative overrides, grant revocation and a removed reader are tested separately.

The first host ran the generator, one API with the worker, PostgreSQL and, for two processes, Redis. A single API used an in-memory bus. The two-local-API control divided the same four application CPU slots between both processes. The physical pair ran one API with four logical CPU slots per host, using Node 24.14.1 and 24.16.0 respectively. These are affinity masks on different shared Windows machines. Each pair had 5,000 member connections per API and one observer per API. The primary pool budget stayed at 30 connections in total. The remote overlay used this branch's server sources with the host's dependency tree and a matching collaboration service entry point. The second host reached the primary and broker through SSH forwards. The client traffic used separate streams on a multiplexed HTTP/2 connection through SSH. The pair is a measurement of this placement, including tunnel costs.

To reproduce the placement, set `CHAT_COMPANY_NODES=2`, `CHAT_COMPANY_WRITERS=2`, `CHAT_COMPANY_DIRECT=1` and `CHAT_COMPANY_BATCH_READS=1`. Use the [peer setup](#grouped-postgresql-projections-and-two-physical-hosts-rt1-cat-27-chat-015-chat-174) with an isolated Redis database. Compare with the peer map unset, then a single API without Redis. The driver sends directly to the conversation owner and skips the gateway hop. The first stage is 30/s busy for 20 s, followed by 100/s office, 200/s office, 200/s challenge and 200/s legacy for 15 s each. The two tests at 200/s with a company post every hundred offers have different admission semantics. Check the admitted company count before comparing latencies. One missed post to the company changes the expected work by 10,000 frames.

The candidate joins a single local reader's membership and room, uses the batch authorization port for private inbox events and shares a pressure counter across primary read collectors. A fixed three-millisecond wait on each ordinary batch reduced calls under pressure but added latency at low load. The candidate uses that collection window only with at least eight pending or running batches. This is an experimental scheduling threshold. It does not set an administrator-facing capacity limit.

The probe reports `callsByApi` and `meanCallMsByApi` through drain. The timer runs from the Node PostgreSQL driver call to its completion callback or promise settlement, including transport, server waits and event loop delay. It excludes earlier pool admission. Concurrent calls overlap. A mean call time cannot be added to another stage's p95. Native binding calls have a different boundary and omit the timer.

#### Primary read window comparison

Calls include all client statements through drain divided by submitted posts. Cores and RSS are application CPU and summed application peak MiB. They exclude the driver, relay, tunnel processes and stores. ACK/s counts committed replies by the input cutoff. ACK, push and body are p95 milliseconds from actual submission, including completions during drain. Frames show cutoff receipts over expected deliveries for submitted posts. The 200/s legacy and challenge plans both need 447,600 frames. Each row is a short sample. The colocated controls used the same driver call counter, with per-call timing enabled for both remote arms and the candidate local runs. A database test overlapped the beginning of the candidate single-process busy window.

| Placement | Profile | Offered/s | Submitted | ACK/s | Calls/post | Cores | RSS | ACK | Push | Body | Frames |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before / 1 | busy | 30 | 600/600 | 29.9 | 90.0 | 0.66 | 1162 | 123 | 254 | 298 | 52017/52018 |
| Before / 1 | office | 100 | 1492/1500 | 99.2 | 45.9 | 0.93 | 1401 | 269 | 208 | 306 | 28376/28384 |
| Before / 1 | office | 200 | 2140/3000 | 140.7 | 31.4 | 0.98 | 1673 | 341 | 630 | 467 | 34472/34546 |
| Before / 1 | challenge | 200 | 1483/3000 | 96.9 | 34.5 | 1.01 | 1799 | 533 | 417 | 706 | 196609/197724 |
| Before / 1 | legacy | 200 | 1350/3000 | 87.9 | 34.7 | 0.96 | 1753 | 874 | 707 | 971 | 205541/206660 |
| Before / 2 local | busy | 30 | 600/600 | 30.0 | 98.7 | 0.82 | 1922 | 64 | 206 | 248 | 52018/52018 |
| Before / 2 local | office | 100 | 1500/1500 | 99.1 | 72.9 | 1.67 | 2056 | 234 | 262 | 296 | 28365/28400 |
| Before / 2 local | office | 200 | 2149/3000 | 141.1 | 54.1 | 1.79 | 2193 | 374 | 286 | 399 | 37102/37182 |
| Before / 2 local | challenge | 200 | 1490/3000 | 97.2 | 57.9 | 1.87 | 2560 | 577 | 503 | 635 | 270572/271192 |
| Before / 2 local | legacy | 200 | 1318/3000 | 85.8 | 57.8 | 1.87 | 2894 | 721 | 632 | 842 | 199496/205022 |
| Before / 2 hosts | busy | 30 | 588/600 | 29.3 | 91.9 | 0.76 | 2125 | 1107 | 1323 | 483 | 51449/51464 |
| Before / 2 hosts | office | 100 | 922/1500 | 59.4 | 73.5 | 0.89 | 2128 | 1151 | 1055 | 1300 | 20790/20860 |
| Before / 2 hosts | office | 200 | 958/3000 | 61.7 | 71.4 | 0.93 | 2152 | 1104 | 1128 | 1273 | 19883/20474 |
| Before / 2 hosts | challenge | 200 | 513/3000 | 33.5 | 82.8 | 0.70 | 2285 | 2614 | 1616 | 1634 | 103897/104154 |
| Before / 2 hosts | legacy | 200 | 513/3000 | 32.1 | 80.7 | 0.71 | 2425 | 2338 | 1674 | 1885 | 83985/85146 |
| Candidate / 1 | busy | 30 | 600/600 | 30.0 | 80.6 | 0.66 | 1334 | 506 | 349 | 402 | 52017/52018 |
| Candidate / 1 | office | 100 | 1494/1500 | 99.0 | 40.5 | 0.90 | 1697 | 287 | 210 | 331 | 28369/28388 |
| Candidate / 1 | office | 200 | 2208/3000 | 145.3 | 27.7 | 1.04 | 1736 | 323 | 257 | 371 | 39176/39260 |
| Candidate / 1 | challenge | 200 | 1273/3000 | 82.7 | 32.1 | 1.05 | 1709 | 911 | 845 | 1281 | 232756/242844 |
| Candidate / 1 | legacy | 200 | 1393/3000 | 90.8 | 30.5 | 1.03 | 1702 | 709 | 902 | 1172 | 207725/208842 |
| Candidate / 2 local | busy | 30 | 600/600 | 30.0 | 96.3 | 0.81 | 2063 | 78 | 173 | 194 | 52017/52018 |
| Candidate / 2 local | office | 100 | 1500/1500 | 99.7 | 71.3 | 1.58 | 2169 | 163 | 203 | 207 | 28391/28400 |
| Candidate / 2 local | office | 200 | 2386/3000 | 156.9 | 40.4 | 1.80 | 2320 | 336 | 266 | 364 | 40589/40668 |
| Candidate / 2 local | challenge | 200 | 1565/3000 | 102.3 | 45.8 | 1.90 | 2713 | 611 | 568 | 680 | 268526/274570 |
| Candidate / 2 local | legacy | 200 | 1476/3000 | 96.3 | 46.0 | 1.86 | 2971 | 636 | 649 | 796 | 221840/222700 |
| Candidate / 2 hosts | busy | 30 | 600/600 | 29.9 | 88.1 | 0.71 | 1811 | 675 | 1089 | 414 | 52005/52018 |
| Candidate / 2 hosts | office | 100 | 1143/1500 | 74.2 | 59.9 | 1.03 | 1937 | 767 | 1182 | 824 | 23918/23992 |
| Candidate / 2 hosts | office | 200 | 1156/3000 | 75.0 | 57.7 | 0.92 | 2052 | 803 | 1385 | 862 | 24419/24484 |
| Candidate / 2 hosts | challenge | 200 | 671/3000 | 42.7 | 69.7 | 0.78 | 2282 | 1967 | 1671 | 1400 | 93834/94930 |
| Candidate / 2 hosts | legacy | 200 | 619/3000 | 39.1 | 69.3 | 0.79 | 2568 | 1993 | 1461 | 1751 | 98903/100592 |

By the end of drain all 36,300 submitted posts in these 30 windows had committed, out of 66,600 offers. All 2,880,968 expected frames and 53,744 foreground bodies and marks completed. The driver detected no duplicate, unauthorized recipient, reset or disconnect. None of the six legacy arms passed. In the candidate pair across hosts the 98,903 frames by cutoff covered 98.3% of admitted work and only 22.1% of planned work. Do not infer a production capacity or run a 200/s qualification soak from these results.

The legacy sample reduced driver calls per post on every placement. Amplification remains. Two local APIs went from 1.67 to 1.51 times the single-API cost and two physical hosts went from 2.33 to 2.27 times. During the candidate legacy run the first host made 26,867 calls averaging 1.5 ms and the second 16,047 averaging 10.6 ms. Mean COMMIT completion was 2.3 and 10.8 ms respectively. A slow commit while holding a shared cursor can delay local writers too. The call timer cannot isolate that effect. More messages admitted can also increase group size and lower calls per post. For a fixed-volume control, the two local busy runs each submitted all 600 posts and used 98.7 and 96.3 calls per post. The lighter office mix and sparse list clicks change the work per message. Its 200/s row cannot substitute for a legacy result.

### Repeatability and placement controls

Each candidate placement ran the 15-second legacy challenge two more times. These are per-column medians of three windows including the first sample above. The range is the lowest and highest observed ACK/s. Repeats shared a warm fixture on each placement. They are not independent samples of a production deployment. Peak RSS includes the process history before each window. Coverage divides frames received by cutoff by all 447,600 planned deliveries, including work the generator could not submit.

| Placement | Submitted of 3,000 | ACK/s (range) | Calls/post | Background/post | Cores | RSS MiB | ACK p95 ms | Push p95 ms | Body p95 ms | Coverage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 API | 1,395 | 91.3 (90.8–94.9) | 30.9 | 10.0 | 1.03 | 1,540 | 770 | 897 | 1,166 | 46.4% |
| 2 local | 1,524 | 99.5 (96.3–110.9) | 45.7 | 18.6 | 1.86 | 2,401 | 636 | 649 | 796 | 50.3% |
| 2 hosts | 641 | 41.3 (39.1–42.0) | 69.3 | 31.1 | 0.79 | 1,926 | 1,953 | 1,404 | 1,496 | 22.4% |

The two local processes gained 9.0% over one. Across hosts the median fell 54.7%. Calls per post grew to 1.48 and 2.24 times the single process median respectively. In these nine windows the 32 pending sends limit accounted for all 16,155 skipped offers. The 96 outstanding broadcasts limit accounted for none. All 10,845 submissions committed and all 1,654,984 expected deliveries and 20,809 focused reads and marks completed by the end of drain. There were no observed duplicates, outsider deliveries, resets or disconnects.

In the original before/after samples above, calls per post fell 12.2%, 20.5% and 14.1% respectively. Across hosts, background calls per post fell from 42.4 to 31.1. The remaining candidate calls per post included 15.6 attributed to sends, 13.1 to marks and 8.8 to receipt queries. The background bucket contains all calls outside the instrumented HTTP actions. Across all buckets, configuration and membership reads alone accounted for 13,675 of 42,915 calls. These are frequencies, not time shares. The pair made more calls in total than the 41,402 before optimization while admitting 106 more messages.

For the nine candidate windows, the lab sampled PostgreSQL activity once per second and collected statement execution times through drain. The columns below are medians of the three windows for each placement. Lock samples count sessions in the Lock wait class. A one-second sample misses short waits. Execution time is cumulative across backends per submission, including concurrent work. It cannot be subtracted from client latency. The [append statement](../../platform/database/src/postgres/chat-posts.ts) includes workspace position allocation, the message, conversation, read and notification writes. Its total time cannot be attributed to the counter alone.

| Placement | Sessions waiting on locks | All PostgreSQL execution ms/post | Append execution ms/post | Scheduled ACK p95 ms | Scheduled push p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 API | 0.13 | 5.08 | 1.55 | 770 | 903 |
| 2 local | 1.00 | 13.86 | 7.41 | 637 | 660 |
| 2 hosts | 0.19 | 11.66 | 4.35 | 1,952 | 1,408 |

The colocated pair spends more aggregate time in the append statement and shows more lock waits. Across hosts fewer submissions reach PostgreSQL. The remote driver mean stayed between 9.6 and 10.6 ms while the adjacent driver averaged 1.4 to 1.7 ms. These observations warrant separate experiments on append coordination and network round trips.

Two placement experiments kept both hosts and final authorization. The first separated traffic to clients from the database and Redis by using two SSH connections. The second sent posts and marks only to the host beside the primary, keeping sockets and other reads distributed. Neither passed.

| Placement experiment | Submitted of 3,000 | ACK/s | Calls/post | ACK p95 ms | Push p95 ms | Body p95 ms | Failed receipt checks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Separate connections | 691 | 43.9 | 67.9 | 1,933 | 1,357 | 1,443 | 0 |
| Local writes | 958 | 63.7 | 69.4 | 246 | 6,642 | 10,620 | 1 |
| Local writes repeat | 941 | 62.7 | 71.8 | 273 | 6,779 | 12,052 | 0 |

Local writes moved backpressure to delivery. The broadcast limit blocked 2,003 and 2,001 offers respectively. Both limits applied to four of the skipped offers in the second run. The first window completed only 957 of 958 receipt lookups. Keep both placements experimental. A direct private network with an independent generator and fixed submitted work would help distinguish network delay from database execution and shared cursor waits before changing storage.

## Mixed reads and writes

Set `CHAT_LOAD_OPEN=1` for [chat-builtin.mts](chat-builtin.mts) to run the timeline and sidebar schedulers alongside live subscriptions. Set `CHAT_LOAD_OPEN_READERS` to open the timeline on a subset of those connections. For example, `CHAT_LOAD_ROOMS=1 CHAT_LOAD_PEOPLE=10000 CHAT_LOAD_READERS=20 CHAT_LOAD_OPEN=1 CHAT_LOAD_RATE=20 CHAT_LOAD_SECONDS=20` selects one 10,000-member space with 20 clients actively fetching content. To exercise the remaining 9,980 connections too, use `CHAT_LOAD_READERS=10000 CHAT_LOAD_OPEN_READERS=20` on a dedicated host. Select PostgreSQL with `WORKSPACE_TEST_DATABASE_URL` and the optional engine with `WORKSPACE_LIVE_ROUTER`.

Mixed readers subscribe to `chat.*`, as the page does. Check that a read change or personal notification never reaches another user. The probe reports received read-change events separately from submitted read marks because a mark that does not advance the cursor can be a no-op.

The probe checks distinct message ids, room identity, body text, HTTP acknowledgements, socket duplicates and the last read receipt of every open timeline. The p95 for bodies ends when the HTTP page reaches the client. The probe simulates immediate rendering in a focused tab. CPU and RSS cover the combined generator and API process. Run the generator separately to isolate server resources. Report resets and missing frames independently of recovered bodies. A successful drain after the send window can still indicate unsustainable load.

### Login and catch-up

On the same 1,000-conversation fixture (half direct, half small spaces), one cold request was discarded and five HTTP calls were timed for each operation. SQL counts include authentication. The 123 unread messages in the first space exceeded the 50-message timeline page. The full list counted 1,122 unread main messages, and the badge dropped from 1,000 to 999 conversations after marking that space read.

| Operation | Previous median ms | Current median ms | Previous SQL | Current SQL | Response bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Badge | 2360.79 | 13.37 | 7106 | 11 | 47 |
| Full list | 2362.78 | 89.48 | 7106 | 116 | 3285011 |
| First 50 | — | 34.91 | — | 112 | 164326 |
| One activity update | — | 9.21 | — | 22 | 383 |
| Timeline of 50 | 15.55 | 11.99 | 79 | 30 | 20183 |

The first 50 bound initial rendering. A full first page still triggers a second, complete list for search and sections. These figures measure individual requests and exclude browser rendering.

### Reading under load

Two 500-member spaces had ten active readers each for ten seconds. These intermediate measurements used message creation subscriptions only. When activity refreshes still loaded full rows, p95 at 20 sends/s was 5,595 ms for HTTP acknowledgement, 6,171 ms for the socket and 6,216 ms for the body. After combining plain writes, refreshing only activity and coalescing reads, the same measurements were 1,191, 1,606 and 1,620 ms. Both trials fetched all 2,000 bodies and advanced all 20 final read cursors. At 50/s, all 5,000 bodies arrived but the later build averaged only 38.45 acknowledgements/s including drain. These single trials on a shared development machine do not isolate the contributions of individual changes.

### All members connected, mixed reads and writes

A separate load process connected all 10,000 members of one space plus a nonmember on each API, each subscribed to `chat.*`. Twenty members also ran the active foreground timeline, sidebar and read-mark schedulers. The other 9,980 received events only. No browser rendering cost is included. One or two local Node processes used the Rust Wasm subscription index, the Node socket writer and 30 total PostgreSQL pool slots. The pair shared Redis. CPU was not pinned. This diagnostic used a separate local harness with the same client schedulers. The in-tree probe above runs in one process.

Each rate had 20 seconds of input. A cap of 32 pending sends or 256 incomplete broadcasts skipped further offers until space was available. A reset or an incomplete drain stopped the ladder. Every submitted message was acknowledged by cutoff. Socket counts include only distinct message creation events, independent of HTTP body recovery. Count missing events beyond the 35-second drain as later than any observed delivery. Peak RSS sums the individual API peaks in MiB. Cores cover only the API processes during input.

| APIs | Offered/s | Sent/offered | Socket receipts at input end | At cutoff | ACK p95 ms | Socket p95 ms | Body p95 ms | Cores | RSS MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2 | 40/40 | 400000 | 100% | 540 | 580 | 760 | 0.86 | 1202 |
| 1 | 3 | 60/60 | 538224 | 100% | 1960 | 3600 | 2290 | 1.03 | 1742 |
| 1 | 5 | 100/100 | 630549 | 86.90% | 4770 | unavailable | 5110 | 1.02 | 1704 |
| 2 | 2 | 40/40 | 400000 | 100% | 270 | 270 | 360 | 1.12 | 1827 |
| 2 | 3 | 60/60 | 589460 | 100% | 630 | 610 | 800 | 1.42 | 2386 |
| 2 | 5 | 100/100 | 911834 | 100% | 2390 | 2870 | 2880 | 1.96 | 2920 |
| 2 | 10 | 176/200 | 851173 | 72.72% | 4460 | unavailable | 4830 | 2.00 | 2998 |

At 5/s the pair acknowledged 92 posts during input. Draining the remaining work took another 5.38 seconds. Both event loops were busy for over 94% of input and an average of 2.36 PostgreSQL sessions waited for locks across input and drain. The first socket receipt had p95 2,230 ms from send launch. Across receipts, time since the first receipt of the same post had p95 1,150 ms. These percentiles overlap and cannot be added.

The single API at 5/s generated 9,890 reset frames. The pair at 10/s generated 20,004 resets and only 107 of the 176 posts reached every member live. Resets count frames, including repeated resets and the nonmember probes. All 20 open timelines obtained every submitted body and advanced their final cursors. No wrong recipient, duplicate creation or socket close was observed. The original connections then received all 100,000 new deliveries in a 10-second recovery probe at 1/s after each overload. This does not exercise all clients reloading after reset. Neither the 20/s and 50/s steps nor a steady 30-minute trial qualified on this fixture.

## Mixed company workload

[The company probe](chat-company.mts) separates stored membership, online devices, actual writers, live fan-out and focused readers. Run `node --test tests/perf/chat-company.mts` for a scaled SQLite check. Set `CHAT_COMPANY_FULL=1` on a dedicated host for a disposable PostgreSQL database and 10,000 online accounts. `CHAT_COMPANY_HOT=1` moves 1,000 team memberships and 1,000 DMs to one person in the full fixture. `CHAT_LOAD_RATE` and `CHAT_LOAD_SECONDS` select input. The current probe also queries one direct or group read receipt per post after its first focused reader marks it read. The older measurements below predate this lookup. The in-tree test uses the repository to seed rooms, defaults to one process and fails on skipped offers, incorrect deliveries, missing reads, resets or errors. Do not run it with production credentials.

Use the [Mattermost load testing goals](https://github.com/mattermost/mattermost-load-test-ng) and [monitoring definitions](https://docs.mattermost.com/administration-guide/scale/performance-monitoring-metrics) to distinguish active load, connected users, broadcasts and backlog. The OWS correctness tests adapt the scenarios in [Synapse sync tests](https://github.com/element-hq/synapse/blob/develop/tests/rest/client/test_sync.py) and [Zulip message flags](https://github.com/zulip/zulip/blob/main/zerver/tests/test_message_flags.py). A sender creates no unread item for themselves, an old device cannot regress a newer read mark, and concurrent receipts leave another conversation unread. No external test code or service is required.

For a dedicated capacity run set `CHAT_COMPANY_FULL=1`, `CHAT_COMPANY_PAGING=1`, `CHAT_LOAD_RATE=50`, `CHAT_LOAD_SECONDS=1800` and `CHAT_LOAD_PUSH_P95_MS=500`. Run the same command again at 100 and 200 offers/s only on a host sized for that load. The probe checks submitted offers, acknowledgements, all expected recipients, read marks, summaries, closed connections, resets and the optional WS latency target. It reports the cutoff separately from the 20-second drain. Missing receipts count toward percentile ranks. The WS histogram rounds each latency up to a millisecond. Completed broadcasts retain only their workload index for checking late duplicates. Monitor the generator separately, especially during the full fixture setup. These gates do not cover installation sizing, browser rendering or multi-node failover.

### Population and offers

One organization holds 100,000 DMs, 10,000 groups of ten, 100 spaces of 500 and one space of 10,000. The balanced layout gives each person 20 DM partners, ten teams, five departments and the all-hands space. The 360,000 memberships average only 36 per account. One nonmember per API checks isolation.

The synthetic mix offers 60 DMs, 30 team posts, nine department posts and one company post per 100. This is a stress scenario, not measured customer behavior. A full cycle requires 14,920 message creation receipts. The one company post accounts for 67% of those. One reader of each DM or team, five per department and 20 company readers request the page and activity, verify the body and mark it read. A complete cycle requires 155 such sequences. Real HTTP and WebSocket requests run concurrently. Other connections receive events without fetching pages.

### Deep unread history

Run `node --experimental-strip-types --test platform/database/src/testing/chat-history.mts` for the [repository probe](../../platform/database/src/testing/chat-history.mts). It creates disposable databases and times one room, 50 rooms and all 2,036 memberships. There are 100,000 messages, 50,000 in the first room, and 9,090 personal mentions. The test requires 1,000 unread timeline messages and 90 unread mentions. Times exclude HTTP, identity, previews, client rendering and creation of the database.

The initial diagnostic used a common position of 99,000 as the read cutoff. Four full queries on PostgreSQL took 1,579–1,624 ms without the index and 97–102 ms with the conversation index in migration 851 (849 in the original run). SQLite took 2,503–2,775 ms and 55–57 ms respectively. The in-tree fixture places each marker at the last actual message in that room through the same cutoff. It checks totals without imposing a machine-dependent time limit.

### Local measurements

These separate-process measurements used a bulk-seeded disposable PostgreSQL database on WSL, one or two local APIs with 30 pool slots total, Redis only with two APIs and a separate generator. The native arm used the experimental four-shard Tokio WebSocket process over private pipes, with Node retaining final authorization. No Wasm was loaded. The native process is outside the product. The six-target Node-API build does not package this standalone gateway. No CPU pinning, browser rendering, TLS or deep message history. Results are individual Windows x64 trials.

For each 20-second window the generator skips offers above 32 pending HTTP requests or 96 unfinished broadcasts. It waits up to 20 more seconds to drain, then stops escalation on an incomplete run. Latency starts at actual send launch. All submitted messages in these trials were acknowledged and delivered, all focused readers fetched the right body and marked it read and no duplicate, wrong recipient, close or reset was observed. Sent/offered distinguishes overload. Socket p95 and p99 weight individual member receipts.

| Transport | APIs | Offered/s | Sent/offered | ACK p95 ms | WS p95 ms | WS p99 ms | Body p95 ms | Receipts at input end / final |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before, Node | 1 | 10 | 200/200 | 1513 | 1508 | 2128 | 1649 | 29788/29840 |
| Node | 1 | 5 | 100/100 | 84 | 233 | 242 | 364 | 14920/14920 |
| Node | 1 | 10 | 200/200 | 111 | 245 | 268 | 381 | 29840/29840 |
| Node | 1 | 20 | 400/400 | 592 | 462 | 580 | 618 | 59680/59680 |
| Node | 1 | 50 | 425/1000 | 1865 | 1786 | 1871 | 1893 | 61130/61754 |
| Native Rust | 1 | 5 | 100/100 | 73 | 285 | 292 | 312 | 14920/14920 |
| Native Rust | 1 | 10 | 200/200 | 106 | 365 | 392 | 402 | 29840/29840 |
| Native Rust | 1 | 20 | 400/400 | 1297 | 1298 | 1355 | 1340 | 58594/59680 |
| Native Rust | 1 | 50 | 435/1000 | 2116 | 2154 | 2227 | 2183 | 76278/77416 |
| Node | 2 | 5 | 100/100 | 88 | 247 | 259 | 275 | 14920/14920 |
| Node | 2 | 10 | 200/200 | 186 | 412 | 445 | 458 | 29840/29840 |
| Node | 2 | 20 | 398/400 | 1749 | 1458 | 1743 | 1719 | 58972/59668 |
| Native Rust | 2 | 5 | 100/100 | 77 | 298 | 312 | 318 | 14920/14920 |
| Native Rust | 2 | 10 | 200/200 | 352 | 289 | 339 | 387 | 29840/29840 |
| Native Rust | 2 | 20 | 398/400 | 1450 | 1941 | 1998 | 1802 | 59628/59668 |

With 10 offers/s, live principal checks during input fell from 1,949,370 to 30,812. API CPU fell from 0.93 to 0.54 cores and peak RSS from 1,591 to 1,455 MiB. The two transports admitted different subsets at 50/s, including four versus six company posts. The resulting latency percentiles are not a like-for-like comparison. At 20/s the single Node process used 0.82 cores and 1,725 MiB peak RSS. With native transport, the API used 0.90 cores and 1,456 MiB peak and the gateway used approximately 0.51 cores with 142 MiB sampled RSS. Average sampled database lock waiters rose from 1.35 to 5.24 when adding a second Node API. The same comparison with native transport was 2.59 to 6.24. Compare lock occupancy as well as socket costs before choosing a transport.

### Concentrated account

A separate 60-second test retained the same population and shifted 1,000 team memberships and 1,000 DM endpoints to one account. On both transports the account encountered HTTP 429 after about seven seconds when alternating the sender for all team and direct messages. The default `chat.messages.perMinute` is 60 per person across rooms. The counter is local to a process. A client must distinguish refusals from missing events. The generator in that diagnostic counted the 96 refused offers as unfinished broadcasts and stopped issuing work. Those results do not measure capacity.

For the incoming test the account sent at most once every two seconds and fetched the page, sidebar update and read mark on other incoming direct and team posts. Before load, five timed calls after warm-up had median badge latency of 115–127 ms, first 50 latency of 163–167 ms, full list latency of 342–473 ms and single activity latency of 9–14 ms. Independent backpressure changed the admitted mix. Report coverage against both offered sends and submitted posts.

| Transport | Sent/offered | ACK before cutoff | WS receipts / expected | Reads marked / expected | ACK p95 ms | WS p95 ms | Body p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native Rust | 978/1200 | 978 | 159612/159612 | 1551/1551 | 3645 | 3893 | 3763 |
| Node | 1081/1200 | 1081 | 163528/163528 | 1682/1682 | 2646 | 2095 | 2691 |

Both arms sent 11 all-hands posts. Node admitted 649 DMs, 323 teams and 98 departments. Rust admitted 581 DMs, 295 teams and 91 departments. By input end Node had 1,051 ACKs and Rust had 968. Neither arm saw a send refusal, missing body, wrong recipient, duplicate message, socket close or reset during this test. Neither sustained the offered rate.

### Concurrent reads, writes and receipt lookups

These follow-up runs use the same separate processes and mix, now including one verified receipt query per submitted post. The generator skips an offer at 32 unanswered sends, 96 incomplete broadcasts or after a reset or close within that phase. It allows up to 20 s to drain. A skipped offer never reached the server. Latency begins when the generator submits a post. The WS figure counts distinct creation events. The body figure includes both the timeline and the sidebar fetch. Receipt lookup time starts after marking the message read.

At 20 offers/s for 20 s, shortening the SQL alone failed to improve the baseline. The next columns show why admission and latency need to be read together. Advisory waits are mean sampled connections. The baseline already included bulk authorization and public receipts.

| One Node API, cumulative changes | Submitted / offered | ACK p95 ms | WS p95 ms | Body p95 ms |
| --- | ---: | ---: | ---: | ---: |
| Before this round | 366/400 | 2773 | 2592 | 2822 |
| Shorter writes | 314/400 | 2895 | 2792 | 3057 |
| Restricted writers | 400/400 | 997 | 1148 | 1422 |
| Batch confirmation | 400/400 | 765 | 665 | 952 |
| Early candidate selection and batched notification events | 400/400 | 659 | 577 | 756 |

Mean advisory waiters fell from 3.19 to 0.60 between the first and last runs. At 50/s the final single API spent 99% of its time active in the event loop with 26 of 30 database connections idle on average. The pair used 1.90 cores and both event loops exceeded 98% utilization. Extra APIs increased submissions under overload and worsened latency. These samples do not isolate the cost of any single function.

| Socket owner | APIs | WS p95 at 5/s, ms | At 10/s | At 20/s | Sent at 50/s | WS p95 at 50/s, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node | 1 | 261 | 311 | 577 | 529/1000 | 1547 |
| Node | 2 | 256 | 262 | 830 | 664/1000 | 3972 |
| Native Rust | 1 | 355 | 312 | Reset at 62/400 | 484/1000 | 3441 |
| Native Rust | 2 | 331 | 478 | 999 | 196/1000 | 223 resets |

The Rust pair missed 222 target deliveries at 50/s. Its measured p95 on the truncated load cannot establish a benefit. At 20/s both pairs sent all 400 posts. The Node pair used 1.41 API cores and 2,005 MiB summed peak RSS. The native pair used 1.39 API cores and 1,845 MiB plus 0.71 cores and 149 MiB sampled in the gateways. Native CPU includes drain and memory is the larger of start and end samples. There was no fixed CPU budget.

#### Thirty minutes at ten offers per second

The first trial includes scoped writers, batch confirmation, the checkpoint check and migration 851 (849 in the original run). The second also includes batched notification events, early candidate selection and broker recovery changes. Both used one Node API with an in-memory bus. Other local verification overlapped the first run. The second ran without those checks. The workstation was shared, so the difference is observational.

| Trial | Sent / offered | WS by input end | WS after drain | ACK p95 ms | WS p95 / p99 ms | Body p95 ms | Lookup p95 ms | API cores | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First | 17919/18000 | 2681270 | 2681270 | 1786 | 1911 / 4106 | 2110 | 192 | 0.78 | 1873 |
| Second | 17982/18000 | 2680978 | 2684528 | 612 | 753 / 1003 | 981 | 62 | 0.64 | 2135 |

All submitted posts were acknowledged. In the second trial 3,550 deliveries were outstanding at input end and all work drained in 1.48 s. All 27,874 focused reads and 17,982 receipt queries succeeded. Neither trial saw a reset, a close, a duplicate or a wrong recipient. Neither sustained every scheduled submission. The increase in peak memory warrants a longer test. Only one post per 100 went to all 10,000 members.

#### One API loses its Redis connection

A TCP gate cut the second API off from standalone Redis for two seconds, eight seconds into a 40 s phase. Both APIs and the database stayed up. Another 20 s phase followed on the same clients without automatic reconnects. Before replay filtering and peer recovery signals, the 5/s phase saw 1,161 resets and closes. Only 20,157 of 28,146 target deliveries arrived by cutoff and the next phase received 7,457 of 14,920.

| After recovery changes | Submitted / offered | WS by input end / expected | WS p95 ms | Following phase WS p95 ms |
| --- | ---: | ---: | ---: | ---: |
| 5/s | 200/200 | 29840/29840 | 574 | 309 |
| 10/s | 400/400 | 59680/59680 | 2099 | 370 |

Both retests delivered the following phase in full, with no duplicate, wrong recipient, reset or disconnect in either phase. This exercises an interrupted bus link. A killed publisher, a database failover, a long outage beyond the replay limit and synchronized client reconnects remain separate tests.

### Outgoing counts and reader pages (CHAT-174)

The company probe now requests a summary after the first group read, verifies the count and checks that no readers are returned. Set `CHAT_COMPANY_PAGING=1` for 55 focused readers on company posts. After they mark, fetch two pages and check that every expected reader appears once and the author is absent. Run `node --experimental-strip-types --test tests/perf/chat-company.mts` for a small correctness check. Use `CHAT_COMPANY_FULL=1` on a disposable PostgreSQL instance to select the full population.

These local measurements used a separate generator with the same mix, one Node API, PostgreSQL and 10,000 connected members plus one nonmember. Each 100 offers include one all-hands message, nine department posts, 30 team posts and 60 DMs. The generator performs a lookup per post and a summary per group post. This is a mixed HTTP and WebSocket workload. It excludes browser rendering, repeated idle-tab polls and directory card requests.

At 10/s for 40 seconds with 20 focused company readers, both trials submitted 400/400 and delivered 59,680/59,680. WS p95 was 578 ms without summaries and 777 ms with them. The corresponding API CPU was 0.78 and 0.74 cores. One trial per arm cannot isolate the effect of counting. At 20/s for 30 seconds the arms submitted 411/600 and 497/600.

With paging enabled the generator drains between stages. All latency columns are p95 milliseconds measured on submitted work. RSS is sampled peak API memory in MiB.

| Offers/s | Seconds | Submitted / offered | WS at cutoff / after drain / expected | ACK | WS | Body | Summary | API cores | RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 20 | 100/100 | 14,920/14,920/14,920 | 154 | 314 | 776 | 20 | 0.49 | 1078 |
| 10 | 90 | 900/900 | 134,280/134,280/134,280 | 1283 | 1245 | 1538 | 126 | 0.79 | 1753 |
| 20 | 30 | 452/600 | 62,740/63,864/63,864 | 2814 | 4393 | 3624 | 330 | 0.95 | 1748 |
| 50 | 20 | 322/1000 | 55,232/55,854/55,854 | 2845 | 2428 | 3265 | 609 | 0.93 | 1754 |
| 10 | 30 | 300/300 | 44,760/44,760/44,760 | 1039 | 764 | 1234 | 124 | 0.90 | 1774 |

The generator skipped 148 and 678 offers in the overloaded stages. The lower WS latency at 50/s reflects a different admitted workload. Drain times were 823 ms and 2062 ms. No duplicate, wrong audience, reset, close, receipt validation or read failure was observed. Sampled advisory lock waiters rose from 0.48 at 10/s to 1.42 and 1.82 at 20 and 50/s. The API approached one core while over 26 pool slots were idle on average. Profile transaction scheduling and event loop work together. The longest stage here is 90 seconds. The earlier 30-minute run predates the new count and paging workload.

#### Node-API batch experiment

A local Windows x64 release build used the existing napi-rs versions. The service decided eligibility, passed only sorted positions and numeric interval endpoints to Rust and rechecked access before returning. No socket, identity or policy crossed that boundary. A synthetic check compared every result with a naive scan of 9,999 intervals. Each cell is p95 microseconds across 500 calls after 100 warmups. All native columns include the binding call. The last reuses a prepacked input, which the SQL adapter does not supply.

| Window | Node difference array | Rust in chunks of 50 | Rust in one batch | Rust prepacked |
| --- | ---: | ---: | ---: | ---: |
| 20 posts, full coverage | 53 | 423 | 110 | 24 |
| 20 posts, mixed endpoints | 332 | 512 | 144 | 54 |
| 100 posts, mixed endpoints | 849 | 546 | 179 | 109 |

With all 9,999 readers sharing, 200 HTTP pages yielded exactly 9,999 unique readers. Separate 50-post summary trials gave 117 ms Node and 113 ms Rust p95. A second experiment seeded varied ranges and alternated Node, Rust, Rust, Node in one process on the same 50 posts. Every response matched independent expected counts. After three warmup cycles, 50 requests per arm gave median/p95 of 77.1/92.8 ms Node and 74.4/89.5 ms Rust. The synthetic kernel savings are below a millisecond. Timing variation elsewhere can easily exceed that. Keep the Node shortcut for full coverage and one scan per visible batch. The experimental binding stays outside the installation. This comparison tests receipt calculation only.

### Parallel read marks and timeline lookups (RT1, CHAT-174)

The read transaction shares the conversation lock with other readers and takes an exclusive per-member lock. A normal post still excludes every mark in its conversation. Different readers have their own bounded admission queue alongside the posting queue, with a common connection limit. PostgreSQL clears notifications conditionally in the same statement as the cursor advance. A page probes for optional details once, in parallel with reading provider content. Empty pages of reactions, stars and thread metadata no longer each need a round trip.

Local Windows x64, Node 24.14.1, PostgreSQL 15 in WSL, the paging workload above and an independent HTTP and WS generator. The two-API case splits the 30 pool slots evenly and uses Redis. The before arm used a test loader to select the previous exclusive conversation lock and shared admission queue, separate mark and clear statements and ordinary detail queries. All final arms ran without sampling the JS call stack. Earlier profiling showed substantial time writing to PostgreSQL and the sockets. An exploratory turn-based batch of primary credential reads on HTTP failed to improve both 10/s and 20/s, so the existing live-only behavior remains.

Each row follows a drain. The all-hands column counts admitted posts to 10,000 connections. WS counts are distinct expected-recipient deliveries at cutoff, after drain and expected for admitted posts. Times are milliseconds from submission, except drain measured from cutoff. CPU is summed API cores over input, RSS the sum of API sampled peaks in MiB, and waits the mean number of PostgreSQL backends waiting for advisory locks. The generator, database and Redis are outside those CPU and memory figures.

| Arm | Offers/s | Seconds | Submitted / offered | All-hands | WS cutoff / final / expected | ACK p95 | WS p95 | WS p99 | Body p95 | Drain | CPU | RSS | Waits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 10 | 30 | 300/300 | 3 | 44760/44760/44760 | 1061 | 525 | 1413 | 1046 | 35 | 0.70 | 1333 | 0.80 |
| Before | 20 | 30 | 560/600 | 6 | 86333/86372/86372 | 2193 | 2151 | 2943 | 2255 | 681 | 0.97 | 1705 | 1.29 |
| Before | 50 | 20 | 522/1000 | 3 | 54144/55290/55290 | 1814 | 2068 | 2113 | 2513 | 1657 | 0.97 | 1689 | 1.09 |
| Before | 10 | 20 | 200/200 | 2 | 29840/29840/29840 | 516 | 296 | 541 | 668 | 1 | 0.59 | 1708 | 0.20 |
| One API | 10 | 30 | 300/300 | 3 | 44760/44760/44760 | 223 | 291 | 357 | 632 | 3 | 0.59 | 1023 | 0.00 |
| One API | 20 | 30 | 600/600 | 6 | 89520/89520/89520 | 787 | 668 | 799 | 1052 | 67 | 0.90 | 1113 | 0.47 |
| One API | 50 | 20 | 539/1000 | 6 | 73811/86732/86732 | 1758 | 4767 | 5727 | 4094 | 2588 | 1.00 | 1167 | 1.04 |
| One API | 10 | 20 | 200/200 | 2 | 29840/29840/29840 | 471 | 466 | 497 | 802 | 12 | 0.63 | 1173 | 0.80 |
| Two APIs | 10 | 30 | 300/300 | 3 | 44760/44760/44760 | 1479 | 1820 | 1895 | 2271 | 7 | 0.82 | 2055 | 1.67 |
| Two APIs | 20 | 60 | 1198/1200 | 12 | 179026/179036/179036 | 1302 | 913 | 1205 | 1513 | 139 | 1.63 | 2766 | 1.55 |
| Two APIs | 30 | 30 | 726/900 | 9 | 123565/123628/123628 | 2267 | 2256 | 2893 | 2861 | 645 | 1.65 | 2803 | 2.35 |
| Two APIs | 50 | 20 | 600/1000 | 7 | 96269/101020/101020 | 1675 | 3070 | 4206 | 3973 | 2660 | 1.81 | 2564 | 0.83 |
| Two APIs | 100 | 10 | 356/1000 | 4 | 48342/56998/56998 | 1899 | 3179 | 4366 | 3301 | 2777 | 1.77 | 2563 | 1.23 |
| Two APIs | 200 | 10 | 341/2000 | 5 | 61219/67930/67930 | 1498 | 2929 | 4108 | 3404 | 2181 | 1.84 | 2571 | 1.25 |
| Two APIs | 10 | 30 | 300/300 | 3 | 44760/44760/44760 | 715 | 747 | 899 | 1443 | 7 | 1.06 | 2649 | 0.80 |

At 20/s one API submitted all 600 posts and delivered all 89,520 frames. The before arm skipped 40 offers. Both admitted six all-hands messages. At 50/s one API used a full core and admitted six all-hands messages against three before. Neither kept up. A greater final count can coexist with a higher latency when a load generator skips offers. The return to 10/s tests recovery after draining. These were single trials on a shared machine with no CPU pinning.

One exploratory 50/s single-API run recorded a reader assertion failure. The old diagnostic script required the first reader on the first page of 50 and ended the drain early on failure, leaving 228 frames unobserved. The failing assertion was truncated and its cause remains unconfirmed. The runs in the table follow the cursor if needed and keep the drain open after failures. The initial dual-API probe at 20/s for 25 seconds delivered all 74,600 frames at 463 ms WS p95. A longer run is needed before recommending a rate.

In the longer dual-API sequence, 20/s missed two submissions. At 30/s the counter upsert accumulated 36.58 database seconds across 726 calls, including waits. These times can overlap across sessions. At 50/s two APIs admitted 600/1,000, with 101,020 expected deliveries and 96,269 by cutoff. Neither arm qualified for the proposed 50/s gate. In the 100/s and 200/s bursts the generator skipped 644 and 1,659 offers respectively. Across the final table there were no observed duplicates, off-target events, resets, closes or failed read checks. All submitted posts reached every expected recipient after drain. The return to 10/s after 200/s still exceeded 500 ms WS p95. No new 30-minute qualification was attempted at a failing rate. Keep the ordered counter until a replacement proves cursor safety under rollback, failover and mixed-version writers.

### Transactional revisions and web sessions (RT1, AUTH-09, ADP-003, CHAT-031)

On December 13, 2026, repeat the [reader rules workload](#reader-rules-and-writer-placement) on the RT1 worktree based on `871170770`. The lab restored a fresh copy of the same seeded database per run. Each run used all 10,000 WebSockets, the same foreground traffic and the same 1% all-hands mix. One machine hosted the load generator and API processes with PostgreSQL 15 and Redis in local Linux containers. The APIs shared four CPU slots and 30 pool slots. Only multiple APIs used Redis. The cap stayed at 32 unfinished sends and 96 unfinished broadcasts. A skipped offer counts against the target. Keep final authorization enabled for every variant.

After warm-up, offer 50/s then 200/s for 15 seconds each. The candidate also had a 30-second 100/s window after the 200/s drain. All rates are mixed incoming messages per second. ACK/s counts committed replies received during input. Calls per submitted post include other traffic and drain. Cores and RSS cover the participating API processes. ACK, push, body and mark are p95 milliseconds including late completions. The final column gives deliveries observed at the input cutoff divided by the deliveries expected for submitted messages. It excludes unsubmitted offers.

Before already used the [shared input path](../../docs/decisions/0113-shared-authorization-inputs.md). Revisions adds [migration 852](../../docs/decisions/0114-authorization-revisions.md) and validated role inputs. Selected session also reads administration and sign-out information with explicitly selected sessions. Candidate adds sign-out prefetch for the default scope and concurrent group and department reads. The two repeat runs tested the pre-change adapter then the candidate on one API. Node projection and Rust projection both use one experimental PostgreSQL projection lane. Rust projection uses the existing native bitmap and libpq lab adapter. Node serves the sockets and final checks in both. Fused calls count once and instrumentation overhead differs between drivers.

| Version | APIs | Offered/s | Submitted | ACK/s | Calls/post | Cores | RSS MiB | ACK | Push | Body | Mark | Push at cutoff |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 1 | 50 | 746/750 | 49.6 | 84.7 | 0.93 | 1108 | 389 | 467 | 618 | 1266 | 99.99% |
| Before | 2 | 50 | 747/750 | 48.9 | 94.4 | 1.44 | 1684 | 556 | 497 | 670 | 1081 | 99.10% |
| Before | 4 | 50 | 750/750 | 49.9 | 119.2 | 1.99 | 2915 | 293 | 318 | 430 | 761 | 100.00% |
| Before | 1 | 200 | 1529/3000 | 99.9 | 38.6 | 1.01 | 1384 | 627 | 522 | 768 | 1567 | 97.23% |
| Before | 2 | 200 | 1528/3000 | 99.7 | 64.6 | 1.76 | 1882 | 606 | 564 | 803 | 1552 | 95.06% |
| Before | 4 | 200 | 1104/3000 | 71.5 | 100.4 | 3.07 | 3048 | 840 | 977 | 1216 | 2209 | 93.75% |
| Revisions | 1 | 50 | 750/750 | 49.5 | 85.3 | 0.89 | 1155 | 387 | 366 | 495 | 1181 | 99.97% |
| Revisions | 2 | 50 | 750/750 | 49.9 | 105.9 | 1.32 | 1579 | 219 | 229 | 296 | 590 | 100.00% |
| Revisions | 4 | 50 | 724/750 | 46.2 | 118.2 | 1.89 | 2750 | 797 | 848 | 929 | 1448 | 90.62% |
| Revisions | 1 | 200 | 1142/3000 | 74.0 | 39.3 | 1.02 | 1279 | 792 | 1113 | 1288 | 2117 | 97.14% |
| Revisions | 2 | 200 | 1321/3000 | 85.9 | 68.3 | 1.86 | 1704 | 820 | 614 | 897 | 1576 | 99.21% |
| Revisions | 4 | 200 | 1207/3000 | 78.5 | 101.7 | 2.62 | 2936 | 732 | 621 | 835 | 1636 | 94.38% |
| Selected session | 1 | 50 | 749/750 | 49.7 | 81.4 | 0.96 | 836 | 383 | 379 | 542 | 1239 | 99.99% |
| Selected session | 2 | 50 | 750/750 | 49.9 | 103.3 | 1.27 | 1627 | 214 | 323 | 479 | 735 | 100.00% |
| Selected session | 4 | 50 | 750/750 | 49.9 | 115.0 | 2.06 | 3089 | 214 | 289 | 367 | 618 | 100.00% |
| Selected session | 1 | 200 | 1270/3000 | 82.5 | 37.0 | 1.01 | 1074 | 806 | 883 | 1211 | 2023 | 98.52% |
| Selected session | 2 | 200 | 1480/3000 | 96.6 | 61.9 | 1.87 | 1879 | 605 | 530 | 737 | 1475 | 99.72% |
| Selected session | 4 | 200 | 1326/3000 | 86.3 | 99.6 | 3.34 | 3171 | 756 | 636 | 822 | 1684 | 96.25% |
| Candidate | 1 | 50 | 740/750 | 48.9 | 70.6 | 0.92 | 1116 | 555 | 646 | 693 | 1270 | 99.98% |
| Candidate | 2 | 50 | 736/750 | 46.9 | 95.0 | 1.31 | 1698 | 478 | 454 | 796 | 1133 | 99.38% |
| Candidate | 4 | 50 | 750/750 | 49.9 | 109.8 | 1.95 | 3058 | 249 | 349 | 386 | 659 | 100.00% |
| Candidate | 1 | 100 | 2113/3000 | 69.4 | 40.5 | 1.00 | 1721 | 897 | 877 | 1304 | 2103 | 96.56% |
| Candidate | 2 | 100 | 2322/3000 | 76.5 | 64.6 | 1.87 | 1941 | 943 | 803 | 1053 | 1492 | 96.86% |
| Candidate | 4 | 100 | 1923/3000 | 63.4 | 95.5 | 3.05 | 3265 | 1136 | 1116 | 1487 | 2237 | 97.48% |
| Candidate | 1 | 200 | 1033/3000 | 66.7 | 34.8 | 0.96 | 1374 | 1460 | 1208 | 1650 | 2513 | 99.13% |
| Candidate | 2 | 200 | 1525/3000 | 99.5 | 60.5 | 1.95 | 1962 | 650 | 522 | 731 | 1459 | 95.78% |
| Candidate | 4 | 200 | 1227/3000 | 79.7 | 93.7 | 3.11 | 3181 | 939 | 783 | 1042 | 1817 | 94.54% |
| Repeat before | 1 | 50 | 746/750 | 49.5 | 87.5 | 0.95 | 1062 | 331 | 220 | 583 | 978 | 99.56% |
| Repeat before | 1 | 200 | 1362/3000 | 88.9 | 39.2 | 1.00 | 1065 | 684 | 886 | 1040 | 1755 | 98.69% |
| Repeat candidate | 1 | 50 | 750/750 | 49.7 | 78.8 | 0.94 | 909 | 351 | 341 | 461 | 1094 | 99.99% |
| Repeat candidate | 1 | 200 | 1355/3000 | 88.4 | 34.9 | 1.02 | 1184 | 776 | 613 | 942 | 1776 | 99.22% |
| Node projection | 1 | 50 | 750/750 | 49.8 | 74.7 | 1.02 | 905 | 330 | 331 | 444 | 1152 | 99.99% |
| Node projection | 1 | 200 | 1384/3000 | 90.1 | 32.4 | 1.01 | 966 | 752 | 791 | 1042 | 1803 | 98.95% |
| Rust projection | 1 | 50 | 750/750 | 49.3 | 75.7 | 1.00 | 1181 | 391 | 381 | 492 | 1214 | 99.93% |
| Rust projection | 1 | 200 | 1243/3000 | 80.7 | 31.5 | 1.15 | 1377 | 963 | 800 | 1096 | 1906 | 99.36% |

The 200/s gate failed. On the candidate the requests attributed to the send handler accounted for 11.01, 12.16 and 13.04 driver calls per submitted post on one, two and four APIs. Calls outside a traced handler rose from 12.04 to 30.59 to 66.84. On four APIs the latter included about 11.7 configuration, 11.2 membership, 9.1 conversation and 8.9 message lookups per post. These labels come from the first table in each statement. A shared batch can be attributed to its first caller.

During that window mean event loop utilization was about 100%, 99% and 92% across the three topologies. Database samples averaged 0.5, 2.9 and 3.8 active connections, with fewer than one connection on average waiting for a transaction id or advisory lock in each topology. Short bursts can go unseen. The evidence points to work repeated per process and busy application event loops. It cannot identify the exact CPU share of authorization, serialization or fan-out.

The single-API repeat reduced calls per post from 39.2 to 34.9 under 200/s. Acknowledged throughput was 88.9/s before and 88.4/s after. Push p95 fell from 886 to 613 ms and ACK p95 rose from 684 to 776 ms. The first candidate single-API run was considerably slower. These windows show a repeatable reduction in client calls and considerable variation in throughput. Do not infer a stable single-node limit from a short peak.

Across these 35 measured windows all 39,332 submitted messages were acknowledged after drain, all 6,079,928 expected live deliveries were received, and all 75,888 expected foreground bodies and read marks completed. The driver detected no duplicate deliveries, unauthorized deliveries, premature closes or resets. Missed offers hit the outstanding-send cap. None hit the pending-broadcast cap. No candidate topology admitted every offer at 100/s or 200/s. Defer the 30-minute challenge soak until the short gate passes.

With one projection lane the native adapter reported 31.5 calls/post against 32.4 for Node. At 200/s it acknowledged 80.7/s against 90.1/s and used 1.15 cores and 1,377 MiB against 1.01 cores and 966 MiB. The native adapter remains experimental. The counter measures a different driver boundary, and the one-API comparison cannot establish multi-host performance.

### Reader rules and writer placement

RT1, CHAT-015, CHAT-031, CHAT-120, CHAT-174, AUTH-09 and CAT-27, December 13, 2026. The [decision](../../docs/decisions/0112-chat-reader-rules-and-write-batches.md) keeps final authorization, retry keys and commit acknowledgements. This is a single-host development comparison. No configuration met the 200/s gate.

Use the same fixture, load mix, foreground devices, starting cursor, caps and metrics as [the foreground test](#grouped-reads-and-foreground-catch-up-rt1-chat-031-chat-120-chat-174) below. Each topology started with 10,000 live connections, 100,000 direct chats, 10,000 small groups, 100 departments and one all-hands room. The all-hands room accounts for 1% of sends. The generator selected API owners with the gateway hash ring and connected directly. One Windows host ran the processes, with PostgreSQL 15 and Redis in local Linux containers. Each topology shared four application CPU slots and 30 pool connections. Only multiple processes used Redis. Each had a warm-up and successive 15-second windows at 50 and 200/s. Each row is one window. Startup and host load varied, and the first native A trial shared some resources with test work.

Before uses the pre-change working tree and one experimental projection lane. A adds primary-validated rule inputs, concurrent membership proofs, exact configuration tuples, later provider sealing and coalesced marks. It retains one lane. B adds compact role results, a lane per selected writer and the conditional read and outbox statement. Node ordinary uses the changed PostgreSQL repositories with grouped marks and gateway affinity, without the experimental lanes or combined outbox statements. Rust A and B use the native local bitmap and libpq adapter under Node. All processes retain Node sockets and final authorization. Compare Node and Rust within the same letter and node count. A and B are separate experiments.

The driver counted calls through drain per submitted post, including background activity. A fused native call counts once. This differs from SQL statement count and network round trips. Node used client query instrumentation and native used transport counters. Their tracing overhead differs. CPU and RSS exclude the generator, database and broker. ACK/s counts replies during input. Times are p95 milliseconds, including late completions. The cutoff column uses all expected live deliveries for the submitted posts as denominator.

| Version | APIs | Owners | Offered/s | Sent | ACK/s | Calls/post | Cores | RSS MiB | ACK | Push | Body | Mark | Push at cutoff |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 1 | 1 | 50 | 703/750 | 46.67 | 79.38 | 0.87 | 1143 | 764 | 542 | 702 | 1593 | 91.25% |
| Before | 2 | 2 | 50 | 738/750 | 47.93 | 106.02 | 1.49 | 1701 | 570 | 555 | 733 | 1010 | 99.49% |
| Before | 4 | 4 | 50 | 750/750 | 49.47 | 127.28 | 1.98 | 3179 | 212 | 277 | 281 | 658 | 99.96% |
| Node A | 1 | 1 | 50 | 700/750 | 44.8 | 69.48 | 0.91 | 1146 | 852 | 770 | 1023 | 1703 | 99.28% |
| Node A | 2 | 2 | 50 | 737/750 | 47.07 | 105.17 | 1.44 | 1732 | 489 | 524 | 840 | 1134 | 98.64% |
| Node A | 4 | 4 | 50 | 750/750 | 49.8 | 123.57 | 2 | 2702 | 209 | 262 | 292 | 589 | 100% |
| Rust A | 1 | 1 | 50 | 735/750 | 48.73 | 81.88 | 1.17 | 1320 | 433 | 837 | 774 | 1121 | 99.99% |
| Rust A | 2 | 2 | 50 | 710/750 | 46.67 | 95.56 | 1.66 | 1922 | 848 | 675 | 864 | 1288 | 98.26% |
| Rust A | 4 | 4 | 50 | 747/750 | 49.6 | 117.83 | 2.2 | 3239 | 479 | 553 | 595 | 885 | 99.88% |
| Node B | 1 | 1 | 50 | 750/750 | 49.73 | 86.92 | 0.93 | 964 | 364 | 385 | 515 | 1202 | 99.99% |
| Node B | 2 | 2 | 50 | 748/750 | 49.73 | 105.61 | 1.35 | 1543 | 512 | 429 | 641 | 956 | 100% |
| Node B | 4 | 4 | 50 | 750/750 | 49.47 | 122.13 | 2.11 | 2838 | 253 | 441 | 384 | 744 | 99.67% |
| Node B (2 owners) | 4 | 2 | 50 | 727/750 | 48.33 | 117.72 | 2.15 | 2774 | 422 | 493 | 972 | 1263 | 99.99% |
| Node B (1 owner) | 4 | 1 | 50 | 750/750 | 49.93 | 117.13 | 1.78 | 2658 | 268 | 293 | 326 | 610 | 100% |
| Rust B | 1 | 1 | 50 | 750/750 | 49.6 | 87.38 | 1 | 1236 | 292 | 308 | 423 | 1127 | 99.98% |
| Rust B | 2 | 2 | 50 | 750/750 | 49.4 | 103.18 | 1.5 | 1626 | 230 | 372 | 349 | 712 | 99.95% |
| Rust B | 4 | 4 | 50 | 750/750 | 49.53 | 118.83 | 2.09 | 3187 | 279 | 254 | 290 | 743 | 99.82% |
| Node ordinary | 1 | 1 | 50 | 750/750 | 49.2 | 94.14 | 0.91 | 1287 | 276 | 245 | 387 | 1054 | 99.54% |
| Node ordinary | 2 | 2 | 50 | 736/750 | 47.13 | 103.69 | 1.6 | 2128 | 658 | 560 | 772 | 1193 | 99.21% |
| Node ordinary | 4 | 4 | 50 | 750/750 | 49.93 | 127.8 | 2.24 | 2946 | 229 | 329 | 342 | 698 | 100% |
| Before | 1 | 1 | 200 | 1333/3000 | 86.73 | 40.91 | 0.92 | 1487 | 707 | 603 | 836 | 1671 | 97.28% |
| Before | 2 | 2 | 200 | 1428/3000 | 93.33 | 64.57 | 1.87 | 1791 | 647 | 591 | 986 | 1618 | 98.85% |
| Before | 4 | 4 | 200 | 1229/3000 | 79.8 | 106.02 | 3.28 | 3256 | 834 | 813 | 1138 | 2012 | 96.74% |
| Node A | 1 | 1 | 200 | 1028/3000 | 66.4 | 38.63 | 0.98 | 1298 | 1134 | 1657 | 1498 | 2575 | 96.15% |
| Node A | 2 | 2 | 200 | 1509/3000 | 98.6 | 59.07 | 1.89 | 2024 | 666 | 674 | 803 | 1571 | 95.06% |
| Node A | 4 | 4 | 200 | 1099/3000 | 71.4 | 98.98 | 3.23 | 2863 | 1116 | 1078 | 1292 | 1869 | 99.63% |
| Rust A | 1 | 1 | 200 | 1274/3000 | 82.87 | 37.98 | 1.2 | 1472 | 742 | 818 | 1035 | 1794 | 98.63% |
| Rust A | 2 | 2 | 200 | 1261/3000 | 81.93 | 63.48 | 2.17 | 1800 | 925 | 913 | 1332 | 1874 | 99.15% |
| Rust A | 4 | 4 | 200 | 1306/3000 | 84.93 | 100.92 | 3.18 | 3379 | 734 | 686 | 871 | 1885 | 96.63% |
| Node B | 1 | 1 | 200 | 1593/3000 | 104.2 | 36.82 | 1 | 987 | 632 | 655 | 893 | 1645 | 98.01% |
| Node B | 2 | 2 | 200 | 1475/3000 | 96.53 | 64.58 | 1.88 | 1599 | 663 | 673 | 822 | 1697 | 99.5% |
| Node B | 4 | 4 | 200 | 1320/3000 | 85.87 | 105.58 | 3.31 | 2876 | 816 | 759 | 881 | 1741 | 97.79% |
| Node B (2 owners) | 4 | 2 | 200 | 1100/3000 | 71.2 | 104.49 | 2.89 | 2847 | 1069 | 1008 | 1194 | 2112 | 99.54% |
| Node B (1 owner) | 4 | 1 | 200 | 940/3000 | 60.6 | 97.41 | 2.39 | 2741 | 858 | 1003 | 1494 | 2224 | 99.25% |
| Rust B | 1 | 1 | 200 | 1562/3000 | 102.07 | 36.45 | 1.25 | 1506 | 618 | 495 | 724 | 1547 | 99.53% |
| Rust B | 2 | 2 | 200 | 1494/3000 | 97.53 | 63.87 | 2.2 | 1776 | 571 | 596 | 764 | 1574 | 99.49% |
| Rust B | 4 | 4 | 200 | 1072/3000 | 69.47 | 102.66 | 2.64 | 3337 | 918 | 778 | 1051 | 2026 | 98.71% |
| Node ordinary | 1 | 1 | 200 | 1375/3000 | 89.6 | 40.46 | 1 | 1402 | 582 | 894 | 1051 | 1794 | 99.27% |
| Node ordinary | 2 | 2 | 200 | 1505/3000 | 98.2 | 66.97 | 1.89 | 2124 | 531 | 584 | 761 | 1539 | 95.29% |
| Node ordinary | 4 | 4 | 200 | 1301/3000 | 84.67 | 111.14 | 3.29 | 2791 | 774 | 694 | 855 | 1831 | 94.8% |

At 200/s the ordinary Node driver made 55,632, 100,784 and 144,596 calls on one, two and four processes. The two-process run submitted 1,505 of 3,000 offers and acknowledged 1,473 before cutoff. At that point 222,799 of 233,816 live deliveries had arrived. Drain took another 1,828 ms. Moving to four processes raised calls outside traced HTTP requests from 43.79 to 82.02 per submitted post. Calls traced to the send request rose from 10.20 to 13.43. These are execution contexts. Shared requests may be charged to their first caller.

At 200/s the Node B processes issued 517, 965 and 1,200 projection calls for 1,593, 1,475 and 1,320 submitted posts. That is about 3.08, 1.53 and 1.10 posts per call. Calls outside a traced HTTP request grew from 12.51 to 41.58 to 76.80 per post. They include background work and shared reads. Trace attribution alone cannot identify them all as authorization. SELECT groups classified by their first table included 6.72, 11.91 and 18.92 membership calls per post and 2.22, 6.69 and 17.49 configuration calls per post. Mean event loop utilization reached 100%, 99% and 90%.

The top admission statement consumed 14.89 cumulative seconds on four Node A processes and 4.50 on four Node B processes. These overlapping database durations include execution and waiting. Several settings changed together. The difference cannot be attributed to a single change. Routing all writes to two owners or one owner on the four processes reduced ACK/s further. Rust B lowered single-process push latency at higher CPU and RSS. It did not restore scaling.

All submitted posts received a reply after drain. All expected live deliveries, including cross-process deliveries, and all expected foreground bodies and marks completed. The driver observed no duplicate deliveries, leaks, resets or premature closes. Every skipped offer met the limit of 32 outstanding sends. The limit of 96 pending broadcasts never fired. Work outside the send handler still competes for CPU and primary connections. The 200/s runs dropped offers at the admission cap, so these delivery fractions do not establish capacity. The short gate failed and a 30-minute acceptance run was deferred.

To repeat the application path with the [company probe](chat-company.mts), set CHAT_COMPANY_FULL=1, CHAT_COMPANY_PAGING=1, CHAT_COMPANY_STAGE=client, CHAT_COMPANY_BATCH_READS=1 and CHAT_COMPANY_PG_CALLS=1. Set CHAT_COMPANY_NODES and CHAT_COMPANY_WRITERS separately. Use CHAT_COMPANY_DIRECT=1 with an isolated CHAT_COMPANY_REDIS for multiple nodes. Run `node --test tests/perf/chat-company.mts` with CHAT_LOAD_RATE and CHAT_LOAD_SECONDS. Use the [native setup](../../engines/PLAN.md#rt1-native-postgresql-transport) for the optional driver. A missing sample from a linked peer leaves the aggregate query count unset. The local lab used a separate generator, fixed CPU affinities, an already populated fixture and per-request traces. The repository probe includes its generator in the first process. Its raw resource figures are not directly comparable.

### Grouped reads and foreground catch-up (RT1, CHAT-031, CHAT-120, CHAT-174)

On 2026-12-13 the local Windows probe compared the working tree before and after the read changes. Both revisions already had scoped writers, batched credentials, receipt policy, directed delivery and the single-message focused view. These are development measurements on the same host, not independent machines. A complete release run still requires the short gate and a 30-minute soak.

Use the company probe in the [focus stage](#focused-chat-delivery-and-role-placement-rt1-cat-27-chat-015-chat-174). Restore the same 10,000 online accounts and their 100,000 direct conversations, 10,000 ten-person groups, 100 departments of 500 and one all-hands room. For each 100 sends use 60 direct, 30 small, 9 department and 1 all-hands post. Rotate 1, 1, 5 and 55 foreground readers respectively. Check the body, mark, receipt summary and paged reader lists. Other connections receive events. The driver runs the timeline scheduler and simulates rendering. It does not run the sidebar in 10,000 browsers.

A separate driver used the restored all-hands cursor at 170. Each topology started from a fresh database and processes. Allow four logical processors for the integrated Node applications in total, one embedded worker, a total of 30 PostgreSQL connections and one write admission lane unless stated. Route posts and marks by conversation. Use Redis only for multiple processes. This uses the experimental Node PostgreSQL projection and ordinary read mark transactions. Warm up before running 50/s then 200/s, each for 15 seconds. No additional broker, retained authorization, special gateway or native database driver was used.

The driver stops submitting when 32 sends or 96 incomplete broadcasts are outstanding. Count every skipped offer. ACK/s counts replies before the end of input. Latencies are p95 in milliseconds from actual submission, including eventual completions. The body time ends at the simulated render. The read time includes batching and the response to the mark. PostgreSQL calls count application driver queries from the start of input through drain, including commands, rechecks and background work. Divide by submitted posts. CPU is the mean number of cores over input. RSS sums process peaks in MiB. Both exclude the database, broker and driver. A and B are separate trials. Each row reports its own percentiles.

| Version | APIs | Offered/s | Submitted | ACK/s | Calls/post | CPU | RSS | ACK | Push | Body | Read |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before | 1 | 50 | 749/750 | 49.67 | 105.26 | 0.95 | 1148 | 410 | 387 | 567 | 1199 |
| After | 1 | 50 | 750/750 | 49.93 | 94.69 | 0.91 | 1149 | 295 | 295 | 423 | 1103 |
| Before A | 2 | 50 | 750/750 | 49.8 | 126.06 | 1.54 | 1957 | 299 | 359 | 429 | 1120 |
| Before B | 2 | 50 | 750/750 | 49.6 | 129.43 | 1.44 | 1900 | 221 | 227 | 323 | 1034 |
| After A | 2 | 50 | 746/750 | 48.27 | 97.11 | 1.56 | 1604 | 685 | 572 | 784 | 1072 |
| After B | 2 | 50 | 750/750 | 49.8 | 109.4 | 1.48 | 1633 | 395 | 343 | 530 | 807 |
| After | 4 | 50 | 750/750 | 49.87 | 124.48 | 2.29 | 2659 | 359 | 412 | 505 | 852 |
| Four lanes | 4 | 50 | 750/750 | 49.8 | 128.45 | 1.91 | 3140 | 195 | 304 | 274 | 590 |
| Before | 1 | 200 | 1034/3000 | 66.8 | 55.8 | 0.99 | 1350 | 1022 | 1431 | 1918 | 2616 |
| After | 1 | 200 | 1460/3000 | 95.2 | 38.29 | 1.02 | 1416 | 661 | 565 | 834 | 1667 |
| Before A | 2 | 200 | 1358/3000 | 88.4 | 81.25 | 1.9 | 2122 | 614 | 463 | 748 | 1490 |
| Before B | 2 | 200 | 1263/3000 | 82.07 | 81.05 | 1.85 | 1925 | 791 | 621 | 870 | 1679 |
| After A | 2 | 200 | 1532/3000 | 100 | 62.54 | 1.84 | 1745 | 550 | 515 | 658 | 1501 |
| After B | 2 | 200 | 1428/3000 | 93.07 | 65.09 | 1.91 | 1880 | 624 | 652 | 804 | 1415 |
| After | 4 | 200 | 1298/3000 | 84.4 | 108.66 | 3.26 | 2766 | 829 | 801 | 1019 | 2002 |
| Four lanes | 4 | 200 | 978/3000 | 63.07 | 111.94 | 3.23 | 3297 | 1101 | 976 | 1272 | 1952 |

The eight optimized one-lane windows (15 seconds each) delivered **1,340,542** expected events and completed **16,780** foreground reads for the admitted posts after drain. There were no wrong recipients, duplicate deliveries, unexpected closes, resets or failed checks. No trial passed the challenge. At 200/s the 32 outstanding sends were the binding driver limit. Zero missing events after drain does not mean all scheduled sends were admitted.

For the two APIs at 50/s the two control windows issued 770 timeline requests and 770 activity requests in total. The two optimized windows issued nine of each. At 200/s the counts were 1,527 and 916 of each respectively. Catch-up helps short gaps. Once the gap exceeds 16 visible rows, the 64 KiB budget is exceeded or 32 preparations are busy, the ordinary page remains necessary. Reducing HTTP calls did not reliably reduce push latency. The group of ready readers is smaller on each additional API. Per-process membership, configuration and resource reads accumulate across the cluster.

At 200/s the two application event loops were busy for 99–100% of the input interval. Per post, membership query calls rose from 11.7 across the two processes to 18.9 across four. Configuration calls rose from 6.6 to 18.0. The four applications used 3.26 cores for 84.4 ACK/s. On four processes a second trial with four admission lanes instead of one reduced cumulative time in the top advisory lock statements from 21.37 s to 10.47 s, while ACK/s fell to 63.1. Those statement durations overlap across sessions and the two trials admitted different numbers of posts. They do not measure pure lock wait or explain the latency by themselves. Keep the existing ordered commit and final authorization checks.

A 2 ms or 5 ms delay applied to ordinary primary lookups in diagnostic runs reduced queries but increased push latency. The final build collects through the current poll phase. Earlier catch-up trials using the older client scheduler fell back to HTTP and are excluded. The corrected probe verified the page cursor, rendered message and marks. One focused view consumes the hint until the device sends the next cursor.

A separate two-process run without per-query tracing ran three 30-second windows on a single advancing history. The results were 49.7, 83.0 and 85.2 ACK/s at 50, 100 and 200/s. It admitted 1,500/1,500, 2,502/3,000 and 2,587/6,000 offers. Push p95 was 469, 628 and 738 ms. CPU rose from 1.42 to 1.90 cores and summed peak RSS rose from 1,850 to 2,397 MiB. This run also misses the gate. Its different duration and growing history do not isolate instrumentation cost.

### Focused Chat delivery and role placement (RT1, CAT-27, CHAT-015, CHAT-174)

On 2026-12-13 the discuss-stage challenge was 3,000 mixed company messages in 15 seconds. Every offer must be submitted and acknowledged, every expected recipient must receive the event, and all planned reads and receipt checks must complete. Require zero wrong recipients, duplicates, disconnects, resets or errors and push p95 at most 200 ms from both the scheduled time and the actual send. All trials missed the gate. The 30-minute soak remains pending.

#### Reproducing the checks

Use [the company probe](chat-company.mts) with a disposable PostgreSQL database. Set `CHAT_COMPANY_FULL=1`, `CHAT_COMPANY_PAGING=1`, `CHAT_LOAD_RATE=200`, `CHAT_LOAD_SECONDS=15`, `CHAT_LOAD_PUSH_P95_MS=200` and `CHAT_COMPANY_PENDING=32`. Run `node --experimental-strip-types --test --test-concurrency=1 tests/perf/chat-company.mts`. Select a stage below. Check each result even when the assertions fail on skipped offers.

- `full` exercises every diagnostic HTTP read, mark and receipt check individually.
- `client` replaces the foreground reader with [the page scheduler](../../modules/chat/client/arrivals.ts). The [driver](chat-reader.mts) simulates rendering, merges repeated timeline and read work, and requests activity when needed. It still exercises receipt lookups, group counts and the all-hands reader pages. It does not run 10,000 browsers. It changes the foreground readers before each post.
- `focus` additionally sends the active device's conversation and cursor. Only the receiving Live node builds the optional plain-text view and activity after authorization. It repeats the access check before delivery. No body or private activity goes through the shared event, Redis or replay. A gap, ineligible content or a busy resolver leaves the ordinary HTTP page path available. Only rendering can trigger the later read mark.

For a role split set `CHAT_COMPANY_NODES=4`, `CHAT_COMPANY_LIVE=2`, `CHAT_COMPANY_WRITERS=2`, `CHAT_COMPANY_DIRECT=1`, `CHAT_COMPANY_BATCH_READS=1` and `CHAT_COMPANY_REDIS` for an isolated test bus. Use one process without Redis for the single-server control. For the experimental PostgreSQL projection use `WORKSPACE_TEST_PG_PROJECTION=1`, `WORKSPACE_TEST_PG_LANES=1` and `WORKSPACE_TEST_PG_READS=0`. Keep the ordinary Node PostgreSQL driver throughout this comparison.

The measurement harness used a separate driver, a restored fixture with existing history, a four-message warmup and fresh databases per arm. It used PostgreSQL 15 with 30 pooled connections in total, Redis 7.2 for the multi-process arms, stable conversation ownership across writers and directed delivery. API zero also ran the worker. There were 10,000 accounts online, 100,000 direct conversations, 10,000 ten-person groups, 100 departments of 500 and one all-hands room. Each 100 admitted posts contained 60 direct, 30 small-group, nine department and one company post. The driver opened the timeline on one, one, five and 55 receiving devices respectively. It kept the admitted prefix and counted every missed deadline against the result. The maximum of 96 incomplete broadcasts was independent of the pending HTTP limit. A connection outside the audience watched for stray events.

The lab's warm reader started at the restored all-hands position 170. The standalone probe builds new rooms. A position of zero on a restored room can read through several historical pages. Exclude the first mislabeled warm attempts after checking the requested cursors. Do not compare them with the corrected trials. Local scheduler arms used 15 seconds at 50/s followed by 15 seconds at 200/s. The remote driver went directly to 200/s after warmup. Only compare like stages and drivers.

#### Admission and CPU budget

Each row below uses the full diagnostic stage at 200/s. The pending and broadcast columns count offers hitting a limit and can overlap. The split shares the indicated CPU affinity across both APIs and both Live processes. The eight logical processors include sibling threads. The generator and database were outside this affinity.

| Processes | Logical CPUs | Pending cap | Submitted | Pending hits | Broadcast hits | ACK/s | Push p95 ms | Body p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 API | 4 | 32 | 1198 | 1802 | 0 | 77.7 | 593 | 866 |
| 2 API | 4 | 64 | 1182 | 925 | 932 | 75.0 | 2342 | 3130 |
| 2 API | 4 | 128 | 887 | 0 | 2113 | 53.7 | 3492 | 3655 |
| 2 API | 4 | 256 | 1061 | 0 | 1939 | 67.1 | 2861 | 3286 |
| 2 API + 2 Live | 2 | 32 | 746 | 779 | 1482 | 48.1 | 4922 | 4491 |
| 2 API + 2 Live | 4 | 32 | 777 | 1984 | 239 | 49.8 | 2256 | 2510 |
| 2 API + 2 Live | 8 | 32 | 937 | 1921 | 145 | 60.3 | 2405 | 2458 |

With a pending cap of 128 or 256 the broadcast limit accounts for every skipped offer. Increasing the number of outstanding requests made the tail longer. Keep the default of 32 for the remaining probes.

A separate instrumented two-API run collected 10,477 CPU samples including idle. Leaf samples in `writeBuffer` and `writev` accounted for 19.1% and 13.2% respectively. They cover several transports including PostgreSQL and WebSockets. Garbage collection accounted for 2.4%. The allocation sampler estimated 5.46 GiB allocated over the window including collected objects. Identity resolution, PostgreSQL row handling and delivery contributed to this churn. This estimate measures allocation traffic, independent of resident memory. Instrumentation was off for the timing comparisons.

#### Delivery and resources

These rows show 200 offers/s. ACK/s counts responses by the 15-second cutoff. Event counts show received by cutoff, after draining and expected for submitted messages. The driver allowed up to 20 seconds for drain. Body p95 includes timeline fallback. Cores sum sampled application process usage and MiB sums process peak RSS. For native experiments add process CPU through drain and the larger of the start and end working sets. These are approximate totals. They exclude the generator, relay, Redis and PostgreSQL.

| Driver and processes | Reader | Submitted | ACK/s | ACK p95 ms | Push p95 ms | Scheduled p95 ms | Body p95 ms | Events | Views / reads | Pages | Cores | MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| Local, 1 Node | focus | 953 | 61.4 | 1024 | 2569 | 2571 | 2868 | 140740/146994/146994 | 1169/1837 | 653 | 0.99 | 1414 |
| Local, 1 Node + Rust shared | focus | 1096 | 71.0 | 752 | 2469 | 2471 | 2400 | 158216/164096/164096 | 1273/2086 | 798 | 1.84 | 1406 |
| Local A, 2 Node | client | 739 | 47.1 | 1884 | 1536 | 1542 | 2302 | 114984/116596/116596 | 0/1439 | 1439 | 1.91 | 1924 |
| Local A, 2 Node | focus | 1124 | 73.3 | 823 | 636 | 642 | 951 | 174034/175210/175210 | 1501/2176 | 675 | 1.93 | 1605 |
| Local B, 2 Node | focus | 1188 | 77.1 | 761 | 639 | 642 | 941 | 177872/178486/178486 | 1571/2264 | 693 | 1.84 | 2305 |
| Local B, 2 Node | client | 1156 | 74.9 | 756 | 622 | 624 | 933 | 175220/177346/177346 | 0/2224 | 2224 | 1.85 | 1923 |
| Local, 2 API + 2 Live | focus | 979 | 63.1 | 737 | 1567 | 1576 | 2468 | 145085/148114/148114 | 994/1871 | 867 | 2.88 | 3159 |
| Local, 2 Node + Rust compact | focus | 1062 | 68.7 | 957 | 1256 | 1260 | 1440 | 160415/162454/162454 | 1321/2040 | 711 | 2.24 | 1773 |
| Local, 2 Node + Rust shared A | focus | 1062 | 68.8 | 821 | 736 | 739 | 1053 | 160412/162454/162454 | 1398/2040 | 642 | 2.20 | 2361 |
| Local, 2 Node + Rust shared B | focus | 1121 | 72.6 | 796 | 742 | 750 | 972 | 163828/175196/175196 | 1478/2173 | 695 | 2.28 | 1812 |
| Remote, 2 Node | client | 782 | 50.0 | 1668 | 1469 | 1488 | 2055 | 117424/118778/118778 | 0/1498 | 1498 | 1.28 | 1805 |
| Remote, 2 Node | focus | 725 | 46.2 | 1960 | 1663 | 1672 | 1927 | 104403/115540/115540 | 1020/1417 | 397 | 1.31 | 1802 |
| Remote, 2 API + 2 Live | focus | 936 | 60.3 | 1245 | 1174 | 1180 | 1327 | 143175/146422/146422 | 1293/1816 | 523 | 2.03 | 2723 |

The two local Node pairs ran in opposite order. For A, focused views moved push p95 from 1,536 to 636 ms. For B, the ordinary reader got 622 ms and focused delivery got 639 ms. There is no repeatable latency gain. What repeated was fewer foreground calls. Views supplied 1,501/2,176 and 1,571/2,264 reads, leaving about 31 timeline fetches per 100 reads in both trials. Marking still used 2,176 and 2,264 requests. Switching readers for each post limits coalescing. In the two local focused pairs both Node event loops were each above 98% utilization and PostgreSQL averaged under one advisory-lock waiter. Neither metric rules out database round-trip or commit cost.

At 50/s one local split submitted all 750 posts. It acknowledged 749 and delivered 117,138/117,140 events before cutoff. Push p95 was 388 ms. A complete drain on its own does not qualify a rate.

The Rust compact control and both shared-frame trials ran one local WebSocket process per API. The experimental transport stores a common deadline per block when possible, shares a pre-encoded unmasked text frame within an approved batch, and bounds the bytes and readers in flight. A private view is encoded separately. Expiry still limits the write and a partial frame cannot be retried on the same stream. With one Node process the shared worker raised ACK/s from 61.4 to 71.0 while CPU rose from 0.99 to 1.84 cores. Push p95 remained above 2.4 seconds. With two Node processes the shared version improved the tail over the single older Rust trial. Neither two-API shared run beat the two focused Node controls on throughput or push p95. Keep it out of the default package. A production release would still need transport integration, recovery tests and six-platform validation.

The remote rows place only the generator on a second physical Windows machine. The database, bus and application roles remained on the first machine. The authorized test link multiplexed synthetic TCP connections over encrypted HTTP/2 with four sessions per application process. All application processes used a combined budget of four logical processors in this table. The dual-API trials assigned two of those logical processors to each API. Its forwarding cost, the number of sessions and network latency affect the result. Two dedicated Live processes raised ACK/s by 30.4% over two combined processes in that remote sample. With a local driver the split lost throughput. In the remote two-API control, the ordinary reader reached 50.0 ACK/s at 1,469 ms versus focused delivery at 46.2 ACK/s and 1,663 ms. Fewer HTTP calls did not translate into a faster end-to-end path there. These short measurements cannot establish horizontal scaling across hosts. Transport resets during test shutdown or a timed window and interrupted SSH runs were excluded and retried. Some earlier diagnostics shared the development host with compilation. Runtime variation is visible even in the local pairs.

Across the 21 retained 200/s windows, including the extra remote full-stage diagnostic (40.3 ACK/s, 1,667 ms), 20,347 of 63,000 offers were submitted. After drain the harness accounted for all 3,124,820 expected events and 39,151 planned reads for these submissions. It recorded zero duplicates, wrong recipients, send failures, read failures, resets or unexpected closes in these windows. This aggregate checks accounting only. The workloads and placements differ.

For the next comparison keep the real number of focused readers fixed per conversation, separate the generator from the application hosts and hold the transport budget constant. Measure read-marker commits, receipt queries and event-loop time independently before increasing write concurrency. Preserve the authorization decision at delivery and rerun the short gate before starting a soak.

### Isolating writes, final authorization and delivery (RT1, CAT-27, CHAT-015, CHAT-174)

Use `CHAT_COMPANY_STAGE` with [the company probe](chat-company.mts). Each run warms up and resets counters before measurement. Choose a single stage per run. Keep the offered mix, admission caps, database contents, CPU budget and online population fixed when comparing variants within a stage.

| Stage | Work performed |
| --- | --- |
| `write` | Real HTTP posts, persistence and publication, no open client sockets. Omit the push latency target. |
| `push` | Inject synthetic envelopes through a private in-process test bus, with real connected sessions, live checks and sockets. One server. First confirm subscriptions outside the timed window. No HTTP write acknowledgements. |
| `notify` | Real write and WebSocket delivery. |
| `read` | Also request the timeline and activity for every focused reader. |
| `mark` | Also mark the message read. |
| `full` (default) | Also query receipts, group counts and, with `CHAT_COMPANY_PAGING=1`, the full reader pages. |

The Windows lab used the [same population, roles and machines](#grouped-postgresql-projections-and-two-physical-hosts-rt1-cat-27-chat-015-chat-174) with 30 pooled PostgreSQL connections across two API processes, concurrent live delivery, one worker, conversation affinity and directed Redis publication. The single-process controls use a single application pool. The generator and application ran in separate processes. Each arm restored the fixture. The full runs used a warm-up, then 50 and 200 offers/s for 15 seconds each. Write controls started at 100/s for 10 seconds. Other isolated controls went straight to 200/s after warm-up. Low-priority build or verification tasks overlapped some runs. The application masks did not isolate memory, storage or the generator.

The table covers 200 offers/s. The first column of counts shows admitted posts out of 3,000. HTTP acknowledgements/s use only the 15-second window. Latencies use admitted messages, including the drain. CPU in cores and resident memory in MiB are for the application processes including any Rust socket process. They exclude the generator, database, Redis and SSH.

| Stage and variant | Admitted | ACK/s | ACK p95 ms | Push p95 ms | Body p95 ms | Cores | MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Write, Node driver | 3000 | 199.3 | 56 | n/a | n/a | 0.90 | 920 |
| Write, native PostgreSQL | 3000 | 199.5 | 46 | n/a | n/a | 1.06 | 684 |
| Notify, Node | 2343 | 154.5 | 281 | 282 | n/a | 1.86 | 2106 |
| Read, Node | 1344 | 87.9 | 831 | 667 | 1283 | 1.95 | 1835 |
| Mark, Node | 1426 | 93.0 | 539 | 414 | 698 | 1.98 | 1983 |
| Full, Node A | 1212 | 78.7 | 872 | 686 | 1146 | 1.92 | 2235 |
| Full, Node B | 1055 | 68.3 | 930 | 737 | 1023 | 1.90 | 1773 |
| Full, Node C | 945 | 60.9 | 1091 | 1007 | 1380 | 1.91 | 2048 |
| Full, prior Rust sockets A | 755 | 48.4 | 1881 | 2633 | 2997 | 2.62 | 2465 |
| Full, prior Rust sockets B | 771 | 49.3 | 1970 | 2250 | 2630 | 2.46 | 2553 |
| Full, compact Rust sockets A | 1006 | 64.9 | 1149 | 1047 | 1551 | 2.29 | 1877 |
| Full, compact Rust sockets B | 960 | 61.9 | 955 | 1265 | 1447 | 2.29 | 2175 |
| Full, sliced rechecks | 1022 | 66.0 | 845 | 686 | 1186 | 1.82 | 2329 |
| Full, reader snapshot | 914 | 58.9 | 1302 | 1097 | 1545 | 1.94 | 1843 |
| Full, both changes | 953 | 61.5 | 1041 | 693 | 1207 | 1.92 | 1863 |
| Full, both and native database and index | 1042 | 67.4 | 911 | 829 | 1174 | 2.15 | 2157 |
| Full, two hosts, Node | 478 | 29.7 | 2736 | 1739 | 3712 | 0.80 | 1573 |
| Full, two hosts, both changes | 514 | 32.1 | 2719 | 1852 | 2892 | 0.84 | 1521 |

In the separate single-process replay the driver injected envelopes over local IPC and bypassed HTTP writes. The authorization control used a counting sink immediately before the final socket write. It checked each approved recipient against the expected audience. It handled all 447,600 decisions with p95 of 62 ms and 0.45 application cores. The other controls measured actual WebSocket arrivals. A replay submission is an injected event. A decision at the counting sink does not count as a socket arrival. The in-tree `push` stage uses an in-memory bus for the corresponding socket test.

| Replay transport | Submitted | Arrived by cutoff | After drain | Push p95 ms | Cores | MiB | Pipe bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node | 2,126 | 314,442 | 324,422 | 836 | 0.90 | 980 | n/a |
| Rust, previous | 2,258 | 341,478 | 341,478 | 1,316 | 2.23 | 1,075 | 6,021,112 |
| Rust, compact | 2,965 | 446,346 | 446,446 | 291 | 1.47 | 1,131 | 3,603,511 |

The compact prototype groups up to 1,024 approved slots by payload, sends the earliest grant expiry once, batches pipe writes and includes staged work in pressure accounting. After pressure it waits for the pipe to drain and both reader and byte counts to fall below half the high-water marks. The live hub still checks the session, policy and reader for every delivery. Capacity waits require renewed checks. Expired grants cannot authorize a write. An earlier compact replay failed during warm-up because the lab injector lacked a handler. The table uses the corrected run.

Across the three Node controls, both API event loops were busy 99–100% of the time at 200/s. PostgreSQL samples averaged 0.75–1.06 connections waiting for advisory locks. The generator skipped 1,788–2,055 offers at its 32 outstanding send limit in these controls. It never hit 96 unfinished broadcasts there. At 50/s, Node admitted 697–750 of 750 with push p95 of 323–649 ms. The compact socket variants admitted 743–750 with p95 of 364–604 ms. All admitted posts in these runs reached the intended set after draining. There were no observed wrong recipients, duplicates, resets or disconnects.

The compact replay skipped 35 offers. The full workload also missed the challenge. Reversing the order of the Rust transports kept the direction of the improvement. Compared with Node the compact path had overlapping throughput, higher application CPU and higher push p95. A 100% post-drain delivery rate for admitted messages says nothing about the skipped offers. Do not subtract percentiles across stages or treat the difference between read and mark as a negative cost. The number of admitted company messages varies. The split suggests profiling timeline and activity queries, serialization, receipt lookups and queueing under simultaneous reads before moving write ownership to Rust. The standalone write result cannot predict the cost of a full workload.

The two experimental server changes spread credential checks over eight ticks or combined active member roles and current room policy in one primary query. Neither earned a default change. Cross-host measurements share one SSH connection for the remote traffic. Repeat on a direct test network with an independent generator before sizing a cluster. Single-host installation needs no new service. No 30-minute challenge run was started.

### Grouped PostgreSQL projections and two physical hosts (RT1, CAT-27, CHAT-015, CHAT-174)

The discuss stage needs both a durable send and a readable message for every eligible device. The challenge is 200 mixed company posts/s for 15 seconds, all 3,000 admitted and acknowledged, all planned deliveries and reads completed, no unauthorized delivery, duplicate, reset or disconnect, and p95 within 200 ms from both scheduled and actual submission. No arm qualified. This is a short qualification test. Run a 30-minute soak only after the short gate passes.

Repeat the [company workload](#coordinating-writers-and-routing-redis-events-rt1-cat-27-chat-015-chat-174) on the working tree at `641264775`. Use fresh restored PostgreSQL 15 databases, 30 application connections in total, Redis 7.2 for multiple processes and a separate generator. Connect 10,000 members and one outsider per socket server. Seed 100,000 pairs, 10,000 ten-person teams, 100 departments of 500 and one company room. The 60/30/9/1 mix needs 14,920 socket deliveries per 100 submitted posts. A company message has 55 focused readers. Exercise HTTP reads, marks and paged receipts concurrently. This mix puts 30 company messages in a fully admitted challenge window. A pure stream of 200 company messages/s would need two million socket deliveries/s.

Send one warmup of each kind. Most local arms use 20/s for 10 seconds, 50/s for 20 seconds, 200/s for 15 seconds and 10/s for 10 seconds. Two-process arms run 10/s, 50/s and 200/s for 10, 20 and 15 seconds. The final four-process wide arms use the last two rates only. Allow up to 20 seconds to drain. Skip an offer at 32 unanswered posts or 96 incomplete broadcasts, or after a reset or disconnect. An omitted offer fails the test and has no latency sample. The later two-host pinning and wide four-process tests followed an SSH interruption and a restore of the same template. The first pinned tests overlapped low-priority repository checks on the driver. Keep the same sequence of conversation types for the admitted prefix. Compare the company counts as well as latencies.

On Windows x64 the generator runs on logical processors 8 through 19. The local OWS processes share logical processors 0, 2, 4 and 6 on an i7-13700H with Node 24.14.1. Each two-process arm assigns two logical processors per API. In the SSH arms the second allocation is on an i7-14700 with Node 24.16.0. The second host uses an isolated source overlay and its existing dependency store. Both hosts have other activity. The primary and Redis run in WSL on the first host. The CPU masks constrain application processes, without reserving physical cores or isolating the stores. Different processors, available memory, library installations, network conditions and tunnel overhead confound physical scaling.

- **base** uses the previous grouped writers. **commit** opts into [one final SQL statement](../../docs/decisions/0109-chat-scoped-writers.md) for chat projection and outbox, with the session lifetime membership lookup folded into the credential query. **repeat** repeats the single-process arm after the socket build. The first native single-process run overlapped compilation.
- **node** uses the existing PostgreSQL client. **rust** adds native PostgreSQL I/O including the final statement and commit on one lease, plus native candidate selection. The host retains policy, validation and the final per-device decision. **ws-flow** also uses the separate socket prototype with bounded credits, a one-second transit reserve and a second authorization after waiting. **split** places sockets on two dedicated Live processes alongside two API processes. Otherwise APIs also own sockets. API zero includes the worker.
- **lane** adds one transaction gate before the usual locks. **two-lanes-pair** uses two gates and two writer APIs. **wide** combines projected read marks with up to 512 concurrent live credential checks and groups live credential reads through the poll phase. This comparison cannot isolate the contributions of those two changes.
- **ssh** forwards the second API and 5,000 member connections. **near** keeps both send and read-mark writes on the first API. The other two-process arms assign those writes by conversation. All arms keep read requests distributed, direct incoming requests to the selected API without an extra gateway hop and retain final authorization.

The last number in each arm is the OWS process count. The table shows the challenge window for every arm and selected lower rates. ACK/s counts acknowledgements by cutoff. Delivery counts are at cutoff, after drain and expected for submitted messages. Company counts submitted all-hands posts. All p95 values are milliseconds. CPU is summed application cores, including Rust threads. RSS sums process peaks in MiB. For the separate socket executable add CPU sampled through drain and the higher RSS of the two endpoint samples. This can miss transient peaks. Exclude the generator, SSH, tunnel helpers, Redis and PostgreSQL. Waiters average advisory, transaction id and tuple waits observed on the server.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| node-base-1 | 200 | 1087/3000 | 70.4 | 11 | 155132/163564/163564 | 863 | 2399 | 2401 | 2239 | 1.00 | 1639 | 0.19 |
| rust-base-1 | 200 | 1013/3000 | 65.5 | 11 | 142481/159746/159746 | 1016 | 2723 | 2724 | 2738 | 1.25 | 1248 | 0.24 |
| node-base-4 | 200 | 950/3000 | 61.2 | 10 | 136552/146980/146980 | 1183 | 958 | 961 | 1515 | 3.21 | 2821 | 0.56 |
| rust-base-4 | 200 | 911/3000 | 58.6 | 10 | 134064/144822/144822 | 1191 | 992 | 995 | 1388 | 3.32 | 2905 | 0.81 |
| node-commit-1 | 200 | 988/3000 | 63.8 | 10 | 147173/148646/148646 | 889 | 2035 | 2036 | 2220 | 1.02 | 1165 | 0.00 |
| rust-commit-1 | 200 | 824/3000 | 52.9 | 9 | 113558/130450/130450 | 1089 | 3684 | 3686 | 3755 | 1.28 | 1341 | 0.06 |
| node-commit-lane-4 | 200 | 962/3000 | 62.1 | 10 | 146420/147534/147534 | 1002 | 823 | 825 | 1291 | 3.21 | 3021 | 1.07 |
| rust-commit-lane-4 | 200 | 769/3000 | 49.1 | 8 | 116842/118222/118222 | 1247 | 1119 | 1131 | 1621 | 2.73 | 3365 | 0.81 |
| rust-commit-two-lanes-pair-4 | 200 | 647/3000 | 41.0 | 7 | 100800/102206/102206 | 1522 | 1118 | 1123 | 1724 | 2.95 | 2977 | 0.38 |
| node-commit-two-lanes-pair-4 | 200 | 736/3000 | 46.9 | 8 | 108971/116582/116582 | 1137 | 942 | 946 | 1270 | 2.40 | 3084 | 0.44 |
| rust-commit-ws-flow-1 | 200 | 833/3000 | 53.5 | 9 | 116750/130998/130998 | 1013 | 3289 | 3296 | 3028 | 2.02 | 1564 | 1.06 |
| rust-commit-ws-flow-lane-split-4 | 200 | 818/3000 | 52.4 | 9 | 119313/130422/130422 | 1089 | 874 | 877 | 1278 | 2.86 | 3074 | 0.06 |
| rust-commit-repeat-1 | 200 | 1004/3000 | 64.8 | 11 | 141014/159214/159214 | 939 | 3147 | 3149 | 2744 | 1.23 | 1362 | 0.00 |
| node-commit-repeat-1 | 200 | 1025/3000 | 66.2 | 11 | 148549/160300/160300 | 899 | 1521 | 1521 | 1443 | 0.99 | 1327 | 0.47 |
| node-commit-wide-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 113 | 170 | 172 | 300 | 0.61 | 987 | 0.00 |
| node-commit-wide-1 | 50 | 997/1000 | 49.5 | 10 | 149150/149178/149178 | 444 | 346 | 347 | 585 | 0.96 | 1167 | 0.00 |
| node-commit-wide-1 | 200 | 990/3000 | 63.9 | 10 | 148032/149148/149148 | 859 | 671 | 673 | 1083 | 1.03 | 1575 | 0.00 |
| rust-commit-wide-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 193 | 294 | 297 | 472 | 0.72 | 901 | 0.00 |
| rust-commit-wide-1 | 50 | 985/1000 | 48.9 | 10 | 148114/148632/148632 | 532 | 531 | 533 | 760 | 1.25 | 1243 | 0.00 |
| rust-commit-wide-1 | 200 | 973/3000 | 63.0 | 10 | 146976/148086/148086 | 933 | 753 | 756 | 1226 | 1.32 | 1680 | 0.00 |
| node-commit-ssh-lane-2 | 50 | 616/1000 | 29.4 | 7 | 94518/100080/100080 | 2231 | 2018 | 2019 | 2586 | 0.94 | 1596 | 0.23 |
| node-commit-ssh-lane-2 | 200 | 511/3000 | 31.9 | 6 | 74676/85142/85142 | 2466 | 1895 | 1897 | 2892 | 0.92 | 1524 | 0.00 |
| node-commit-lane-2 | 50 | 1000/1000 | 50.0 | 10 | 149199/149200/149200 | 489 | 345 | 347 | 543 | 1.68 | 1752 | 0.10 |
| node-commit-lane-2 | 200 | 1216/3000 | 79.0 | 13 | 178484/189600/189600 | 816 | 522 | 523 | 914 | 1.94 | 1843 | 0.69 |
| rust-commit-lane-2 | 50 | 1000/1000 | 49.6 | 10 | 149162/149200/149200 | 263 | 324 | 326 | 423 | 1.79 | 1848 | 0.00 |
| rust-commit-lane-2 | 200 | 1131/3000 | 73.3 | 12 | 165887/175746/175746 | 836 | 665 | 672 | 1063 | 2.22 | 1968 | 0.38 |
| rust-commit-ssh-lane-2 | 50 | 528/1000 | 25.7 | 6 | 83059/86212/86212 | 2914 | 2122 | 2123 | 2962 | 0.87 | 1569 | 0.18 |
| rust-commit-ssh-lane-2 | 200 | 417/3000 | 25.7 | 5 | 68339/70740/70740 | 3982 | 4710 | 4710 | 6277 | 0.90 | 1583 | 0.31 |
| node-commit-ssh-lane-near-2 | 50 | 807/1000 | 40.0 | 9 | 112643/129388/129388 | 648 | 9501 | 9502 | 22171 | 1.14 | 1764 | 0.12 |
| node-commit-ssh-lane-near-2 | 200 | 749/3000 | 49.7 | 8 | 108041/117138/117138 | 1257 | 5342 | 5344 | 17124 | 1.05 | 1967 | 0.25 |
| node-commit-lane-wide-4 | 50 | 986/1000 | 49.2 | 10 | 148631/148634/148634 | 661 | 591 | 593 | 846 | 2.83 | 3182 | 0.35 |
| node-commit-lane-wide-4 | 200 | 938/3000 | 60.4 | 10 | 145190/146434/146434 | 1056 | 989 | 991 | 1371 | 3.29 | 3270 | 1.13 |
| rust-commit-lane-wide-4 | 50 | 1000/1000 | 49.8 | 10 | 149176/149200/149200 | 598 | 451 | 453 | 698 | 2.85 | 3250 | 0.25 |
| rust-commit-lane-wide-4 | 200 | 834/3000 | 53.5 | 9 | 119376/131000/131000 | 1701 | 1581 | 1582 | 2213 | 3.26 | 3396 | 0.59 |
| rust-commit-ssh-lane-near-2 | 50 | 860/1000 | 43.0 | 9 | 123905/132610/132610 | 541 | 8793 | 8792 | 20815 | 1.36 | 1736 | 0.13 |
| rust-commit-ssh-lane-near-2 | 200 | 856/3000 | 56.8 | 9 | 123586/132586/132586 | 625 | 6272 | 6273 | 16531 | 1.22 | 1740 | 0.30 |

#### Interpreting the measurements

Four Node processes with a shared gate increased the sampled posts per projection statement from 926/858 to 945/611. Push p95 fell from 958 to 823 ms. Throughput rose by less than one acknowledgement/s. The driver skipped 2,038 offers at the pending-send limit. The PostgreSQL samples showed 1.07 lock waiters on average and four busy event loops (utilization 0.89 to 0.95). One Node process with wide checks reached 170 ms at 20/s, the only result under 200 ms among 16 local windows at that rate. Every one of those windows lasted ten seconds and contained only two company messages.

For two local APIs at 200/s, Node admitted 1,216 posts and acknowledged 1,185 by cutoff. Native I/O admitted 1,131 and acknowledged 1,099. The native driver recorded 545 projected commits and 85,631 statements across the two processes. At 50/s both admitted every post. The native result had slightly lower socket p95 at 324 versus 345 ms. At 200/s the native path used more CPU and memory, with slower socket delivery. In the separate two-API, two-Live experiment, native slot lookups took about 29 ms in aggregate. The bridge recorded 5,737 batches, 54,068 capacity waits and 52 blocked pipe writes. Waits count calls and can include multiple waits per recipient. Keep the socket and native database paths experimental.

Splitting two APIs across hosts raised Node socket p95 at 10/s from 221 to 1,213 ms. The single company message dominated that window, with a company p95 of 1,284 ms versus 295 ms for pairs across hosts. At 200/s the remote Node arm used 0.92 application cores with 1.65 active database connections on average. It submitted only 511 posts. The remote Rust arm made 118 and 111 projected commits on the respective peers. Moving the driver did not remove request round trips.

Pinning writes to the database host reduced Node ACK p95 at 50/s from 2,231 to 648 ms. Socket p95 rose to 9,501 ms. At 200/s the driver skipped 1,084 offers while awaiting broadcasts and 1,178 at the pending-send cap. Eleven offers hit both limits. Use per-shard outstanding deliveries and oldest pending time in admission decisions as well as unanswered posts. Compare end-to-end p95 before increasing admission. This experiment cannot separate forwarding cost from service time or establish a linear scaling factor.

The pinned native repeat at 200/s admitted 856 messages, acknowledged 56.8/s and recorded socket p95 of 6,272 ms. Across the 12 retained two-host windows, clients received 456,797 of 456,797 cross-node events after drain. Across all 86 retained windows, 48,841 of 101,400 planned sends reached the APIs. After drain 48,841 sends were acknowledged, 7,508,870 of 7,508,870 socket deliveries arrived and 94,013 of 94,013 reader marks completed. The counters for unauthorized events, duplicate messages, resets and disconnects stayed at zero. Delivery ratios use only submitted messages. They say nothing about the skipped offers.

A pinned Rust attempt lost its SSH session in warmup. The next attempt found two incomplete reader lists in the instrumented harness. It stopped at page two when later reads could move people beyond position 100. Keep that entire attempt out of the comparison. The repeat used the same cursor checks as the repository test, rejecting a duplicate, an invalid member or an exhausted cursor with expected readers missing. Preserve the failed samples for diagnosis. The short-window latency gate failed, so no 30-minute stability result or production capacity estimate follows.

#### Why these experiments

[Tinode's topic hub](https://github.com/tinode/chat/blob/master/server/hub.go#L165-L200) distinguishes a locally owned topic from a proxy. The OWS comparison changes the API that accepts a write, while PostgreSQL continues to serialize conflicting commits. [Synapse's room queue](https://github.com/element-hq/synapse/blob/develop/synapse/storage/controllers/persist_events.py#L185-L245) coalesces compatible work at the tail. Group independent requests while the previous commit is pending. Never let the group order bypass the workspace cursor. [Zulip's message sender](https://github.com/zulip/zulip/blob/main/zerver/actions/message_send.py#L1108-L1150) groups by realm and inserts messages in bulk. The OWS projection keeps counter updates, notifications and the outbox on the same lease. [Mattermost's WebSocket sender](https://github.com/mattermost/mattermost/blob/master/server/channels/app/platform/web_conn.go#L30-L40) bounds the send queue and names slow and full thresholds and a write timeout. In OWS a queue wait also invalidates the prior authorization. These are design references only. No implementation or benchmark figures were imported.

#### Repeating the physical-host probe

Use [the company test](chat-company.mts) on isolated artificial data. Provision the same revision, dependencies, Node and any [optional native module](../../engines/PLAN.md#rt1-native-postgresql-transport) on the peer. Use a known SSH host alias with verified key and batch login. Keep SSH forwarding restricted to loopback. Provide a disposable primary and a plain Redis test bus on the driver at `127.0.0.1` with explicit ports. The peer receives the temporary test URLs over the authenticated channel. It needs no production credentials. Avoid forwarding stores with real data.

- Set `CHAT_COMPANY_NODES=2`, `CHAT_COMPANY_WRITERS=2`, `CHAT_COMPANY_BATCH_READS=1`, `CHAT_COMPANY_DIRECT=1`, `CHAT_COMPANY_PAGING=1`, `WORKSPACE_TEST_PG_PROJECTION=1`, `WORKSPACE_TEST_PG_LANES=1` and `CHAT_COMPANY_REDIS`. First run a small fixture. For the full run add `CHAT_COMPANY_FULL=1`, `CHAT_LOAD_RATE=200`, `CHAT_LOAD_SECONDS=15` and `CHAT_LOAD_PUSH_P95_MS=200`.
- Set `CHAT_COMPANY_PEERS` to `{"1":{"host":"test-peer","root":"/srv/ows","port":31911}}` for the second API. Keep the test root free of whitespace. Reserve the base port and the next three ports. To use the native driver set the local `WORKSPACE_TEST_PG_NATIVE` and add a peer-specific absolute `native` path to the object for peer 1. Leave both unset for Node. For a local tunnel check use `loopback` in place of the host and reserve the fifth port as well.
- Run `node --experimental-strip-types --test --test-concurrency=1 tests/perf/chat-company.mts`. Compare with the peer map unset for local placement. Repeat with `CHAT_COMPANY_LOCAL_WRITES=1` and `CHAT_COMPANY_WRITERS=1` to hold writes on API zero. Check submission counts, expected and observed remote deliveries, per-peer I/O and the outsider. The standalone test rebuilds its own fixture. The multi-window experiment used a separate instrumented driver and sampled processes independently.
- The first direct SSH attempt exhausted Windows OpenSSH descriptors while opening client 466. A subsequent local bind failed before load. The successful tunnel carries independent TCP streams over one HTTP/2 session inside SSH. Both APIs still terminate real WebSockets. A stalled shared tunnel may affect many clients. Treat these as integration results. A dedicated load host, separate transport paths and equal hardware are required to measure a LAN scaling factor.

### Native PostgreSQL and socket comparison (RT1, CAT-27, CHAT-015, CHAT-174)

**No arm met 200/s.** The best cutoff result was 1,102 acknowledgements in 15 seconds on one Rust batch process. The Node batch control had 983. That 12.1% increase used 1.50 application cores versus 1.06, with socket p95 still 1,852 ms. The earlier Node control had 1,039 acknowledgements. These samples do not isolate the language from batching or run order. The two-process batch comparison was 57.0/s on Rust versus 58.2/s on Node. Four combined processes produced 60.0/s versus 58.8/s. The wider Rust group reached 62.4/s with socket p95 of 864 ms. It reduced sampled workspace membership queries from 15,208 to 13,336, yet skipped 2,032 of 3,000 offers at the unanswered post limit. No offers in this arm were blocked by the broadcast limit.

At 50/s two Rust batch processes submitted all 1,000 messages, received 149,190 deliveries by cutoff and all 149,200 after drain. Socket p95 was 312 ms and scheduled p95 was 315 ms. In the 20/s window one Rust batch process met both latency limits with 197/199 ms. Its later 10/s window missed the limits. A single short pass does not establish sustained capacity.

Across 19 arms and 76 windows, 40,019 of 81,700 offers were submitted and all submitted posts were acknowledged after drain. The harness saw 6,134,657 of 6,134,882 expected deliveries, including all 2,962,190 across processes, and 76,931 of 76,939 planned read marks. It saw 268 resets, zero closes, zero duplicates and zero off-target deliveries. All missing deliveries and marks occurred in the single-process early recheck socket variant.

The target is 200 mixed company sends/s, all submitted, acknowledged, delivered and read as planned, with no unauthorized delivery, duplicate, reset or disconnect. Both submission-to-socket and scheduled-to-socket p95 must be at most 200 ms. This is a short qualification run for the discuss stage. The following 30-minute and two-hour runs require the short gate first.

Use the [same 10,000-member workload](#coordinating-writers-and-routing-redis-events-rt1-cat-27-chat-015-chat-174), synthetic 60/30/9/1 mix, 55 focused company readers, one observer, Redis for multiple processes, 30 application database connections total, PostgreSQL 15 in WSL and Windows x64 application processes on an i7-13700H with 32 GiB of RAM and Node 24.14.1. This includes 100,000 pairs, 10,000 teams, 100 departments and one company room. Thirty company posts are due in the 15-second challenge window. A full cycle of 100 submitted messages requires 14,920 deliveries. These rates describe the mixed company workload. A pure all-hands stream would require far more deliveries.

Each arm uses a fresh database copy. After the four-kind warmup, offer 20/s for 10 seconds, 50/s for 20 seconds, 200/s for 15 seconds and 10/s for 10 seconds. Allow 20 seconds for a drain between windows. Keep the two existing limits of 32 unanswered posts and 96 incomplete broadcasts. Skip offers on either limit, a reset or a disconnect. The counters for the two limits can overlap. An unsent offer fails the gate and has no latency sample. The shorter admitted prefix can contain fewer large posts. With a zero-based submitted index i, take (37i + 99) modulo 100. Values below 60 target pairs, the next 30 target teams, the next nine target departments and 99 targets the whole company. The multi-window harness sends HTTP straight to API processes using the gateway's ring. There is no extra gateway hop.

The process count covers OWS. A split uses two API and two dedicated Live processes. Otherwise each API also hosts live connections. API zero also runs the worker. The harness now sets the dedicated role explicitly. In the earlier `split2` arm the connection placement used the split but the role selector required `split2of2`. Treat that earlier arm as connection placement only. All arms here group read marks and use conversation affinity. Multiple processes use recipient routing. The single host also runs the client, and process CPU is measured rather than capped. This is one run per arm, without a claim about scaling across hosts. The first three Node controls ran before a lab restart and the remaining arms ran after it.

- **node** uses the JavaScript PostgreSQL driver and socket writes. **rust** runs the [test transport](../../platform/database/src/testing/native-client.mts) on the same pool through Rust and libpq and uses the native local recipient index. Each PG connection has its own worker. **plan** adds the optional prepared statement cache.
- **batch** combines small simultaneous role lookups by workspace and partitions the result by caller. The Rust variant also adds native text vector encoding, dense bitmap union with sparse fallback and a single native call for the provider stream lock, batch append and commit. The host still prepares the projection, invokes the outbox under its transaction and authorizes each delivery. The [storage decision](../../docs/decisions/0109-chat-scoped-writers.md) explains the split.
- **ws** also runs the separate experimental Rust socket process alongside each OWS process holding connections. It uses sharded queues, bitmap fan-out and per-device approval expiry. The host verifies credentials and visibility before handing off each frame. **lead** rechecks 250 ms early and waits for pipe capacity before checking again, retaining the original deadline at the socket. The separate socket experiment is outside the installer. No arm relocates the host's permission policy to the driver.
- **wide** is a temporary Rust batch control. Collect live credential reads through the poll phase, admit 512 concurrent identity checks and up to 512 keys per live credential statement instead of 128. Discard the group before issuing the query. Retain immediate revocation checks on the next decision.

ACK/s counts acknowledgements by cutoff. Delivery counts are at cutoff, after drain and expected for submitted messages. Company counts submitted all-hands posts. All p95 values are milliseconds. CPU is summed application cores, including Rust threads. RSS sums process peaks in MiB. For the separate socket executable add CPU sampled through drain and the higher RSS of the two endpoint samples. This can miss transient peaks. Exclude the generator, Redis and PostgreSQL. Waiters average advisory, transaction id and tuple waits observed on the server.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |

| node-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 247 | 375 | 376 | 525 | 0.69 | 1031 | 0.00 |
| node-1 | 50 | 926/1000 | 45.9 | 10 | 145340/145382/145382 | 1143 | 1072 | 1073 | 1608 | 0.95 | 1268 | 0.05 |
| node-1 | 200 | 1071/3000 | 69.3 | 11 | 156047/162994/162994 | 957 | 1555 | 1558 | 1815 | 1.03 | 1555 | 0.13 |
| node-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 74 | 182 | 183 | 296 | 0.52 | 1702 | 0.00 |
| node-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 92 | 229 | 233 | 289 | 0.86 | 1654 | 0.00 |
| node-2 | 50 | 865/1000 | 43.1 | 9 | 133114/133126/133126 | 1336 | 857 | 857 | 1090 | 1.60 | 1691 | 1.95 |
| node-2 | 200 | 837/3000 | 53.7 | 9 | 129870/131504/131504 | 1317 | 1219 | 1221 | 1775 | 1.94 | 1771 | 1.07 |
| node-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 260 | 572 | 574 | 719 | 0.63 | 1923 | 0.00 |
| node-split-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 98 | 307 | 310 | 350 | 1.44 | 2478 | 0.00 |
| node-split-4 | 50 | 978/1000 | 47.6 | 10 | 147946/148104/148104 | 678 | 710 | 715 | 986 | 2.81 | 2644 | 0.10 |
| node-split-4 | 200 | 879/3000 | 56.5 | 9 | 132560/133194/133194 | 1073 | 1139 | 1142 | 1414 | 2.90 | 2925 | 0.13 |
| node-split-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 50 | 245 | 247 | 294 | 0.63 | 3079 | 0.00 |
| rust-plan-1 | 20 | 152/200 | 15.2 | 2 | 27632/27632/27632 | 3818 | 2955 | 2958 | 3784 | 0.72 | 1124 | 0.10 |
| rust-plan-1 | 50 | 984/1000 | 48.8 | 10 | 148102/148630/148630 | 459 | 693 | 693 | 806 | 1.46 | 1455 | 0.20 |
| rust-plan-1 | 200 | 941/3000 | 60.6 | 10 | 129902/146448/146448 | 1314 | 3348 | 3352 | 2868 | 1.45 | 1417 | 0.19 |
| rust-plan-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 88 | 424 | 426 | 462 | 0.47 | 1422 | 0.00 |
| rust-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 213 | 336 | 344 | 451 | 0.84 | 1160 | 0.00 |
| rust-1 | 50 | 1000/1000 | 49.6 | 10 | 149162/149200/149200 | 418 | 444 | 445 | 595 | 1.54 | 1395 | 0.00 |
| rust-1 | 200 | 842/3000 | 54.0 | 9 | 119531/131530/131530 | 1399 | 3380 | 3382 | 3415 | 1.43 | 1359 | 0.22 |
| rust-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 165 | 635 | 636 | 722 | 0.55 | 1350 | 0.00 |
| rust-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 429 | 671 | 673 | 789 | 1.35 | 1884 | 0.30 |
| rust-2 | 50 | 985/1000 | 49.2 | 10 | 148630/148632/148632 | 411 | 458 | 459 | 599 | 2.56 | 2093 | 0.15 |
| rust-2 | 200 | 1068/3000 | 69.1 | 11 | 161362/162980/162980 | 847 | 938 | 943 | 1111 | 2.75 | 2310 | 0.40 |
| rust-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 67 | 270 | 271 | 337 | 0.69 | 2473 | 0.00 |
| rust-split-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 172 | 288 | 289 | 341 | 1.39 | 2955 | 0.00 |
| rust-split-4 | 50 | 965/1000 | 47.9 | 10 | 147518/148046/148046 | 748 | 1273 | 1274 | 1519 | 3.29 | 3121 | 0.10 |
| rust-split-4 | 200 | 792/3000 | 51.3 | 8 | 107342/119320/119320 | 1297 | 2796 | 2836 | 2964 | 3.59 | 3220 | 0.75 |
| rust-split-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 51 | 255 | 256 | 294 | 0.59 | 3406 | 0.00 |
| rust-batch-ws-1 | 20 | 200/200 | 19.9 | 2 | 29830/29840/29840 | 979 | 684 | 688 | 814 | 1.19 | 1253 | 0.45 |
| rust-batch-ws-1 | 50 | 983/1000 | 49.0 | 10 | 148284/148620/148620 | 557 | 806 | 807 | 891 | 2.63 | 1513 | 0.24 |
| rust-batch-ws-1 | 200 | 266/3000 | 17.7 | 3 | 43608/43608/43608 | 946 | 1186 | 1190 | 1276 | 1.28 | 1452 | 0.06 |
| rust-batch-ws-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 225 | 1208 | 1209 | 573 | 1.26 | 1459 | 0.00 |
| rust-batch-ws-split-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 178 | 389 | 390 | 455 | 1.60 | 2894 | 0.00 |
| rust-batch-ws-split-4 | 50 | 936/1000 | 45.9 | 10 | 145256/146422/146422 | 904 | 1015 | 1026 | 1463 | 3.88 | 3137 | 0.00 |
| rust-batch-ws-split-4 | 200 | 733/3000 | 46.7 | 8 | 107722/116078/116078 | 1424 | 1100 | 1155 | 1563 | 4.06 | 3266 | 0.12 |
| rust-batch-ws-split-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 120 | 370 | 372 | 448 | 1.14 | 3355 | 0.00 |
| node-batch-4 | 20 | 200/200 | 19.9 | 2 | 29830/29840/29840 | 133 | 254 | 259 | 313 | 1.29 | 2839 | 0.00 |
| node-batch-4 | 50 | 920/1000 | 44.5 | 10 | 133853/145354/145354 | 1058 | 908 | 911 | 1316 | 3.18 | 2995 | 0.38 |
| node-batch-4 | 200 | 914/3000 | 58.8 | 10 | 133717/144836/144836 | 1012 | 941 | 957 | 1385 | 3.43 | 3185 | 0.38 |
| node-batch-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 58 | 287 | 288 | 345 | 0.58 | 3286 | 0.00 |
| rust-batch-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 210 | 441 | 443 | 528 | 1.23 | 3135 | 0.00 |
| rust-batch-4 | 50 | 876/1000 | 42.2 | 9 | 131720/133180/133180 | 1390 | 1242 | 1245 | 1772 | 3.80 | 3354 | 0.38 |
| rust-batch-4 | 200 | 931/3000 | 60.0 | 10 | 134316/145906/145906 | 1067 | 1020 | 1052 | 1363 | 4.11 | 3465 | 0.44 |
| rust-batch-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 81 | 249 | 251 | 287 | 0.87 | 3279 | 0.00 |
| rust-batch-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 112 | 197 | 199 | 285 | 0.77 | 1161 | 0.00 |
| rust-batch-1 | 50 | 1000/1000 | 49.7 | 10 | 149174/149200/149200 | 481 | 485 | 487 | 675 | 1.49 | 1389 | 0.00 |
| rust-batch-1 | 200 | 1134/3000 | 73.5 | 12 | 172619/175760/175760 | 702 | 1852 | 1856 | 1869 | 1.50 | 1690 | 0.44 |
| rust-batch-1 | 10 | 100/100 | 9.4 | 1 | 14894/14920/14920 | 882 | 558 | 572 | 663 | 0.52 | 1781 | 0.50 |
| rust-batch-split-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 112 | 349 | 351 | 408 | 1.21 | 2718 | 0.00 |
| rust-batch-split-4 | 50 | 971/1000 | 48.3 | 10 | 140098/148074/148074 | 744 | 1521 | 1524 | 1795 | 3.69 | 2792 | 0.05 |
| rust-batch-split-4 | 200 | 698/3000 | 46.3 | 7 | 98332/104428/104428 | 1072 | 3170 | 3173 | 3474 | 3.93 | 2845 | 0.25 |
| rust-batch-split-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 43 | 264 | 265 | 300 | 0.60 | 2965 | 0.00 |
| rust-batch-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 143 | 285 | 286 | 361 | 1.14 | 2130 | 0.00 |
| rust-batch-2 | 50 | 1000/1000 | 49.9 | 10 | 149190/149200/149200 | 313 | 312 | 315 | 398 | 2.38 | 2341 | 0.00 |
| rust-batch-2 | 200 | 887/3000 | 57.0 | 9 | 132455/133724/133724 | 1760 | 1430 | 1433 | 2062 | 2.70 | 2442 | 1.44 |
| rust-batch-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 84 | 256 | 257 | 303 | 0.58 | 2526 | 0.00 |
| node-batch-split-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 155 | 487 | 489 | 436 | 1.43 | 2721 | 0.00 |
| node-batch-split-4 | 50 | 918/1000 | 45.4 | 10 | 144628/145342/145342 | 928 | 1975 | 1975 | 1837 | 2.90 | 2862 | 0.10 |
| node-batch-split-4 | 200 | 741/3000 | 47.3 | 8 | 111618/116608/116608 | 1198 | 1764 | 1772 | 1749 | 3.15 | 2808 | 0.07 |
| node-batch-split-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 116 | 1074 | 1076 | 549 | 0.90 | 2919 | 0.00 |
| rust-batch-ws-lead-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 139 | 356 | 361 | 411 | 1.07 | 1316 | 0.00 |
| rust-batch-ws-lead-1 | 50 | 993/1000 | 49.2 | 10 | 148630/149162/149162 | 482 | 718 | 732 | 712 | 2.51 | 1483 | 0.05 |
| rust-batch-ws-lead-1 | 200 | 581/3000 | 38.7 | 6 | 88213/88213/88438 | 715 | 2061 | 2063 | 2795 | 1.51 | 1684 | 0.06 |
| rust-batch-ws-lead-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 47 | 268 | 270 | 320 | 0.52 | 1641 | 0.00 |
| node-batch-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 181 | 197 | 202 | 387 | 0.69 | 931 | 0.00 |
| node-batch-1 | 50 | 997/1000 | 49.5 | 10 | 149151/149178/149178 | 424 | 388 | 389 | 624 | 0.99 | 1309 | 0.00 |
| node-batch-1 | 200 | 1015/3000 | 65.5 | 11 | 145596/159758/159758 | 984 | 2307 | 2307 | 2755 | 1.06 | 1503 | 0.19 |
| node-batch-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 60 | 280 | 281 | 390 | 0.44 | 1484 | 0.00 |
| node-batch-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 117 | 241 | 245 | 318 | 0.87 | 1576 | 0.00 |
| node-batch-2 | 50 | 933/1000 | 45.1 | 10 | 143087/145918/145918 | 1072 | 908 | 910 | 1342 | 1.90 | 1742 | 0.43 |
| node-batch-2 | 200 | 902/3000 | 58.2 | 10 | 133687/144282/144282 | 1004 | 848 | 849 | 1229 | 1.92 | 1867 | 0.56 |
| node-batch-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 59 | 220 | 222 | 254 | 0.53 | 1952 | 0.00 |
| rust-batch-wide-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 127 | 260 | 266 | 325 | 1.14 | 2790 | 0.00 |
| rust-batch-wide-4 | 50 | 937/1000 | 46.3 | 10 | 145514/146424/146424 | 1013 | 1059 | 1065 | 1352 | 3.69 | 2839 | 0.15 |
| rust-batch-wide-4 | 200 | 968/3000 | 62.4 | 10 | 146129/148060/148060 | 1031 | 864 | 880 | 1211 | 3.94 | 3071 | 0.19 |
| rust-batch-wide-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 94 | 514 | 515 | 552 | 0.74 | 3048 | 0.00 |

#### Why more processes did not raise the ceiling

- In the 15-second window the single Rust batch process recorded 1,114 plain posts in 752 projection statements and 2,033 read marks in 693 groups. Four combined processes recorded 933 in 893 and 1,681 in 1,252 respectively. That takes projection fill from 1.48 to 1.04 and read fill from 2.93 to 1.34. Samples at statement execution include deferred work and retries. They can differ from the acknowledgements.
- The single Rust batch arm counted 64,895 driver operations and 707 native provider batches. Four counted 141,186 and 826. The counts cover all requests, also the preceding drain and idle gap, with three operations charged for each native transaction. A native call saves two host handoffs for a provider group. PostgreSQL still executes a lock, a parameterized write and a commit. The projection remains a separate ordered transaction.
- Among the 15 statements with the most database time, session and workspace membership lookups in those two arms went from 2,594 and 2,980 calls to 6,837 and 15,208. The lock samples were 0.44 waiting connections on average for both. The Node event loop was busy 99.8% of the time on one and 72–80% on four. More processes divided host work but repeated membership queries and submitted smaller groups to the same database. The two-process Rust batch arm also spent 10.1 aggregate database seconds in advisory lock statements. Database times across connections can overlap.
- The native local index took 17.4 ms for 100 invocations in one process and 73.1 ms summed over 324 calls on four. Even eliminating this entire selection cost would recover little of the 15 seconds. This sample excludes routing, final authorization, serialization and writing the sockets. In the prepared arm, statements on chat_members alone accumulated 23.5 database seconds at 50/s. Leave the optional plan cache off.
- The ordinary Rust socket arm on one process had four resets at 200/s. The first run did not record their reason. Checking earlier still produced 264 resets, 225 missing deliveries and eight missing read marks. The first six sampled resets in that variant reported approval expiry in transit. The driver stopped offering on reset. Do not compare the latency of those short prefixes as a win. The split socket trial completed its admitted prefix and still skipped over two thousand offers. Never extend the approval deadline to improve this result.

#### Development failures and deployment limits

Two preliminary four-post warmups acknowledged the posts and delivered none of the expected 10,512 frames because the experimental adapter omitted the command tag. Preserve the actual COMMIT or ROLLBACK outcome. A later pilot ran synchronous libpq queries on shared libuv workers. At 50/s it submitted 434, confirmed 402 and recorded 4,783 resets. At 200/s all 32 outstanding posts stalled without acknowledgement. The isolated API was terminated. Blocking waiters could occupy every worker needed for the holder to commit. The replacement uses one FIFO worker per checked-out connection. The [regression test](../../platform/database/src/testing/native-client.test.ts) waits for five PostgreSQL lock waiters, commits on a sixth connection and verifies progress. These failed attempts are excluded from the completed series.

A separate 100-member smoke test ran the company probe at 10/s for 21 seconds with two APIs and two dedicated Live processes, Redis, native transport, native recipient selection and the external early recheck socket build. The first process also ran the worker. The APIs recorded 111 and 99 native provider transactions. All four recorded native queries. All 210 acknowledgements, 1,552 cross-process deliveries and 448 read marks arrived by cutoff with scheduled p95 of 41 ms, no resets, closes, duplicates or off-target events. This verifies wiring only.

Use the [native test procedure](../../engines/PLAN.md#rt1-native-postgresql-transport) for the driver and the [company probe](chat-company.mts) for a single-window check. Review per-peer native counters. The temporary socket executable and multi-window controls are outside the distribution. Keep the ordinary driver and the host's final checks. For another comparison, collect high-frequency membership reads at the Live owner and test larger projection groups at fewer writers. Require identical consent, ordered publication, retry and revocation tests before counting gains. Measure across independent hosts with an enforced total CPU budget and repeat before estimating capacity.

### Coordinating writers and routing Redis events (RT1, CAT-27, CHAT-015, CHAT-174)

This series on the working tree at `641264775` tests [write placement and directed events](../../docs/decisions/0110-live-pool-and-chat-admission.md) together with [batched read marks](../../docs/decisions/0109-chat-scoped-writers.md). The same Windows host runs the clients and application processes, with PostgreSQL 15 and standalone Redis 7.2 on WSL. The total application connection budget remains 30. These are process counts on shared hardware. They cannot predict the gain from adding hosts.

Start with 10,000 online members, one outside observer, 100,000 pairs, 10,000 small groups, 100 departments and a company room. Every 100 submitted messages contain 60/30/9/1 sends respectively. A company post targets all members with 55 focused readers. Include page reads, activity, marks, receipt lists, counts and reader paging. Start each arm from a fresh database copy. Warm up all four kinds. Run 20/s for 10 seconds, 50/s for 20 seconds, 200/s for 15 seconds, then 10/s for 10 seconds. Drain for up to 20 seconds after each window. At 32 sends or 96 broadcasts outstanding the driver skips the offer and charges it to the result. Use the next submitted index for the next conversation. This keeps the same workload prefix at each rate. The arms can still submit different prefix lengths. Earlier results that skipped the workload index as well are unsuitable as controls.

The [company probe](chat-company.mts) accepts `CHAT_COMPANY_BATCH_READS=1` for grouped marks, `CHAT_COMPANY_WRITERS` to select a stable API subset and `CHAT_COMPANY_DIRECT=1` for recipient channels. Set `CHAT_COMPANY_NODES=4`, `CHAT_COMPANY_LIVE=2` and `CHAT_COMPANY_WRITERS=2` with an isolated Redis test bus for the split. The temporary multi-window driver uses the same ring on a fixed roster and addresses processes directly. Its CPU and latency omit the HTTP gateway hop. Independent gateways, roster order, fallback and the original bytes are tested separately. API zero also hosts the worker. Standalone uses memory.

Base rows use the prior writer, rotating sends, reader-based mark placement and shared event channel. The remaining rows use grouped marks. Shard routes both writes by conversation. Pair restricts the preferred writer pool to two of four combined APIs. Direct enables Redis routing for personal changes and complete audiences of up to two. Split2 assigns sends to two processes and connections to the other two. The earlier role selector kept all four as API processes. The [native comparison](#native-postgresql-and-socket-comparison-rt1-cat-27-chat-015-chat-174) sets the roles explicitly. Join is a temporary control that collects credential reads through a poll phase even on live connections. Socket delivery always requires current permission checks. The table excludes two baseline launches stopped before input because the instrumentation was missing a counter.

The counts under delivery show received by the window end, received after draining and expected from submitted sends. ACK/s counts only acknowledgements in the measured interval. Company counts submitted all-hands messages. Latencies are milliseconds. Socket p95 starts at submission and scheduled p95 includes driver lag for the submitted messages. CPU sums process cores and RSS sums sampled per-process peaks in MiB, excluding the client, PostgreSQL and Redis. Waiters sum mean observed advisory, transaction id and tuple waits. Each waiter is one connection.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |

| base-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 768 | 647 | 647 | 988 | 1.88 | 2627 | 0.10 |
| base-4 | 50 | 998/1000 | 49.8 | 10 | 149176/149188/149188 | 434 | 489 | 493 | 664 | 2.86 | 2798 | 0.10 |
| base-4 | 200 | 948/3000 | 61.7 | 10 | 145452/146968/146968 | 993 | 786 | 788 | 1147 | 3.50 | 2968 | 1.20 |
| base-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 98 | 496 | 497 | 553 | 0.85 | 3022 | 0.00 |
| base-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 270 | 320 | 323 | 496 | 0.79 | 1032 | 0.00 |
| base-1 | 50 | 1000/1000 | 49.1 | 10 | 148632/149200/149200 | 392 | 349 | 351 | 535 | 0.97 | 1330 | 0.00 |
| base-1 | 200 | 831/3000 | 53.3 | 9 | 118569/130986/130986 | 1234 | 3687 | 3689 | 3691 | 1.07 | 1469 | 0.17 |
| base-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 90 | 180 | 181 | 282 | 0.44 | 1446 | 0.00 |
| base-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 88 | 227 | 230 | 275 | 0.91 | 1827 | 0.00 |
| base-2 | 50 | 946/1000 | 46.0 | 10 | 145899/146964/146964 | 843 | 782 | 784 | 1173 | 1.90 | 1972 | 0.00 |
| base-2 | 200 | 681/3000 | 43.3 | 7 | 102262/103358/103358 | 1325 | 1708 | 1710 | 2004 | 1.90 | 2065 | 0.25 |
| base-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 64 | 245 | 246 | 300 | 0.43 | 2152 | 0.00 |
| direct-shard-2 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 107 | 230 | 238 | 283 | 0.92 | 1888 | 0.00 |
| direct-shard-2 | 50 | 975/1000 | 47.8 | 10 | 147523/148090/148090 | 665 | 584 | 585 | 853 | 1.85 | 2029 | 0.20 |
| direct-shard-2 | 200 | 930/3000 | 59.9 | 10 | 141388/145904/145904 | 793 | 674 | 674 | 1399 | 1.93 | 2114 | 0.47 |
| direct-shard-2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 82 | 240 | 241 | 279 | 0.55 | 2192 | 0.00 |
| direct-shard-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 136 | 259 | 264 | 381 | 1.41 | 2512 | 0.00 |
| direct-shard-4 | 50 | 947/1000 | 46.6 | 10 | 146012/146966/146966 | 914 | 963 | 965 | 1226 | 3.25 | 2605 | 0.40 |
| direct-shard-4 | 200 | 786/3000 | 50.3 | 8 | 117595/118794/118794 | 1679 | 1253 | 1261 | 2163 | 3.63 | 2688 | 1.38 |
| direct-shard-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 68 | 224 | 225 | 253 | 0.72 | 2689 | 0.00 |
| direct-shard-pair-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 120 | 270 | 271 | 349 | 1.30 | 2605 | 0.00 |
| direct-shard-pair-4 | 50 | 919/1000 | 44.8 | 10 | 133841/145352/145352 | 1130 | 1130 | 1139 | 1402 | 3.04 | 2822 | 0.45 |
| direct-shard-pair-4 | 200 | 721/3000 | 45.9 | 8 | 103663/115516/115516 | 1547 | 1808 | 1810 | 2709 | 3.16 | 2938 | 0.00 |
| direct-shard-pair-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 78 | 238 | 239 | 272 | 0.65 | 3003 | 0.00 |
| split2-direct-shard-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 93 | 386 | 388 | 343 | 1.31 | 2627 | 0.00 |
| split2-direct-shard-4 | 50 | 1000/1000 | 49.9 | 10 | 149188/149200/149200 | 376 | 820 | 821 | 816 | 2.67 | 2916 | 0.00 |
| split2-direct-shard-4 | 200 | 986/3000 | 63.6 | 10 | 147524/148634/148634 | 882 | 984 | 987 | 1178 | 2.91 | 3144 | 0.13 |
| split2-direct-shard-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 47 | 443 | 444 | 411 | 0.68 | 3299 | 0.00 |
| shard-1 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 227 | 241 | 244 | 386 | 0.71 | 1075 | 0.00 |
| shard-1 | 50 | 981/1000 | 48.8 | 10 | 148100/148118/148118 | 573 | 491 | 497 | 838 | 0.99 | 1127 | 0.00 |
| shard-1 | 200 | 975/3000 | 62.9 | 10 | 141804/148090/148090 | 917 | 2641 | 2643 | 2578 | 1.03 | 1111 | 0.31 |
| shard-1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 42 | 170 | 172 | 273 | 0.45 | 1135 | 0.00 |
| shard-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 227 | 338 | 339 | 411 | 1.40 | 2578 | 0.00 |
| shard-4 | 50 | 877/1000 | 42.3 | 9 | 132653/133182/133182 | 1262 | 1255 | 1258 | 1600 | 3.26 | 2822 | 0.60 |
| shard-4 | 200 | 877/3000 | 56.3 | 9 | 132057/133182/133182 | 1058 | 1296 | 1359 | 1730 | 3.44 | 2926 | 0.56 |
| shard-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 105 | 346 | 347 | 397 | 0.71 | 2973 | 0.00 |
| direct-4 | 20 | 200/200 | 19.9 | 2 | 29840/29840/29840 | 970 | 885 | 893 | 1214 | 2.12 | 3014 | 0.00 |
| direct-4 | 50 | 904/1000 | 45.0 | 10 | 134280/144294/144294 | 1022 | 969 | 972 | 1399 | 3.34 | 3179 | 0.45 |
| direct-4 | 200 | 726/3000 | 46.3 | 8 | 107040/115542/115542 | 1438 | 1287 | 1292 | 1715 | 3.70 | 3177 | 0.56 |
| direct-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 968 | 993 | 995 | 1292 | 1.26 | 2788 | 0.00 |
| direct-shard-join-4 | 20 | 200/200 | 20.0 | 2 | 29840/29840/29840 | 230 | 420 | 421 | 474 | 1.19 | 2622 | 0.00 |
| direct-shard-join-4 | 50 | 986/1000 | 49.2 | 10 | 148631/148634/148634 | 446 | 473 | 474 | 693 | 3.08 | 2728 | 0.30 |
| direct-shard-join-4 | 200 | 876/3000 | 56.3 | 9 | 132049/133180/133180 | 1067 | 1016 | 1033 | 1414 | 3.48 | 2891 | 0.50 |
| direct-shard-join-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 93 | 273 | 275 | 339 | 0.71 | 2977 | 0.00 |
| grouped-4 | 20 | 200/200 | 19.8 | 2 | 29828/29840/29840 | 310 | 528 | 536 | 625 | 1.80 | 2676 | 0.00 |
| grouped-4 | 50 | 930/1000 | 44.9 | 10 | 137553/145904/145904 | 929 | 1068 | 1070 | 1383 | 3.24 | 2717 | 0.43 |
| grouped-4 | 200 | 774/3000 | 49.5 | 8 | 117123/118248/118248 | 1241 | 1596 | 1599 | 2011 | 3.52 | 2872 | 0.27 |
| grouped-4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 537 | 810 | 813 | 1027 | 0.97 | 2970 | 0.00 |

Separately verify the shipped probe on 100 connected accounts with PostgreSQL and Redis. Set `CHAT_COMPANY_NODES=4`, `CHAT_COMPANY_LIVE=2`, `CHAT_COMPANY_WRITERS=2`, `CHAT_COMPANY_DIRECT=1`, `CHAT_COMPANY_BATCH_READS=1`, `CHAT_COMPANY_PAGING=1`, `CHAT_LOAD_RATE=10` and `CHAT_LOAD_SECONDS=21`, with `CHAT_COMPANY_REDIS` pointing at an isolated bus. The APIs handled 111 and 99 sends. All 210 acknowledgements, 1,552 cross-process deliveries and 448 read marks arrived within the window. Scheduled p95 was 45 ms. This checks wiring at small scale. The Redis Cluster test separately checked subscription acknowledgement on three primaries.

Across the 48 windows, 25,174 of 51,600 offers were submitted. All 25,174 were acknowledged after drain. The probe received 3,850,614 of 3,850,614 expected deliveries, including 2,315,517 across processes. All 48,348 planned reader checks completed. It saw no duplicate, off-target delivery, reset or close. Skipped offers have no latency sample. A complete drain cannot qualify a rate when the driver skips offers.

At 200/s, split2 acknowledged 63.6/s, only 1.01 times the 62.9/s on one process. Each submitted ten of the thirty planned company sends. Splitting cut socket p95 from 2,641 to 984 ms but used 2.91 application cores and 3,144 MiB. The two processes with sockets checked 76,200 and 76,258 principals with 58% and 60% event loop utilization. Both processes handling sends reached about 97% while the mean number of sampled database lock waiters was 0.13. The split had 26.31 idle database connections on average. Its socket p95 was 896 ms for pairs, 802 ms for small groups, 804 ms for departments and 1,011 ms for company messages. High latency also affected small audiences. At 200/s, 32 pending sends allow a steady-state mean acknowledgement time of at most 160 ms to keep up. The new probe counts which limit blocked each offer. These runs predate that breakdown. Even at 50/s, split2 submitted every offer but took 820 ms at socket p95. No arm cleared the 200/s short gate of full submission and delivery with both socket p95 values at or below 200 ms. Defer the 30-minute and two-hour qualification runs.

On four combined processes at 200/s, grouped marks alone reached 49.5 ACK/s against 61.7 for the previous code. Adding placement alone to grouped marks reached 56.3, recipient channels alone 46.3 and both 50.3. Restricting placement to two writers dropped this to 45.9 despite no sampled lock waiters. Keep grouped read marks and both routing options off by default. The separate join experiment reached 56.3 but raised 20/s socket p95 from 259 to 420 ms. It is excluded from the implementation. Each arm ran once. Load, admitted mix and run order limit causal comparisons.

The four-process direct and shard arm at 20/s published 80 common events, 1,160 observer copies and 1,280 recipient copies. The workers received 320 common and 1,280 recipient messages in total. With all 1,240 logical events on the shared channel, four subscribers would instead receive 4,960 messages. This saves about 68% of receiver callbacks while raising publish commands from 1,240 to 2,520. These counts include bus traffic outside Chat. At 200/s the same arm grouped 1,419 read marks into 944 statements, and split2 grouped 1,766 into 999. These counters sample in-flight work and exclude preference queries, outbox writes and transaction control.

In the split2 200/s sample, the 15 statements with the most cumulative PostgreSQL execution time accounted for 37,037 calls. The membership and workspace query ran 11,737 times for 176,268 rows. The session and user query ran 5,483 times for 86,279 rows. Together these two shapes represent 17.5 calls per submitted post across the whole workload, including focused reads and delivery checks. Their cumulative server execution times were 2.22 and 3.02 seconds. These times can overlap. Test one primary lookup for a batch of current sessions and memberships before widening the pool. A revoked member or expired credential must still fail its final check. Do not reuse decisions across deliveries.

In a separate 15-second 200/s profile of two combined processes with both options, the driver submitted 860 and received 132,610 of 132,610 deliveries after drain. Both Node inspectors sampled every 2 ms. Of 11,325 non-idle samples, 2,345 (20.7%) were in WebSocket writes and 1,485 (13.1%) in PostgreSQL client writes. These stacks include runtime work. They do not measure elapsed database time, server CPU or attainable speedup. A native experiment should own a whole batch, including encoding or a complete database transaction with its cursor, outbox and rollback, before comparing round trips, CPU and tail latency. Retain the final session and visibility checks at delivery. No native database driver was added.

### Ordered commits and live shards (RT1, N5, CHAT-015, CHAT-174)

The challenge is 200 scheduled company sends per second, all submitted, acknowledged, read as planned and delivered to the right audience, without resets, disconnects or duplicates. Require both submitted and scheduled socket p95 at or below 200 ms. A short pass precedes a 30-minute soak and a two-hour run.

This continuation on `641264775` used the same single Windows host, WSL PostgreSQL 15 fixture and 30 total application connections as the [preceding experiment](#primary-query-batching-and-dedicated-live-delivery-rt1-n5-chat-015-chat-174). Each arm started fresh with 10,000 online accounts, one observer, 100,000 pairs, 10,000 small groups, 100 departments and one company room. The planned message mix was 60/30/9/1 per hundred, with focused reads, marks, lists, summaries and paging. At 200/s the plan included 30 company broadcasts. The driver skipped offers at 32 pending sends or 96 unfinished broadcasts. Compare the admitted mix and delivery totals alongside throughput. Single runs on a shared host cannot establish the effect of another physical machine.

The group arms use [ordered writes](../../docs/decisions/0109-chat-scoped-writers.md) and batched read decisions. The suffix counts mixed API and WebSocket processes. Split arms have two APIs plus two live processes (2of2) or three APIs plus one live process (1of3). The first API also runs the worker. One process uses memory and multiple processes use one Redis 7.2 instance. The temporary driver contacts each role directly and places devices round-robin. It measures the resulting shards. Gateway reservation and failover have separate tests. Native arms inject a Windows x64 Node-API binding into each hub for complete lists of at least 128 keys. The unhinted company broadcast and final checks remain in Node.

Use the [company probe](chat-company.mts) with `CHAT_COMPANY_NODES=4`, `CHAT_COMPANY_LIVE=2`, `CHAT_COMPANY_PAGING=1` and an isolated `CHAT_COMPANY_REDIS` to check the split. It reports per-shard audience, receipt and latency as well as aggregate results. The multi-window fixture runner and native injection were local diagnostics. The [routing probe](chat-routing.mts) reproduces the native candidate comparison separately.

Each arm warmed up, then ran 20/s for 15 seconds, 50/s for 30 seconds, 200/s for 15 seconds and 10/s for 10 seconds of recovery. Each drain allowed 20 seconds. The counts under delivery show received by the window end, received after draining and expected from submitted sends. ACK/s counts only acknowledgements in the measured interval. Company counts submitted all-hands messages. Latencies are milliseconds. Socket p95 starts at submission and scheduled p95 includes driver lag for the submitted messages. CPU sums process cores and RSS sums sampled per-process peaks in MiB, excluding the client, PostgreSQL and Redis. Waiters sum mean observed advisory, transaction id and tuple waits. Each waiter is one connection.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| group1 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 275 | 380 | 385 | 540 | 0.70 | 1118 | 0.00 |
| group1 | 50 | 1497/1500 | 49.7 | 15 | 223270/223296/223296 | 417 | 355 | 356 | 544 | 1.03 | 1118 | 0.03 |
| group1 | 200 | 925/3000 | 59.5 | 11 | 142488/152888/152888 | 959 | 3014 | 3014 | 3102 | 1.01 | 1116 | 0.44 |
| group1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 48 | 164 | 165 | 267 | 0.43 | 1236 | 0.00 |
| group2 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 118 | 231 | 238 | 288 | 0.90 | 1857 | 0.00 |
| group2 | 50 | 1456/1500 | 48.3 | 15 | 221108/221142/221142 | 667 | 586 | 587 | 1032 | 1.78 | 2118 | 0.40 |
| group2 | 200 | 1041/3000 | 67.3 | 8 | 132141/133286/133286 | 801 | 645 | 645 | 981 | 1.94 | 2241 | 0.67 |
| group2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 80 | 251 | 252 | 298 | 0.65 | 2375 | 0.00 |
| group4 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 307 | 532 | 538 | 819 | 1.41 | 2657 | 0.00 |
| group4 | 50 | 1282/1500 | 41.7 | 14 | 199305/200428/200428 | 1315 | 957 | 971 | 1551 | 3.39 | 2919 | 0.39 |
| group4 | 200 | 857/3000 | 55.0 | 9 | 130013/131070/131070 | 1148 | 1171 | 1188 | 1877 | 3.56 | 3039 | 1.00 |
| group4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 83 | 287 | 288 | 374 | 0.89 | 3111 | 0.00 |
| split2of2-group | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 96 | 589 | 598 | 359 | 1.29 | 2721 | 0.00 |
| split2of2-group | 50 | 1500/1500 | 49.9 | 15 | 223788/223800/223800 | 345 | 677 | 680 | 719 | 2.72 | 2856 | 0.03 |
| split2of2-group | 200 | 917/3000 | 59.9 | 12 | 152580/164830/164830 | 871 | 1622 | 1622 | 1801 | 3.20 | 2882 | 0.00 |
| split2of2-group | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 66 | 240 | 241 | 282 | 0.89 | 2943 | 0.00 |
| split2of2-native | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 350 | 1773 | 1776 | 1549 | 1.76 | 2668 | 0.00 |
| split2of2-native | 50 | 1334/1500 | 43.5 | 12 | 183496/184600/184600 | 902 | 2252 | 2255 | 2592 | 2.91 | 2794 | 0.13 |
| split2of2-native | 200 | 827/3000 | 53.2 | 9 | 128334/128906/128906 | 1095 | 1905 | 1923 | 2015 | 3.08 | 2947 | 0.20 |
| split2of2-native | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 140 | 278 | 280 | 399 | 0.85 | 2849 | 0.00 |
| native4 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 195 | 353 | 356 | 437 | 1.50 | 2674 | 0.00 |
| native4 | 50 | 1387/1500 | 45.2 | 15 | 217217/217326/217326 | 921 | 690 | 695 | 1351 | 3.22 | 2909 | 0.26 |
| native4 | 200 | 866/3000 | 55.6 | 10 | 131466/142580/142580 | 1001 | 918 | 924 | 1424 | 3.40 | 3050 | 0.63 |
| native4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 89 | 443 | 444 | 501 | 0.97 | 3175 | 0.00 |
| split1of3-group | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 122 | 397 | 401 | 307 | 1.24 | 2758 | 0.00 |
| split1of3-group | 50 | 1453/1500 | 48.3 | 14 | 208521/211596/211596 | 335 | 2674 | 2687 | 2644 | 2.80 | 3054 | 0.03 |
| split1of3-group | 200 | 703/3000 | 45.9 | 11 | 125213/144976/144976 | 833 | 6154 | 6180 | 5115 | 2.83 | 3207 | 0.21 |
| split1of3-group | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 33 | 329 | 330 | 359 | 0.61 | 3397 | 0.00 |

The four mixed processes rose from 41.2 to 55.0 ACK/s at 200/s. Both runs admitted nine company posts. Sampled mean lock waiters fell from 2.93 to 1.00 and socket p95 from 1,321 to 1,171 ms. Two mixed processes reached 67.3 ACK/s. The changed distribution matters even more on one process, which admitted eleven company sends against three previously and saw socket p95 rise from 810 to 3,014 ms. Four mixed processes regressed at 50/s, from 43.6 to 41.7 ACK/s and from 911 to 957 ms. These observations compare the combined changes and do not isolate the effect of SQL alone.

At 200/s the instrumented single, two and four mixed processes saw 901/553, 1,036/844 and 853/831 projected posts per write statement. Provider inputs per append were 906/440, 1,037/734 and 848/778 respectively. These counters measure statement batches between samples. In-flight work can fall in the next interval. The projection batches averaged 1.63, 1.23 and 1.03 posts. More processes divide the arrivals that can share a transaction while the cursor and durable outbox are still shared. The four mixed event loops were 96–97% busy. The lock samples do not measure time waiting in the application or the pool.

In the two plus two arm the live processes checked 81,306 and 82,105 principals in the 200/s window. Live event loops ran at 69% and 71% utilization, API loops at 97% and 95%. Three APIs with a single live process left that process 98% busy and the APIs at 72–80%. Its socket p95 reached 6,154 ms. One dedicated live process can become the limiting resource. At 50/s two live processes handled the entire offered load, but socket p95 was still 677 ms.

The four mixed native processes spent 71.3 ms summed across 304 measured calls to the binding at 200/s. Two dedicated native processes spent 29.8 ms across 140 calls. Four mixed processes gained 0.6 ACK/s in that run, while the two plus two arm lost 6.7 ACK/s. The selected rows, event loop work, socket writes and client scheduling differ between runs. Leave the experiment out of the installer.

Across the seven arms and all four measured windows, 18,845 of 34,300 offers were submitted. All 18,845 were acknowledged after drain. All 2,898,484 expected message events arrived and 36,253 focused reads completed their marks. The observer saw no leak and the probe recorded no duplicates, resets, disconnects or failed reads. The 15,455 skipped offers still fail acceptance. No 200/s arm qualified for a soak.

#### Scheduling control and repeat runs

A temporary scheduling control let multi-reader checks collect through the poll phase and shortened the wait for an incomplete dense batch from 100 to 8 ms. It used the same final authorization. At 20/s the four-process and split arms improved, but at 50/s they submitted 1,208 and 1,347 sends against 1,282 and 1,500. A faster split at 200/s coincided with nine company posts against twelve. The control remains outside the implementation.

The last two arms repeat the mixed roles in reverse order after making input order explicit in the locked snapshot query and sharing event construction with the ordinary projection. The columns follow the preceding table.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| poll-shard4 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 157 | 283 | 285 | 350 | 1.38 | 2728 | 0.00 |
| poll-shard4 | 50 | 1208/1500 | 40.0 | 15 | 210082/210118/210118 | 1364 | 1002 | 1005 | 1538 | 3.43 | 2902 | 0.13 |
| poll-shard4 | 200 | 747/3000 | 47.7 | 4 | 76528/78636/78636 | 1361 | 1196 | 1200 | 1536 | 3.35 | 2945 | 0.88 |
| poll-shard4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 128 | 279 | 280 | 371 | 1.25 | 2995 | 0.00 |
| split2of2-poll-shard | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 103 | 272 | 274 | 334 | 1.08 | 2838 | 0.00 |
| split2of2-poll-shard | 50 | 1347/1500 | 44.8 | 14 | 207124/207136/207136 | 924 | 2588 | 2588 | 2872 | 2.74 | 3110 | 0.07 |
| split2of2-poll-shard | 200 | 965/3000 | 62.2 | 9 | 141368/142980/142980 | 897 | 833 | 838 | 1139 | 3.03 | 3341 | 0.19 |
| split2of2-poll-shard | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 61 | 237 | 238 | 284 | 0.79 | 3393 | 0.00 |
| repeat-group4 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 318 | 468 | 470 | 741 | 1.44 | 2573 | 0.00 |
| repeat-group4 | 50 | 1435/1500 | 47.6 | 15 | 221498/221534/221534 | 808 | 601 | 604 | 973 | 3.47 | 2747 | 0.43 |
| repeat-group4 | 200 | 794/3000 | 50.8 | 8 | 115258/116376/116376 | 1153 | 973 | 978 | 1574 | 3.50 | 2928 | 0.75 |
| repeat-group4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 71 | 417 | 418 | 466 | 0.98 | 3025 | 0.00 |
| repeat-group2 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 183 | 327 | 330 | 422 | 1.00 | 1621 | 0.00 |
| repeat-group2 | 50 | 1367/1500 | 45.5 | 15 | 214742/214764/214764 | 1132 | 845 | 850 | 1469 | 1.90 | 1819 | 0.13 |
| repeat-group2 | 200 | 582/3000 | 36.7 | 5 | 75360/75992/75992 | 2103 | 1760 | 1762 | 2053 | 1.70 | 1910 | 3.41 |
| repeat-group2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 190 | 269 | 271 | 342 | 0.67 | 2004 | 0.00 |

The 200/s ranking reversed. Four processes repeated at 50.8 ACK/s and two at 36.7. Mean lock waiters on the pair climbed from 0.67 to 3.41. The pair admitted five company messages, down from eight. This host and admission pattern cannot demonstrate a stable scaling factor. Compare the same accepted traces on separate client, database and application hosts before sizing production pools. Measure API queueing and database service time independently of the live role.

Across the seven initial arms, two scheduling controls and two repeats, 28,890 of 53,900 offers were submitted. After drain the probe received all 4,404,740 expected message events for those sends, including 3,197,008 remote events. All 55,384 planned focused reads completed their marks. No duplicate, off-target event, reset or disconnect was observed. These totals exclude warm-ups and preliminary writer experiments. Two preliminary launches stopped before the load phase while a provider export was being edited.

The separate 10,000-device probe rotated lists of 500 keys over 200 rounds per shard count. Median TypeScript and native times per list were 71.3 and 65.3 microseconds on one shard, 51.3 and 56.2 on two and 46.4 and 58.2 on four. The native timing includes crossing Node-API and resolving local slots. A numeric device value of zero exposed a truthiness error in the experimental adapter. A regression test covers it. The end-to-end hub used connection objects throughout.

The final in-tree smoke test on 100 accounts used two APIs and two live processes with one Redis instance. It submitted and acknowledged 210/210 at 10/s, completed 448 read marks and counted 775/775 and 777/777 deliveries on the two shards of 50 devices. Aggregate submitted and scheduled p95 were 39 and 45 ms. This checks the wiring on a small fixture. The separate bus suite also passed against three Redis Cluster primaries with all 16,384 slots covered. The 10,000-account runs used standalone Redis.

### Primary query batching and dedicated live delivery (RT1, N5, CHAT-015, CHAT-174)

The goal remains 200 mixed company sends per second. A passing window needs every scheduled send, every acknowledgement and expected recipient, successful focused reads and no duplicates, unauthorized events or disconnects. Both scheduled and actual send-to-socket p95 must be at most 200 ms. A skipped offer fails the window. A short pass is required before attempting 30 minutes and then two hours.

These are single-host observations on the Windows and WSL setup described below. Each arm cloned the same PostgreSQL fixture and opened 10,000 accounts and an outside observer. A further 100,000 direct conversations, 10,000 small groups and 100 departments coexisted with the company room. Per 100 scheduled sends the mix was 60 direct, 30 small, nine department and one company. Each company send required 10,000 socket events, 55 message and sidebar reads, read marks, a list and summary and a paged reader check. The numbers here refer to company-wide traffic across those conversations. The driver called the appropriate API and WebSocket endpoints directly, bypassing the gateway. One worker ran inside the first API. Single-process runs used the memory bus. Multi-process runs used Redis, with the same 30 total database slots.

A separate diagnostic forced the activity timestamps of the test sessions to become due before a 20-second, 50/s window. Session expiry and the live authorization rules stayed unchanged. Both runs used SQL tracing. The original update path submitted 591/1,000 with socket p95 of 7,843 ms. The batched update path submitted 602/1,000 with p95 of 5,546 ms. The tracer recorded 90,846 and 67,577 database calls across the two windows respectively. They include concurrent reads and worker activity. The offered and accepted mixes differ, so these observations cannot isolate a throughput ratio.

The in-tree [company probe](chat-company.mts) allows the setup period in addition to the soak duration for its test accounts. It follows the receipt cursor until the focused readers are found, including when a later send advances other readers into the result. It rejects a repeated cursor, duplicate reader or unexpected identity. The temporary multi-window driver kept the original two-page check.

The first rows use the integrated working tree on `641264775`. Its worker uses the queue selection and claim path from that revision. The Chat page checks for threads and cards before requesting message details in bulk. For the following comparison the suffix is the total process count. A split arm has three APIs and one dedicated live process. Other arms serve HTTP and sockets together. Each arm started from a fresh clone of an aged fixture, with a warm-up before measurement. The driver skipped a scheduled send if 32 sends or 96 outstanding broadcasts were pending. The 50/s window ran for 30 seconds. The 20/s and 200/s windows ran for 15 seconds each. Recovery ran for 10 seconds at 10/s. Each window had up to 20 seconds to drain.

The counts under delivery show received by the window end, received after draining and expected from submitted sends. ACK/s counts only acknowledgements in the measured interval. Company counts submitted all-hands messages. Latencies are milliseconds. Socket p95 starts at submission and scheduled p95 includes driver lag for the submitted messages. CPU sums process cores and RSS sums sampled per-process peaks in MiB, excluding the client, PostgreSQL and Redis. Waiters sum mean observed advisory, transaction id and tuple waits. Each waiter is one connection.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| main1 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 219 | 201 | 203 | 360 | 0.64 | 1171 | 0.00 |
| main1 | 50 | 1237/1500 | 40.3 | 14 | 198550/199680/199680 | 1249 | 1149 | 1150 | 1416 | 1.00 | 1386 | 1.16 |
| main1 | 200 | 703/3000 | 44.7 | 3 | 62772/64398/64398 | 950 | 810 | 810 | 941 | 0.93 | 1369 | 2.19 |
| main1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 215 | 549 | 550 | 658 | 0.42 | 1441 | 0.00 |
| main2 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 481 | 610 | 615 | 923 | 1.19 | 1635 | 0.27 |
| main2 | 50 | 1154/1500 | 37.5 | 14 | 195758/196888/196888 | 1726 | 1206 | 1207 | 1896 | 1.93 | 1990 | 2.73 |
| main2 | 200 | 837/3000 | 53.7 | 6 | 98854/99984/99984 | 1032 | 1316 | 1317 | 1869 | 1.98 | 2072 | 3.13 |
| main2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 597 | 926 | 928 | 1054 | 1.11 | 2147 | 0.00 |
| main4 | 20 | 287/300 | 19.1 | 3 | 43706/43706/43706 | 2030 | 1304 | 1307 | 2306 | 2.02 | 2653 | 1.13 |
| main4 | 50 | 1326/1500 | 43.6 | 13 | 194515/195096/195096 | 994 | 911 | 912 | 1416 | 3.27 | 2749 | 1.45 |
| main4 | 200 | 649/3000 | 41.2 | 9 | 122933/123668/123668 | 1691 | 1321 | 1323 | 2284 | 3.30 | 2860 | 2.93 |
| main4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 158 | 291 | 292 | 358 | 1.04 | 2926 | 0.00 |
| mainsplit1of3 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 247 | 532 | 534 | 417 | 1.43 | 2778 | 0.00 |
| mainsplit1of3 | 50 | 1365/1500 | 45.3 | 14 | 206698/206730/206730 | 894 | 3557 | 3559 | 2832 | 3.02 | 3141 | 1.03 |
| mainsplit1of3 | 200 | 650/3000 | 41.4 | 8 | 103111/115158/115158 | 1428 | 4772 | 4781 | 4879 | 2.94 | 3302 | 1.65 |
| mainsplit1of3 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 377 | 496 | 498 | 567 | 0.73 | 3420 | 0.10 |

All 9,508 submitted posts were acknowledged after drain, out of 19,600 scheduled. All 1,439,268 expected socket deliveries arrived, including 842,741 across processes. The driver completed 18,182 focused read marks and reported zero wrong recipients, duplicate deliveries, resets, unexpected closes or read failures. The driver skipped 10,092 offers. No configuration met the challenge. These short windows do not qualify for the soak or establish a supported deployment limit.

At 50/s the integrated four-API arm confirmed 43.6/s with 911 ms socket p95. Three APIs with one live process confirmed 45.3/s but needed 3,557 ms at p95. At 200/s the single process accepted only three of 30 scheduled all-hands posts. Two APIs accepted six and four accepted nine. Comparing just the socket percentiles would reward skipping the most expensive posts. The single and dual API event loops were busy 96–99% of the time at 200/s. Four APIs reached 89–93%, with 2.93 database connections waiting on the three sampled lock types on average. A dedicated live process had to handle every recipient across the bus. Isolate the load generator and database on separate hosts before drawing conclusions about scaling across machines.

For context these diagnostic runs used the earlier working tree on `c778032dc` with an equivalent idle queue probe. The repeat replaces a single-process run that overlapped repository checks. These windows also included 35/s and 100/s for the mixed APIs. The same columns apply. Workload order, host load and accepted recipients vary between runs.

| Arm | Offered/s | Sent/offered | ACK/s | Company | Delivery | ACK p95 | Socket p95 | Scheduled p95 | Body p95 | CPU | RSS | Waiters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| batch2 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 849 | 448 | 450 | 734 | 1.22 | 1646 | 1.07 |
| batch2 | 35 | 520/525 | 33.3 | 6 | 84608/85184/85184 | 936 | 555 | 556 | 956 | 1.60 | 1745 | 1.60 |
| batch2 | 50 | 1275/1500 | 41.6 | 15 | 212778/213882/213882 | 1386 | 1316 | 1319 | 1783 | 1.86 | 2130 | 2.55 |
| batch2 | 100 | 662/1500 | 42.2 | 5 | 79905/81260/81260 | 1481 | 1302 | 1304 | 1640 | 1.75 | 2373 | 4.00 |
| batch2 | 200 | 645/3000 | 40.9 | 5 | 83976/85218/85218 | 1436 | 1130 | 1135 | 1588 | 1.92 | 2536 | 5.19 |
| batch2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 123 | 302 | 303 | 374 | 0.63 | 2341 | 0.10 |
| batch4 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 623 | 515 | 515 | 599 | 1.81 | 3122 | 0.47 |
| batch4 | 35 | 506/525 | 32.1 | 6 | 79838/84128/84128 | 1111 | 921 | 921 | 1345 | 3.02 | 3135 | 1.56 |
| batch4 | 50 | 1185/1500 | 38.9 | 12 | 175979/176552/176552 | 1315 | 1174 | 1176 | 1656 | 3.25 | 3300 | 2.37 |
| batch4 | 100 | 654/1500 | 41.5 | 12 | 150120/151736/151736 | 1125 | 963 | 978 | 1544 | 3.29 | 3416 | 0.94 |
| batch4 | 200 | 519/3000 | 32.5 | 5 | 67137/79224/79224 | 2434 | 2080 | 2081 | 2528 | 2.63 | 3496 | 4.82 |
| batch4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 288 | 350 | 352 | 461 | 1.02 | 3210 | 0.00 |
| repeat1 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 602 | 624 | 626 | 784 | 0.83 | 925 | 0.13 |
| repeat1 | 35 | 525/525 | 33.4 | 6 | 83341/85700/85700 | 730 | 674 | 676 | 908 | 0.94 | 944 | 0.69 |
| repeat1 | 50 | 1099/1500 | 35.6 | 14 | 182792/191710/191710 | 1453 | 2099 | 2101 | 2422 | 1.01 | 1322 | 1.84 |
| repeat1 | 100 | 452/1500 | 28.0 | 4 | 63132/64298/64298 | 1618 | 1404 | 1407 | 1766 | 1.03 | 1391 | 1.06 |
| repeat1 | 200 | 424/3000 | 26.1 | 4 | 62620/63262/63262 | 2459 | 2397 | 2399 | 2581 | 0.93 | 1381 | 1.69 |
| repeat1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 140 | 270 | 271 | 365 | 0.45 | 1394 | 0.00 |
| split1of3 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 372 | 983 | 987 | 558 | 1.83 | 2782 | 0.20 |
| split1of3 | 50 | 1416/1500 | 47.0 | 15 | 219392/219416/219416 | 868 | 2087 | 2089 | 1990 | 2.99 | 2831 | 0.97 |
| split1of3 | 200 | 837/3000 | 53.7 | 9 | 126470/127576/127576 | 1058 | 2651 | 2653 | 3482 | 3.05 | 2831 | 2.93 |
| split1of3 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 127 | 348 | 350 | 383 | 0.75 | 2844 | 0.00 |

### Role isolation and admission on the December 13 main snapshot (RT1, N5, CHAT-015, CHAT-174)

The challenge requires every offer at 200 posts/s, no missing, duplicate or unauthorized delivery, all focused reads and a push p95 within 200 ms. First pass a short window, then 1,800 seconds, then 7,200 seconds. For the in-tree company test use `CHAT_LOAD_PUSH_P95_MS=200` to check both submission-to-delivery and scheduled-to-delivery latency. This is an experimental objective. The short windows below failed that gate.

One Windows host (i7-13700H, 32 GB) ran the driver and Node processes. PostgreSQL 15 and Redis 7.2 ran under WSL. The 30 PostgreSQL pool slots were divided across processes, including any dedicated live processes. Only the first API ran a worker. One process used the in-memory bus. All processes shared the host CPU and memory without pinning. No eight-process load run was attempted given the remaining memory under four processes. The driver connected directly to the appropriate roles. Gateway proxy cost, object storage, real users editing Office documents and physical scale-out are outside this comparison.

The temporary driver used the same 10,000 online accounts and 110,101 conversations in each fresh database. Each hundred scheduled posts included 60 DMs, 30 ten-person groups, nine 500-person spaces and one 10,000-person space. These are mixed-company rates. Each submitted all-hands post generates 10,000 expected WebSocket deliveries and 55 focused readers. The corresponding reader counts for the other three kinds are 1, 1 and 5. The focused flow reads the message and sidebar, updates a private read position and checks receipts, including the second page for all-hands. Profiles use the existing live protocol, rotating send origins and the same final authorization. The driver skips an offer at 32 pending sends or 96 unfinished broadcasts. A skipped offer fails the window even if every attempted post is delivered.

For a narrower baseline the driver substituted the corresponding runtime sources at `c778032dc` into the same test harness, exercising send, push, body fetch and read marks. In the four-second warm-up only two of four requests were acknowledged, 10,002/10,512 deliveries arrived and 31/62 marks completed by the end of the 20-second drain. A reader timed out. The integrated branch completed that warm-up and sent 100/100 at 10/s with push p95 188 ms, then 300/300 at 20/s with p95 748 ms. This comparison omits the additional receipt and sidebar calls and cannot establish a speedup ratio.

The following rows include those calls. **merged4** is the integrated implementation before the new process split and HTTP batching. **split2of2** uses two APIs and two live processes, with the page preflight and batched primary reads. **batch** adds Redis admission on shared installations. **native4** adds the experimental Windows Rust Node-API bitmap candidate selector to batch4. **start4** combines scoped transaction start and locking. **start1**, **start2** and **cards4** also check for polls and surveys in the page preflight. Suffixes count processes. The 50/s windows lasted 30 seconds. The 20, 35, 100 and 200/s windows lasted 15 seconds, followed by a 10-second recovery window at 10/s. Each window drained independently for up to 20 seconds. Host contention varied between runs. These single observations do not isolate the effect of one change.

Ack/s counts acknowledgements before cutoff. Push counts show arrived at cutoff, arrived after drain and expected for submitted posts. WS, HTTP acknowledgement and focused body p95 are milliseconds from submission. CPU sums process cores and RSS sums sampled per-process peaks in MiB, excluding PostgreSQL, Redis and the driver. The last column is the mean number of database sessions observed waiting on advisory locks.

| Profile | Rate | Submitted/offered | Ack/s | All-hands | Push cutoff/final/expected | Ack p95 | WS p95 | WS p99 | Body p95 | CPU | RSS | Lock waits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| merged4 | 50 | 1185/1500 | 38.5 | 12 | 175986/176978/176978 | 1705 | 1063 | 1701 | 2226 | 3.27 | 3066 | 0.06 |
| split2of2 | 50 | 928/1500 | 29.9 | 11 | 151766/152356/152356 | 2120 | 2382 | 3570 | 3359 | 2.88 | 2919 | 0.16 |
| split2of2 | 200 | 537/3000 | 33.7 | 5 | 70714/72296/72296 | 2289 | 1354 | 1427 | 2580 | 2.53 | 3329 | 0.63 |
| batch4 | 50 | 1062/1500 | 34.5 | 13 | 177376/178514/178514 | 1843 | 1654 | 1971 | 2426 | 3.43 | 3022 | 0.29 |
| batch4 | 200 | 685/3000 | 43.5 | 8 | 107895/109910/109910 | 1679 | 1280 | 1626 | 2294 | 3.53 | 3256 | 0.31 |
| batch1 | 50 | 1184/1500 | 38.5 | 12 | 169443/173072/173072 | 1275 | 4946 | 6167 | 5305 | 1.01 | 1753 | 0.38 |
| batch1 | 200 | 625/3000 | 39.5 | 6 | 81565/93562/93562 | 1423 | 4276 | 5265 | 3712 | 0.99 | 1712 | 0.33 |
| batch2 | 50 | 1433/1500 | 47.1 | 14 | 209841/210496/210496 | 971 | 1311 | 2405 | 1682 | 1.95 | 2016 | 0.23 |
| batch2 | 200 | 654/3000 | 41.5 | 9 | 116694/120818/120818 | 1508 | 2038 | 3141 | 2494 | 2.02 | 2314 | 0.88 |
| native4 | 50 | 1214/1500 | 39.8 | 12 | 180009/180088/180088 | 1313 | 903 | 1347 | 1734 | 3.30 | 3519 | 0.37 |
| native4 | 200 | 424/3000 | 26.1 | 9 | 111394/112730/112730 | 2583 | 1808 | 2192 | 3014 | 3.29 | 3731 | 0.29 |
| start4 | 50 | 1249/1500 | 41.1 | 12 | 182483/182672/182672 | 1427 | 1279 | 1607 | 1796 | 3.27 | 3580 | 0.87 |
| start4 | 200 | 637/3000 | 40.3 | 4 | 72116/73220/73220 | 1786 | 1146 | 1691 | 1971 | 3.23 | 3705 | 1.38 |
| start1 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 357 | 237 | 253 | 474 | 0.95 | 986 | 0.33 |
| start1 | 35 | 440/525 | 27.6 | 5 | 70427/71380/71380 | 1670 | 2197 | 2636 | 2062 | 0.96 | 976 | 1.38 |
| start1 | 50 | 1085/1500 | 35.1 | 11 | 157045/163520/163520 | 1428 | 5952 | 7013 | 5907 | 0.98 | 1378 | 0.56 |
| start1 | 100 | 554/1500 | 34.9 | 5 | 70474/75832/75832 | 1594 | 4347 | 5444 | 4215 | 0.95 | 1621 | 1.18 |
| start1 | 200 | 629/3000 | 39.8 | 5 | 71648/83282/83282 | 1420 | 3479 | 4409 | 3688 | 1.01 | 1809 | 0.12 |
| start1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 487 | 685 | 695 | 873 | 0.78 | 1761 | 0.40 |
| start2 | 20 | 300/300 | 19.9 | 3 | 44751/44760/44760 | 803 | 575 | 787 | 1018 | 1.42 | 1827 | 0.73 |
| start2 | 35 | 515/525 | 33.3 | 6 | 85112/85166/85166 | 870 | 762 | 858 | 1054 | 1.95 | 1776 | 0.73 |
| start2 | 50 | 1098/1500 | 35.6 | 13 | 180904/184112/184112 | 1482 | 3359 | 5030 | 3359 | 1.94 | 1824 | 0.25 |
| start2 | 100 | 724/1500 | 46.2 | 6 | 89371/90152/90152 | 1060 | 1620 | 2186 | 1633 | 2.00 | 1849 | 0.56 |
| start2 | 200 | 699/3000 | 44.5 | 9 | 118567/121502/121502 | 1374 | 1726 | 3154 | 1971 | 1.93 | 1872 | 0.06 |
| start2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 538 | 562 | 626 | 958 | 1.17 | 2057 | 1.20 |
| cards4 | 20 | 300/300 | 19.7 | 3 | 44745/44760/44760 | 572 | 439 | 789 | 718 | 2.26 | 2721 | 0.60 |
| cards4 | 35 | 489/525 | 30.5 | 5 | 73276/74554/74554 | 1348 | 716 | 1221 | 1401 | 2.57 | 2879 | 1.75 |
| cards4 | 50 | 1158/1500 | 37.5 | 13 | 186217/187806/187806 | 1764 | 1301 | 1767 | 2057 | 3.21 | 2969 | 0.84 |
| cards4 | 100 | 737/1500 | 47.0 | 6 | 95446/96066/96066 | 1501 | 925 | 1322 | 1604 | 3.45 | 2980 | 0.69 |
| cards4 | 200 | 662/3000 | 42.0 | 9 | 115213/120786/120786 | 1774 | 1094 | 1585 | 2410 | 3.42 | 3028 | 0.44 |
| cards4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 124 | 404 | 427 | 512 | 1.29 | 3023 | 0.70 |

Across the final 18 windows the driver submitted 9,990/20,775 offers. Every submitted post was eventually acknowledged. All 1,533,198 expected deliveries arrived after allowing the drain. The driver recorded zero wrong recipients, duplicates, resets, unexpected closes and read failures. At 200/s only 629, 699, 662 of 3,000 offers were submitted for one, two and four processes respectively. The mixes actually submitted differ. Missing offers cannot be silently removed from a capacity claim. At 50/s the four-process run reduced WS p95 versus one process while submitting only 6.7% more posts. Neither the 30-minute nor the two-hour challenge gate was reached.

#### Where time went

At 50/s in batch4 each API's event loop was busy 95–97% of the window. PostgreSQL averaged about 2.5 active connections, with 0.29 waiting for advisory locks. The statement sample included 7,155 session queries and 12,127 membership and user queries. In a separate one-process CPU profile, socket writes (`writev` and `writeBuffer`) accounted for about 29% of sampled self time, and PostgreSQL result field setup about 6%. Socket writes include database traffic. The samples cannot assign all that time to the live channel. Fewer advisory waits do not establish spare end-to-end capacity.

At 50/s the experimental bitmap path ran 122 lookups per process and spent 22–27 ms per process including mask preparation in a 30-second window. It skipped small lists. The run sent 1,214 posts and recorded 903 ms WS p95. At 200/s only 424 of 3,000 offers were submitted. The selector accounted for under 0.1% of the wall interval per process. These runs do not establish a native speedup. No native binary is shipped by this experiment.

#### Redis interruption

One API with an embedded worker and one dedicated live process served 10/s. A TCP gate disconnected only the live subscriber from Redis for two seconds, eight seconds into a 25-second window. The API kept access to Redis. The first run counted 392,255 grouped reader checks in the window. Rebuilding small conversation audiences on replay reduced that count to 43,864 (88.8% fewer). WS p95 changed from 2,881 to 2,007 ms and p99 from 3,848 to 3,648 ms. Both delivered 42,540/42,540 by cutoff, completed 504 marks, and had zero duplicates and resets. Each follow-up window received 27,620/27,620 in 15 seconds, with p95 of 868 and 717 ms respectively. This is one pair of runs, including other changes to database reads and writes. The subscriber cannot deliver remote commits while disconnected.

Separate bus integration tests used three Redis 7.2 primaries on one host, verifying shared admission, sharded subscriptions and reconnect after connections were closed. No replica promotion was exercised. This differs from the standalone Redis server in the load runs.

### Rotating all-hands posts across API processes (RT1, CHAT-174)

On 2026-12-13 the mixed company run used 10,000 real WebSockets plus an outsider on each API. The isolated load driver, one to four Node API processes, WSL PostgreSQL 15.20 and Redis 7.2 shared one Windows i7-13700H. A single API used the memory bus. Only API zero ran the worker. Database pools totaled 30 slots (30, 15/15 or 8/8/7/7). No CPU pinning. Each arm started with a fresh clone of the 110,101-conversation fixture above. The workload was balanced, with one active reader per DM and team, five per department and 55 per company post. It checked the body, activity, read marks, receipt lookups, group counts and two company reader pages over HTTP while receiving live events.

The sender API advances one additional slot every 100 scheduled offers. This removes the accidental affinity of company posts to API zero on two or four nodes. A skipped offer still advances the deterministic room and reader selection. After one warm-up post of each kind, the same clients offered 20/s for 15 seconds, 35/s for 20 seconds, 50/s for 30 seconds, 80/s for 15 seconds and 10/s for 10 seconds. Each stage stopped submitting at 32 outstanding posts or 96 incomplete broadcasts and allowed up to 20 seconds to drain. The last stage measures service after a drain. The limit belongs to the generator. A skipped offer fails the stage. At 50/s the full target is 1,500 sends, 15 company posts, 223,800 message deliveries and 2,850 active reads.

The suffix gives the API count. All arms retain final authorization.

- **base** used the implementation before this sweep with the existing transactional position update.
- **node** grouped message and notification events in outbox writes, batched reader role lookups, shared equivalent placements and encoded frames and scheduled empty queues together.
- **rust** added an experimental native Node-API bitmap intersection and index extraction to **node**. The per-process index was invalidated on subscription and connection changes. The ordinary recipient map handled small lists. It used no WebAssembly.
- **fast** added a background grace interval for built-in echoes and dispatched the final full-audience read batch without waiting for its timer. It used the Node path.
- **joined** also wrote eligible notifications in the plain-post statement for at most 100 projected members.

ACK/s counts acknowledgements within the input window. WS shows distinct deliveries at cutoff, after drain and expected for submitted posts. Remote counts sockets on a different API from the sender. Latencies in ms start at submission. The WS distribution weights each recipient equally. CPU is the sum of API cores during input and RSS sums per-process sampled peaks in MiB. Waits is the mean number of connections sampled waiting on advisory locks. SQL seconds sum elapsed time across overlapping PostgreSQL position-and-post statements, including wait and execution. They cannot be added to wall time. The sample includes other activity on the host. These arms ran sequentially without randomized repeats.

| Arm | Offers/s | Sent / offered | ACK/s | Company posts | WS cutoff / final / expected | Remote final / expected | ACK p95 | WS p95 | WS p99 | Body p95 | Drain ms | CPU | RSS | Waits | SQL s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| base1 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | – | 572 | 577 | 627 | 881 | 185 | 0.94 | 962 | 0.40 | 0.7 |
| base1 | 35 | 614/700 | 29.3 | 5 | 78219/79574/79574 | – | 1358 | 2106 | 2978 | 2306 | 1101 | 1.02 | 963 | 0.67 | 6.6 |
| base1 | 50 | 824/1500 | 26.4 | 10 | 138442/144994/144994 | – | 1816 | 6290 | 7941 | 6808 | 3850 | 0.99 | 958 | 0.76 | 6.5 |
| base1 | 80 | 473/1200 | 29.4 | 5 | 71876/74562/74562 | – | 1977 | 4335 | 4891 | 4187 | 2439 | 0.98 | 1184 | 0.65 | 4.0 |
| base1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | – | 147 | 238 | 243 | 501 | 8 | 0.74 | 1375 | 1.40 | 0.0 |
| base4 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 33557/33557 | 339 | 401 | 445 | 562 | 167 | 2.02 | 2682 | 0.27 | 0.4 |
| base4 | 35 | 695/700 | 34.6 | 7 | 103913/103924/103924 | 77929/77929 | 855 | 577 | 636 | 926 | 132 | 3.17 | 2855 | 1.30 | 6.3 |
| base4 | 50 | 1094/1500 | 35.4 | 11 | 161460/163602/163602 | 122690/122690 | 1752 | 1611 | 2729 | 2156 | 1046 | 3.37 | 3011 | 0.35 | 9.3 |
| base4 | 80 | 539/1200 | 33.9 | 7 | 92428/94256/94256 | 70689/70689 | 1631 | 1387 | 2031 | 2076 | 1003 | 3.23 | 3062 | 1.19 | 8.0 |
| base4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 11176/11176 | 164 | 432 | 451 | 597 | 1 | 1.45 | 3092 | 1.00 | 0.0 |
| node1 | 20 | 300/300 | 19.8 | 3 | 44748/44760/44760 | – | 806 | 474 | 628 | 877 | 233 | 1.00 | 1084 | 1.33 | 0.7 |
| node1 | 35 | 490/700 | 23.0 | 5 | 67038/75102/75102 | – | 2639 | 6026 | 7586 | 6932 | 3635 | 0.88 | 1209 | 1.25 | 3.1 |
| node1 | 50 | 672/1500 | 21.3 | 8 | 94261/112792/112792 | – | 2087 | 8480 | 9972 | 8259 | 5808 | 0.98 | 1203 | 0.86 | 4.4 |
| node1 | 80 | 341/1200 | 20.6 | 7 | 75042/84456/84456 | – | 1996 | 5257 | 6375 | 5444 | 3653 | 0.99 | 1277 | 1.16 | 3.1 |
| node1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | – | 304 | 245 | 253 | 619 | 71 | 0.87 | 1245 | 0.90 | 0.1 |
| node4 | 20 | 300/300 | 19.7 | 3 | 44736/44760/44760 | 33557/33557 | 621 | 585 | 663 | 793 | 308 | 1.96 | 2933 | 1.87 | 2.8 |
| node4 | 35 | 602/700 | 28.5 | 7 | 99377/100494/100494 | 75354/75354 | 1672 | 1745 | 1878 | 2131 | 1245 | 2.85 | 3052 | 3.90 | 47.1 |
| node4 | 50 | 874/1500 | 28.1 | 12 | 158161/160664/160664 | 120485/120485 | 2469 | 2157 | 3834 | 2767 | 2826 | 2.79 | 3160 | 3.12 | 55.9 |
| node4 | 80 | 345/1200 | 20.9 | 5 | 65109/67954/67954 | 50963/50963 | 3157 | 3133 | 4622 | 4437 | 1238 | 2.34 | 3215 | 4.44 | 33.3 |
| node4 | 10 | 100/100 | 9.9 | 1 | 14920/14920/14920 | 11176/11176 | 297 | 436 | 453 | 549 | 104 | 1.76 | 3243 | 1.70 | 0.1 |
| rust4 | 20 | 300/300 | 19.9 | 3 | 44748/44760/44760 | 33557/33557 | 1418 | 910 | 1499 | 1595 | 219 | 2.69 | 2613 | 4.00 | 11.5 |
| rust4 | 35 | 521/700 | 24.6 | 6 | 84477/85652/85652 | 64224/64224 | 2200 | 1722 | 2635 | 2674 | 1215 | 2.63 | 2732 | 3.19 | 44.9 |
| rust4 | 50 | 808/1500 | 25.9 | 6 | 101197/103340/103340 | 77503/77503 | 2750 | 2359 | 3218 | 3299 | 1695 | 2.73 | 2957 | 3.59 | 80.9 |
| rust4 | 80 | 365/1200 | 22.3 | 5 | 66875/68066/68066 | 51059/51059 | 2513 | 2014 | 2923 | 3135 | 2012 | 2.55 | 2937 | 3.65 | 41.6 |
| rust4 | 10 | 100/100 | 9.9 | 1 | 14920/14920/14920 | 11176/11176 | 387 | 527 | 547 | 731 | 96 | 1.76 | 2992 | 1.50 | 0.1 |
| rust1 | 20 | 272/300 | 16.7 | 3 | 40030/44126/44126 | – | 2390 | 5425 | 5951 | 4848 | 1847 | 0.98 | 896 | 1.06 | 5.3 |
| rust1 | 35 | 400/700 | 18.4 | 5 | 64050/65228/65228 | – | 2745 | 3144 | 5069 | 3330 | 1671 | 0.99 | 1029 | 1.36 | 7.2 |
| rust1 | 50 | 570/1500 | 18.0 | 6 | 87210/89942/89942 | – | 2846 | 3718 | 5243 | 3798 | 1752 | 0.98 | 1015 | 2.06 | 12.5 |
| rust1 | 80 | 282/1200 | 16.7 | 3 | 42780/45270/45270 | – | 3005 | 3404 | 4461 | 4167 | 2954 | 0.96 | 1026 | 1.94 | 6.6 |
| rust1 | 10 | 100/100 | 9.9 | 1 | 14920/14920/14920 | – | 2095 | 1696 | 1725 | 2101 | 161 | 0.97 | 1037 | 0.60 | 1.0 |
| fast4 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 33557/33557 | 360 | 415 | 465 | 620 | 130 | 2.11 | 2702 | 0.67 | 0.8 |
| fast4 | 35 | 634/700 | 30.4 | 7 | 100925/101658/101658 | 76229/76229 | 1764 | 1571 | 1820 | 2424 | 1669 | 3.08 | 2861 | 0.57 | 16.7 |
| fast4 | 50 | 976/1500 | 31.5 | 12 | 161127/164152/164152 | 123116/123116 | 2003 | 1731 | 2693 | 2626 | 1580 | 3.22 | 3082 | 1.39 | 41.7 |
| fast4 | 80 | 533/1200 | 33.4 | 8 | 105923/106668/106668 | 80002/80002 | 1814 | 1748 | 2225 | 2408 | 966 | 3.38 | 3201 | 1.50 | 22.4 |
| fast4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 11176/11176 | 179 | 363 | 391 | 577 | 40 | 1.32 | 2972 | 2.10 | 0.0 |
| fast2 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 22356/22356 | 523 | 559 | 614 | 789 | 66 | 1.53 | 1752 | 0.60 | 1.8 |
| fast2 | 35 | 650/700 | 32.0 | 6 | 92178/92222/92222 | 46089/46089 | 1321 | 844 | 1055 | 1462 | 356 | 1.83 | 1784 | 1.00 | 15.8 |
| fast2 | 50 | 825/1500 | 26.4 | 12 | 151401/157988/157988 | 78966/78966 | 2571 | 4795 | 8072 | 4650 | 2650 | 1.84 | 1876 | 0.76 | 25.3 |
| fast2 | 80 | 457/1200 | 28.4 | 6 | 79744/82938/82938 | 41451/41451 | 2015 | 3397 | 5463 | 3238 | 1697 | 1.81 | 2081 | 1.71 | 15.2 |
| fast2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 7433/7433 | 287 | 425 | 447 | 505 | 75 | 1.27 | 2223 | 0.60 | 0.1 |
| fast1 | 20 | 300/300 | 19.5 | 3 | 44691/44760/44760 | – | 1108 | 867 | 956 | 1153 | 787 | 1.01 | 1243 | 0.69 | 3.8 |
| fast1 | 35 | 474/700 | 22.2 | 6 | 79628/82016/82016 | – | 2064 | 4122 | 4852 | 4089 | 1951 | 0.99 | 1255 | 0.95 | 8.2 |
| fast1 | 50 | 770/1500 | 24.6 | 8 | 110117/114762/114762 | – | 1939 | 6135 | 7714 | 6576 | 2114 | 0.96 | 1455 | 1.19 | 10.5 |
| fast1 | 80 | 276/1200 | 16.3 | 3 | 31561/43186/43186 | – | 4315 | 4366 | 4437 | 4670 | 1852 | 0.79 | 1537 | 2.35 | 15.5 |
| fast1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | – | 380 | 235 | 243 | 629 | 41 | 0.64 | 1501 | 1.50 | 0.1 |
| joined4 | 20 | 300/300 | 20.0 | 3 | 44760/44760/44760 | 33557/33557 | 510 | 434 | 804 | 585 | 72 | 1.88 | 3099 | 1.13 | 0.4 |
| joined4 | 35 | 697/700 | 34.6 | 7 | 104402/104426/104426 | 78303/78303 | 724 | 511 | 719 | 905 | 188 | 3.00 | 3297 | 0.85 | 2.0 |
| joined4 | 50 | 1184/1500 | 38.4 | 11 | 167159/168456/168456 | 126331/126331 | 1987 | 1581 | 3166 | 2346 | 1149 | 3.47 | 3474 | 0.87 | 9.7 |
| joined4 | 80 | 607/1200 | 38.3 | 4 | 72671/73402/73402 | 55053/55053 | 1793 | 1194 | 1592 | 2290 | 1107 | 3.35 | 3571 | 0.63 | 7.7 |
| joined4 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 11176/11176 | 207 | 446 | 474 | 718 | 41 | 1.38 | 3448 | 1.30 | 0.0 |
| joined1 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | – | 676 | 455 | 535 | 784 | 94 | 0.97 | 1050 | 0.67 | 0.4 |
| joined1 | 35 | 571/700 | 27.0 | 7 | 88586/95934/95934 | – | 1802 | 4733 | 5526 | 5321 | 3436 | 0.97 | 1327 | 0.48 | 2.4 |
| joined1 | 50 | 850/1500 | 28.0 | 8 | 109054/120576/120576 | – | 1982 | 8103 | 9290 | 7852 | 3643 | 1.02 | 1608 | 0.53 | 1.7 |
| joined1 | 80 | 345/1200 | 20.9 | 5 | 66284/67408/67408 | – | 2916 | 4147 | 5933 | 3960 | 921 | 0.95 | 1571 | 1.25 | 3.0 |
| joined1 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | – | 386 | 365 | 378 | 637 | 70 | 0.79 | 1569 | 1.40 | 0.0 |
| joined2 | 20 | 300/300 | 19.9 | 3 | 44750/44760/44760 | 22356/22356 | 784 | 715 | 753 | 942 | 164 | 1.50 | 1940 | 0.93 | 2.1 |
| joined2 | 35 | 621/700 | 29.4 | 7 | 100131/101600/101600 | 50799/50799 | 1547 | 1861 | 1977 | 2485 | 1418 | 1.81 | 2145 | 1.29 | 7.7 |
| joined2 | 50 | 934/1500 | 30.1 | 14 | 176933/187792/187792 | 93896/93896 | 1820 | 5071 | 6892 | 5446 | 3721 | 1.92 | 2444 | 0.18 | 4.6 |
| joined2 | 80 | 489/1200 | 30.5 | 3 | 43121/53602/53602 | 26795/26795 | 1566 | 3275 | 4413 | 3145 | 2285 | 1.87 | 2520 | 0.41 | 2.7 |
| joined2 | 10 | 100/100 | 10.0 | 1 | 14920/14920/14920 | 7433/7433 | 154 | 329 | 344 | 394 | 44 | 1.11 | 2570 | 0.60 | 0.0 |

Across 60 measured stages the driver submitted 27,174 of 45,600 offers. All submitted posts were acknowledged after drain. All 4,354,184 expected deliveries arrived, including 1,871,169 across processes. The driver verified 53,242 read marks, 27,174 receipt lookups and 302 company reader page pairs. It recorded no wrong recipient, duplicate, disconnect or reset. These totals exclude warm-up.

At 50/s both four-process runs **base4** and **joined4** admitted eleven company posts. In-window acknowledgements rose from 1,063 to 1,153 (+8.5%). WS p95 fell from 1,611 to 1,581 ms, while ACK p95 rose from 1,752 to 1,987 ms, WS p99 from 2,729 to 3,166 ms and body p95 from 2,156 to 2,346 ms. The two arms processed different totals. The intermediate **node4** and **fast4** runs regressed against the baseline. No speedup from an individual change is established.

The four-process **joined4** arm had event loop utilization between 90% and 94% at 50/s. PostgreSQL sampled 0.87 advisory and 0.55 transaction-id waiters on average. The position statement accumulated 9.75 database seconds across 1,184 posts, compared with 41.73 seconds for 976 posts in **fast4** and 9.27 seconds for 1,094 in **base4**. Remote WS p95 was 1,517 ms. All processes still receive the shared event stream for non-socket listeners. A local candidate index avoids queuing irrelevant sockets but leaves that broadcast and its decoding in place. The observations implicate both application work and shared write contention. They do not isolate Redis transport latency or time spent holding a lock.

Of the four-process **joined4** stages, 20/s met the short-window latency and completeness criteria. At 35/s three offers were skipped and WS p95 reached 511 ms. At 80/s only four of twelve scheduled company posts went through, which helps explain the apparently lower p95. The 10/s recovery window followed the drain. The 50/s gate failed so the 30-minute target run and higher capacity claims remain open.

At 50/s the final one, two and four APIs acknowledged 840, 903 and 1,153 posts during input. This is a 1.37× observed ratio from one to four processes. Delivery p95 fell from 8,103 to 5,071 to 1,581 ms. The single API spent 99.9% of wall time active in the event loop while PostgreSQL averaged 27 idle sessions. Each additional process took a share of the sockets and added CPU and memory cost. The three runs admitted eight, fourteen and eleven company posts respectively, so the two-process arm actually delivered the most frames. A fixed input of 50/s cannot demonstrate four times 28/s even with a perfect implementation.

Use matched admission and fan-out on independent machines for the next comparison. Measure the highest sustained rate that passes the same latency and delivery gates at each size, with sufficient offered load and a separate generator. Profile socket delivery and HTTP reads separately. Splitting a broadcast stream needs a recovery mechanism for node changes and durable consumers. Partitioning the transactional counter would require a safe resume point across pending commits.

The Rust kernel used a local Windows x64 Node-API library compiled with rustc 1.96 and no third-party crate. It accepted two packed masks and wrote the intersection's set bit indices into the same unshared Uint32Array. Its results matched an independent scan on 320 randomized mask sizes. A separate kernel comparison used identical pre-filled buffers and took the median of 11 alternating pairs of 1,000 calls after warming each implementation.

| Slots | Selected | JS ns/call | Native Rust ns/call |
| ---: | ---: | ---: | ---: |
| 2,500 | 125 | 177 | 119 |
| 2,500 | 2,500 | 2,208 | 1,238 |
| 10,000 | 500 | 862 | 362 |
| 10,000 | 10,000 | 9,082 | 5,150 |

At 50 offers/s each of the four native APIs executed 83 batches and selected 24,631 slots. Including packing, the native call and mapping indices to connections, each process spent 16.88–19.77 ms in this path over 30 seconds. The single native API spent 22.97 ms in 59 calls. These figures exclude downstream work. At four APIs the paired Node and Rust arms acknowledged 28.1 and 25.9 posts/s with WS p95 of 2,157 and 2,359 ms respectively. The Node arm admitted twelve company posts and the native arm only six. The kernel saving is too small to support a rollout based on this experiment. No native library was added to the installation.

### One to four API processes with the same database budget

On 2026-12-13 an isolated generator connected 10,000 accounts in one organization to separate Node processes on one Windows host. PostgreSQL 15.20 and Redis 7.2 ran in WSL. All runs used the same 110,101 conversations and 360,000 memberships. The connections were distributed round-robin with one additional nonmember per process. Each API subscribed to the shared bus except in the single-process arm, which used memory. Only the first API ran an embedded worker. The total application pool stayed at 30 connections, split 15/15, 10/10/10 or 8/8/7/7. This was a process count sweep on shared hardware without CPU pinning. It does not measure adding physical hosts.

Every 100 offers contained 60 DMs, 30 groups of ten, nine departments of 500 and one all-hands message. The generator assigned posts to APIs round-robin by offer index, so each all-hands post went through API zero with two or four nodes. Readers were distributed by user index. One reader in a DM or small room, five per department and 55 per all-hands post fetched the body and activity then marked it read. One lookup per post checked the receipt, one summary per group checked the count and each all-hands post also required two pages of readers. All deliveries went through final authorization.

Each arm warmed up with one post of each kind. The stages ran at 20/s for 25 seconds, 30/s and 50/s for 20 seconds each and 10/s for 10 seconds to check recovery. The generator skipped offers at 32 outstanding sends or 96 incomplete broadcasts. A drain of up to 20 seconds followed each window. A skipped offer fails the stage even if every admitted post was delivered. The proposed mixed target requires all 50/s, WS p95 at most 500 ms and no delivery or receipt errors before a 30-minute run.

The legacy arm used the separate counter increment. The cte arms returned the position from the same statement as the four projection writes. The commit and pace variants also used that statement. The commit arm observed the publisher's PostgreSQL commit result before falling back to outbox confirmation for unknown outcomes. The pace arm spread the start of periodic credential checks across 1.5 seconds of each two-second round. The experiments were independent. A suffix of b indicates a repeat. The second three-process run included two consecutive 50/s windows, shown in order. One earlier three-process setup stopped before any offers because a readiness check assumed equal integer shares. The corrected check allows the extra connection on API zero.

ACK counts acknowledgements before the cutoff. WS counts are distinct deliveries at cutoff, final and expected for submitted posts. Remote counts are deliveries to sockets on an API other than the posting API. A dash indicates no sample. Cross-process breakdown was added after the first two arms. Durations are milliseconds from actual submission, including the wait for a body when shown. CPU is the sum of API cores during input. RSS is the sum of per-API sampled peaks in MiB. Waits are sampled PostgreSQL advisory lock waiters. Each arm started from a fresh PostgreSQL clone of the same fixture. History grew between stages within each arm and host load varied. Differences across short runs cannot establish a capacity guarantee.

| Arm | APIs | Offers/s | Sent / offered | ACK at cutoff | All-hands | WS cutoff / final / expected | Remote final / expected | ACK p95 | WS p95 | WS p99 | Body p95 | CPU | RSS | Waits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| legacy | 4 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | - | 833 | 800 | 1104 | 1303 | 2.33 | 2905 | 0.24 |
| legacy | 4 | 30 | 590/600 | 589 | 6 | 88478/88488/88488 | - | 1005 | 943 | 1096 | 1302 | 3.00 | 2653 | 0.90 |
| legacy | 4 | 50 | 784/1000 | 755 | 10 | 136842/138738/138738 | - | 1517 | 1519 | 1696 | 2039 | 3.55 | 2819 | 1.52 |
| cte1 | 1 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | - | 564 | 389 | 523 | 719 | 0.83 | 1291 | 0.36 |
| cte1 | 1 | 30 | 600/600 | 591 | 6 | 89480/89520/89520 | - | 710 | 717 | 817 | 1175 | 0.96 | 1284 | 1.35 |
| cte1 | 1 | 50 | 631/1000 | 599 | 7 | 90961/99234/99234 | - | 1542 | 4246 | 6006 | 4608 | 1.00 | 1295 | 1.32 |
| cte2 | 2 | 20 | 500/500 | 499 | 5 | 74590/74600/74600 | 37150/37150 | 534 | 625 | 785 | 1112 | 1.45 | 1713 | 0.72 |
| cte2 | 2 | 30 | 600/600 | 588 | 6 | 89466/89520/89520 | 44583/44583 | 602 | 571 | 767 | 1025 | 1.75 | 1842 | 1.24 |
| cte2 | 2 | 50 | 724/1000 | 692 | 7 | 104004/107074/107074 | 53582/53582 | 1671 | 3102 | 4177 | 3085 | 1.93 | 1973 | 0.95 |
| cte4 | 4 | 20 | 500/500 | 499 | 5 | 74600/74600/74600 | - | 406 | 578 | 680 | 772 | 2.02 | 2753 | 0.40 |
| cte4 | 4 | 30 | 564/600 | 553 | 6 | 87321/87376/87376 | - | 1528 | 1541 | 1732 | 2121 | 2.97 | 2708 | 1.10 |
| cte4 | 4 | 50 | 678/1000 | 646 | 8 | 112288/112892/112892 | - | 2470 | 1935 | 3174 | 3121 | 3.37 | 2770 | 1.00 |
| pace4 | 4 | 20 | 489/500 | 489 | 5 | 73556/73566/73566 | 55116/55116 | 1666 | 977 | 1447 | 1864 | 2.60 | 2782 | 2.04 |
| pace4 | 4 | 30 | 575/600 | 574 | 6 | 87910/87920/87920 | 65861/65861 | 1372 | 900 | 1467 | 1659 | 2.82 | 2791 | 1.25 |
| pace4 | 4 | 50 | 742/1000 | 720 | 6 | 96182/96638/96638 | 72408/72408 | 1924 | 1452 | 2281 | 2267 | 3.32 | 2804 | 1.30 |
| commit1 | 1 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | - | 794 | 705 | 801 | 1174 | 0.85 | 1265 | 0.52 |
| commit1 | 1 | 30 | 572/600 | 543 | 6 | 86689/87922/87922 | - | 1502 | 1135 | 1260 | 1709 | 1.01 | 1354 | 1.45 |
| commit1 | 1 | 50 | 599/1000 | 570 | 6 | 87900/89012/89012 | - | 1479 | 3494 | 4849 | 3008 | 0.96 | 1341 | 0.86 |
| commit2 | 2 | 20 | 500/500 | 499 | 5 | 74590/74600/74600 | 37150/37150 | 787 | 513 | 665 | 881 | 1.45 | 1907 | 0.72 |
| commit2 | 2 | 30 | 600/600 | 593 | 6 | 89484/89520/89520 | 44583/44583 | 685 | 519 | 647 | 764 | 1.64 | 2021 | 1.50 |
| commit2 | 2 | 50 | 720/1000 | 689 | 7 | 106871/108520/108520 | 54223/54223 | 1392 | 1307 | 2578 | 1977 | 1.80 | 2163 | 2.48 |
| commit3 | 3 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | 49727/49727 | 1039 | 771 | 1082 | 1301 | 1.76 | 2640 | 0.84 |
| commit3 | 3 | 30 | 568/600 | 554 | 6 | 86471/87400/87400 | 58271/58271 | 1584 | 1237 | 2892 | 1792 | 2.54 | 2784 | 1.14 |
| commit3 | 3 | 50 | 621/1000 | 589 | 6 | 90370/94148/94148 | 62793/62793 | 2323 | 3647 | 5567 | 3960 | 2.57 | 2938 | 2.81 |
| commit3b | 3 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | 49727/49727 | 739 | 832 | 1119 | 1435 | 1.80 | 2149 | 0.32 |
| commit3b | 3 | 30 | 583/600 | 582 | 6 | 88432/88442/88442 | 58966/58966 | 1286 | 1046 | 1317 | 1733 | 2.39 | 2405 | 0.25 |
| commit3b | 3 | 50 | 689/1000 | 664 | 9 | 119568/122856/122856 | 81913/81913 | 2038 | 3218 | 4828 | 3683 | 2.68 | 2626 | 0.29 |
| commit3b | 3 | 50 | 865/1000 | 837 | 8 | 121829/123096/123096 | 82059/82059 | 1241 | 933 | 1219 | 1557 | 2.75 | 2784 | 1.33 |
| commit4 | 4 | 20 | 500/500 | 500 | 5 | 74600/74600/74600 | 55874/55874 | 970 | 787 | 904 | 1236 | 2.28 | 2626 | 0.56 |
| commit4 | 4 | 30 | 582/600 | 578 | 6 | 88916/88938/88938 | 66619/66619 | 1191 | 998 | 1140 | 1393 | 2.97 | 2727 | 0.70 |
| commit4 | 4 | 50 | 891/1000 | 871 | 10 | 142553/142750/142750 | 107112/107112 | 1004 | 1067 | 1223 | 1412 | 3.52 | 2827 | 0.38 |
| commit4b | 4 | 20 | 497/500 | 481 | 5 | 74027/74096/74096 | 55518/55518 | 1481 | 929 | 1302 | 1594 | 2.12 | 3096 | 1.76 |
| commit4b | 4 | 30 | 525/600 | 514 | 6 | 85142/85186/85186 | 63940/63940 | 1869 | 1638 | 1865 | 2391 | 3.01 | 3286 | 3.00 |
| commit4b | 4 | 50 | 690/1000 | 658 | 7 | 97787/101416/101416 | 76031/76031 | 1907 | 1785 | 2345 | 2590 | 3.12 | 3458 | 3.95 |

Across the 45 measured windows the generator submitted 21,579 of 25,200 offers. All submitted posts were acknowledged after drain. All 3,289,788 expected message deliveries arrived, including all 1,401,516 measured cross-API deliveries. No duplicate, wrong recipient, reset, disconnect or send failure was observed. The 41,373 successful read requests include stale marks. Two all-hands reader list checks failed in three-process 50/s windows. A completed request alone cannot establish a visible receipt.

The first failure returned fewer than 55 distinct readers across two pages. That run did not record cursor movement. The repeat checked each expected identity and found one absent reader among 89 returned. The next all-hands author was 52 positions ahead of the previous author in the generator's admitted sequence and overlapped the previous 55 readers. This person's delayed mark returned `moved=false`. In a separate three-API control, a timely mark advanced the cursor and appeared in the list. A mark arriving after the reader sent a later post did neither. A stale request cannot share earlier private history. This explains the repeat. The first failure remains unattributed. The reader assertions still count as failures.

For the commit variant at 50/s the single API acknowledged 28.5/s during input, two acknowledged 34.45/s, three ranged from 29.45 to 41.85/s and four ranged from 32.9 to 43.55/s. The busiest four-process run admitted all ten all-hands posts and dropped 109 other offers at the generator. The repeat admitted seven all-hands posts and skipped 310 offers. API event loop utilization across these 50/s windows ranged from 85% to 99%. Four-node mean advisory waiters varied from 0.38 to 3.95. Shared counter ordering, API scheduling and the cost of each recipient still matter. Neither more API processes nor either SQL optimization alone guarantees higher capacity. The 20/s and 30/s stages also showed regressions in some arms. Spreading credential checks did not establish a gain and was left out.

The 10/s recovery windows for the commit variant submitted all offers. WS p95 was 405 to 493 ms except for 1,238 ms on the three-process repeat after two 50/s stages. No 50/s window met both the offer and latency gates. A 30-minute run at that target and a step up to 100/s are pending. Recheck on distinct hosts with fixed CPU budgets and separate PostgreSQL, Redis and load generation. Retain the same mix and also rotate the all-hands publisher independently of node count before making a deployment recommendation.

For an in-repository check, run `node --experimental-strip-types --test --test-concurrency=1 tests/perf/chat-company.mts`. Start with the small fixture. Select `CHAT_COMPANY_NODES` from 2 through 8 and set `CHAT_COMPANY_REDIS` to an isolated Redis test endpoint. The node count includes every process. `CHAT_COMPANY_LIVE` reserves dedicated WebSocket processes and `CHAT_COMPANY_WORKER=separate` reserves one worker. Keep at least one API. With no separate worker the first API runs it. The probe divides 30 database connections across these processes and sends requests directly to the matching role. It uses a new test database on PostgreSQL for multiple processes. With one API it defaults to SQLite and the in-memory bus. Use `WORKSPACE_TEST_DATABASE_URL` to select a test PostgreSQL server. Set `CHAT_COMPANY_FULL=1`, `CHAT_COMPANY_PAGING=1`, `CHAT_LOAD_RATE=50`, `CHAT_LOAD_SECONDS=20` and `CHAT_LOAD_PUSH_P95_MS=500` to check one target window. Run the 1,800-second gate only after shorter stages pass. No production credentials or shared bus should be used.

The repository probe shares its first API with the generator and starts additional APIs sequentially as child processes. Its main CPU and RSS include the generator. Peer usage is reported separately. The separate-generator measurements above used a restored fixture, an independent API process for each node, a warm-up and multiple stages. Use the repository probe for repeatable correctness checks and fresh capacity measurements on a dedicated host. The two layouts have different resource accounting.

## Send and receipt

The [probe](chat-builtin.mts) creates 1,000 accounts and two 500-member spaces. Each active reader has its own authenticated WebSocket. A warm-up message must reach every reader before measurement. The generator sends plain text through HTTP at a requested 100/s for 3 seconds. Throughput includes the time to drain all requests. Latencies start at actual request launch and end at the HTTP response or the corresponding live event. They exclude reading the body and rendering it. Every row has 300 successful sends and all expected receipts, zero duplicates and zero wrong-room events.

| Readers per space | Revision | Confirmed/s | Send p95, ms | Live p95, ms | Receipts |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Base A | 70.2 | 1174 | 2510 | 300 |
| 1 | RT1 A | 60.0 | 2008 | 2358 | 300 |
| 1 | Base B | 61.6 | 1687 | 3073 | 300 |
| 1 | RT1 B, concurrent local verification | 38.2 | 4720 | 5232 | 300 |
| 8 | Base A | 54.7 | 2160 | 4683 | 2400 |
| 8 | RT1 A | 52.7 | 2631 | 2919 | 2400 |
| 8 | Base B | 57.7 | 1731 | 4641 | 2400 |
| 8 | RT1 B | 50.8 | 2902 | 3165 | 2400 |

These paired development runs used the original sources from `6e938b567` and the implementation with four local writer slots per organization before the final tab-close and authorization scheduling fixes. The live router was off. With eight readers per room, receipt p95 fell by 32–38% and HTTP acknowledgement was slower in both pairs. A single reader showed substantial variation. No overall throughput improvement is established. At this rate the queue grows and both the 100/s and one-second objectives remain unmet.

To repeat, use the same probe on each revision and run `node --test tests/perf/chat-builtin.mts` alone. Set `WORKSPACE_TEST_DATABASE_URL` to a disposable PostgreSQL server with permission to create databases. Omit it for SQLite. Set `CHAT_LOAD_PEOPLE=1000`, `CHAT_LOAD_READERS=8` per room, `CHAT_LOAD_RATE=100` and `CHAT_LOAD_SECONDS=3` for the table. Repeat with 1 reader, then use 20, 50 and 100/s for 10 seconds each. Run on an idle reference host, alternate revisions and retain all errors and late samples. A timeout or missing receipt fails the probe.

## Deployment retest after the live fixes

Retested on `5c9580aaf` using `node --test tests/perf/chat-builtin.mts` on the same host after stopping local verification. The first three rows use 1,000 active WebSockets across two 500-member spaces. The last three use 1,000 members with 16 WebSockets in all. Each case was run once. The load generator and server share a process. These numbers are sensitive to machine load.

| Readers per space | Router | Offered/s × seconds | Confirmed/s | HTTP p95 | Live p95 | Receipts |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 500 | Base `6e938b567` | 20 × 3 | 5.6 | 9.08 s | incomplete | 17,500 / 30,000 |
| 500 | Default scan | 20 × 3 | 10.2 | 3.28 s | 3.44 s | 30,000 / 30,000 |
| 500 | Rust | 20 × 3 | 10.2 | 2.92 s | 3.91 s | 30,000 / 30,000 |
| 8 | Rust | 20 × 10 | 20.0 | 0.05 s | 0.42 s | 1,600 / 1,600 |
| 8 | Rust | 50 × 10 | 48.6 | 0.93 s | 1.52 s | 4,000 / 4,000 |
| 8 | Rust | 100 × 10 | 60.3 | 6.58 s | 6.80 s | 8,000 / 8,000 |

Only the original implementation missed the observation deadline. None of the candidate runs had missing, duplicate or wrong-room deliveries. Both routing modes had similar confirmed rates with every member connected. No stable Rust benefit in dense rooms is established.

For the three fully connected rows, set `CHAT_LOAD_READERS=500`, `CHAT_LOAD_RATE=20` and `CHAT_LOAD_SECONDS=3`. For the other three set `CHAT_LOAD_READERS=8`, `CHAT_LOAD_SECONDS=10` and the listed rate. Set `WORKSPACE_LIVE_ROUTER` only for the Rust rows. The base was run with the same probe against unchanged sources. A concurrent verification run had a material effect on timings. At 1,000 active connections it took the default scan 14.00 s and Rust 8.73 s at p95, with only 15,460 of the original server's 30,000 receipts observed by the deadline. Avoid ranking the routing modes from these samples.

## Routing alone

Run `node tests/perf/chat-routing.mts` with `WORKSPACE_TEST_LIVE_ROUTER` set to the [built artifact](../../engines/PLAN.md#rt1-portable-live-routing). Each path checks the same set of peers before 20 warm-ups and 200 alternating measurements. This isolates candidate selection and final pattern matching. It excludes access, network, storage and JSON encoding.

| Matching out of 10,000 | Scan median, ms | Rust and Wasm median, ms |
| ---: | ---: | ---: |
| 100 | 0.204 | 0.010 |
| 500 | 0.248 | 0.042 |
| 10,000 | 0.341 | 0.602 |

Sparse subscriptions benefit. Returning every connection across the Wasm boundary costs more than scanning. Leave the index disabled for a dense room unless the actual workload demonstrates a gain.

## One conversation with 10,000 connected members

This development probe uses the built-in chat backend, a PostgreSQL 15 database and one Windows host (Intel Core i7-13700H, 32 GB, Node 24.14.1). The load generator runs in its own process. Every trial starts fresh API processes and restores the same conversation, history and 10,000 distinct member identities. Every member opens an authenticated WebSocket and subscribes to message creation. An additional nonmember on each API subscribes to the same event. Measurement starts after all subscriptions are active and all members have received a warm-up message.

One API uses the in-memory bus and a 30-connection database pool. Two APIs share one Redis 7.2 broker on loopback, split the 30 database connections equally and hold 5,000 member sockets each. Sends alternate between the two APIs. One embedded worker runs in both configurations. The broker is used for cross-process events. This trial covers two processes sharing a host and a single Redis server.

The client measures HTTP launch to receipt on each distinct member WebSocket. It also counts messages delivered to **every** member. The 1/s trial sends for 120 seconds. The 100/s trial schedules for 60 seconds and permits 32 outstanding HTTP requests and 256 messages awaiting full delivery. A saturated generator skips the offered send and records it. Each trial allows a further 90 seconds to drain. Receipt coverage uses the messages actually posted. Admission is reported separately so a saturated run cannot appear to have sustained the offered rate. A percentile over received messages alone can hide disconnected readers.

The experimental Windows Rust writer accepts only sockets that passed the same Node resource check. It groups authorized recipients of an identical frame within a microtask, looks up loopback handles on the current libuv loop and calls `uv_try_write`. Node handles incomplete writes. A JavaScript control constructs the same shared frame and batch and calls the ordinary socket writer. All measurements use plaintext loopback. The production install continues to use the TypeScript transport.

### One send per second for two minutes

Each arm acknowledged all 120 POSTs and expected 1,200,000 unique receipts. CPU is mean API process CPU during the sending interval, in fully occupied cores. RSS is the peak API working set during that interval, summed across simultaneous samples for two processes. The database, broker and driver are measured separately. The p95 column shows launch-to-receipt time. An incomplete arm shows only the observed p95 of the recipients that arrived by cutoff.

| Writer | APIs | Mean cores | Peak RSS, GiB | Receipts at stop | Receipts by cutoff | Messages received by all | Push p95 | Resets |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| Original Node | 1 | 1.00 | 2.32 | 210,000 | 430,000 | 43/120 | incomplete (167.67 s observed) | 0 |
| Optimized Node | 1 | 0.60 | 1.77 | 1,200,000 | 1,200,000 | 120/120 | 0.56 s | 0 |
| Optimized Node + Redis | 2 | 0.88 | 1.97 | 1,200,000 | 1,200,000 | 120/120 | 0.49 s | 0 |
| JavaScript shared frames | 1 | 0.63 | 1.87 | 1,200,000 | 1,200,000 | 120/120 | 0.86 s | 0 |
| Rust writer | 1 | 0.98 | 1.52 | 582,824 | 886,354 | 19/120 | incomplete (89.08 s observed) | 3,345 |
| Rust writer + Redis | 2 | 1.52 | 1.84 | 191,379 | 191,379 | 0/120 | incomplete (56.92 s observed) | 9,683 |

The two Node APIs delivered all 600,000 cross-node receipts. HTTP acknowledgement p95 was 120 ms with one and 150 ms with two. For one Node API, the first member's receipt had p95 230 ms. The sampled final read decision had p95 at most 500 ms, and the connection's delivery queue wait had p95 at most 10 ms. PostgreSQL averaged 0.30 cores during input and 0.02 lock-waiting backends over the observation period. The two-API configuration used 0.36 PostgreSQL cores and 0.002 Redis cores during input.

The two Rust APIs made 21,624 native batches to deliver 191,379 received frames during input. Each batch walked the current process's libuv handles. At cutoff, 6,670 readers had reset while waiting for authorization and 3,013 had exceeded their pending delivery limit. No Node write fallback was recorded in either Rust arm. A single-API pilot on an earlier revision did reach all 1,200,000 receipts with the Rust writer at 700 ms p95. The isolated final run did not reproduce that result. Each final arm ran once. Median host CPU during the optimized steady arms ranged from 24% to 32%, and was 59% in the original implementation's arm.

### One hundred offered sends per second for one minute

The schedule offered 6,000 messages per arm, or 60 million potential member receipts. Every posted message received an HTTP acknowledgement. The admitted column shows how much of that schedule actually reached the server. The client counts only unique receipts of those messages. Across all ten isolated trials there were zero duplicate or nonmember receipts.

| Writer | APIs | Admitted / 6,000 | Mean cores | Peak RSS, GiB | Receipts at stop | Receipts by cutoff (% of admitted) | Messages received by all | Push p95 | Resets |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: |
| Optimized Node | 1 | 182 | 1.06 | 1.90 | 1,419,695 | 1,820,000 (100%) | 182/182 | 21.08 s | 0 |
| Optimized Node + Redis | 2 | 282 | 2.07 | 2.81 | 2,198,710 | 2,801,010 (99.33%) | 195/282 | incomplete (22.56 s observed) | 248 |
| Rust writer | 1 | 89 | 1.01 | 1.06 | 342,128 | 772,464 (86.79%) | 7/89 | incomplete (84.78 s observed) | 1,937 |
| Rust writer + Redis | 2 | 272 | 1.93 | 2.69 | 1,870,969 | 2,163,541 (79.54%) | 79/272 | incomplete (25.80 s observed) | 3,144 |

One Node API acknowledged 150 messages before input stopped. It drained the 182 admitted messages in another 11.1 s. HTTP acknowledgement p95 was 15.73 s and the first member's receipt had p95 15.72 s. The sampled per-recipient read decision had p95 at most 500 ms, while queued delivery work had p95 at most 10 s. An average of 2.89 PostgreSQL backends waited for locks over input and drain. These overlapping measurements describe separate stages of the same requests.

Two Node APIs acknowledged 250 messages before input stopped. They delivered 1,400,360 of the 1,410,000 expected cross-node receipts by cutoff. All 248 resets came from the pending delivery limit. PostgreSQL used 0.92 cores and Redis used 0.003 cores during input. Across concurrent database sessions, advisory transaction lock statements accumulated 419 s of database execution time during the phase. Both API processes together delivered 4.67% of the original 60 million offered receipts. This configuration increases delivered volume and still falls short of the 100/s release target.

Use the TypeScript writer for this workload. Qualifying a group-size recommendation for a deployment also needs its target message rate, number of simultaneously connected readers, network and latency objective. The writer experiment covers only Windows loopback TCP and the final socket-write stage.

## Release gate

Run the reference deployment with deep history, page insertion, notification, second-device reads and membership revocation as specified in the [plan](../../modules/chat/PLAN.md#rt1-live-delivery). Sample pool occupancy and PostgreSQL lock waits separately from the local wait queue. Repeat with two API machines, stop one, break the Redis subscription and check ordered recovery or reset. Compare a single hot room with many busy rooms before changing the remaining organization-wide commit order.
