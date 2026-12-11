# Media editors: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## The image file

Two file kinds, `image` and `video`, each with an editor in the editor shell. Only `image` is built.

An image file is made from an uploaded picture. Drive's "Edit" on a picture adds the file next to the upload, holding the upload's bytes; on first open the shell hands them to the editor's `exchange.importFile`, and what that answers becomes the file's content ([extending](../../docs/guides/extending.md#an-app-that-makes-files)). The upload stays as it is.

The content is the contract's `ImageDocument` ([contracts/image.ts](contracts/image.ts)):

```ts
interface ImageDocument {
  version: 2;
  source: { type: SourceType; part: string; width: number; height: number };  // the picture as it arrived: a part of this file
  transform: { turns: 0 | 1 | 2 | 3; angle: number; frame: { cx: number; cy: number; width: number; height: number } };
}
```

**Where the picture's bytes are** (OD2, [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 4). They are a part of the image file ([Drive's file parts](../drive/DESIGN.md#file-parts-od1)): bytes the file owns beside its content, written once under their SHA-256, which is the part's name the content keeps. The part is copied with the file, counted in its storage, read under its access and removed only with it. So a save carries the frame and a few hundred bytes, not the picture, and a copy of the file opens with its picture.

Version 1 kept the bytes inside the content, in base64 (`InlineImageDocument`: `source.data` in place of `source.part`). Such files are read for good, as stored data requires ([decision 0075](../../docs/decisions/0075-trial-internet-stored-data-imports-data-nodes.md)), and move forward as they are used, on both databases alike since the content is the same JSON in either:

| Who | Version 1 file | Result |
| --- | --- | --- |
| Someone who may edit it opens it, on a server | The editor puts the source as a part in the background and saves nothing; the person's first save writes version 2 naming it | Version 1 until that save, then version 2; the frame and the picture's size stay |
| A program changes it (`media.image.transform`, `media.image.reset`) | The server puts the source as a part, then saves the change as version 2 | Version 2 |
| Someone who may only view it, a program that only reads it, a presentation | Nothing is put or saved | Version 1, read as before |
| Anything refuses the part (the largest part, the quota, a lock) | The person's save or the program's change is saved as version 1, as it would have been | Version 1; the next opening or change tries again |
| Someone who may edit it opens it and changes nothing | The part is put and nothing is saved | Version 1, read as before. The part stays with the file, unnamed, until a save names it or the file is deleted, and counts in its storage meanwhile |

A page without a server has no parts and still writes version 1; such files are upgraded once they are on a server and saved there. The contract's pure functions say which version a content is (`isInline`), make a new content from a part (`partDocument`) and upgrade one (`upgraded`), which changes where the bytes are and nothing else.

**How large.** A source is held to 24 MB (`MAX_SOURCE_BYTES`), as before. As a part it is also held to the largest part a file takes, Drive's `files.maxPartMegabytes`, 50 MB by default, so the 24 MB is the limit that applies unless an organization lowers that setting below it; then a larger picture is refused with Drive's reason, and a version 1 file over it stays version 1.

The result is drawn in four steps, which the contract states for whoever draws it: the source upright, turned counterclockwise by `turns` quarter turns, turned clockwise by `angle` degrees around the frame's centre, and cut to the frame, whose sides are parallel to the result's. A frame never reaches beyond the picture, so a result has no empty corners; the frames that fit form a convex set, which is what lets a drag stop exactly at the edge (`limit`). The contract's functions are pure and are the same on both sides: the page uses them while a handle is dragged, and the server uses them to check what a program asks for.

Nothing is redrawn when the file is saved. Pixels are made in three places only: on the stage, in the small picture a file list shows (the file's `preview`, a data URL as Drive makes for an uploaded picture), and in an export.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Projects are the content of files in Drive. The module has no table of its own.
- An image file's picture is a part of that file in Drive (OD2), named by its content. When someone frees the file's space, the module tells Drive which part that is (`PARTS_IN_USE`), so it is never removed; an upload no editor opened yet has no answer and keeps everything.
- A file's versions are Drive's.

## How it works

- An upload is never changed in place: "Open with" makes an editor's file next to it.
- **Reading an upload** ([client/render.ts](client/render.ts)). The bytes are told apart by how they begin, not by the upload's name. PNG, JPEG, WebP, BMP and AVIF are kept as they are. An SVG is drawn to pixels once, at least 2048 pixels on its longer side, and kept as PNG. A moving picture, a kind the browser does not decode, and a picture beyond 24 MB or beyond what a canvas holds are refused with the reason. On a server, someone who may edit the new file puts the bytes as its part ([client/editor.tsx](client/editor.tsx)), under the upload's name unless they were drawn from an SVG, and the content that names it is what the shell saves; a refusal of the part is shown as Drive words it. Someone who may only view the file reads the picture into the content for the page alone, and nothing is saved, as for any conversion they open.
- **The editor** ([client/editor.tsx](client/editor.tsx), [client/ImageEditor.tsx](client/ImageEditor.tsx), [client/store.ts](client/store.ts)). One store holds the file's content, the steps that can be taken back and the mode. The interface draws from it and the shell's menus and toolbar act on it. A drag shows each position and is kept as one step when the hand lets go. The picture is read from the part a version 2 file names (`readFilePart`, under the file's own access) and from the content of a version 1 file.
- **The upgrade, at the person's first save.** What an editor does while a file opens is not an edit (the editor shell, `platform/client-core/src/editor/Editor.tsx`): an opening saves nothing, so it records no version, moves no date, resets no approval, tells no `files.file.saved`, and leaves the revision another page or a program read as it was. `mount` starts the put of a version 1 file's picture as a part in the background and returns at once, so the menus come with the picture. Once the part has landed the store's content names it, and the person's next save writes version 2. An edit made before it has landed waits for it: the shell is told of it once the part has landed or failed, so that its save names the part when it can. Meanwhile the page warns before it closes, and leaving the editor or hiding the page hands the edit to the shell at once (`prepareSave`), which saves it as it is. Two people who open the file at once put the same bytes under the same name, and neither makes the other's page stale.
- **Export** runs in the browser: the result at its own size, as PNG, which keeps transparency, or as JPEG on white.

## For programs

Three capabilities on the documents port ([server/index.ts](server/index.ts)), under the file's own access: `media.image.get` answers the state without the source's bytes, `media.image.transform` sets quarter turns, an angle, a frame or a proportion, and `media.image.reset` returns to the source as it arrived. What a call leaves out stays, turned with the picture and made smaller around its centre where it would leave it, as in the editor. A `base` revision makes a change hold only over what the caller read. The module declares no event of its own: setting a frame is a save of a Drive file, told as `files.file.saved`.

For a version 2 file the state's `source` names the part (`part`, the SHA-256 of its bytes) and its address (`url`, `/workspace-api/files/<id>/parts/<part>`): a program reads the picture with `drive.file.part.get` or a `GET` of the address, under Drive's rule for parts, and the state never carries it, in base64 or otherwise. That rule is the file's read access, and in a shared drive also the right to take a copy, as `drive.file.read` asks; `media.image.get` needs only read access, so a reader of a shared drive whose readers may not take a copy is told the part's name and address, gets 403 from the address, and gets no bytes. A version 1 file has neither until its first change. The size a frame is checked against is read from the content; nothing on the server decodes the picture.

## Interface

The video editor follows Google Vids; the image editor follows Google Pics ([decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md)). What was measured, and what differs and why, is in [docs/ui/media.md](../../docs/ui/media.md).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **An image file a program made is read by a person's browser first.** Until someone opens it, its content is the upload's bytes and it has no frame to set. With parts the server could make the content itself from bytes a program puts as a part of an image file (`drive.file.part.put`), with no browser: it needs the picture's upright size, which means reading the size from each format's header and the orientation a camera wrote into a JPEG's EXIF, or the decoder of P1.3. Not built here: it is not small, and it belongs with P1.3. A program can already write version 2 content naming a part it put, through Drive's content route (`PUT /workspace-api/files/<id>/content`, which stands for `drive.file.update`); the size it states is then trusted and the editor draws the picture at that size, as with a version 1 content.
- **Decision 0093 says the 24 MB limit goes.** It stays for now because the brief of this step asked to keep it. Its reasons hold for a page without a server, which still writes version 1 and so carries the picture in every save; on a server the content no longer carries the picture, and the canvas's own limits (16384 pixels on a side, and an area) count pixels, not bytes, so the limit could follow the largest part there (`partsHere()`). Raising it on a server is a small change, best made with the decoder of P1.3, which can read what a canvas cannot.
- **An edit that waits for the part.** While it waits, the shell's badge still says the file is saved, since the shell has no state for a save an editor holds back; it lasts as long as the put, and the page warns before it closes meanwhile. A state for it in the editor shell would make it plain.
- **A file downloaded from Drive's list** leaves as its content, a `.univer.json` of the JSON (`save` in Drive's page), which now names the part and no longer carries the picture. The editor's File › Download (PNG, JPEG) is how a picture leaves; an organization's export takes the parts along.
- **The engine for transcoding, and the decoder for export on the server.**
- **TIFF and HEIC**, which Google Pics (TIFF) and Drive's viewer (both) show and browsers do not decode: they wait for the server's decoder.
