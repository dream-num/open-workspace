# Open Workspace TypeScript client

A program calls workspace capabilities by their documented IDs. The release client covers the capabilities of the account-enabled server built from the release's installed modules. Its input and result types come from the same OpenAPI document included in the package. The client uses the Fetch API and accepts a base URL and request headers.

```ts
import { createWorkspaceClient } from "@open-workspace/client";

const workspace = createWorkspaceClient({
  baseUrl: "https://workspace.example",
  headers: { Authorization: `Bearer ${accessToken}` },
});
const folder = await workspace.call("drive.folder.create", { name: "Plans" }, { idempotencyKey: "create-plans-1" });
const first = await workspace.call("drive.admin.file.search", { query: "Plans", limit: 25 });
if (first.length === 25) {
  const next = await workspace.call("drive.admin.file.search", { query: "Plans", limit: 25, after: first[first.length - 1].id });
}
```

Repeat a command with the same input and idempotency key to obtain its saved result. Lists have operation-specific cursor fields, as described in their generated types and OpenAPI examples. PNG responses return a Blob. HTTP failures throw a `WorkspaceApiError` with the HTTP status, the workspace error code when supplied, and the original `Retry-After` header.

From the repository root, `pnpm build:client` generates the client and `pnpm test:client` compiles and runs a standalone consumer of its packed tarball against SQLite and PostgreSQL. To build for a particular deployment, pass its exported OpenAPI JSON file to `pnpm build:client path/to/openapi.json`. The package includes the exact document used for generation at `@open-workspace/client/openapi.json`.

Publishing a GitHub release runs `.github/workflows/release.yml`: it builds the client from the release's source, runs the same acceptance, attaches `openapi.json` and the packed client to the release, and publishes `@open-workspace/client` to the public registry when the repository has the secret `NPM_TOKEN` of an account that may publish to the `@open-workspace` scope. Raise `version` in `package.json` before a release: the registry refuses a version twice. See [design](DESIGN.md) and [plan](PLAN.md).
