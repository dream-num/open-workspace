# Flow load and worker scaling

This probe covers the carry out stage (FLW-032, FLW-053, W14). It asks how long people wait for a manual Flow to finish when several people start work at once.

## Reproduce

Run from a checkout with dependencies installed and `pnpm modules` completed. Each invocation creates a temporary database through the PostgreSQL test fixture. Leave `WORKSPACE_TEST_DATABASE_URL` unset for embedded PostgreSQL, or point it at a disposable test service with permission to create databases. Run one configuration at a time.

```sh
# One API with an embedded worker, then the same API with one or two worker processes.
for workers in 0 1 2; do
  FLOW_ORGS=10 FLOW_PEOPLE=100 FLOW_ROUNDS=4 FLOW_CONCURRENCY=100 FLOW_TRIALS=3 \
    FLOW_WORKERS=$workers node tests/perf/flows-load.mts
done

# Repeat with FLOW_ORGS=1 to isolate the organization share.

# Use a single assignment in every Flow to measure the shortest manual path.
FLOW_ORGS=10 FLOW_PEOPLE=100 FLOW_ROUNDS=4 FLOW_CONCURRENCY=100 FLOW_TRIALS=3 \
  FLOW_STEPS=1 FLOW_WORKERS=2 node tests/perf/flows-load.mts

# One organization submits 900 of 1,000 runs. Ten others share the remaining 100.
for workers in 1 2; do
  FLOW_ORGS=11 FLOW_HOT_PEOPLE=180 FLOW_PEOPLE=200 FLOW_ROUNDS=5 FLOW_CONCURRENCY=200 \
    FLOW_WORKERS=$workers node tests/perf/flows-load.mts
done

# Mix one-step runs with 50-step runs.
FLOW_ORGS=4 FLOW_PEOPLE=32 FLOW_ROUNDS=3 FLOW_CONCURRENCY=32 FLOW_STEPS=50 \
  FLOW_WORKERS=2 node tests/perf/flows-load.mts

# Repeat the long mix at the probe's concurrency ceiling with retained run history.
for workers in 1 2; do
  FLOW_ORGS=16 FLOW_PEOPLE=256 FLOW_ROUNDS=4 FLOW_CONCURRENCY=256 FLOW_STEPS=50 FLOW_TRIALS=3 \
    FLOW_WORKERS=$workers node tests/perf/flows-load.mts
done
```

The [probe](flows-load.mts) creates real membership and session records with the API test factory. Each member creates and activates a private Flow. Within each organization, alternating users get one or `FLOW_STEPS` (default four) `set` steps. Each step copies a request marker. The driver submits `FLOW_PEOPLE × FLOW_ROUNDS` live runs in round-robin order with up to `FLOW_CONCURRENCY` outstanding requests. A new request takes a slot as soon as the API answers. There is no barrier between rounds.

The API uses Fastify injection through the authenticated capability route. Standalone workers run the application entry point in separate processes, with the same files and database. The module set is limited to organization, authorization, admin, localization, files, drive and automation. The poll interval is 100 ms (`FLOW_INTERVAL_MS`) and each server uses its default database pool. Up to 16 warm-up runs precede the measured trials. Trials reuse the same workers and retain earlier history.

`FLOW_WORKERS` defaults to zero (embedded) and accepts up to eight standalone workers. Start with one, then two. Use four and eight only on a host with enough memory, CPU and PostgreSQL connection capacity for all the processes. Run each configuration separately and keep the database and API resources fixed when measuring worker scaling.

## Reading the result

Each measured burst prints one JSON record after validation. Require a passing test summary and exactly `FLOW_TRIALS` records before comparing configurations. The test requires successful admission, distinct run and task IDs, one attempt, a completed task and run, matching organization, actor, Flow and task, and the expected marker at every step. It checks the automation queue's two concurrent slots per organization across workers and reconciles the total against the workers' Prometheus counters. A backlog remaining five minutes after the start fails the drain check.

| Field | Measurement |
| --- | --- |
| `runsPerSecond` | Completed tasks divided by time from the first submission to the last recorded task end, including drain |
| `admissionMs` | Submission to the API response |
| `queueMs` | Task creation to first lease, including any time before the enqueue transaction commits |
| `serviceMs` | First lease to task end |
| `completionMs` | Submission to task end. Admission and queue time can overlap |
| `apiLoopMs` | API process event loop delay p95 and max at 5 ms resolution, from first submission through the drain check, excluding history verification |
| `running` | Peak simultaneous task intervals overall and within any one organization |
| `perWorker` | Change in completed `automation.run.execute` counters per process |
| `hotQueueMs`, `otherQueueMs` | Queue times for the large organization and the other organizations combined |

