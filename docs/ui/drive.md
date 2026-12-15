# Drive: files, previews and shared drives

Drive is the file manager (`#/`, `#/files`, `#/projects` and so on) and follows Google Drive. The files of every product are here, together with uploaded pictures, videos, Markdown and other attachments.

The code is [Drive.tsx](../../modules/drive/client/Drive.tsx) (the page), [drive.css](../../modules/drive/client/drive.css) (styles), [uploads.ts](../../platform/client-core/src/uploads.ts) (telling file types apart), [Preview.tsx](../../modules/drive/client/Preview.tsx) (the viewer) and [OfficePreview.tsx](../../modules/drive/client/OfficePreview.tsx) (the inline read-only Office previewer).

Drive opens the picture editor in its picker. Images no longer occupy a separate launcher tile. With the default app set at 1440 × 900, the Google pack launcher measured 822 px high, including a 738 px card. The three-column grid and first group are unchanged.

## Public viewing (AUTH-05, review)

A manager expands **Public link · Read only** under General access. The ordinary copy button disappears while this section is open. Only the generated link opens a public view. The default is off. Admin › Apps › Files & documents › Drive controls availability, password requirements and maximum lifetime. Revoking remains possible while the organization has disabled the feature.

The form uses two columns where both can fit at 185 px with a 12 px gap, then one column. Text inputs are at least 40 px tall. The anonymous password card takes up to 400 px of content width. The text reader uses up to 720 px. These are product-specific controls, separate from the Google reference. Forms and Sites retain their own publication settings.

## Layout

On narrow screens the file filters wrap as whole buttons, keeping the Modified menu within the viewport.

