# Media editors: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## P1: Two editors

Needs: W5.

1. **P1.1, the image editor in the page.** The contract of the image file and its frame, with its tests; the Images app and the `image` kind; reading an upload; the Transform mode after Google Pics; undo and redo; PNG and JPEG export in the browser; the end-to-end test from Drive's "Edit" to a download.
2. **P1.2, the image file for programs.** The server module started; `media.image.get`, `media.image.transform` and `media.image.reset` on the documents port, checked by the contract's own functions, over HTTP, MCP, the command line and flows, tested over HTTP and MCP on both databases. The change is a save of a Drive file and is told by Drive's `files.file.saved`.
3. **OD2, the source as a part of the file** (a step of the package OD2 in the [roadmap](../../docs/roadmap.md#one-drive-and-one-set-of-people), [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4). Content version 2 names the part that holds the picture; version 1 is read for good. The page puts the picture as a part when it makes an image file from an upload, and, when someone who may edit a version 1 file opens it, puts its picture as a part without saving, so that the person's first save writes version 2; the server upgrades one on a program's change; `media.image.get` names the part and its address. Tested in the contract, over HTTP and MCP on both databases, and in Chrome. Needs OD1.
4. **P1.3, export on the server.** `media.image.export` and `media.image.create` as tasks, drawn by the optional covers service with the page's own drawing code ([decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md)); TIFF as a source, and HEIC where the service's operator added a reader for it; small pictures drawn again after a program's change; an image file made and changed without a browser; the seam for pickers; an upload the editor refuses leaves no file. Needs OD2. Its scenarios are below.
5. **P1.4, what asks a model.** Three steps, each with its capability, its place in the editor and its tests ([decision 0104](../../docs/decisions/0104-a-model-changes-a-picture.md)): removing the background (`media.image.background.remove`), a prompt for the picture or a part of it (`media.image.edit`), and text in the picture (`media.image.text.set`). Two uses declared to the models module, each with a feature of its own; absent without a model or without the covers service. Needs P1.3. Its scenarios are below. Upscaling is not part of it: the image models these uses ask draw at most 1536 pixels on a side, so it needs a model made for enlarging, with a use, an engine in the models module and limits of its own.
6. **P1.5, the video editor.** Frozen in Phase 1.

## Scenarios of P1.3

| Id | Scenario | Where it is tested |
| --- | --- | --- |
| P1.3-1 | A program makes an image file from an uploaded JPEG held on its side and reads the upright size; it turns and cuts it and exports a JPEG, over HTTP and over MCP. The export lies beside the image file, the events say what was made, and the service received the bytes and the frame alone | [media-pictures.test.ts](../../apps/api/src/media-pictures.test.ts), SQLite and PostgreSQL, with a stand-in for the service |
| P1.3-2 | A moving picture, broken base64, a file that is no picture and someone else's file are refused with the reason, and no file is left behind | The same |
| P1.3-3 | Without the service a PNG or JPEG still becomes an image file; a TIFF and an export answer `not_configured` with what is missing | The same |
| P1.3-4 | A file Drive's Edit made is read and changed by a program before anyone opens it | The same |
| P1.3-5 | The service's result is the page's download for the same file, with quarter turns, an angle and a frame | [tests/image-server.spec.ts](../../tests/image-server.spec.ts), Chrome and the real service |
| P1.3-6 | After a program's change the file grid shows the new small picture without a reload | The same |
| P1.3-7 | Edit on a TIFF opens it in the editor where the service runs, and says what is missing where it does not | The same |
| P1.3-8 | A picture over the limits, one that takes too long or too much memory, and broken bytes end with their reason, and the service goes on to the next | [services/covers/pictures.test.ts](../../services/covers/pictures.test.ts) |
| P1.3-10 | With a reader added to the service, a HEIC becomes an image file over HTTP and over MCP, and in the page by Edit, once and as a PNG, with a small picture; the upload stays as it arrived. Without one, and without the service, the refusal says that an administrator can add a reader or that the picture can be saved as JPEG or PNG | [media-pictures.test.ts](../../apps/api/src/media-pictures.test.ts), SQLite and PostgreSQL; [tests/image-server.spec.ts](../../tests/image-server.spec.ts), with a stand-in for the reader |
| P1.3-11 | The reader is called in one fixed way with an empty environment in a directory of its own; a picture taken on its side is turned once; a HEIC over the limits never reaches it; one that hangs, floods its output, takes too much memory, fails, or writes no picture or a link ends with the refusal, with all it started, and the next picture is drawn | [services/covers/pictures.test.ts](../../services/covers/pictures.test.ts), with stand-ins |
| P1.3-9 | An upload the editor refuses leaves no image file; Drive's viewer shows "No preview available" for a picture the browser cannot decode; an SVG has a small picture in the grid and its scripts never run | [tests/image-editor.spec.ts](../../tests/image-editor.spec.ts) |

## Scenarios of P1.4

| Id | Scenario | Where it is tested |
| --- | --- | --- |
| P1.4-1 | With the feature on, a background is removed over HTTP and over MCP: the picture as shown goes out, without what was cropped away; the new one carries its provenance and the organization's mark, the file says it contains AI-generated content, usage names the use and no word of the request, and reset returns to the picture that arrived | [media-changes.test.ts](../../apps/api/src/media-changes.test.ts), SQLite and PostgreSQL, with stand-ins for the model and the renderer |
| P1.4-2 | Someone who may not change the file or take a copy of it, a label that forbids downloads, an organization that keeps documents on its own servers and an allowance that is used up send nothing to a model; a file saved meanwhile is left as it was saved | The same |
| P1.4-3 | A change is cancelled while the model works and nothing has changed; a busy renderer is asked again and the model is not; an answer of another shape is refused | The same |
| P1.4-4 | Without a model or without the renderer no program is offered the capabilities and the editor shows nothing of them | The same; [tests/image-changes.spec.ts](../../tests/image-changes.spec.ts) |
| P1.4-5 | A part is changed as described: the mask leaves only it open, and it is laid back in its place over the untouched picture, which keeps its size. A part beyond the picture or too small is refused before anything is sent | [media-changes.test.ts](../../apps/api/src/media-changes.test.ts) |
| P1.4-6 | Text is replaced, removed and added, in a part or anywhere | The same |
| P1.4-7 | In the editor a person removes the background, cancels, selects an area and describes a change, changes text, takes a change back, and returns to the picture as it arrived; on a phone too | [tests/image-changes.spec.ts](../../tests/image-changes.spec.ts), Chrome, the real covers service and a stand-in for the model |
| P1.4-8 | The renderer lays a part over a picture with a soft edge, replaces what was see-through there and leaves every pixel outside it as it was | [services/covers/pictures.test.ts](../../services/covers/pictures.test.ts) |

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
