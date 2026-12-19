# The editor shell, compared with Google's

A file opened from another workspace page has a return link at the start of the right-hand header actions. The product mark follows the same destination and saves before leaving. Opening an editor directly keeps the product mark linked to its home.

The seven editors share one shell, [Editor.tsx](../../platform/client-core/src/editor/Editor.tsx), styled in [editor.css](../../interfaces/google/skin/editor.css). It follows the shell of Google's editors, which is the same in Docs, Sheets and Slides. Sizes were read from Google Slides on 2026-11-19 in a window 2152px wide. The content of the menus is compared in [menus/](menus/).

## Title bar

Between 671 and 960 CSS pixels wide, the desktop editor keeps the file name and actions in a 48 px first row. The menu uses the width below both groups. Labels stay intact and the menu can grow by a full 24 px line when needed. At 768 px in the Chinese Slides editor, all nine menus fit in one line. The mobile SDK keeps its own controls.

| Part | Google | This application |
| --- | --- | --- |
| Whole | Title and menus take two rows, 60px together, on `#f8fafd`. Below is the toolbar, a 40px capsule (16px left and right, radius 28px, `#f0f4f9`) | The same. The toolbar is at y=66; Google's is at 65 |
| Product icon | A 48px round link at (8, 7) with a 36px icon, leading to the product's home page | The same. The icon is this application's own mark for the product |
| File name | At x=54, y=10; 24px high, 18px type, as wide as its text | The same. A hidden copy in the same type sets the field's width |
| Icons after the name | Star, move and cloud state, 28px each, 4px apart | The same. Move opens the move dialog. The cloud shows that the file is saved; while saving, "Saving…" appears next to it, and after a failure it becomes a retry button. On a workspace server it follows the collaboration service: saved once the server has every change made in this tab. Univer's own status icon is hidden there, so the file has one status, as in Google |
| Menu bar | At x=54, y=34; buttons 24px high, padding 2px 7px, 14px type | The same |
| Right side | Version history and comments as 42px round buttons; Slides adds a Slideshow split capsule; Share is a split capsule, 40px high, `#c2e7ff`; the account picture is last | Version history opens the SDK's history panel ("Edit History" in Sheets) beside the canvas, where versions can be looked at and restored; it is disabled with the reason for someone who may not see versions, and where the page has no workspace server. The comments button runs the product's View › Comments and is absent where the product has no comments. Slides renders a 40px outlined split capsule (`Slideshow` + 32px caret) opening all four SDK playback modes (beginning/current, single-screen/dual-screen). Share opens a small menu: "Share with others" opens Drive's Share dialog ([drive.md](drive.md#the-share-dialog)) when the files are on a workspace server and is disabled otherwise; "Copy link" works. The account picture and its menu are last. Meet and Gemini do not appear |

## Menus

| Item | Google | This application |
| --- | --- | --- |
| Entry | 32px high; an 18px icon at x=13; text from x=38 in 14px type | The same |
| Icons | Both top-level entries and submenu entries show icons where Google Docs/Sheets/Slides do; a submenu is marked by a small solid triangle | Icons are assigned by entry id in [menuIcons.ts](../../platform/client-core/src/ui/menuIcons.ts) for top-level and submenu entries alike, so a product's menu definition needs no change. They are Material Symbols; submenus have the same triangle |
| Panel | White, radius 0 4px 4px 4px, shadow `0 2px 6px 2px rgba(0,0,0,.15)` | The same, at least 280px wide (`--ow-color-surface-tonal` with a 1px `--ow-color-divider-soft` border in dark mode). **File › Share › Share with others** opens the Share dialog when connected to a workspace server, and **File › Version history** opens the collaboration history panel when permitted |

## Toolbar

On 2026-11-19, in a window 2152px wide, the sizes and the order of the toolbar were read from the DOM of one editable file each in Google Docs, Sheets and Slides. The component is [Toolbar.tsx](../../platform/client-core/src/ui/Toolbar.tsx); each product's entries are in its `.menus.ts` file.

| Part | Google | This application |
| --- | --- | --- |
| Button | A 30×30 box every 32px, radius 4px, 20px icon | The same; icons are Material Symbols at 20px |
| Separator | 1×20, `#c4c7c5`, 3px on each side; two buttons across a separator are 9px apart | The same |
| Dropdown | Google Sans 14px/500, `rgb(31 31 31 / 70%)`. Text starts at +11px in a fixed width (80px for style, 55px for font) and is cut off when too long. The triangle follows the text after 5px. Whole control: style 122px, font 97px, zoom 75px | The same; zoom is 76px |
| Font size | Minus 24×24, field 34×24, plus 24×24, 3px apart, 88px in all | The same. A typed number takes effect on Enter |
| Space beside an arrow | A dropdown arrow never touches the edge: 13px to the right edge in toolbar dropdowns, about 6px in buttons with an icon and a triangle, 12px in the editing mode | The same. Every control with an arrow in the application was measured by this rule: the language dropdown in Settings draws its own arrow 12px from the edge; "Owned by anyone" on the home page has 8px; the editing mode has 12px |
| Buttons with a menu | Color, border, function and "123" more formats: 32px, no triangle. Align, wrap and rotate: icon and triangle, 39px. Lists and merge cells are split buttons: 30px plus a 12px triangle | The same, except split-button triangles are 24px wide (`--ow-control-height-24`) to meet WCAG 2.2 SC 2.5.8 target size ([accessibility.md](accessibility.md)) |
| Pressed button | `#d3e3fd` | The same (`--ow-color-primary-container` background with `--ow-color-on-primary-container` foreground in light and dark themes) |
| Open list | White, radius 4px, entries 32px high | The same; it uses the measures of the menus |
| Ends | On the left, a 100×38 "Menus" search box (Alt+/) that lists matching menu entries as you type. On the right, Docs has the editing mode ("Editing"), and all three have the arrow that hides the menus (Ctrl+Shift+F) | The same. The search box lists up to 8 matching entries with the menu each is in; Enter runs one; an unavailable entry is disabled. In the editing mode only Editing can be chosen; Suggesting and Viewing are disabled (the SDK has no suggesting mode, and the read-only view is not connected). Hiding the menus hides title and menu bar and leaves the toolbar |
| Order | Zoom is in the first group with no separator before it. In Docs, align through clear formatting is one group. In Slides, Background and Transition are each set apart by separators | The same |