Read from Google Drive on 2026-11-19 in a window 2152px wide. After rebuilding, the page was measured at the same width and positions agree within 1px (Google's page sits 1px higher as a whole).

| Part | Google | This application |
| --- | --- | --- |
| Top bar | 64px high on `#f8fafd`. Logo at x=24, 40px; "Drive" in 22px type. Search field from x=256, 834×48, radius 28px, `#e9eef6`, 16px type. Round 40px buttons on the right | The same. The logo is drawn for this application: an open folder in blues with a cloud on its front, not Google's three-colored triangle. The plus on the New button and on the blank-file tile is drawn too: one rounded shape in a blend from teal to indigo. On the right are help, settings, the launcher and the account picture; no Gemini |
| Launcher | The grid button opens a panel 344px wide: outside `#e9eef6`, radius 28px, 8px padding; inside a card on `#f8fafd` with radius 24px. Three apps per row in cells of about 109×96px, 40px icons, 14px names. While open, the button has a gray round background. A click outside, Esc or choosing an app closes it | The same. Drive and the home pages share one component (`AppsLauncher` in [shell.tsx](../../platform/client-core/src/shell.tsx)). There is no "Your favorites" heading and no edit button: all apps are on one card, and the current one is highlighted |
| Account | A 32px picture in a 40px round button after the launcher. Its panel is 400px wide on `#f0f4f9` with radius 28px and 16px padding, 14px below the button, its edge 29px in from the button's; a 102px card with the picture, the name in 22px and the address in 14px; 56px rows below | The same measures, taken from google.com on 2026-11-20. The panel holds who is signed in and Sign out, or says that the workspace has no accounts. With accounts, the card names the organization one works in under the address, as Google's names the domain that manages an account; the other organizations are rows under "Switch organization", as Google lists one's other accounts; an invitation waiting has its own card with Decline and Join. These were not measured against Google's |
| New button | At (16, 72), 56px high, radius 16px, white with a shadow, 24px icon, text 14px/500 | The same |
| Navigation | Entries 224×32, fully rounded; 20px icon at x=34, text at x=68; 16px between groups. Current entry on `#c2e7ff` with text `#004a77` | The same. Entries: Home, Shared drives, My files, Shared with me, Recent, Starred, Trash, Storage. Computers and Spam have nothing behind them and do not appear |
| Storage | A 4px bar and "used of total" | The same, from the browser's `navigator.storage.estimate()` |
| Content panel | A white panel from (257, 64), radius 16px | The desktop grid reserves Google's measured 56px right column, with 8px between it and the content panel. At 1440×747 the panel starts at (257, 64) and ends at x=1376. The existing app panel controls are in the header |
| Title row | 64px high, title 24px/32px, text at x=277. On the right a segmented list and grid switch, 55×32 each, the chosen one on `#c2e7ff` with a check | The same. Inside a folder the title is a breadcrumb. No details panel button |
| Filter row | Chips 32px high, radius 8px, border `#747775`, 14px/500, 8px apart | Type and Modified. People and Source do not appear |
| Selection toolbar | Replaces the filter row; 40px high, `#f0f4f9`, radius 28px, 32px icon buttons | The same: clear selection, count, share (one file, on a workspace server), download, move, move to Trash, more. A button the person may not use is disabled and says why. No Copy link button |
| Grid | Content has 20px on the left and 12px on the right, with 4px top grid padding. A folder is a 48px bar (56px on Home's Suggested folders), a file or shared drive a 1:1 square card, both `#f0f4f9` with radius 12px, 16px CSS grid gap and 0.5px item margins (17px visual gap, 236px track pitch, 219px minimum card width, 7 columns at 2152px, 33px vertical gap between folders and files). `body { min-width: 1000px }` keeps desktop at ≥ 2 columns (336.5px global maximum card width at 1044px). Card head 48px: 16px icon at +16, name at +48, a 32px more button. The thumbnail has 8px around it and radius 4px | The same. Desktop `.dr-grid` uses `repeat(auto-fill, minmax(min(220px, calc((100% - 16px) / 2)), 1fr))` with `gap: 16px`, `padding-top: 4px`, and `0.5px` item margins, matching Google's exact column breakpoints (`1045`, `1281`, `1517`, `1753`, `1989`, `2225` px) and preventing single-column blow-up between `721px` and `808px` |
| Home cards | One more 48px row under the thumbnail with a 24px picture and "You opened • time" in 12px type | The signed-in person's workspace avatar sits beside the activity. Desktop Home shows two rows of suggestions before View more |
| List | Rows 48px high with a `#c4c7c5` line below; 16px icon at +21; name 14px/500 at +57 | The same. Columns: name, owner ("me", or the owner's name), modified, size. Share, rename and star appear on hover |
| Menus | 320px wide, `#f0f4f9`, radius 4px; entries 32px high, 20px icon at +12, text at +48, shortcut in 11px/500 | The same |
| Dialogs | 405px wide, radius 28px, 24px padding, 24px title, a 56px outlined field, text buttons | The same. Every dialog in the application has this style |

The list view was first taken from the Storage page, since switching the view would have changed a preference in the measured personal Drive. Drive in the Business Plus test organization opens in the list view, and it was read there on 2026-11-23 at 1868×1097 CSS pixels:

| Part | Google Drive in Business Plus |
| --- | --- |
| Column | Home, Activity, Projects and Workspaces, then My Drive, Shared drives, Shared with me, Recent, Starred, Spam, Trash, Storage; a dismissible card at the bottom, 248×123 on `#c2e7ff` (`#004a77`), radius 0 12px 12px 0, offering the desktop app ("Sync files between the cloud and your computer", Download); an "Admin console" link and the storage used |
| Above the list | The search reads "Get answers from Drive" and has an AI Overview button. Under "My Drive ▾": an "Ask Gemini" tonal chip (133×36 on `#d3e3fd`, radius 32px), "Suggest file moves" (greyed), then the filter chips Type, People, Modified and Source (84×30, radius 8px, 500 14px/16px `#444746`); at the right a List and Grid segmented switch (55×32 each, the chosen one `#c2e7ff`) and the details toggle. A new organization also sees a "Drive Setup 40% complete" card like Gmail's |
| List | Header cells 500 14px/48px `#444746`: Name ↑, Owner, Date modified, File size, and "Sort" with an icon at the end. Rows 48px high, 14px/48px `#444746`, a 1px `#c4c7c5` line below; the name 500 14px/20px `#1f1f1f` after a 16px icon, with a shared mark after shared items; the owner as a 20px picture and "me". A selected row is `#c2e7ff` with `#004a77` text and a blue outline; hover and selection show Share, Download, Rename and Add to starred before ⋮ |
| Selection bar | Selecting replaces the chips with a bar 40px high on `#f0f4f9`, radius 28px: "× 1 selected", an "Ask Gemini" outlined pill (24px high, 500 11px/20px `#0b57d0`, 1px `#747775`), Share, Download, Move, Delete, Copy link and ⋮ |
| Details | A panel 320px wide at the right, white, radius 0 0 16px 16px: the file's icon and name 500 16px/24px with ×; tabs Details, Activity and Approvals (Workspace's); a thumbnail; "Add description"; "Who has access" with pictures, "Private to you" and "Manage access"; collapsible "Security limitations" and "File details" (Type, Size, Storage used, Location as a chip, Owner, Modified, Opened, Created, Download permissions) |

The viewer was not measured: it needs a file that is not a Google file, and none was uploaded.

## First-day originals

The enrolled guide and checklist carry the translated “Sample” label beside the name in list and grid views. The label uses the secondary text color and 12px text, within the existing 48px file row and card header measured above. It describes a workspace setup file and keeps its name visible after renaming.

## Behavior

| Google Drive | This application |
| --- | --- |
| One click selects, a double click opens | The same. On a touch screen one tap opens. Ctrl/⌘ adds to the selection, Shift extends it, Ctrl/⌘+A selects all, Esc clears, Delete moves to Trash, Enter opens |
| The context menu and a card's ⋮ are the same menu | The same: Open with ▸, Download, Rename, Make a copy, Share ▸ (Share, Copy link), Organize ▸ (move, star), File information, Available offline (disabled), Move to Trash. What the person's role or the file's settings do not allow is disabled, with "Ask the file's owner or a manager for access to do this"; Google hides some of these instead |
| Shared with me lists what others shared | Yes: what was shared on its own, not what is inside a folder of theirs one already sees, with the owner's name. Without a workspace server it says that sharing needs one |
| New menu | New folder, File upload, Folder upload, New shared drive, then the products. Google offers "blank" and "from a template" under each product; here a blank file is made directly |
| Dropping files on the page uploads them | Yes. A dropped folder is rebuilt from the relative paths |
| Dragging a file onto a folder moves it | Yes: onto folder and shared drive cards, onto “My files” and each shared drive in the side column, and onto a parent in the breadcrumb. Everything selected moves, and the move can be undone |
| A notice with Undo after moving to Trash | Yes |
| The move dialog goes through folders | Yes; from "All locations" into My files or any shared drive |
| The notice and "Empty trash" at the top of Trash | Yes. Google deletes after 30 days; nothing is deleted automatically here |
| Recent grouped by date | Yes: today, yesterday, previous 7 days, previous 30 days, earlier |
| Storage sorted by size | Lists uploads. The size of an editor's file is not recorded |
| Download | An upload downloads as it was uploaded; an editor's file as a Univer snapshot |
| Details panel, activity, the full table of keyboard shortcuts | Not there. File information is a dialog |
| Free up space in a document's details | A deliberate difference: for the owner and managers, under "Storage" in File information, "This file takes 12 MB, of which 8.0 MB are pictures only older versions use." with the text button "Free up space" and a confirmation. Google Docs has no such action (from public documentation, not measured). The section follows the dialog's other ones: the same heading and text, no measure of its own |

## How uploads are shown

Drive keeps the uploaded bytes and filename unchanged (DRV-06). Cards, rows, search suggestions and preview titles share one display name. When the mark or badge identifies an upload, the title omits the recognized suffix, including a compound suffix such as `.tar.gz`. Unidentified attachments, folders and native files keep their complete names. The full name remains available on hover and to assistive technology, search, rename and download. Searching for `.pdf` still finds `Appendix.pdf`, displayed as “Appendix” with a PDF mark.

Office and delimited uploads also have a [format badge](google-icon-palette.md#uploaded-files) after the name. Legacy XLS, DOC and PPT use filled badges, XLSX, DOCX and PPTX use tinted badges, and CSV and TSV use outlined badges. Drive chooses the viewer by extension first and by media type second, because many files arrive with an empty media type.

| Type | Recognized by | Shown as |
| --- | --- | --- |
| Office | docx, doc, xlsx, xls, pptx, ppt | Inline read-only Univer preview ([OfficePreview.tsx](../../modules/drive/client/OfficePreview.tsx)) without creating a duplicate file or showing editor menus; falls back to Try again and Download if the workspace server is unavailable |
| Picture | png, jpg, gif, webp, avif, bmp, ico, svg, or `image/*` | `<img>`. An SVG is shown as a picture and its scripts do not run. A thumbnail 416px wide is made at upload and shown in the grid, of an SVG too, drawn from an image element so that nothing inside it runs. An image file shows its result the same way. A picture the browser cannot decode, such as a TIFF or a HEIC, shows "No preview available" with Download. The top-right **Edit** button adds an image file next to a PNG, JPEG, WebP, BMP, AVIF, SVG, TIFF or HEIC picture and opens it in the image editor ([media.md](media.md#the-image-editor-compared-with-google-pics)) |
| Video | mp4, webm, mov, m4v, ogv, or `video/*` | The browser's player; whether it plays depends on the codecs the browser has. One frame is taken at upload as the thumbnail; a video the browser cannot decode shows its type icon |
| Audio | mp3, wav, ogg, m4a, aac, flac, opus, or `audio/*` | The browser's player |
| PDF | pdf | The browser's PDF viewer, with the top-right **Edit** button creating a collaborative PDF copy |
| Markdown | md, markdown, mdx | `react-markdown` with `remark-gfm` (tables, task lists, strikethrough). Raw HTML in the file is not rendered; links open in a new tab |
| Text | txt, log, csv, json, yaml, common source extensions, or `text/*` | The first 2 MB in a monospaced font; beyond that, an offer to download. CSV and TSV also offer **Edit** to create a collaborative spreadsheet copy |
| Other | none of the above | "No preview", the size and a download button |

The viewer has a dark background and a top bar with back, the file's icon and name, an `{format} · Original · Read-only` badge (with a tooltip explaining that editing creates a separate copy) for Office, PDF and delimited uploads, a top-right **Edit** primary button (with a split chevron menu when more than one app can edit the format), Download and more actions (rename, star, move to Trash). The title omits the suffix shown in the badge and keeps the full name for hover and assistive technology.

## Office files: kept as they are, or converted

Both ways exist, as in Google Drive, and keeping the original is the default ([drive-office-preview.spec.ts](../../tests/drive-office-preview.spec.ts)).

| Way | Entry | Result |
| --- | --- | --- |
| Keep & preview | Upload (default), then double-click | The original gets a [first-page cover](covers.md) in the background when the service is configured. Uploading a single convertible file shows a non-blocking toast (`Uploaded "<name>" (original kept)`) with **Preview** and **Edit copy** quick actions. Double-clicking opens the read-only Office preview without creating any copy |
| Create editable copy | Top-right **Edit** (or split menu) in the viewer, **Edit copy** in the upload toast, or **Open with ▸ Edit in … (create copy)** in Drive's file menu | Opens the **Create editable copy?** confirmation dialog prefilled with the filename minus its extension (and an app selector when multiple editors apply). Cancelling leaves Drive untouched; confirming creates a collaborative copy in the same folder and opens it in the full editor while the original stays unchanged |
| Convert on upload | "Convert uploads" in Settings | Word, Excel and PowerPoint files become native collaborative editor files at upload and the original is not kept. PDF and CSV are still kept as they are |
| Native Univer file | Double-click a native Docs, Sheets, Slides or other editor file | Opens directly in the full collaborative editor with no confirmation dialog |

| Extension | Opens with |
| --- | --- |
| xlsx, xls, csv, tsv | Sheets (the default), Smart Tables |
| docx, doc | Docs (the default; imported with pages), Smart Docs (imported without pages) |
| pptx, ppt | Slides |
| pdf | PDF |

- **Spreadsheet originals (DRV-06).** The read-only preview keeps Univer's formula bar above the grid. Selecting a cell shows its address and formula or value. Double-clicking or typing leaves the cell unchanged without a protected-range alert. In Chrome at 1440×900 on 2026-12-15 the bar measured 28 px high below the 64 px preview header.
- **Conversion runs on the workspace server**, in its exchange module. Without the server, the Office preview shows an unavailable card with Try again and Download, creating an editable copy asks for the server to be started, and "Convert uploads" falls back to keeping.
- **Snapshot handoff avoids double conversion.** When a person previews an original Office file and confirms **Create copy & edit** with the default app, the already-converted snapshot is stashed in memory (`stashPreviewSnapshot` in [storage.ts](../../platform/client-core/src/storage.ts)) so the full editor opens directly from it instead of converting the binary a second time. For copies created from Drive without previewing first (or converted on upload), conversion still runs on first open using the stored upload bytes and `importName`.

## Shared drives

A shared drive is a top-level container next to My files. The organization owns it ([architecture](../architecture.md#9-drive-and-files)). Shared with me lists files and folders others grant to you.

| Behavior | Note |
| --- | --- |
| Creating | Members who can write can choose "New shared drive" in the New menu. Guests cannot create shared drives. |
| Filtering | "Filter by name" searches the shared drive list without changing the global Drive search. |
| Place | Only at the top level. "Move" is disabled in a shared drive's menu |
| Content | Folders, new files of any product, uploads. The breadcrumb starts with "Shared drives" |
| Moving into one | In the move dialog, from "All locations" into the shared drive and on into its folders |
| Side column | Every shared drive is listed under "Shared drives"; the current one, or the one holding the current folder, is highlighted |
| Trash | A shared drive in Trash hides what is inside it; restoring brings it back |
| Home pages | The file picker can enter shared drives. Recent files are listed together |

Managers use Manage shared drive in its header to add members, change roles, and edit sharing and copying settings. Locks set in Admin appear with their reason. Moving a folder moves its contents with it, and the displayed owner follows the destination. The navigation and move dialog use the existing Drive controls. The controls follow the [public shared drive guide](https://support.google.com/a/users/answer/9310249) and reuse the existing Drive styling. The workspace browser scenario exercises the new controls. The [Business Plus measurements below](#shared-drives-in-google-workspace-measured-on-2026-11-23) cover the populated desktop views.

The signed-in Google Drive reference on 2026-11-22 had two destinations. Google Projects opened a Gemini source collection created in My Drive. Shared drives opened a separate list with a name filter, hidden drives, list and grid controls, and an empty state. Shared drives is the ownership and membership reference for W15.

The empty list was captured in Chrome at 1440×900 and 390×844. At 2× device scale, the captures were 2880×1800 and 780×1688 pixels. The Shared drives location opened directly even though it was absent from desktop navigation. That session showed an empty list at both sizes.

Measured on the same page on 2026-11-23 at a viewport of 1440×747: the title 24px/32px at (277, 83); a name filter 200×32 at (277, 135), 1px `#747775`, radius 8px, its text 500 14px/20px `#444746`; "Hidden shared drives" as a 36px text button, 500 14px `#0b57d0`, at the right of the title row; an empty state with a 200×200 illustration, a 24px/32px heading and 16px/24px `#444746` text, both 625px wide, and no button. At the time of the measurement, Open Workspace showed two Create buttons, a 40px icon and 14px/20px body text. The updated page has a 200×32 name filter, a 200×200 workspace icon and 16px/24px body text. The heading and body each occupy up to 625px. Members with write access can create a shared drive from the New menu. Hidden drives are unavailable.

### Shared drives in Google Workspace, measured on 2026-11-23

Read in the Business Plus test organization at a viewport of 1440×747, with a test shared drive holding a folder and a document, the owner as Manager and a test group as Content manager.

| Part | Google | This application |
| --- | --- | --- |
| Navigation | Home, Activity, Projects, Workspaces, My Drive, Shared drives, Shared with me, Recent, Starred; for administrators an "Admin console" pill at the bottom; storage reads "… of shared 512 GB". The details pane (320px, white, radius 16px) is open by default beside the content | Home, Shared drives, My files, Shared with me, Recent, Starred, Trash, Storage; no Activity, Projects or Workspaces; no details pane |
| Empty list | 24px/32px heading, a filled "Create a shared drive" button 189×40, radius 20px, `#0b57d0`, and a 16px/24px link to the help | A 200×32 name filter and an empty-state illustration, heading and description. Members with write access can create a shared drive from the New menu |
| Creating | "New shared drive": a 280px dialog, radius 28px, title 24px/32px, one outlined field, Cancel and Create; the drive opens at once | A dialog with a name; the drive opens |
| List | Columns Name and Members; header 48px, 500 14px `#444746`; rows 48px with a 1px `#c4c7c5` line; a 24px round theme picture at +17, the name 500 14px/20px, "1 person" or "1 group · 1 person" in `#444746`, a 36px more button. Grid view uses the 1:1 square card filled with the shared drive's cover theme image (regular folders inside a shared drive keep the 48px horizontal folder tile) | Name and Members; 48px header and rows, 24px round deterministic cover theme thumbnail at +17 and a 36px actions button. Counts reflect current individual memberships. Grid view uses the 1:1 square card filled with one of 8 built-in geometric/landscape SVG cover themes (`drive-cover.tsx`) keyed to the drive's id; regular folders inside a shared drive render as 48px horizontal tiles |
| A shared drive | A 72px header: the theme picture, the name as a 24px/28px button with a caret (radius 9999px, padding 4px 12px 4px 16px), and under it the member count as a 500 14px/20px link; on the right "Manage members" as a 36px text button, 500 14px `#0b57d0`; then the four filter chips | 72px header, matching 24px round theme thumbnail, a 24px title button with a caret, and an active-member count opening the roster. Managers have a 36px Manage members button; Type and Modified follow |
| Title menu | 320px: Manage members, Email members, Settings, Manage labels, Change theme ▸, Rename, Shared drive information ▸, Ask Gemini, Hide shared drive, View trash, Delete shared drive (disabled while it holds files) | The title offers the implemented actions: Manage members for managers, Rename, Folder information and Move to Trash with the existing Drive permissions. The member roster opens the drive’s Settings view |
| Manage members | A 522px dialog: title 22px/28px, help and settings (gear) icon buttons of 40px in `#444746`; "Add people and groups" outlined field; one 52px row per member: a 32px picture or letter tile, the name 14px and address 12px, and the role as a 116×36 dropdown, radius 4px; Done, filled, 83×40 | 522px desktop dialog with a 40px settings button, 52px member rows, 32px initial tiles, names and available directory addresses, 116×36px role controls and an 83×40px Done button. Read-only members see role labels |
| Adding | The field holds chips (a warning icon on an address outside the organization); a 177×50 outlined role dropdown, default Content manager; "Notify people" with a 96px message box; Cancel and Send, which becomes Share when Notify is off. An address without a Google account is refused in a 384×140 alert | A manager chooses an eligible person from the organization and a role (Viewer by default). Confirmed additions are announced |
| Roles | A 377px menu of 48px rows with the check at the start: Viewer; Commenter; Contributor "Add, edit, and share files"; Content manager "Add, edit, move, delete and share content"; Manager "Manage content, people, and settings"; for an existing member a divider and "Remove access"; a footer note that a member may have more access on some files | A manager can choose any of the five roles or remove access. Success is announced after the change is saved |
| Settings | "Shared drive settings" replaces the dialog's content (522×482, a back arrow): Access — outside the organization; people who are not members; Role permissions — content managers may share folders; who may download, copy, print and use Gemini — contributors and content managers; commenters and viewers. Each a 40px checkbox and a 14px/20px label, section headings 500 12px/16px; all on by default | The settings button opens a separate view with a back button. It shows four switches: guests of the organization, non-members, download, copy and print for viewers and commenters, and "Let creators manage the items they create". Google has no guest switch (it has outside the organization) and no creators' setting; it splits download between two role groups and adds "content managers may share folders" |

The New menu inside a populated shared drive was read on 2026-11-24 in the test drive of the Plus test organization, at 1440×900: it is My Drive's menu, unchanged. 320px wide with padding 8px 0 and radius 4px; rows 32px high with padding 6px 12px and a 14px/20px label; four separators; New folder, File upload, Folder upload, New project, then Google Docs, Sheets and Slides with a submenu each, Vids, Pics, Forms with a submenu, and More. The workspace's menu there is its own New menu as well ([Behavior](#behavior)): the products make a blank file directly, and "New shared drive" stands where Google has "New project". On a phone, Shared drives in Google's mobile Drive led back to My Drive that day ([below](#google-drive-on-a-phone)); the phone width follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)).

Product Chromium measurements on SQLite and PostgreSQL matched across both databases. At 1440×747 the populated list header and row measured 48px each, the round theme thumbnail 24×24px, the Actions button 36×36px, the open drive header 72px and Manage members 36px high. At 390×844 the product kept the Members column and its 48px rows, used 44×44px actions, and wrapped the drive header to 132px. The phone result describes this application; the signed-in Google reference above was measured on desktop. W15 currently grants membership to individuals. The roster dialog measured 522px wide on desktop and 358px on the phone. Its 52px rows, 32px tiles, 116×36px role controls and 83×40px Done button matched in both database runs. With one visible drive, the product grid card measured 258.75×258.75px at 1440×747 (matching Google Drive's 258.75px measured on 2026-12-08) and 364×364px at 390×844. Its header was 48px, its cover artwork filled `.dr-card-thumb`, and its actions button was 32px on desktop and 44px on the phone. Custom user-uploaded themes, group membership and the additional Google invitation options remain open.

### Responsive grid breakpoints, measured on 2026-12-08

Read from signed-in Google Drive (Home, My Drive and Shared drives) across `600px`–`3400px` desktop viewports: all three views share `.KNHpub { grid-gap: 16px; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)) }` with `0.5px` item margins (`236px` column pitch, `219px` minimum card width, `17px` measured gap) and `body { min-width: 1000px }` keeping at least 2 columns (`336.5px` global max at `1044px`).

| Viewport | Columns | Card width (`= 1:1 height`) | Folder tile height |
| --- | --- | --- | --- |
| `1044px` | 2 | `336.5px` (desktop max) | `48px` (`56px` on Home) |
| `1045px` | 3 | `219.0px` (min) | `48px` (`56px` on Home) |
| `1280px` | 3 | `297.3px` | `48px` (`56px` on Home) |
| `1281px` | 4 | `219.0px` (min) | `48px` (`56px` on Home) |
| `1440px` | 4 | `258.8px` | `48px` (`56px` on Home) |
| `1517px` | 5 | `219.0px` (min) | `48px` (`56px` on Home) |
| `1920px` | 6 | `246.8px` | `48px` (`56px` on Home) |
| `2150px` | 7 | `242.0px` | `48px` (`56px` on Home) |
| `2225px` | 8 | `219.0px` (min) | `48px` (`56px` on Home) |

The Admin console's view of the same drives is in [admin.md](admin.md#shared-drives-in-the-console-measured-on-2026-11-23).

At 390×844 with a mobile user agent, a file's Details page showed its type, location, creation and modification dates, and Who has access. The desktop Share dialog showed the people picker, People with access, General access set to Restricted, Copy link and Done.

A native Office document can still open for viewing under a copy restriction. Previewing a raw upload, or a document without a collaboration unit, can require its original bytes. When those bytes cannot be downloaded, the workspace refuses the raw preview as well.

## The Share dialog

Built with W5 ([design/permissions.md](../design/permissions.md)): [ShareDialog.tsx](../../platform/client-core/src/sharing/ShareDialog.tsx) and [sharing.css](../../interfaces/google/skin/sharing.css), opened from Drive's Share ▸ Share, the list's hover button, the selection toolbar and the editors' Share menu. Google's was read on 2026-11-20 in a window 1440×747, and again on 2026-11-21 in one 1790×1123 with the same measures, by opening the dialog from a file's menu, turning to its settings and closing it with Esc, which changes nothing.

| Part | Google | This application |
| --- | --- | --- |
| Dialog | 512×422 in the middle of the window, white, radius 8px, 24px padding | The same |
| Title | `Share "<name>"` in 22px/28px/400 `#1f1f1f`. Support and Settings as 40px round buttons at the top right | The same, with curly quotes. Support is disabled: the workspace has no help pages yet |
| Adding people | An outlined field 464×50, radius 4px, border `#747775`; the prompt "Add people, groups, spaces and calendar events" in 16px/24px. Choosing someone turns the dialog to the people chosen, a role, "Notify people", a message, Cancel and Send | "Add people and groups": the organization's members and groups, as one types. The chosen are chips; beside them a role menu, up to one's own role. "Notify people" is there and disabled, since the workspace sends no mail yet, so the button says Share. Someone who may not add people sees the field disabled with the reason |
| People with access | A heading in 16px/24px/500. A row per person: picture 32px round, name in 14px/20px/500 `#1f1f1f`, address in 12px/16px `#444746`, the role at the right: "Owner" greyed, or a menu for the others | Files in shared drives label the action “Remove direct access” and explain that members keep the access they have through the shared drive. Other files use “Remove access”. A person may remove their own grant. Folder grants name their source and are changed there. Groups have a group icon. A caller who cannot view the list sees the reason. |
| General access | A heading in 16px/24px/500. A round icon, a menu "Restricted" or "Anyone with the link" in 14px/24px/500, a line saying what it means in 12px/16px `#444746`, and a role menu ("Viewer") at the right | "Restricted" or the organization's name: everyone who is a member, never guests. Public access has its own expandable section for eligible files |
| Buttons | "Copy link": outlined, 40px high, radius 20px, border `#747775`, a link icon and 14px/500 `#0b57d0`, padding 0 24px 0 16px. "Done": filled `#0b57d0`, white 14px/500, 40px high, radius 20px, padding 0 24px | The same. The link is the file's `/d/<id>` address |
| Settings | The gear turns the dialog to `Settings for "<name>"` with a back arrow: under "Access" (12px/16px/500) "Allow editors to change permissions and share", and under "People who can download, copy, print, and access via Gemini" the boxes Editors and Commenters and viewers, in 14px/20px with 48px checkbox targets | The workspace distinguishes copying content from downloading, exporting, printing or duplicating the whole file. Copying and taking content out have separate role menus (224 × 40 px in Google and 224 × 36 px in Slack), followed by the comment threshold. Expand the output options to set individual limits. Sharing and visibility expands to show who may invite and list collaborators. The menus stack at 540px and below. Each change saves immediately. Locked and inherited limits show their source. On forms the dialog identifies the response table. Ask Copilot about access opens an unsent review request with a file reference. The sharing-permissions skill explains effective access and proposes a manual next step. When the assistant is unavailable the dialog offers a local explanation of the settings. |

## Not there yet

- Thumbnails for uploaded PDFs and for PDF files. Pictures and videos have them. Files of Docs, Smart Docs, Sheets, Slides, Smart Tables and Whiteboard show the cover the server draws; see [covers.md](covers.md).
- The viewer was not compared with Google's by measurement: opening a file in Google's viewer records a visit in the account, so it waits for the owner.
- Home shows "Suggested files" and no "Suggested folders".

## The shared picker (OD3)

At 320 × 540 CSS pixels the four Chinese place tabs fit in one row with 6 px horizontal padding on each side of a label. Longer labels and the optional Upload tab can scroll, with a fade at each edge that has more content. The selected tab scrolls into view on selection and resize.

Every app chooses Drive files in one dialog, `platform/client-core/src/files/FilePicker.tsx` ([decision 0093](../decisions/0093-one-drive-file-parts-and-one-picker.md), point 5), after Google's file picker: a title, a search field over all of Drive, the tabs Recent, My files, Shared with me, Shared drives and Upload, a list of rows (the mark of being chosen, the file's icon, its name with the reason it cannot be chosen where it cannot, its place or owner, its date, and for a folder a button to open it), a path above the list inside a folder, and at the bottom how many are chosen, Cancel and the app's action (Insert, Add, Select).

| What | Value | Source |
| --- | --- | --- |
| Dialog size | At most 1051×650 and at least 566×350 CSS pixels, less only where the window is smaller; the whole window on a phone | The Picker API's published bounds: "It has a minimum size of (566,350) and a maximum size of (1051,650)" ([PickerBuilder.setSize](https://developers.google.com/workspace/drive/picker/reference/picker.pickerbuilder.setsize), read 2026-12-11) |
| Tabs | Recent, My files, Shared with me, Shared drives, Upload, in that order; a tab the app cannot use (Upload without a folder) is not shown | Google's picker's views (Recent, My Drive, Shared with me, Shared drives, Upload), by the same API's view ids; My Drive is called My files here as in Drive's own side column |
| File marks | The marks of Drive's own lists at 20px: the product's for an editor's file, the type's in its color for an upload, the filled folder in the variant text color (a shared drive's has its own shape), in the container's text color when chosen | Drive's lists here ([above](#how-uploads-are-shown)); not measured from Google's picker |
| Long lists | 100 rows are drawn at first, 100 more each time less than a screen of them is left below; a search finds every file whose name matches; Recent is the last 50 | Ours |
| An upload that failed | The name on one line with Try again beside it, why it failed under it | Ours |
| Everything else | The interface pack's tokens: 48px search on the tonal surface, 48px tabs with a 3px indicator in the primary color, 48px rows, 40px pill buttons | Not measured from Google's picker |

By keyboard (the workspace's own, after the ARIA patterns for tabs and list boxes; from public documentation, not measured): the tabs and the list are one stop of Tab each, with arrows, Home and End inside; Space chooses a file or takes it back, Enter chooses it and ends the choice, Enter or the right arrow opens a folder, Backspace goes up to it, and the down arrow goes from the search to the list. At phone widths (under 600px) the rows keep the name and the reason, and leave out the place and the date.

**Not compared.** The picker has not been put beside Google's on screen: that needs the owner's signed-in browser in the Business Plus test organization (references.md, rule 7), which the machine it was built on did not have. Only the sizes above come from published material; heights, spacing, colors and type of Google's picker are still to be measured and recorded here, with what differs.

The dialog of who cannot open a file, `platform/client-core/src/files/FileAccessDialog.tsx`, follows the shape of Google Drive's question after sharing a link with people without access ("Share with them?"): who cannot open which file, the choice of giving access with a role or not, and the button that shares and goes on, or goes on without sharing. Where it is not known whether someone can open a file, as with an address no mailbox here has, it says that and not that they cannot; and where there is nothing to share, the title says that some people can't, or may not be able to, open the files instead of asking. It was not measured either; it is drawn with the pack's tokens, 512px wide with a 28px radius, as Material's basic dialog.

## Embedded picker

The portal opens the file picker at `/embed/picker`. Its list contains the files the session grants. Search filters those files, and Select returns the chosen Drive resource to the host. Upload is disabled with an explanation because a picker session has read access.

Chromium measurements of the Open Workspace picker in a separate portal origin on 2026-11-22, using the light interface:

| Portal viewport | Picker width | Horizontal content width | Side padding | Search field height | File row height | Text size / line height |
| --- | --- | --- | --- | --- | --- | --- |
| 1440 × 900 | 1440 px | 1440 px | 24 px | 48 px | 48 px | 14 px / 19.6 px |
| 390 × 844 | 390 px | 390 px | 16 px | 48 px | 48 px | 14 px / 19.6 px |

The end-to-end test attaches the measurements for both viewport sizes and holds the three heights of 48px. The Drive measurements above concern the main Drive interface.

### Google Picker, measured on 2026-11-24

Read in the owner's Business Plus test organization, in Google Docs under File › Open, which shows Google Picker in a frame of its own, at 1440×867 CSS pixels, light theme. The view was switched to the list and back to the grid; nothing else was changed. On a phone Google serves no picker of this kind, so the narrow width follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)).

| Part | Google Picker |
| --- | --- |
| Dialog | 1192×737 in a window of 1440×867, radius 28px, on `#e9eef6`, over a scrim of black at 32%. The host frames it; the picker fills its frame |
| Head | The Drive mark and "Open a file" 400 22px/28px `#1f1f1f`; a search pill 48px high, radius 36px, on `#dde3ea`, "Search in Drive or paste URL" in 16px, with Clear (20px) and Filter (40px round) at its end; Close 36px round at the right |
| Tabs | A row 48px high: Recent, My Drive, Shared drives, Shared with me, Starred, Computers, Upload. Labels 500 14px/20px, `#444746`; the chosen one `#0b57d0` with a bar 3px high, radius 3px 3px 0 0, as wide as its label |
| Above the files | At the right a chip of the file type the host asked for ("Text documents" with ×), 32px high, radius 8px, `#c2e7ff` with `#001d35`; then List and Grid as a pair, 55×32 each, the chosen one `#c2e7ff`, the other `#dde3ea` |
| Grid | Under a heading per day (500 14px/20px `#444746`, 44px high): tiles 154×194, radius 12px, white, with a thumbnail 138×138 and under it a row 48px high with the file's icon and name in 14px/20px |
| List | Rows 48px high, the name in 500 14px/20px `#1f1f1f` |
| Upload | A field 1161×584 with a 2px dashed `#747775` border and radius 28px: a picture, "Browse" as a filled pill 96×40 in `#0b57d0` with 500 14px/20px white, and "or drag a file to upload to My Drive and select" |

### The workspace's picker beside it

| Part | The workspace | Why it differs |
| --- | --- | --- |
| Frame | Fills the frame the host gives it, on the tonal surface `#e9eef6`, with the files on a white panel whose lower corners are 24px | The same: the host decides the dialog. A portal that wants Google's proportions gives a frame of about 83% of its width |
| Head | "Select a file" 400 22px/28px and a search pill 48px high | No mark, no filter and no Close: Cancel and Select stand in a footer, since the session and its host decide what closes the picker |
| Tabs | Files and Upload, 48px high, 500 14px/20px, the chosen one in the primary color with a 3px bar | One list: a session names the files it grants, so there is no My Drive, Shared with me or Starred to choose between. Upload is shown disabled with its reason while a session only reads |
| Files | A list with rows 48px high, 500 14px/20px, the file's icon and name | No grid and no day headings: the granted files are few and have no thumbnails yet |

## On a phone

The workspace uses its mobile form factor in portrait and in short, touch-enabled landscape windows. The search field spans the header below the product controls. A file opens with one tap. Its actions menu shares Drive's existing permission checks. New stays in reach at the bottom, including inside a folder. The modal drawer holds the navigation links and dismisses on selection, Close, Escape or a tap on the backdrop.

Open Workspace measurements from production Chromium on 2026-11-23, light theme, 390 × 844 CSS pixels. The document measured 390 px wide on both SQLite and PostgreSQL.

| Surface | Bounds in CSS pixels | Computed style |
| --- | --- | --- |
| Search | x 8, y 52, 374 × 48 | 28 px radius, 5 px horizontal padding, background `#e9eef6` |
| File row and actions | 366 × 48 row, 44 × 44 action target | Google Sans Variable, 14 px / 20 px, row text `#1f1f1f` |
| New | 100.6 × 56, 16 px from the right and bottom | 16 px radius, white surface |
| Navigation drawer | x 0, y 0, 320 × 844 | White surface, 16 px outer corners |
| File menu for the test folder | 320 × 375 | 4 px radius, 8 px vertical padding, background `#f0f4f9` |

The populated home, the drawer and the menu of Google's phone Drive are under [Google Drive on a phone](#google-drive-on-a-phone). It has no New button and no menu of actions on a file; the workspace's New and file menu on a phone have no Google counterpart in a browser and follow the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)).

## Google Drive in the dark theme

Read on 2026-11-24 in the Plus test organization at 1440×900, with Settings › Appearance set to Dark for the reading and set back to Light after it. With Appearance on Light, Drive stays light even when the system asks for dark.

| Part | Light | Dark |
| --- | --- | --- |
| The frame around the content | `#f8fafd` | `#1b1b1b` |
| The content's surface | `#ffffff` | `#131314`, the lower corners 16px |
| Text | `#1f1f1f` | `#e3e3e3` |
| Secondary text, column heads, a row's details | `#444746` | `#c4c7c5` |
| An outlined chip (Type, People, Modified) | white, 1px `#747775` | `#131314`, 1px `#8e918f`, its label `#c4c7c5` |
| New | White with a shadow | `#37393b`, its label `#e3e3e3` |
| The current place in the side column | `#c2e7ff` | `#004a77` |
| A menu | `#f0f4f9` | `#1e1f20` |
| Primary, on Settings | `#0b57d0` | `#a8c7fa`, with `#062e6f` on it |

The interface pack's dark tokens take these values: the page `#1b1b1b`, the surface `#131314`, the text on it `#e3e3e3`, the outline `#8e918f` and the menus' surface `#1e1f20`; the secondary text, the primary and the current place already agreed. Google's editors have no dark theme: with the system asking for dark, Slides kept its white page and `#f8fafd` bars, so the editors' dark comes from the same tokens and has no Google page beside it.

## Google Drive on a phone

Read on 2026-11-24 at 390×844 with a phone's user agent, light theme ([how](references.md#what-google-serves-to-a-phone-browser)). A phone browser is sent to `/drive/mobile/my-drive`, an older Drive than the desktop one; its first visit shows a card "Get the Drive app".

| Part | Measure |
| --- | --- |
| Page | Background `#f0f4f9` |
| Top bar | 390×60 on `#747775` with glyphs in `#f2f2f2`; the title 20px at x 56; four round targets of 56×56 with 24px glyphs: menu, search, the switch between grid and list, more |
| Group labels | "Folders" and "Files", 14px/20px `#444746` at x 20, each in a band of 32px |
| Grid | Two columns of white cards 189px wide with 4px between; a folder card 47px high, its name 12px/20px at x 44; a file card 186px high: the preview, then a foot of 44px with a 20px type icon, the name 12px/20px and a 22px details glyph |
| List | White rows 390×57 with a 1px rule; a 20px type icon at x 18, the name 14px/20px at x 56, a 22px details glyph at x 351 |
| More | A menu 198px wide with one entry, "Sort by…", 48px high |
| Drawer | 334×844, white, over a scrim of `rgb(0 0 0 / .16)`; a 40px avatar at 16,16 and the account's address below it; My Drive, Shared drives, Shared with me, Recent, Starred as rows 56px high with a 24px icon at x 16 and a 14px/20px label, the current one on `#e9eef6`; then Help, Send Feedback, Privacy Policy, Terms of Service and Desktop Version at 40px; the storage used; a foot of 50px on `#f8fafd` that offers the app |
| Missing | No New button, no upload, no menu of actions on a file: a file offers its details only |

On that day Shared drives in the drawer led back to My Drive.

## Search

Advanced search scrolls the filters independently of Reset and Search. In a 320 × 540 CSS pixel window the actions start at y=460, so submitting a query does not require scrolling through the remaining filters.

Measured on drive.google.com, signed in, on 2026-12-09 at 1280×800 (DS1, [decision 0090](../decisions/0090-drive-search-query.md)). The query is [`platform/core/src/file-query.ts`](../../platform/core/src/file-query.ts); the page is [`SearchBox.tsx`](../../modules/drive/client/SearchBox.tsx), [`AdvancedSearch.tsx`](../../modules/drive/client/AdvancedSearch.tsx) and the search page of `Drive.tsx`. [Browser scenario](../../tests/drive-search.spec.ts) · [Google Drive search reference](https://support.google.com/drive/answer/2375114)

| Part | Google Drive | Here |
| --- | --- | --- |
| Box | 646 to 834 × 48, radius 28; on the right "AI Overview search" (its sources) and "Advanced search" (sliders), 56 × 46 each; a Clear button while text is typed | A plain magnifier, Clear, overview sources when available, and Advanced search (40px round controls) |
| Card under the box, nothing typed | 834 wide: chips Type (85.9 × 32), People (98.9 × 32), Modified (112.1 × 32), radius 8, 8px apart; a divider; recent searches in 34px rows with a magnifier; Advanced search (137.7 × 40) at the left and "↵ All results" (122 × 40, greyed while empty) at the right | The same chips and footer, plus remove and clear actions. The last five submitted searches per workspace and account use 34px rows with a magnifier. IndexedDB imports this account’s previous local storage entries on first use. |
| Card while typing | Up to 5 files, 52px rows: 16px type mark, the name with the matched words in bold, the owner under it in 12px grey, the date at the right; no sections. A year typed replaces the chips with "This year (2026)", a name with that person | The same rows and smart chips with a 20px file mark. Search workspace content opens readable sources across applications; "No file names match. Press Enter to search inside files too." when none |
| Enter | `/drive/search?q=…`; "Search results" with "Get a quick overview" beside it | `#/search?q=…`; "Search results" with "Search inside files across the workspace" (32px, tonal) beside it, which opens the workspace content search with Drive selected. An explicit AI overview uses only enabled sources (Drive, Mail, Chat and Calendar when available) |
| Chips on the results | Type (19 types), People (Owner, Creator, Shared by, Shared with a person; organization, external), Modified (Today, Last 7 days, Last 30 days, This year, Last year, Custom date range with After and Before), Source (Gmail, Meet), Location (Anywhere in Drive, My Drive, Shared with me, Starred, Trashed), Title only, To do (approvals, follow-ups, ownership transfers); 32px high, 8px apart | Type (the installed apps' kinds, Photos & images, Videos, Audio, Archives, Folders), People (Owned by me, Not owned by me, each owner), Modified (the same presets and a custom range), Location (Anywhere in Drive, My files, Shared with me, Shared drives, Starred, Trash), Title only, Labels when the organization has them, Clear filters |
| List | Name, Date modified, Owner, Location; sort Most relevant or Date modified | The same columns and Most relevant, Name or Date modified; Location shows the folder, the shared drive, My files, Shared with me or Trash with its mark |
| Advanced search | 722 × 672: Type, Owner (Anyone, Owned by me, Not owned by me, Specific person), Has the words, Item name, Location with In trash, Starred, Encrypted, Date modified (Any time, Today, Yesterday, Last 7, 30 or 90 days, Custom), Approvals and eSignatures, Shared to, Follow-ups; Reset and Search | Type, Owner (with each owner), Has the words, Item name, Location with In trash and Starred, Date modified with the same choices, Labels; Reset and Search |
| Not offered | | Creator, Shared by and Shared with, and Shared to: the page does not hold who shared what. Source and To do: they need Mail, Meet and Approvals through ports of their own. Encrypted: the workspace has no client-side encrypted files. Each waits for a package |

Words are found in names by the rules of their own language (G5) and inside Drive's files by `knowledge.search`, within what the person may read; a server without content search finds names only. Programs send the same line to `drive.file.search` as `q`.

When an upload has no picture, a 64px file mark occupies the preview area. Its tooltip names the file type.

### Searching inside files across the workspace

The button beside the results opens the workspace content search with Drive selected. The 640px dialog uses a 44px search row and collapsible filters for source type, field, person and dates. Each result shows its passage and opens the cited location. The employee's named secretary can answer from those results while the links stay on screen. The desktop test searches for wording that appears only in the body of a document. [Browser scenario](../../tests/knowledge-opensearch.spec.ts)

## Workspace app and upload identity

The sheet mark has a header and six cells. Smart Tables has two independently outlined records. Slides pairs a filmstrip with a canvas, Whiteboard pairs a note with a pen, Forms shows radio choices, and Sites shows a navigation bar and page layout. The approved colors and drawing conventions are in the [Google icon palette](google-icon-palette.md).

Original sheet, document and presentation uploads use three layered file marks. XLSX, XLS, ODS, CSV and TSV share green. DOCX, DOC, ODT and RTF share blue. PPTX, PPT, ODP and KEY share amber. Markdown, PDF, text, raster images, vector graphics, video, audio, source code, structured data, archives, mail, calendars and contacts have their own silhouettes. An unidentified upload has a neutral file mark.

The Google Drive Home screenshots supplied on 2026-12-11 show six columns and two rows at 1911×834. A 247px square card has a 48px header, a 231×151px preview and a 48px footer. The 16px mark starts 16px into the header and the single-line filename starts 48px in. The list screenshot at 1896×757 shows ten 48px rows before View more, with the mark and filename starting 21px and 57px into each row. The owner has a 24px avatar and the location has a folder or drive mark. These measurements come from the supplied images. The workspace uses its own marks and resolves extensionless uploads by media type.

In Chrome at 1911×834, the workspace showed six columns and two rows with 245.3px square cards, 229.3×149.3px previews and 48px headers and footers. The six Office originals and the CSV and TSV uploads showed a rendered preview and a single format badge. The same eight badges appeared in the list at 1896×757.

| Home in Chrome with sample uploads | Before | After |
| --- | --- | --- |
| Suggested files | [Grid](screens/drive-uploads-before.png) | [Grid](screens/drive-uploads-after.png) |
| Name column | [List](screens/drive-names-before.png) | [List](screens/drive-names-after.png) |

## Sharing and inserting pictures

Drive, Forms and Office use the [shared controls](../../platform/client-core/src/sharing/index.tsx). **Share** opens access management. Its arrow offers **Copy link**, **Send to chat**, **Send by email** and **Manage access**. Drive's context menu uses the same actions. Copying a link has no recipients and grants no rights. A form's shortcut copies its published reply link. Access management identifies the linked response table and labels its separate copy action.

The access dialog assigns one role to a selection. A department includes people whose primary department is that department or a descendant, without requiring a chat. The settings panel exposes the common limit first. Expanding individual actions allows a stricter limit for each and shows a count when collapsed. Office offers its protected parts dialog when the editor supports it. The panel keeps its state across a phone layout change.

The chat dialog offers multiple people, group chats or department chats. Delivery offers viewer, commenter and editor up to the sender's role and the app's supported roles. Sending again preserves any stronger grant on the conversation. Changing recipients resets the choice to existing access for files and the published reply link for forms. Chat grants the selected role on the conversation when it posts, so membership changes govern access. Email prepares a draft with a file card or a published reply link and leaves recipient checks to Mail. The 560 px dialog uses 24 px padding and 40 px channel controls. At 540 px and below it uses 16 px padding and stacks icons over channel names. Department chats and grant summaries are workspace extensions.

The shared Drive picker can open the image editor on a temporary copy. The crop dialog uses the existing transform stage, up to 960 × 740 CSS pixels in the workspace. Forms and Office store the rendered result as a file part. Chat and Mail can attach a separate edited upload. The original is unchanged. These are workspace extensions to the Google reference.

## Requesting access and opening public links

For AGP-AT-05 (carry out), the unavailable-file page keeps its generic title and explanation. The role, optional message and submit button share a single column up to 400 px wide. Labels sit above their fields. The [request scenarios](../../tests/requests.spec.ts) check both edges at 1440, 390 and 320 px. The anonymous password page reuses the column layout without account controls. Input and action heights follow the selected pack (40 px in Google and 36 px in Slack). The public link editor aligns the bottoms of the password and lifetime fields when one label wraps. These are workspace measurements against the shared controls.
