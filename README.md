# Open Workspace

A browser workspace for organizing local files and working with documents, smart docs, spreadsheets, presentations, smart tables, whiteboards and PDFs. The seven editors use Univer Office SDK **1.5.2** and the same workspace catalog. Their menus follow Google Workspace; [docs/menus](docs/menus) records each entry.

## Run locally

Requires Node.js 22.12 or later and pnpm 10.33.4.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` starts the page and the workspace server together; `pnpm dev:web` starts the page alone. Open the URL printed by Vite. The files are kept by the workspace server, in `.data/`; the first visit creates example files there. A page that runs without the server keeps them in browser storage instead, and hands them over the first time it meets a server. Drive is laid out like Google Drive and behaves like it: one click selects, a double click opens, and a right click opens the file menu. It provides folders, search, filters, starred and recent files, grid and list layouts, uploads by button or drag and drop, and Trash with undo. Drive also previews uploaded pictures, video, audio, PDF, Markdown and text, and groups files in projects next to My files; [docs/drive.md](docs/drive.md) has the details. Docs are paged documents; Smart Docs are documents without pages. Each editor has its own home page, laid out like the Google Docs home screen: a template strip, recent files as a grid or a list, and a drawer that leads to the other editors and to Drive, the file manager. Documents, spreadsheets and presentations have starter templates. [docs/home.md](docs/home.md) records the comparison.

Every Univer capability that runs without a server is registered: charts, pivot tables, filters, data validation, comments, printing and more. Sharing, version history and multi-user comments need the server stage and are disabled in the menus until then.

### Office import and export

The workspace server is a Node process that assembles the Univer Server SDK and converts Office and PDF files; `pnpm dev` starts it before the page, and `pnpm serve` starts it on its own (not needed while `pnpm dev` runs). (The script is not called `server` because `pnpm server` is pnpm's own store command: it would run that instead and print nothing.) With it running, **File › Import** opens `.xlsx`, `.docx`, `.pptx` and `.pdf` files as new files, and **File › Download** writes them. Drive keeps an uploaded Office file as it is; **Open with** converts a copy for an editor, and the **Convert uploads** setting converts Word, Excel and PowerPoint files as they arrive. A board downloads as PowerPoint, PNG or JPEG. Without the server those entries are disabled and everything else works. The server keeps its data in `.data/`.

### Accounts

By default the workspace is one's own: there are no accounts, and everyone who opens it works as the same local person. To share one server among people, turn on accounts. People then sign in with an OpenID Connect provider (Google, Microsoft Entra, Okta, Keycloak and most company directories), and each has their own files. Set these in `.env.local`, which is not committed:

```sh
WORKSPACE_AUTH=oidc
WORKSPACE_URL=http://localhost:5173            # the address people open the workspace at
WORKSPACE_OIDC_ISSUER=https://accounts.example.com
WORKSPACE_OIDC_CLIENT_ID=…
WORKSPACE_OIDC_CLIENT_SECRET=…                 # stays on the server
WORKSPACE_OIDC_NAME=Example                    # optional: the name on the sign-in button
WORKSPACE_OIDC_DOMAINS=example.com             # optional: admit only verified addresses at these domains
```

Register `<WORKSPACE_URL>/workspace-api/sign-in/oidc/callback` with the provider as the redirect address; the server prints it when it starts. With a provider anyone can register at, such as Google, set `WORKSPACE_OIDC_DOMAINS`, or anyone can sign in. The first person to sign in takes over the files the local workspace held. SAML is not built in: put an identity broker such as Keycloak in front and speak OpenID Connect to it. [docs/identity-and-mcp.md](docs/identity-and-mcp.md) has the details.

### File covers

The same server draws file covers. Run `pnpm build:render` once to build the render page into `dist-render/`; the server then renders the first page of a document, sheet, presentation, base or board in a headless Chrome, Chromium or Edge and the file cards in Drive and on the home pages show that picture in place of the drawn miniature. A cover is drawn after a file was edited and closed, and when a list shows a file whose cover is missing or out of date — never while a file is opening. **Settings › File covers** says what is missing when covers are off. [docs/covers.md](docs/covers.md) explains the timing and the limits.

Without a server license the SDK allows ten exports a month. `pnpm license:sync` also writes the development server license pair into `.env.local`, which `pnpm serve` reads.

For local development, `pnpm license:sync` writes the development licenses that [univer-workspace](https://github.com/dream-num/univer-workspace) ships for `localhost` and `127.0.0.1` into `.env.local`. For any other origin, copy `.env.example` to `.env.local` and set `VITE_UNIVER_LICENSE` to a browser license valid for that origin. The variable is embedded in the client build. Keep server credentials out of it.

```sh
pnpm check
pnpm build
pnpm test:e2e
```

`pnpm check` type-checks the page and the server and verifies the import boundaries below; `pnpm build` ends by checking the size of the script every visit starts with.

## Structure

The workspace is a platform with apps installed on it. `src/platform` is what every app builds on: the file model and storage, the router, the shell, the editor shell, covers and the UI components. Each app is a folder under `src/apps` with a manifest, and `src/apps/index.ts` lists the installed ones. The server is put together the same way: `server/main.ts` starts the modules in `server/modules`, on top of `server/core`. `shared/api.ts` describes what the two sides say to each other. Every way into the server asks one place who the caller is, and the modules offer their tools to MCP clients at `POST /workspace-api/mcp` (see [docs/identity-and-mcp.md](docs/identity-and-mcp.md)). To add an app or a server module, see [docs/extending.md](docs/extending.md).

The production build of all the editors peaks at about 5 GB of memory, so the build script raises Node's heap limit. The end-to-end tests use installed Google Chrome and start a preview of the production build and the workspace server, and for the account tests a second server that signs people in with a stand-in OpenID Connect provider (`tests/support/oidc-provider.mjs`). The cover test is skipped until `pnpm build:render` has run.

Without a server, files are scoped to the browser profile and origin. Use **File › Download › Univer snapshot** in the editor to export Univer JSON for use with the SDK. Uploaded files can be downloaded in their original format. Clearing site data removes this copy of the workspace.

Interface icons are [Material Symbols](https://fonts.google.com/icons) (Apache-2.0); `node scripts/icons.mjs` regenerates `src/platform/ui/icons` from the map in that script. The favicon is the Univer mark, copied unchanged from `examples/public/favicon.svg` of the [Univer repository](https://github.com/dream-num/univer). The Drive mark, the plus of the New button and the Smart Docs and Whiteboard glyphs are drawn for this application, in [drive/manifest.tsx](src/apps/drive/manifest.tsx), [shell.tsx](src/platform/shell.tsx) and [office/glyphs.ts](src/apps/office/glyphs.ts); the other product glyphs are [Lucide](https://lucide.dev) icons (ISC).

[仓库指南（给人和 agent）](AGENTS.md) · [工作包](docs/roadmap.md) · [技术栈决定](docs/decisions/0001-stack.md) · [文档工具的决定](docs/decisions/0002-document-tools.md) · [产品需求与技术方案](docs/architecture.md) · [新增应用和服务端模块](docs/extending.md) · [账号与 MCP](docs/identity-and-mcp.md)
