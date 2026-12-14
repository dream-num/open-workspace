# Server installation

This package assembles the API process, CLI and browser assets for an installation with Node.js and npm. The package is built from the checkout. It uses the same modules and configuration as the source and container entry points.

**Today.** For a local network, the installed command prepares and renews a private IPv4 certificate, exports its public enrollment files, and starts a single server with [LAN HTTPS](../../docs/guides/installation.md#https-on-a-private-ipv4-address). The local Debian, RPM, macOS and Windows packages include Node 24. They install a dedicated service through systemd, launchd or Windows Service Control Manager. FR1: by default the first `ows start` installs every built feature into `~/.open-workspace` with no interactive prompt, or takes `--features`, `--without`, `--answers FILE` or `--interactive` (to choose in the terminal), then starts with accounts of the workspace's own on the loopback address and the chosen features' modules and prints the set-up link ([apps/cli](../cli/DESIGN.md)); `WORKSPACE_AUTH=local` keeps the installation console below. The package builder emits JavaScript for the installed API and CLI, includes the web and embedded editor pages, and pins the runtime dependencies declared by the workspace. The default command starts the API and serves the packaged page. The data directory defaults to `~/.open-workspace`. Pass `--data` and `--port` to override those defaults. Office collaboration runs in the server process on a one-machine installation. The deployment file or `WORKSPACE_EXCHANGE_UNIT_RUNTIME` can select isolated workers. Private media and recorder packages can enroll alongside the workspace. The media package can also run on a separate host. A host administrator may use `firewall show` and `firewall watch` to inspect verified local endpoints and maintain scoped rules in firewalld, UFW, PF or Windows Firewall; see [LAN firewall operation](../../docs/guides/installation.md#allow-lan-traffic-through-linux-firewalld).

When the owner publishes a GitHub release, the [installation workflow](../../.github/workflows/server-install.yml) tests the server tarball against SQLite and PostgreSQL, including upgrades and recovery. After both pass, it attaches that tarball to the release. Download the `open-workspace-server-<version>.tgz` asset and install it on a machine with Node 24 and npm:

```sh
npm install --global ./open-workspace-server-*.tgz
ows start
```

With company sign-in, name the first administrator on the server machine with `ows admin first ada@example.com --data ./workspace-data`. Use the same deployment settings and data directory when starting the server. The verified address can claim the role once. See [accounts](../../docs/guides/accounts.md).

To build from source, use the package manager pinned in the root manifest:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @universpace/ows run build
npm pack ./apps/server/dist
```

When testing a tarball built with Univer Insiders, set `NPM_CONFIG_USERCONFIG` to the accompanying `sdk.npmrc` from the installation workflow, or add the following entries to a temporary npm user config. Public SDK builds use the default npm registry.

```ini
@univerjs:registry=https://insider-npm-registry.univer.work/
@univerjs-pro:registry=https://insider-npm-registry.univer.work/
@univer-cli:registry=https://insider-npm-registry.univer.work/
```

On the target machine, install the resulting tarball with npm and run `ows start` through its installed bin. The package reads ordinary server settings, including database, authentication and worker configuration. Its other CLI commands use the same executable. Optional document cover rendering runs in the separately installed covers service, selected with `WORKSPACE_COVERS_URL`.

Chat works out of the box on macOS, Windows and Linux using the built-in stateless workspace database backend (SQLite or PostgreSQL). Optionally, on Linux x64 or ARM64, run `ows add chat --data ./workspace-data` and restart the server to replace built-in Chat with [Tuwunel v2.0.0](https://github.com/matrix-construct/tuwunel/releases/tag/v2.0.0-assets), the Apache-2.0 Matrix homeserver already used by the [private Chat profile](../../compose.chat.yaml). The installer checks the upstream archive (43.1 MB on x64, 42.3 MB on ARM64) before unpacking or running it. Supply that file with `--archive FILE.zst` for an offline installation. The host needs Node 24, `setpriv` from its Linux util-linux package and the libraries used by the upstream Linux build. The homeserver uses the configured `SSL_CERT_FILE` and `SSL_CERT_DIR` or the system CA store. On a minimal Linux image without that store, it uses the running Node process’s trusted certificates. Other platforms can connect a separate private homeserver in Admin › Apps › Chat.

If there is more than one organization, pass `--organization ID`. Use a different port for each server (`--port PORT`, default 6167). Each organization has its own node, local-only listener, login key and database. Public registration and federation are disabled. Only the executable is shared. An existing external Chat connection is preserved. Repeat the same command to reuse an installation. Remove its node in Admin › Cluster to stop serving that organization. To restore it, enroll it again on its original port. Include each organization's Chat directory in the same stopped backup as the workspace database, data directory and master key.

On a single machine, install the optional recorder from the matching private package with `ows add recorder --package ./open-workspace-recorder-service-0.1.0.tgz --data ./workspace-data`, then restart the workspace. The recorder listens on loopback, defaults to port 3040 and uses its own role and signing secret. Pass `--port` when first installing it to use another port. The API and recorder need separate ports. If the API port changes to the recorder’s port, the workspace starts with recording unavailable. Removing its node in Admin › Cluster stops the supervised recorder. An explicitly configured external recorder takes precedence. The [recorder guide](../../services/recorder/README.md) covers the FFmpeg tools needed to capture tracks.

To carry calls on the same host, run `ows add media --package ./open-workspace-media-service-0.1.0.tgz --worker /path/to/mediasoup-worker --data ./workspace-data` and restart. Supply the [standalone media package](../../services/media/README.md) and its matching worker for the host. The control port defaults to 3030 on loopback. Set `WORKSPACE_RTC_ANNOUNCED_ADDRESS` to the address participants can reach and allow the configured media ports. The supervised media service also accepts `WORKSPACE_RTC_SINGLE_ROUTER_RECEIVERS` to select when a room starts distributing listeners across local media workers. The workspace manages the local signing keys. Removing the media node stops it independently of the recorder.

For private text generation and embeddings, use the [local model package](../../services/llm/README.md#install-beside-the-workspace). The host command installs the selected offline weights under a dedicated model identity. A deployment administrator then connects it in **Admin › Apps › AI models**.

For private English transcription, prepare the [speech package and offline assets](../../services/speech/README.md#install-beside-the-workspace). Run `ows add speech --package ./open-workspace-speech-service-0.1.0.tgz --assets ./speech-assets --data ./workspace-data`, then restart. In Admin, add a private OpenAI-compatible connection at `http://127.0.0.1:3050/v1`. Its key is in `workspace-data/services/speech/provider.key`, readable only by the service account on POSIX. Choose which transcription uses may call it. Removing the speech node stops transcription independently of media and recording.


[Design](DESIGN.md) · [Plan](PLAN.md) · [Package issue](https://github.com/dream-num/open-workspace/issues/51)

## A cluster

On the first machine, started with PostgreSQL and an S3-compatible store, `ows init --url https://work.example.com --address 10.0.0.1:3011` makes it the cluster's first machine and writes its node file under the data directory (`cluster/node.json`, readable by its user alone). `ows token create --roles worker` prints a token once; Admin › Account › Cluster makes them too. On the next machine, `ows join https://work.example.com --token owj_… --roles worker --address 10.0.0.2:3011` checks the cluster's authority against the token, keeps the certificate and the settings its roles were given, and `ows start` or `service install` runs it with them. `status`, `leave`, `node remove <id>`, `token list` and `token revoke <id>` complete them ([docs/design/cluster.md](../../docs/design/cluster.md), section 8). A machine that ran alone becomes the first instead with `ows cluster enable --database postgres://… --objects s3://[key:secret@]bucket[/prefix][?endpoint=…] --bus redis://… [--check]`, run with its server stopped: its SQLite data, its files and its settings move to those stores, and its node file makes it the cluster's first; asked in Admin or over HTTP (`workspace.cluster.enable`), the running server does the same as it next starts. The cluster's machines talk to each other on the port of `--address`, which a firewall opens between them only.

A machine runs the roles it joined for in one process, or each in its own: `ows start --roles api,collab --port 3010` and `ows start --roles worker` (or `WORKSPACE_ROLES`). Stopped with SIGTERM, a process turns not ready, lets what it is doing finish for `WORKSPACE_DRAIN_SECONDS` (30 by default) and gives back the tasks it still holds. The way in is a machine joined for `gateway` and started with `ows start --roles gateway --port 443`, with `WORKSPACE_GATEWAY_TLS_CERT` and `WORKSPACE_GATEWAY_TLS_KEY`; it reads the roster every 2 seconds, so a machine that joins or leaves needs no configuration. A company with its own load balancer prints one from the roster on a machine of the cluster: `ows lb nginx` or `lb haproxy`, and with `--out FILE --watch --reload "systemctl reload nginx"` keeps it current.

For a separate WebSocket pool, join a trusted machine with `--roles live`. It uses this same installation and the cluster stores. Keep the API pool available for HTTP and for live fallback. See [role selection](../../docs/design/cluster.md#3-roles).

## The local mail test

`ows add mail --test [--data DIRECTORY]` sets up mail on this machine for the demonstration domain `openworkspace.test`, with `alice@openworkspace.test` and `bob@openworkspace.test` ([modules/mail](../../modules/mail/README.md), E1). It initializes Open Workspace's native Apache-2.0 Rust mail engine (`open-workspace-mail`, [decision 0105](../../docs/decisions/0105-native-rust-mail-engine.md)) under the data directory with SQLite, makes it listen on the loopback address only and refuse mail to any other domain, and has Alice write to Bob to show it works. The next `ows start` runs it beside the server, and Admin › Apps › Mail shows it. Run again, it keeps the accounts, the mail and the secrets already there.

## Local Debian package

Build on a Linux x64 or ARM64 host with Debian's `dpkg-deb`, the official Node 24 distribution and the server tarball. The builder resolves production dependencies for that architecture. The target machine needs systemd and the system libraries declared by the package. Installation uses the bundled runtime and works offline.

```sh
node apps/server/native/debian/build.mjs --tarball /path/to/open-workspace-server-0.1.0.tgz --output ./packages
sudo apt install ./packages/open-workspace-server_0.1.0-1_arm64.deb
sudo journalctl -u open-workspace.service
```

Choose the package built for the target architecture. The service runs as `ows` and listens on loopback by default. Claim the one-use setup link from its journal. The ordinary `ows` command talks to that installation. Operators keep their settings in `/etc/open-workspace/server.env` and workspace data in `/var/lib/open-workspace`. Root and the service account can read the settings. Install the next local package with the package manager. Activation checks the new service's process and readiness. A failed readiness check restores the prior release. An operator-modified unit is left in place and its replacement is refused. Removal stops the service and preserves its account and workspace. Debian purge may remove its configuration file.

## Local RPM package

On the target x64 or ARM64 Linux architecture, install the RPM build tools and use the official Node 24 distribution. Build the application tarball as above, then build the RPM. For example, on ARM64:

```sh
node apps/server/native/rpm/build.mjs --tarball /path/to/open-workspace-server-0.1.0.tgz --output ./packages
sudo dnf install ./packages/open-workspace-server-0.1.0-1.aarch64.rpm
sudo journalctl -u open-workspace.service
```

RPM uses the same `ows` account, service, configuration directory and data directory as Debian. Both package managers check for a foreign systemd unit before unpacking the application or changing directory ownership. A new install creates the private configuration when it is absent. RPM removal keeps it for the next install. To upgrade, install the next local RPM with `dnf`. If service activation fails, the package script reports the failure and restores the previous running release. RPM can still record the new package version. Install the known good RPM to bring the package database and service back into agreement. Locally built packages are unsigned.

## Local macOS package

Build the package on a Mac of the target architecture with the official Node 24 distribution. The build uses Apple's `pkgbuild`. Install the local package with Installer. The following commands use the ARM64 package:

```sh
node apps/server/native/macos/build.mjs --tarball ./open-workspace-server-0.1.0.tgz --output ./packages
sudo installer -pkg ./packages/open-workspace-server-0.1.0-1-arm64.pkg -target /
sudo launchctl print system/org.open-workspace.server
```

The `_openworkspace` account runs the daemon. Its private setup log, `service.log`, is under `/Library/Application Support/Open Workspace Server` beside `Data` and `server.env`. An operator can set ordinary deployment settings in that file. Install the next package to upgrade. Failed activation restores the prior healthy release. A local installation can be removed with `sudo ows service remove`. It keeps the data, settings and service account for a subsequent installation.

The unsigned package passed the [native installation test on macOS 15.8.2 ARM64](https://github.com/dream-num/open-workspace/actions/runs/46143419218/job/140974846131). Signing and notarization for distribution are separate release work.

## Local Windows installer

On an x64 Windows builder with the official Node 24 distribution and WiX Toolset 3.14, build the application tarball, then build the local MSI. A package revision is between 1 and 99. Install it from an elevated PowerShell window:

```powershell
node apps/server/native/windows/build.mjs --tarball .\open-workspace-server-0.1.0.tgz --output .\packages
msiexec /i .\packages\open-workspace-server-0.1.0-1-x64.msi
Get-Service OpenWorkspace
Get-Content "$env:ProgramData\Open Workspace Server\Logs\OpenWorkspaceService.out.log" -Tail 12
```

Claim the one-use setup link from the protected service log. The operator command is `%ProgramFiles%\Open Workspace Server\openworkspace.cmd`. Control the service through Windows Services. The service runs as the virtual account `NT SERVICE\OpenWorkspace`. Store deployment options in `%ProgramData%\Open Workspace Server\server.env`, beside the private `Data` and `Logs` directories. Keep the settings and the log accessible only to the service and system administrators.

The npm CLI also accepts `ows service install --msi FILE.msi` from an elevated terminal. To upgrade, install the next MSI or run `ows upgrade --msi FILE.msi` from the installed command. Windows Installer owns the operation and reports whether a reboot is needed. Each application release has its own Node executable and native service wrapper. The installer waits for the workspace API from the process registered for that release. Failed activation restores the previous release and its running or stopped state. Repair and upgrade also preserve the existing service startup mode. After a successful MSI transaction, the installer keeps the active and immediately preceding releases, and removes older recognized package releases. Remove the MSI through Installed apps or `msiexec /x FILE.msi`. A subsequent installation uses the same service account, data and settings.

The builder checks the [WinSW 2.14.0 release](https://github.com/winsw/winsw/releases/tag/v2.14.0) by SHA-256. Its 788,992-byte MIT-licensed wrapper uses .NET Framework 4.6.2 or later, included in Windows Server 2025. The installer carries Node and its target dependencies so the target can install offline. The unsigned MSI is for local qualification.

## Service installation and updates

The package installation check runs `ows start` on Windows Server 2025 x64 with Node 24. It claims the first administrator, reads an Office document and retains the Drive folder, sign-in and secret key across restarts. The separate native MSI exercises service registration and upgrades against [the native installer requirements](../../docs/requirements-native-installation.md).

Use an account with permission to install a boot service. The Linux command writes a systemd system unit. The macOS command writes a system LaunchDaemon. Both run the server as the selected operating-system account. With sudo, the default account is the invoking user. A staged copy survives eviction of the npx cache.

```sh
sudo ows service install --user workspace --data /srv/workspace --env-file /etc/workspace/production.env
sudo ows upgrade
```

Give that account access to the data directory and any environment file. The file can supply ordinary deployment settings such as the PostgreSQL connection. An upgrade installs the selected registry’s latest distribution into a new release directory, switches the service and restarts it. The previous release stays available if the restart fails.

Run `ows license set --data DIRECTORY --file FILE` as the service account (accepting Univer's `.zip` archive with `license.txt` and `licenseKey.txt`, or a `.json` file with `license` and `licenseKey`), or pipe the JSON through standard input. The command saves the pair in a private file, then the server loads it when it restarts. Explicit deployment license environment variables take precedence.

Service activation checks the service manager’s live process ID, the staged release recorded by that process, and the workspace readiness endpoint on the configured port. A candidate that exits before readiness triggers restoration and rechecking of the previous release. An interrupted installer releases its operating-system lock when the process exits.

On a fresh installation, open the set-up link printed in the server terminal (`Set up the workspace: http://localhost:3010/#/setup/…`). It works once within 24 hours, and each start prints a new one until the administrator is made; the pages make the administrator's account, with a passkey or a password, and go through the steps of the installed features. From then on people sign in with their accounts, from any browser; `ows setup <link>` does the same from a terminal. With `WORKSPACE_AUTH=local` the server keeps N0's installation console instead: a link that signs in a local administrator for thirty days, and `ows start --login-link` for a new browser.

First setup listens on loopback. With `WORKSPACE_AUTH=local`, a database with a pending or claimed installation owner keeps requiring sign-in, including when opened by the source server. A pre-existing local workspace can continue in its original single-user mode. Start an OIDC deployment with its existing identity-provider settings. When a database already contains external accounts, starting the installation without those settings is refused.


### Qualify a private native build

In a private repository, manually run **Install the npm server** on the intended commit with **retain_native** selected. The four installation jobs share one source tarball. Each installs its package on a disposable machine and checks an HTTPS request using the public certificate from that installation, without changing system trust. The RPM drill boots the checksum-pinned Fedora 44 cloud image with systemd and enforcing SELinux. QEMU and cloud-image-utils are needed only on that qualification host. After a successful native job its installed package is available as a private workflow artifact for two days. The workflow run records the source commit. Compare the SHA-256 of each downloaded package with its native installation log before using it.
