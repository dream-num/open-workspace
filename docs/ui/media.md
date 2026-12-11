# Media, compared with Google Vids

The media module ([modules/media](../../modules/media/README.md)) has an image editor and a video editor. The video editor follows Google Vids. This page holds Vids' measures for whoever builds it.

Read from Google Vids in the owner's Business Plus test organization ([references.md](references.md), rule 7) on 2026-11-23 at 1868×1097 CSS pixels, light theme. A blank video was created; nothing else in the account is recorded.

## The home page

| Part | Google Vids |
| --- | --- |
| Address | `docs.google.com/videos/…`, beside Docs, Sheets and Slides |
| Get started | Centred over a light band: tonal pills Blank video, Record, Upload and Templates, then four cards with a picture each: Create AI videos, AI avatar, Docs to video, Slides to video |
| Recent videos | The editors' list: "Owned by anyone ▾", list or grid, sort, folder. Empty: a white card "No videos yet" with "Create a new video below to get started" |

## The editor

| Part | Google Vids |
| --- | --- |
| Title bar | The editors' bar: the Vids mark, "Untitled video" with a star, the menus File, Edit, View, Insert, Format, Scene, Arrange, Tools, Help; at the right comments, "▷ Play" as an outlined pill 92×40 (1px `#747775`, 500 14px/16px), Share as a tonal split button, and the account |
| Toolbar | The editors' toolbar row: Menus search, +, undo and redo, zoom ("Fit"), select, comment, the video size ("16:9 ▾"), background and the other object tools |
| Stage | A white 16:9 canvas centred on `#f8fafd`, with a drag handle under it that resizes the timeline |
| Right rail | A vertical pill 68px wide on `#f8fafd`, radius 9999px, of icon buttons 60×32 (radius 16px, `#444746`) with 500 12px/16px `#444746` labels under each: AI Video, Avatar, Voiceover, Music, Image, Record, Assets, Stock, Captions, Text, Templates, Shapes |
| Timeline | A panel 222px high across the bottom on `#f0f4f9`, radius 16px, padding 0 8px: "Hide timing" as a tonal pill 131×40 on `#d3e3fd`; the transport in the middle (back to start, a 48×40 `#0b57d0` play pill, "00:00.0 / 00:05.0" in 500 12px/16px); fit and a zoom slider at the right. Below, the scenes as 16:9 cards (the current one outlined in blue, "This scene has no objects." 500 11px under an empty one) with the playhead marker above, and a 40×40 "+" for a new scene on `#a8c7fa` (`#0842a0`), radius 12px, with a shadow |

## Not measured

The panels behind the rail (AI Video, Avatar, Voiceover, Music and the rest), a video with scenes and media, playback, export, and a narrow window. The image editor's reference, the editor of Google Photos, is not part of Workspace and was not measured.

## The image editor, compared with Google Pics

The image editor follows Google Pics ([decision 0092](../decisions/0092-image-editor-in-phase-1.md)). Read from Google Drive and Google Pics in the Business Plus test organization ([references.md](references.md), rule 7) on 2026-12-10, in a window 1440 CSS pixels wide, dark as Pics is. One test picture was uploaded and opened; nothing else in the account is recorded.

### Where it starts: Drive's viewer

| Part | Google Drive | Here |
| --- | --- | --- |
| The entry | At the top right of the viewer, before Share: an outlined split pill, "Edit with Google Pics" with the Pics mark, and a caret. The caret opens "Open in new tab", then "Connected apps" (Google Pics), "Suggested third-party apps" and "Connect more apps" | The viewer's primary "Edit" button, a split button when several apps can open the upload, as for Office and PDF uploads |
| What a click does | Adds a Google Pics file next to the picture, named after it without its extension, and opens it in a new tab. Every click adds another file. The picture is not changed | Opens "Create editable copy?" first, then adds the image file next to the picture and opens it in the same tab. The owner kept the dialog (decision 0092). A picture the editor cannot open is refused in the dialog with the reason, and no file is added. A TIFF becomes a PNG on the server first, the dialog saying "Creating…" meanwhile; without the picture service the dialog says what is missing. A HEIC opens the same way where the service's operator added a reader for it, and is otherwise refused with what can be done ([decision 0100](../decisions/0100-pictures-drawn-by-the-covers-service.md)). Google Pics' handling of both was not measured |
| The viewer's own menus | File (Open, Share, Download, Approvals, Rename, Move, Add to starred, Details, Security limitations, Print), View (Comments, Zoom, Full screen), Insert (Add a comment), Tools (Ask Gemini, Manage notifications). Nothing changes the picture | Not compared here; the viewer is recorded in [drive.md](drive.md) |

