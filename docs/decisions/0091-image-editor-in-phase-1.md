# 0091 The image editor is built in Phase 1, after Google Pics; the video editor stays frozen

Date: 2026-12-10. Status: accepted, by the owner. Amends [decision 0084](0084-phase-1-boundary.md), section 3. Extends [decision 0003](0003-requirements-baseline.md) (media editors as ordinary modules) and [decision 0073](0073-business-plus-scope.md).

## Context

Decision 0084 froze `modules/media` for Phase 1. Since then the product the default client follows changed: Google Pics became generally available in Business Standard and Plus on 2026-09-01, and Google Drive's viewer now offers "Edit with Google Pics" on every picture. Drive's viewer itself still has no editing: its File, View, Insert and Tools menus hold opening, sharing, downloading, approvals, zoom, comments and Gemini, and nothing that changes the picture. So "editing a picture in Drive" is a parity gap with the edition this project follows, and it is the image editor's to close.

Measured on 2026-12-10 in the Business Plus test organization ([ui/media.md](../ui/media.md#the-image-editor-compared-with-google-pics)):

- "Edit with Google Pics" adds a Google Pics file next to the picture, named after it, and opens it in a new tab. The uploaded picture is not changed. Every click adds another file.
- Pics' "Transform" mode sets a frame: proportions (16:9, 4:3, 3:2, 5:4, 1:1 and more, with a lock), a handle at each corner, a rotation ruler from -90 to +90 degrees, a quarter turn counterclockwise, Reset and Done.
- Everything else Pics does to a picture asks a model: a prompt for the whole picture, a prompt for a selected object or area, text in the picture, Remove background, and upscaling to 2K or 4K on export. It has no brightness, contrast or filter controls.

## Decision

1. **The image editor is taken out of the freeze; the video editor is not.** `modules/media` builds the image editor in Phase 1. Google Vids stays out of scope by decision 0073, and no video work starts.
2. **It follows Google Pics, not the editor of Google Photos.** Photos is not part of Workspace and was never measured. [ui/references.md](../ui/references.md) names Pics.
3. **An image file is a file of its own kind, `image`, made next to the upload.** This is what the platform already offers an editor of uploads ([extending](../guides/extending.md#an-app-that-makes-files)) and what Google does. The upload is never changed.
4. **Editing does not redraw the picture.** The file keeps the source as it arrived and a frame over it ([the contract](../../modules/media/contracts/image.ts)): quarter turns, an angle, and the part shown. Pixels are made only when the result is shown or exported, so an edit is always taken back and the file's versions are Drive's own.
5. **The first step needs no model and no server engine.** Setting the frame and exporting PNG or JPEG run in the browser. The server's part of the first package is data only: reading an image file's state and setting or resetting its frame, as capabilities. Exporting on the server, for programs, needs a decoder and waits for the package that chooses one by [decision 0019](0019-licenses.md) and [decision 0016](0016-heavy-work-optional-and-queued.md).
6. **The steps that ask a model come after**, through uses the models module declares, and are absent where no model is configured (decision 0054, P.3).
7. **The stage of a decision it serves is `prepare`** (decision 0084, section 5): a picture is cut to what a brief, a document or a slide needs before it is attached as material.

## What differs from Google, on purpose

- **Drive asks before it adds the file.** "Edit" on a picture opens the same "Create editable copy?" dialog as on an Office or PDF upload. Google adds a file at every click without asking, which leaves copies behind; the owner chose to keep the dialog (2026-12-10).
- **More kinds of picture, fewer in one case.** Pics takes JPEG, PNG, BMP and TIFF. The image editor takes what a browser decodes: PNG, JPEG, WebP, BMP, AVIF, and SVG, which is drawn to pixels once. It does not take TIFF or HEIC, which browsers do not decode, nor a moving picture (GIF, animated PNG, WebP or AVIF), of which only the first frame would be kept. Each refusal says why.
- **PNG beside JPEG.** Pics downloads JPEG only. The image editor also writes PNG, which keeps transparency.

## Alternatives refused

- **Editing inside Drive's viewer.** Drive would have to know what an editor is made of, and Google's viewer has no editing to follow.
- **Changing the upload's bytes in place.** Drive keeps a version's hash and size, not its former bytes, so an edit could not be taken back; and an upload is by rule not changed ([media](../../modules/media/README.md#rules-here)).
- **Keeping only the result.** Every further edit would recompress the picture and Reset would have nothing to return to.
