# Covers service

The optional service that draws file covers: Univer's render page in a headless Chromium, apart from the workspace, reached by its address ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md), package T5). The workspace's own install carries no browser; without this service, files show a plain page where their cover would be.

| | |
| --- | --- |
| Work packages | T5, in the [roadmap](../../docs/roadmap.md) |
| Used by | `modules/office/server/covers`, which asks it for each cover (`covers.serviceUrl`, `WORKSPACE_COVERS_SERVICE_URL`) |
| Today | `src/server.ts` answers `GET /health` and `POST /covers/:unit` with a PNG of the first page, one cover at a time, refusing with 503 and `Retry-After` past 32 waiting; `src/renderer.ts` frames each kind of file as its cover. Its own package.json, lockfile and image (`Dockerfile`), outside the workspace's install. The end-to-end tests start it themselves. |

## Running it

From this folder, once the workspace has built its render page (`pnpm build:render` at the root makes `dist-render`):

```sh
pnpm install
COVERS_RENDER_PAGE=../../dist-render pnpm start
```

Then start the workspace with `WORKSPACE_COVERS_SERVICE_URL=http://127.0.0.1:3020`. With Docker, `docker compose --profile covers up -d` at the root builds and starts it beside the workspace.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `3020`, `127.0.0.1` | Where it listens |
| `COVERS_RENDER_PAGE` | `../../dist-render` | The workspace's built render page |
| `COVERS_TOKEN` | none | A bearer token every request but `/health` must show; the workspace sends its `WORKSPACE_COVERS_SERVICE_TOKEN` |
| `UNIVER_RENDER_BROWSER` | found by the render runtime | The Chrome, Chromium or Edge to run |

The workspace hands over its browser license with each cover (`Univer-License`), the one every browser of the workspace receives with its page.

`pnpm check` type-checks it and `pnpm test` runs its tests.
