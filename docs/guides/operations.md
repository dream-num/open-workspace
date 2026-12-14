# Operating a workspace: backing up, restoring, watching, upgrading, and why someone can or cannot

For the IT team that runs a workspace server for its company, on one machine or as a cluster of several (ENT-040 to ENT-045, NFR-04, NFR-06, NFR-08, [decision 0045](../decisions/0045-restore-keeps-revocations.md), [cluster design](../design/cluster.md)). Each section is a list of steps to follow on the server's machines, with what you should see after each. For the complete single-machine administrator handbook (including `/healthz`, `/readyz`, `admin.monitoring.health.get`, Prometheus alert rules, Grafana dashboard import and troubleshooting runbook), start with [administrator.md](administrator.md). Installing is in [installation.md](installation.md), single-machine hardware sizing and 300-seat benchmark tuning in [performance.md](performance.md), signing in with the company's provider in [accounts.md](accounts.md). Sections 1 to 5 hold for any deployment; sections 6 to 10 are what Prometheus, a log collector and a cluster add.

`ows` is the installed command ([apps/server](../../apps/server/README.md)); in a copy of the repository the same commands are `pnpm ows <command>` (or `pnpm cli <command>`). The backup and restore commands read the deployment's settings from the environment, as the server does: run them as the service's account, with the same `WORKSPACE_DATA`, `WORKSPACE_DATABASE`, `WORKSPACE_DATABASE_URL`, `WORKSPACE_STORAGE`, `WORKSPACE_S3_*`, `WORKSPACE_SECRET_KEY`, `WORKSPACE_JOURNAL` and (when backing up an external mail archive) `WORKSPACE_MAIL_BACKUP_DIR` (for example with `set -a; . /etc/workspace/production.env; set +a`).

Every step here was written for SQLite and PostgreSQL alike; where the two differ, it says so. The tests that follow these steps are `apps/cli/src/operations.test.ts` (the commands, on SQLite), `apps/cli/src/upgrade.test.ts` (checkpointed upgrades, automatic rollback and `--rollback`, on both databases), `platform/database/src/operations.test.ts` and `apps/api/src/operations.test.ts` (backup, restore and the hold, on both databases), `apps/api/src/backup-restore-drill.test.ts` (the automated CI backup-wipe-restore-compare and upgrade-rollback drill, on both databases), `tests/operations.spec.ts` (the Admin pages), `tests/enterprise-release.spec.ts` (EAT-01: installing with the company's sign-in, people working, a lost browser revoked, a leaver handed over, the backup restored apart, in one run), `apps/api/src/observability.test.ts` (metrics and logs, on both databases), `apps/api/src/upgrade.test.ts` (upgrading a cluster one machine at a time, CL-05, and adding machines under load, CL-09) and `apps/api/src/drill.test.ts` (a cluster's backup of PostgreSQL and the object store together, restored apart).

## 1. Keep a journal of revocations outside the machine

A backup holds the state of its moment. A share taken back an hour later is not in it, and nothing restored from it can know. So every revocation (a share taken back, a member removed from a shared drive, a member suspended or removed, an app's grant taken back, a browser's approval revoked) is also written, as it happens, with the audit record of the call that made it, to a place that is not on the server's disks. A restore reads it and takes that access away again.

1. Choose the place and set `WORKSPACE_JOURNAL` to it:
   - a directory on another volume, such as an NFS mount: `WORKSPACE_JOURNAL=/mnt/journal`. The server appends to `journal.jsonl` in it and flushes each entry to the disk;
   - your syslog collector: `WORKSPACE_JOURNAL=syslog://logs.example.com:514` over UDP, or `syslog+tcp://logs.example.com:601`. Entries are RFC 5424 messages of the `authpriv` facility from `open-workspace`, tagged `journal`; keep them where the collector keeps security logs;
   - an S3-compatible bucket: `WORKSPACE_JOURNAL=s3://audit-bucket/workspace`. The bucket is reached with the object store's settings (`WORKSPACE_STORAGE=s3` and its `WORKSPACE_S3_*`), one object per entry under `<prefix>/journal/`. Turn the bucket's object lock or versioning on, so that nobody can take an entry away.
2. Restart the server.
3. Check it: take a share away from someone, then open **Admin › Reporting › Backup and restore**, or run `ows workspace journal check` signed in as one of the deployment's administrators. You should see the entries counted, the last one's number and time, and "Every entry is there". With syslog, look for the message at the collector instead.

