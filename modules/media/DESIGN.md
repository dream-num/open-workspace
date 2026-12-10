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
  version: 1;
  source: { type: SourceType; data: string; width: number; height: number };  // the picture as it arrived, in base64
  transform: { turns: 0 | 1 | 2 | 3; angle: number; frame: { cx: number; cy: number; width: number; height: number } };
}
```

The result is drawn in four steps, which the contract states for whoever draws it: the source upright, turned counterclockwise by `turns` quarter turns, turned clockwise by `angle` degrees around the frame's centre, and cut to the frame, whose sides are parallel to the result's. A frame never reaches beyond the picture, so a result has no empty corners; the frames that fit form a convex set, which is what lets a drag stop exactly at the edge (`limit`). The contract's functions are pure and are the same on both sides: the page uses them while a handle is dragged, and the server uses them to check what a program asks for.

Nothing is redrawn when the file is saved. Pixels are made in three places only: on the stage, in the small picture a file list shows (the file's `preview`, a data URL as Drive makes for an uploaded picture), and in an export.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Projects are the content of files in Drive. The module has no table of its own.
- A file's versions are Drive's.

## How it works

- An upload is never changed in place: "Open with" makes an editor's file next to it.
- **Reading an upload** ([client/render.ts](client/render.ts)). The bytes are told apart by how they begin, not by the upload's name. PNG, JPEG, WebP, BMP and AVIF are kept as they are. An SVG is drawn to pixels once, at least 2048 pixels on its longer side, and kept as PNG. A moving picture, a kind the browser does not decode, and a picture beyond 24 MB or beyond what a canvas holds are refused with the reason.
- **The editor** ([client/editor.tsx](client/editor.tsx), [client/ImageEditor.tsx](client/ImageEditor.tsx), [client/store.ts](client/store.ts)). One store holds the file's content, the steps that can be taken back and the mode. The interface draws from it and the shell's menus and toolbar act on it. A drag shows each position and is kept as one step when the hand lets go.
- **Export** runs in the browser: the result at its own size, as PNG, which keeps transparency, or as JPEG on white.

## For programs

Three capabilities on the documents port ([server/index.ts](server/index.ts)), under the file's own access: `media.image.get` answers the state without the source's bytes, `media.image.transform` sets quarter turns, an angle, a frame or a proportion, and `media.image.reset` returns to the source as it arrived. What a call leaves out stays, turned with the picture and made smaller around its centre where it would leave it, as in the editor. A `base` revision makes a change hold only over what the caller read. The module declares no event of its own: setting a frame is a save of a Drive file, told as `files.file.saved`.

## Interface

The video editor follows Google Vids; the image editor follows Google Pics ([decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md)). What was measured, and what differs and why, is in [docs/ui/media.md](../../docs/ui/media.md).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **Where the source is kept.** It travels inside the file's content, in base64, so every save sends it again and a source is held to 24 MB. Keeping it in the store of bytes, with the content naming it, needs a way for an editor's file to own bytes beside its snapshot, which the platform does not offer an app yet.
- **An image file a program made is read by a person's browser first.** Until someone opens it, its content is the upload's bytes and it has no frame to set. The server needs the picture's size to make the content itself: by reading the size from the bytes, or by the decoder of P1.3.
- **The engine for transcoding, and the decoder for export on the server.**
- **TIFF and HEIC**, which Google Pics (TIFF) and Drive's viewer (both) show and browsers do not decode: they wait for the server's decoder.
