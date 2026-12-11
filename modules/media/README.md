# Media editors

An image editor and a video editor, as ordinary apps that make files.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | EXT-04, DRV-05 |
| Read first | [Guide: adding apps](../../docs/guides/extending.md), [Decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md), [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) |
| Depends on | `platform/*`, `modules/drive`, `engines/` |
| Today | The image editor in the page: `contracts/` holds the image file and the rules of its frame, and `client/` the Images app with the `image` kind, made from an uploaded picture by Drive's "Edit". It sets the frame (proportions with a lock, corner handles, a rotation ruler, quarter turns, Reset, undo and redo) and downloads the result as PNG or JPEG, all in the browser. On a workspace server the picture's bytes are a part of the image file, which the content names (content version 2, OD2, [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md)); a file of version 1, which keeps them inside its content, is still read. When someone who may edit it opens it, the page puts the picture as a part in the background and saves nothing, and that person's first save writes version 2; a program's change upgrades it too. `server/` serves the same file to programs: `media.image.get`, `media.image.transform` and `media.image.reset`, over HTTP, MCP, the command line and flows, checked by the contract's own rules; `get` names the part and its address, never the bytes; a change is a save of the file, which Drive tells as `files.file.saved`. A file a program made is read by a person's browser first, and nothing is drawn on the server yet. The video editor is frozen ([decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md)). |

## Owns

- The two editors in the editor shell
- The image file: its content and the rules of its frame ([contracts/image.ts](contracts/image.ts))
- Transcoding and export on the worker, in a Rust engine

## Offers to others

- Two resource types with their openers

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1.1 | The image editor on uploaded pictures, in the page: the `image` kind, the frame, PNG and JPEG export in the browser | done: [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) passes in Chrome on the production build |
| P1.2 | The image file for programs: `media.image.get`, `media.image.transform` and `media.image.reset` over HTTP, MCP, the command line and flows; the server module started | done: [media-image.test.ts](../../apps/api/src/media-image.test.ts) passes over HTTP and MCP on SQLite and PostgreSQL |
| OD2 | The source as a part of the image file ([decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4): content version 2 names the part, version 1 is read for good and upgraded, `media.image.get` names the part and never sends its bytes. A step of the package OD2 in the [roadmap](../../docs/roadmap.md#one-drive-and-one-set-of-people) | done: [image.test.ts](contracts/image.test.ts), [media-image.test.ts](../../apps/api/src/media-image.test.ts) over HTTP and MCP on SQLite and PostgreSQL, [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) in Chrome |
| OD2, step 4 | Which part an image file's content uses, answered for Drive when someone frees the file's space (`PARTS_IN_USE`, `server/index.ts`) | done: OD2-AT-25 in `apps/api/src/file-space.test.ts` on SQLite and PostgreSQL |
| P1.3 | Export on the server, as a task: the decoder chosen by the license rule, or the first engine | planned |
| P1.4 | What asks a model: removing the background, a prompt for the picture or a part of it | planned |
| P1.5 | The video editor; a media engine on the worker | frozen by [decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An upload is not changed in place: editing makes a file next to it
- An image file keeps its source as it arrived. Editing changes the frame, never the source's pixels
- On a workspace server a new image file keeps its source's bytes as a part of the file, never as base64 inside its content; only a page without a server makes files of version 1 (decision 0093, point 1)
- What draws an image file draws by the four steps the contract states, so the page, an export and a later engine give the same picture
