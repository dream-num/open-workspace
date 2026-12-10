# Media editors: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## P1: Two editors

Needs: W5.

1. **P1.1, the image editor in the page.** The contract of the image file and its frame, with its tests; the Images app and the `image` kind; reading an upload; the Transform mode after Google Pics; undo and redo; PNG and JPEG export in the browser; the end-to-end test from Drive's "Edit" to a download.
2. **P1.2, the image file for programs.** The server module started; `media.image.get`, `media.image.transform` and `media.image.reset` on the documents port, checked by the contract's own functions, over HTTP, MCP, the command line and flows, tested over HTTP and MCP on both databases. The change is a save of a Drive file and is told by Drive's `files.file.saved`.
3. **P1.3, export on the server.** `media.image.export` as a task; the decoder by the license rule or as the first engine; TIFF and HEIC as sources.
4. **P1.4, what asks a model.** Uses declared to the models module; absent without a model.
5. **P1.5, the video editor.** Frozen in Phase 1.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
