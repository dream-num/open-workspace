# Product home pages, compared with Google's

The home pages of the seven products (`#/doc`, `#/smartdoc`, `#/sheet`, `#/slide`, `#/base`, `#/board`, `#/pdf`) are one component, [ProductHome](../../platform/client-core/src/home/ProductHome.tsx), laid out like the home pages of Google Docs, Sheets and Slides. Sizes and colors were read from the computed styles of the live pages on 2026-11-19 and are in [home.css](../../interfaces/google/skin/home.css). Base, Board and PDF have no home page at Google and use the same layout.

## Layout

| Area | Google, measured | This application |
| --- | --- | --- |
| Top bar | 64px high, white, 8px padding. Menu button 48px round, icon `#444746`. Product name 22px, `#1f1f1f`. Search field at most 720px wide, 48px high, `#f0f4f9`, 16px text, placeholder "Search" | The same. On the right are the language switch, the launcher (Drive and the products) and the account picture |
| Drawer | 280px wide, shadow `0 0 16px rgba(0,0,0,.3)`, slides in over 0.25 s. Title row 64px. Entries 40px high, 24px left padding, radius 20px on the right, 14px/500. Dividers `#ebebeb` with 6px above and below | The same. The entries are the products, then Settings and Help & Feedback, then Drive. Where Google has its privacy and terms links, this shows where the files are kept |
| Template strip | Full width on `#f0f4f9`; content 1140px wide. Title 16px in a 64px row. Template previews: Docs 144×185, Sheets 173×130, Slides 173×98, border `#c4c7c5`, radius 4px. Two lines of caption, 14px, the first at weight 500 | The same. Base and Board use the Sheets proportions, PDF the Docs proportions |
| Recent files heading | 64px high, sticks under the top bar while scrolling. Title 16px/500. On the right: owner filter, list or grid, sort, file picker | The same |
| File card | 210px wide, 20px apart, at most 5 columns. Thumbnail: Docs 208×263, Sheets 208×157, Slides 208×119. Border `#c4c7c5`, blue on hover. Title 14px/500, `#444746`. Time 12px | The same. Columns go from 5 down to 2 with the window's width |
| Menus | Radius 4px, 6px padding above and below. Filter and sort entries 34px high; file menu entries 40px with an icon | The same |

The list layout and the dialogs were not measured; they use the type sizes, colors and spacing above. Google's product icons and its four-colored plus are trademarks, so these are drawn for this application. A product icon is a rounded square in a light tint of the product's color with a glyph in a dark shade of it; in lists and menus, where it is small, only the glyph is shown. The blank template centers a 56 px flat-ended plus with 9 px arms. Violet, blue, cyan and orange meet at its diagonal joint. Drive uses the same mark at 24 px.

## Entries

| Google's entry | This application | Note |
| --- | --- | --- |
| Main menu button | Opens the drawer | A click outside it or Esc closes it. The desktop backdrop dims the page and its notifications by 8% in Google and 45% in Slack |
| Search | Filters this product's files by name | While typing, the template strip hides and the heading becomes "Search results". `/` or Cmd/Ctrl+K focuses the field |
| Start a new document | A blank file and templates | Each product shows a blank start and 20 built-in templates in a single scrolling row above recent files. Administrators can hide individual entries |
| Template gallery | Shows or hides all templates | The gallery expands in place with search and previews. Shared entries can also be filtered by audience and category |
| ⋮ › Hide all templates | Hides the template strip | A New button then appears at the bottom right, and Settings brings the strip back, as at Google |
| Owned by anyone / by me / not by me | Owner filter | Every file belongs to the person looking at it, so "Not owned by me" is empty and says why. It becomes a real filter with sharing |
| List view / Grid view | Switches the layout | The list is grouped into today, yesterday, previous 7 days, previous 30 days and earlier. The choice is kept in the browser and shared with Drive |
| Sort | Last opened by me, Last modified by me, Last modified, Title | Without sharing, the "by me" orders equal the others. A card shows "Opened" or "Modified" according to the order, and "—" for a file never opened |
| Open file picker | File picker | Goes through folders and projects and lists only this product's files |
| Card ⋮ › Rename | Renames | |
| Card ⋮ › Remove | Moves to Trash | Drive's Trash restores it |
| Card ⋮ › Open in new tab | Opens in a new tab | |
| Card ⋮ › Available offline | Toggle switch (defaults to off on server; disabled off for protected files; disabled on in local mode) | Stores per-browser offline availability for ordinary server files; local workspaces keep all files on the device |
| Drawer › Settings | Language, showing templates, converting uploads, where files are kept | The same dialog as in Drive. "Convert uploads" is the setting of that name in Google Drive |
| Drawer › Help & Feedback | Shortcuts, where files are kept, a link to Univer's documentation | There is no feedback channel |
| Drawer › Drive | Goes to Drive's home `#/` | Drive's launcher leads back to each product's home page |
| Product icon at the editor's top left | Goes to the product's home page | As "Docs home" in Google's editors. The file is saved first |

