# Licenses

What the project uses from others, under which license, and what it plans to. The rule is [decision 0019](decisions/0019-licenses.md): nothing under terms that forbid commercial use or are only source-available, no copyleft in the workspace's code or images, Univer's packages under Univer's own terms. `pnpm check` runs `scripts/licenses.mjs`, which refuses a package whose license is not allowed, and `pnpm build` writes the notices of every package a deployment runs with to `dist/third-party-licenses.txt`, which the server hands out at `/third-party-licenses.txt`.

Keep this page true: a new dependency, service, image, model catalog or font is added here, with its license, in the change that brings it.

## Installed

Projects loads [Sigma 3.0.2](https://www.npmjs.com/package/sigma/v/3.0.2), [React Sigma 5.0.6](https://www.npmjs.com/package/@react-sigma/core/v/5.0.6), [Graphology 0.26.0](https://www.npmjs.com/package/graphology/v/0.26.0), [Graphology Layout 0.6.1](https://www.npmjs.com/package/graphology-layout/v/0.6.1) and [Graphology Types 0.24.8](https://www.npmjs.com/package/graphology-types/v/0.24.8) for interactive large relationship graphs. All are MIT licensed. The browser loads the renderer on demand. Small graphs and the accessible list work without WebGL.

Copilot uses [remark-math 6.0.0](https://www.npmjs.com/package/remark-math/v/6.0.0) for Markdown math delimiters, [Temml 0.14.1](https://www.npmjs.com/package/temml/v/0.14.1) for browser MathML and [Dagre 1.1.8](https://www.npmjs.com/package/@dagrejs/dagre/v/1.1.8) to position diagram nodes. These MIT libraries let the client typeset formulas without web fonts and draw graphs with its own controls. The renderers load on demand. New transitive packages are @dagrejs/graphlib 2.2.4, mdast-util-math 3.0.0, micromark-extension-math 3.1.0, unist-util-remove-position 5.0.0, @types/katex 0.16.8, katex 0.16.47 and commander 8.3.0 (MIT).

The Feishu and Lark connector uses [protobufjs 7.6.6](https://www.npmjs.com/package/protobufjs/v/7.6.6) (BSD-3-Clause) to read and acknowledge binary WebSocket frames without losing 64-bit identifiers. Only the server imports its minimal runtime. This version was already installed transitively.

Copilot loads [refractor 5.0.0](https://www.npmjs.com/package/refractor/v/5.0.0) (MIT) for syntax highlighting in answers. It provides syntax trees without attaching a document-wide highlighter or rendering HTML strings. The browser fetches the selected grammars with the renderer on demand (21.82 kB gzip). The new transitive packages are hastscript 9.0.3, hast-util-parse-selector 4.0.0 and @types/prismjs 1.26.6 (all MIT).

Office loads the [adapted UniverKit comparison viewer](../modules/office/client/comparison/README.md) from source (Apache-2.0) and reuses the installed Univer history adapters and Sheet plugins at the workspace SDK version. The lazy viewer uses [clsx 2.1.1](https://www.npmjs.com/package/clsx/v/2.1.1) (MIT, previously transitive) and [tailwind-merge 3.6.0](https://www.npmjs.com/package/tailwind-merge/v/3.6.0) (MIT) for conditional and conflicting utility classes. The build emits the viewer's license together with other notices.

[mysql2 3.26.6](https://www.npmjs.com/package/mysql2/v/3.26.6) (MIT, about 653 KiB unpacked) provides prepared statements and TLS for MySQL connections. Only the automation server loads this JavaScript driver, on demand.

[Undici 7.30.5](https://www.npmjs.com/package/undici/v/7.30.5) (MIT, about 1.7 MB unpacked) provides isolated HTTP, HTTPS and SOCKS5 dispatchers for server-side model connections. Changing the process-wide proxy would also redirect unrelated traffic.

The [Chat platform marks](../modules/identity/client/chat-platform-marks.svg) identify eight services in Admin. The 10,271-byte local SVG sprite uses [SVG Logos via Iconify 1.2.21](https://www.npmjs.com/package/@iconify-json/logos/v/1.2.21) for Slack, Discord and Microsoft Teams and [Simple Icons via Iconify 1.2.107](https://www.npmjs.com/package/@iconify-json/simple-icons/v/1.2.107) for Google Chat (CC0-1.0). The Feishu and Lark mark uses the [Semi Icons 2.105.2](https://www.npmjs.com/package/@douyinfe/semi-icons/v/2.105.2) paths and WeCom uses [TDesign via Iconify 1.2.20](https://www.npmjs.com/package/@iconify-json/tdesign/v/1.2.20), with brand colors and both MIT notices in the sprite. DingTalk reuses the Mail mark from Remix Icon 4.8.0 (Apache-2.0). No library is installed and no external service is contacted for these marks. Each brand belongs to its owner and remains subject to its brand guidelines.

The [MCP provider marks](../modules/automation/client/provider-marks.svg) identify third-party services in the connection manager. The local SVG sprite (18,036 bytes) packs the original paths from [SVG Logos by Gil Barbara](https://github.com/gilbarbara/logos) via [Iconify logos 1.2.21](https://www.npmjs.com/package/@iconify-json/logos/v/1.2.21) for Asana, Atlassian, GitHub, Intercom, Linear, monday.com, Notion, Salesforce and Sentry. HubSpot and Stripe use the paths and brand colors from [Simple Icons 16.41.0](https://www.npmjs.com/package/simple-icons/v/16.41.0). Both collections use CC0-1.0. The marks belong to their respective owners and remain subject to their individual terms and [brand guidelines](https://github.com/simple-icons/simple-icons/blob/develop/DISCLAIMER.md). The browser loads one local asset without contacting a logo service.

The [Mail provider marks](../modules/mail/client/provider-marks.svg) identify well-known email providers when connecting mailboxes, switching linked accounts, or configuring SMTP gateways. The local SVG sprite (14,102 bytes, 17 symbols) packs original paths from [SVG Logos by Gil Barbara](https://github.com/gilbarbara/logos) via [Iconify logos 1.2.21](https://www.npmjs.com/package/@iconify-json/logos/v/1.2.21) (CC0-1.0) for Gmail, Microsoft 365 and Amazon SES; [Simple Icons 16.41.0](https://www.npmjs.com/package/simple-icons/v/16.41.0) (CC0-1.0) for iCloud, Proton Mail, Zoho, QQ Mail, Alibaba Cloud, GMX, Mail.ru, Tuta and Sina; [Material Design Icons](https://github.com/Templarian/MaterialDesign) (Apache-2.0) for Outlook and Yahoo; [IconPark 1.4.2](https://github.com/bytedance/IconPark) (Apache-2.0) for Feishu / Lark; [Remix Icon 4.8.0](https://github.com/Remix-Design/RemixIcon) (Apache-2.0) for DingTalk; and [theSVG](https://github.com/glincker/thesvg) (MIT) for Yandex. All marks belong to their respective owners and remain subject to their individual brand guidelines. The browser loads one local asset without contacting any external logo service.

Meet includes twelve photographs originally published on Unsplash under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) before 5 June 2017. The linked Commons records document the dedication for each photograph. The files under `modules/meet/client/backgrounds/` are 16:9 WebP versions with metadata removed, 1280 × 720 and 256 × 144, totaling 678,790 bytes.

| File stem after meet- | Source | Photographer |
| --- | --- | --- |
| lounge | [Living room](https://commons.wikimedia.org/wiki/File%3ALiving_room_%28Unsplash%29.jpg) | Jarosław Ceborski |
| books | [Bookshelf and blue couch](https://commons.wikimedia.org/wiki/File%3ABookshelf_and_blue_couch_%28Unsplash%29.jpg) | Ben Garratt |
| sofa | [Cozy interior with a sofa](https://commons.wikimedia.org/wiki/File%3ACozy_interior_with_a_sofa_%28Unsplash%29.jpg) | Breather |
| vintage | [Quaint vintage interior](https://commons.wikimedia.org/wiki/File%3AQuaint_vintage_interior_%28Unsplash%29.jpg) | Jazmin Quaynor |
| room | [Minimalist meeting room](https://commons.wikimedia.org/wiki/File%3AMinimalist_meeting_room_%28Unsplash%29.jpg) | Breather |
| office | [Desks and cubicles](https://commons.wikimedia.org/wiki/File%3ADesks_and_cubicles_%28Unsplash%29.jpg) | Crew |
| atrium | [White Corporate Offices](https://commons.wikimedia.org/wiki/File%3AWhite_Corporate_Offices_%28Unsplash%29.jpg) | Ricardo Gomez Angel |
| desk | [Workspace](https://commons.wikimedia.org/wiki/File%3AWorkspace_%28Unsplash%29.jpg) | Damian Patkowski |
| lake | [Clear lake in snowy mountains](https://commons.wikimedia.org/wiki/File%3AClear_lake_in_snowy_mountains_%28Unsplash%29.jpg) | Chris Leipelt |
| coast | [Ocean coast at sunset](https://commons.wikimedia.org/wiki/File%3AOcean_coast_at_sunset_%28Unsplash%29.jpg) | Grace Caadiang |
| mist | [Mist around a forest](https://commons.wikimedia.org/wiki/File%3AMist_around_a_forest_%28Unsplash%29.jpg) | Austin Schmid |
| dawn | [Sunrise at Saxon Switzerland](https://commons.wikimedia.org/wiki/File%3ASunrise_at_Saxon_Switzerland_%28Unsplash%29.jpg) | Artem Sapegin |

Meet uses [MediaPipe Tasks Vision 0.10.35](https://www.npmjs.com/package/@mediapipe/tasks-vision/v/0.10.35) (Apache-2.0) for browser person segmentation. The camera loads its worker, JavaScript loader and WebAssembly runtime only when a background is requested.

Chat's searchable emoji catalog derives from the [Unicode Emoji 16.0 keyboard data](https://www.unicode.org/Public/emoji/16.0/emoji-test.txt) and [CLDR 46.1 English and Chinese annotations](https://github.com/unicode-org/cldr-json/tree/46.1.0/cldr-json), under [Unicode License v3](../public/emoji/LICENSE.txt). Run `node scripts/chat-emoji.ts` to refresh the checked-in index. It loads on opening the picker (about 71 kB gzip). The page needs no external service, font download or additional package for emoji.

Chat also ships two on-demand collections of animated WebP files (11,510,076 bytes together). The 80 [Microsoft Fluent animated emoji](https://github.com/microsoft/fluentui-emoji-animated/tree/daa0365c09795789ed2bc6e8b228c97736cb6669) are 96×96 derivatives of the APNG originals under the [MIT license](../public/emoji/fluent/LICENSE.txt). The 80 [Blob Emoji](https://blobs.gg/join-us) files come from the official [archive](https://files.lostluma.net/blobs.zip), under the [Apache License 2.0](../public/emoji/blob/LICENSE.txt). Each file in `public/emoji/blob` derives from `animated/ablob<name>.webp`. Both collections were resized, re-encoded with transparency and sampled at a reduced frame rate while retaining loop duration. No community submissions are included.

Sites uses parse5 7.3.0 (MIT) and its dependency entities 6.0.1 (BSD-2-Clause) on the server to locate an HTML element in the original draft without rewriting neighboring markup.

The build uses `openapi-typescript` 7.13.0 (MIT) to derive the public client's types from the running server's OpenAPI document. The client uses the platform fetch API at runtime.

The workspace includes 24 Memoji thumbnails by Avatarly (115,724 bytes total) under Creative Commons Attribution 4.0 International. They retain the upstream numbers and original WebP bytes. The client displays a circular crop and loads portraits as needed. [Pinned source](https://github.com/MUZEEBURRAHAMAN/ui-faces-avatars/tree/247431e81a8b74363311db492a68d05899101939/collections/memoji-avatars), [license](https://creativecommons.org/licenses/by/4.0/) and [distributed attribution](../public/avatars/avatarly/NOTICE.txt).

The 30 Fluent Emoji portraits (68,532 bytes) come from Microsoft's Office worker and Technologist artwork. They are cropped to 160 px, placed on tinted backgrounds, and encoded as WebP. Both portrait sets ship as static files and require no external service or runtime dependency. [Pinned source](https://github.com/microsoft/fluentui-emoji/tree/1ffb34c752ecf5d402f04cfb4b392c77f57c54bc/assets), [MIT license](../public/avatars/fluent/LICENSE.txt) and [asset credits](../public/avatars/fluent/NOTICE.txt).

The Flows service bundles the [Open Workflow v1.0.0 schema](../modules/automation/server/schema/workflow.yaml) under its [Apache 2.0 license](../modules/automation/server/schema/LICENSE). It uses Ajv 8.20.0 and ajv-formats 3.0.1 (MIT) to validate documents, and yaml 2.9.1 (ISC) to parse the bundled schema.

Counted on 2026-11-21 by `pnpm licenses list`, development tools included, for one platform: 712 packages, 226 of them Univer's. The lockfile's packages for other platforms are the same packages' native builds under the same licenses.

| License | Packages besides Univer's | Notes |
| --- | --- | --- |
| MIT | 409 | |
| ISC | 29 | |
| Apache-2.0 | 17 | Material Symbols, Playwright, puppeteer-core, RxJS, TypeScript and gRPC among them |
| BSD-3-Clause | 17 | |
| BlueOak-1.0.0 | 7 | Permissive: `glob`, `minimatch`, `lru-cache` and their kin |
| OFL-1.1 | 3 | DM Sans, [Google Sans](https://fontsource.org/fonts/google-sans/about) and [Roboto](https://fontsource.org/fonts/roboto/about) |
| MPL-2.0 | 2 | `lightningcss`, a build tool, used as published |
| CC-BY-4.0 | 1 | `caniuse-lite`, the browser tables of the build, attributed in the notices |
| BSD-2-Clause, 0BSD | 2 | |

Univer's 231 packages (`@univerjs/*`, `@univerjs-pro/*`, `@univer-cli/*`) are under Univer's terms and left out of the check ([decision 0007](decisions/0007-development-license.md)): 118 name "Univer Office SDK Licensing", 85 Apache-2.0, 1 MIT, and 27 have no license field. Among them are the Server SDK's version history and comment services, with their endpoints and their SQLite and PostgreSQL stores, which the collaboration of the editors uses (W8).

The Docs editor and the collaboration service import the pinned Apache-2.0 `@univerjs/docs-thread-comment` package directly for text-range comments. The Docs comments preset already installs the same version.

The Office worker directly calls the Linux native loader in `@univerjs-pro/engine-formula-rust` 1.6.0 under Univer's terms. The standard headless factory already installs this package and its platform binding.

The models module (A1) brought the Vercel AI SDK on 2026-11-22, twelve packages: `ai` 7.0.179 and its providers `@ai-sdk/openai` 4.0.122, `@ai-sdk/anthropic` 4.0.107, `@ai-sdk/google` 4.0.124 and `@ai-sdk/openai-compatible` 3.0.94, all Apache-2.0, with what they bring: `@ai-sdk/provider`, `@ai-sdk/provider-utils`, `@ai-sdk/gateway`, `@vercel/oidc` and `@workflow/serde` (Apache-2.0), `@standard-schema/spec` (MIT) and `json-schema` (AFL-2.1 or BSD-3-Clause, taken under BSD-3-Clause). `zod` (MIT), which the SDK asks its user to provide, was installed already for the MCP SDK and is now declared at the root. `@ai-sdk/gateway` and `@vercel/oidc` reach Vercel's gateway only for a model named by a string alone; the module always hands the SDK a model of one of its connections, so nothing is sent there.

Chat (M1) brought `matrix-js-sdk` 45.1.0 on 2026-11-22 (Apache-2.0), the version M1.0 verified against Tuwunel 2.0.0, for the Matrix provider on the server, which loads it only once an organization has a homeserver. It brings `matrix-events-sdk`, `matrix-widget-api`, `another-json` and `@matrix-org/matrix-sdk-crypto-wasm` (Apache-2.0), and `@babel/runtime`, `bs58`, `content-type`, `loglevel`, `p-retry`, `re2js`, `sdp-transform` and `unhomoglyph` (MIT); the crypto package is never loaded while conversations are unencrypted.

Agent changes that need review (AP5) use Univer's Worktree at 1.6.0, matching the installed SDK: `@univerjs-pro/collaboration-worktree-service`, `-endpoint` and `-client`, with its SQLite and PostgreSQL stores (`-database-sqlite`, `-database-postgres`, Apache-2.0). The installed SDK's collaboration has no branch or merge of its own.

Office shared storage (N1) uses Univer's `@univerjs-pro/collaboration-file-blob-s3` and `@univerjs-pro/collaboration-database-postgres-s3` at 1.6.0, matching the installed SDK. They accept the deployment's shared `@aws-sdk/client-s3` at 3.1175.0 (Apache-2.0). The SDK file service owns authorization and the PostgreSQL adapter owns the sheet-block format. These packages run on the server.

Copilot (C1) brought its agent runtime and its interaction adapter on 2026-11-22 ([decision 0041](decisions/0041-agent-runtime-pi.md)): `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai` and `@earendil-works/pi-schema` 1.6.0 (MIT), which bring `@earendil-works/pi-telemetry` (MIT, contracts only, nothing sent) and `partial-json` (MIT), and `@ag-ui/core` 1.0.5 (MIT, AG-UI protocol 1.0; its schemas use the `zod` installed already). `pi-ai` installs the providers' own SDKs with it, `openai` 7.59.0 and `@google/genai` 2.32.0 (Apache-2.0), `@anthropic-ai/sdk` 0.129.0 (MIT) and `@aws-sdk/client-bedrock-runtime` (Apache-2.0), and what those need: 76 packages in all, 38 under MIT, 36 under Apache-2.0, `fast-sha256` under the Unlicense and one under BSD-3-Clause. They are installed and never loaded: only `modules/copilot/server` imports pi, it registers no provider of `pi-ai` and gives the loop a stream function over the models module, so loading pi-agent-core loads `pi-ai`, `pi-schema`, `pi-telemetry` and `partial-json` alone; only `protocols/ag-ui` imports `@ag-ui/core`.

U1 bundles `@fontsource-variable/google-sans@5.3.2` and `@fontsource-variable/roboto@5.3.0` so the shell and product home pages have the same fonts on machines with different system fonts. Their packages unpack to 13.9 MB and 2.1 MB. The production page builds the normal weight-axis WOFF2 faces (962,836 and 231,060 bytes across its emitted subsets). Browsers fetch matching subsets by Unicode range, with 35,968 bytes for the Latin Google Sans face and 43,136 bytes for Latin Roboto. DM Sans and system fonts handle fallback. The render page reads the same color tokens without loading these UI font faces.

The optional media service (R3, `services/media`) brought `mediasoup` 3.32.2 (ISC) on 2026-11-24, in the service's own `package.json` and lockfile and never in the workspace's install ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)). It installs seventeen packages with it: `h264-profile-level-id` and `@isaacs/fs-minipass` (ISC), `flatbuffers` (Apache-2.0), `tar`, `minipass`, `chownr` and `yallist` (BlueOak-1.0.0), and `debug`, `ms`, `supports-color`, `node-fetch`, `fetch-blob`, `formdata-polyfill`, `data-uri-to-buffer`, `node-domexception`, `web-streams-polyfill` and `minizlib` (MIT). Its install step fetches upstream's prebuilt `mediasoup-worker` for the platform, a C++ program run as a process of its own, whose source tree names libuv and unordered-dense (MIT), OpenSSL and FlatBuffers (Apache-2.0) and libSRTP (BSD-3-Clause) as what it is built from; its notices are confirmed against the binary when the service's image is first published. `scripts/licenses.mjs` reads the workspace's install and does not see a service's: the list above was read from `services/media/node_modules` by hand.

The optional call voice service (MA2, `services/call-voice`) brought `@discordjs/opus` 0.11.0 (MIT) on 2026-12-04, in the service's own `package.json` and lockfile and never in the workspace's install ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)). It is a binding to libopus (BSD-3-Clause, with the patent licenses its `COPYING` names), whose source the package carries, and what turns a call's Opus into PCM for a speech model that takes nothing else. It installs 55 packages with it, all for its install step and its loader: `@discordjs/node-pre-gyp` (BSD-3-Clause), `detect-libc` (Apache-2.0), `webidl-conversions` (BSD-2-Clause), 26 under ISC (`abbrev`, `aproba`, `are-we-there-yet`, `chownr`, `color-support`, `console-control-strings`, `fs-minipass`, `fs.realpath`, `gauge`, `glob`, `has-unicode`, `inflight`, `inherits`, `minimatch`, `minipass`, `nopt`, `npmlog`, `once`, `rimraf`, `semver`, `set-blocking`, `signal-exit`, `tar`, `wide-align`, `wrappy`, `yallist`) and 26 under MIT (`agent-base`, `ansi-regex`, `balanced-match`, `brace-expansion`, `concat-map`, `debug`, `delegates`, `emoji-regex`, `https-proxy-agent`, `is-fullwidth-code-point`, `make-dir`, `minizlib`, `mkdirp`, `ms`, `node-addon-api`, `node-fetch`, `object-assign`, `path-is-absolute`, `readable-stream`, `safe-buffer`, `string-width`, `string_decoder`, `strip-ansi`, `tr46`, `util-deprecate`, `whatwg-url`). Its install step fetches the addon prebuilt for the platform from the project's releases on GitHub: version 0.11.0 has one for Linux on x64 and arm64 with glibc 2.36 and 2.39, for Node 22 and 24, for macOS on arm64 and for Windows on x64, which were checked; where there is none it compiles the addon from the libopus source it carries. The list was read from `services/call-voice/node_modules` by hand, as the media service's was.

The optional file covers service (DS2, `services/covers`) added `pdfjs-dist` 6.5.438 (Apache-2.0) and `puppeteer-core` 25.18.1 (Apache-2.0, already installed as a transitive dependency of `@univer-cli/univer-render-runtime`) on 2026-12-10 in the service's own `package.json` and lockfile and never in the workspace's install ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)), to render the first page of PDF files inside the service's headless Chromium without relying on a built-in PDF viewer extension. Checked by `node scripts/licenses.mjs --service services/covers`.

The image editor's export on the server (P1.3, [decision 0103](decisions/0103-pictures-drawn-by-the-covers-service.md)) added `utif2` 4.1.0 (MIT) with `pako` 1.0.11 (MIT and Zlib) on 2026-12-11 in the same service's own `package.json` and lockfile, to read TIFF pictures; both are plain JavaScript. It decodes and draws every other picture with the service's `@napi-rs/canvas`, whose published list of contents was read for macOS arm64 and Linux x64: permissive licenses, MPL-2.0 for four crates used as published, and no HEVC decoder. The service reads HEIC only through a program its operator installs and names; the project ships, downloads and tests with none (point 4 of [decision 0019](decisions/0019-licenses.md)). Checked by `node scripts/licenses.mjs --service services/covers`.

The Workspace Agent's face (WA1) brought `open-bot-avatar` 0.4.0 on 2026-11-25 (MIT, by Dominik Scholz, no dependencies; [decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md)), pinned to that version. It validates a face's definition and draws it, still as SVG on the server and alive on a canvas in the page, which loads it with `import()` apart from the first script.

The cluster's bus (N3) brought `redis` 6.4.0 on 2026-11-25 (MIT, node-redis; [decision 0017](decisions/0017-several-machines.md)), pinned to that version with the owner's approval, for the bus on the Redis protocol to Valkey, standalone or in cluster mode, whose cluster client speaks sharded pub/sub. It brings `@redis/client`, `@redis/json`, `@redis/bloom`, `@redis/search` and `@redis/time-series` 6.4.0 (MIT), with no further dependencies; only `platform/server-core` loads it, with `import()`, and only on a machine whose `WORKSPACE_BUS` names a server.

Mail (E4) brought `@kenjiuno/msgreader` 1.29.0 on 2026-11-25 (Apache-2.0, by kenjiuno, from the msg.reader project of Yury Karpovich), pinned to that version with the owner's approval, to read an Outlook `.msg` attached to a message (MAIL-040): Outlook's OLE compound file and its MAPI properties. It brings `iconv-lite` 0.6.3 (MIT), for the old single-byte texts of a `.msg`, with `safer-buffer` (MIT) installed already, and `@kenjiuno/decompressrtf` 0.1.4 (BSD-2-Clause), which the reader itself never loads and Mail does not call. Only `modules/mail/server` loads it, with `import()`, in a worker thread of its own and only when a `.msg` is previewed; the page never loads it.

Knowledge search uses SQLite FTS5 and the native `sqlite-vec@0.1.9` extension (MIT or Apache-2.0). On PostgreSQL it uses built-in full-text search and the pgvector extension (PostgreSQL License) where the deployment enables it.

Embedded Knowledge search (SRC-012, KNO-050) uses Tantivy 0.27.0 (MIT) for BM25 ranking and atomic disk indexes. The Node binding uses napi 3.17.0, napi-derive 3.8.0 and napi-build 2.7.0 (all MIT). The Windows x64 release binding measured 5,523,968 bytes unpacked. The optional [RT1 routing experiment](../engines/PLAN.md#rt1-portable-live-routing) uses the same three MIT packages behind the `native-bench` Cargo feature for per-process batch selection. Its 494,592-byte Windows x64 build is outside the release packages. It runs in the server process with no JVM or runtime compiler. The [Cargo inventory](../engines/crates.json) records every locked crate, checksum, license expression and supplied notice for the offline check, third-party notices and CycloneDX SBOM. Where a choice is offered the build uses a license allowed by [the engine policy](../engines/deny.toml), including MIT for r-efi. Regenerate it with `node scripts/engine-licenses.mjs` after a lockfile update. CI checks it against Cargo metadata and runs cargo-deny.

The container image is built on `node` (Debian) and run beside the official `postgres` image (PostgreSQL License). Development starts PostgreSQL from `embedded-postgres` (MIT, carrying PostgreSQL's binaries), whose releases all carry "beta" in their version ([decision 0010](decisions/0010-postgresql-in-practice.md)).

The installed server command uses `uqr` 0.1.3 (MIT) to encode a private certificate enrollment URL as a QR code. It is pure JavaScript, has no dependencies and occupies 79,278 unpacked bytes. Node has no QR encoder. The browser entry does not import it. [Upstream implementation and license](https://github.com/unjs/uqr)

The shared UI controls in `platform/client-core/src/ui/` replaced `@material/web` 2.5.0 (Apache-2.0) and the unused `lucide-react` package in U7b; both dependencies were removed from the workspace.

Native mail tests include [small test vectors and notices](../services/mail/crates/open-workspace-mail-mime/tests/fixtures/mail_vectors/LICENSES) from Go (BSD-3-Clause), go-message, MimeKit, libmime and libqp (MIT). Only tests read these fixtures.

Native mail interoperability tests use `imapflow` 2.12.2 (MIT) and `nodemailer` 10.6.6 (MIT-0), each a devDependency only with bundled types. They exercise real IMAP and SMTP clients on Node 24 and are excluded from the production client and server. The dual-licensed `@zone-eu/mailsplit` is used under MIT.

Accessibility end-to-end verification (BP47) uses `@axe-core/playwright` 4.14.1 (MPL-2.0, devDependency only), which brings `axe-core` 4.14.1 (MPL-2.0) with no other dependencies. Both are used unmodified as published ([decision 0019](decisions/0019-licenses.md)) and never enter the production client or server build.

The [Live transport experiment](../engines/network/examples/live_gateway.rs) uses `tokio-tungstenite` 0.28.0 (MIT) and its WebSocket implementation `tungstenite` 0.28.0 (MIT or Apache-2.0) as Cargo development dependencies. They handle framing, masking, fragmentation and close handshakes on an upgraded Hyper stream. The example stays outside the installation. Mail and the example share existing Tokio, Axum, Hyper and hyper-util components under MIT. The [engine inventory](../engines/crates.json) records the transitive licenses.

## Planned

What the designs name, with the license it comes under. "Ours" is code or binaries the project ships; "theirs" is a server a company runs, reached over its protocol.

| Component | Used for | License | Whose | Status |
| --- | --- | --- | --- | --- |
| Vercel AI SDK, `ai` and `@ai-sdk/*` | Calling models (A1) | Apache-2.0 | Ours | Installed with A1, above |
| `@openrouter/ai-sdk-provider` | OpenRouter | Apache-2.0 | Ours | Not needed so far: A1 reaches OpenRouter through `@ai-sdk/openai-compatible` |
| [qppocr 0.5.0](https://github.com/qinwenhui/qppocr/releases/tag/v0.5.0), PP-OCRv6, @hyzyla/pdfium 3.0.1 | Optional [local OCR](../services/ocr/README.md) (KG1) | MIT or Apache-2.0, Apache-2.0, MIT | Ours | The operator installs the Rust CPU executable and [verified models](../services/ocr/models.ts) separately. The optional service's PDF renderer is about 14 MB unpacked. Retain its bundled PDFium and third-party notices. |
| node-llama-cpp 3.22.4 | The optional [local model service](../services/llm/README.md) (A4) | MIT | Ours | Installed only by the service, with the prebuilt host binding and no CUDA or Vulkan packages. The two optional GGUF weights are Apache-2.0 and individually pinned in the [catalog](../services/llm/catalog.ts). |
| sherpa-onnx, onnxruntime | `services/speech` (R6) | Apache-2.0, MIT | Ours | The optional service alone pins `sherpa-onnx-node` 2.0.3 and its matching native package. The Mac ARM64 native package is 34,909,193 bytes unpacked. Node 24 and a separately installed FFmpeg are required. The [operator-selected Whisper model](../services/speech/README.md) is MIT and downloaded separately. |
| mediasoup | The optional media service `services/media` (R3) | ISC | Ours | Installed with R3, above, in the service alone |
| mediasoup-client | Calls in the page (R3) | ISC | Ours | Installed on 2026-11-24, 3.26.0, with `awaitqueue`, `fake-mediastreamtrack`, `h264-profile-level-id` and `sdp-transform` (ISC or MIT), `@lukeed/uuid` and `@lukeed/csprng` (MIT) and `supports-color` 11 (MIT); loaded with `import()` when a call starts, never in the first script |
| libmediasoupclient | Calls in the native apps (R10) | ISC | Ours | Planned |
| `@discordjs/opus` 0.11.0, with libopus | The optional call voice service [`services/call-voice`](../services/call-voice/README.md) (MA2, [design](design/agent-host.md)): Opus to PCM where a speech model needs PCM, and back with the voice (MA3) | MIT, BSD-3-Clause | Ours | Installed with MA2, above, in the service alone |
| FFmpeg, an LGPL build | `services/recorder` (R5) | LGPL-2.1 or later, by named exception | Ours, as a program of its own | Run as a program by `services/recorder`, never linked. Its image takes a static build configured without `--enable-gpl` and `--enable-nonfree` by address and SHA-256 at build time and refuses a GPL one; which build the first published image ships is recorded here when it is published |
| OpenH264, libvpx, libopus, dav1d | Codecs in that build | BSD-2-Clause, BSD-3-Clause | Ours | Planned |
| `matrix-js-sdk` | Chat's Matrix provider (M1) | Apache-2.0 | Ours | Installed with M1, above |
| Tuwunel | Chat's homeserver (M1) | Apache-2.0 | Theirs: upstream's release, run apart and reached over the Matrix Client-Server API; the tests fetch the pinned release into a cache that git ignores | In use from M1 |
| `open-workspace-mail` (`services/mail`) | Native self-hosted multi-tenant mail engine (E1, [decision 0105](decisions/0105-native-rust-mail-engine.md)) | Apache-2.0 (permissive Rust crates enforced by `cargo-deny` in `services/mail/deny.toml`) | Ours | Built in-repo under `services/mail/` |
| `@ag-ui/core` | Copilot's events as AG-UI 1.0 (C1) | MIT | Ours | Installed with C1, above |
| `@earendil-works/pi-agent-core`, `pi-ai`, `pi-schema` | The Workspace Agent's runtime, every model call going through the models module (C1, [decision 0041](decisions/0041-agent-runtime-pi.md)); `pi-ai` installs `openai` and `@google/genai` (Apache-2.0), `@anthropic-ai/sdk` (MIT) and `@aws-sdk/client-bedrock-runtime` (Apache-2.0), which are never loaded | MIT | Ours | Installed with C1, above |
| `open-bot-avatar`, and the sixteen definitions of its repository's gallery copied as data | The agents' faces, living and still (WA1, [decision 0061](decisions/0061-the-agents-face-is-an-open-bot-avatar.md)) | MIT, for the package and the gallery; no dependencies | Ours | Installed on 2026-11-25, 0.4.0, pinned; the page loads it with `import()`, never in the first script |
| `@napi-rs/canvas` 1.2.1 | Draw Form thumbnails as WebP, and decode and draw image files' pictures, in the optional covers service without Chromium | MIT | Ours | Already installed by PDF.js in the service. The platform-specific binary is approximately 28 MB on macOS arm64. The main install is unchanged. |
| `@resvg/resvg-wasm` 2.6.2 | Render the existing agent SVG as a 96px PNG for notification providers and chat cards | MPL-2.0, distributed unmodified; no runtime dependencies | Ours | 967,004 bytes packaged, 2,526,600 bytes unpacked. The Node server loads the portable WebAssembly renderer on the first PNG request. |
| `@kenjiuno/msgreader` | Reading an attached Outlook `.msg` in place (E4, MAIL-040); brings `iconv-lite` (MIT) and `@kenjiuno/decompressrtf` (BSD-2-Clause) | Apache-2.0 | Ours | Installed on 2026-11-25, 1.29.0, pinned; loaded on the server with `import()` only when a `.msg` is previewed |
| Vandelay | Optional archive tool for bringing old mail into `open-workspace-mail` (E8, [decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md)), run apart in `services/mail-import`, never in the workspace's package | MIT / Apache-2.0 | Theirs | Qualified in E8 (1.0.8) |
| `redis`, the client | The cluster's bus, the Univer SDK's pub/sub (N3, N4) | MIT | Ours | Installed with N3, above, 6.4.0 |
| `@aws-sdk/*` | S3 object storage (N1) | Apache-2.0 | Ours | The storage connector uses `@aws-sdk/client-s3` 3.1175.0. |
| A Temporal polyfill (`temporal-polyfill` or `@js-temporal/polyfill`) | Time (G4) | MIT, ISC | Ours | Planned |
| Valkey 7.2 or later | The cluster's bus | BSD-3-Clause | Theirs; the default named and tested | Planned |
| SeaweedFS | Object storage on one's own machines | Apache-2.0 | Theirs; the default named and tested | Planned |
| Ceph's object gateway | Object storage at scale | LGPL-2.1 | Theirs | Possible |
| PostgreSQL, Patroni, PgBouncer | The database of a cluster | PostgreSQL License, MIT, ISC | Theirs | Planned |
| coturn | TURN for calls | BSD-3-Clause | Theirs | Planned |
| vLLM, SGLang, Ollama, Xinference | The company's own model servers | Apache-2.0, MIT | Theirs | Supported through the OpenAI-compatible preset |
| Tantivy, Meilisearch Community Edition | Search beyond the database | MIT | Ours or theirs | Possible; never Meilisearch's Enterprise Edition (BUSL-1.1) |
| Redis | The bus, where a company already runs it | RSALv2, SSPLv1 or AGPLv3 since 8 | Theirs only | Works over the protocol; never shipped or the default |
| Nextcloud | A source of files and a host (W11) | AGPL-3.0 | Theirs only | Read as a source over its WebDAV and OCS interfaces, with nothing of Nextcloud installed or linked (`connectors/nextcloud`); its entry app is an open question of decision 0019 |
| MinIO | | AGPL-3.0, no longer published as binaries | | No longer named |

## Models

Meet's [Selfie Segmenter landscape weights](https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter_landscape/float16/1/selfie_segmenter_landscape.tflite) by Google are [Apache-2.0](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-Selfie-Landscape). The unchanged float16 v1 file in `modules/meet/client/call/selfie-landscape.tflite` is 250,177 bytes, SHA-256 `490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e`. The web build serves it as a versioned static asset.

Weights are licensed apart from the code that runs them. The optional services' catalogs offer only models whose license allows commercial use, and record each one's source, version and license.

| Model | For | License | In a catalog |
| --- | --- | --- | --- |
| Whisper | Speech in many languages | MIT | Yes |
| [MeloTTS Chinese](https://huggingface.co/myshell-ai/MeloTTS-Chinese) | Optional English and Mandarin voice | MIT | Operator installed |
| SenseVoice, Paraformer, FSMN-VAD, CT-Punc | Chinese speech, voice activity, punctuation | FunASR model license: use and sharing allowed, the source and the models' names kept | Yes, attributed |
| pyannote segmentation 3.0 | Who spoke | MIT | Yes |
| 3D-Speaker embeddings | Who spoke | Apache-2.0 | Yes |
| Language and embedding models under Apache-2.0 or MIT (Qwen3, DeepSeek, Phi, GLM, bge-m3 and the like, each checked when added) | `services/llm` | Apache-2.0, MIT | Yes, each recorded |
| Models under licenses of their maker with conditions of use (Llama, Gemma) | | Custom | Not by default |
| Models under non-commercial or research-only terms | | CC-BY-NC and the like | Never |


The local Windows server MSI includes [WinSW 2.14.0](https://github.com/winsw/winsw/releases/tag/v2.14.0) under the [MIT license](https://github.com/winsw/winsw/blob/v2.14.0/LICENSE.txt). Its 788,992-byte `WinSW.NET462.exe` implements the Service Control Manager protocol for the bundled Node process. Windows supplies .NET Framework 4.6.2 or later. The builder verifies the SHA-256 of the executable and its distributed license. The binary lives only in the MSI.
