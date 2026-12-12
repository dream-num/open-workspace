# One-machine installation plan

| Work | Acceptance |
| --- | --- |
| Build and start the local npm package with its assets | CL-11 installs on a clean Node 24 machine, opens the workspace and retains SQLite data after restart. The same package accepts PostgreSQL settings. |
| Deliver the qualified tarball with a release | Publishing a GitHub release runs the clean install and upgrade checks, then attaches the same server tarball for installation with npm. |
| Bootstrap the first administrator and install a service | The printed link can be claimed once and the installed service starts the chosen data directory after a restart. |
| Package the Debian systemd service | BP1-001 / NIT-01: build an offline local `.deb` with Node 24, claim its first administrator, create a document, upgrade, recover from a broken release and reinstall using the saved settings, session and file. The native qualification is `native/debian/verify.mjs`. |
| Package the RPM systemd service | BP1-001 / NIT-01: build a local RPM, keep modified settings, service identity and file through upgrade and failed activation, and use the same workspace after removal and reinstall. The [Fedora 44 ARM64 check](https://github.com/dream-num/open-workspace/pull/594) uses SELinux enforcing and the installed RPM. Run `native/rpm/verify.mjs` on a disposable RPM-family machine with systemd. |
| Package the macOS launch daemon | BP1-001 / NIT-01: the [macOS 15.8.2 ARM64 test](https://github.com/dream-num/open-workspace/actions/runs/46143419218/job/140974846131) checks the installed Node executable and service UID, private setup, native document, retained settings, upgrade, rollback, removal and reinstatement of the same workspace. Run `native/macos/verify.mjs` on a disposable Mac. |
| Upgrade the installation | A staged service moves from a fixture version to the current package in a private registry. Its signed-in session, file and secret key survive the upgrade on SQLite and PostgreSQL. A failed replacement restores that working version. |
| Add optional services | The recorder builds as a private npm tarball. On a single machine, `add recorder --package FILE.tgz` installs that release and enrolls just the recorder role. Starting the workspace supervises its loopback recorder. The private media package opens and closes a room on its native worker. A one-machine installation enrolls it with `add media --package FILE.tgz --worker FILE`. Speech installs with a private package and offline model. A separate, host-specific model package serves the chosen local GGUF weights for text and embeddings through an administrator-selected private connection. On Linux, Chat installs the pinned Tuwunel executable and admits one independent homeserver per organization. `add mail --test` (E1) sets up the native Apache-2.0 Rust mail engine (`open-workspace-mail`) on the loopback address beside the server. |
| Join a cluster | N2: `init`, `token`, `join`, `leave`, `node remove` and `status` from this package's command (`apps/api/src/cluster-cli.ts`, compiled into the package). |
| Enable a cluster | N2: `openworkspace cluster enable --database postgres://… --objects s3://… --bus redis://…` (`apps/api/src/enable.ts`), with the server stopped, moves the SQLite data, the files and the settings to the shared stores and makes the machine the cluster's first; the capability `workspace.cluster.enable` asks the running server to do it as it next starts (`apps/api/src/enable.test.ts`). The CL-13 test converts a cataloged, unopened sheet with its editor grant. Two people then write through different nodes and both edits survive shutdown of the first. With the released SDK, an edited sheet stops conversion and stays editable on the original machine. The private transfer build also qualifies a populated sheet with a saved block, a later edit and a binary attachment downloaded by the second node from SeaweedFS after moving to PostgreSQL. A second node also reopens an existing paged Doc, Smart Doc and presentation. Their native units keep their original metadata, the owner can read both documents and the slide’s text and speaker notes, and the sheet’s editor cannot read the private documents. Live broadcasts between collaboration nodes need the multi-node license tracked in [#426](https://github.com/dream-num/open-workspace/issues/426). |

Track tested steps and release decisions in [#51](https://github.com/dream-num/open-workspace/issues/51).

### Installed Smart Doc and failover qualification

On December 1, 2026, the [Office runtime change](https://github.com/dream-num/open-workspace/commit/fa4ebc2abfeecb92864b9afbfcc033e00e412e95) was packaged with the [verified web build](https://github.com/dream-num/open-workspace/actions/runs/46589231091), artifact `15458522648`. That web build and main shared tree `209bcb15`. The private server tarball's SHA-256 was `d6a6c4081e3e8a41a0ee12f1c003530c220198a2e99d6624d5ddc0ebde8a98a8`. The frozen pnpm installation used native formula binding 1.3.0. A fresh Ubuntu 24.04.3 npm installation on Node 24.13.0 selected binding 1.3.1.

```sh
node apps/server/build.mjs
npm pack ./apps/server/dist --pack-destination "$packages"
npm install --prefix "$installation" --no-audit --no-fund "$packages/open-workspace-server-0.1.0.tgz"
cli="$installation/node_modules/.bin/open-workspace"
"$cli" https init --ip "$private_ip" --data "$source"
certutil -A -d "sql:$test_nss" -n source -t 'C,,' -i "$source/lan-https/root.pem"
env -u NODE_OPTIONS "$cli" start --lan-https --yes --data "$source" --port "$source_port"
# In a second terminal while the original server is running
WORKSPACE_DATA="$source" "$cli" backup --to "$backup" --key-file "$key"
WORKSPACE_DATA="$source" "$cli" backup verify "$backup" --key-file "$key"
# After stopping the original server
WORKSPACE_DATA="$restored" "$cli" restore "$backup" --key-file "$key" --apart --address "https://$private_ip:$restore_port"
"$cli" https init --ip "$private_ip" --data "$restored"
certutil -A -d "sql:$test_nss" -n restored -t 'C,,' -i "$restored/lan-https/root.pem"
env -u NODE_OPTIONS "$cli" start --lan-https --yes --data "$restored" --port "$restore_port"
```

Chrome 158.0.8127.88 trusted the temporary installation CA. The owner claimed the setup link once, set a password, and created a Smart Doc with text through `office.document.create`. The first create returned HTTP 200 in 235 ms with the default 30-second lease. The owner opened the native editor, verified the encrypted SQLite backup, started the separate restore with LAN HTTPS, signed in and released the hold. Chrome reopened the same file ID and paragraph. The [single-worker regression](../api/src/office-headless-tasks.test.ts) checks the report setting at native loading and again in the next microtask.

Windows 11 x64 installed the same tarball into a fresh per-user directory on Node 24.16.0 and npm 11.13.0. npm selected the MSVC formula binding 1.3.1. The npm command shim opened its help. The [installed CLI entry point](bin/open-workspace.mjs) served one loopback port at a time with `NODE_OPTIONS` absent.

```powershell
npm.cmd install --prefix "$fixture\installation" --no-audit --no-fund --prefer-offline --fetch-retries=1 "$package"
& "$fixture\installation\node_modules\.bin\open-workspace.cmd" start --help
$cli = "$fixture\installation\node_modules\@open-workspace\server\bin\open-workspace.mjs"
$env:HOST = '127.0.0.1'
node $cli start --yes --data $source --port $sourcePort
```

After the one-use setup and password sign-in were configured, the first Smart Doc returned HTTP 200 in 16,853 ms. The CLI created and verified an encrypted SQLite backup and restored it with `--apart` into another directory and loopback port. A fresh Chrome 158.0.8127.37 profile signed in, verified the hold and released it. The same original file ID and paragraph opened in the native editor before and after recovery.

Two subsequent failovers ran the installed server on Node 24.22.3 alongside PostgreSQL 15.20 in disposable containers on one physical WSL host. Each logical host ran the API, collaboration and worker roles in one server process alongside its database. A private TCP proxy kept the application and database addresses stable. For each pair the fixture used these commands inside the respective database containers, with `$PGDATA` owned by PostgreSQL.

```sh
pg_basebackup -h "$primary" -U postgres -D "$PGDATA" -R -X stream -c fast
psql -c "ALTER SYSTEM SET synchronous_standby_names TO '*'"
psql -c "SELECT pg_reload_conf()"
psql -c "SELECT state, sync_state FROM pg_stat_replication"
# From the fixture controller, after confirming streaming and sync
docker kill "$fixture_primary_host"
# After switching the proxy to the standby and confirming pg_is_in_recovery()
pg_ctl promote -D "$PGDATA" -w -t 25
psql -c "ALTER SYSTEM SET synchronous_standby_names TO ''"
psql -c "SELECT pg_reload_conf()"
```

- In the first failover, a signed-in owner created and read a native Smart Doc. Losing the serving API, worker and primary together left a new authenticated edit waiting on the read-only standby. After promotion, the original session and file ID worked. Two submissions with the same idempotency key produced one committed `office.doc.write` and one correction in the document.
- In the second failover, the [reviewed-mail scenario](../api/src/upgrade.test.ts) used the published report workflow, the document text digest and the native `open-workspace-mail` test inbox on a separate fixture endpoint. The appointed member saw the exact sender, To, subject and body while the inbox was empty. With the request still waiting, the serving application and primary stopped together. The same member reopened the same request after promotion. Another signed-in user received 404. Two approvals delivered one message with matching sender, To, subject and body, and empty Cc and Bcc. The former primary stayed stopped.

The fixture controller directed the proxy and PostgreSQL promotion. Independent physical-host loss and automatic failover of the deployment's load balancer and mailbox host need dedicated targets. The [earlier two-host run](https://github.com/dream-num/open-workspace/actions/runs/46409331373) placed API members on separate physical machines and kept PostgreSQL on the first. That private-only job removed its temporary LAN listener and identity. The public repository has no configured independent test standby endpoint or private dispatch that connects both hosts for replication. Earlier protected tests cover [the native Windows MSI lifecycle](https://github.com/dream-num/open-workspace/actions/runs/46274723311/job/141384063201) and [Windows npm installation](https://github.com/dream-num/open-workspace/actions/runs/46274723311/job/141384063213).

Populated cross-engine Office transfer awaits [the upstream SDK change](https://github.com/dream-num/univer-collaboration-sdk/pull/220) and its release into [the workspace package](https://github.com/dream-num/open-workspace/pull/870). The public npm scope and OCI release require the [release owner's registry access](../../docs/preparation.md). [Gmail and Microsoft 365 imports](https://github.com/dream-num/open-workspace/issues/119), [provider mail](https://github.com/dream-num/open-workspace/issues/73) and production MX require authorized mailboxes or a domain operator.

The private one-machine installer checks the speech wrapper, platform-specific native addon and selected English model before admitting a speech-only node. The operator can select the resulting private connection in Admin.

### BP1 local HTTPS

- [x] Prepare one private IPv4 identity, renew its server certificate under the enrolled authority, and expose the accounts server on that address over HTTPS. See the [installation guide](../../docs/guides/installation.md#https-on-a-private-ipv4-address).
- [x] Export a public desktop enrollment certificate or Apple profile and test renewal and removal with Windows Chrome and the Ubuntu and Fedora system clients.
- [x] Let the host administrator lease HTTPS and local media UDP firewall rules for an enrolled private LAN through Linux firewalld. The native drill exercises revocation and operator policy preservation.
- [x] Qualify attended macOS enrollment, online leaf renewal and withdrawal of system trust in fresh desktop Chrome sessions.
- [ ] Qualify phone enrollment and DNS-based renewal on the supported targets.

The [deployment panel](../../docs/guides/installation.md#public-https-and-private-device-enrollment) supports the staging DNS challenge, production issuance, live rotation, expiry monitoring and one-use mobile enrollment. A customer domain and physical devices remain deployment acceptance steps.

An operator can transfer one public certificate or profile through a QR code on the enrolled private IPv4 address. The transfer checks the public issuer, shows the operator the root fingerprint and ends after one download. Device trust remains an operating-system approval.

A private Linux x64 image rehearsal uses the Verify workflow's `private_image` input. It retains the image archive and its source, image configuration digest and checksums for two days, then loads the archive on a fresh host with registry access disabled for the container and checks its Drive data after replacement.
