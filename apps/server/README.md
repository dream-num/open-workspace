# Server installation

This package assembles the API process, CLI and browser assets for an installation with Node.js and npm. The package is built from the checkout. It uses the same modules and configuration as the source and container entry points.

**Today.** The package builder emits JavaScript for the installed API and CLI, includes the web and embedded editor pages, and pins the runtime dependencies declared by the workspace. The default command starts the API and serves the packaged page. The data directory defaults to `~/.open-workspace`. Pass `--data` and `--port` to override those defaults. Office collaboration runs in the server process on a one-machine installation. The deployment file or `WORKSPACE_EXCHANGE_UNIT_RUNTIME` can select isolated workers.

Build from the repository root with the package manager pinned in the root manifest:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @open-workspace/server run build
npm pack ./apps/server/dist
```

On the target machine, install the resulting tarball with npm and run `open-workspace start` through its installed bin. The package reads ordinary server settings, including database, authentication and worker configuration. Its other CLI commands use the same executable. Optional document cover rendering runs in the separately installed covers service, selected with `WORKSPACE_COVERS_URL`.

[Design](DESIGN.md) · [Plan](PLAN.md) · [Package issue](https://github.com/dream-num/open-workspace/issues/51)

On a fresh local installation, open the first-administrator link printed in the server terminal and confirm sign-in. It expires after ten minutes and can be used once. A session lasts thirty days and survives a restart. To sign in from a new browser, restart the local service in the foreground with `open-workspace start --login-link` and the same data settings. That link signs in to the existing installation account. The terminal, MCP and other apps can sign in using their ordinary OAuth grants after the browser session is established.

First setup listens on loopback. A database with a pending or claimed installation owner keeps requiring sign-in, including when opened by the source server or with `WORKSPACE_AUTH=local`. A pre-existing local workspace can continue in its original single-user mode. Start an OIDC deployment with its existing identity-provider settings. When a database already contains external accounts, starting the installation without those settings is refused.
