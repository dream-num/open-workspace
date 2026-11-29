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
| Add optional services | The recorder builds as a private npm tarball. On a single machine, `add recorder --package FILE.tgz` installs that release and enrolls just the recorder role. Starting the workspace supervises its loopback recorder. The private media package opens and closes a room on its native worker. A one-machine installation enrolls it with `add media --package FILE.tgz --worker FILE`. Speech installs with a private package and offline model. A separate, host-specific model package serves the chosen local GGUF weights for text and embeddings through an administrator-selected private connection. On Linux, Chat installs the pinned Tuwunel executable and admits one independent homeserver per organization. `add mail --test` (E1) fetches Stalwart's pinned release, checked by its checksum, and runs it on the loopback address beside the server. |
| Join a cluster | N2: `init`, `token`, `join`, `leave`, `node remove` and `status` from this package's command (`apps/api/src/cluster-cli.ts`, compiled into the package). |
| Enable a cluster | N2: `open-workspace cluster enable --database postgres://… --objects s3://… --bus redis://…` (`apps/api/src/enable.ts`), with the server stopped, moves the SQLite data, the files and the settings to the shared stores and makes the machine the cluster's first; the capability `workspace.cluster.enable` asks the running server to do it as it next starts (`apps/api/src/enable.test.ts`). The CL-13 test converts a cataloged, unopened sheet with its editor grant. Two people then write through different nodes and both edits survive shutdown of the first. With the released SDK, an edited sheet stops conversion and stays editable on the original machine. The private transfer build also qualifies a populated sheet with a saved block, a later edit and a binary attachment downloaded by the second node from SeaweedFS after moving to PostgreSQL. Live broadcasts between collaboration nodes need the multi-node license tracked in [#426](https://github.com/dream-num/open-workspace/issues/426). |

Track tested steps and release decisions in [#51](https://github.com/dream-num/open-workspace/issues/51).

The private one-machine installer checks the speech wrapper, platform-specific native addon and selected English model before admitting a speech-only node. The operator can select the resulting private connection in Admin.

### BP1 local HTTPS

- [x] Prepare one private IPv4 identity, renew its server certificate under the enrolled authority, and expose the accounts server on that address over HTTPS. See the [installation guide](../../docs/guides/installation.md#https-on-a-private-ipv4-address).
- [x] Export a public desktop enrollment certificate or Apple profile and test renewal and removal with Windows Chrome and the Ubuntu and Fedora system clients.
- [x] Let the host administrator lease HTTPS and local media UDP firewall rules for an enrolled private LAN through Linux firewalld. The native drill exercises revocation and operator policy preservation.
- [x] Qualify attended macOS enrollment, online leaf renewal and withdrawal of system trust in fresh desktop Chrome sessions.
- [ ] Qualify phone enrollment and DNS-based renewal on the supported targets.

An operator can transfer one public certificate or profile through a QR code on the enrolled private IPv4 address. The transfer checks the public issuer, shows the operator the root fingerprint and ends after one download. Device trust remains an operating-system approval.

A private Linux x64 image rehearsal uses the Verify workflow's `private_image` input. It retains the image archive and its source, image configuration digest and checksums for two days, then loads the archive on a fresh host with registry access disabled for the container and checks its Drive data after replacement.
