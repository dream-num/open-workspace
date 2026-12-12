# Single-machine performance and hardware sizing (up to 300 seats)

Recommended hardware, storage sizing, PostgreSQL and Node.js tuning, and measured single-machine benchmark results for Open Workspace organizations up to 300 active people (BP46, `PRF-001` to `PRF-003`).

For initial server setup, database migration (`pnpm db:move`), and containers, see [installation.md](installation.md). For Prometheus `/metrics`, Grafana dashboards, and operational alerts, see [administrator.md](administrator.md) and [operations.md](operations.md).

---

## 1. Single-machine hardware sizing table

A single-machine deployment runs all workspace roles (`api`, `collab`, `worker`) inside one Node.js process alongside PostgreSQL (or SQLite for small teams) and optional services (native `open-workspace-mail`, Tuwunel Chat, Meet media worker).

| Tier | Seats (typical concurrent active) | vCPU | RAM | Storage IOPS & media | Recommended database | `WORKSPACE_DATABASE_POOL` | Disk sizing breakdown (Drive + Mail + PostgreSQL + Backups) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Small team** | 1–50 seats (5–10 active) | 4 vCPU | 8 GB | Local SSD / NVMe (≥ 3,000 IOPS) | `sqlite` (or `postgres` 15+) | 10 (if Postgres) | **Total ≥ 250 GB**: Drive blobs 100 GB · `open-workspace-mail` blobs 50 GB · DB & WAL 20 GB · Local staging/backups 80 GB (replicate encrypted backups off-host) |
| **Growing company** | 50–150 seats (15–30 active) | 8 vCPU | 16 GB | Local NVMe SSD (≥ 10,000 IOPS) | **`postgres` 15+** | 20 | **Total ≥ 1 TB**: Drive blobs 500 GB · `open-workspace-mail` blobs 200 GB · PostgreSQL data + WAL 80 GB · Local backup staging 250 GB (+ off-host backup/S3) |
| **Full Business Plus** | 150–300 seats (30–60 active) | 8–12 vCPU | 32 GB | Dedicated NVMe SSD / RAID-1 (≥ 25,000 IOPS) | **`postgres` 15+** | 30 | **Total ≥ 2.5 TB** (or S3 object store for Drive blobs): Drive blobs 1.5 TB · `open-workspace-mail` blobs 450 GB · PostgreSQL data + WAL 150 GB · Backup staging & temp 400 GB (+ off-host backup/S3) |

### Optional services capacity add-ons (150–300 seats)

