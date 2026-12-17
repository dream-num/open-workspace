# Installing a workspace server

What a server needs, which database to choose, and how to keep and move its data. Running a copy on one's own machine is in the [README](../../README.md#run-locally); licenses, accounts and modules are set as it says there. For a step-by-step single-machine trial on a private LAN IP (`192.168.x.x`) with one-click OS trust, phone QR codes, outbound-internet push notifications and AI features, and what still waits for a public domain, see the [local-network trial guide](trial.md).

## Connect an existing model for AI features

You can install and run the workspace without a model. Both public deployments and local-network trials that reach the internet outbound ([trial.md](trial.md#what-works-lan-only-with-outbound-internet-or-with-a-public-domain)) can connect to external or self-hosted model providers.

1. As a deployment administrator, open **Admin › Apps › AI models › Connections › Add connection**. Choose **Self-hosted model server** for an OpenAI-compatible endpoint your organization operates, or **OpenAI-compatible server** for another compatible endpoint. Enter the API base URL in **Address**, including any version path the service uses (for example, `https://models.example.com/v1`), and an **API key** if required. Choose **Add**.
2. Choose **Test** on that connection. It appends `/models` to the base URL and reads the published model IDs. In **Models**, find the intended ID, switch it on if needed, and check its listed capabilities against the provider's documentation. Meeting minutes, for example, require **Structured output**. If a supported capability is missing, choose **Edit**, select it and choose **Save**.
3. As an administrator of the organization where the feature will be used, open **Features** and switch it on. Review what it sends and when it runs, select the model for each listed use, and confirm with **Turn on**. Check the feature row for **Ready** or the reason one of its uses is unavailable.

## What a server keeps

| Where | What |
| --- | --- |
| The database | The file catalog and the content of documents, users, their identities and sessions, sign-ins under way; the Univer Server SDK's records of documents and conversions |
| The data directory, `WORKSPACE_DATA` (`.data` by default) | With local storage, uploaded bytes in `blobs/` and files the SDK converts or creates in `files/`. SQLite databases and the generated secret key also live here |
| The S3 bucket, when selected | Drive objects under `blobs/`, SDK files under `univer/files/`, and sheet blocks from a fresh PostgreSQL collaboration database under `univer/blocks/`. All keys use the configured prefix |

Shared storage works on a single server. Several servers sharing one workspace still require collaboration across servers.

## Public HTTPS and private device enrollment

In **Admin › Account › HTTPS and device trust**, a deployment administrator can request a certificate for one public domain on a single-machine installation with an accounts-based API and collaboration service on `127.0.0.1`. Choose a separate public TCP port, the ACME account email and DNS provider. Cloudflare uses a zone-scoped token with DNS Edit and Zone Read. AliDNS uses an access key ID and secret authorized for the relevant zone. Saving seals the credential on this installation. A different domain, provider or account requires a new credential. After first production issuance, the panel indicates when to restart the workspace service so its sign-in origin, MCP address and live updates use the confirmed public URL. Register the new callback with any external identity provider first. A subsequent host-level override takes precedence. Point the domain and the external port mapping at this host, and allow that TCP port through the firewall. The Calls page reports the signed media node's actual UDP/TCP ports.

**Test DNS challenge** uses Let's Encrypt staging. **Issue or renew certificate** confirms the domain and public port before using production and enabling the public listener. The page shows the result, served leaf fingerprint and expiry. While a production certificate is active, the host checks for renewal twice a day and within 30 days of expiry. A failed challenge, chain or replacement leaves the previous valid listener and bundle available. **Disable public HTTPS** closes the managed listener, stops renewal and forgets the saved DNS provider credential. A cluster gateway can continue to use its host-managed `WORKSPACE_GATEWAY_TLS_CERT` and `WORKSPACE_GATEWAY_TLS_KEY`.

The optional [lego v4.32.0 client](https://github.com/go-acme/lego/releases/tag/v4.32.0) is MIT-licensed. On first use the host downloads the pinned release for Windows, Linux or macOS on x64 or ARM64, verifies its SHA-256 and extracts the executable and license using the host's tar utility. The Linux x64 compressed archive is 19,895,185 bytes. Staging and production accounts and keys are separate. The application retains sanitized outcomes and never displays the provider credential. [Cloudflare credential requirements](https://go-acme.github.io/lego/dns/cloudflare/) and [AliDNS credential requirements](https://go-acme.github.io/lego/dns/alidns/) describe provider setup.

For a privately enrolled installation, select **Private device enrollment** on the same page. Choose the public certificate or Apple profile. **Create enrollment QR code** issues one download on the enrolled private IPv4 address for five minutes. Generating another code cancels the previous one. On the receiving device compare the displayed SHA-256 fingerprint with the downloaded public root, then complete its normal OS trust flow. The native installer prepares the private IP and its restricted issuer as described below.

## HTTPS on a private IPv4 address

Use the address assigned to this machine on the local network. The following example uses a separate installation data directory. Choose the same directory for every command.

```sh
ows https init --ip 192.168.1.20 --data ./workspace-data
ows start --lan-https --data ./workspace-data --port 3443
```

The first command displays the SHA-256 fingerprint and the path to the public `root.pem`. Check that fingerprint through the installer before importing the public certificate into a device's trusted certificates. In Chrome, open **Settings › Privacy and security › Security › Manage certificates › Local certificates › Installed by you**, then import the certificate under **Trusted Certificates**. Keep the two private key files on the server. Only the public root is needed by another device.

To enroll another desktop, export just the public root as the service account. Check its SHA-256 fingerprint against the one on the server through a separate trusted channel. The extension selects the platform's native format.

```sh
ows https export --data ./workspace-data --out workspace.cer
ows https export --data ./workspace-data --out workspace.crt
ows https export --data ./workspace-data --out workspace.mobileconfig
```

- **Windows Chrome.** Open the `.cer` file, check its details and choose **Install Certificate › Local Machine › Trusted Root Certification Authorities**. Approve the Windows administrator prompt. To remove it, open **Manage computer certificates**, find that root by thumbprint and remove it.
- **Ubuntu.** Copy the `.crt` file to `/usr/local/share/ca-certificates/` under a name unique to the installation, then run `sudo update-ca-certificates`. Remove that exact file and run the same command to withdraw trust. [Ubuntu trusted certificates](https://ubuntu.com/server/docs/how-to/security/install-a-root-ca-certificate-in-the-trust-store/)
- **Fedora.** Copy the `.crt` file to `/etc/pki/ca-trust/source/anchors/` under a unique name and run `sudo update-ca-trust extract`. To withdraw trust, remove that file and run the same command.
- **macOS.** Open the `.mobileconfig` on a Mac. In **System Settings › General › Device Management**, review the certificate fingerprint and approve installation as an administrator. The profile requests system-wide trust for the single public root. Remove this profile there to withdraw trust. The browser-only Chrome procedure above has also been exercised end to end. [Apple certificate profile](https://developer.apple.com/documentation/devicemanagement/certificateroot) · [Apple profile scope](https://developer.apple.com/documentation/devicemanagement/toplevel)

To transfer one public root to a device on the same LAN, run `ows https enroll --data ./workspace-data --out enrollment.svg`. For an Apple certificate profile add `--format mobileconfig`. Open that SVG on the installation computer and scan its QR code. The printed HTTP address also works for a desktop download. The temporary listener binds only the enrolled private IPv4 address and stops after one download or Ctrl+C. If the LAN requires a particular transfer port, pass `--port PORT`.

Before approving trust, compare the fingerprint on the receiving device with the SHA-256 printed on the installation computer. Each transfer serves the public certificate or profile. The recipient approves it on their device. Apple documents a separate trust step for manually downloaded profiles. [Apple certificate trust](https://support.apple.com/en-us/102390)

Open `https://192.168.1.20:3443` in an enrolled browser. The server uses workspace accounts. Its plain HTTP listener stays on loopback for the local service manager. The HTTPS listener accepts requests only on the configured network address and forwards HTTP and WebSocket connections to the same process. The installation can issue TLS server certificates for this IPv4 address. An existing directory keeps its enrolled identity when setup is repeated.

The running LAN listener renews the 90-day certificate during the last third of its validity and applies it to new connections. To rotate it immediately, run `ows https renew --data ./workspace-data` as the service account. Enrolled browsers keep their existing trust. Removing the imported root from the browser removes that installation's trust. Further device enrollment and DNS certificate qualification are tracked in [BP1](https://github.com/dream-num/open-workspace/issues/530).

For an installed system service, initialize HTTPS for its data directory **as the service account**, then set `WORKSPACE_SERVICE_LAN_HTTPS=true` in the service's private environment file. The deployment JSON file also accepts `workspace.service.lanHttps` as a boolean. The environment takes precedence. Restart the service. It advertises the enrolled origin and keeps its plain backend on loopback. A staged service upgrade keeps the same environment file. It checks on startup and twice daily, and watches for a manually renewed certificate. If renewal fails, the listener keeps its working certificate and reports the failure. Restore the issuer key and its permissions before the current certificate expires. To turn the LAN listener off, set the value to `false` and restart. Browser enrollment uses only the public root above.

### Allow LAN traffic through Linux firewalld

First start the installation with `--lan-https`. On a host already managed by firewalld, check the address and ports from the local installation. Use the HTTPS port chosen for this installation. The native Linux packages keep their data in `/var/lib/open-workspace`.

```sh
sudo ows firewall show --data /var/lib/open-workspace --port 3443
sudo ows firewall watch --data /var/lib/open-workspace --port 3443
```

`show` lists ready listeners without changing the OS. Run `watch` from a trusted installation as the host administrator, or supervise this same command from a local service. The enrolled private interface must already belong to its own non-default zone without source bindings. Inspect the zone with `firewall-cmd --get-active-zones`. The monitor leaves the operator’s zone assignments and permanent policy alone.

The HTTPS check uses the installation’s own root and reads readiness at the enrolled IPv4 address. The monitor also admits UDP from that interface’s subnet to the local media worker’s verified LAN address and configured media port range. Its control interface stays on loopback. The monitor checks the services and zone roughly every ten seconds, withdraws its own rules when media is revoked or the zone becomes shared, and releases all its rules when stopped. After an abrupt exit, firewalld expires each outstanding lease within sixty seconds. Existing OS policy continues to apply.

The firewall portion of NIT-03 passed with a privately packed CLI, the enrolled native mediasoup 3.32.2 worker and firewalld 2.4.4 on Fedora 44 ARM64. A separate network namespace reached the HTTPS health endpoint and an independent UDP socket within the declared media range. Sharing the zone withdrew both rules. Revoking the media node retained HTTPS and removed UDP access. Normal shutdown and a killed monitor both released their rules and preserved an unrelated rule. To repeat on a disposable Linux guest, run `sudo env WORKSPACE_TEST_FIREWALL_GUEST=1 node apps/server/native/linux/verify-firewall.mjs /path/to/open-workspace /path/to/media.tgz /path/to/mediasoup-worker`.

The same monitor accepts `--backend ufw`, `--backend windows` or `--backend pf`. Use elevated privileges on the deployment machine. Ubuntu requires active UFW and its systemd timer service. Windows requires Windows Firewall on the enrolled adapter's Private or Domain profile and a working Task Scheduler. macOS requires active PF with an operator-selected filtering hook. By default the active root ruleset must already include `anchor "open-workspace/*"`; `--pf-hook system` explicitly uses its existing Apple wildcard child namespace. The monitor never enables an OS firewall or loads a root ruleset.

UFW applies the source, interface, destination, port and UTC deadline in the kernel. PF stages rules with an empty source table before reserving their independent launchd cleanup, then fills only that table. Windows stages disabled rules before scheduling deletion and enables only the reserved names. Forced termination while staging can leave an empty PF anchor or disabled Windows rule. They admit no traffic. Windows uses its persistent policy store. A restart can briefly reinstate the scoped rules until their SYSTEM startup task runs; a normal stop removes them before shutdown. Firewalls honor their existing higher-priority block rules.

## Hardware sizing for one machine (up to 300 seats)

A single machine running Open Workspace (API, collaboration, and worker), its database, and optional Mail/Chat services should be sized by seat count (`PRF-003`; full storage breakdown, PostgreSQL and Node.js tuning, and measured 300-seat benchmark numbers live in [performance.md](performance.md)):

| Tier | Seats (typical concurrent active) | vCPU | RAM | Storage | Database | `WORKSPACE_DATABASE_POOL` | Total disk (Drive + Mail + DB + Backups) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Small team | 1–50 (5–10 active) | 4 vCPU | 8 GB | Local SSD / NVMe (≥ 3,000 IOPS) | `sqlite` (or `postgres` 15+) | 10 (if Postgres) | ≥ 250 GB |
| Growing company | 50–150 (15–30 active) | 8 vCPU | 16 GB | Local NVMe SSD (≥ 10,000 IOPS) | **`postgres` 15+** | 20 | ≥ 1 TB |
| Full Business Plus | 150–300 (30–60 active) | 8–12 vCPU | 32 GB | Dedicated NVMe SSD / RAID-1 (≥ 25,000 IOPS) | **`postgres` 15+** | 30 | ≥ 2.5 TB (or S3 for Drive blobs) |

For 150–300 seats on PostgreSQL 15+, configure `shared_buffers=4GB`, `effective_cache_size=16GB`, `max_connections=150`, `max_locks_per_transaction=256`, `work_mem=24MB`, and `NODE_OPTIONS="--max-old-space-size=8192"`. See [performance.md](performance.md) for optional Meet media/`open-workspace-mail` add-ons, measured p50/p95/p99 latencies, and how to run `pnpm bench:300`.

## Choosing the database

**SQLite**, the default, needs nothing installed: the workspace's data is `workspace.sqlite` in the data directory, and the SDK's is `collaboration.sqlite` beside it. It suits one server on one machine, a NAS or a small team. Writes take turns, so a large organization writing all day is better served by PostgreSQL.

**PostgreSQL** suits a deployment that has PostgreSQL already, wants its database looked after with the tools an operations team knows, or plans to run more than one data-serving node. It needs PostgreSQL 15 or later ([platform/database/DESIGN.md](../../platform/database/DESIGN.md#settled)).

Choose at installation ([decision 0004](../decisions/0004-postgresql.md)). Use PostgreSQL from the start if Office history will have to survive future expansion. See [conversion limits](#moving-from-sqlite-to-postgresql). A reverse conversion to SQLite is unavailable.

Both single-server profiles can use local files and the in-process bus. Adding a second store role requires shared PostgreSQL, an S3-compatible bucket and a shared Redis bus. Keep module selection and releases consistent across machines. Existing installations with PostgreSQL and S3 alone must configure `WORKSPACE_BUS` before restarting joined store roles. Standalone media and inference services do not require this change. Follow the [deployment profiles](../design/cluster.md#1-tiers) and check the multi-node Office entitlement before running more than one collaboration node.

## Choosing file storage

The default, `WORKSPACE_STORAGE=local`, keeps file bytes in the data directory. For S3, create a bucket for the deployment, configure access from the server, and set the following values before starting it. Startup and readiness check that the storage answers.

| Variable | Value |
| --- | --- |
| `WORKSPACE_STORAGE` | `local` or `s3` |
| `WORKSPACE_S3_BUCKET` | Existing bucket name, required for S3 |
| `WORKSPACE_S3_ENDPOINT` | Optional HTTP or HTTPS address of the gateway, such as a SeaweedFS S3 endpoint |
| `WORKSPACE_S3_REGION` | The bucket's region, default `us-east-1` |
| `WORKSPACE_S3_PREFIX` | Optional prefix for every object the workspace stores |
| `WORKSPACE_S3_FORCE_PATH_STYLE` | `true` to put the bucket name in the request path. This defaults to true for a custom endpoint |
| `WORKSPACE_S3_ACCESS_KEY_ID`, `WORKSPACE_S3_SECRET_ACCESS_KEY` | A pair, supplied together through the deployment's secrets. Omit both to use the AWS SDK's credential providers |

**Upgrading Office comments.** Stop all workspace writers and back up the database before the first start with the new SDK. On SQLite, keep the extra `collaboration.sqlite.comment-v<version>.backup` file the upgrade creates. On PostgreSQL, include the `collaboration` schema in your backup. The server converts earlier comment stores to v2 when Office starts. Upgrade every server together and reload open document tabs before commenting. To roll back, restore the backup with the matching server version.

Drive and SDK file bytes use the selected store with either database. SQLite keeps sheet blocks in `collaboration.sqlite`. A fresh PostgreSQL collaboration database on S3 stores sheet blocks in the bucket and records their keys in PostgreSQL. A PostgreSQL database already using the SDK's original document tables keeps its blocks there, and reports this at startup. Keep using the same bucket and prefix for a database that references objects.

## Configure an Office multi-node license

In **Admin › Apps › Office import and export**, a deployment administrator chooses the ZIP archive (`license.txt` and `licenseKey.txt`) or JSON file (`license` and `licenseKey`) issued by Univer, then selects **Verify and save license**. The installed SDK checks the pair and node entitlement, stores the pair encrypted, and applies it live without downtime (`service.license.update()` and `configureExchange()`), notifying peer Office processes over the bus to hot-reload from the shared store (only a cluster node that originally started in single-node `refused` mode needs a one-time restart to attach multi-node pub/sub). A failed check leaves the current license active. The same ZIP or JSON file is accepted by `ows license set --file FILE` for a host-managed installation and by `pnpm license:set FILE` (`pnpm license:status` / `pnpm license:clear`) in a source checkout. Explicit host environment variables and the CLI file take precedence over the Admin setting. Signed-in browsers receive the active browser license token from the server at runtime (without `licenseKey`), so pre-built installations on LAN IPs (`192.168.x.x`) and custom domains run licensed without rebuilding the web bundle.

Restart the Office processes one machine at a time. Select **Refresh node reports** to read each reachable machine's current source and SDK mode. **Shared through the bus** requires a shared bus and multi-node entitlement. **Limited to one node** means the SDK refused pub/sub. A silent machine has unknown status. Run `node --test --test-concurrency=1 apps/api/src/office-license.test.ts apps/api/src/collaboration-nodes.test.ts` with `UNIVER_LICENSE` and `UNIVER_LICENSE_KEY` supplied privately in the test environment to qualify the paid upload, second machine, shared sessions and live changes. The bundled development license covers the single-node refusal and recovery path.


## Settings

| Variable | Is |
| --- | --- |
| `WORKSPACE_DATA` | The data directory |
| `WORKSPACE_DATABASE` | `sqlite`, the default, or `postgres`. Anything else stops the server at start |
| `WORKSPACE_SEARCH_ENGINE` | `tantivy` by default. Set `database` to disable the local index. Search uses the database when the binding is missing or the index is rebuilding. A current, approved OpenSearch index takes precedence. |
| `WORKSPACE_OCR_PORT`, `WORKSPACE_OCR_REGION` | Optional [local OCR service](../../services/ocr/README.md) port on 127.0.0.1 and processing region ID. Set these on API and worker hosts. Recognition defaults to Off. |
| `WORKSPACE_SECRET_KEY` | The key the secrets kept in the database are sealed with, 32 bytes in base64 (`openssl rand -base64 32`). Without it a server keeps one in the data directory, `secret.key`. Several servers on one PostgreSQL are given the same key |
| `WORKSPACE_CONFIG_FILE` | A JSON file of settings by key, such as `{"files.maxUploadMegabytes": 512}`, read before the variables, which override it |
| `WORKSPACE_DATABASE_URL` | With `postgres`: the database's address, `postgres://user:password@host:5432/name`. Options such as `?sslmode=require` go at its end. It holds a password, so it goes in `.env.local` or the deployment's secrets, never in a file that is committed |
| `WORKSPACE_DATABASE_REPLICA_URL` | With `postgres`: a read replica's address, for reports and other reads that may be a little late ([below](#postgresql-with-a-standby)). It holds a password |
| `WORKSPACE_DATABASE_POOL` | With `postgres`: the connections each process keeps at most, 10 by default |
| `WORKSPACE_DATABASE_FAILOVER_WAIT` | With `postgres`: how long, in seconds, a call waits for the primary while it fails over before it is refused as one to try again, 60 by default |
| `WORKSPACE_CHAT_BATCH_READS` | Off by default. Set `1` on the API to group independent read marks in PostgreSQL. A failed transaction rolls back every mark in that group. Check [the mixed workload results](../../tests/perf/chat-live.md) before enabling. |
| `WORKSPACE_CHAT_WRITERS` | Optional positive integer for the built-in gateway. Set to the API count to hash buffered Chat writes by conversation, or to a smaller count to prefer that many API processes. Defaults to one with a preferred node and ordinary rotation otherwise. Other processes remain available for failover. Use the same setting on each gateway. |
| `WORKSPACE_CHAT_WRITER_NODE` | Optional cluster node ID to prefer when choosing Chat write processes. For example, prefer a node close to the PostgreSQL primary. Use the same ID on each built-in gateway. Only ready APIs qualify. If the node leaves, gateways use the remaining roster. Check placement after database failover. |
| `WORKSPACE_LIVE_DEDICATED` | Off by default. Run dedicated `live` processes with the same primary and Redis bus first. Set `1` on the built-in gateway and API processes to prevent Live requests from falling back to the API. Without a ready live endpoint new connections fail until one returns. With external proxies route the exact live path to live processes only. Restart APIs with this setting off before restoring gateway fallback. |
| `WORKSPACE_LIVE_DIRECT` | Off by default. After upgrading every process, enable with `1` on the shared Redis bus for per-recipient delivery of private Chat changes and complete message audiences of one or two. Adds one subscription per connected workspace and user on each receiving process. Leave unset on a single process. Before downgrading, turn it off on every publisher and restart them. See [0110](../decisions/0110-live-pool-and-chat-admission.md). |
| `WORKSPACE_LIVE_ROUTER` | Optional path to the [portable subscription index](#optional-live-routing). Empty by default |
| `WORKSPACE_BUS` | The bus a cluster's machines share: `memory`, the default, for one machine, or the `redis://` or `rediss://` address of Redis or compatible Valkey ([below](#the-bus-between-machines)). It may hold a password |
| `WORKSPACE_WEB_ROOT` | The built page (`pnpm build`, the `dist` folder) for the server to hand out at `/`, so that one process is the whole workspace. Without it the server answers its API alone and something else serves the page |
| `WORKSPACE_WORKER` | Whether this process also delivers events and runs tasks: `embedded`, the default, beside the API; `off`, the API alone; `only`, the worker alone, listening for no requests. Processes on one database share the queues, so a deployment can run its API in some processes and its worker in others ([decision 0021](../decisions/0021-tasks-events-and-audit.md)) |
| `WORKSPACE_ROLES` | What this process runs: `api`, `collab` and `worker` in any mix, or one of `live`, `search` and `gateway` alone. `ows start --roles` sets it. Without it, the roles the machine joined its cluster for, or all three on a machine of its own. It decides `WORKSPACE_WORKER`, which then needs no value ([cluster design](../design/cluster.md#3-roles)) |
| `WORKSPACE_DRAIN_SECONDS` | How long a process asked to stop lets requests and tasks in hand finish before it gives back the tasks left to other workers: 30 by default |
| `WORKSPACE_GATEWAY_TLS_CERT`, `WORKSPACE_GATEWAY_TLS_KEY` | The PEM files the `gateway` role serves TLS with; without them it serves plain HTTP behind something that serves TLS |
| `WORKSPACE_WORKER_INTERVAL` | How often, in milliseconds, the worker looks for work nobody told it of: 1000 by default |
| `WORKSPACE_LOG`, `WORKSPACE_LOG_LEVEL` | The log: `text`, the default, or `json`, one object a line for a collector; and the least level kept, `error`, `warn`, `info` (the default) or `debug` ([operations](operations.md#7-logs)) |
| `WORKSPACE_METRICS`, `WORKSPACE_METRICS_TOKEN` | Where this process answers Prometheus at `/metrics`: `host:port` of a listener of its own, off by default; and a token Prometheus brings as a bearer ([operations](operations.md#6-metrics-for-prometheus)). The token is a secret |
| `HOST`, `PORT` | Where the server listens: `127.0.0.1:3010` by default. A server reached from other machines listens on `0.0.0.0`, behind a proxy that holds the TLS certificate |
| `UNIVER_LICENSE`, `UNIVER_LICENSE_KEY` | The deployment's own Univer license pair, both or neither. Without them the server uses the development license that comes with the repository ([decision 0007](../decisions/0007-development-license.md)) |
| `WORKSPACE_APPLE_APPS`, `WORKSPACE_ANDROID_APPS` | The iOS and Android apps that open the workspace's links, as `TEAMID.bundle.id` and `package@SHA-256 fingerprint`, comma-separated. The server then answers the files Apple and Android read for them; without them it answers 404 |
| `WORKSPACE_FEATURES` | Read by `pnpm install`, `pnpm features` and the image's build, not by the server: the features to install besides the core, comma-separated, or `all`. Without it every built feature is installed by default with no prompts |

Each module's settings are variables too, `WORKSPACE_<MODULE>_<NAME>`, such as `WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES`; Admin lists them all with their variables. A value that does not fit its setting stops the server with the reason, and a `WORKSPACE_` variable that no setting reads is reported when the server starts, with the name it was probably meant to be.

### Language and region

Set these variables on the deployment before it starts. Admin › Account › Language and region shows the deployment values and lets an organization administrator set defaults and locks for that organization.

| Variable | Value |
| --- | --- |
| `WORKSPACE_I18N_DEFAULT_UI_LOCALE` | The default language of menus and messages. It defaults to `en-US`. |
| `WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE` | A BCP 47 format locale supported by the runtime, such as `de-DE`. It defaults to `en-US`. |
| `WORKSPACE_TIME_DEFAULT_ZONE` | An IANA time zone, such as `Asia/Tokyo`. It defaults to `UTC`. |
| `WORKSPACE_I18N_SUPPORTED_UI_LOCALES` | A comma-separated list of interface languages the deployment offers, such as `en-US,zh-CN`. At least one needs a usable pack. |
| `WORKSPACE_I18N_FALLBACK_UI_LOCALE` | A fallback language with a complete pack. It defaults to `en-US`. |
| `WORKSPACE_I18N_CATALOG_MODE` | `bundled` selects the language packs shipped with the release; organizations may override the texts of the languages it translates. `managed` also lets organizations publish packs for the languages the release does not translate yet (Admin › Account › Language packs). |

English and Simplified Chinese have usable interface packs. The organization can narrow the deployment's choices. Format locales and time zones use their own validation. An empty list, an invalid zone or an unavailable default or fallback stops startup with the variable name.

### Data regions

A deployment is one region. Admin › Account › Data regions shows it, the regions its administrators register besides, and where each organization's data may go; an organization's administrators may only shorten what the deployment allows here.

| Variable | Value |
| --- | --- |
| `WORKSPACE_REGION_ID` | The id of the region this deployment runs in: lower-case letters, digits and hyphens, such as `eu-central`. It defaults to `local-primary`, which is all a deployment on one machine needs. |
| `WORKSPACE_REGION_STORE_REGIONS` | A comma-separated list of the regions an organization's data may be kept in besides its own, backups, indexes and logs included. Not set, nothing limits it. |
| `WORKSPACE_REGION_PROCESS_REGIONS` | The same for where it may be computed on: models, speech, recording, export. |
| `WORKSPACE_REGION_SEND_DESTINATIONS` | The outside destinations it may be sent to: regions by their id, and hosts such as `api.example.com` or `*.example.com`. |
| `WORKSPACE_REGION_OLD_COPIES_DAYS` | How many days the copies left behind by a move to another region are kept. It defaults to 30. |

A policy is a technical limit: it does not claim that any law is met. The limits apply where a module asks the residency check; `modules/region/DESIGN.md` lists which do. Moving an organization to another region needs a second deployment and what carries the data to it, which this release does not have: a move can be planned and is refused when started.

## Fonts for other scripts

The page ships the fonts of its interface, which hold Latin. Chinese, Japanese, Korean and Arabic text is drawn with the fonts of each reader's own system until the deployment brings its own, which it does without the Internet and without a public font service:

1. Put the font files and a `manifest.json` in a directory the page is served from, such as `fonts/` under `WORKSPACE_WEB_ROOT`.
2. Name the manifest in the page's `index.html`: `<meta name="workspace-fonts" content="fonts/manifest.json">`.

```json
{ "version": 1, "sets": [
  { "family": "Example Sans SC", "scripts": ["Hans"], "version": "1.000", "license": "OFL-1.1", "source": "where the files came from",
    "faces": [{ "src": "sc/ExampleSansSC.woff2", "format": "woff2", "weight": "100 900" }] }
] }
```

A set names its family, the scripts it covers by their ISO 15924 codes (`Hans`, `Hant`, `Jpan`, `Kore`, `Arab`), its version, the SPDX id of its license and its files, whose paths are relative to the manifest. A manifest or a file on another origin is not used. The page fetches the manifest once and a font file only when a character of its script is on screen. Keep each font's license with the deployment, as [licenses.md](../licenses.md) does for what the project ships.

## Running it in a container

File cards show their product icon by default. To add a renderer on the private compose network, set `WORKSPACE_COVERS_URL=http://covers:3020` and enable `--profile covers`. Its Chromium and render page are installed in the optional service image. The same service draws image files for programs and reads TIFF pictures, which needs neither of the two; its limits for one picture are settings of the service, and so is a [reader for HEIC](../../services/covers/README.md#heic), which you may add and ours does not contain. See the [cover service setup](../../services/covers/README.md).

Calls carry audio and video only where a media service is set: `WORKSPACE_RTC_MEDIA_URL`, its private address, and `WORKSPACE_RTC_MEDIA_SECRET`, a secret of at least 32 bytes that both sides have, beside `WORKSPACE_RTC_GRANT_KEY`. The project's own is the optional [media service](../../services/media/README.md), on mediasoup, with its own install and image; its media ports must be open to the people in calls. Without one, people join calls and see who is there, and the page says that audio and video are unavailable.

The repository's `Dockerfile` builds one image with the server and the built page; `compose.yaml` runs it beside PostgreSQL:

```sh
POSTGRES_PASSWORD=… docker compose up -d
```

The page is then at http://localhost:3010. The image keeps its data directory in the volume `/data`, listens on port 3010, and is built with 8 GB of memory available, which the editors' build needs. Without `WORKSPACE_DATABASE` it uses SQLite in `/data`:

```sh
docker build -t open-workspace .
docker run -d --init -p 127.0.0.1:3010:3010 -v workspace-data:/data open-workspace
```

The image holds every feature; `docker build --build-arg WORKSPACE_FEATURES=office,mail .` holds the core and those.

Both examples open the port on the machine itself only. A workspace without accounts (`WORKSPACE_AUTH=local`) lets whoever reaches it in as its owner, so a server for other people sets up accounts first ([accounts.md](accounts.md)), sits behind a proxy with TLS, and has `WORKSPACE_URL` set to the address they open.

Chat works out of the box using the built-in stateless SQLite/PostgreSQL backend (`chat.provider = "auto"`). To replace built-in Chat with an optional Matrix homeserver (Tuwunel), use the [private Chat Compose profile](../../tests/verification/chat/README.md#start-the-optional-container-service) or configure `WORKSPACE_CHAT_MATRIX_URL` + `WORKSPACE_CHAT_MATRIX_JWT_KEY` (or **Admin › Apps › Chat**). It starts the released Tuwunel image on a separate internal network and stores its data in a dedicated volume.

### Meet media and recording

The default Compose stack starts the workspace and PostgreSQL. To carry calls, put the following values in the deployment's private Compose environment file. Give each secret its own persistent random value of at least 32 bytes, for example the output of `openssl rand -hex 32`. Keep the file readable only by the deployment operator.

| Setting | Value for the included services |
| --- | --- |
| `WORKSPACE_RTC_MEDIA_URL` | `http://media:3030`, the private signed media endpoint |
| `WORKSPACE_RTC_MEDIA_SECRET` | Secret shared by the workspace and media service |
| `WORKSPACE_RTC_GRANT_KEY` | Separate workspace key for joining media |
| `WORKSPACE_RTC_ANNOUNCED_ADDRESS` | Host IP reachable by participants, or `127.0.0.1` for browsers on the host |

Run `docker compose --profile media up -d`. The profile uses one media worker and publishes TCP and UDP port 44000 for participants. Set up accounts and a trusted HTTPS origin for browsers on other machines. The workspace can start independently of the optional services.

To add recording, keep those settings and add the following to the same private environment file.

| Setting | Value for the included recorder |
| --- | --- |
| `WORKSPACE_RECORDING_URL` | `http://media:3040`, the private endpoint in the media service's network namespace |
| `WORKSPACE_RECORDING_SECRET` | Separate secret shared by the workspace and recorder |
| `WORKSPACE_RECORDING_ALLOWED` | `true` permits authorized hosts to start recording, subject to organization rules |
| `FFMPEG_URL`, `FFMPEG_SHA256` | Operator-chosen archive URL and SHA-256 for the static LGPL FFmpeg/ffprobe build with libopus and libvpx described in the [recorder build instructions](../../services/recorder/README.md) |

Run `docker compose --profile recorder up -d --build`. This also enables the media service. The recorder uses a persistent `recorder-data` volume for in-progress capture. Only the media worker's participant port is published. Recorder RTP stays on loopback between the two services. Use `docker compose --profile recorder ps` to check both services. Configure and enable the speech and meeting-minutes models in Administration to transcribe finished recordings and generate cited minutes.

### TURN relay for company networks

Participants behind symmetric NATs, UDP-blocking corporate firewalls, or proxies that allow only TLS on TCP port 443 need a TURN relay ([optional TURN service](../../services/turn/README.md)). Start the included `coturn` Compose profile alongside the media service:

```sh
docker compose -f compose.yaml -f compose.turn.yaml --profile media --profile turn up -d
```

Set a shared secret of at least 32 bytes in `WORKSPACE_RTC_TURN_SECRET` (or save it write-only in **Admin › Apps › Calls › Call relays**), mount a TLS certificate for your TURN hostname, and list your STUN/TURN/TURNS addresses in `WORKSPACE_RTC_TURN_URLS` — including `turns:<host>:443?transport=tcp` for 443-only proxies. Open UDP/TCP port `3478`, TCP port `443` (on the TURN host's IP), and the TURN relay UDP port range in the host firewall. Verify reachability from **Admin › Apps › Calls › Test TURN relays** (`rtc.turn.test`) and from the Meet lobby **Check network** panel (`rtc.network.check`).

## Health and request ids

Whatever runs the server asks it, without signing in:

| Address | Answers |
| --- | --- |
| `GET /workspace-api/health/live` | 200 while the process serves requests. A process that stops answering is restarted |
| `GET /workspace-api/health/ready` | 200 while the database answers and the server is not shutting down, otherwise 503 with the reason. Traffic goes only to a ready server |

The image's own health check asks `/health/ready`. On `SIGTERM` the server answers `/health/ready` with 503, stops taking new requests, finishes those under way, closes its modules and database, and exits with 0.

Every answer carries `x-request-id`: the one a proxy in front sent, when it is up to 128 letters, digits and `.`, `_`, `:` or `-`, or else one the server made. Capabilities see it as the request's id, so what they record can be found from the request, and every line of the log written while the request is handled carries it ([operations](operations.md#7-logs)). Prometheus reads each process at a listener of its own once `WORKSPACE_METRICS` says where ([operations](operations.md#6-metrics-for-prometheus)).

## Links to files

`https://<workspace>/d/<id>` is the link to a file, folder or project: the server answers it with the page, which opens it at its own address. iOS and Android apps that the deployment names in `WORKSPACE_APPLE_APPS` and `WORKSPACE_ANDROID_APPS` open these links themselves, once the system has read `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` from the workspace's address. A proxy in front passes `/d/` and `/.well-known/` to the server with the rest.

## Setting up PostgreSQL

Make a role and an empty database it owns:

```sql
CREATE ROLE workspace LOGIN PASSWORD '…';
CREATE DATABASE workspace OWNER workspace;
```

The server makes its tables when it first starts, and later releases add theirs the same way: each step runs once, and two servers starting at once run it once. The workspace's tables are in the schema the connection's search path gives, `public` by default; the SDK makes a schema `collaboration` of its own in the same database, so the role needs `CREATE` on the database, which the owner has.

Then start the server with:

```
WORKSPACE_DATABASE=postgres
WORKSPACE_DATABASE_URL=postgres://workspace:…@db.example.com:5432/workspace
```

An address nothing answers at, or a password that is refused, stops the server at start with the driver's reason, without repeating the address.

For development, `pnpm postgres` starts a PostgreSQL from the `embedded-postgres` package with its data in `.data/postgres`, and prints the two lines to set.

## PostgreSQL with a standby

A cluster of several machines keeps everything authoritative in one PostgreSQL, so that PostgreSQL has a standby that takes over by itself ([cluster design](../design/cluster.md#12-the-database-for-a-company)). Either of these:

- **A managed database** with high availability: Amazon RDS or Aurora Multi-AZ, Cloud SQL with high availability, Azure Database for PostgreSQL with zone-redundant high availability, PolarDB for PostgreSQL and the like. `WORKSPACE_DATABASE_URL` names the address the provider keeps pointing at the primary.
- **Patroni** on machines of one's own: three PostgreSQL machines with Patroni and an etcd of three, and HAProxy or a virtual address in front that sends connections to the primary only (Patroni's REST API answers `/primary` on the primary alone). `WORKSPACE_DATABASE_URL` names that address. A synchronous standby (`synchronous_mode: true`) loses no committed change in a failover; an asynchronous one may lose the last moments, which the leases' holders and the idempotency keys keep from being done twice.

What the workspace does while the primary fails over:

- A call waits for a primary that may write, trying a new connection with growing pauses, for `WORKSPACE_DATABASE_FAILOVER_WAIT` seconds, 60 by default, about what a managed database's failover takes ([Cloud SQL](https://docs.cloud.google.com/sql/docs/postgres/high-availability)). A standby that answers at the address before it is promoted is recognized and not written to.
- A change under way when the primary goes is not kept, and is refused with `unavailable` and `retryable`, so the page or a program sends it again; one lost while it was being committed says that whether it was kept is not known, which repeating it with the same idempotency key settles.
- A connection keeps nothing between transactions, and each is replaced after 30 minutes, so a pooler such as PgBouncer in transaction mode can sit in front. Each process keeps at most `WORKSPACE_DATABASE_POOL` connections; count them for every machine against the database's `max_connections`.

**Read replicas.** `WORKSPACE_DATABASE_REPLICA_URL` names a replica, such as one of Patroni's replicas behind HAProxy's `/replica` check or a managed read replica. Only reads that may be a little late go there: the audit's list and the models' usage reports today. Everything else reads the primary, so a person always reads what they just wrote. A replica that does not answer is left alone for 30 seconds and the primary answers meanwhile.

**Upgrading one machine at a time.** The database lets machines of two releases in a row run side by side: a step of the schema only adds while the release before still runs, and a step that removes what an earlier release reads comes a release later. A machine whose release would remove what another machine still reads does not start, and says which machine to upgrade or remove first. `ows upgrade` takes the machines in turn ([operations](operations.md#8-upgrading-a-cluster-one-machine-at-a-time)).

## Optional live routing

The normal server needs no extra file, runtime or service. For a large population with sparse subscriptions, download the trusted `ows-live` artifact of the matching release's Live delivery workflow. Extract `ows_live.wasm` to a read-only location and set `WORKSPACE_LIVE_ROUTER` to its absolute path on each API server. Restart the API. A missing or invalid file fails startup. Unset the variable and restart to return to the built-in scan. The same artifact runs on Windows, macOS and Linux. See [the build](../../engines/PLAN.md#rt1-portable-live-routing) and [measurements](../../tests/perf/chat-live.md) before choosing it.

## The bus between machines

The machines of a cluster share a bus that speaks the Redis protocol: committed events reach the live connections every machine holds, a changed setting drops every machine's cached copy, and presence is kept there ([cluster design](../design/cluster.md#4-what-the-machines-share)). One machine needs none: without `WORKSPACE_BUS` the bus stays in the process.

- For new clusters use an existing or managed **Redis** endpoint, for example `WORKSPACE_BUS=rediss://redis.example.com:6379`. Redis 7.2 is tested. Compatible Valkey 7.2 or later remains supported. Configure the same endpoint on all machines. Keep credentials in deployment secrets. Neither server ships in the workspace.
- **Cluster mode** is found by itself: give one or more of its nodes, comma-separated, such as `rediss://redis-1:7000,rediss://redis-2:7000`; the client finds the rest and uses sharded pub/sub, so each channel lives on one shard.
- The bus holds nothing authoritative and needs no backup. A server whose bus does not answer when it starts does not start. While the bus is away people go on working: what needs it, such as a new collaboration session, is refused with a retryable 503, and once it is back the machines catch up from the database.

## Backing up

`ows backup` takes the database, the originals, the collaboration content, the configuration and, in an encrypted set, the secret key, as one consistent set while the server runs, and `ows backup verify` checks a set. Restoring starts the server held until an administrator releases it, and applies again what a journal kept outside the machine (`WORKSPACE_JOURNAL`, required for an enterprise deployment) says was taken away after the backup. The steps are in [operations.md](operations.md).

The secret key, `WORKSPACE_SECRET_KEY` or the data directory's `secret.key`, is kept apart from the backups unless they are encrypted: without it the secrets kept in the database cannot be opened.

## Copying file bytes to S3

Stop the server and workers. Point `WORKSPACE_DATA` at the installation's data directory and set the destination bucket, endpoint and credentials for `WORKSPACE_STORAGE=s3`. Run `pnpm storage:move` before starting the installation on the shared store.

The command copies committed workspace objects including Drive blobs, branding, covers, import and export files, Chat media, voice, recordings and SDK files. The [area inventory](../../connectors/storage/index.ts) also applies to backups and cluster conversion. Staged uploads, independent mail stores and the external revocation journal are outside this copy. It reads each object back and compares its size and SHA-256 with the source, including files already present. A different object under the same key stops the move. Rerun the command after an interruption to verify completed copies and continue with missing ones. The command leaves the source directory intact. To return to the directory after new writes on S3, restore the database and bytes together from the same backup point. SQLite and existing PostgreSQL collaboration databases keep sheet blocks in their existing format.

## Moving from SQLite to PostgreSQL

1. Upgrade first: start the server of the release you are moving with on the SQLite data once, and stop it.
2. Make an empty PostgreSQL database, as above.
3. Run, with the server stopped:

   ```
   WORKSPACE_DATA=.data WORKSPACE_DATABASE_URL=postgres://… pnpm db:move
   ```

   It copies the workspace's tables in one transaction and counts the rows on both sides. It reads the SQLite database and changes nothing in it. A database that already holds workspace data is refused.
4. Start the server with `WORKSPACE_DATABASE=postgres`, the same `WORKSPACE_DATABASE_URL` and the same `WORKSPACE_DATA`, which keeps the uploaded bytes.

Both `db:move` and `ows cluster enable --check` inspect the local Office collaboration database. A fresh installation with empty SDK tables can move. With the pinned Univer SDK `1.7.0-insiders.20261215-2bf0b01`, a populated native store must stay on SQLite. The preflight rejects the move before copying objects. An existing PostgreSQL workspace keeps its native records during conversion to a cluster. The separately qualified native-transfer SDK build copies existing revisions, history, comments, drafts and file metadata together with the catalog. The move checks every attachment at its original key. For a cluster, Sheet blocks are written to the configured shared store and read back before the database commits. Keep the source backup until a second machine can open a known file and attachment.

To move the installation to another machine while preserving its Office data, take and verify an encrypted backup, restore the complete set on the other machine using the same release and SQLite, then check a known document, its history and an attachment before releasing the restored workspace. Keep the source and its revocation journal through verification. See [backup and restore](operations.md) for the restore hold and the [SDK transfer limits](../../platform/database/DESIGN.md#native-office-data-during-database-conversion) for the cross-engine requirements.
