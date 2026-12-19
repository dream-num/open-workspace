# Cover service

The optional service draws file covers and prints Office snapshots to PDF with headless Chromium. The workspace uses its own authenticated HTTP and MCP routes, persists rendered covers in `BLOB_STORAGE`, and sends only the snapshot, PDF or picture bytes to this service. A deployment can use any service implementing the protocol below.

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
(cd services/covers && pnpm install --frozen-lockfile && pnpm start)
```

Start the workspace in another terminal with `WORKSPACE_COVERS_URL=http://127.0.0.1:3020 pnpm serve`. The service defaults to loopback. `UNIVER_RENDER_BROWSER` selects a local Chrome or Chromium executable. `WORKSPACE_RENDER_PAGE` selects a built page directory and `VITE_UNIVER_LICENSE` selects a browser license.

## Protocol

| Request | Response |
| --- | --- |
| `GET /health/ready` | 200 with `{"ready":true}`, or 503 with `{"ready":false,"reason":"browser"}` or `"page"` |
| `GET /health/live` | 200 when the service is listening, including when only native Form covers are available |
| `POST /cover/{unit}` with a JSON snapshot | 200 with PNG bytes and an optional `x-cover-crop` header containing left, top, width and height |
| `POST /cover/pdf` with `application/pdf` bytes | 200 with crisp 960px page-1 image (`image/webp` when `Accept` prefers WebP, else `image/png`) rendered offline via `pdfjs-dist` inside headless Chromium |
| `POST /print/{unit}` with a JSON snapshot of a sheet, doc, slide or board | 200 with all printed pages as `application/pdf` from Univer's native print runtime |
| Unrenderable snapshot or PDF | 422 |
| Queue full | 429 with `Retry-After: 1` |
| Temporary renderer failure | 503 |

The units are sheet, doc, slide, board and base. The deployment URL may end in a path prefix. The service accepts up to 64 MiB of JSON, handles one render at a time and permits one waiting render. The browser closes after 90 idle seconds. The main workspace always serves the file-kind icon while a saved file has no picture.

PDF printing shares the browser queue with covers. It allows 60 seconds for the print operation and accepts a result of up to 1,000 pages and 50 MiB. Install the fonts needed for the document languages on the renderer. Upgrade the service and rebuild the render page together. Older services without the print route can still draw covers.

The private `POST /cover/site` accepts `{ files: [{ path, type, content }] }` with base64 contents. It captures the saved `index.html` at 960 × 720 as WebP using the same browser as PDF covers. Each Site uses a fresh context with scripts disabled and network access restricted to the supplied assets.

The internal `POST /cover/form` endpoint draws a 960 × 720 WebP using the [Forms gallery layout](../../modules/forms/contracts/cover.ts). It accepts the title, theme colors, up to two questions with answer controls, and an optional packaged `headerArtwork` key or `headerImageData` raster copy (512 KiB including the data URL prefix). For custom images, optional `headerPosition` values `x` and `y` range from 0 to 100 and default to 50. The isolated picture decoder reads custom images within the configured picture limits and a 12 million pixel ceiling. The browser resizes uploads to a longest side of 1440px, while API callers can supply wider images within those limits. No external URL is fetched. Native Canvas runs independently of Chromium and the Office render page. Update the service before the workspace so newly cached Forms covers use the new layout.

## Pictures

The service also decodes pictures and draws them for the image editor's programs ([decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md)): `media.image.export`, the small pictures of files a program changed, and TIFF. It needs no Chromium and no render page for this, so it works while `GET /health/ready` answers 503.