- **Native Mail (`services/mail`, `open-workspace-mail`)**: reserve 1–2 vCPU and 1–2 GB RAM on the same host (or a [separately operated mail node](../../services/mail/README.md#cluster-deployment-boundary)) plus ~1.5 GB/seat/year average mailbox growth (stored in `connectors/storage` under `mail/v1/sha256/...` with SHA-256 deduplication and Zstd compression).
- **Meet media (`services/media`, mediasoup) & recording (`services/recorder`)**: reserve 2–4 vCPU and 2–4 GB RAM when hosting simultaneous 10–25 participant video calls or active recordings.
- **File cover renderer (`services/covers`)**: reserve 1–2 vCPU and 2 GB RAM for headless Chromium snapshot rendering.
- **Private AI models (`services/llm`)**: always run on a separate GPU host reached by URL ([decision 0016](../decisions/0016-heavy-work-optional-and-queued.md)); never co-locate local LLM inference on the 300-seat application machine.
- **Why PostgreSQL above 50 seats**: SQLite serializes writes on a single connection inside the Node.js event loop. At 40 concurrent active users, SQLite exhibits ~143 ms p95 event-loop lag and multi-second p99 write stalls, whereas PostgreSQL keeps event-loop p95 lag near ~13.6 ms with predictable sub-second p95 latencies across all APIs.

---

## 2. PostgreSQL tuning by deployment tier

Apply these baseline settings in `postgresql.conf` (or container command flags) on a dedicated single machine sharing RAM with Open Workspace, `open-workspace-mail`, and the OS page cache:

| Setting | 1–50 seats (8 GB RAM) | 50–150 seats (16 GB RAM) | 150–300 seats (32 GB RAM) | Why |
| --- | --- | --- | --- | --- |
| `shared_buffers` | `1GB` | `2GB` | `4GB` | Keeps hot catalog, grants, department, and FTS indexes resident in PostgreSQL memory without starving Node.js and OS page cache |
| `effective_cache_size` | `3GB` | `8GB` | `16GB` | Guides the planner toward index scans over sequential scans |
| `max_connections` | `60` | `100` | `150` | Covers `WORKSPACE_DATABASE_POOL` (`30`) + collaboration SDK pool + admin/backup (`pg_dump`) + `open-workspace-mail` (sharing PostgreSQL) with headroom |
| `max_locks_per_transaction` | `128` | `256` | `256` | Prevents `out of shared memory` lock-table exhaustion across wide schema migrations and concurrent multi-store transactions |
| `work_mem` | `8MB` | `16MB` | `24MB` | Keeps catalog/department/calendar sorts and `tsvector` ranking in RAM |
| `maintenance_work_mem` | `256MB` | `512MB` | `1GB` | Accelerates `VACUUM`, `ANALYZE`, and index creation during upgrades |
| `checkpoint_completion_target` | `0.9` | `0.9` | `0.9` | Spreads dirty buffer writes smoothly to avoid p99 I/O latency spikes |
| `random_page_cost` | `1.1` | `1.1` | `1.1` | Reflects NVMe/SSD random read latency so PostgreSQL prefers index lookups |
| `wal_compression` | `lz4` (or `on`) | `lz4` (or `on`) | `lz4` (or `on`) | Reduces WAL disk bandwidth during busy Chat, Drive, and collaboration bursts |

Example Docker Compose PostgreSQL command for 150–300 seats:

```yaml
command:
  - postgres
  - -c
  - shared_buffers=4GB
  - -c
  - effective_cache_size=16GB
  - -c
  - max_connections=150
  - -c
  - max_locks_per_transaction=256
  - -c
  - work_mem=24MB
  - -c
  - checkpoint_completion_target=0.9
  - -c
  - random_page_cost=1.1
```

---

## 3. Node.js runtime and Open Workspace tuning

Configure the following environment variables for a 150–300 seat single-machine deployment:

```sh
# Database & connection pool
WORKSPACE_DATABASE=postgres
WORKSPACE_DATABASE_URL=postgres://workspace:…@127.0.0.1:5432/workspace
WORKSPACE_DATABASE_POOL=30

# Node.js V8 heap limit (leave RAM headroom for PostgreSQL, open-workspace-mail, media worker, and OS page cache)
# - 8 GB host:  --max-old-space-size=2048
# - 16 GB host: --max-old-space-size=4096
# - 32 GB host: --max-old-space-size=8192
NODE_OPTIONS="--max-old-space-size=8192"

# Structured production logging without per-request debug overhead
WORKSPACE_LOG=json
WORKSPACE_LOG_LEVEL=info

# Prometheus metrics listener (internal loopback only; alert rules in deploy/monitoring/alerts.yml)
WORKSPACE_METRICS=127.0.0.1:9464
WORKSPACE_METRICS_TOKEN="<long-random-token>"
```

### Key Prometheus indicators to watch as you approach 300 seats

- `workspace_database_pool_connections{state="waiting"} > 0`: raise `WORKSPACE_DATABASE_POOL` (within PostgreSQL `max_connections`) or add PgBouncer in transaction mode.
- `nodejs_eventloop_lag_seconds{quantile="0.99"} > 0.1`: check CPU saturation or move off SQLite onto PostgreSQL.
- `process_resident_memory_bytes`: verify RSS plateaus cleanly under sustained daily load (the `OpenWorkspaceHighResidentMemory` alert in [`deploy/monitoring/alerts.yml`](../../deploy/monitoring/alerts.yml) tracks sustained growth).
- `workspace_http_request_duration_seconds`: monitor p95 against the `PRF-001` budgets below.

---

## 4. Measured 300-seat single-machine benchmark results

Measurements below were captured directly from this repository using `pnpm bench:300 --engine both --concurrency 40 --rounds 25 --pool 30` (`scripts/benchmark-300-seats.ts`).

### Test environment and seeded dataset

- **Machine**: Apple M3 Pro (11 vCPU, 36 GB RAM, `darwin/arm64`, Node `v24.20.0`, PostgreSQL `16.13`)
- **Dataset**: **300 active seats**, 16 departments (3-level hierarchy with heads and primary/secondary assignments), 8 workspace groups, 10 shared drives, **1,900 Drive files** (personal + shared folders, Docs, Sheets, Slides, grants, `file_marks`), 360 week-view Calendar events with multi-attendee invitations, 10 Chat spaces with 150 initial messages (via in-process Matrix stand-in), 320 Unified Search indexed Drive passages, and 10 Meet meetings
- **Workload**: **40 concurrent active users** issuing **1,000 mixed HTTP requests** (with real session cookies and live permission checks) over loopback HTTP
- **Client entry script budget (`pnpm build` / `scripts/budget.mjs`)**: measured **`4.4 KB gzip`** against the **100 KB gzip** budget because all heavy editors and SDK chunks load dynamically via `import()`

### Summary comparison (PostgreSQL vs SQLite at 40 concurrent active users / 300 seats)

| Metric | PostgreSQL (`pool=30`) | SQLite | `PRF-001` target (PostgreSQL) |
| --- | ---: | ---: | ---: |
| Total requests / Error rate | 1,000 / **0.00%** | 1,000 / **0.00%** | 0.00% |
| Sustained throughput | **144.95 req/s** | 129.25 req/s | — |
| Overall latency p50 / p95 / p99 | **174.58 / 751.37 / 1,317.24 ms** | 199.36 / 670.70 / 2,106.95 ms | — |
| Event-loop lag p50 / p95 / p99 | **10.15 / 13.56 / 14.81 ms** | 70.65 / 143.39 / 184.81 ms | p95 ≤ 50 ms |
| RSS memory (before → peak → after) | 901 → 1,124 → 1,124 MB | 709 → 839 → 763 MB | Bounded, no leak |

### Per-operation latency breakdown (40 concurrent active users / 300 seats)

| Operation | Workload | Postgres p50 (ms) | Postgres p95 (ms) | Postgres p99 (ms) | SQLite p50 (ms) | SQLite p95 (ms) | `PRF-001` p95 budget (Postgres) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `drive.file.list` | Drive catalog listing | 164.32 | **249.69** | 280.81 | 198.74 | 357.54 | ≤ 350 ms |
| `drive.file.search` | Locale-aware Drive name search | 157.18 | **264.67** | 277.93 | 198.51 | 357.62 | ≤ 350 ms |
| `drive.file.open` | Docs/Sheets metadata open (`GET /workspace-api/files/:id`) | 130.60 | **233.87** | 251.55 | 204.92 | 357.53 | ≤ 300 ms |
| `drive.file.update` | Docs/Sheets metadata save (`drive.file.update`) | 263.73 | **415.46** | 438.18 | 172.59 | 328.93 | ≤ 500 ms |
| `calendar.event.list` | Calendar 7-day week view + invitations | 189.04 | **287.97** | 321.82 | 163.49 | 257.19 | ≤ 350 ms |
| `chat.message.list` | Chat space timeline page | 160.65 | **247.47** | 264.68 | 195.23 | 455.26 | ≤ 350 ms |
| `chat.message.send` | Chat message send + Matrix relay | 313.47 | **468.97** | 516.32 | 517.44 | 888.80 | ≤ 600 ms |
| `directory.lookup` | Org directory & department tree/members | 148.06 | **248.45** | 277.31 | 199.37 | 357.56 | ≤ 350 ms |
| `knowledge.search` | Unified cross-app search + live auth check | 660.37 | **990.11** | 1,059.05 | 199.38 | 1,346.65 | ≤ 1,200 ms |
| `meet.call.join` | Meet listing & session join | 350.49 | **1,728.34** | 1,842.42 | 202.51 | 299.25 | ≤ 2,000 ms |

Single-user uncontended p50 latencies on the same 300-seat dataset (1,900 files) measured `3.45 ms` (SQLite) / `6.32 ms` (Postgres) for `drive.file.open`, `4.18 ms` / `5.93 ms` for `directory.lookup`, `3.73 ms` / `7.42 ms` for `chat.message.list`, and `2.70 ms` / `6.43 ms` for `meet.call.join`.

### Bottlenecks identified and fixed in BP46

Running the 300-seat benchmark exposed six concrete hotspots that were fixed directly in the codebase (cutting overall PostgreSQL p95 by **43%**, `knowledge.search` p95 from **2,466 ms → 990 ms**, and boosting SQLite throughput by **+51%**):

1. **O(N²) trash ancestry check in Drive listing & search** (`platform/core/src/files.ts`, `modules/drive/server/access.ts`, `index.ts`, `search.ts`): replaced per-file `isTrashed(files, file)` linear scans with an O(N) memoized `trashedIds(files)` pass.
2. **Full-catalog load on single-file open/read** (`modules/drive/server/access.ts`, `modules/drive/server/index.ts`): switched `access.view(caller, id)` and `allowed(caller, id, action)` from loading all workspace files (`catalog(workspace)`) to ancestor-scoped recursive lookup (`catalog(workspace, [id])`).
3. **Chat conversation N+1 in authorization subjects** (`modules/chat/server/access.ts`, `platform/database/src/schema/chat.ts`): replaced serial per-membership `repository.conversation()` loops with a single joined `activeConversations(workspace, user)` SQL query, and passed `matchGrantedSubjects` in `authorization.reach()` so Drive listings without Chat-space grants skip Chat queries altogether.
4. **Authorization hot-path allocations & repeated policy queries** (`modules/authorization/server/service.ts`, `modules/authorization/server/index.ts`): skipped action-table allocation for unreachable resources in `reach()`, switched subject matching to O(1) `Set` lookups, and cached the 6-setting organization `AccessPolicy` with synchronous invalidation via `configuration.onChange("authorization", ...)`.
5. **Calendar native search N+1 fan-out** (`modules/calendar/server/knowledge.ts`, `platform/server-core/src/knowledge-query.ts`): pre-filtered and id-sorted candidates before calling `calendar.event.get`, stopped early once `productPage` reached lookahead capacity, batched occurrence windows into one `calendar.event.list` read, and used single-calendar scoping in `get()` when `event.canEdit` holds.
6. **SQLite dynamic `IN (?, ...)` compilation & missing hot-path indexes** (`platform/database/src/sqlite/access.ts`, migration `570` in `platform/database/src/schema/performance.ts`): added pre-prepared SQLite queries for wide resource sets (> 128 ids) and added migration `570` indexes on `file_marks (workspace_id, user_id)`, `grants (workspace_id, subject_kind, subject_id)`, `files (workspace_id, created_at, id)`, and `workspace_department_members (workspace_id, department_id)`.

---

## 5. Running benchmarks locally and in CI

### Local 300-seat load benchmark (`pnpm bench:300`)

```sh
# SQLite only (no external database needed)
pnpm bench:300 --engine sqlite --concurrency 40 --rounds 25

# Both SQLite and PostgreSQL, saving JSON and Markdown reports
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  pnpm bench:300 \
    --engine both \
    --concurrency 40 \
    --rounds 25 \
    --pool 30 \
    --json reports/benchmark-300-seats.json \
    --markdown reports/benchmark-300-seats.md
```

### Fast CI regression test

`apps/api/src/performance-bp46.test.ts` runs as part of `pnpm test:unit` on both SQLite and PostgreSQL:

```sh
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test apps/api/src/performance-bp46.test.ts
```

### Dedicated GitHub Actions benchmark workflow

[`.github/workflows/performance.yml`](../../.github/workflows/performance.yml) runs nightly and on demand via **Actions › Performance Benchmark (300 Seats) › Run workflow**, verifying the 100 KB gzip bundle budget, running `performance-bp46.test.ts`, executing `pnpm bench:300`, publishing the Markdown table to the GitHub Actions job summary, and uploading both JSON and Markdown artifacts for 30 days.
