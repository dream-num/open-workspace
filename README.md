# Open Workspace

A browser workspace for organizing local files and working with documents, spreadsheets, presentations, bases, boards and PDFs. The six editors use Univer Office SDK **1.5.2** and the same workspace catalog. Their menus follow Google Workspace; [docs/menus](docs/menus) records each entry.

## Run locally

Requires Node.js 22.12 or later and pnpm 10.33.4.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by Vite. The first visit creates example files in browser storage. The workspace provides folder navigation, search, starred and recent files, grid and list views, uploads, and Trash. Each editor has its own home page, laid out like the Google Docs home screen: a template strip, recent files as a grid or a list, and a drawer that leads to the other editors and to Drive, the file manager. Documents, spreadsheets and presentations have starter templates. [docs/home.md](docs/home.md) records the comparison.

Every Univer capability that runs without a server is registered: charts, pivot tables, filters, data validation, comments, printing and more. Sharing, Office import and export, version history and multi-user comments need the server stage and are disabled in the menus until then.

For local development, `pnpm license:sync` writes the development license that [univer-workspace](https://github.com/dream-num/univer-workspace) ships for `localhost` and `127.0.0.1` into `.env.local`. For any other origin, copy `.env.example` to `.env.local` and set `VITE_UNIVER_LICENSE` to a browser license valid for that origin. The variable is embedded in the client build. Keep server credentials out of it.

```sh
pnpm build
pnpm test:e2e
```

The production build of all six editors peaks at about 5 GB of memory, so the build script raises Node's heap limit. The end-to-end tests use installed Google Chrome and start a single preview of the production build.

Files are scoped to the browser profile and origin. Use **Download snapshot** in the editor to export Univer JSON for use with the SDK. Uploaded files can be downloaded in their original format. Clearing site data removes this copy of the workspace.

[产品需求与技术方案](docs/architecture.md)