Entries are numbered 1, 2, 3, … and each is signed with a key derived from the deployment's secret key and names the signature of the entry before it. A missing number, an entry changed or one from another deployment is reported by the check and by a restore. Keep `WORKSPACE_SECRET_KEY` (or the data directory's `secret.key`) with your other secrets: without it the journal cannot be checked.

Handing a file to a new owner replaces any named share they already had. A backup taken before the handover keeps that earlier share on restore. An explicit revocation after the backup still takes it away.

A deployment without a journal can still be restored; it is told that revocations made after the backup cannot be applied again.

## 2. Back up while the server runs

1. Make a key for your backups and keep it apart from them, in your own store of secrets:

   ```sh
   openssl rand -base64 32 > /etc/workspace/backup.key
   chmod 600 /etc/workspace/backup.key
   ```

2. Run, while the server runs:

   ```sh
   ows backup --to /mnt/backups/workspace-$(date +%Y%m%d-%H%M) --key-file /etc/workspace/backup.key [--mail-dir /var/lib/open-workspace-mail-archive]
   ```

   It prints the set's id, the time it was taken, how many parts it holds, whether it is encrypted, whether an external mail archive was included and the journal's last entry, then notes about what it left out. The set is one directory:
   - `database/`: SQLite's `workspace.sqlite` and `collaboration.sqlite`, copied with `VACUUM INTO`, which gives a consistent copy while the server writes; or PostgreSQL's `workspace.dump`, made by `pg_dump` from one snapshot. For PostgreSQL install its client tools (`pg_dump`, `pg_restore`) of the server's version or newer;
   - `data/`: the originals of files and everything else in the data directory (brand images, extensions, the license file), copied after the database so that every original the copy names is there. With `WORKSPACE_STORAGE=s3`, `objects/` holds the bucket's originals, exports and collaboration files instead;
   - `mail-archive/` (when `--mail-dir` or `WORKSPACE_MAIL_BACKUP_DIR` is set outside `WORKSPACE_DATA`): optional external mail archive files, raw messages, attachments and online `VACUUM INTO` snapshots of any SQLite store in that directory, each hashed with SHA-256 and encrypted when `--key-file` is supplied;
   - `configuration/`: the deployment file and the `WORKSPACE_` variables, without those that hold a secret (passwords, client secrets, access keys, the database's address): keep those in your own store of secrets;
   - `secret.key.sealed`: the deployment's secret key, only in an encrypted set;
   - `manifest.json`, written last: each part's size and SHA-256. A directory without it is a backup that did not finish.

   With `--key-file`, every part is encrypted with AES-256-GCM under a key derived from yours, and the manifest is sealed. Without it the set is not encrypted and holds no secret key: then keep the secret key apart, and give it to the restore.
   A workspace with `ows add mail --test` requires `--key-file`. The set seals the local mail credentials and the installed executable, and includes a consistent SQLite snapshot of the running mail server on either workspace database. Incoming mail, attachments and mailbox accounts live in this snapshot. To capture the workspace permissions and mail at the same cut, pause mail traffic and administrative changes during the backup. A keyless set that contains managed Mail is refused during restore. Take a new encrypted set from the running installation. An independently operated mail server needs its own provider backup.

   **Connected `open-workspace-mail` on PostgreSQL.** Because `open-workspace-mail` stores its metadata tables in the workspace database (`mail_native` schema) and raw `.eml`/attachment blobs in `connectors/storage` (`mail/v1/sha256/...`), the workspace database backup (`pg_dump`) and blob backup already capture mail state together at one consistent cut. Where an operator runs a dedicated PostgreSQL database or separate mail archive volume for mail, give each database its own non-superuser account, remove public `CONNECT`, stop mail admission to finish active deliveries, and back up the separate mail database alongside the workspace set:

   ```sh
   pg_dump --format=custom --no-owner --no-privileges --file=provider.dump
   ```

   Encrypt any separate mail database dump with your backup service. The workspace key protects the workspace set. Back up any separate mail blob store too if configured outside `connectors/storage`, and keep its bootstrap settings and credential references in the deployment backup. See [services/mail/README.md](../../services/mail/README.md) and [decision 0105](../decisions/0105-native-rust-mail-engine.md).

3. Check the set, here or wherever you copied it:

   ```sh
   ows backup verify /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key
   ```

   It answers `"ok": true` and `"opened": true` with every part's hash and, with the key, every part opened. A part changed or missing is named, and the command exits with 1.
4. Schedule it, for example nightly with a systemd timer or cron running the two commands above, and copy the sets to another site.

The server keeps running throughout, and people keep working. A file uploaded while the copy runs may be in the set without being in its database; it is ignored after a restore.

## 3. Restore

Restore into an empty data directory and, for PostgreSQL, an empty database, so that nothing of the installation that failed mixes in.

1. Stop the old server if it still runs. Keep its journal where it is.
2. Make the place: an empty directory for `WORKSPACE_DATA` and, for PostgreSQL, a new empty database (`CREATE DATABASE workspace_restored OWNER workspace;`) for `WORKSPACE_DATABASE_URL`. Set the rest of the deployment's settings as they were.
3. Restore:

   ```sh
   ows restore /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key [--mail-dir /var/lib/open-workspace-mail-archive]
   ```

   - The journal is read from `WORKSPACE_JOURNAL` when it is a directory or a bucket. When it is syslog, export the collector's messages of `open-workspace` to a file and add `--journal /tmp/journal.log`.
   - An unencrypted set needs the secret key: `WORKSPACE_SECRET_KEY`, or `--secret-key-file <file>`.
   - When the backup set holds `mail-archive/` parts, supply an empty `--mail-dir` (or set `WORKSPACE_MAIL_BACKUP_DIR`); otherwise they are extracted into `<WORKSPACE_DATA>/restored/mail-archive` for inspection.

   It prints its report: the backup it came from, the journal's entries newer than the backup that it applied again (each with what it did), those it passed over and why (what the backup does not hold, or what the restore takes away from everyone anyway), problems found in the journal, and how many sessions, sign-ins under way, apps' codes and tokens, embedded editors' sessions, browsers' approvals for protected files and credentials bound to browsers' keys it invalidated. It refuses a directory or database that is not empty, a key that does not open the set, and a set of the other database (restore it into its own kind, then use `pnpm db:move`).
4. The managed Mail package supports Linux x86-64 and macOS arm64. Reuse its archived executable only on the same OS and architecture. The encrypted set authenticates the bytes captured on the source host. The upstream release checksum is verified when the launcher originally installs the package. The restored launcher opens its store under the new `WORKSPACE_DATA`. When rehearsing on the same host, stop the original before starting the copy because they use the same saved loopback port. Start the server. It says in its log that it is held. While it is held:
   - everyone's session is gone and only the deployment's administrators can sign in again;
   - no browser is approved for protected files any more: each asks again from the file, with its security key, and an approver approves it again, so that a browser revoked after the backup stays out;
   - nothing changes: every command but the release is refused with "held";
   - outside deliveries, mail and flows wait in their queues.
5. Sign in as one of the deployment's administrators and open **Admin › Reporting › Backup and restore**. Read what was applied again and what was passed over. A step passed over with "This version does not know how to apply it" is for you to check by hand. Then choose **Release the hold**, or run `ows workspace restore release --id <the restore's id>`. People may sign in again, and what waited is delivered.

What the restore cannot undo: a copy of a file already downloaded or printed stays where it went (ENT-013), and a share taken back and given again after the backup is taken back again; give it again after the release.

## 4. Restore apart, for a drill

A drill restores the latest backup into a separate environment, under another address, without touching any of the company's systems.

1. Give the drill its own data directory, an empty database and its own `WORKSPACE_URL`. With S3, select an empty `WORKSPACE_S3_BUCKET` or an unused `WORKSPACE_S3_PREFIX` in the shared bucket. Use these settings for both the restore command and the drill server. The drill can use the company's identity provider settings or a test client.
2. Restore with `--apart`:

   ```sh
   ows restore /mnt/backups/workspace-20261125-0200 --key-file /etc/workspace/backup.key --journal /mnt/journal --apart --address https://drill.workspace.example.com
   ```

3. Start the server. Besides being held, a copy restored apart pauses every outside subscription (their owners would have to resume each one), and never writes the production journal, even with `WORKSPACE_JOURNAL` set.
4. Check what you came to check: people and their files, shares, shared drives. Release the hold to let people of the drill sign in; outside subscriptions stay paused.

   For an installation using the SQLite Office store, open a known sheet in the restored copy and check a saved value and its history. Reopen a comment and a draft worktree and download an existing attachment. A release test runs these commands against an encrypted set and compares native revisions, sheet blocks, comment generations, worktree membership and attachment bytes with the source at backup time. Later source edits stay in the original installation.

For a **connected `open-workspace-mail` restore** with a separate mail database, create empty databases for the drill, restore the workspace set with `--apart`, and restore any separate mail dump into its empty destination database with that destination's credentials in the environment:

```sh
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges --dbname="$PGDATABASE" provider.dump
```

Point the drill's `open-workspace-mail` service at the restored database and blob store. Isolate the drill from production endpoints and outbound SMTP before starting either service. Set the restored workspace's Mail connection (`mail.native.url`) to the drill's `open-workspace-mail` endpoint. Verify an existing recipient can sign in, an old message opens with its original attachment bytes, and a read-only shared mailbox member can read but cannot send. Check the original delivery receipt (`mail_delivery_events`) for each recipient as well. The [native recovery test](../../tests/support/mail-recovery-native.ts) compares the original message ID and its delivery and bounce results with both source databases rejecting connections. PostgreSQL container rehearsals also verify database isolation and container replacement on Linux x64 with PostgreSQL 16 and `open-workspace-mail`.

**Automated backup-wipe-restore-compare drill (BP44).** To run the self-contained drill locally on both SQLite and PostgreSQL (exercising online encrypted backup, `backup verify`, complete wipe of DB/blobs/mail archive, restore with revocation replay, byte-for-byte comparison across users, Drive blobs, mail records/attachments and organization settings, plus `upgrade` automatic rollback):

```sh
WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" \
  node --experimental-strip-types --test apps/api/src/backup-restore-drill.test.ts
```

CI runs this drill automatically in the `Verify` workflow on every code change without external cloud secrets.

## 5. Why someone can or cannot open a file

1. Open **Admin › Security › Why can or cannot** as one of the organization's administrators.
2. Choose the person and paste the file's link or id, then choose **Explain**.
3. For each of open, change, download and share you see whether it is allowed and every reason: whether they are an active member and as what; their role on the file and where it comes from (owner, shared directly, through a group, with everyone in the organization, from a folder or the shared drive); the setting of the file or the organization's policy that draws the line, and where it is set; the file's protection, each protected place above it with who approves browsers, how often a browser verifies again and how long an approval lasts, and the person's browsers approved for it, waiting, or none, where the deployment has accounts; and every time access to the file was taken away, by whom. Protection holds back open, change and download from a person with no approved browser; who may share stays the sharing's.

From the command line, signed in with `ows login --scope "read write administer"`:

```sh
ows admin access explain --user grace --file 5Kp2…
```

It answers the same, as JSON. Nothing of the file's content is read for it.

## 6. Metrics for Prometheus

Every process of the workspace server, of any role, the worker alone and the gateway among them, can be read by Prometheus. It is off until you choose where.

1. Choose an address on the machine's internal network for each process and set it: `WORKSPACE_METRICS=10.0.0.5:9464` (a port alone, `9464`, listens on 127.0.0.1). It is a listener of its own that serves only `/metrics`: the load balancer and the gateway never reach it, so do not open it to the internet. Processes of one machine each take their own port, so it is never handed to a machine that joins.
2. Optionally set `WORKSPACE_METRICS_TOKEN` to a long random value; Prometheus then brings it as a bearer, and anyone else is answered 401.
3. Restart the process. It prints `Metrics for Prometheus at http://10.0.0.5:9464/metrics.`
4. Add it to Prometheus:

   ```yaml
   scrape_configs:
     - job_name: open-workspace
       authorization: { credentials_file: /etc/prometheus/workspace-token }
       static_configs:
         - targets: ["10.0.0.5:9464", "10.0.0.6:9464", "10.0.0.7:9464"]
   ```

   You should see the targets up in Prometheus' **Status › Targets** within a scrape.

What each process reports, in Prometheus' text format 0.0.4:

| Metric | Type | Labels | Tells |
| --- | --- | --- | --- |
| `workspace_info` | gauge, always 1 | `version`, `roles`, `node` | The release the process runs, its roles, its machine's id in the cluster |
| `workspace_ready` | gauge | | 1 while it takes new work; 0 while it stops or its machine drains |
| `workspace_http_requests_total` | counter | `method`, `route`, `status` | Requests answered. `route` is the route's pattern, such as `/workspace-api/capabilities/drive.file.list`; collaboration's are `/universer-api/*`; `status` 0 is a client that went away first |
| `workspace_http_request_duration_seconds` | histogram | `method`, `route` | How long requests took, in Prometheus' default buckets |
| `workspace_http_requests_in_flight` | gauge | | Requests being answered now |
| `workspace_websocket_connections` | gauge | `kind`: `live`, `collaboration`, `other` | WebSocket connections open now |
| `workspace_capability_calls_total` | counter | `capability`, `channel`, `outcome` | Capabilities called over HTTP, MCP, the command line and flows; `outcome` is `done` or the error's code |
| `workspace_tasks` | gauge | `queue`, `state` | The cluster's tasks by queue and state, read from the database when scraped: `queued` and `retrying` are the queues' length. Every process reports the same; aggregate with `max` |
| `workspace_tasks_ended_total` | counter | `queue`, `kind`, `state` | Tasks this process ended: `done`, `failed`, `cancelled` |
| `workspace_task_run_seconds` | histogram | `queue` | How long those tasks ran |
| `workspace_database_pool_connections` | gauge | `state`: `open`, `idle`, `waiting`, `max` | This process's PostgreSQL connections; none on SQLite |
| `workspace_bus_up` | gauge | | 1 while the bus between machines answers |
| `workspace_module_measure` | gauge | `module`, `measure` | What modules count of themselves in this process: `workspace`'s `live` connections, and each module's own |
| `workspace_collaboration_rooms` | gauge | | Documents with at least one editor connected to this process now: its collaboration rooms. A room is the document an editor's WebSocket names |
| `workspace_collaboration_participants` | gauge | | Editors connected to a document on this process now, one per editor's tab as the Univer Server SDK counts its members. People per room: this over `workspace_collaboration_rooms` |
| `workspace_collaboration_room_participants_max` | gauge | | The most editors in one document on this process now |
| `workspace_collaboration_rooms_by_participants` | gauge | `participants`: `1`, `2-5`, `6-20`, `21-50`, `51+` | Rooms by how many editors each has now |
| `workspace_collaboration_changes_total` | counter | `outcome`: `committed`, `conflict`, `failed` | Changes of documents this process kept, from editors and programs alike. Changes per second: `rate(workspace_collaboration_changes_total{outcome="committed"}[1m])`; a `conflict` is one another change came before, which the editor sends again |
| `workspace_collaboration_persist_seconds` | histogram | | The persistence lag: how long the database took to keep a change before it was confirmed, from 1 ms to 2.5 s |
| `workspace_collaboration_changes_in_flight` | gauge | | Changes being written to the database now |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, `process_start_time_seconds`, `nodejs_heap_used_bytes`, `nodejs_eventloop_lag_seconds` | | `quantile` for the last | The process itself |

A label is never a person, an organization, a file or an address that was asked for, and no metric carries a secret or anything a person wrote.

A gateway's listener (`ows start --roles gateway` with `WORKSPACE_METRICS` set) reports `workspace_info` with `roles="gateway"`, `workspace_ready` (0 while it stops or has no `api` process to send to), the process's own, and what it sends on:

| Metric | Type | Labels | Tells |
| --- | --- | --- | --- |
| `workspace_gateway_requests_total` | counter | `role`: `api`, `collab`, `gateway`; `status` | Requests answered through the gateway, by where they went; `gateway` is its own health; `status` 0 is a client that went away first, 503 is nobody to send to |
| `workspace_gateway_request_duration_seconds` | histogram | `role` | How long requests took through the gateway, from their arrival to the end of their answer |
| `workspace_gateway_retries_total` | counter | `role` | Requests sent again to another process after one refused the connection or answered 503 |
| `workspace_gateway_requests_in_flight` | gauge | | Requests being answered through the gateway now |
| `workspace_gateway_websocket_connections` | gauge | `role` | WebSocket connections joined to a process, open now: the live channel for `api`, the editors for `collab` |
| `workspace_gateway_upstreams` | gauge | `role`; `state`: `routable`, `passed_over` | The processes the gateway sends to, and those passed over for 5 seconds after a refusal |
| `workspace_gateway_roster_age_seconds` | gauge | | Seconds since the gateway read the roster; it reads it every 2 seconds, so a value that grows means the machines that hold the stores do not answer it. -1 before the first read |

The signals for adding machines ([cluster design, section 10](../design/cluster.md#10-load-balancing-and-scale)):

| Role | Add a machine when |
| --- | --- |
| `api` | `histogram_quantile(0.95, sum by (le) (rate(workspace_http_request_duration_seconds_bucket[5m])))` stays above what people accept, or the processor is busy |
| `collab` | `sum(workspace_collaboration_participants)` and the processor of `collab` machines grow, or `histogram_quantile(0.95, sum by (le) (rate(workspace_collaboration_persist_seconds_bucket[5m])))` rises while the database is not busy |
| `gateway` | `sum(rate(workspace_gateway_retries_total[5m]))` stays above 0 while no machine is being upgraded: a process refuses requests; `workspace_gateway_upstreams{state="passed_over"}` names how many |
| `worker` | `max(workspace_tasks{state=~"queued|retrying"}) by (queue)` keeps growing |
| Any | `workspace_database_pool_connections{state="waiting"}` stays above 0: raise `WORKSPACE_DATABASE_POOL` within the database's `max_connections`, or add a pooler |

## 7. Logs

The server writes one line for each request it answered, each capability called, and each thing that went wrong. With `WORKSPACE_LOG=json` each line is one JSON object, for a collector such as Fluent Bit, Vector or a cloud's agent; without it, text for a person. `WORKSPACE_LOG_LEVEL` keeps `error`, `warn`, `info` (the default) or `debug`. Errors and warnings go to standard error, the rest to standard output; under systemd both are in the journal (`journalctl -u open-workspace -o cat`).

A request's line, and the line of a capability it called:

```json
{"time":"2026-11-25T09:30:00.123Z","level":"info","msg":"request","node":"5f0c…","roles":"api,collab","requestId":"7d1e…","method":"POST","route":"/workspace-api/capabilities/drive.file.trash","status":200,"ms":18}
{"time":"2026-11-25T09:30:00.118Z","level":"info","msg":"capability","node":"5f0c…","roles":"api,collab","requestId":"7d1e…","capability":"drive.file.trash","channel":"http","outcome":"done","workspace":"default","actor":"ada"}
```

| Field | On | Holds |
| --- | --- | --- |
| `time`, `level`, `msg` | every line | When, how important, and what: `request`, `capability`, or a sentence |
| `node`, `roles` | every line | The machine's id in its cluster, when it is a member, and the process's roles |
| `requestId` | every line written while a request is handled | The request's id: the one a proxy in front sent in `x-request-id`, or one the server made. The answer gives it back in `x-request-id`, and the audit record of each capability it called keeps it, so one id finds a request in the log of every machine it crossed and in Admin › Reporting › Audit |
| `method`, `route`, `status`, `ms` | `request` | The route's pattern, never the address asked for; status 0 when the client went away first. Health checks are written at `debug`, answers of 500 and more and requests a client left at `warn` |
| `capability`, `channel`, `outcome`, `workspace`, `actor` | `capability` | The capability's id, how it was called, `done` or the error's code, and the ids of the organization and of who called |
| `error` | lines about a failure | Its `type`, `code`, `message` and `stack` |

What a line never holds: a request's query or body, its headers or cookies, the caller's network address, a person's name or address, a file's name or content, a message, a token or a password. Ids stand for people and things; a password in an address or a bearer token that an error message would repeat is masked as `***`. With `WORKSPACE_LOG=json`, what a module writes to the console becomes a line of the log too.

## 8. Upgrading safely with rollback

### Single-machine checkpointed upgrade and rollback (BP44)

Before applying an upgrade on a single-machine installation, `ows upgrade` captures and verifies a pre-upgrade backup checkpoint outside `WORKSPACE_DATA`, persists an atomic upgrade state manifest (`upgrade-state.json`, containing versions, backup path, timestamps and status with zero secrets), runs migrations and optional post-upgrade health checks, and automatically rolls back to the verified checkpoint if any step fails.

1. Check readiness or plan a dry run:

   ```sh
   ows upgrade --check --data /srv/workspace
   ows upgrade --dry-run --data /srv/workspace --backup-dir /mnt/backups/upgrades
   ```

2. Run a checkpointed upgrade (encrypted with `--key-file`, and optional `--mail-dir` and `--health-url`):

   ```sh
   ows upgrade --data /srv/workspace \
     --backup-dir /mnt/backups/upgrades \
     --key-file /etc/workspace/backup.key \
     --health-url https://workspace.example.com/workspace-api/health/ready
   ```

   If the upgrade command, database migration, or post-upgrade health check fails, `ows upgrade` automatically verifies the pre-upgrade checkpoint, restores the database, files, and mail archive, verifies every restored file's SHA-256 and database health, updates `upgrade-state.json` to `rolled_back`, and exits non-zero.

3. Inspect upgrade status or trigger a manual rollback at any time:

   ```sh
   ows upgrade status --data /srv/workspace --backup-dir /mnt/backups/upgrades
   ows upgrade --rollback --data /srv/workspace \
     --backup-dir /mnt/backups/upgrades \
     --key-file /etc/workspace/backup.key
   ```

   A rollback refuses a tampered or unreadable checkpoint before touching live files, preserves revocation journal replay, and starts the restored workspace held until an administrator releases the hold with `ows workspace restore release --id <restore-id>`.

For post-v1.0 schema migration immutability, dual-database forward-upgrade checks, HTTP/MCP/CLI/event breaking-change gates, and the v1.0 release cutover playbook (`pnpm stability:freeze`), see [stability.md](stability.md).

### Upgrading a cluster one machine at a time

The machines of a cluster are upgraded one after the other while people work and tasks run. For a while two releases run side by side, which the database's steps allow ([installation](installation.md#postgresql-with-a-standby)); never three.

1. Read the release notes for a step that asks for something first.
2. Take a backup (section 10).
3. On the first machine, as root, with the deployment's settings where they come from the environment (the cluster's first machine, which `init` made):

   ```sh
   sudo sh -c 'set -a; . /etc/workspace/production.env; set +a; ows upgrade'
   ```

   It checks that it is this machine's turn: every other machine of the cluster heard from within 30 seconds, none leaving, none with a process stopping, and each that serves `api` or `collab` serving. Otherwise it stops and names what it waits for, and changes nothing. Then it takes the upgrade's turn, a lease in the cluster's database that one machine holds at a time and renews every 2 seconds until it is back: an upgrade started on another machine at the same moment prints `<machine> is being upgraded: <this machine> waits for its turn.` and waits, 10 minutes at most, then checks again. If the machine holding the turn stops renewing it (its terminal was closed, its upgrade stopped half way), the turn lapses 15 seconds later and the one waiting takes it over; those are Kubernetes' figures for its own leases. `ows upgrade check` asks the same without upgrading. Then it installs the new release beside the old one, restarts the service, whose process stops taking new requests, lets those under way and the tasks in hand finish within `WORKSPACE_DRAIN_SECONDS` and gives back the rest, then starts with the new release, and waits until the machine is back in the roster with it and serving. It prints `<machine> is back in the cluster with <release>, serving from 1 process. Upgrade the next machine.` A new release that does not become ready is replaced by the old one.
4. Run the same on the next machine, and so on. `ows status` lists each machine's release.
5. When the last machine that holds the stores (`api`, `collab`, `worker`) runs the new release, the cluster's own release becomes it: Admin › Account › Cluster says so, and a machine that joins from then on runs it. A gateway or an optional service is upgraded the same way and does not hold the cluster's release back.

People notice at most a retry: a request in flight on a machine that stops is finished there, a new one goes to another machine, and a client that sends a command again with the same idempotency key has it done once. A machine started with a third release is refused with the machines to upgrade first. `--force` upgrades a machine without waiting for its turn, nor for another machine's upgrade: for a machine that must be fixed now, knowing that two may be away at once. `ows upgrade check` also says which machine holds the turn, if one does.

## 9. Adding and removing machines under load

For high WebSocket traffic, join a trusted machine with a token for `live` alone. Run `ows start --roles live` with the same modules and shared stores as the APIs. Update gateways or regenerate external balancer configurations before shifting traffic. Check `workspace_gateway_upstreams{role="live",state="routable"}` and `workspace_gateway_websocket_connections{role="live"}`. HTTP requests for messages, receipts and unread counts still go to API processes. Measure their latency and the database pool wait before replacing API capacity with live capacity. Drain the live pool to return new connections to the APIs. A single installation needs no change.

1. Make a token for the role on a machine of the cluster: `ows token create --roles api --expires 1h`.
2. On the new machine: `npm install -g @universpace/ows`, `ows join https://work.example.com --token owj_… --roles api --address 10.0.0.8:3011`, `ows service install`.
3. Within ten seconds the gateway sends it requests, or `ows lb nginx --out … --watch` writes it into your balancer's configuration. People stay signed in: sessions are in the database, and every machine reads them.
4. Watch `sum(rate(workspace_http_requests_total[1m]))` rise with the machines, and the latency fall.
5. To take a machine away: `ows leave` on it, which drains it first, or remove it from Admin › Account › Cluster.

To check pending approvals during a node outage, start with one API member behind the gateway and a test mailbox. Have the organization agent propose a message to that mailbox and let the named reviewer inspect its recipient. Join a second API and worker, wait until the gateway lists both API members, then stop the first. From the same gateway address and reviewer session, open the pending request and approve it. Check the delivered message and the recorded reviewer. Repeating the approval should leave one message in the mailbox. The PostgreSQL regression for this drill is in [the cluster tests](../../apps/api/src/upgrade.test.ts).

## 10. Backing up a cluster

A cluster keeps its data in PostgreSQL and the bytes of files in the object store, and the two are backed up together, so that every file the database names has its bytes.

1. On any machine that holds the stores, with the deployment's settings (`WORKSPACE_DATABASE=postgres`, `WORKSPACE_STORAGE=s3` and the rest): `ows backup --to … --key-file …`, as in section 2. The set holds `database/workspace.dump`, made by `pg_dump` from one snapshot, and then `objects/`, the originals and the collaboration files of the bucket, copied after it. The bus holds nothing to back up.
2. For recovery to a point in time besides these sets, keep PostgreSQL's continuous archiving (a managed database's point-in-time recovery, or pgBackRest or WAL-G with Patroni) and turn on versioning of the bucket; to restore that way, restore the database to the time and the bucket's versions to the same time, then start the servers held, as section 3 says.
3. Rehearse it, as section 4 says, into an empty database and an empty place in the object store (another bucket, or another `WORKSPACE_S3_PREFIX`), at least every quarter: open a few files, check who may read them, and time it.

## 11. Troubleshooting

| What you see | What it means, and what to do |
| --- | --- |
| `backup` stops with "pg_dump could not be started" or a version mismatch | Install PostgreSQL's client tools of the server's version or newer on the machine that runs the backup |
| `backup verify` says a part does not match its SHA-256 | The set was changed or damaged after it was written: use another set, and check the storage it was copied to |
| `restore` says the directory or database is not empty | Restore into a new, empty one; a restore never mixes with an installation that is there |
| `restore` says the journal goes to syslog | Export the collector's `ows` messages to a file and give it with `--journal` |
| The report lists a gap or a bad signature in the journal | Entries are missing or were changed where the journal is kept. Check that place; what is missing cannot be applied again, so check those shares by hand before releasing |
| People cannot sign in after a restore | The server is held: release it in Admin › Reporting › Backup and restore |
| No deliveries after the release on a deployment whose worker runs apart | Each process looks again every 15 seconds; a worker started with `WORKSPACE_WORKER=only` starts its work then |
| Someone cannot open a file they should | Ask **Why can or cannot**: it names the rule that refuses |
| `ows upgrade` says a machine is away | Another machine is restarting, leaving or silent. Wait for it, or remove a machine that is gone for good with `ows node remove <id>`; `--force` upgrades anyway |
| A machine does not start after an upgrade, saying three releases would run | Bring the machines of the oldest release named to one of the others first |
| `ows upgrade` waits for another machine's turn that nobody is upgrading | The upgrade on that machine stopped without letting the turn go: it lapses within 15 seconds of its last renewal, and the one waiting takes it over |
| `upgrade` says the machine is not back in the cluster | Look at its log (`journalctl -u open-workspace`), then `ows status` |
| Prometheus reads 401 | Its token is not `WORKSPACE_METRICS_TOKEN` |
| No metrics listener | `WORKSPACE_METRICS` is not set for that process, or its port is taken: the process says so as it stops |
| Meet calls fail to connect behind a corporate firewall or 443-only proxy | Configure the [optional TURN relay](../../services/turn/README.md) with `turns:<host>:443?transport=tcp` and `WORKSPACE_RTC_TURN_SECRET`, run **Test TURN relays** in **Admin › Apps › Calls** (`rtc.turn.test`) to verify TLS 443 allocations, and have participants run **Check network** (`rtc.network.check`) or toggle **Use relay only** in the Meet lobby |
| `rtc.turn.test` reports `credentials` failure | The shared secret in `WORKSPACE_RTC_TURN_SECRET` (or **Admin › Apps › Calls**) does not match `static-auth-secret` on `coturn`, or `coturn` is missing `use-auth-secret` |
