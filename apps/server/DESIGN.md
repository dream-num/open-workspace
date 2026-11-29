# Installing one server

The build starts with the repository's registered API and command-line entry points. It compiles their production imports, resolves workspace package exports to relative JavaScript paths, and records the reached third-party packages as npm dependencies. It copies the production web build, including embedded entry points, workflow schema and MCP skills beside the runtime. The installed process starts from these package paths regardless of its working directory.

The launcher provides defaults to the existing configuration service. The service selects SQLite, opens the chosen data directory and creates its normal secret key. Explicit environment and deployment settings continue to apply. An installation contains the source package version and its matching browser assets.

The official headless factory has a type-only dependency on the optional cover renderer. A consuming npm application does not inherit the workspace’s pnpm override. The tarball therefore bundles the pinned factory code and its Markdown facade together, preserving their original release metadata, applies that same single dependency removal to its staged manifest, and resolves its remaining SDK dependencies through npm.

## The first start (FR1)

`open-workspace start` asks the installer's choices on a data directory it has not set up, or takes them from `--features`, `--yes` and `--answers FILE`, then starts the server with accounts of the workspace's own on the loopback address and the modules of the chosen features, and prints the set-up link ([apps/cli/DESIGN.md](../cli/DESIGN.md), "The installer's choices"). The installation console of N0, a link that signed in a local administrator without an account, is what `WORKSPACE_AUTH=local` with `--login-link` still starts.

## Acceptance

- Build a tarball from a source archive, then install it into a fresh prefix using Node 24 and npm. Run from an unrelated directory. Request the page, its referenced scripts and the readiness endpoint. Restart with the same data directory and verify stored application data and its secret key.
- Run the same installed program with a PostgreSQL configuration and verify normal Drive persistence over HTTP.
- Exercise a one-use first-administrator link, including the second attempt and a restarted process. Check generated service definitions with isolated deployment paths and a service-manager fixture. CL-13 additionally needs N1 and N2.

## Native installation and HTTPS (BP1, proposed)

The [native installation requirements](../../docs/requirements-native-installation.md) describe the target. The npm server, its install checks and the existing systemd and launchd service definitions supply the common application payload. Each native package stages this payload with its matching Node runtime, installs a platform-native service, and leaves its data directory outside the versioned application files. Each target needs a clean install and a retained-data upgrade drill. The build must check the actual OS/architecture support of any bundled media worker before advertising it.

The operator chooses either an existing HTTPS front end, a public certificate obtained by DNS validation, or explicitly enrolling local devices. For the public certificate, use a staging authority for qualification and limit DNS credentials to the verification record. Rotate the key and chain together and verify the new listener before retiring the previous pair. The existing gateway accepts the two certificate file settings documented in [the installation guide](../../docs/guides/installation.md). [ACME DNS validation](https://www.rfc-editor.org/rfc/rfc8555#section-8.4)

For local enrollment, keep issuing keys on the installation. Serve only public certificate material to the phone. Show the certificate fingerprint through the trusted installer so that the operator can verify it on the device. Explicit server names and individual IP addresses bound issuance; qualify how each OS and browser enforces the restriction, including its treatment of trust anchors. Leave local trust unavailable on a platform where that boundary cannot be guaranteed. The cluster's inter-node credentials have a separate purpose and lifecycle. [X.509 name constraints](https://www.rfc-editor.org/rfc/rfc5280#section-4.2.1.10)

The first-run page can read the browser's own secure-context verdict locally. This also covers a loopback installation behind HTTP or a page embedded by another origin. This observation needs no server capability, permission request or device enumeration. A secure page still follows the browser's ordinary device permission flow when someone starts a call. [Secure Contexts](https://www.w3.org/TR/secure-contexts/) and [Media Capture and Streams](https://www.w3.org/TR/mediacapture-streams/)

### Private LAN firewall rules

A deployment administrator may run a separate firewall monitor on a Linux host already managed by firewalld. It identifies the local interface and bounded IPv4 subnet from the enrolled HTTPS address. Its TCP rule requires a live readiness response over TLS under the installation's public root. The optional local media process must answer its signed control call using the enrolled identity. Only the UDP port or range the media engine actually reports is eligible. The media control port, ordinary HTTP backend and remote media services have no local firewall rule.

The monitor owns temporary runtime rules on the interface's existing exclusive, non-default zone. It checks for other interfaces and source bindings each time it reconciles. An ambiguous zone cannot receive rules. It withdraws its rules when an endpoint becomes unavailable, its interface changes, or the monitor stops. Native firewalld timeouts cover an abrupt process exit. Existing zones, permanent configuration and operator rules keep their own lifecycle. NIT-03 qualifies this on a disposable host.

The installed monitor selects the host's active firewall. An operator may name the backend explicitly when several tools are present. UFW uses timed matches appended after the operator's rules in its active input chain, without persisting changes to UFW's files. Windows Firewall uses exact inbound rule identities, the adapter and private/domain profiles, with independent expiration registered before admission. On macOS, PF uses a distinct runtime child of an operator-selected filtering anchor. It never loads a main ruleset on the operator's behalf. Each backend withdraws the old selection before admitting a changed endpoint and keeps unrelated rules.
