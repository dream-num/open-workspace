# Administrator guide (single-machine deployment)

End-to-end guide for installing, configuring, securing, monitoring, backing up, upgrading, and troubleshooting a single-machine Open Workspace deployment for an organization of up to 300 people (BP48, MON-001 to MON-003).

This guide pulls together the daily operator workflows and links to the focused references for each subsystem:

- [Installing a workspace server](installation.md) — storage, database engines, containers, environment variables, private IPv4 HTTPS, and firewall setup
- [Single-machine performance and hardware sizing](performance.md) — 1–50 / 50–150 / 150–300 seat hardware table, PostgreSQL and Node.js tuning, and measured 300-seat benchmarks (`pnpm bench:300`)
- [Local-network trial guide](trial.md) — repeatable internal LAN setup on a private IP with local CA trust, phone QR enrollment, outbound-internet push notifications & AI features, and public-domain cutover
- [Accounts and signing in](accounts.md) — workspace accounts, OpenID Connect, SAML 2.0 Service Provider, OAuth 2.1 apps, and service accounts
- [The workspace's own mail](workspace-mail.md) and [Mail cutover](mail-cutover.md) — domain verification, Stalwart or SMTP relay setup, and DNS records
- [Operating a workspace](operations.md) — revocation journals, encrypted online backups, restore holds, drills, logs, Prometheus metrics, and cluster operations

---

## 1. Installation and initial setup

### Choosing the runtime and stores

A single-machine deployment runs all roles (`api`, `collab`, `worker`) inside one process by default:

| Component | Default (smallest footprint) | Recommended for a growing team (up to 300 seats) |
| --- | --- | --- |
| Database (`WORKSPACE_DATABASE`) | `sqlite` (`workspace.sqlite` + `collaboration.sqlite` under `WORKSPACE_DATA`) | `postgres` (PostgreSQL 15+, separate role owning the database; see [Setting up PostgreSQL](installation.md#setting-up-postgresql)) |
| File storage (`WORKSPACE_STORAGE`) | `local` (`blobs/` and `files/` under `WORKSPACE_DATA`) | `local` on fast local SSD/NVMe with regular backups, or `s3` (SeaweedFS or S3-compatible bucket) |
| Event bus (`WORKSPACE_BUS`) | `memory` | `memory` (Redis/Valkey is needed only for multi-machine clusters) |
| Authentication (`WORKSPACE_AUTH`) | `accounts` (built-in passkeys/passwords, plus optional SSO) | `accounts` with OIDC or SAML 2.0 SP enabled |
| Revocation journal (`WORKSPACE_JOURNAL`) | Optional | Required for enterprise restores — point at an off-host mount, syslog collector, or S3 bucket ([operations.md](operations.md#1-keep-a-journal-of-revocations-outside-the-machine)) |

### Installing with Docker Compose or the service command

For a containerized deployment beside PostgreSQL, follow [Running it in a container](installation.md#running-it-in-a-container):

```sh
# 1. Generate persistent secrets (store in a root-only env file, never commit)
export WORKSPACE_SECRET_KEY="$(openssl rand -base64 32)"
export WORKSPACE_METRICS_TOKEN="$(openssl rand -hex 32)"

# 2. Start Open Workspace and PostgreSQL
POSTGRES_PASSWORD="change-me" docker compose up -d
```

For a bare-metal Linux, macOS, or Windows host using the `open-workspace` CLI:

```sh
# Set up HTTPS on a local-network IPv4 address (for an internal LAN trial without a public domain)
open-workspace https init --ip 192.168.1.20 --data /var/lib/open-workspace
open-workspace start --lan-https --data /var/lib/open-workspace --port 3443
```

See [HTTPS on a private IPv4 address](installation.md#https-on-a-private-ipv4-address) and the [Local-network trial guide](trial.md) for OS trust profiles (`.cer`, `.crt`, `.mobileconfig`), one-click trust scripts, QR code enrollment, and host firewall integration.

### Naming the first administrator and verifying startup

1. Start the server with `WORKSPACE_AUTH=accounts` (or `oidc`) and `WORKSPACE_URL` set to the exact origin users open (for example `https://workspace.example.com`).
2. When no administrator exists yet under `WORKSPACE_AUTH=accounts`, the server prints a one-time setup URL (`Set up the workspace: …/#/setup/<token>`) to stdout / `journalctl -u open-workspace`. Open it within 24 hours to create the first administrator and organization, or run:

   ```sh
   open-workspace admin first admin@example.com
   ```

3. Verify the installation is live and ready:

   ```sh
   curl -fsS http://127.0.0.1:3010/healthz
   curl -fsS http://127.0.0.1:3010/readyz
   ```

4. Optional services — connect only what your organization needs:
   - **AI models**: configure in **Admin › Apps › AI models › Connections** ([installation.md](installation.md#connect-an-existing-model-for-ai-features)). Nothing is sent to a model until an administrator explicitly enables each feature.
   - **File covers**: set `WORKSPACE_COVERS_URL` and start the `--profile covers` service ([installation.md](installation.md#running-it-in-a-container)).
   - **Meet audio/video & recording**: set `WORKSPACE_RTC_MEDIA_URL`, `WORKSPACE_RTC_MEDIA_SECRET`, `WORKSPACE_RTC_GRANT_KEY`, and `WORKSPACE_RTC_ANNOUNCED_ADDRESS`, then enable `--profile media` or `--profile recorder` ([installation.md](installation.md#meet-media-and-recording)).

---

## 2. Domains, TLS (ACME and local CA), and Mail DNS setup

Browsers require a trusted HTTPS origin for passkeys, WebAuthn, cameras, microphones, and secure cookies. Choose one of three TLS modes:

### Option A: Managed public HTTPS with ACME (Let's Encrypt)

On a single-machine installation bound to `127.0.0.1`, open **Admin › Account › HTTPS and device trust** as a deployment administrator ([installation.md](installation.md#public-https-and-private-device-enrollment)):

1. Enter your public domain, ACME email, separate public TCP port (for example `443` or `8443`), and DNS provider (`Cloudflare` or `AliDNS`) with its scoped DNS token.
2. Run **Test DNS challenge** first (uses Let's Encrypt staging) to verify DNS propagation.
3. Run **Issue or renew certificate** for production. Once active, follow the restart notice so `WORKSPACE_URL`, OAuth metadata, and WebSockets advertise the confirmed HTTPS origin.
4. Production certificates renew automatically within 30 days of expiry; certificate expiry is exported in Prometheus as `workspace_tls_certificate_expiry_seconds{source="public"}`.

### Option B: Reverse proxy terminating TLS

Terminate TLS in nginx, Caddy, HAProxy, or a cloud load balancer in front of `127.0.0.1:3010`:

1. Set `WORKSPACE_URL=https://workspace.example.com`.
2. Set `WORKSPACE_TRUSTED_PROXIES` to the proxy's IP or CIDR (for example `127.0.0.1/32,10.0.0.0/24`) so `X-Forwarded-Proto: https` is honored when an organization enforces encrypted connections (`ADP-030`). Forward `Upgrade` and `Connection` headers for WebSockets (`/workspace-api/live` and `/universer-api/*`).
3. Pass `/d/*` and `/.well-known/*` through to Open Workspace alongside `/workspace-api/*` and `/universer-api/*`.

### Option C: Local CA on a private IPv4 address (LAN)

When running on a private network without a public domain, initialize the built-in restricted CA as described in [HTTPS on a private IPv4 address](installation.md#https-on-a-private-ipv4-address):

```sh
open-workspace https init --ip 192.168.1.20 --data /var/lib/open-workspace
open-workspace https export --data /var/lib/open-workspace --out workspace.cer
open-workspace https enroll --data /var/lib/open-workspace --out enrollment.svg
```

- Always compare the SHA-256 root fingerprint before trusting the root certificate on a device.
- The 90-day leaf certificate rotates automatically at two-thirds of its lifetime (`open-workspace https renew` rotates it immediately), and its expiry is exported as `workspace_tls_certificate_expiry_seconds{source="lan"}`.

### Domain verification and Mail DNS records

To send invitations, calendar notices, and organization mail ([workspace-mail.md](workspace-mail.md), [mail-cutover.md](mail-cutover.md)):

1. Add and verify your organization's domain in **Admin › Account › Domains** using the TXT verification token.
2. Choose how mail leaves in **Admin › Apps › Workspace mail** (`outbound.route`): `server` (the organization's Stalwart instance) or `smtp` (an external relay such as port 587 with `starttls`).
3. Publish the DNS records shown on the Workspace mail page:

   | Record | Host | Purpose |
   | --- | --- | --- |
   | Verification TXT | `@` (domain root) | Proves domain ownership to Open Workspace |
   | `MX` | `@` | Routes inbound mail to your Stalwart host (when hosting mailboxes) |
   | `SPF` (TXT) | `@` | Authorizes the outbound host (`v=spf1 a:mail.example.com ~all` or relay `include:`) |
   | `DKIM` (TXT) | `<selector>._domainkey.<domain>` | Publishes the active DKIM public key from Stalwart or your relay |
   | `DMARC` (TXT) | `_dmarc.<domain>` | Starts at `v=DMARC1; p=none; rua=mailto:dmarc-reports@<domain>`, then moves to `quarantine` and `reject` |

4. Send a test message from **Admin › Apps › Workspace mail** (or `open-workspace outbound message test`) to verify delivery.

---

## 3. Users, authentication, roles, and departments

Full protocol details live in [accounts.md](accounts.md).

### Authentication methods

- **Built-in workspace accounts (`WORKSPACE_AUTH=accounts`)**: passkeys (WebAuthn) first, strong passwords (scrypt-hashed, configurable length/history/expiry in **Admin › Security › Password management**), and TOTP second factor with backup codes (**Admin › Security › Authentication**). Organizations can require 2FA or non-synced hardware security keys for all members or specific groups.
- **OpenID Connect (OIDC)**: set `WORKSPACE_OIDC_ISSUER`, `WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET`, and optionally `WORKSPACE_OIDC_DOMAINS` alongside `WORKSPACE_AUTH=accounts` (hybrid) or `WORKSPACE_AUTH=oidc` (SSO only). Register `<WORKSPACE_URL>/workspace-api/sign-in/oidc/callback` and `<WORKSPACE_URL>/workspace-api/sign-in/oidc/back-channel-logout` at your provider.
- **SAML 2.0 Service Provider**: configure SAML 2.0 identity providers (Okta, Microsoft Entra ID, Google Workspace, or a custom IdP) in **Admin › Security › Single sign-on**. Open Workspace acts as a SAML Service Provider; it is not a SAML Identity Provider ([decision 0073](../decisions/0073-business-plus-scope.md)).
- **Workspace as an OIDC provider**: internal company tools can sign in with workspace accounts via `/.well-known/openid-configuration` by registering the tool in **Admin › Apps › Web and mobile apps**.
- **Apps, MCP, and service accounts**: connected apps and the CLI use OAuth 2.1 with PKCE or device flow; headless automations use service accounts (**Admin › Security › App access control**). Session lifetimes are controlled in **Admin › Security › Session control** (14 days default for web sessions; 16 hours default for administrative apps).

### Roles, groups, and departments

Open Workspace separates deployment administration, organization IT administration, and business roles:

| Role | Scope | Typical duties |
| --- | --- | --- |
| **Deployment administrator** (`admin` scope) | Entire server / all organizations | Deployment settings (`WORKSPACE_*`), HTTPS certificates, backups/restore release, operational monitoring (`admin.monitoring.health.get`), creating organizations |
| **Organization owner / admin** | One organization | Directory users, invitations, session sign-out, password/2FA policies, domains, branding, audit logs, app enablement |
| **Member / Guest** | One organization | Everyday apps (Drive, Office, Chat, Mail, Calendar, Meet); guests are restricted by organization external policies |
| **Groups** | Organization-wide | Sharing audiences, mail distribution, and policy exceptions |
| **Departments** | Organization hierarchy | Structured department tree, primary/secondary membership, scoped department administrators, and department policy inheritance ([decision 0074](../decisions/0074-departments.md), delivered in BP51) |

Manage users in **Admin › Directory › Users** (invite, issue recovery links, reset 2FA, suspend, transfer a leaver's files, or remove). To investigate why a specific user can or cannot open a file, use **Admin › Security › Why can or cannot** or run `open-workspace admin access explain --user <id> --file <id>`.

---

## 4. Backups, verified restores, and safe upgrades

Complete step-by-step commands and cluster details live in [operations.md](operations.md).

### Configure an off-host revocation journal

Set `WORKSPACE_JOURNAL` before going to production so that revocations (removed shares, suspended users, revoked browsers or tokens) made after a backup are automatically re-applied on restore:

```sh
# Off-host mount, syslog collector, or object-locked S3 bucket:
WORKSPACE_JOURNAL=/mnt/journal
# or: WORKSPACE_JOURNAL=syslog+tcp://logs.example.com:601
# or: WORKSPACE_JOURNAL=s3://audit-bucket/workspace
```

Check journal integrity at any time with `open-workspace workspace journal check` or in **Admin › Reporting › Backup and restore**.

### Online encrypted backups and verification

Create a dedicated backup key stored outside the backup destination, then run backups while the server stays online:

```sh
# One-time backup key creation
openssl rand -base64 32 > /etc/workspace/backup.key
chmod 600 /etc/workspace/backup.key

# Online consistent backup (SQLite VACUUM INTO or PostgreSQL pg_dump + data/objects + sealed secret key)
open-workspace backup \
  --to "/mnt/backups/workspace-$(date +%Y%m%d-%H%M)" \
  --key-file /etc/workspace/backup.key

# Verify every part's SHA-256 and decryption immediately after
open-workspace backup verify \
  "/mnt/backups/workspace-$(date +%Y%m%d-%H%M)" \
  --key-file /etc/workspace/backup.key
```

Schedule both commands nightly via systemd timer or cron and replicate the verified backup directory off-site.

### Verified restores and quarterly drills

Always restore into an **empty** `WORKSPACE_DATA` directory and (for PostgreSQL) an **empty** database:

```sh
# Production restore (starts held until a deployment admin reviews re-applied revocations and releases)
open-workspace restore /mnt/backups/workspace-20261205-0200 --key-file /etc/workspace/backup.key

# Non-destructive drill in an isolated environment (never writes to the production journal, pauses outside webhooks)
open-workspace restore /mnt/backups/workspace-20261205-0200 \
  --key-file /etc/workspace/backup.key \
  --journal /mnt/journal \
  --apart \
  --address https://drill.workspace.example.com
```

After starting a restored server:
1. Sign in as a deployment administrator and open **Admin › Reporting › Backup and restore**.
2. Inspect the re-applied revocations and any warnings.
3. Release the hold in Admin or with `open-workspace workspace restore release --id <restore-id>`.

### Safe single-machine upgrades

Stored data survives every upgrade from the first trial version onward, guarded by automated CI schema snapshots and multi-module upgrade drills ([stability.md](stability.md)).

1. Read the release notes for any required pre-upgrade step.
2. Take and verify a fresh encrypted backup (above).
3. Run the upgrade with the deployment's environment loaded:

   ```sh
   sudo sh -c 'set -a; . /etc/workspace/production.env; set +a; open-workspace upgrade'
   ```

   For container deployments, pull the new image tag and run `docker compose up -d`.
4. Watch graceful shutdown and startup: on `SIGTERM`, Open Workspace flips `/readyz` and `/workspace-api/health/ready` to `503`, drains active requests and tasks up to `WORKSPACE_DRAIN_SECONDS` (default 30s), runs any additive schema migrations once on startup, and returns `200` when ready.
5. Verify with `curl -fsS http://127.0.0.1:3010/readyz` and `open-workspace admin monitoring health get`. If a new release fails to become ready, roll back to the previous image/binary (or restore the pre-upgrade backup if data was mutated).

### Protecting source databases for Flows data sync

When connecting company databases to **Flows data sync** ([decision 0075](../decisions/0075-trial-internet-stored-data-imports-data-nodes.md), `BP52`):

- **Point database connections at a read replica (recommended).** Connect Flows to a dedicated read-only replica rather than your primary transactional OLTP database whenever possible so analytical or periodic sync queries never contend with customer-facing writes or locks.
- **Grant least-privilege read-only credentials.** Create a dedicated database role limited to `SELECT` on only the specific views or tables published by your organization or department nodes.
- **Keep query concurrency caps and run windows tight.** Each database connection enforces a concurrent query limit (default `2`) and optional allowed execution time windows (for example overnight hours only for heavy syncs) so scheduled flows cannot saturate the source database.
- **Run company-critical syncs as organization flows under a service account.** Avoid attaching critical recurring syncs to an individual employee's personal connection, which stops automatically when that member leaves.

---

## 5. Monitoring, health checks, Prometheus alerts, and Grafana dashboard

### Health and readiness endpoints

These endpoints require no authentication and return `Cache-Control: no-store`. They never expose credentials, database URLs, or tenant data.

| Endpoint | Purpose | Success (200) | Failure (503) |
| --- | --- | --- | --- |
| `GET /healthz` | Single-machine liveness probe | `{"status":"ok","live":true}` | Process unreachable |
| `GET /workspace-api/health/live` | Liveness probe (legacy / balancer path) | `{"live":true}` | Process unreachable |
| `GET /readyz` | Single-machine readiness probe with dependency and optional-service summary | `{"status":"ok","ready":true,"checks":{"database":"up","storage":"up","bus":"up","worker":"running"},"services":{"covers":"…","recording":"…","media":"…"}}` | `{"status":"degraded","ready":false,"reason":"…","checks":{…},"services":{…}}` when shutting down, draining, or DB/storage ping fails |
| `GET /workspace-api/health/ready` | Compact readiness probe | `{"ready":true}` | `{"ready":false,"reason":"…"}` |

Optional services (`covers`, `recording`, `media`) report `ready`, `unavailable`, or `not_configured` in `/readyz` without blocking core workspace readiness.

### Structured operational health capability (`admin.monitoring.health.get`)

Deployment administrators can retrieve a structured JSON snapshot of readiness, database ping/pool, storage/disk usage, queues, outbox lag, active WebSocket/collaboration sessions, TLS certificate expiry, and Node.js memory/event-loop lag over HTTP or the CLI (and MCP when `workspace.mcpAdministration` is enabled):

```sh
# Using the CLI (signed in as a deployment administrator)
open-workspace admin monitoring health get

# Or directly over HTTP
curl -fsS -X POST https://workspace.example.com/workspace-api/capabilities/admin.monitoring.health.get \
  -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Non-deployment administrators (including organization admins and regular members) receive HTTP `403`.

### Enabling Prometheus `/metrics`

Prometheus metrics are served on a **dedicated internal listener** separate from the public HTTP port so the reverse proxy and gateway never expose `/metrics` to the internet ([operations.md](operations.md#6-metrics-for-prometheus)):

1. Set the listener address and bearer token in your private environment file:

   ```sh
   WORKSPACE_METRICS=127.0.0.1:9464
   WORKSPACE_METRICS_TOKEN="<long-random-token>"
   ```

2. Restart Open Workspace. The startup log prints `Metrics for Prometheus at http://127.0.0.1:9464/metrics.`
3. Verify locally:

   ```sh
   curl -fsS -H "Authorization: Bearer $WORKSPACE_METRICS_TOKEN" http://127.0.0.1:9464/metrics | head -n 40
   ```

4. Configure Prometheus (`prometheus.yml`) to scrape the target and load the versioned alert rules from [`deploy/monitoring/alerts.yml`](../../deploy/monitoring/alerts.yml):

   ```yaml
   rule_files:
     - /etc/prometheus/rules/open-workspace-alerts.yml

   scrape_configs:
     - job_name: open-workspace
       scrape_interval: 15s
       authorization:
         credentials_file: /etc/prometheus/workspace-metrics.token
       static_configs:
         - targets: ["127.0.0.1:9464"]
   ```

### Key single-machine metrics emitted by `/metrics`

All metrics use Prometheus text exposition format 0.0.4 and never include secrets, PII, usernames, emails, organization IDs, or document IDs as labels:

| Category | Metrics |
| --- | --- |
| Process & readiness | `workspace_info`, `workspace_ready`, `workspace_bus_up` |
| HTTP & capabilities | `workspace_http_requests_total`, `workspace_http_request_duration_seconds`, `workspace_http_requests_in_flight`, `workspace_capability_calls_total` |
| Sessions & collaboration | `workspace_websocket_connections`, `workspace_collaboration_rooms`, `workspace_collaboration_participants`, `workspace_collaboration_room_participants_max`, `workspace_collaboration_rooms_by_participants`, `workspace_collaboration_changes_total`, `workspace_collaboration_persist_seconds`, `workspace_collaboration_changes_in_flight` |
| Database | `workspace_database_up`, `workspace_database_ping_seconds`, `workspace_database_pool_connections` (PostgreSQL) |
| Queues & outbox | `workspace_tasks`, `workspace_tasks_ended_total`, `workspace_task_run_seconds`, `workspace_outbox_undispatched`, `workspace_outbox_lag_seconds` |
| Storage & disk | `workspace_storage_up`, `workspace_storage_disk_total_bytes`, `workspace_storage_disk_used_bytes`, `workspace_storage_disk_available_bytes`, `workspace_storage_disk_usage_ratio` |
| TLS certificates | `workspace_tls_certificate_expiry_seconds`, `workspace_tls_certificates_active` |
| Node.js runtime | `process_cpu_seconds_total`, `process_resident_memory_bytes`, `process_start_time_seconds`, `nodejs_heap_used_bytes`, `nodejs_heap_total_bytes`, `nodejs_eventloop_lag_seconds` |

### Importing alert rules and the Grafana dashboard

- **Prometheus alerts**: copy [`deploy/monitoring/alerts.yml`](../../deploy/monitoring/alerts.yml) to your Prometheus rules directory and validate with `promtool check rules deploy/monitoring/alerts.yml`. Included alerts cover:
  - Readiness, database, and storage outages (`OpenWorkspaceNotReady`, `OpenWorkspaceDatabaseDown`, `OpenWorkspaceStorageDown`)
  - High HTTP 5xx rate and p95 latency (`OpenWorkspaceHighHttp5xxRate`, `OpenWorkspaceHighHttpLatency`)
  - Event outbox lag and backlog (`OpenWorkspaceOutboxLagHigh`, `OpenWorkspaceOutboxBacklog`)
  - Task queue backlog, failed dead-letters, and failure bursts (`OpenWorkspaceTaskQueueBacklog`, `OpenWorkspaceTaskDeadLetters`, `OpenWorkspaceTaskFailureBurst`)
  - PostgreSQL pool saturation (`OpenWorkspaceDatabasePoolWaiting`)
  - High resident memory and event-loop lag (`OpenWorkspaceHighResidentMemory`, `OpenWorkspaceHighEventLoopLag`)
  - Filesystem disk usage thresholds at 85% / 95% (`OpenWorkspaceDiskUsageWarning`, `OpenWorkspaceDiskUsageCritical`)
  - TLS certificate expiry at 14 days / 3 days (`OpenWorkspaceTlsCertificateExpiringSoon`, `OpenWorkspaceTlsCertificateExpiryCritical`)
- **Grafana dashboard**: in Grafana open **Dashboards › New › Import**, upload [`deploy/monitoring/grafana-dashboard.json`](../../deploy/monitoring/grafana-dashboard.json), and select your Prometheus data source.
- **Structured logs**: set `WORKSPACE_LOG=json` and `WORKSPACE_LOG_LEVEL=info` (use `debug` temporarily when troubleshooting). Every log line carries `requestId`, matching the `x-request-id` response header and audit log entries ([operations.md](operations.md#7-logs)).

---

## 6. Troubleshooting runbook

### Startup and configuration issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| Process exits immediately at startup | `journalctl -u open-workspace -n 100 --no-pager` (or `docker compose logs --tail=100 workspace`) | Fix the invalid `WORKSPACE_*` variable or JSON key named in the `SettingError` message. Check for typos in unknown-variable warnings. |
| Browser loads JSON/404 instead of the web UI | `curl -i http://127.0.0.1:3010/` | Set `WORKSPACE_WEB_ROOT` to the built `dist/` folder, or verify your reverse proxy serves the static bundle. |
| Server starts but users cannot sign in after a restore | `curl -fsS http://127.0.0.1:3010/readyz` and check startup log for "held" | Sign in as a deployment administrator and release the restore hold in **Admin › Reporting › Backup and restore** or via `open-workspace workspace restore release --id <id>`. |

### Database issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| `/readyz` returns `503` with `"The database does not answer."` | `pg_isready -h <host> -p 5432` (PostgreSQL) or `ls -la "$WORKSPACE_DATA/workspace.sqlite"` (SQLite) | Start PostgreSQL, verify `WORKSPACE_DATABASE_URL` credentials/SSL mode, or verify filesystem permissions and free disk space on `WORKSPACE_DATA`. |
| `OpenWorkspaceDatabasePoolWaiting` alert firing | `curl -fsS -H "Authorization: Bearer $WORKSPACE_METRICS_TOKEN" http://127.0.0.1:9464/metrics \| grep workspace_database_pool_connections` | Raise `WORKSPACE_DATABASE_POOL` (within PostgreSQL `max_connections`) or place PgBouncer in transaction mode in front of PostgreSQL. |
| SQLite lock contention under heavy concurrent writes | Inspect `workspace_http_request_duration_seconds` and `workspace_database_ping_seconds` | Move to PostgreSQL 15+ using `pnpm db:move` ([installation.md](installation.md#moving-from-sqlite-to-postgresql)). |

### TLS and certificate issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| Browser shows certificate warning or blocks camera/microphone/passkeys | `openssl s_client -connect <host>:<port> -servername <host> </dev/null 2>/dev/null \| openssl x509 -noout -dates -subject -ext subjectAltName` | Confirm the certificate matches the exact domain or private IPv4 address in `WORKSPACE_URL`, is not expired, and (for LAN CA) that the public `root.pem` / `.mobileconfig` is trusted on the device. |
| `OpenWorkspaceTlsCertificateExpiringSoon` alert firing | `open-workspace workspace https get` (public ACME) or `open-workspace admin monitoring health get` | Check DNS provider credentials in **Admin › Account › HTTPS and device trust** (for ACME), or run `open-workspace https renew --data "$WORKSPACE_DATA"` (for LAN CA). |
| Organizations requiring HTTPS refuse requests behind a reverse proxy | Inspect `WORKSPACE_TRUSTED_PROXIES` and proxy `X-Forwarded-Proto` header | Add the proxy's IP/CIDR to `WORKSPACE_TRUSTED_PROXIES` and restart. |

### Meet media and recording issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| Calls open but audio/video is unavailable | `curl -fsS http://127.0.0.1:3010/readyz` (check `services.media`) and `docker compose --profile media ps` | Verify `WORKSPACE_RTC_MEDIA_URL`, `WORKSPACE_RTC_MEDIA_SECRET`, and `WORKSPACE_RTC_GRANT_KEY` match on both workspace and media containers, and confirm the announced IP (`WORKSPACE_RTC_ANNOUNCED_ADDRESS`) and UDP/TCP media port range are open through the firewall. |
| Recording fails or shows `unavailable` | Check `services.recording` in `/readyz` and `docker compose --profile recorder logs --tail=100` | Ensure `WORKSPACE_RECORDING_URL`, `WORKSPACE_RECORDING_SECRET`, and `WORKSPACE_RECORDING_ALLOWED=true` are set and the recorder container shares the media network namespace. |

### Mail delivery issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| Outbound invitations or notices fail with `not_configured` | `open-workspace outbound sender get` | Verify an organization domain in **Admin › Account › Domains** and set `outbound.route` to `server` or `smtp` in **Admin › Apps › Workspace mail**. |
| Messages rejected as spam or bounced by external providers | `dig +short TXT example.com`, `dig +short TXT <selector>._domainkey.example.com`, `dig +short TXT _dmarc.example.com` | Publish matching SPF, DKIM, and DMARC records ([workspace-mail.md](workspace-mail.md#3-publish-spf-dkim-and-dmarc)) and re-test with `open-workspace outbound message test`. |

### Queue and outbox issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| `OpenWorkspaceTaskQueueBacklog` or `OpenWorkspaceOutboxLagHigh` alert firing | `open-workspace admin monitoring health get` and `open-workspace admin queue list` | Confirm `worker.state` is `running` (not `disabled` via `WORKSPACE_WORKER=off` or `held` after a restore). Check server logs for failing downstream services (models, SMTP, covers). |
| `OpenWorkspaceTaskDeadLetters` alert firing | `open-workspace admin task list --states failed` | Inspect each failed task's error code and message; fix the underlying external dependency, then retry with `open-workspace admin task retry --id <task-id>`. |

### Browser and session issues

| Symptom | Diagnosis command | Fix |
| --- | --- | --- |
| Users stuck in a sign-in loop or receiving `401` after login | Check `WORKSPACE_URL` vs the browser address bar and inspect `Set-Cookie` headers | `WORKSPACE_URL` must match the exact scheme, host, and port users open. Requests with a mismatched `Origin` are treated as unauthenticated. |
| Protected files refuse to open in a browser | `open-workspace admin access explain --user <id> --file <id>` | Verify the user's browser is approved for the protected folder/Shared drive and has completed WebAuthn re-verification if required. |
| Live updates or collaborative editing disconnect immediately | Inspect reverse proxy WebSocket config and `workspace_websocket_connections` metric | Ensure the reverse proxy passes `Upgrade` and `Connection: upgrade` with adequate idle read timeouts for `/workspace-api/live` and `/universer-api/*`. |
