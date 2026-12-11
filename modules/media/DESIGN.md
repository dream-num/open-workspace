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
  original?: { type: SourceType; part: string; width: number; height: number };  // the picture that arrived, once a model made the source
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

**How large.** On a workspace server a source is held to the largest part a file takes, Drive's `files.maxPartMegabytes`, 50 MB by default, and refused with Drive's reason beyond it, as one its place has no room for is, both before the image file is made; 100 MB is the most the server reads of one, whatever the setting. A page without a server writes the picture into every save and takes 24 MB (`MAX_INLINE_BYTES`). In pixels both are held to 16384 on a side and 16384 by 8192 in all ([contracts/pictures.ts](contracts/pictures.ts)), what a canvas holds in every supported browser ([decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md), point 8).

The result is drawn in four steps, which the contract states for whoever draws it: the source upright, turned counterclockwise by `turns` quarter turns, turned clockwise by `angle` degrees around the frame's centre, and cut to the frame, whose sides are parallel to the result's. A frame never reaches beyond the picture, so a result has no empty corners; the frames that fit form a convex set, which is what lets a drag stop exactly at the edge (`limit`). The contract's functions are pure and are the same on both sides: the page uses them while a handle is dragged, and the server uses them to check what a program asks for.

Nothing is redrawn when the file is saved. Pixels are made in three places only: on the stage, in the small picture a file list shows (the file's `preview`, a data URL as Drive makes for an uploaded picture), and in an export. The three are drawn by one file, [contracts/draw.ts](contracts/draw.ts), which the page and the covers service both run.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Projects are the content of files in Drive. The module has no table of its own.
- An image file's picture is a part of that file in Drive (OD2), named by its content. When someone frees the file's space, the module tells Drive which part that is (`PARTS_IN_USE`), so it is never removed; an upload no editor opened yet has no answer and keeps everything.
- A file's versions are Drive's.

## How it works

- An upload is never changed in place: "Open with" makes an editor's file next to it.
- **Reading an upload** ([client/render.ts](client/render.ts)). The bytes are told apart by how they begin, not by the upload's name. PNG, JPEG, WebP, BMP and AVIF are kept as they are. An SVG is drawn to pixels once, at least 2048 pixels on its longer side, and kept as PNG. A moving picture, a kind the browser does not decode, and a picture beyond the limits above are refused with the reason, and are refused before the file is made: Drive asks the kind's `fromUpload` ([client/make.ts](client/make.ts)) first, so a refusal leaves no file that opens in nothing. A TIFF or a HEIC is made into an image file by the server there (`media.image.create`), since browsers but Safari read neither. The page refuses neither by itself: the server knows whether it has the service, and the service whether its operator added a reader for HEIC, and each refusal is worded for the person. On a server, someone who may edit the new file puts the bytes as its part ([client/editor.tsx](client/editor.tsx)), under the upload's name unless they were drawn from an SVG, and the content that names it is what the shell saves; a refusal of the part is shown as Drive words it. Someone who may only view the file reads the picture into the content for the page alone, and nothing is saved, as for any conversion they open.
- **The editor** ([client/editor.tsx](client/editor.tsx), [client/ImageEditor.tsx](client/ImageEditor.tsx), [client/store.ts](client/store.ts)). One store holds the file's content, the steps that can be taken back and the mode. The interface draws from it and the shell's menus and toolbar act on it. A drag shows each position and is kept as one step when the hand lets go. The picture is read from the part a version 2 file names (`readFilePart`, under the file's own access) and from the content of a version 1 file.
- **The upgrade, at the person's first save.** What an editor does while a file opens is not an edit (the editor shell, `platform/client-core/src/editor/Editor.tsx`): an opening saves nothing, so it records no version, moves no date, resets no approval, tells no `files.file.saved`, and leaves the revision another page or a program read as it was. `mount` starts the put of a version 1 file's picture as a part in the background and returns at once, so the menus come with the picture. Once the part has landed the store's content names it, and the person's next save writes version 2. An edit made before it has landed waits for it: the shell is told of it once the part has landed or failed, so that its save names the part when it can. Meanwhile the page warns before it closes, and leaving the editor or hiding the page hands the edit to the shell at once (`prepareSave`), which saves it as it is. Two people who open the file at once put the same bytes under the same name, and neither makes the other's page stale.
- **Export** runs in the browser: the result at its own size, as PNG, which keeps transparency, or as JPEG on white. A program's export is the server's (below).
- **As a picture elsewhere** ([client/picture.ts](client/picture.ts)). The `image` kind declares `picture`, which answers a file's result as a PNG under the person's own access. Whatever places pictures from Drive asks `isPicture(file)` and `readPicture(file)` of `@open-workspace/client-core/pictures`, which take uploaded pictures and image files alike. This is the seam for the shared picker (OD3) and Office's Insert › Image (OD4): a picker filters by the first and copies what the second answers into a part of its own file. Nothing calls them yet. A program uses `media.image.export` and gives the file it made.

## For programs

Five capabilities ([server/index.ts](server/index.ts), [server/pictures.ts](server/pictures.ts)), and three that ask a model ([below](#what-asks-a-model)), under the file's own access, over HTTP, MCP, the command line and flows.

| Capability | Does | Needs the covers service |
| --- | --- | --- |
| `media.image.get` | The state, without the source's bytes | No |
| `media.image.transform` | Sets quarter turns, an angle, a frame or a proportion | No |
| `media.image.reset` | Returns to the source as it arrived | No |
| `media.image.create` | A task: an image file from an uploaded picture or from bytes the call carries | Only for a TIFF, and for a HEIC with a reader its operator added |
| `media.image.export` | A task: the result as a PNG or a JPEG, a new file in Drive beside the image file or in a folder | Yes |

**Changing the frame.** What a call leaves out stays, turned with the picture and made smaller around its centre where it would leave it, as in the editor. A `base` revision makes a change hold only over what the caller read. A change is a save of a Drive file, told as `files.file.saved`.

**Reading the picture.** For a version 2 file the state's `source` names the part (`part`, the SHA-256 of its bytes) and its address (`url`, `/workspace-api/files/<id>/parts/<part>`): a program reads the picture with `drive.file.part.get` or a `GET` of the address, under Drive's rule for parts, and the state never carries it, in base64 or otherwise. That rule is the file's read access, and in a shared drive also the right to take a copy, as `drive.file.read` asks; `media.image.get` needs only read access, so a reader of a shared drive whose readers may not take a copy is told the part's name and address, gets 403 from the address, and gets no bytes. A version 1 file has neither until its first change.

**Making one without a browser.** The server reads a picture's type and upright size from its header, with the orientation a camera wrote into a JPEG ([contracts/pictures.ts](contracts/pictures.ts)), and decodes nothing. Everything that may refuse the picture comes before the file is made, the size of a part and the room for it among it (`checkPart` of the documents port); should a later step fail, the file goes to the trash, unless the task has gone to another attempt, which fills it. Where the covers service runs, the picture is drawn once small, so a header that promises more than the bytes hold is found out. A file Drive's Edit made holds its upload's bytes until an editor opens it: its state is read from their header, and the first change puts them as a part and writes version 2. One made from an SVG still waits for a browser, which draws it (`precondition_failed`).

**The export.** A queued task with three attempts on the `capabilities` queue. It needs the right to take a copy out of the file and to add to the folder, refuses as Drive's own copies do, passes on what the file said of its origin (BP65), and tells `media.image.exported`. While the service is busy or away the task waits and says so; a picture the service refuses ends it with the reason in `detail.picture`. A task that runs again finds the file it made.

**The decoder** is the optional covers service ([services/covers](../../services/covers/README.md#pictures), [decision 0103](../../docs/decisions/0103-pictures-drawn-by-the-covers-service.md)), reached at `WORKSPACE_COVERS_URL` ([server/renderer.ts](server/renderer.ts)). It is sent the bytes and the frame, never a name, a person or an address, and runs each picture in a process of its own within limits. A HEIC it reads only through a program its operator installed and named there ([HEIC](../../services/covers/README.md#heic)); the workspace has no setting for it and learns of it by asking, and without one `media.image.create` ends with `not_configured` and `detail.picture` `heic`.

**Small pictures.** After a program's change the file's `preview` is drawn again on the queue `pictures` (`media.image.thumbnail`) and kept through the documents port's `keepPreview`, only while the file is at the revision it was drawn for. It makes no version, moves no date and tells `files.file.changed` with `preview`, so open lists show it. Without the service the old one stays until a person next saves.

Events: `media.image.created`, `media.image.exported` and `media.image.edited` ([server/events.ts](server/events.ts)).

## What asks a model

P1.4, by [decision 0104](../../docs/decisions/0104-a-model-changes-a-picture.md). [server/changes.ts](server/changes.ts) declares it and [server/asks.ts](server/asks.ts) carries it out.

| Capability | Does | Use | Feature an administrator turns on |
| --- | --- | --- | --- |
| `media.image.background.remove` | Keeps the subject on a transparent background; `subject` says which | `media.background` | `media.backgroundRemoval` |
| `media.image.edit` | Changes the picture, or only `area`, as `prompt` says | `media.edit` | `media.imageEditing` |
| `media.image.text.set` | Replaces the text `find` with `text`, removes it when `text` is empty, adds `text` when `find` is left out | `media.edit` | `media.imageEditing` |

**One ask**, a task on the `capabilities` queue:

1. The file is opened for someone who may change it and take a copy of it, and is not protected. `area` is checked against the result.
2. The renderer draws what the model is sent: the result, or for a part a window around it with half the part's longer side as room, whole on a canvas of the nearest of three shapes ([contracts/asks.ts](contracts/asks.ts)). A mask is open where the part is.
3. `MODELS.draw` with the use. The models module applies the organization's choice of model, its policy on private connections, budgets and the monthly allowance of images, waits its queue, and asks the rights and the file's revision again before it sends.
4. The renderer makes the new picture: the place of the old one cut out of the answer, or the part laid over the old picture in its place with a soft edge of 2 to 24 pixels. The organization's mark is laid over it, and the bytes get their provenance (BP65).
5. The new picture is put as a part, the content names it as `source` and keeps `original`, the file is saved at the revision that was read, and the disclosure is recorded.

Nothing changes unless all of it succeeds. An event whose id the task determines is written with the save, so a task that runs again finds its change and asks no model twice.

**In the editor** ([client/changes.ts](client/changes.ts), [client/ChangeBar.tsx](client/ChangeBar.tsx)) the page calls the same capabilities. It saves what was edited first (the shell's `flush`), keeps the picture on the stage unedited while the model works, and takes over what the server saved as one step of Undo. The store's steps are whole contents, and a step with another picture reads its part again. Leaving the editor leaves the task to the server. The bar and the menu entries come once the capability catalog says a change is ready, and for nobody else.

## Interface

The video editor follows Google Vids; the image editor follows Google Pics ([decision 0092](../../docs/decisions/0092-image-editor-in-phase-1.md)). What was measured, and what differs and why, is in [docs/ui/media.md](../../docs/ui/media.md).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **An edit that waits for the part.** While it waits, the shell's badge still says the file is saved, since the shell has no state for a save an editor holds back; it lasts as long as the put, and the page warns before it closes meanwhile. A state for it in the editor shell would make it plain.
- **A file downloaded from Drive's list** leaves as its content, a `.univer.json` of the JSON (`save` in Drive's page), which now names the part and no longer carries the picture. The editor's File › Download (PNG, JPEG) is how a picture leaves; an organization's export takes the parts along.
- **The engine for transcoding**, with the video editor.
- **A picture from a HEIC or a TIFF grows as a PNG.** It keeps every pixel, and one of 48 megapixels can pass the 50 MB a part may have by default, which refuses it with Drive's reason. A JPEG would be smaller and lose a little; which is better is open until someone meets it.
- **An uploaded TIFF or HEIC has no small picture in the file grid**, since the page makes those and cannot decode one. Its image file has one. Drive could ask the covers service for it as it asks for a PDF's cover.
- **A vector picture a program gives** is refused: the covers service decodes none, so that nothing inside one is ever run or fetched on a server. A person's browser draws it.
- **The export's sizes.** The picture's own size only, as the page's. Google Pics also offers 2K and 4K, which need a model made for enlarging; the ones P1.4 asks draw at most 1536 pixels on a side.
- **A changed whole is as large as the model draws**, at most 1536 pixels on a side today, whatever the picture's size was; what was cropped away is not in it and comes back with Undo or a reset. An area edit keeps the frame's pixel dimensions. If either side exceeds 4096 pixels the task asks the user to crop the frame before sending anything to a model.
- **A model's change is one picture, not a layer.** The subject of a removed background is as the model drew it, not the original's pixels.
- **The visible mark is in the picture's pixels**, so a later crop can cut it off, and a later change sends it to the model as part of the picture. The provenance in the bytes and the file's record stay.
- **The file's record of AI stays after a reset**, since earlier pictures and versions of it stay in the file. Clearing it would need the record to follow versions.
- **Pictures a model made stay as parts of the file** after they were taken back, and count in its storage until the file is deleted: Drive removes no single part (OD2). Whatever would remove unused ones has to count `original` as used.
- **No setting of ours says that a provider may not train on what it is sent.** The organization's means are its choice of connection, the policy that keeps documents on private connections, and labels that forbid downloads; all three hold here.
