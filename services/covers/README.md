# Cover service

The optional service renders the first page of an Office snapshot or PDF file with headless Chromium. The workspace uses its own authenticated HTTP and MCP routes, persists rendered covers in `BLOB_STORAGE`, and sends only the snapshot or PDF bytes to this service. A deployment can use any service implementing the protocol below.

## Bare-metal setup (no Docker required)

`pnpm start` and `pnpm dev` automatically manage `services/covers` on loopback when `WORKSPACE_COVERS_URL` is unset (skip with `--no-covers`, `--minimal`, or `WORKSPACE_LOCAL_COMPANIONS=off`). It reuses an installed Chrome/Chromium/Edge binary when present, or downloads a self-contained `chrome-headless-shell` into `.data/render-browser` in the background without blocking startup.

Use `pnpm covers` at any time to check or set up covers manually:

```sh
pnpm covers            # install service deps, build dist-render if missing, reuse Chrome or download chrome-headless-shell
pnpm covers status     # report render page, service deps, and browser readiness
pnpm covers --download # force downloading chrome-headless-shell into .data/render-browser
```

Set `UNIVER_RENDER_BROWSER` to pin a specific Chromium binary, or `UNIVER_RENDER_BROWSER_DOWNLOAD_BASE_URL` to use an internal mirror.

## Run with Docker Compose

From the repository root, set `POSTGRES_PASSWORD` as usual. Then run:

```sh
WORKSPACE_COVERS_URL=http://covers:3020 docker compose --profile covers up --build -d
```

The default compose profile starts the workspace and PostgreSQL. The covers profile adds a private renderer on an internal network. It cannot reach external image URLs there. No host port is published. The image runs as the node user and contains the render page, Chromium and fonts.

For development, build the page in the main checkout and install the service's separate lockfile:

```sh
pnpm build:render
(cd services/covers && pnpm install --ignore-workspace --frozen-lockfile && pnpm start)
```

Start the workspace in another terminal with `WORKSPACE_COVERS_URL=http://127.0.0.1:3020 pnpm serve`. The service defaults to loopback. `UNIVER_RENDER_BROWSER` selects a local Chrome or Chromium executable. `WORKSPACE_RENDER_PAGE` selects a built page directory and `VITE_UNIVER_LICENSE` selects a browser license.

## Protocol

| Request | Response |
| --- | --- |
| `GET /health/ready` | 200 with `{"ready":true}`, or 503 with `{"ready":false,"reason":"browser"}` or `"page"` |
| `GET /health/live` | 200 when the service is listening, including when only native Form covers are available |
| `POST /cover/{unit}` with a JSON snapshot | 200 with PNG bytes and an optional `x-cover-crop` header containing left, top, width and height |
| `POST /cover/pdf` with `application/pdf` bytes | 200 with crisp 960px page-1 image (`image/webp` when `Accept` prefers WebP, else `image/png`) rendered offline via `pdfjs-dist` inside headless Chromium |
| Unrenderable snapshot or PDF | 422 |
| Queue full | 429 with `Retry-After: 1` |
| Temporary renderer failure | 503 |

The units are sheet, doc, slide, board and base. The deployment URL may end in a path prefix. The service accepts up to 64 MiB of JSON, handles one render at a time and permits one waiting render. The browser closes after 90 idle seconds. The main workspace always serves the file-kind icon while a saved file has no picture.

The private `POST /cover/site` accepts `{ files: [{ path, type, content }] }` with base64 contents. It captures the saved `index.html` at 960 × 720 as WebP using the same browser as PDF covers. Each Site uses a fresh context with scripts disabled and network access restricted to the supplied assets.

The internal `POST /cover/form` endpoint draws a 960 × 720 WebP from a saved form title, theme and up to two question labels using native Canvas. It runs independently of Chromium and the Office render page.
