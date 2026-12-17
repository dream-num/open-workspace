# Native Mail Service (`open-workspace-mail`)

Native, multi-tenant, cluster-capable, Apache-2.0 Rust mail engine for Open Workspace ([decision 0105](../../docs/decisions/0105-native-rust-mail-engine.md)).

## Architecture

- **Binary**: `open-workspace-mail` (`bin/open-workspace-mail`), run locally by `ows add mail --test` and `ows start` for testing, or operated separately with `--mode cluster` for multiple mail processes.
- **Database**: Uses Open Workspace's own SQLite (single machine) or PostgreSQL (cluster) tables defined in [platform/database/src/schema/mail-native.ts](../../platform/database/src/schema/mail-native.ts). Does not maintain a separate schema migration runner.
- **Blob storage**: Stores deduplicated, SHA-256 content-addressed raw `.eml` and attachment bytes in `connectors/storage` (local directory or S3/SeaweedFS) under `mail/v1/sha256/...`.
- **Cluster bus**: Uses Valkey (`WORKSPACE_BUS`) with RESP2 and `workspace.mail.*` channels (sharded `SPUBLISH`/`SSUBSCRIBE` in Valkey Cluster mode) matching [platform/server-core/src/bus/redis.ts](../../platform/server-core/src/bus/redis.ts).

### Cluster deployment boundary

The [OWS roster](../../platform/core/src/cluster.ts) recognizes `mail`, but a mail-only join does not receive the shared stores or secret key. The [server process roles](../../platform/server-core/src/config.ts) do not launch a mail daemon. Joining a machine alone does not provision native mail. The [local test launcher](../../apps/server/bin/mail.mjs) uses standalone mode, SQLite and local files.

For multiple processes, supervise `open-workspace-mail --mode cluster` separately. Configure the same migrated PostgreSQL database, shared blob storage (S3 across hosts), Valkey bus and namespace, key for sealing DKIM keys, and internal mail credential on the mail nodes. Set the internal listener and API callback addresses explicitly. Configure the API to reach a healthy mail endpoint and route SMTP and IMAP connections separately. Use production certificates and keep the internal API private. Cluster mode requires a bus, but selecting it alone does not configure shared storage or failover routing.

