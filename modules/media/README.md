# Media editors

An image editor and a video editor, as ordinary apps that make files.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | EXT-04, DRV-05 |
| Read first | [Guide: adding apps](../../docs/guides/extending.md), [Decision 0091](../../docs/decisions/0091-image-editor-in-phase-1.md), [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) |
| Depends on | `platform/*`, `modules/drive`, `engines/` |
| Today | The image editor in the page: `contracts/` holds the image file and the rules of its frame, and `client/` the Images app with the `image` kind, made from an uploaded picture by Drive's "Edit". It sets the frame (proportions with a lock, corner handles, a rotation ruler, quarter turns, Reset, undo and redo) and downloads the result as PNG or JPEG, all in the browser. `server/` serves the same file to programs: `media.image.get`, `media.image.transform` and `media.image.reset`, over HTTP, MCP, the command line and flows, checked by the contract's own rules; a change is a save of the file, which Drive tells as `files.file.saved`. A file a program made is read by a person's browser first, and nothing is drawn on the server yet. The video editor is frozen ([decision 0091](../../docs/decisions/0091-image-editor-in-phase-1.md)). |

## Owns

- The two editors in the editor shell
- The image file: its content and the rules of its frame ([contracts/image.ts](contracts/image.ts))
- Transcoding and export on the worker, in a Rust engine

## Offers to others

- Two resource types with their openers

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1.1 | The image editor on uploaded pictures, in the page: the `image` kind, the frame, PNG and JPEG export in the browser | in progress (`wp/p1-image-editor`): built; [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) passes in Chrome against the development page, and has not run on the production build or with the whole suite yet |
| P1.2 | The image file for programs: `media.image.get`, `media.image.transform` and `media.image.reset` over HTTP, MCP, the command line and flows; the server module started | in progress (`wp/p1-image-editor`): built; [media-image.test.ts](../../apps/api/src/media-image.test.ts) passes over HTTP and MCP on SQLite and PostgreSQL |
| P1.3 | Export on the server, as a task: the decoder chosen by the license rule, or the first engine | planned |
| P1.4 | What asks a model: removing the background, a prompt for the picture or a part of it | planned |
| P1.5 | The video editor; a media engine on the worker | frozen by [decision 0091](../../docs/decisions/0091-image-editor-in-phase-1.md) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An upload is not changed in place: editing makes a file next to it
- An image file keeps its source as it arrived. Editing changes the frame, never the source's pixels
- What draws an image file draws by the four steps the contract states, so the page, an export and a later engine give the same picture