### The editor

| Part | Google Pics | Here |
| --- | --- | --- |
| Title bar | The Pics mark, the name (click to rename), a 24px menu button and the save state ("Saved to Drive"). The menu: New, Open, Make a copy, Move to trash, Version history, Print, Help, Accessibility, Feedback | The editor shell's title bar and its File menu: Make a copy, Download (PNG, JPEG), Rename, Move, Move to trash, Details. Version history and Print are not offered yet |
| Tools | One pill centred in the bar: Undo and Redo (32×32, radius 4px), a zoom tool, the zoom ("Fit"), the frame's proportion with a crop glyph ("Custom", 107×32), "Add" and "Refine". At the right, round 40×40 buttons: New image, Export, Copy to clipboard, Share | The shell's toolbar: Undo, Redo, "Crop and rotate" with the crop glyph, and the quarter turn. Zoom is in the View menu. Download is the title bar's action |
| Add | Generate with Gemini, Upload from computer, Add from Drive, Import from Photos | Not built: an image file holds one picture |
| Refine | Remove background | "Remove background", a chip under the picture and an entry of the Image menu. Only where the workspace has a model for it ([decision 0101](../decisions/0101-a-model-changes-a-picture.md)) |
| Export | Three sizes: the picture's own ("1600 × 1000, Original size"), 2K and 4K, the latter two "Upscale with Gemini". JPEG | The picture's own size, as PNG or JPEG. No upscaling: the image models behind the common interface draw at most 1536 pixels on a side ([decision 0101](../decisions/0101-a-model-changes-a-picture.md)). A program's export (`media.image.export`) draws the same picture on the server |
| The prompt | A box 658×56 under the picture, "Edit this image with Gemini", with Add images, Style and Submit; a hint over the picture, "Hover over an object or drag to select an area to edit" | The same box and width under the picture, "Describe a change to this picture", with Submit, at least 56px high with a longer text; no added images and no styles. No object is found under the mouse. An area is drawn with the mouse, or put in the middle by "Select an area" and then moved and sized, by the arrow keys too; the box then asks for a change to the selected area. "Text" opens two fields in place of the box: the text in the picture and the new text. A line under it says what is sent to the model. Only where the workspace has a model for it |
| While a model works | Not measured | The picture stays, is not edited, and the bar says what is being done with "Cancel" |

### Transform

Opened by the proportion button. The bar's tools give way to a heading.

| Part | Google Pics | Here |
| --- | --- | --- |
| Heading | "Transform", and under it "Adjust your frame" | The same two lines |
| Proportions | Outlined chips 32px high, radius 16px, 8px apart, each with a small rectangle of its shape: 16:9 (80px wide), 4:3 (74), 3:2 (73), 5:4 (74), 1:1 (69); a round 32px "More aspect ratios"; a round 32px lock, filled `#004a77` when on | The same five chips, without the small rectangles; "More aspect ratios" opens a second row (Free, Original, 4:5, 2:3, 3:4, 9:16) instead of a menu; the lock |
| The frame | The picture with a white frame, a white bracket at each corner and lines at the thirds | The same. What the frame leaves out is darkened |
| Zoom | At the right of the picture: Zoom in, a vertical slider 280px high, Zoom out | Not built: the corner handles set the same size |
| Rotation | Under the picture: a round 32px "Rotate 90° counterclockwise", then a ruler from -90° to +90° with a label every 15° and the angle above its mark, then "Reset" (87×40, radius 20px, outlined) | The quarter turn, a slider from -90° to +90° with the angle above it and a label every 30°, and Reset. A slider, not a ruler that moves under a fixed mark |
| Leaving | "Done", a filled pill 66×40, radius 20px, `#a8c7fa`. Google's help calls it "Exit" | "Done". Each change is kept as it is made and can be undone |

### Not measured

The prompt's answers, selecting an object or an area, editing text in a picture (what is built here for these three is from public documentation and our own design, not measured), the list behind "More aspect ratios", version history, sharing, and a narrow window: Pics is offered on a computer only.
