# Media editors: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## P1: Two editors

Needs: W5.

1. **P1.1, the image editor in the page.** The contract of the image file and its frame, with its tests; the Images app and the `image` kind; reading an upload; the Transform mode after Google Pics; undo and redo; PNG and JPEG export in the browser; the end-to-end test from Drive's "Edit" to a download.
2. **P1.2, the image file for programs.** The server module started; `media.image.get`, `media.image.transform` and `media.image.reset` on the documents port, checked by the contract's own functions, over HTTP, MCP, the command line and flows, tested over HTTP and MCP on both databases. The change is a save of a Drive file and is told by Drive's `files.file.saved`.
3. **OD2, the source as a part of the file** (a step of the package OD2 in the [roadmap](../../docs/roadmap.md#one-drive-and-one-set-of-people), [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4). Content version 2 names the part that holds the picture; version 1 is read for good. The page puts the picture as a part when it makes an image file from an upload, and, when someone who may edit a version 1 file opens it, puts its picture as a part without saving, so that the person's first save writes version 2; the server upgrades one on a program's change; `media.image.get` names the part and its address. Tested in the contract, over HTTP and MCP on both databases, and in Chrome. Needs OD1.
4. **P1.3, export on the server.** `media.image.export` as a task; the decoder by the license rule or as the first engine; TIFF and HEIC as sources.
5. **P1.4, what asks a model.** Uses declared to the models module; absent without a model.
6. **P1.5, the video editor.** Frozen in Phase 1.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
