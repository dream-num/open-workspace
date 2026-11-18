# Open Workspace

A browser workspace for organizing local files and working with documents, spreadsheets, and presentations. The three editors use Univer Office SDK **1.5.2** and the same workspace catalog.

## Run locally

Requires Node.js 22.12 or later and pnpm 10.33.4.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by Vite. The first visit creates example files in browser storage. The workspace provides folder navigation, search, starred and recent files, grid and list views, uploads, and Trash. Each editor has its own home and starter templates.

For local development, `pnpm license:sync` writes the development license that [univer-workspace](https://github.com/dream-num/univer-workspace) ships for `localhost` and `127.0.0.1` into `.env.local`. For any other origin, copy `.env.example` to `.env.local` and set `VITE_UNIVER_LICENSE` to a browser license valid for that origin. The variable is embedded in the client build. Keep server credentials out of it.

```sh
pnpm build
pnpm test:e2e
```

The end-to-end tests use installed Google Chrome and start a single preview of the production build.

Files are scoped to the browser profile and origin. Use **Download snapshot** in the editor to export Univer JSON for use with the SDK. Uploaded files can be downloaded in their original format. Clearing site data removes this copy of the workspace.

[产品需求与技术方案](docs/architecture.md)
