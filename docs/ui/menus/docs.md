# Docs menus

Compared with Google Docs, whose menu structure was read from the live product on 2026-11-19. The verdicts follow [the menu rule](../README.md#the-menu-rule). The menus are defined in [doc.menus.ts](../../../modules/office/client/doc.menus.ts) and the plugins put together in [doc.plugins.ts](../../../modules/office/client/doc.plugins.ts). The File menu is the same as in [Sheets](sheets.md#file).

- **How it was verified.** On 2026-11-19 each entry was run in a headless Chrome against the development server and the result read back from the document's snapshot. For an entry that opens a panel or a dialog, what the panel shows was checked. Entries marked ⚠ are not verified yet.
- **Docs and Smart Docs share this table.** Docs is the paged document (the SDK's traditional document, A4) and Smart Docs the pageless one (the SDK's modern document); both are one editor module mounted with a different format. The two formats can do different things: page setup, table of contents, footnotes, endnotes, breaks, headers, footers and page numbers exist only with pages, and columns only without. The menus do not disable the other format's entries; they leave them out. Docs has no two or three columns, and Smart Docs has none of the paged entries above.
- **No switching between the formats.** Google's "Switch to pageless format" has no counterpart. A document that was switched to the pageless format in Docs earlier is filed under Smart Docs the next time it opens.

| Menu | Google's entry | Verdict | How, or why not | Verified |
| --- | --- | --- | --- | --- |
| File | Page setup | Available | `docs.operation.open-page-setting` | The page setup dialog has paper and margins |
| File | Print | Available | `docs.operation.print`, which calls the browser's print | ⚠ A headless browser shows no system print dialog |
| File | Import | Available (needs the workspace server) | `importDocToSnapshotAsync`; takes docx and doc and opens the result as a new document. Docs imports as a traditional document, Smart Docs as a modern one | The text is the same after a docx round trip, and paged in Docs |
| File | Download › Microsoft Word (.docx) | Available (needs the workspace server) | `exportDocBySnapshotAsync` | The download is a `.docx` with a zip structure |
| File | Download › PDF Document (.pdf) | Available | Opens the print dialog, and the browser saves as PDF. Google downloads directly | |
| File | Download › Plain Text (.txt) | Available | The application's own: one line per paragraph | The download matches the body |
| File | Download › odt, rtf, html, epub, md | Disabled | The SDK cannot write these formats | |
| Edit | Undo, Redo, Cut, Copy, Paste, Select all, Delete | Available | The Facade and `Doc*Command` | Select all and undo verified |
| Edit | Find and replace | Available | `ui.operation.open-replace-dialog` | The command succeeds ⚠ The dialog's content was not checked |
| Edit | Paste without formatting | Available | `DocPasteSpecialCommand` with `{ value: "text" }` (`Mod+Shift+V`) | Verified |
| View | Comments | Available | `docs.operation.toggle-comment-panel` | The comment panel opens |
| View | Watermark | Added | Univer's watermark plugin, saved with the file | The command succeeds |
| View | Mode, Show print layout, Show ruler, Show non-printing characters | Disabled | Not in the SDK | |
| View | Full screen | Available | The browser's full screen | |
| Insert | Image | Available | `doc.command.insert-float-image` | After a file is chosen there are 2 picture objects (with the shape inserted before) |
| Insert | Table | Available | `CreateDocTableCommand` (2×2 to 5×5) plus Custom table… (`DocCreateTableOperation`) | `tables` is 1 |
| Insert | Building blocks | Adapted | Univer's three blocks in place of Google's templates: callout, code block, quote | `blockRanges` is 1, 2, 3 in turn |
| Insert | Smart chips | Adapted | Becomes "Content controls": plain text, rich text, checkbox, dropdown, date, picture, `doc.command.insert-sdt` | Four kinds verified, `customRanges` growing each time. Rich text and picture ⚠ |
| Insert | Link | Available | `doc.operation.show-hyper-link-edit-popup`. Text has to be selected first; the SDK does not insert a link at the cursor | With 5 characters selected, `url: https://example.com` is written |
| Insert | Drawing | Adapted | Becomes a shape submenu, `doc.command.menu-insert-shape` | 1 picture object |
| Insert | Chart | Available | `doc.operation.open-doc-chart-insert-dialog` | The chart editor dialog opens |
| Insert | Equation | Available | `docs-latex.operation.open-formula-popup` | The LaTeX input opens |
| Insert | Formula | Added | `docs-formula.operation.open-editor`; can refer to data in a sheet or a smart table | The formula editor opens |
| Insert | Horizontal line | Available | `HorizontalLineCommand` | One more paragraph |
| Insert | Break › Column break | Available | `docs.operation.insert-column-break`, paged format only | Written |
| Insert | Break › Section break (next page, continuous) | Available | `docs.operation.insert-section-break`, paged format only | `sectionBreaks` goes from 1 to 3 |
| Insert | Break › Page break | Disabled | Not in the SDK | |
| Insert | Page elements › Header, Footer | Available | `doc.command.open-header-footer-panel`, paged format only | `headers` and `footers` are 1 each |
| Insert | Page elements › Page number | Available | Opens the footer when editing the body and inserts a `PAGE` field via `InsertHeaderFooterFieldCommand`, paged format only | Verified |
| Insert | Table of contents | Available | `doc.operation.insert-table-of-contents`. The SDK inserts nothing when the document has no heading | Written when there is a level-one heading |
| Insert | Footnote, Endnote | Available | `docs.operation.insert-footnote`, `insert-endnote`, paged format only | `customRanges` grows by 1 each |
| Insert | Comment | Available | `docs.operation.start-add-comment`. Text has to be selected first | The comment "Looks good" is in the comment resource |
| Insert | Bookmark | Disabled | Not in the SDK | |
| Insert | Audio buttons, eSignature, Symbols, Tab | Absent | Google's own, or nothing to map to | |
| Format | Text › bold, italic, underline, strikethrough, superscript, subscript, size | Available | `SetInlineFormat*Command` with selection checkmarks, plus Increase/Decrease font size | Bold verified |
| Format | Paragraph styles | Available | `SetParagraphNamedStyleCommand`: normal text, title, subtitle, heading 1 to 5 (with selection checkmarks and shortcuts) | Verified |
| Format | Align & indent › the four alignments | Available | `Align*Command` with selection checkmarks | Verified |
| Format | Align & indent › increase, decrease indent, indentation options | Available | `ChangeListNestingLevelCommand` on list items, `DocParagraphSettingCommand` (`indentStart` ±36pt) on plain paragraphs, and Indentation options opening the paragraph panel | List level 0 → 1 → 0 and plain paragraph indent verified |
| Format | Line & paragraph spacing | Available | Quick presets (Single, 1.15, 1.5, Double, Add/Remove space before/after paragraph) via `DocParagraphSettingCommand`, plus Custom spacing opening `sidebar.operation.doc-paragraph-setting-panel` | Verified |
| Format | Columns › two, three | Available (Smart Docs only) | `doc.command.menu-insert-column-group` | Runs in Smart Docs without an error. Not shown in Docs |
| Format | Columns › More options | Available (Docs only) | `sidebar.operation.doc-section-setting-panel` | ⚠ |
| Format | Bullets & numbering | Available | `OrderListCommand` and `BulletListCommand` (each opening a 3×2 visual preset grid of the SDK's six presets) and `CheckListCommand`, skipping empty lines across multi-paragraph selections ([doc-list.ts](../../../modules/office/client/doc-list.ts)) | Verified |
| Format | Headers & footers | Available | The same as "Page elements › Header" | |
| Format | Page numbers | Available | Same as "Insert › Page elements › Page number", paged format only | Verified |
| Format | Page orientation | Available | Opens the page setup dialog | |
| Format | Switch to pageless format | Not offered | The two formats are two products, Docs and Smart Docs. The SDK's switch command drops headers, footers and other paged content | A new file's `documentFlavor` is 2 in Smart Docs and 1 in Docs |
| Format | Table › insert rows and columns, delete rows and columns, delete table | Available | `DocTable*Command` | Verified |
| Format | Image | Available | `sidebar.operation.doc-image` | The picture panel opens |
| Format | Clear formatting | Available | `ui.command.clear-formatting` | The command succeeds ⚠ The format was not read back |
| Format | Borders & lines | Disabled | Not in the SDK | |
| Tools | Word count | Available | The application's own: words split at white space, and each Chinese, Japanese or Korean character counts as a word | The message reads "Words: 5 · Characters: 26" |
| Tools | Spelling and grammar, Accessibility | Disabled | Not in the SDK | |
| Tools | Notification settings | Disabled | Waits for notifications | |
| Tools | Translate document | Available when the organization offers translation and the caller may duplicate the document | A task creates a translated copy through the organization’s translator. Its result opens in Drive | See [Translate](../editor.md#translate) |
| Tools | Protect sections | Available | `doc.operation.open-permission-panel` opens the list of sections, each with who may change it. A paragraph is protected from its own menu | Not in Google Docs' menus; ours (PP1, [protected parts](../editor.md#protected-parts-pp1)) |
| Tools | Compare documents, Citations, Voice typing and others | Absent | Google's own, or nothing to map to | |

## Toolbar

The entries and their order are Google Docs': undo, redo, print, paint format | zoom | paragraph style (with visual heading previews) | font (with font-face previews) | font size | bold, italic, underline, text color (with active color bar), highlight color (with active color bar) | link, comment, image | align (horizontal 4-icon strip with dynamic trigger icon), line and paragraph spacing (quick spacing menu plus custom spacing) | checklist, bullets (3×2 visual preset grid), numbering (3×2 visual preset grid), decrease indent, increase indent | clear formatting. Strikethrough is only under Format › Text, as at Google. There is no spelling button; the SDK has no spell check.

Style, font, size, bold, italic, underline, text/highlight colors, alignment, line spacing and list type show the format at the cursor (read from the SDK's selection service, see [editor.md](../editor.md)). For paint format only the command's success was confirmed ⚠.

## Comments

Comments are saved in the document's snapshot, by one author, with no notifications and no list of people to mention. Comments by several people come with the comment service of collaboration.