Entries by product, with · between groups:

| Product | Google's toolbar | This application |
| --- | --- | --- |
| Docs | Undo, redo, print, spell check, paint format, zoom · style · font · size · bold, italic, underline, text color, highlight color · link, comment, image · align, line spacing, checklist, bullets, numbering, decrease indent, increase indent, clear formatting · input tools | The same, without spell check and input tools (the SDK has neither). Strikethrough is only in Format › Text |
| Sheets | Undo, redo, print, paint format, zoom · currency, percent, fewer decimals, more decimals, 123 · font · size · bold, italic, strikethrough, text color · fill color, borders, merge · horizontal align, vertical align, wrap, rotate · link, comment, chart, filter, filter views, functions | The same, without filter views. Underline is only in Format › Text |
| Slides | New slide · undo, redo, print, paint format, zoom in, zoom · select, text box, shape, line · comment · Background · Layout · Theme · Transition | Tools show icons only (Image opens an upload / Drive menu); Background and Transition are text buttons opening the SDK's Format Background and Transition panels. Select, line, Layout and Theme are absent. Text formatting (font, size, bold, italic, underline, text color, line spacing) stays in place and disables until a text box or text-bearing shape is selected or edited |

### Live Univer theme synchronization and custom Office dialogs

All mounted Univer editors (Docs, Smart Docs, Sheets, Slides, Smart Tables, Whiteboard, PDF) subscribe to the active interface pack via `syncEditorTheme` ([theme.ts](../../modules/office/client/theme.ts)): toggling `data-theme="dark"` or updating the organization brand ramp (`TOKENS_CHANGED`) updates Univer's theme palette and dark mode live (`setTheme` / `toggleDarkMode`) without reloading the editor.

Custom Office dialogs and Admin pages ([DocumentSettingsDialog.tsx](../../modules/office/client/DocumentSettingsDialog.tsx), [AgentReviewDialog.tsx](../../modules/office/client/AgentReviewDialog.tsx), [MergeReview.tsx](../../modules/office/client/MergeReview.tsx), [TranslateDialog.tsx](../../modules/office/client/TranslateDialog.tsx), [WordCountDialog.tsx](../../modules/office/client/WordCountDialog.tsx), [ProofreadPanel.tsx](../../modules/office/client/ProofreadPanel.tsx), [NotificationSettingsDialog.tsx](../../modules/office/client/NotificationSettingsDialog.tsx), [PhoneFeaturesDialog.tsx](../../modules/office/client/PhoneFeaturesDialog.tsx), [AdminCollaboration.tsx](../../modules/office/client/AdminCollaboration.tsx), [AdminDocumentManagement.tsx](../../modules/office/client/AdminDocumentManagement.tsx)) read 100% of their colors, radii, typography and control heights from `--ow-*` tokens (enforced by `interfaces/tools/tokens.mjs`), use logical RTL properties, and automatically adapt across light/dark contexts and future interface packs.

### Components

