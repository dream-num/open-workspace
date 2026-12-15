# Media editors

The image editor opens from Drive without a separate Images tile in the app launcher. Existing links to image files still open the editor. Applications that insert pictures share a crop and rotation step.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | EXT-04, DRV-05 |
| Read first | [Guide: adding apps](../../docs/guides/extending.md), [Decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md), [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md) |
| Depends on | `platform/*`, `modules/drive`, `engines/` |
| Today | The image editor in the page: `contracts/` holds the image file and the rules of its frame, and `client/` the `image` kind, available through Drive and the shared picker without a separate launcher entry, made from an uploaded picture by Drive's "Edit". It sets the frame (proportions with a lock, corner handles, a rotation ruler, quarter turns, Reset, undo and redo) and downloads the result as PNG or JPEG, all in the browser. On a workspace server the picture's bytes are a part of the image file, which the content names (content version 2, OD2, [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md)); a file of version 1, which keeps them inside its content, is still read. When someone who may edit it opens it, the page puts the picture as a part in the background and saves nothing, and that person's first save writes version 2; a program's change upgrades it too. `server/` serves the same file to programs: `media.image.get`, `media.image.transform` and `media.image.reset`, over HTTP, MCP, the command line and flows, checked by the contract's own rules; `get` names the part and its address, never the bytes; a change is a save of the file, which Drive tells as `files.file.saved`. P1.3: a program makes an image file from a picture (`media.image.create`) and writes its result into Drive (`media.image.export`), both as tasks; the optional [covers service](../../services/covers/README.md#pictures) decodes and draws for it with the page's own drawing code ([decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md)), draws a file's small picture again after a program's change, and turns a TIFF into the PNG its image file keeps, and a HEIC too where whoever runs the service added a reader for it; without one the page and the capability say so. P1.4: where an administrator turned it on, an image model removes the background, changes the picture or a selected part as described, and changes text in it (`media.image.background.remove`, `media.image.edit`, `media.image.text.set`), as tasks a person starts from the bar under the picture or the Image menu and can cancel and take back; the picture that arrived stays in the file. The video editor is frozen ([decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md)). |

## Owns

- The two editors in the editor shell
- The image file: its content and the rules of its frame ([contracts/image.ts](contracts/image.ts))
- What a result is drawn by, for the page and the server ([contracts/draw.ts](contracts/draw.ts)); transcoding of video on the worker, later

## Offers to others

- Two resource types with their openers

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1.1 | The image editor on uploaded pictures, in the page: the `image` kind, the frame, PNG and JPEG export in the browser | done: [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) passes in Chrome on the production build |
| P1.2 | The image file for programs: `media.image.get`, `media.image.transform` and `media.image.reset` over HTTP, MCP, the command line and flows; the server module started | done: [media-image.test.ts](../../apps/api/src/media-image.test.ts) passes over HTTP and MCP on SQLite and PostgreSQL |
| OD2 | The source as a part of the image file ([decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4): content version 2 names the part, version 1 is read for good and upgraded, `media.image.get` names the part and never sends its bytes. A step of the package OD2 in the [roadmap](../../docs/roadmap.md#one-drive-and-one-set-of-people) | done: [image.test.ts](contracts/image.test.ts), [media-image.test.ts](../../apps/api/src/media-image.test.ts) over HTTP and MCP on SQLite and PostgreSQL, [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) in Chrome |
| OD2, step 4 | Which part an image file's content uses, answered for Drive when someone frees the file's space (`PARTS_IN_USE`, `server/index.ts`) | done: OD2-AT-25 in `apps/api/src/file-space.test.ts` on SQLite and PostgreSQL |
| P1.3 | Export on the server, as a task: `media.image.export` and `media.image.create`, drawn by the optional covers service ([decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md)); TIFF as a source; small pictures after a program's change ([scenarios](PLAN.md#scenarios-of-p13)) | in progress on `wp/p1-3-image-on-server` |
| P1.4 | What asks a model: removing the background, a prompt for the picture or a part of it, text in the picture ([decision 0104](../../docs/decisions/0104-a-model-changes-a-picture.md), [scenarios](PLAN.md#scenarios-of-p14)) | in progress on `wp/p1-4-image-models` |
| P1.5 | The video editor; a media engine on the worker | frozen by [decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An upload is not changed in place: editing makes a file next to it
- An image file keeps its source as it arrived. Editing changes the frame, never the source's pixels; what a model makes is another picture in the file, and the content keeps naming the one that arrived (decision 0104)
- Nothing here calls a model but through the models module, and only what a person sees is sent. Without a model the editor shows no control, notice or menu entry for one
- On a workspace server a new image file keeps its source's bytes as a part of the file, never as base64 inside its content; only a page without a server makes files of version 1 (decision 0093, point 1)
- What draws an image file draws with [contracts/draw.ts](contracts/draw.ts), so the page and an export on the server give the same picture
- The server decodes no picture in its own process: it reads headers, and the covers service decodes (decision 0103)
