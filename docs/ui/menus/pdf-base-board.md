# PDF, Smart Tables and Whiteboard menus

Google has no editor to compare these three with. On 2026-11-19 each entry was run in a headless Chrome against the development server and the result read back; entries marked ⚠ are not verified yet. The verdicts follow [the menu rule](../README.md#the-menu-rule). The File menu is the same as in [Sheets](sheets.md#file).

## PDF

The menu structure follows this application's Docs and Slides, plus the SDK's PDF tools. Defined in [pdf.ts](../../../modules/office/client/pdf.ts).

| Menu | Entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- | --- |
| File | Print | Available | `pdf.operation.print` | The command succeeds ⚠ A headless browser shows no print dialog |
| File | Import | Available (needs the workspace server) | `importPdfToSnapshotAsync`; opens an existing PDF as a new file | An exported PDF has the same number of pages after importing it again |
| File | Download › PDF Document (.pdf) | Available (needs the workspace server) | `exportPdfBySnapshotAsync` | The download starts with `%PDF-` |
| Edit | Undo, Redo | Available | Facade `undo`, `redo` | After undo the snapshot is back at the previous step's size |
| Edit | Delete | Available | `pdf.command.delete-selection` | ⚠ |
| Edit | Find and replace | Disabled | Not in the SDK | |
| View | Page thumbnails, Annotations, Continuous scrolling | Available | `pdf.operation.toggle-view` | The command succeeds |
| View | Properties panel | Available | `pdf.operation.toggle-inspector` | The panel shows the selected object's line width, position and layer |
| View | Zoom | Available | `pdf.operation.set-zoom-ratio` | The command succeeds |
| View | Comments | Disabled | The SDK has no comment interface for PDF | |
| Insert | Image | Available | Calls `insertImageAsync` with a picture chosen from the device; inserted on the first page | The snapshot grows |
| Insert | Text box, Paragraph, List, Table, Horizontal line | Available | `PdfInsert*Command`; tables from 2×2 to 5×5 | The snapshot grows at every step |
| Insert | Page | Available | `PdfInsertPageCommand` | Pages 1 → 2 |
| Arrange | Order › bring forward, send backward | Available | `pdf.command.arrange-selection` | ⚠ |
| Arrange | Rotate › rotate, flip | Available | `pdf.command.rotate-image-selection`, `pdf.command.flip-selection` | ⚠ |
| Tools | Select, Highlight, Underline, Strikethrough, Draw | Available | `pdf.operation.set-tool-mode` | All five modes switch |
| Tools | Clear drawings on this page | Available | `pdf.command.clear-active-page-ink` | ⚠ |
| Tools | Accessibility | Disabled | Not in the SDK | |

Toolbar: undo, redo, print | zoom | select, highlight, underline, strikethrough, draw | text box, image | page.

An existing PDF opens after the workspace server has converted it. Without the server only a new blank PDF can be edited.

## Smart Tables

The SDK's Base keeps its own layout: tables, views, fields, filter, group, sort and dashboards are all in the SDK's interface. The application provides the title bar and four menus, defined in [base.ts](../../../modules/office/client/base.ts).

| Menu | Entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- | --- |
| Edit | Undo, Redo | Available | The Facade | |
| View | Comments | Available | `base.operation.open-comment-panel` | The comment panel opens |
| View | Watermark | Available | Univer's watermark plugin | The command succeeds |
| File | Import | Available (needs the workspace server) | `importBaseToSnapshotAsync`; takes xlsx, xls, csv, tsv | ⚠ Not verified on its own |
| File | Download › Microsoft Excel (.xlsx) | Available (needs the workspace server) | `exportBaseBySnapshotAsync` | The download is an `.xlsx` with a zip structure |
| File | Print | Disabled | The SDK has no print for Base | |

## Whiteboard

The SDK's Board keeps its canvas toolbar, with shapes and text, mind maps, tables, charts and ink. The LaTeX formula plugin is registered and not verified yet ⚠. The application provides the title bar and five menus, defined in [board.ts](../../../modules/office/client/board.ts).

| Menu | Entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- | --- |
| File | Download › Microsoft PowerPoint (.pptx) | Available (needs the workspace server) | The Server SDK's Exchange Service refuses boards, so the workspace server has its own `POST /workspace-api/export/board`, which converts with `exportToBuffer` of `exchange-node`. The current page becomes one slide | After adding a shape with text the download is `Untitled board.pptx`, and the slide has that text. An empty page says there is nothing to export |
| File | Download › PNG, JPEG | Available | `boards-print.operation.export-image` | The downloads are `Untitled board.png` and `.jpeg` |
| File | Print | Available | `boards-print.operation.print` | The command succeeds |
| Edit | Cut, Copy, Delete | Available | `board.operation.cut-selection` and the like | ⚠ |
| View | Comments | Available | `board.operation.open-comment-panel` | The comment panel opens |
| Insert | Chart | Available | `board.operation.insert.open-chart-dialog` | The chart dialog opens |
| Insert | Comment | Available | `board.operation.start-comment-placement` | The command succeeds |

An empty board has nothing to put out: the SDK then refuses the picture export, the PowerPoint export and printing, and the application says so.

The board's asset library plugin is installed and not connected: it needs asset packs from the application, and its panel is empty without them.