The toolbar and the menu bar are built from the unstyled components of [Base UI](https://base-ui.com) (`@base-ui/react` 1.9.0): select lists, menus and submenus, the color panel, the size field. Base UI positions them and handles keyboard and focus; the styles are the measures above. When a layer closes, focus returns to the editor, so typing continues after choosing a color, a style or a menu entry. Moving left and right in the menu bar keeps focus in the menu bar.

The popover menus of Drive, of the home pages and of the title bar, and the dialogs, use Base UI as well: popovers and dialogs in [platform/client-core/src/overlays](../../platform/client-core/src/overlays), Drive's menus in [menus.tsx](../../modules/drive/client/menus.tsx). Putting Base UI into the first script would break its size budget (measured, compressed: Popover 40 KB, with Menu 63 KB, with Dialog 66 KB). Each of the two is therefore a chunk of its own that starts downloading together with the first page. Until it arrives the button shows as usual, and a press opens the layer as soon as the code is there. The first script stays near 92 KB.

While a menu of the menu bar is open, the editor area is `inert`. The reason was measured: in the first second or two after a file opens, the SDK's editor takes focus for its own input field when it becomes ready, about 100 ms after a submenu opens, and the submenu closes. An inert element cannot take focus; it is restored when the menu closes.

### Icons

Interface icons are [Material Symbols](https://fonts.google.com/icons) (Outlined, weight 400, Apache-2.0), the family Google's editors use. A map in [scripts/icons.mjs](../../scripts/icons.mjs) says which symbol draws each icon name the code uses; `node scripts/icons.mjs` reads the paths from `@material-symbols/svg-400` and writes [platform/client-core/src/ui/icons](../../platform/client-core/src/ui/icons), one module per icon, so a page carries only the icons it draws. [symbol.tsx](../../platform/client-core/src/ui/symbol.tsx) wraps a path as a component that takes the properties the earlier lucide icons took.

The glyphs inside the seven product icons are not Material Symbols. They are this application's own marks: five are lucide line drawings, and Smart Docs and Whiteboard are drawn for it on lucide's grid ([glyphs.ts](../../modules/office/client/glyphs.ts)). Which symbol stands for which Google button was chosen by name; the icons were not compared with Google's pixel by pixel.

### Format at the cursor

All three toolbars show the format of the selection. Docs' Facade has no reader for the format at the cursor, so [doc.ts](../../modules/office/client/doc.ts) asks the SDK's selection service and reads the style of the text the selection covers with `getStyleInTextRange`; the paragraph style, horizontal alignment, list preset, line spacing and paragraph spacing come from the first non-empty paragraph in the selection (`pickFormatParagraph` in [doc-list-plan.ts](../../modules/office/client/doc-list-plan.ts)). A heading shows the size its text was given. The bold that comes with a heading style does not count as bold being pressed, as in Google.

Docs toolbar and Format menu controls follow Google Docs' visual menus:

- **Bulleted and numbered list menus.** Both the toolbar split-button dropdowns and **Format › Bullets & numbering** open a 3×2 visual preset grid (74×56px tiles, 6px gap, 8px padding) showing miniature three-level nested list rows matching the SDK's exact `PRESET_LIST_TYPE` markers, with localized tooltips and `aria-label` names rather than visible words. Active list controls show the pressed state and highlight the active preset tile. Applying or switching lists across a multi-paragraph selection skips empty lines (while keeping single-blank-line list creation and clean toggle-off, via [doc-list.ts](../../modules/office/client/doc-list.ts)).
- **Alignment, line spacing, colors, styles and tooltips.** The Docs Align toolbar menu opens a compact 4-icon horizontal strip and updates its trigger icon to the active alignment; Line & paragraph spacing offers Google Docs' quick presets (Single, 1.15, 1.5, Double, Add/Remove space before or after paragraph, Custom spacing); Text color and Highlight color show an indicator bar under the icon and highlight the active swatch; Paragraph style and Font family dropdowns preview heading proportions and font faces; toolbar button tooltips render via `data-tooltip` (with keyboard shortcuts and no native `title` overlap).

Still different from Google:

- The checklist has one preset and no triangle (the SDK ships one checklist style).
- The editing mode button is narrower than Google's 161px, and Suggesting and Viewing cannot be used.

## Mentions in the text

MN2 ([decision 0094](../decisions/0094-mentions-held-then-told-and-in-the-editors.md), points 1 and 4). Typing @ at the start of a word in a document's body, header or footer, in a cell or the formula bar, or in the text of a shape in Docs, Sheets and Slides, a text box, a placeholder and a table's cell on a slide included, opens the workspace's one people list ([README.md](README.md#people), "Picker and @ menu"): people only, filled from the directory, under the @ in the SDK's popup, which follows the canvas as it scrolls. ↑ and ↓ move, Enter or Tab picks, Escape closes it until another @ is typed; a click picks without leaving the text. In a cell that starts with `=` or `'` it does not open. In a shape the panel stands under the @ in the shape's own text editor, the SDK's, laid over the shape while it is edited. The panel is the people list's own: up to 400 px wide here, since it stands in the text rather than under a field, and up to 392 px high.

The pick is "@" and the name, a field with the person's id, and a plain space after it. The SDK draws a field as text only, so a mention is text in the colors of Google's person chip, `#0b57d0` on `#e9eef6`; Google Docs inserts a people chip for an @, which shows related information on hover and grants no access by itself ([Google's help on smart chips](https://support.google.com/docs/answer/10710316)); the SDK cannot draw a chip, so none is faked here, and the card on hover is MN4's. These values are chosen from Google's palette, not measured: the on-screen comparison with Google Docs in the Business Plus organization was not made in this step.

After a pick the author sees the platform's notice "… will be notified in N seconds · Undo" ([README.md](README.md#people), "Notice after a mention (MN1)"); its Undo also takes the mention out of the text. A cell whose draft became a formula while it holds a mention is not committed: the SDK's message says "A mention cannot be in a formula. Remove the mention, or write the cell as text."

## Where the snapshot download went

A "Download snapshot" button used to sit where Google has Share. The Univer snapshot is now under **File › Download › Univer snapshot (.univer.json)**, and "Download" on an editor's file in Drive gives the same format.

## Not there yet

- The history panel is the SDK's own, in its look, not Google's.

## Comments

The threads, their editor and their commands are the SDK's; their look is the workspace's, in every Office editor (`modules/office/client/comment-look.tsx` and `comments.css`). It follows Google's comments as its public documentation and Material 3 describe them; it has **not been measured** against Google Docs, Sheets or Slides yet.

| Part | Here |
| --- | --- |
| Panel | Titled "Comments" in 16px/500; a 40px round close button; the filters are outlined chips 32px high, radius 8px, and on a phone the SDK's row of segments |
| Thread | Radius 12px with 12px above, 14px on the sides and below. The selected open thread has a 5px gold line. At rest on the tonal surface; the one being read, or written, on white with a shadow, in the dark on a lighter surface |
| Beside a cell | The same card, 320px wide, which scrolls as a whole beyond 480px or 70% of the window |
| What it is on | One 12px line above the first comment: the quoted words, the cell and its sheet, the object and its slide |
| Comment | The 32px avatar sits beside the name in 14px/500 and the time in 12px. Cards with up to 285px of inner width put the time below the name. Replies stay in time order. A quoted reply shows its target above the text. |
| Actions | The thread header holds Previous and Next in panel order, a divider, Copy link and Resolve or Re-open. React, Reply and More appear in the author's row on hover or focus and remain visible on touch screens. These buttons are 28px round on desktop. More offers Edit and Delete by permission, and Translate when configured. |
| Writing | One outlined field below the active discussion with attachment and emoji buttons. Reply sends to the thread unless someone selected an individual comment. Cancel and Reply are 36px high. |
| Mentions | @ in the field opens the workspace's people list beside the text, as in the document's own text; the arrows move in it, Enter or Tab picks and Escape closes it, and none of them sends the comment. A mention is in the primary color. Once the comment is sent, the author sees who will be notified, with Undo. From Google's public documentation, not measured |
| For decisions | "Use as evidence…" waits in the comment's More menu, as on a chat message; the card itself says nothing of decisions until one follows the comment, and then shows its stances at the foot |

Most comments are people working together and concern no decision, so nothing asks about one on the card. Where an organization turns on Evidence Extraction, new comments are read for evidence by a model and proposed to the decision's owner in one batch, without anyone pressing anything ([decision 0089](../decisions/0089-decision-evidence-anchors-provenance-stances.md)).

The texts are Google's in English and Chinese; other languages keep the SDK's until the step that finalizes them. The styles name the markup of the pinned SDK version, so a new version is compared with `comments.css` before it is taken.

## Viewing and commenting

Office suppresses Univer's protected-range dialog and permission warnings in read-only previews, for viewers and commenters, and in both live worktrees and merge previews. The editor still enforces permissions. People can edit allowed content in a live worktree. In the main file, editors still see alerts for protected parts. Changing a person's role updates these alerts in the open editor (AT-05, AGP-052, AGP-053).

Someone who may only view sees a "View only" pill after the move button, 28px high, radius 14px, an eye and 14px/500 type on `#e9eef6`; someone who may comment sees "Comment only" with a comment icon in the same pill. The name cannot be changed and Move is disabled. On a workspace server the editor itself follows the role through Univer's permission points: a viewer's canvas takes no edits, a commenter adds comments and nothing else. A change of role reaches an open editor within a few seconds without reopening it, and someone whose access is taken away sees "You no longer have access to this file" in place of the document. Google shows the same with its mode switch set to Viewing; the "Comment only" pill is not yet measured against Google.

Docs and Slides keep zoom and the permission-checked print action in their read-only toolbars. Commenters also get Insert comment. The Docs Editing switch and the Slides filmstrip creation button appear only with edit access. Changing a role updates these controls in the open file. On phones these two products use the workspace review toolbar for viewers and commenters, and the native mobile workbench for editors.

- The toolbar's remaining differences are listed in its section above.
- Base and Board keep the SDK's own toolbars; below the title bar they do not follow Google's layout.

## On a phone

Docs, Smart Docs and Sheets expose the pinned SDK's compact editing history bar. The workspace still draws its own desktop toolbar. The SDK requires both `header` and `toolbar` on its mobile workbench before it displays the registered history actions. The preset integration test verifies these flags and the original desktop registration. Phone-sized and physical interaction for this correction remains to be qualified.

The PDF editor uses the SDK’s own phone workbench. It opens an editable file in the page overview. Tapping a page opens continuous editing; the preview button returns to the thumbnails. A reader opens the SDK’s read-only viewer. The zoom menu offers printing when the file permits it. The [reference guide](references.md) explains why the SDK provides the visual reference for PDF.

The other editors keep one row above the SDK's mobile interface, and the shell's version history button is not drawn there. A spreadsheet opens its edit history from the SDK's own mobile controls; Docs, Slides, Smart tables and Whiteboards have no mobile part for it in Univer 1.6.0 and offer none on a phone ([design/clients.md](../design/clients.md#1-form-factors-in-the-page)). Not measured: the SDK's mobile history panel was not captured at 390×844 for this step.

**Feature availability on phones** opens from the editor's More actions menu or from desktop Help. The dialog lists only the current editor's missing mobile controls and explains why they are unavailable. Sheets lists cell notes, pivot charts and slicers. Docs and Smart Docs list references, the table of contents, structured fields and version history. Slides lists version history, Smart tables lists comments and version history, and Whiteboards lists ink, board LaTeX and version history. PDF has no such entry. This is information about the installed Univer editor and uses the workspace's existing dialog. At 1440×900 in production Chrome on 2026-11-29, the Sheets dialog capture was 406×274 pixels and its Close button was 40 CSS pixels high. SQLite and PostgreSQL produced the same capture. The Google apps do not list the mobile controls of an installed Univer SDK. The actual mobile features still depend on [Univer's phone interfaces](../design/clients.md#1-form-factors-in-the-page).

Chromium measured a synthetic blank PDF in the light theme on 2026-11-23. Dimensions and positions below are CSS pixels from the Open Workspace production build.

| Viewport | Element | Position and dimensions |
| --- | --- | --- |
| 390×844 | Workspace header and SDK content | Header 390×56. SDK content at (0, 56), 390×788. |
| 390×844 | Page overview and first thumbnail hit area | Overview at (0, 104), 390×599, background `#f8fafd`. First page at (16, 148), 173×220, 8 px radius. |
| 390×844 | Page controls | Organize pages at (8, 57.5), 117.2×44, with 1 px vertical and 8 px horizontal padding. In the editor, Back at x=8 and More actions at x=338 are each 44×44, with 6 px corners. |
| 1440×900 | Desktop frame | Header 1440×60. Menubar at (54, 34), 346×24. Editing toolbar at (127, 66), 1253×40. SDK content begins at y=114. |

The measured page controls used 14 px type on a 20 px line in `#1f1f1f`; the computed font stack began with Google Sans Variable and Roboto Variable. The [layout run](https://github.com/dream-num/open-workspace/actions/runs/45108504132) retains the metrics and screenshots of this synthetic file.

## Translate

The Docs and Smart Docs Tools menu opens **Translate document**. The spreadsheet and presentation editors have corresponding Tools entries. On a phone, More actions in the editor header opens the same dialog. The form takes the translated copy's name, a target language tag and an optional organization glossary ID. It checks whether translation is available in the caller’s organization and saves pending editor changes before submitting the task. On completion the link opens the new file. The organization selects the translator in Admin.

On 2026-11-23, Chromium on the production build measured a 405×434 px dialog at 1440×900 and a 358×434 px dialog at 390×844, leaving 16 px on either side on the phone. Both had 24 px padding, 28 px corners, 56 px fields and a 24 px title on a 32 px line. The computed colors were `#ffffff` and `#1f1f1f`; the font stack began with Google Sans Variable and Roboto Variable. The [two-database browser qualification](https://github.com/dream-num/open-workspace/actions/runs/45086926196) retains its screenshots and measured styles. These measurements come from Open Workspace.

The Google Docs Tools menu contained Translate document in the 2026-11-19 [menu inspection](menus/docs.md). Its dialog was read on 2026-11-24, in the light theme at a viewport of 2012×1081, opened and closed without translating. The account was the personal Google account signed in to the owner's Chrome that day, not the Business Plus test organization; the dialog is part of Docs in every edition:

| Part | Google Docs › Tools › Translate document |
| --- | --- |
| Dialog | 448×332, white, radius 28px, centered over a scrim of `rgb(0 0 0 / .32)` |
| Title | "Translate document", 24px/32px `#1f1f1f`, padding 24px 24px 16px |
| Line | "Create a translated copy of the current document", 14px/20px `#444746`, 400px wide |
| Name | An outlined field 400×56 labeled "New document title", holding "Translated copy of" and the file's name in 16px/24px |
| Language | A field 400×56, "Choose a language", padding-left 16px, opening a list |
| Buttons | Cancel, a text button 40px high with padding 0 12px; Translate, a filled button 109×40 with padding 0 24px, at 12% `#1f1f1f` with its label at 30% until a language is chosen; both radius 20px |

The workspace's dialog has the same padding, corners, 56px fields and title. It differs in two places, each on purpose. It is 405px wide, the workspace's width for a dialog unless a dialog sets its own, measured on Google Drive's New folder dialog, where Docs' own is 448px. It is taller, 434px, because it has a third field, the organization's glossary, which Google Docs does not offer. Google Docs has no page for a phone browser, so the phone dialog follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)).

## Document settings

File › Settings opens the document's own locale (G6): **Settings for this spreadsheet** in Sheets, **Settings for this document**, **presentation** or **smart table** in the others. It follows Google Sheets' File › Settings, whose General tab holds the spreadsheet's Locale and Time zone, and Google Docs' File › Language, which sets the language of a document's content. Here File › Language stays where it was, the interface language, because the editors' language menu already switches the interface; the content language is the first field of Settings instead.

| Field | Is | State |
| --- | --- | --- |
| Language of the content | The document's content language, a BCP 47 tag; set on the editor's element as `lang` | Available to editors |
| Locale (spreadsheets and smart tables) | The calculation locale | Available to editors; the note says Univer 1.6.0 takes function names from the interface language |
| Time zone (spreadsheets and smart tables) | The calculation time zone, fixed from the owner's settings | Disabled, with the reason: Univer 1.6.0 works out `NOW()` and `TODAY()` in the zone of whoever calculates |
| Date system (spreadsheets) | 1900 or 1904, the workbook's own | Shown, not offered: changing it would move every date |
| Right-to-left content | | Disabled, with the reason: Univer 1.6.0 lays content out left to right |
| A note, for a spreadsheet made by a CSV import | The encoding, delimiter, decimal separator and date order it was read with | Shown |

Saving is **Save settings**, as Google names it; a conflict with someone else's change says so. The dialog is the workspace's dialog: its width, padding, corners and title are those measured for Translate above, its fields the interface pack's, and its notes 12px on a 16px line in `--ow-color-on-surface-variant`.

Not compared yet: Google's dialog was not captured for this step, so neither its sizes nor its tabs (General and Calculation) are recorded here. The next step that touches this dialog captures Google Sheets › File › Settings and Google Docs › File › Language at 1440×900 and 390×844, as the issue of G6 (#22) describes, and writes the differences here. The browser test `tests/office-locale.spec.ts` attaches a screenshot of the dialog.

File › Agent changes, below File › Settings, opens the document's "Agent changes need review" (AP5, revised by BP60 Part N) in the same dialog and with the same measures: one checkbox with its help in 12px/16px, disabled with the reason where it cannot be turned on, and below it "Worktrees of this document", a table in 12px/16px with the columns State, Written by, Reviewed by, Merged by and Actions (Open, Submit for review, Confirm, Review changes, Ask for changes, Discard, as the reader may). Each active worktree row displays deterministic server-computed change facts, storage size, any "Suggested by content" or sibling-conflict badge, and either one-click **Confirm** (for low-impact changes) or a mandatory **Review changes** prompt for high-impact changes. Open reloads the editor on the worktree, at `#/file/<id>/worktree/<worktree id>`. Google's editors have no such setting, so there is nothing to compare it with; its place follows theirs for what belongs to one document.

Where the organization does not offer worktrees and the document's setting is off, the entry is disabled, with "Your organization does not offer this. An administrator turns it on in Admin" as its reason; for a PDF, with the SDK's reason. On a phone the entry is under the editor's More actions.

### Reviewing a worktree

A submitted worktree has **Review changes** in place of Merge and Ask for changes, for those who may review or merge it: the document's owner, whoever manages it and the reviewers its setting names. Anyone else who may read the document sees the button disabled, with "Only the document's owner, whoever manages it and its reviewers see what merging would make, since it holds changes nobody has merged yet" in 12px/16px below it (the owner, 2026-11-28). It opens **Review agent changes**, the review of the whole worktree, which follows Google Docs' review of suggested edits (Tools › Review suggested edits), where the document stays in view with the suggestions in place and a list beside it accepts or rejects them:

| Part | The workspace | Why it differs from Google |
| --- | --- | --- |
| The document | On the left, "After merging": the product's own editor on the Univer SDK's merge preview, read-only as a viewer's canvas is (it selects, scrolls, copies and prints; it does not edit or comment) | Google marks each suggestion in the document itself. The SDK merges a worktree whole and shows the result, not the marks |
| The list | On the right, a column 360px wide: who wrote it, whether it fits the document as it is or is applied over what people wrote meanwhile, and "What merging changes", a 12px/16px table of Where, Now and After merging (cells of a sheet as `Sheet1!A3`, paragraphs of a document as `¶ 2`, the first 50) | Google lists each suggestion with its own Accept and Reject. A slide, a smart table or a whiteboard is shown whole, and the list says it is not compared change by change |
| The answers | At the bottom: Back to the list, Discard, Ask for changes, and Merge, filled | Google accepts or rejects each suggestion, or all. Here all of the worktree, since the SDK merges it whole |

The dialog is the workspace's dialog (24px padding, 28px corners, its title 24px/32px) made as large as the window allows: `min(1200px, 100vw − 32px)` by `min(840px, 100vh − 32px)`, the editor in a 1px `--ow-color-outline-variant` frame with 8px corners and 24px between it and the list. On a phone (under 600px) it takes the window less 8px on each side with 16px padding, the editor at least 280px high above the list. Merge passes the revision the review was made against; a document that moved meanwhile is reviewed again, with "The document changed while you were looking".

Measured on 2026-11-27 by `tests/agent-review.spec.ts` on the production build in Chrome on the owner's Mac, light theme, a submitted worktree of a sheet (run 46003255517):

| Window | Dialog | Editor | List | Text |
| --- | --- | --- | --- | --- |
| 1440×900 | 1200×840 at (120, 30), white, 24px padding, 28px corners | 768×656 | 360×684 | Title 24px/32px, list 14px/20px, Google Sans Variable then Roboto Variable |
| 390×844 | 374×812 at (8, 16), 16px padding, 28px corners | 342×376 | 342×252, below the editor | The same |

The dialog's size includes its padding: the workspace's other dialogs leave theirs outside, which an earlier run (45989968966) showed putting the review 8px beyond each side of a phone's window.

### A browser agent's page

`#/file/<id>/agent?token=…` opens the editor as an app (AGP-053). A line over the editor's top edge says so, "Working as Pricing: what is changed here is the app's, and its changes to a reviewed document wait for a person's review.": 14px/20px medium on `--ow-color-inverse-surface`, 16px corners, 6px by 16px padding, 8px below the editor's top, at most 640px wide, centred. Agent changes, Settings and Copy link in the File menu are disabled with "This page works for an app. Open the document yourself to do this". Google's editors have nothing like it.

Not compared yet: Google Docs' review of suggested edits was not captured for this step (the browser of the batch that built it had no access to Google's products), so its sizes are not recorded here, and the layout above follows the workspace's dialog and the 360px of the workspace's side panel beside an editor ([copilot.md](copilot.md)). The browser test `tests/agent-review.spec.ts` measures the dialog at 1440×900 and 390×844 and attaches the measures and the screen.

## Embedded

A host's page opens a file's editor in a frame at `/embed/editor` with a session it was issued (AT-02; [Drive, Embedded picker](drive.md#embedded-picker) for the picker).

Google Docs opened by its address with an embedding mode, read on 2026-11-24 in the owner's Business Plus test organization at 1440×867 CSS pixels, light theme, on a test document. Nothing was changed.

| Address | Google Docs |
| --- | --- |
| `…/edit?rm=embedded` | No title bar: no product mark, file name, star, Share or account. The menu bar stays at the top (33px), then the toolbar (40px high from 33px down), the ruler (16px) and the editor from 97px down, on `#f8fafd`. The outline at the left and Gemini's panel at the right stay |
| `…/edit?rm=minimal` | No title bar, no menus and no toolbar: the ruler (16px) and the editor under it |
| `…/preview` | The page alone, for reading: no ruler, menus or toolbar; the editor fills the window on `#f8fafd` |

| Part | The workspace | Why it differs |
| --- | --- | --- |
| Head | One row 48px high above the editor: the product's icon, the file's name, the state of saving, and Save or Reload | Google's embedded mode has no row of its own and saves by itself. A session's editor saves when asked and says where it stands, a conflict included, because the host cannot show that |
| Menus and toolbar | The editor's own, as the SDK draws them in the frame | The same as `rm=embedded` |
| Reading | A session issued to read opens the same editor, marked read-only in the head | Google has an address of its own for it, `/preview`. A session's access decides here, not the address |
| Title bar, sharing, account | Absent | The same: the host's page carries them |

### In an app's WebView

A native app opens a file at `/embed/editor?host=app` in a WebView (K5). The page is the same embedded editor, on the mobile editor wherever the screen is a phone's, with one difference in its head: a Back button first, 44×44 with 6px corners and a 24px arrow in `--ow-color-on-surface-variant`, the measures of the phone editor's Back above ([On a phone](#on-a-phone)). Back saves what is pending and tells the app to close. On a 390px window the head keeps 8px padding, so Back sits at x=8, as in the phone editor; `tests/embed.spec.ts` checks that and attaches a screenshot.

Not compared yet: Google Docs opened from Google Drive's app on a phone was not captured for this step (no access to Google's apps or account). Its head, its saving state and its way back are to be read at 390×844 as [references.md](references.md) says and written here beside the workspace's.

## Scripts

What the page does with Chinese, Japanese, Korean and Arabic text, as built with G5 (2026-11-24). **Nothing in this section was measured on a Google product**: the step ran without a browser and without access to a Google account, so Google Docs' font menu, its line heights per script and its right-to-left paragraphs are still to be captured as [references.md](references.md) says, at 1440 and 390 wide, and the two columns of a table like those above are missing their first.

| Part | This application |
| --- | --- |
| Fonts of the interface | The interface pack's three stacks, unchanged for a page in English that shows Latin text |
| Fonts of another script | Put into those stacks before their generic families, for the scripts of the reader's languages and of the names on screen: the deployment's own sets first, then the system's usual ones (`PingFang SC`, `Microsoft YaHei`, `Noto Sans CJK SC` for Simplified Chinese; `Hiragino Sans`, `Yu Gothic UI`, `Meiryo` for Japanese; `Apple SD Gothic Neo`, `Malgun Gothic` for Korean; `Geeza Pro`, `Segoe UI`, `Tahoma` for Arabic; the full lists are `systemFonts` in [fonts.ts](../../platform/intl/src/fonts.ts)) |
| Han characters | Drawn in the shapes of the reader's own language first: Japanese sets before Chinese ones for a Japanese reader, and the other way round |
| Shipped fonts | None yet for these scripts. The page takes a deployment's sets from a manifest ([the client core's design](../../platform/client-core/DESIGN.md#open)) |
| Line heights | The interface pack's, the same for every script. Whether taller lines are needed for Arabic or for Chinese is one of the missing measures |
| A name in another direction | Isolated in a `<bdi>`: it reads in its own direction inside its own box, and the columns beside it stay |
| A right-to-left interface | Sides are named logically in the stylesheets of the shell, the editor shell and Drive, so the layout turns; the arrows for back, into a folder and into a submenu are mirrored and no other icon. Not offered to anyone yet, and not looked at on a screen |
| The editors' content | Univer's. Its rendering does not follow a right-to-left direction in the release in use ([decision 0009](../decisions/0009-globalization-baseline.md)); that and the editors' font menu come with G6 |

The [offline font qualification](../parity/release-languages.md#offline-fonts-and-reconnection) records the actual desktop platform fonts for five scripts in Drive and the same-tab recovery of a deployment font.

## A draft kept on a conflict

EN1 (ENT-001, ENT-002). When a save is refused because the file moved on, keeps failing, or the editor meets a conflict with changes the server had not taken, a dialog over the editor says why and where the changes are: "Your changes are kept as a draft" once the server has them, "Your changes could not be saved" while the tab still holds them, for a protected file (kept nowhere) and without a server. It offers Compare (a table of Where, In the file now and In your draft: cells of a sheet as `Sheet1!A3`, paragraphs of a document as `¶ 2`), Download my changes (disabled with the reason when the file's settings do not let the person download it), Keep mine as a copy (a new file "<name> (my changes)" next to the original, which opens), Later and Keep theirs. A draft found when the file opens is offered in a bar under the toolbar with Review and Discard.

The dialog uses the shell's own dialog, buttons and table styles (`interfaces/google/skin/editor.css`, `.draft-*` and `.editor-draft`). It was not compared with a Google screen: Google Docs and Sheets show no such dialog for a conflict, since their own collaboration never refuses an edit, and no capture was made in the batch that built it.

### Other people in the open file

The native collaboration client supplies the authorized room’s connected members. Beside the editor actions the first other person’s 32 px portrait opens the list of names with 24 px portraits. This control is absent in a file opened alone. Browser acceptance for SUT-08 uses two independent sessions and records the open list on the inviter’s screen.

## Native editor language downloads

At 1440 × 900, a fresh installed Chrome context opened each row through the production Sheets mount. The private build includes Sheets and Docs. The table counts dedicated locale entry files identified in that build’s Vite manifest and their HTTP response body sizes before and after browser decompression. Shared JavaScript chunks and other assets are outside these figures. Each sheet opened its cell menu and displayed its native Copy command.

| Requested | Native SDK language | Locale bytes before opening | Selected locale files | Selected response bytes | Decoded bytes | Other locale bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| English | English | 0 | 17 | 80,230 | 426,213 | 0 |
| Simplified Chinese | Simplified Chinese | 0 | 18 | 88,569 | 389,057 | 0 |
| Japanese | Japanese | 0 | 18 | 94,847 | 493,896 | 0 |
| Traditional Chinese | Traditional Chinese | 0 | 18 | 90,111 | 386,799 | 0 |
| Korean | Korean | 0 | 18 | 88,782 | 454,029 | 0 |
| French | French | 0 | 18 | 112,627 | 620,295 | 0 |
| Spanish | Spanish | 0 | 18 | 88,741 | 467,590 | 0 |
| German | German | 0 | 18 | 117,154 | 615,032 | 0 |
| Brazilian Portuguese | Brazilian Portuguese | 0 | 18 | 106,770 | 573,705 | 0 |
| Arabic | Arabic | 0 | 18 | 118,241 | 727,473 | 0 |
| Italian | English fallback | 0 | 17 | 80,230 | 426,213 | 0 |

The Arabic Copy control had computed direction RTL and a width of 59.33 px. The first glyph began at x=252.20 and the last at x=239.53. The entire menu control lay within the viewport, from x=217.67 to 277.00. The supported SDK language and the content direction of an individual spreadsheet remain separate settings.

The same build mounted a German, Brazilian Portuguese and Arabic document in three new contexts. Each loaded the selected native toolbar and exactly one off-language file, the English structured-field dictionary. The toolbar returned each package’s localized Bold label. The structured-field control returned Content Control in all three.

Run `node --disable-warning=ExperimentalWarning tests/verification/office-locales/qualify.mts` on Node 24 with installed Chrome. The script compiles only the real Sheets and Docs entries. The application translation and release evidence is recorded in the [workspace language inventory](../parity/release-languages.md).

## Protected parts (PP1)

Compared with Google Sheets' **Data › Protect sheets and ranges** from its public help page ([Protect, hide, and edit sheets](https://support.google.com/docs/answer/1218656?hl=en)), not on screen: the on-screen comparison, with measured sizes, is not done in this package and is left to its reviewer.

| Google Sheets | Here |
| --- | --- |
| A panel on the right, **Add a sheet or range**, tabs **Range** and **Sheet** | The SDK's protection panel, from Data › Protect sheets and ranges and from Show › Protected ranges, with range and sheet; documents, presentations, smart tables and whiteboards open a panel and a dialog of the workspace from the SDK's own entries, for sections, paragraphs, slides, tables, records and objects. File › Protected parts lists every protected part of any of them |
| **Restrict who can edit this range**: Only you, Custom, Only domain, Copy permissions from another range | Only the people the protection names, or every editor of the file (`edit: named` or `all`); people and groups are chosen with the workspace's one people picker, who has the file first. "Only domain" and copying another range's permissions are not offered |
| **Show a warning when editing this range** | Not offered: the SDK's panel has no warning mode |
| The owner can always edit; editors cannot take permissions away from owners | The file's owner passes every protection. Whoever protected a part passes it, changes and removes its protection and chooses whom it names, while they may edit the file; the file's managers manage it too, limited by it until named (the owner's decisions of 2026-12-11 and 2026-12-12) |
| An editor named on a range appears to be able to change or remove its protection ([Apps Script's reference](https://developers.google.com/apps-script/reference/spreadsheet/protection)) | Someone a protection names changes what it covers, not the protection (the owner's decision of 2026-12-12, which wins over Google's rule) |
| "This shouldn't be used as a security measure": protected content can still be copied, printed and exported | The same holds for reading; changing is refused on the server for every way in. A whole copy of a file is refused to who does not pass every protection: a dialog names the parts and asks for access to each |
| No "only me can view" | No "no one else can view" either: every reader receives the whole document |

The SDK draws a shield button of its own in a few places, on a smart table's record page and dashboard, in a whiteboard's object list and on shapes of a document. Its dialog cannot be replaced from outside: it names people from the list of who may edit the file. File › Protected parts has the picker for those parts too.
