# Slides menus

Compared with Google Slides, whose menu structure was read from the live product on 2026-11-19. The verdicts follow [the menu rule](../README.md#the-menu-rule). The menus are defined in [slide.menus.ts](../../../modules/office/client/slide.menus.ts); the composition and the selection bridge are in [slide.ts](../../../modules/office/client/slide.ts). The File menu is the same as in [Sheets](sheets.md#file).

- **Selection bridge.** An entry that acts on the selected objects reads them from the SDK's `ISlideDrawingStateService` (subscribed live via `watchSelection`), disables itself with the selection reason when its requirement is not met, and activates immediately once a matching object or text range is selected.
- **How it was verified.** On 2026-11-19 each entry was run in a headless Chrome against the development server and the result read back from the presentation's model. For an entry that opens a panel or a dialog, what the panel shows was checked. Entries marked ⚠ are not verified yet.

| Menu | Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- | --- |
| File | Print | Available | `slide.operation.print-open` | The command succeeds ⚠ The preview was not checked |
| File | Import | Available (needs the workspace server) | `importSlideToSnapshotAsync`; takes pptx and ppt and opens the result as a new presentation | Pages and text are the same after a pptx round trip |
| File | Download › Microsoft PowerPoint (.pptx) | Available (needs the workspace server) | `exportSlideBySnapshotAsync` | The download is a `.pptx` with a zip structure |
| File | Download › PDF Document (.pdf) | Available | Opens the print dialog, and the browser saves as PDF | |
| File | Download › Plain Text (.txt) | Available | The application's own: the text of each slide, with an empty line between slides | |
| File | Download › odp, jpg, png, svg | Disabled | The SDK cannot write these formats | |
| Edit | Undo, Redo | Available | Facade `undo`, `redo` | See "Slide" |
| Edit | Cut, Copy, Paste | Available | `SlideCutSelectionOperation`, `SlideCopySelectionOperation`, `PasteCommand`; Cut and Copy activate when an object or text is selected | ⚠ A headless browser has no clipboard permission |
| Edit | Select all, Delete, Duplicate | Available | The selection bridge (top-level elements on the active slide, or `DocSelectAllCommand` while editing text); Delete and Duplicate activate when an object is selected | Verified |
| Edit | Paste without formatting, Find and replace | Disabled | Not in the SDK | |
| View | Slideshow | Available | Submenu offering all four SDK playback modes (`slide.operation.presentation.start` and `start-dual-screen`, from beginning or current slide); mirrored by the header Slideshow split button | End-to-end test |
| View | Presenter view | Available | `slide.operation.presentation.start-dual-screen`; the audience window hides editor chrome when opened with `?playMode=1` | Verified |
| View | Motion | Available | `slide.operation.contextmenu.open-transition-panel` | The transition panel opens |
| View | Comments | Available | `slide.operation.open-comment-panel` | The comment panel opens |
| View | Show ruler | Available | `slide.operation.contextmenu.toggle-ruler` | The command succeeds |
| View | Show speaker notes | Available | `slide.operation.contextmenu.open-speaker-notes-dialog` | The speaker notes dialog opens |
| View | Objects on this slide | Added | `slide.operation.contextmenu.open-object-list-panel`, the SDK's layer panel | The layer panel opens |
| View | Watermark | Disabled | Disabled until Univer Slides renders presentation-level watermarks visibly | End-to-end test |
| View | Mode, Grid view, Guides, Show filmstrip | Disabled | Not in the SDK | |
| View | Zoom, Full screen | Available | The zoom operation; the browser's full screen | |
| Insert | Image | Available | Two-level submenu and toolbar menu: Upload from computer (`insertImageAsync`) and Image from Drive | End-to-end test |
| Insert | Text box | Available | `insertShape` with text | End-to-end test |
| Insert | Shape | Available | Univer Pro's categorized shape gallery (`ShapeGallery`, excluding text boxes) via `insertShape`, supporting shapes, lines and arrow connectors; toolbar `Shape` is a split button (primary click inserts a rounded rectangle, dropdown opens `ShapeGallery`) | Verified |
| Insert | Table | Available | Interactive `TableGridPicker` calling Facade `insertTableFromData` | Verified |
| Insert | Chart | Available | `slide.operation.insert.open-chart-dialog` | The chart dialog opens |
| Insert | Link | Available | `shape-text.operation.show-hyper-link-edit-popup`; activates when a text range is selected while editing inside a shape | Verified |
| Insert | Comment | Available | `slide.operation.start-comment-placement`; the place is then picked on the canvas | The command succeeds |
| Insert | New slide | Available | `appendSlide` | End-to-end test |
| Insert | Diagram | Disabled | Planned; the SDK has `insertSmartArt` | |
| Insert | Word art, Video, Audio, Slide numbers | Disabled | Not in the SDK | |
| Format | Text › bold, italic, underline, strikethrough, font size | Available | `setBold` and the like on selected text shapes, or `SetInlineFormat*` while editing text; activates when text is selected or edited | Verified |
| Format | Align & indent | Available | `setHorizontalAlign`, `setVerticalAlign` (and `Align*Command` while editing text); activates when text is selected or edited | Verified |
| Format | Line & paragraph spacing | Available | Presets (Single, 1.15, 1.5, Double, space before/after) apply to selected text shapes via `setRichText` or active shape text editor via `doc-paragraph-setting.command`; Custom spacing opens `sidebar.operation.doc-paragraph-setting-panel` while editing text. Activates when a text shape is selected or edited | End-to-end test |
| Format | Bullets & numbering | Available | The document list commands; activates while editing text inside a shape | Verified |
| Format | Format options | Available | `slide.operation.contextmenu.open-shape-panel`; activates when an object is selected | The shape panel has fill and position |
| Format | Table, Borders & lines, Clear formatting | Disabled | Not in the SDK | |
| Format | Image | Disabled | Planned; the SDK can crop pictures | |
| Slide | New slide, Create a slide | Available | `appendSlide`, 8 built-in layouts | Verified |
| Slide | Duplicate slide | Available | `AddSlidePageCommand`, copying the current slide's data | Slides 1 → 2, and the copy has the original's 2 objects |
| Slide | Delete slide | Available | `RemoveSlidePageCommand`; the last slide stays | The slide is back after delete and undo |
| Slide | Move slide | Available | `moveSlide` | Verified |
| Slide | Change background | Available | `slide.operation.contextmenu.open-background-panel` (solid color, gradient, picture, presentation backdrop) | Verified |
| Slide | Transition | Available | The same as "Motion" | |
| Slide | Change theme | Disabled | `slide.operation.change-theme` only updates theme metadata and has no visible effect on slides or shapes with explicit fills | End-to-end test |
| Slide | Skip slide, Apply layout | Disabled | Not in the SDK | |
| Arrange | Order › bring to front, bring forward, send backward, send to back | Available | `slide.operation.arrange-drawing`; requires at least 1 selected object | The command succeeds |
| Arrange | Align | Available | Aligns selected object(s) to the page edge (`align_horizontal_left` icon); requires at least 1 selected object | Verified |
| Arrange | Distribute › horizontally, vertically | Available | Evenly spaces gaps between objects (`horizontal_distribute` icon); requires at least 3 selected objects | End-to-end test |
| Arrange | Center on page › horizontally, vertically | Available | Centers selected object(s) on the slide (`filter_center_focus` icon); requires at least 1 selected object | End-to-end test |
| Arrange | Rotate › clockwise, counterclockwise, flip horizontally, flip vertically | Available | `setTransform`; requires at least 1 selected object | Reads back a rotation of 90° and `flipX` |
| Arrange | Group, Ungroup | Available | `group` (≥ 2 objects), `ungroup` (≥ 1 selected group) | Verified |
| Tools | Spelling | Available (needs workspace server and edit access) | Opens non-modal right-side `SlideSpellingPanel` backed by `office.slide.proofread` with slide/notes navigation, Accept/Ignore and Accept all | Verified |
| Tools | Notification settings | Available (needs workspace server) | Opens `FileNotificationDialog` backed by `notifications.subscription.get`/`set` | Verified |
| Tools | Translate presentation | Available (needs workspace server and duplicate access) | Opens `TranslateDialog` | Verified |
| Tools | Protect masters and layouts | Available | `slide.operation.open-permission-panel` opens who may change the masters and layouts. A slide and an object are protected from their own menus | Not in Google Slides; ours (PP1, [protected parts](../editor.md#protected-parts-pp1)) |
| Tools | Accessibility | Disabled | Not in the SDK | |
| Top level | Extensions | Absent | Google's own | |

## Toolbar

New slide | undo, redo, print, paint format | zoom | text box, image (menu: upload / Drive), shape (split button: rounded rectangle / categorized shape gallery) | font | font size (minus, number, plus) | bold, italic, underline, text color, line & paragraph spacing | link, comment | Background | Transition. The tools show an icon only, as in Google Slides, and Background and Transition are text buttons opening the SDK's Format Background and Transition panels. Table and chart are only in the Insert menu. The Slideshow split button on the right of the title bar starts playback from the current slide on click and opens all four SDK playback modes (beginning / current, single-screen / dual-screen) from its caret.

Short of Google: there are no select tool, line, layout or theme buttons (the SDK has no commands for select/line/layout, and theme presets do not visually restyle slides). Text formatting controls stay in place and disable with a selection tooltip until a text box or text-bearing shape is selected or edited; Google hides them completely when no text box is selected.

## Known limit

A duplicated slide's tables and charts point at the same data as the originals, so changing one changes the other. Plain shapes, text and pictures are not affected.