## Thumbnails

Google draws a spreadsheet's thumbnail as the top of a printed page: the page is 8.5 inches wide with margins of 0.7 inch left and right and 0.75 inch at the top, so the content on a card has white around it (17px left and right and 18px above on a card 204px wide) and is cut off at the bottom. The cards for Sheets and Base files leave the same margins, in Drive too. A Docs thumbnail is the whole page with its own margins; a Slides thumbnail fills the card.

Thumbnails of templates and files are drawn by [Thumbnail](../../modules/office/client/Thumbnail.tsx) from the template's definition or from the text preview an editor saved, without loading an editor. Docs is drawn as a page, Sheets as a grid showing the results of the template's formulas, Slides as the first slide. The colors of templates are in `templateStyles` in [templates.ts](../../modules/office/client/templates.ts), and the editors make the real content from the same colors, so a thumbnail matches the opened file. Base, Board and PDF have no content preview and show the product icon.

Where the workspace server can draw covers, a file that has been saved shows its real first page, and the sketch is used only until the cover arrives. See [covers.md](covers.md).

On file cards the sketch is drawn in the proportions of a real cover: a sheet as a grid 640px wide (24px rows, 11pt type), a document as a page 794px wide (11pt body, 28pt title), a slide as a 16:9 picture. A file without a cover therefore looks consistent next to one that has it. The template strip uses captured previews of the built-in designs.

## On a phone

In the Google skin, product searches such as Forms, Groups and Contacts use the second 48 px row of the 108 px header. Admin keeps its compact search in the first row. In the Chinese client at 390 × 844, the empty Forms and Groups inputs each have 316 px for text. The Drive launcher opens above New, including the hit area of the last row.

On narrow screens Notifications puts its four 40 px state filters in a row above the other actions. Flows uses a horizontally scrolling row of 44 px controls. Approvals keeps one request action on the list and keeps the navigation action on templates and details. Calendar gives the date its own line up to 460 px wide so a week crossing a year boundary can display both years. At 320 px the date has 304 px available.

Docs, Sheets and Slides share the phone file list. Search filters the current product. New opens a blank file, and the drawer offers the template gallery when templates are enabled. Each row links to the file and keeps an actions button beside its name. Choosing a layout applies to the other file homes and Drive on the same form factor.

With an active project on a 320 or 390 px phone, the Google file home puts search beside the product icon and gives project switching and account actions a shared second row. Both rows are 48 px high in the 108 px header, including when the user requests the desktop layout.

Open Workspace measurements from production Chromium on 2026-11-23, light theme, 390 × 844 CSS pixels. Docs, Sheets and Slides each occupied 390 px with both database backends.

| Surface | Bounds in CSS pixels | Computed style |
| --- | --- | --- |
| Search | x 8, y 52, 374 × 48 | 24 px radius, background `#f0f4f9` |
| File link | x 12, 48 px tall | 4 px left padding, Roboto Variable 14 px, text `#1f1f1f`, line height `normal` |
| New | x 318, y 772, 56 × 56 | Circular, white background. Docs uses `#4285f4`, Sheets `#0f9d58`, Slides `#f4b400` |
| Navigation drawer | x 0, y 0, 320 × 844 | 16 px outer corners, Google Sans Variable 14 px / 20 px |

The recorded Google home measurements above are for desktop. On 2026-11-24 a phone browser at 390 × 844 was sent from the Docs, Sheets and Slides home addresses to each product's marketing page, and a Docs file opened as `mobilebasic`: a read-only page with a 57px bar on `#f8fafd`, a 48×48 button on either side of the title (500 20px/24px at x 64), and a sheet at the bottom that offers the app ([what Google serves to a phone browser](references.md#what-google-serves-to-a-phone-browser)). Google has no home with search, recent files, a drawer and a file menu for a phone browser, so the workspace's phone home has no Google page to be set beside and follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)); the measures above are held by the end-to-end tests at that size.

## Empty lists and setup (2026-12-12)

Compared with the [Contacts](contacts.md), [Groups](groups.md), [Gmail](mail.md) and [Drive](drive.md) measurements above and in the individual references. Open Workspace uses its own Material Symbols. At 390 × 844 and 1440 × 900 in Chrome, Contacts, Groups and mailbox setup use a 48 px symbol in an 88 px tonal circle, a 20 px gap and a 22/28 px heading. These illustrations are local design choices.

- Contacts distinguishes the filled Create action from the text Import action. Both have at least 40 px of height.
- Groups keeps Create beside the heading at 390 px and gives the filters the next row. Group detail toolbars are unchanged.
- Mail keeps the product icon and name visible before setup on phones. The setup action is 40 px tall. The empty inbox and loading message use their original layout.
- Shared drives retains the measured 200 × 200 illustration area. The 96 px symbol sits on a secondary container color. The name filter, 24/32 px heading, 16/24 px hint and New menu remain in place.