See the [two-process acceptance test](../../docs/guides/mail-interop-acceptance.md#repeating-the-mixed-load-and-public-regressions) for the tested boundary.

## Crate Map and Parallel Ownership

| Crate | Responsibility | Parallel Lane |
| --- | --- | --- |
| `crates/open-workspace-mail-model` | Frozen domain types, error codes, internal API DTOs, Valkey channel contracts | Lane 0 (shared, frozen) |
| `crates/open-workspace-mail-mime` | RFC 5322/MIME parsing & building, threading, DSN parsing | Lane 1 |
| `crates/open-workspace-mail-store` | SQLite/PostgreSQL repository, SHA-256 + Zstd blob store & GC | Lane 1 |
| `crates/open-workspace-mail-search` | Full-text search (SQLite FTS5, PostgreSQL GIN, optional Tantivy) | Lane 1 |
| `crates/open-workspace-mail-smtp-out` | Durable outbound queue (`SKIP LOCKED`), MX/STARTTLS, DKIM, Relay, DSN generation | Lane 2 |
| `crates/open-workspace-mail-smtp-in` | Public SMTP `:25`, PROXY Protocol v2, SPF/DKIM/DMARC/ARC, Rspamd/ClamAV hooks | Lane 3 |
| `crates/open-workspace-mail-imap` | SMTP Submission `:587`/`:465` and IMAP4rev1 `:993` with real-time API auth | Lane 4 |
| `crates/open-workspace-mail-cluster` | Valkey pub/sub fan-out, cross-node IDLE wakeups, per-domain rate limits, mTLS | Lane 6 |
| `bin/open-workspace-mail` | Process entry point (`--mode standalone|cluster`) | Lane 6 |

## License Policy

Clean-room Apache-2.0 implementation. No code may be copied or ported from AGPL-3.0 mail servers. Every crate dependency must pass `cargo deny check licenses advisories` against `deny.toml` ([decision 0019](../../docs/decisions/0019-licenses.md), [decision 0085](../../docs/decisions/0085-apache-2-license.md)).

## Environment Variables

For workspace-managed delivery set `WORKSPACE_MAIL_GATEWAY_URL` to the API origin and configure a matching internal secret. Upgrade both processes together. The authenticated `POST /internal/mail-gateway/v1/message` callback checks public SMTP after DATA and SMTP submission before queueing. The reply carries the list envelope when distribution is needed. A missing callback defers delivery on managed installations. Standalone operation without the gateway cannot resolve workspace list addresses or apply workspace policy.

| Variable | Description |
| --- | --- |
| `WORKSPACE_MAIL_ENGINE` | Self-hosted mail backend selector (`native` — `open-workspace-mail`, the sole self-hosted mail engine per [decision 0105](../../docs/decisions/0105-native-rust-mail-engine.md)). |
| `WORKSPACE_MAIL_ENDPOINT` | Internal endpoint where the API reaches `open-workspace-mail` (`unix:///...`, `http://...`, or `https://...`). |
| `WORKSPACE_MAIL_INTERNAL_SECRET` | Shared bearer secret authenticating internal API and gateway callbacks between the API and `open-workspace-mail`. |
| `WORKSPACE_MAIL_GATEWAY_URL` | Base URL where `open-workspace-mail` reaches the API's `/internal/mail-gateway/v1/*` callbacks. |
| `WORKSPACE_MAIL_SMTP_BIND` | Inbound SMTP listener bind address (default `0.0.0.0:25`). |
| `WORKSPACE_MAIL_SUBMISSION_BIND` | SMTP submission addresses. Bare port 465 uses implicit TLS, other ports use STARTTLS. |
| `WORKSPACE_MAIL_IMAP_BIND` | IMAP addresses (default `0.0.0.0:993`). Bare port 143 uses STARTTLS, other ports use implicit TLS. |
| `WORKSPACE_MAIL_PROXY_PROTOCOL` | Enable PROXY Protocol v2 parsing on inbound SMTP/IMAP listeners (`true` or `false`). |
| `WORKSPACE_MAIL_TLS_CERT` | PEM certificate file path for SMTP STARTTLS/TLS and IMAPS listeners. |
| `WORKSPACE_MAIL_TLS_KEY` | PEM private key file path paired with `WORKSPACE_MAIL_TLS_CERT`. |
| `WORKSPACE_MAIL_RSPAMD_URL` | Optional Rspamd HTTP endpoint for inbound spam scoring. |
| `WORKSPACE_MAIL_RSPAMD_FAIL_MODE` | Behavior when Rspamd is unreachable: `open` (default) or `closed` (`451` temporary failure). |
| `WORKSPACE_MAIL_CLAMAV_ADDR` | Optional ClamAV daemon address (`host:port`) for `zINSTREAM` malware scanning. |
| `WORKSPACE_MAIL_TEST_PEER_ADDR` | Test-only loopback SMTP outbound peer override (honored only when `WORKSPACE_TESTING=1`). |

Both client bind settings accept comma-separated addresses, one per transport. Prefix an address with `tls://` or `starttls://` to choose the transport independently of the port, for example `starttls://127.0.0.1:1587,tls://127.0.0.1:1465`. Clients must negotiate TLS before authenticating, including on loopback in `--test` mode.

## Commands

```bash
cd services/mail
cargo check --workspace
cargo test --workspace --locked -- --test-threads=1
node --test scripts/s3-stand-in.test.mjs
cargo deny check licenses advisories bans sources
```

The Node test runs the Rust blob checks against an in-memory, path-style S3 endpoint and checks cleanup after success and failure. To run the Rust checks against a dedicated test bucket, set `WORKSPACE_TEST_S3_ENDPOINT`, `WORKSPACE_TEST_S3_BUCKET`, `WORKSPACE_TEST_S3_ACCESS_KEY_ID` and `WORKSPACE_TEST_S3_SECRET_ACCESS_KEY`. Set `WORKSPACE_TEST_S3_REGION` and `WORKSPACE_TEST_S3_FORCE_PATH_STYLE` as needed. Set `WORKSPACE_TEST_REQUIRE_S3=1` to fail when test settings are missing. The test ignores deployment settings.

## Protocol Conformance and Interoperability

See [docs/guides/mail-interop-acceptance.md](../../docs/guides/mail-interop-acceptance.md) for the full RFC conformance test matrix (MIME/RFC 2047/2231, SMTP/SPF/DKIM/DMARC/DSN, IMAP4rev1/CONDSTORE/UIDPLUS/MOVE/IDLE, Submission 587), the built-in multi-client black-box stress suite, the optional `imaptest` runner (`scripts/run-imaptest.sh`), and the desktop client / public MX acceptance checklist.
