# TypeScript client: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`@open-workspace/client`, in `protocols/http-client/`. In the repository its subpaths are the sources (`./runtime` is
`src/client.ts`, `./generate` is `src/generate.ts`); the package the registry gets is `dist/`, built by `build.ts`, and
pnpm's `publishConfig` swaps the exports for it: `.` (the client typed for the release), `./runtime`, `./generate` and
the command `open-workspace-client`.

```ts
import { createWorkspaceClient } from "@open-workspace/client";

const workspace = createWorkspaceClient({ server: "https://workspace.example.com", token: () => tokens.access() });
const folder = await workspace.drive.folder.create({ name: "Plans" }, { idempotencyKey: "plans-2026" });
const files = await workspace.call("drive.file.list", {});
// A capability that runs as a task answers with its task, which `wait` follows to its end.
const ended = await workspace.wait(task.id);
```

## How it works

- **Generated from the description.** `generate(description)` reads each POST operation that has an `operationId` and
  `x-open-workspace` (protocols/http/src/describe.ts), turns its request and `200` schemas into TypeScript (JSON
  Schema's types, `enum`, `const`, `anyOf`/`oneOf`, `allOf`, `additionalProperties`, descriptions as comments, and
  `unknown` for whatever it cannot say), and writes the map `Capabilities`, the run-time table `capabilities` (query or
  command, inline or task), the tree of nested functions and `createWorkspaceClient`. The module names the version it
  was made from (`describedVersion`).
- **Calls.** `POST /workspace-api/capabilities/<id>` with the input as JSON and the token as `Authorization: Bearer`.
  JSON comes back as it is; any other answer, such as a picture, as `{ mimeType, bytes }`.
- **Keys and retries** (decision 0021, AGT-09, AGT-16). A command is sent with `Idempotency-Key`: the caller's, or one
  of its own. The same key goes with every attempt of the call. A call is sent again after no answer (a timeout, a
  network error) or a refusal marked `retryable`, at most twice by default, waiting what the refusal or `Retry-After`
  says, otherwise one second doubled each time up to 32 seconds with up to a second of jitter, as Google's APIs ask of
  their clients (exponential backoff in the Drive API's guide). A capability the table does not know is taken to be a
  command, so that it is never sent twice without a key.
- **Refusals** are `WorkspaceApiError`: the server's `code`, `message`, `detail`, `hint`, `retryable` and
  `retryAfter`, with the HTTP status and the key. A command that got no answer after its last attempt is `unavailable`,
  says its result is unknown, and names the key to send again with (AGF-019).
- **Published per release** ([decision 0047](../../docs/decisions/0047-description-and-client-published-per-release.md)).
  `scripts/describe.mjs` writes the release's description; `build.ts` generates `index.ts` from it in a folder of its
  own, compiles it with the client to JavaScript with declarations, and `pnpm pack` makes the tarball the release
  workflow attaches. Neither the description nor the generated module is committed.

## Open

- The package's license and the npm scope: the repository names no license yet, so the package names none; the owner
  chooses both before it is published.
- Paging helpers (`for await` over a list's pages) once capabilities answer in pages with a cursor.
