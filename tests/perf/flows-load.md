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

## Reading the result

Each measured burst prints one JSON record. Inspect the test exit status as well. The test requires successful admission, distinct run and task IDs, one attempt, a completed task and run, matching organization, actor, Flow and task, and the expected marker at every step. It checks the automation queue's two concurrent slots per organization across workers and reconciles the total against the workers' Prometheus counters. A backlog remaining five minutes after the start fails the drain check.

| Field | Measurement |
| --- | --- |
| `runsPerSecond` | Completed tasks divided by time from the first submission to the last recorded task end, including drain |
| `admissionMs` | Submission to the API response |
| `queueMs` | Task creation to first lease, including any time before the enqueue transaction commits |
| `serviceMs` | First lease to task end |
| `completionMs` | Submission to task end. Admission and queue time can overlap |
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