| Request | Response |
| --- | --- |
| `GET /picture/ready` | 200 with `{"ready":true,"sources":[...]}`, the media types it decodes: PNG, JPEG, WebP, BMP, AVIF and TIFF, and HEIC with a [reader of yours](#heic) |
| `POST /picture/draw` with the picture's bytes as `application/octet-stream` and the order as JSON in `x-picture-order` | 200 with the drawn picture, and its source's upright size in `x-picture-source-size` as `width,height` |
| A picture it will not draw | 422 with `{"reason":...}`: `type`, `heic`, `animated`, `pages`, `large`, `decode`, `time` or `memory`. Trying again gives the same |
| More pictures than may wait | 429 with `Retry-After: 2` |

The order names `type` (`image/png`, `image/jpeg` or `image/webp`) and may name `width`, the widest the result may be, and `source` and `transform`, as an image file's content keeps them ([contracts/pictures.ts](../../modules/media/contracts/pictures.ts)). Without a transform the whole picture is drawn upright. With `canvas`, a size, the result is laid whole and centred on an empty canvas of that size, which is what a model is sent; with `over`, up to four further pictures are laid on the result, each with how many `bytes` of the body are its own, which follow the source's in order, the part `from` it, its place `to`, and whether it `replaces` what is there with edges `soft` by so many pixels (P1.4). The drawing itself is the module's ([contracts/draw.ts](../../modules/media/contracts/draw.ts)), the same the page runs.

Each picture is decoded in a process of its own that is given its bytes and nothing else, and is ended at a limit. A header that promises more pixels than the limit is refused before anything is decoded. These are settings of the service, not of the workspace:

| Setting | Default | Limits |
| --- | --- | --- |
| `WORKSPACE_PICTURES_MAX_SIDE` | 16384 | The longest side, in pixels |
| `WORKSPACE_PICTURES_MAX_MEGAPIXELS` | 134.2 (16384 by 8192) | The pixels of one picture, in millions; set as a whole number |
| `WORKSPACE_PICTURES_MAX_MEGABYTES` | 100 | The bytes of one source |
| `WORKSPACE_PICTURES_TIMEOUT_SECONDS` | 120 | How long one picture may take |
| `WORKSPACE_PICTURES_MAX_MEMORY_MEGABYTES` | 2048 | The memory of one picture's process, where the system says what it holds (Linux and macOS) |
| `WORKSPACE_PICTURES_CONCURRENCY` | 2 | Pictures drawn at once; eight more wait |
| `WORKSPACE_PICTURES_HEIC_DECODER` | none | Not a limit: the program that reads [HEIC](#heic) |

Where the numbers come from is in the decision. A container for this service needs the memory of as many pictures as are drawn at once, beside Chromium's.

### HEIC

Phones save pictures as HEIC. This service contains no decoder for them and installs none, so a workspace says that it has no reader for HEIC until you add one. The programs that read HEIC come under licenses of their own, some of them copyleft, and HEVC, the coding inside a HEIC, is covered by patents; whether you may use one, and under which terms, is yours to check before you set this.

Install a program on the machine the service runs on, or in an image of your own built from ours, and name it by its absolute path:

| Where | Program | Setting |
| --- | --- | --- |
| Linux, with libheif's tools (`libheif-examples` on Debian and Ubuntu, `libheif-tools` on Fedora) | `heif-dec`, or `heif-convert` in older releases | `WORKSPACE_PICTURES_HEIC_DECODER=/usr/bin/heif-dec` |
| Linux or macOS, with an ImageMagick built with HEIC | `magick` | `WORKSPACE_PICTURES_HEIC_DECODER=/usr/bin/magick`, or where your system puts it |
| macOS | `sips`, which is part of it | `WORKSPACE_PICTURES_HEIC_DECODER=/usr/bin/sips` |

The value is a path alone, without arguments, and the service does not start when no program is there. The program is called as `<program> <picture.heic> <picture.png>` and has to write that PNG with its pixels upright; one named `sips` is called in its own way. For any other program, name a script that takes these two arguments. It runs as the service's user, without a shell, with no environment variables, so also without a `PATH`, in a directory of its own that is removed afterwards. The limits above hold for it and everything it starts. When it ends with an error, the service writes its exit code to its output.

`sips` was tried on macOS 26 with pictures in four orientations. The others follow their own documentation and were not run here. `GET /picture/ready` lists `image/heic` once a reader is set. The workspace itself needs no setting and no restart.