Latency summaries use nearest-rank p50, p95 and p99 in milliseconds. The probe times a bounded burst on one host. It excludes network ingress, inter-host latency, gateway routing, external connectors and model calls. It gives no sustained production capacity guarantee.

The split between API and worker processes follows [n8n's queue mode](https://docs.n8n.io/hosting/scaling/queue-mode/) and its [single and multiple instance benchmarks](https://docs.n8n.io/hosting/scaling/performance-benchmarking/). The organization skew and completion checks draw on [Dify's tenant concurrency and queue monitoring settings](https://github.com/langgenius/dify/blob/main/docker/envs/core-services/api-worker.defaults) and [a reported failure to finish concurrent workflows](https://github.com/langgenius/dify/issues/26883). Workloads and hardware differ across products.

## Local measurements

The host ran Ubuntu 24.04 under WSL on an Intel Core i7-14700 with Node 24.22.3 and embedded PostgreSQL 18.7. Both builds use the dependencies pinned at `bc9e8a77b`.

For the balanced comparison, copy the same probe into a clean checkout of `bc9e8a77b` and run the first matrix on both builds. Each row below covers three consecutive bursts of 400 live runs for 100 members in ten organizations. All 7,200 measured runs passed. Each latency column is the median of the three burst p95s in milliseconds. The throughput column gives the median and the range of those three samples.

| Build | Workers | Runs/s (range) | Admission | Queue | Execution | Completion |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Main | Embedded | 51.83 (43.97–53.76) | 856 | 4,284 | 47 | 5,010 |
| Revised | Embedded | 57.58 (47.12–59.67) | 893 | 3,612 | 41 | 4,322 |
| Main | One separate | 60.10 (49.28–61.27) | 919 | 3,256 | 174 | 4,017 |
| Revised | One separate | 70.40 (54.31–70.93) | 927 | 2,206 | 131 | 3,141 |
| Main | Two separate | 55.26 (54.13–55.26) | 1,195 | 2,663 | 255 | 3,846 |
| Revised | Two separate | 71.85 (55.94–73.10) | 1,087 | 1,705 | 168 | 2,833 |

Separating one worker from the revised API raised median throughput by 22%. A second worker added 2%, within run-to-run variation, and reduced completion p95 by 10%. Its higher execution and admission times offset part of the shorter queue. Start with one separate worker for this workload. If queue delay remains high across organizations, try another worker while watching the database pool and completion latency. Each process adds its own pool and CPU demand on this shared host.

Repeating the same three bursts with all 100 members in one organization gave a different result. All 3,600 runs passed. The revised embedded worker, one separate worker and two separate workers completed a median 47.14, 55.01 and 46.84 runs/s respectively. Completion p95 was 5,916, 4,609 and 5,238 ms. Each configuration peaked at two running tasks. Another worker can take over an expired lease but cannot raise the organization's share.

The skewed workload below used one measured burst per configuration.

| 200 members, 90% from one organization | One worker | Two workers |
| --- | ---: | ---: |
| Completed | 1,000 | 1,000 |
| Runs/s | 34.24 | 34.19 |
| Large organization's queue p95 | 15,128 ms | 14,199 ms |
| Other organizations' queue p95 | 518 ms | 314 ms |
| Completion p95 | 17,879 ms | 16,601 ms |
| Peak active tasks | 4 | 8 |

The second worker gave smaller organizations faster access to slots in this burst. Aggregate throughput barely changed.

### Longer runs under pressure

In the small 50-step mix, both workers together completed 96 runs with 2,448 verified steps and a completion p95 of 1,025 ms. Raising concurrency to 256 across 16 organizations produced a much larger backlog. Half the people had one-step Flows and half had 50-step Flows. Each burst comprised 1,024 runs and 26,112 steps. An initial burst on each configuration returned 38.46 and 55.20 runs/s for one and two workers respectively.

The table reports a fresh three-burst comparison on the revised build. Each configuration kept the prior bursts' run history. Latencies are medians of the three burst percentiles.

| 256 members, 16 organizations | One worker | Two workers |
| --- | ---: | ---: |
| Completed | 3,072 | 3,072 |
| Runs/s by burst | 33.95, 36.49, 33.68 | 57.48, 54.12, 53.30 |
| Median runs/s | 33.95 | 54.12 |
| Admission p95 | 3,980 ms | 3,526 ms |
| Queue p95 | 14,360 ms | 6,166 ms |
| Execution p95 | 242 ms | 242 ms |
| Completion p95 | 18,200 ms | 9,498 ms |
| Completion p99 | 18,499 ms | 9,657 ms |

For this mix, use two workers when several organizations are backlogged. The second worker raised median throughput by 59% and reduced completion p95 by 48%. The largest drop came from queue time. The observed peak rose from four to eight concurrent tasks while each organization stayed within its share of two. These figures describe the combined change in concurrency and Flow length relative to the shorter workload. They do not isolate the effect of step count alone.

## Follow-up at `a5895e9bd`

The same probe and host measured organization-scoped run transactions, queue admission, input validator reuse and grouped assignment history. All queue limits and worker counts stayed the same. A 50-step chain of pure assignments now takes four PostgreSQL step writes. Each step still has its own record. A Flow with calls or waits saves any preceding assignments before it makes the call or starts waiting. This workload measures local orchestration. External calls, model latency and network hops need separate measurements.

### Long and short Flows together

Each row covers three bursts of 1,024 runs with 256 members across 16 organizations. The first two rows come from the earlier long-run comparison. Latencies are medians of per-burst percentiles in milliseconds. Throughput includes draining the queue.

| Build | Workers | Runs/s (range) | Admission p95 | Queue p95 | Execution p95 | Completion p95 | Completion p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier | 1 | 33.95 (33.68–36.49) | 3,980 | 14,360 | 242 | 18,200 | 18,499 |
| Earlier | 2 | 54.12 (53.30–57.48) | 3,526 | 6,166 | 242 | 9,498 | 9,657 |
| Follow-up | 1 | 69.96 (64.47–76.11) | 2,501 | 6,206 | 80 | 8,047 | 8,137 |
| Follow-up | 2 | 89.79 (76.06–90.18) | 2,540 | 2,909 | 96 | 4,475 | 4,618 |

With two workers the follow-up completed 66% more runs per second and cut completion p95 by 53% against the previous two-worker build. On the follow-up alone, adding a second worker improved throughput by 28% and reduced completion p95 by 44%. All three dual-worker bursts exceeded 75 runs/s and finished at p95 below six seconds. Queue p95 reached 3,023 ms in the slowest queue sample.

### Short Flows and repeatability

The table uses 100 people across ten organizations, four runs each. Each row covers three bursts in a fresh fixture. The first comparison measured two workers before one, with the longer workload between them. The repeat measured one worker followed by two. The earlier build was measured again before this work began.

| Build and order | Workers | Runs/s (range) | Admission p95 | Queue p95 | Execution p95 | Completion p95 | Completion p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier, fresh baseline | 2 | 69.37 (68.25–70.50) | 1,102 | 1,756 | 175 | 2,887 | 2,991 |
| Follow-up, first | 2 | 102.59 (77.03–106.78) | 830 | 1,149 | 86 | 1,693 | 1,712 |
| Follow-up, first | 1 | 55.09 (49.17–55.49) | 1,272 | 2,952 | 127 | 3,825 | 3,902 |
| Follow-up, repeat | 1 | 46.69 (42.96–53.12) | 1,699 | 3,896 | 119 | 4,739 | 4,811 |
| Follow-up, repeat | 2 | 64.82 (46.77–73.73) | 1,365 | 1,523 | 159 | 2,360 | 2,442 |

Two workers reduced median completion p95 in both comparisons. Only two of six dual-worker bursts cleared 100 runs/s. One worker fell below the earlier 70.40 runs/s median in both groups. The host was shared and the trials were sequential. Repeat the comparison on reserved resources before sizing a deployment. The one-step-only control on two workers produced 49.74, 59.67 and 69.70 runs/s with a median completion p95 of 2,339 ms. This control still authenticates each actor and keeps run, step and task history.

In the skewed burst, the two workers completed 1,000 runs at 37.38 runs/s. Queue p95 was 14,469 ms in the organization submitting 90% of the work and 70 ms for the other ten organizations combined. This is one sample of isolation under contention.

### Adjacent comparisons by organization count

To reduce time between comparisons, each group ran the same 100-person, 400-run short workload in the order below. Each row uses a fresh database and gives medians across three bursts, with latencies in milliseconds. The earlier build is `1591f55bc` and the follow-up is `a5895e9bd`. The shared host still allows variation between rows.

| Organizations | Build | Workers | Runs/s (range) | Admission p95 | Queue p95 | Execution p95 | Completion p95 | Completion p99 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Earlier | 1 | 58.62 (48.34–63.55) | 745 | 3,367 | 105 | 4,490 | 4,540 |
| 1 | Follow-up | 1 | 68.50 (54.72–69.50) | 799 | 2,971 | 58 | 3,532 | 3,586 |
| 1 | Follow-up | 2 | 62.43 (52.69–67.87) | 843 | 3,238 | 63 | 3,911 | 3,943 |
| 1 | Earlier | 2 | 57.60 (44.95–57.60) | 824 | 3,751 | 108 | 4,458 | 4,535 |
| 10 | Earlier | 1 | 71.57 (54.93–74.61) | 926 | 2,158 | 128 | 3,035 | 3,053 |
| 10 | Follow-up | 1 | 109.92 (77.34–118.52) | 615 | 1,446 | 59 | 1,853 | 1,870 |
| 10 | Follow-up | 2 | 124.80 (119.19–127.80) | 640 | 884 | 75 | 1,419 | 1,443 |
| 10 | Earlier | 2 | 72.11 (56.80–72.35) | 1,072 | 1,675 | 171 | 2,805 | 2,950 |

For one organization, start with one worker for throughput. Its median rose 17% between builds. The share of two concurrent tasks is shared across workers. Adding a worker on the follow-up lowered median throughput by 9% here. Two earlier isolated follow-up bursts were slower at 27.18 and 30.13 runs/s with one and two workers respectively.

With ten organizations and two workers, median throughput rose 73% between builds and completion p95 fell 49%. Adding a worker on the follow-up alone raised median throughput by 14% and reduced completion p95 by 23%.

### Local targets and limits

These are proposed engineering targets for this probe. Across all nine follow-up bursts with ten organizations and two workers, five met both 100 runs/s and a completion p95 of at most two seconds. None met the 500 ms admission p95 target. With 16 organizations and the long mix, all three dual-worker bursts met 75 runs/s and a completion p95 of at most six seconds. Two met the three-second queue p95 target. Measure admission under sustained load on dedicated hosts before setting production limits.

Across the 36 measured follow-up bursts above, the probe verified 18,744 runs and 186,372 step outputs. These counts exclude warm-up runs and earlier-build controls.

## Challenge experiment at `d13c6dd21` (settings changes subsequently removed)

The controls use `2946bf1a8` with the same updated probe. The experiment combined admission and rank checks, wrote a page of leases together, returned finished tasks directly, combined outbox publication locks with the insert, confirmed event IDs in groups and read Flow limits from a fresh settings snapshot. The queue still grants two slots per organization and four per worker. The last section reports the retained version.

The comparison uses the same WSL host and embedded PostgreSQL on disk. Short and single-step runs use 100 people in ten organizations. Mixed runs use 256 people in 16 organizations and alternate between one and 50 steps. Every person submits four runs. For two workers, each workload runs in two orders, with three measured bursts per build in each order. Each invocation has a fresh database. The host is shared and the measurements are sequential.

An earlier control during heavy I/O contention reported two attempts for a task in the third short burst. The actor and organization matched. The strict single-attempt check failed, so that invocation is excluded. The observation does not establish a repeated external effect. These Flows only copy input values.

### Query counts

In separate diagnostics, one worker processed 400 short runs against a temporary PostgreSQL database on tmpfs. Counting PostgreSQL client calls during the burst, drain and verification showed 16,513 to 13,755 API calls and 30,579 to 23,366 worker calls, down 21% combined. The worker read `config_values` 810 times compared with 3,610 previously. The counts include polling and background work. Throughput was similar at 101.78 and 100.60 runs/s. These diagnostics are excluded from the disk measurements.

### Two workers on disk

The two order columns show median runs/s in each set of three bursts. Single-step ran the new build first in the first set. Short and mixed ran the control first. The second set reversed each pair. The remaining columns use all six bursts per row. Latencies are medians of per-burst p95s in milliseconds. For even sample counts the median averages the two middle observations.

| Workload | Build | First set | Second set | Runs/s | Admission | Queue | Execution | Completion |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Single-step | Control | 46.47 | 64.09 | 56.05 | 1,542 | 1,725.5 | 208.5 | 3,407.5 |
| Single-step | New | 128.99 | 63.20 | 73.56 | 1,243.5 | 1,793 | 118 | 2,646.5 |
| Short | Control | 129.03 | 74.95 | 98.00 | 845.5 | 1,049 | 101 | 1,699 |
| Short | New | 152.26 | 74.52 | 83.46 | 1,133 | 1,349 | 83.5 | 2,154.5 |
| Mixed | Control | 99.92 | 74.40 | 87.87 | 2,708 | 3,143.5 | 111 | 4,820.5 |
| Mixed | New | 65.38 | 70.66 | 66.67 | 3,876.5 | 6,894.5 | 203.5 | 8,742.5 |

In the first set, one worker completed 110.65 short and 48.03 mixed runs/s. Two workers reached 1.38 and 1.36 times those rates, respectively. The proposed 1.9 times scaling goal remains open. The skewed burst measured 16,128 ms queue p95 for the largest organization and 137 ms for the other ten combined.

The new build completed 16,216 runs and verified 248,908 step outputs across 25 bursts in these comparisons, including the single-worker and skew tests. Two of six short bursts met 150 runs/s. None met 200 ms admission p95 or one second completion p95. No single-step burst reached 220 runs/s. No mixed burst reached 100 runs/s, one second queue p95 or three seconds completion p95. These are local challenge goals. The probe does not measure a sustained error budget or recovery from a machine failure.

### Isolating settings reads

Both orders showed lower mixed throughput with the experimental build. A further comparison ran the same 256-person workload with two workers and three bursts per configuration, in the order shown.

| Changes relative to control | Runs/s (range) | Admission p95 | Queue p95 | Execution p95 | Completion p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue and outbox | 97.84 (32.81–108.54) | 1,988 | 4,209 | 69 | 5,256 |
| Queue, outbox and settings | 91.72 (75.12–109.32) | 2,127 | 3,586 | 95 | 4,993 |
| Control | 88.43 (64.59–90.35) | 2,438 | 3,347 | 104 | 4,832 |

The settings change offered no consistent benefit to justify a broader change to configuration transactions. The branch restores the original settings reads. The ranges overlap, and the host was busy during some bursts. These trials cannot isolate the cause of an individual slow burst.

## Retained queue and outbox changes at `eaaea383c`

The retained build completed 10,744 runs and verified 166,372 step outputs in 16 bursts on disk. Each row below covers three bursts. The counts include one more burst with a hot organization. The latency columns are medians in milliseconds. The API process recorded event loop p95 between 5.34 and 6.14 ms across the 16 bursts.

| Workload | Workers | Runs/s (range) | Admission p95 | Queue p95 | Execution p95 | Completion p95 | Completion p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Single-step | 2 | 66.95 (66.10–97.78) | 1,069 | 1,963 | 81 | 2,868 | 2,909 |
| Short | 1 | 99.33 (77.04–107.70) | 907 | 1,313 | 51 | 1,848 | 1,868 |
| Short | 2 | 92.96 (56.99–94.10) | 800 | 1,651 | 123 | 2,235 | 2,270 |
| Mixed | 1 | 92.84 (80.35–120.00) | 1,852 | 4,054 | 51 | 5,410 | 5,493 |
| Mixed | 2 | 124.63 (42.78–136.73) | 1,595 | 2,394 | 54 | 3,560 | 3,595 |

For the mixed workload, the second worker raised median throughput by 34% and cut completion p95 by 34%. Two bursts cleared 100 runs/s. The slowest reached only 42.78 runs/s and had a completion p95 of 17.71 seconds. All three missed the three-second completion and one-second queue targets. For short runs, the second worker lowered throughput by 6%. Keep one worker as the starting point for this workload on the measured host. None of the single-step or short bursts met their throughput targets.

When one organization submitted 90% of 1,000 runs, its queue p95 reached 7,075 ms. The other ten organizations together saw 113 ms, within the 200 ms target in this one burst. A separate repeat of the single-worker SQL diagnostic recorded 14,097 API and 26,266 worker calls, down 14% combined from the control.

These bursts do not establish sustained capacity. Multi-host scaling, four and eight workers, a 24-hour soak and recovery within five seconds still need dedicated measurements.
