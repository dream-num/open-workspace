# Cover service

The optional service renders the first page of an Office snapshot with Chromium. The workspace uses its own authenticated HTTP and MCP routes and sends just the snapshot to the configured service. A deployment can use any service implementing the protocol below.

## Run beside the workspace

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
| `POST /cover/{unit}` with a JSON snapshot | 200 with PNG bytes and an optional `x-cover-crop` header containing left, top, width and height |
| Unrenderable snapshot | 422 |
| Queue full | 429 with `Retry-After: 1` |
| Temporary renderer failure | 503 |

The units are sheet, doc, slide, board and base. The deployment URL may end in a path prefix. The service accepts up to 64 MiB of JSON, handles one render at a time and permits one waiting render. The browser closes after 90 idle seconds. The main workspace always serves the file-kind icon while a saved file has no picture.
