# Installing one server

The build starts with the repository's registered API and command-line entry points. It compiles their production imports, resolves workspace package exports to relative JavaScript paths, and records the reached third-party packages as npm dependencies. It copies the production web build, including embedded entry points, workflow schema and MCP skills beside the runtime. The installed process starts from these package paths regardless of its working directory.

The launcher provides defaults to the existing configuration service. The service selects SQLite, opens the chosen data directory and creates its normal secret key. Explicit environment and deployment settings continue to apply. An installation contains the source package version and its matching browser assets.

The official headless factory has a type-only dependency on the optional cover renderer. A consuming npm application does not inherit the workspace’s pnpm override. The tarball therefore bundles the pinned factory code and its Markdown facade together, preserving their original release metadata, applies that same single dependency removal to its staged manifest, and resolves its remaining SDK dependencies through npm.

## Acceptance

- Build a tarball from a source archive, then install it into a fresh prefix using Node 22 and npm. Run from an unrelated directory. Request the page, its referenced scripts and the readiness endpoint. Restart with the same data directory and verify stored application data and its secret key.
- Run the same installed program with a PostgreSQL configuration and verify normal Drive persistence over HTTP.
- Exercise a one-use first-administrator link, including the second attempt and a restarted process. Check generated service definitions with isolated deployment paths and a service-manager fixture. CL-13 additionally needs N1 and N2.
