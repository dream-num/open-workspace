# Slides menus

Compared with Google Slides, whose menu structure was read from the live product on 2026-11-19. The verdicts follow [the menu rule](../README.md#the-menu-rule). The menus are defined in [slide.menus.ts](../../../modules/office/client/slide.menus.ts); the composition and the selection bridge are in [slide.ts](../../../modules/office/client/slide.ts). The File menu is the same as in [Sheets](sheets.md#file).

- **Selection bridge.** An entry that acts on the selected objects reads them from the SDK's `ISlideDrawingStateService`, and says that it cannot run when nothing is selected.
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
| Edit | Cut, Copy, Paste | Available | `SlideCutSelectionOperation`, `SlideCopySelectionOperation`, `PasteCommand` | ⚠ A headless browser has no clipboard permission |
| Edit | Select all, Delete, Duplicate | Available | The selection bridge | Verified |
| Edit | Paste without formatting, Find and replace | Disabled | Not in the SDK | |
| View | Slideshow | Available | The slideshow service | End-to-end test |
| View | Presenter view | Disabled | The SDK opens the audience view in a second window whose page the application has to provide. Not built | |
| View | Motion | Available | `slide.operation.contextmenu.open-transition-panel` | The transition panel opens |
| View | Comments | Available | `slide.operation.open-comment-panel` | The comment panel opens |
| View | Show ruler | Available | `slide.operation.contextmenu.toggle-ruler` | The command succeeds |
| View | Show speaker notes | Available | `slide.operation.contextmenu.open-speaker-notes-dialog` | The speaker notes dialog opens |
| View | Objects on this slide | Added | `slide.operation.contextmenu.open-object-list-panel`, the SDK's layer panel | The layer panel opens |
| View | Watermark | Added | Univer's watermark plugin, saved with the file | The command succeeds |
| View | Mode, Grid view, Guides, Show filmstrip | Disabled | Not in the SDK | |
| View | Zoom, Full screen | Available | The zoom operation; the browser's full screen | |
| Insert | Image | Available | Calls `insertImageAsync` with a picture chosen from the device | ⚠ |
| Insert | Text box | Available | `insertShape` with text | End-to-end test |
| Insert | Shape | Available | Univer Pro's categorized shape gallery (`ShapeGallery`, excluding text boxes) via `insertShape`, supporting shapes, lines and arrow connectors; toolbar `Shape` is a split button (primary click inserts a rounded rectangle, dropdown opens `ShapeGallery`) | Verified |
| Insert | Table | Available | Interactive `TableGridPicker` calling Facade `insertTableFromData` | Verified |
| Insert | Chart | Available | `slide.operation.insert.open-chart-dialog` | The chart dialog opens |
| Insert | Link | Available | `shape-text.operation.show-hyper-link-edit-popup`, acting on text selected inside a shape | ⚠ |
| Insert | Comment | Available | `slide.operation.start-comment-placement`; the place is then picked on the canvas | The command succeeds |
| Insert | New slide | Available | `appendSlide` | End-to-end test |
| Insert | Diagram | Disabled | Planned; the SDK has `insertSmartArt` | |
| Insert | Word art, Video, Audio, Slide numbers | Disabled | Not in the SDK | |
| Format | Text › bold, italic, underline, strikethrough, font size | Available | `setBold` and the like on the shape's text | Verified |
| Format | Align & indent | Available | `setHorizontalAlign`, `setVerticalAlign` | Verified |
| Format | Bullets & numbering | Available | The document list commands, acting on the shape text being edited | ⚠ |
| Format | Format options | Available | `slide.operation.contextmenu.open-shape-panel` | The shape panel has fill and position |
| Format | Line & paragraph spacing, Table, Borders & lines, Clear formatting | Disabled | Not in the SDK | |
| Format | Image | Disabled | Planned; the SDK can crop pictures | |
| Slide | New slide, Create a slide | Available | `appendSlide`, 8 built-in layouts | Verified |
| Slide | Duplicate slide | Available | `AddSlidePageCommand`, copying the current slide's data | Slides 1 → 2, and the copy has the original's 2 objects |
| Slide | Delete slide | Available | `RemoveSlidePageCommand`; the last slide stays | The slide is back after delete and undo |
| Slide | Move slide | Available | `moveSlide` | Verified |
| Slide | Change background | Available | `slide.operation.contextmenu.open-background-panel` | The background panel has solid color, gradient and picture |
| Slide | Transition | Available | The same as "Motion" | |
| Slide | Change theme | Available | `slide.operation.change-theme`, the SDK's 12 built-in themes | The command succeeds ⚠ The colors were not checked |
| Slide | Skip slide, Apply layout | Disabled | Not in the SDK | |
| Arrange | Order › bring to front, bring forward, send backward, send to back | Available | `slide.operation.arrange-drawing` | The command succeeds |
| Arrange | Align, Center on page | Available | Aligns to the page | Verified |
| Arrange | Distribute › horizontally, vertically | Available | The application's own; needs at least three selected objects | The gaps between three objects become equal |
| Arrange | Rotate › clockwise, counterclockwise, flip horizontally, flip vertically | Available | `setTransform` | Reads back a rotation of 90° and `flipX` |
| Arrange | Group, Ungroup | Available | `group`, `ungroup` | Verified |
| Tools | Spelling | Available (needs workspace server and edit access) | Opens non-modal right-side `SlideSpellingPanel` backed by `office.slide.proofread` with slide/notes navigation, Accept/Ignore and Accept all | Verified |
| Tools | Notification settings | Available (needs workspace server) | Opens `FileNotificationDialog` backed by `notifications.subscription.get`/`set` | Verified |
| Tools | Translate presentation | Available (needs workspace server and duplicate access) | Opens `TranslateDialog` | Verified |
| Tools | Protect masters and layouts | Available | `slide.operation.open-permission-panel` opens who may change the masters and layouts. A slide and an object are protected from their own menus | Not in Google Slides; ours (PP1, [protected parts](../editor.md#protected-parts-pp1)) |
| Tools | Accessibility | Disabled | Not in the SDK | |
| Top level | Extensions | Absent | Google's own | |

## Toolbar

New slide | undo, redo, print, paint format | zoom | text box, image, shape | font | font size (minus, number, plus) | bold, italic, underline, text color | link, comment | background, theme, transition. The tools show an icon only, as in Google Slides, and the last three are text. Table and chart are only in the Insert menu. The slideshow button is on the right of the title bar.

Short of Google: there are no select tool, line and layout buttons (the SDK has no commands for them). The text format controls always show; Google shows them only while a text box is selected.

## Known limit

A duplicated slide's tables and charts point at the same data as the originals, so changing one changes the other. Plain shapes, text and pictures are not affected.
