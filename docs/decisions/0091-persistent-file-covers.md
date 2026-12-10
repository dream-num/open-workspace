# 0091. Persistent file covers, Office/PDF rendering, and bare-metal setup (DS2)

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision stage:** `prepare` (people scan Drive, Search results, Product Homes, Mail attachments, and Chat link cards to locate and verify the right files before discussing or deciding; [decision 0084](0084-phase-1-boundary.md))

## Context

Previously (T5), file covers were drawn only when a browser posted a native Univer JSON snapshot to `POST /workspace-api/cover/:unit`, stored only in that browser's IndexedDB, omitted for native PDFs and uploaded Office/PDF originals (`.docx`, `.xlsx`, `.pptx`, `.pdf`), and required manual setup or Docker Compose to run `services/covers`.

This caused four practical gaps:
1. Uploaded `.docx`, `.xlsx`, `.pptx`, and `.pdf` originals showed only a generic icon in Drive, Search results, and Chat link cards until converted.
2. Every device, browser, and user re-downloaded full document snapshots and re-rendered covers independently.
3. Files created by agents (MCP/CLI) or uploaded in another session had no persisted cover ready when someone opened Drive or received a Chat card.
4. Self-hosted bare-metal deployments without Docker had no one-command or out-of-the-box way to enable covers.

## Decisions

1. **Server-side persistence in `BLOB_STORAGE.area("covers")` using write-once revision keys.**
   Covers are stored under deterministic, write-once keys (`c-<hash>-<revision>.png` and optional `c-<hash>-<revision>.crop`) in `BLOB_STORAGE` — working identically across local disk and S3 with zero SQL migrations. Concurrent writes for the same revision are idempotent, old revisions are swept on update, and covers are removed on file deletion, trashing, or EN2 protection changes.

2. **Authorized `GET /workspace-api/files/:id/cover` and `office.file.cover` (HTTP, MCP, CLI).**
   The server authorizes every request through `documents.allowed(caller, id, "read")` and `documents.protect(caller, id, "preview")`, refuses EN2-protected and `noDownload`/`noPreview`-labeled files (never generating or serving covers for them), and answers with `Cache-Control: private, no-store` (ENT-012). `POST /workspace-api/cover/:unit` and `office.page.render` stay intact for direct snapshot rendering and browser-only local mode.

3. **All screenshotable business types without mutating uploaded originals.**
   - Native Univer units (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`): rendered by `services/covers` from the saved snapshot.
   - Uploaded PDFs (`.pdf`): rendered directly on page 1 via `pdfjs-dist` inside `services/covers` (`POST /cover/pdf`) without converting to Univer PDF. Only opening a PDF for editing converts it.
   - Native Univer PDFs (`pdf`): exported to PDF bytes in memory via `@univerjs-pro/exchange-node`, then rendered via `POST /cover/pdf`.
   - Uploaded Office originals (`.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.tsv`, `.pptx`, `.ppt`): imported to a Univer snapshot in memory via `@univerjs-pro/exchange-node` without duplicating or modifying the original file, then rendered by `services/covers`.

4. **Scene-based debounce queue.**
   - New files, uploads, agent-created files, and any file with no persisted cover yet render immediately (`0s`).
   - Continuous edits (`files.file.saved`) to a file that already has a cover debounce by `WORKSPACE_COVERS_DEBOUNCE_SECONDS` (default `30s`, configurable `0` to `300`, max-wait `300s`), coalesced per `(workspace, fileId)`.
   - On-demand `GET /workspace-api/files/:id/cover` serves cached bytes in O(1) or deduplicates concurrent renders via single-flight coordination.

5. **Bare-metal out-of-the-box companion and `pnpm covers` remediation.**
   `pnpm start` and `pnpm dev` auto-manage `services/covers` locally unless `WORKSPACE_COVERS_URL`, `--minimal`, `--no-covers`, or `WORKSPACE_LOCAL_COMPANIONS=off` is set. It reuses an installed Chrome/Chromium/Edge binary when found, or downloads `chrome-headless-shell` into `.data/render-browser` in the background without blocking startup. `pnpm covers` (`install`, `status`, `--download`) lets operators install, diagnose, or force-download `chrome-headless-shell` at any time. Docker Compose (`--profile covers`) remains supported for containerized deployments.

## Alternatives considered

- **Node-canvas rendering without Chromium:** rejected because `@univer-cli/headless-univer` has no canvas renderer for Univer's full layout/font/chart engine.
- **Server-side SVG placeholder cards:** rejected due to low visual fidelity compared to real first-page renders.
- **Client-side screenshot upload:** rejected because it misses MCP/CLI/uploaded files, leaks client theme/DPR differences, and fails when tabs close early.
