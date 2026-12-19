# Sheets menus

Compared with Google Sheets, whose menu structure was read from the live product on 2026-11-19. The verdicts follow [the menu rule](../README.md#the-menu-rule). The menus are defined in [sheet.menus.ts](../../../modules/office/client/sheet.menus.ts) and the plugins put together in [sheet.plugins.ts](../../../modules/office/client/sheet.plugins.ts).

- **How it was verified.** On 2026-11-19 each entry was run in a headless Chrome against the development server and the result read back from the editing model. The "Verified" column says what was read back. For an entry that opens a panel or a dialog, a screenshot was checked.
- Entries marked ⚠ are not verified yet.

## File

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| New | Available | Scoped to this product's type (Spreadsheet, Help me create via Copilot, From a template via in-editor `TemplatePickerDialog`), matching Google Sheets | End-to-end test |
| Open, Make a copy, Rename, Move to trash | Available | The application's own file actions; Rename enforces edit permission and preserves title focus across canvas focus restoration | End-to-end test |
| Import | Available (needs the workspace server) | `importSheetToSnapshotAsync`; takes xlsx, xls, csv, tsv. The result opens as a new spreadsheet in the same folder, with at least 1000 rows and 26 columns | End-to-end test: cells read back after a CSV import. An xlsx round trip keeps formulas and fill colors |
| Share › Share with others | Available (needs the workspace server) | Opens the Share dialog ([drive.md](../drive.md#the-share-dialog)) | End-to-end test |
| Email | Disabled | Waits for mail integration from the editor | |
| Version history | Available (needs the workspace server) | Opens the SDK's version history panel when permitted (`canReadHistory`) | `tests/collaboration.spec.ts` |
| Share › Copy link | Available | Writes the file's address to the clipboard. Google's Publish to web is absent | The message reads "Link copied" |
| Download › Univer snapshot | Available | Exports `.univer.json` | End-to-end test |
| Download › Comma Separated Values (.csv) | Available | The used range of the active sheet, as displayed, quoted by the CSV rules | The download contains `"g,h"` |
| Download › Tab Separated Values (.tsv) | Available | The same, with line breaks and tabs inside a cell replaced by spaces | The download is correct |
| Download › Microsoft Excel (.xlsx) | Available (needs the workspace server) | `exportSheetBySnapshotAsync` | End-to-end test: the download is an `.xlsx` with a zip structure |
| Download › PDF (.pdf) | Available | Opens the print dialog, and the browser saves as PDF. Google downloads directly | |
| Download › OpenDocument (.ods), Web Page (.html) | Disabled | The SDK cannot write these two formats | |
| Move | Available | Opens the move dialog, which browses My files and the folders of projects level by level. The move icon in the title bar is the same entry | After a move to Operations the message reads "File moved", and the way back leads to that folder |
| Make available offline | Disabled, checked | The hover text says where the files are kept: by the workspace server, or on this device where no server is used | |
| Details | Available | A dialog with type, location, owner, and the times of the last change, the last visit and creation | Matches the file's record |
| Protected parts | Available (needs the workspace server) | The protected ranges and sheets, whom each names, and asking for access to one (PP1, [protected parts](../editor.md#protected-parts-pp1)). In every editor but the PDF's, under More actions on a phone | `tests/protected-parts.spec.ts` |
| Settings | Available (needs the workspace server) | The spreadsheet's own locale: content language and locale; time zone, date system and right-to-left content shown with why they cannot be changed ([editor.md](../editor.md#document-settings)). File › Language beside it is the interface language | `tests/office-locale.spec.ts` |
| Print | Available | `sheet.operation.print-open` | The print preview shows 2 pages, with paper, margins, orientation, header and footer |
| Add shortcut to Drive, Security limitations | Absent | Google's own | |

## Edit

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| Undo, Redo | Available | Facade `undo`, `redo` | Verified |
| Cut, Copy, Paste | Available | `CutCommand`, Facade `copy`, `paste` | ⚠ A headless browser has no clipboard permission |
| Paste special › Values only, Format only | Available | `SheetPasteValueCommand`, `SheetPasteFormatCommand` | ⚠ The same |
| Delete › Values, rows, columns, Cells and shift up/left | Available | `ClearSelectionContentCommand` and four more commands | Verified |
| Delete › Notes | Available | `sheet.command.delete-note` | Notes 1 → 0 |
| Find and replace | Available | `ui.operation.open-replace-dialog` | The dialog has the find and the replace input |
| Move | Absent | Disabled at Google itself | |

## View

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| Show › Gridlines | Available | `ToggleGridlinesCommand` | Verified |
| Show › Protected ranges | Available | `sheet-permission.operation.openPanel` | The protection panel opens and lists the sheet's protected ranges, answered by the workspace (PP1) |
| Show › Crosshair highlight | Added | `sheet.operation.toggle-crosshair-highlight`. Not at Google; follows the reading mode of WPS | `getCrosshairHighlightEnabled()` is true |
| Show › Formula bar, Formulas | Disabled | The SDK has no switch at run time | |
| Freeze | Available | Facade `setFrozenRows`, `setFrozenColumns`, and `SetSelectionFrozenCommand` | Verified |
| Group › group and ungroup rows and columns | Available | `sheet.command.outline-selected-rows` and three more commands | A group line appears left of the row numbers and goes after ungrouping |
| Comments | Available | `sheet.operation.toggle-comment-panel` | The comment panel opens and closes |
| Watermark | Added | Univer's watermark plugin. Saved with the file; offers Confidential, Draft, Do not copy and the file's name | The watermark appears on the canvas and goes with "No watermark" |
| Zoom, Full screen | Available | | Verified |
| Hidden sheets | Absent | Done from the context menu of the sheet tabs | |

## Insert

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| Cells, Rows, Columns, Sheet | Available | `InsertRangeMove*ConfirmCommand`, `InsertRow*Command`, `InsertCol*Command`, `InsertSheetCommand` | Verified |
| Tables | Available | `sheet.operation.open-table-selector` | "Select table range" appears |
| Chart | Available | Opens `SheetChartDialog` pre-filled with the selected or auto-expanded continuous data range and Univer Pro's full categorized `CHART_TYPE_CATALOG`; inserts via `sheet.command.insert-chart` and opens the native Chart Editor sidebar (`sheet.operation.open-chart-panel`) | Verified |
| Pivot table | Available | `sheet.operation.open-pivot-table-range-selector-panel` | "Insert pivot table" appears |
| Sparkline | Added | `sheet.operation.open-sparkline-selector`. Google uses the `SPARKLINE` function; this follows Excel's entry | The sparkline range selector appears |
| Image › in cell, over cells | Available | `sheet.command.insert-cell-image`, `sheet.command.insert-float-image` | After a file is chosen `getImages()` is 1, and the cell's data holds the picture |
| Drawing | Adapted | Opens Univer Pro's categorized shape gallery (`ShapePickerPanel`) via `sheet.command.menu-insert-shape` | Verified |
| Function › SUM, AVERAGE, COUNT, MAX, MIN | Available | Writes the formula through the Facade; the argument is the run of numbers right above the active cell, judged by raw value | A column formatted as percent gets `=SUM(B2:B5)` |
| Function › More functions | Available | `formula-ui.operation.more-functions` | The function list panel opens |
| Link | Available | `sheet.operation.insert-hyper-link-toolbar` | The link panel opens |
| Checkbox | Available | `data-validation.command.insert-quick-rule` with explicit `operator: undefined, formula1: undefined, formula2: undefined` (`sheet-validation.ts`) | Verified: toggling produces no validation error |
| Dropdown | Available | `data-validation.command.addRuleAndOpen` with explicit `operator: undefined`, localized default options and `CUSTOM` render mode (`sheet-validation.ts`) | Verified: selecting options produces no validation error |
| Comment | Available | `sheet.operation.show-comment-modal` | The comment input appears |
| Note | Available | `sheet.operation.add-note-popup` | 1 note |
| Create a canvas, Emoji, Smart chips | Absent | Google's own | |

## Format

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| Number › 9 common formats | Available | Facade `setNumberFormat` | Verified |
| Number › Custom number format | Available | `sheet.operation.open.numfmt.panel` | The number format panel opens |
| Text, Alignment, Wrapping, Rotation, Font size, Merge cells | Available | Facade methods. Vertical alignment shows its check as well | Verified |
| Convert to table | Available | `sheet.operation.open-table-selector` (`format.convert-to-table`); context-aware disabled with `selection` reason when the range is empty, single-row, merged, or overlaps an existing table or pivot table; cancelling the selector clears without error | Verified |
| Conditional formatting | Available | `sheet.operation.open.conditional.formatting.panel` | The rule manager opens |
| Alternating colors | Available | Opens Google Sheets-style non-modal right-side `AlternatingColorsPanel` (Apply to range, Header/Footer toggles, 12 visual 2×6 palettes, custom color pickers, Remove/Reset); supports both ordinary ranges (`RangeThemeStyle`) and Univer Sheet Tables (`TableManager`, `SetSheetTableCommand`, `AddTableThemeCommand`) | Verified |
| Clear formatting | Available | `ClearSelectionFormatCommand` | Verified |
| Theme | Disabled | Not in the SDK | |

## Data

| Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- |
| Sort sheet › A to Z, Z to A | Available | `sheet.command.sort-range-asc-ext`, `-desc-ext`, which extend to the data next to the selection | Column B becomes 10, 7, 3, 1 |
| Sort range › A to Z, Z to A | Available | `sheet.command.sort-range-asc`, `-desc` | Column A becomes apple, fig, kiwi, pear |
| Sort range › Advanced range sorting options | Available | `sheet.command.sort-range-custom` | The custom sort dialog ⚠ Only the command's success was confirmed |
| Create a filter | Available | `sheet.command.smart-toggle-filter`. With a filter in place the label reads "Remove filter" | The filter's range is `A1:C5`, and it is removed when run again |
| Add a slicer | Available | `sheet.operation.open-slicer-insert-dialog`. The SDK refuses when the selection is not inside a table or a pivot table, and the application says that the selection cannot be used | ⚠ Only the refusal was verified |
| Protect sheets and ranges | Available | `sheet-permission.operation.openPanel` | The protection panel opens; a protection made there is kept by the workspace and holds for every way in (PP1; [compared with Google Sheets](../editor.md#protected-parts-pp1)) |
| Named ranges | Available | `sidebar.operation.defined-name` | The defined names panel opens |
| Data validation | Available | `data-validation.operation.open-validation-panel` | The rule list panel opens |
| Split text to columns | Available | The application's own: detects comma, semicolon, tab, bar or space and writes to the cells on the right. The SDK's `splitTextToColumns` loses the last row when the range does not start in row 1 | All four rows split into two columns |
| Create filter view | Disabled | Not in the SDK | |
| Analyze data, Named functions, Data cleanup, Data connectors and others | Absent | Google's own, or nothing to map to | |

## Tools and Help

| Google's entry | Verdict | How, or why not |
| --- | --- | --- |
| Spelling | Available (needs workspace server and edit access) | Opens non-modal right-side `SheetSpellingPanel` backed by `office.sheet.proofread` with cell jump, Accept/Ignore and Accept all |
| Notification settings | Available (needs workspace server) | Opens `FileNotificationDialog` backed by `notifications.subscription.get`/`set` |
| Translate spreadsheet | Available (needs workspace server and duplicate access) | Opens `TranslateDialog` |
| Accessibility | Disabled | Not in the SDK |
| Help › Univer documentation | Adapted | Opens docs.univer.ai |
| Help › Keyboard shortcuts | Disabled | The command `base-ui.operation.toggle-shortcut-panel` is not registered in this composition; the entry becomes available by itself once it is |
| Gemini, Extensions | Absent | Google's own |

## Toolbar

The entries and their order are Google Sheets': undo, redo, print, paint format | zoom | currency, percent, decrease decimals, increase decimals, more formats (123) | font | font size (minus, number, plus) | bold, italic, strikethrough, text color | fill color, borders, merge cells | horizontal align, vertical align, text wrapping, text rotation | link, comment, chart, filter, functions.

- Verified: currency gives `"$"#,##0.00_)…`, percent gives `0%`, and the decimal buttons give `0.0%` and `0%`. Vertical align, rotation, horizontal align and wrapping read back as `vt:1, tr:45°, ht:2, tb:3`. Merging gives `A8:B9`. The filter button shows as pressed while there is a filter.
- Both color palettes add "Custom" below Google's 10×8 swatches, which opens the system's color picker.
- Underline is only under Format › Text, as at Google, with Ctrl/⌘+U.

Short of Google: borders have no line style or color. For paint format only the command's success was confirmed, not the result on another cell ⚠.
