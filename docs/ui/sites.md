# Sites, compared with Google Sites

The sites module ([modules/sites](../../modules/sites/README.md), [design/sites.md](../design/sites.md)) includes an editor for static sites. Its list of sites follows Google Sites' start page; the pages of a site are whatever the agent writes.

Read from Google Sites on 2026-11-20 at sites.google.com/new, in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account.

## The start page

It has the shape of the editors' home pages ([home.md](home.md)) in an older style: a strip of templates, then the recent sites.

| Part | Google Sites |
| --- | --- |
| Top bar | 64px high, white. The product name in 22px/48px; a search field; the launcher and the account picture on the right. A drawer behind the menu button leads to Docs, Sheets, Slides, Vids and the other products, 14px/500 |
| Template strip | "Start a new site" in 16px/64px, and "Template gallery" as a button 36px high, radius 4px, `#f0f4f9`, 14px/16px/500 `#444746`, at the right of that row. Thumbnails 171×172, one every 190px, the name under each in 14px/500 `#1f1f1f`: Blank site, then five templates |
| Recent sites | "Recent sites" in 16px/24px/500, "Owned by anyone" with an arrow in 14px/16px/500 `#444746` at the right. Without sites: "Start your first site" in 18px and a line in 16px `#444746` |

Open Workspace keeps the template strip and recent sites in place. Audience growth, Revenue report, Architecture studio, Photography portfolio and Company home lead the gallery after the blank start. The rest of the collection covers employee services, personal portfolios, business sites and product introductions. The gallery has 20 templates. It omits the original Event, Club, Project, Team and Help center cards. The two reports label sample values until the editor uses **Link a sheet**. They can create a fresh sample workbook or map four fields from a range or table. On a linked report, the header shows the connection state, the filters choose a channel and time period, and the chart exposes each value by pointer, touch or arrow keys. An unavailable or invalid range clears the results. With an available assistant, **Build with AI** opens an editable request for a draft. It preserves unfinished text and leaves sending and publishing to the author. The 48px button sits 24px from the bottom and trailing edge, beside the phone’s create button. It hides while a side panel is open.

## Measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) at 1868×1097 CSS pixels, light theme. A blank site named "Measure site" was created and published inside the organization; nothing else in the account is recorded.

| Part | Google Sites |
| --- | --- |
| Start page in Workspace | A first-visit dialog "Welcome to the new Google Sites" with an illustration and "Got it". The templates are Blank site, Event, Help Center, Project, Team and Portal; the gallery has a section for the organization's own templates ("Your organization doesn't have any templates yet", "Submit template"). Without sites, "Start your first site" sits in a frame with a 1px blue outline |
| Editor bar | 64px, white, a shadow, padding 0 12px 0 16px: the Sites mark, the site's file name as an input (20.8px), "All changes saved in Drive" 12px at 33% black, then Undo, Redo, Preview, Copy published link, Share with others, Settings and More as icon buttons, and "Publish" (80×36, radius 4px, 500 14px/36px; greyed `#dadada` until there is something to publish) |
| Canvas | The page 1483px wide from x=60, white with a shadow: a dark header band holding the site name ("Enter site name", Lato 20px/26.66px white) at the top left and a search icon at the right, and "Your page title" in Lato 300 85px white in the middle. A snackbar offers "Unsure where to begin? Try a template." with "Visit template gallery" |
| Side panel | 256px wide with a shadow: tabs Insert, Pages, Themes, 49px high, 500 14px/20px, the chosen one `#3f51b5` with a bar, a 1px `#dadada` line below. Insert, on `#f9f9f9`: tiles 88×66, radius 4px, `#5e5e5e` (Text box, Images with Upload and Select, Embed, Drive); "CONTENT BLOCKS" (500 12px uppercase `#5f6368`, collapsible) with six layouts as white 108×74 thumbnails with a shadow; then the components as rows 247×48, radius 4px, white, 500 14px `#5f6368` with icons: Collapsible group, Table of contents, Image carousel, Button, Divider, Spacer, Social links, Placeholder, Cloud Search, YouTube, Calendar, Map, Docs, Slides, Sheets, Forms, Charts |
| Publish dialog | 500×313, white, radius 8px, a shadow: "Publish your site" 400 22px/24px `#1f1f1f`; "Web address" as an outlined field 410×56 (label `#3f51b5`) filled from the site's name, with the full address under it in 13px/20px `#8f8f8f` (`https://sites.google.com/<domain>/<name>`); "Who can view my site" 500 13px/20px `#393939` with "Anyone at <organization>" and "MANAGE" (500 14px `#3f51b5`); hidden behind it, "Send email to individuals with the 'Can view published' permission" and "Request public search engines to not display my site"; Cancel and Publish (98×36, radius 4px, white on `#3f51b5` once the address is checked, `#e3e3e3` while it is) |
| Who can view | Manage opens Drive's sharing dialog in a frame (522×564): the add field, "People with access", and "General access" with two rows: "Draft · Restricted ▾" ("Only people with access can open with the link") and "Published site · <organization> ▾" ("Anyone in this group can find and open", as Viewer); a light blue note "Published viewers can see the site after it's published"; "Done" filled 83×40 `#0b57d0` |
| After publishing | A snackbar "Your site has been published successfully" with "View"; Publish becomes a split button (Publish and ▾) on `#3f51b5` |
| Preview | The site fills the window as a visitor sees it. A dark floating pill at the bottom right holds 48px round white icons: Phone, Tablet and Large screen (as tabs), a divider, Report a problem, and Exit preview (× in `#5ab3f0`). Phone shrinks the page to a frame about 360px wide on `#f1f1f1` with a shadow, where the title wraps |

## The rest of the editor and a published site, measured on 2026-11-24

Read in the Plus test organization at a viewport of 1440×747, light theme, in the site published the day before; nothing was changed.

| Part | Google Sites |
| --- | --- |
| Pages | The tab is 81×48 with padding 0 16px. "Filter pages" with an icon, 13px/24px at 54% black. A page is a row 256×45: a 24px icon, its name 13px/24px, `#3f51b5` for the page that is open, and a 24px round "Page actions" at the right. "New page" is a round button 56×56, white with a shadow and a `#3f51b5` plus, centered at the foot of the panel |
| Themes | Two groups headed in 500 11px `#5e5e5e` capitals in rows of 44px that collapse: "Custom", with two tiles 99.5×100, radius 10px, 2px `#e9e8e8` (Create theme, Import theme), and "Created by Google", cards 215px wide, radius 10px, 1px `rgb(0 0 0 / .12)`, 122px high: the theme's name in its own type (Simple, Aristotle, Diplomat and others). The chosen card opens to 220px: a preview 213×120, five round swatches of 27px and a paint bucket for another color, and "Font style" as a select 173×46 |
| Settings | From the gear: a dialog 707×449, white, radius 8px, a shadow, no scrim. "Settings" in 22px/24px with a line in 13px/24px `#5e5e5e` that changes with the section, and a 48px round close button. At the left a list 256px wide in rows of 48px, 500 14px at 54% black, the current one `#3f51b5` on `rgb(63 81 181 / .25)` with radius 0 24px 24px 0: Navigation, Brand images, Viewer tools, Analytics, Announcement banner. At the right, for Navigation, three rows of a label and a select 246×48: Mode (Top), Color (Transparent), Search settings (This site) |
| Publish, once published | The button's arrow opens Publish settings…, Review changes and publish, View published site and Unpublish. Publish settings is a dialog 500×344, radius 8px: the web address, "Review changes and publish" with a checkbox "Editors must review changes before publishing", Cancel and Save |
| A published site | At `sites.google.com/<domain>/<name>`, nothing of Google's around it. The site's name at the top left in Lato 300 20px, white over the header image; the header 340px high with the page's title in Lato 300 85px centered; the page below on white. At the lower left a 28px round "Site actions" (i) that offers Page updated, Admin and Contact; for someone who may edit, a round pencil at the lower right that opens the editor |

## The workspace beside Google Sites

The workspace keeps the 64px header, 707px settings dialog and 500px publish dialog measured above. Page navigation and New page sit together above the draft. The Sites toolbar uses Material Web’s filled tonal button for New page, outlined buttons for sheet connections and text buttons for page tools. Their colors follow the active interface pack. A marked page shows a short, leading-edge attribution; its wording follows the Site language, then the visitor’s workspace or browser language, unless the organization supplies its own label. A Site with only a home page has no page actions menu. With several pages, editors can add the current page to the visitor’s site menu or remove its link. Other pages can also be deleted. In Edit HTML, editors can add a Drive image, a Drive video or an embed, then save the changes together. Settings › Appearance holds the theme, its color and the logo.

When the organization's Copilot chat is available, its conversation opens beside the draft and stays open while switching pages. Closing it returns the space to the canvas. On a phone the assistant docks below the canvas so the editor can still select an element. With chat off, Sites offers the page and HTML controls across the available width.

In Edit HTML, Cancel and Save share the notification clearance used by Chat. At a source editor width of 800px or more, the actions move beside a floating card. In Chrome at 1440 × 900, the 384px card and its 16px inset reserved 400px, leaving 36px between Save and the card. Below 800px the actions move above the card by its measured height plus the inset. An inline phone notice needs no extra clearance. This overlap rule is specific to the workspace.

## The company home

Built with S4 on 2026-11-24. Google has no company home: the nearest are a Google Site shared with the domain, which is shown bare ("A published site" above), and Google Sites' own settings in the Admin console. Neither was opened for this: the agent that built it had no access to a Google account. So nothing here is a measure of Google's, and the page follows what the workspace already has, which is measured elsewhere.

| Part | The workspace | From |
| --- | --- | --- |
| The address | `#/company` in the page, `/company` on the server, the same whichever Site is designated; a page of the Site is `#/company/<page>` | [design/sites.md](../design/sites.md#3-the-company-home) |
| Header | The product bar of every app, 64px high: the organization's logo (40px high, at most 160px wide) and name (22px/48px) where a product has its mark and name; the language, the side panels, the launcher and the account at the right, as everywhere | The bar of the product home pages ([home.md](home.md)) |
| Navigation | In the middle of the bar, where a product has its search: links in 500 14px/20px, 12px to each side, 4px apart, in the workspace's secondary text color; the open page in the text color with a 3px line under it in the organization's primary color. A link to a page of the Site opens it under the same header; one to a file of the workspace opens the file; one to an outside address opens a new tab | Google Sites' navigation mode "Top", which puts the pages' names in the header; the type is the workspace's tabs' |
| Colors | The organization's primary color marks the open page. Its surface color, when set, is the bar's background, and has to carry the workspace's text (a contrast of at least 4.5 to 1), since the launcher and the account are drawn in it; a darker one is refused with the reason. In the dark theme the bar keeps the workspace's own surface | WCAG 2.2, 1.4.3 |
| The page | The published release in its frame from the Sites' origin, filling what is left of the window, with nothing of the workspace under the header | "A published site" above |
| Without a release, outside the audience, or with none designated | The header, and under it a heading and a line that say which, as the workspace's other pages that cannot open something do; for an administrator a link to Admin › Apps › Sites | The workspace's message pages |
| On a phone | The bar has two rows of 48px: the logo, the name and the controls, then the navigation, which scrolls sideways | The phone bar of the product home pages ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)) |
| Launcher | A tile "Company home", first, for the people who can open it and nobody else | |

Admin › Apps › Sites is recorded in [admin.md](admin.md).

Not compared with a Google product: all of it. To compare when a Google account can be read: a Site shared with the domain at 1440×900 and 390×844 for the header's height, the place and type of its top navigation and how it collapses on a phone; and the Admin console's Apps › Google Workspace › Sites for the rows of its settings.

## Bound to sheets

Built with S2 on 2026-11-24. The reference named for it is Google Sites with an embedded Google Sheets chart and range. It was not opened: the agent that built this had no access to a Google account or a browser, so nothing here is a measure of Google's. Google Sites embeds a range as a picture of the sheet in a frame; a workspace Site's list and form are elements of the page itself, which the page's own style draws, so there is less to follow than the screens suggest.

| Part | The workspace | From |
| --- | --- | --- |
| Link a sheet | Opens "Show data from a sheet", a dialog 640px wide with the workspace's dialog corners and type: the spreadsheet, a named range, a table or a range of cells, the name the page declares it by, a list, a download and a form, and a table of the columns with Show, Type and, for a form, who fills each | The editor's other dialogs (Embed, Insert image) above |
| Link a sheet › Single cell | Pick a worksheet and address, then choose a display, text input, number input or checkbox. A Review bindings chip opens pending requests before they grant any access. The linked-sheets panel shows the address and whether it accepts edits. A viewer sees input disabled and keeps seeing updated formula results until their source access ends. | Workspace cell bindings, in the existing Sheets dialog. |
| More › Data from sheets | The Site's bindings in the list the version history uses, each with List, Form, Download, its columns, and Ready or Needs repair with the reason; a bin removes one | Version history above |
| Publish | A version with a binding to repair shows the reason as the dialog's alert, and the button becomes "Publish anyway" | Google Sites has no such state |
| Preview | Bindings to repair are named in a notice at the top, in the preview bar's inverse colors | The preview bar above |
| In the page | The bridge's script draws `data-workspace-list` as a table with a button in each header to sort, Previous and Next under it and "1–20 of 57"; `data-workspace-form` as a label and a field for each column the visitor fills and a Submit button, with a status line; `data-workspace-download` as a button. It sets no colors and no sizes: the page's style sheet does, through the classes `workspace-list`, `workspace-pages`, `workspace-field`, `workspace-submit` and `workspace-message` | The page is whatever its author writes ([design](../design/sites.md#5-binding-to-a-sheet)) |
| Without access to the sheet | The list's place holds one sentence: the page opens, the data is in a sheet that has not been shared, ask its owner. A form's fields are disabled and say why | SITE-14 |
| Live (S3) | A list shows a change of its sheet without a reload, in place, keeping its page and its sort; nothing marks the change | Google Sites' embedded range follows its sheet the same way, after a reload of the embed |
| Trying values (S3) | A form with `data-workspace-try` holds, between its fields and its status line, a block `workspace-preview` that says "Not saved. With these values, the record would be:" and lists the visible fields as a `dl` (`workspace-tried`), the sheet's computed columns among them; "Working it out…" while asked. For someone who may only read the sheet, the fields stay open and Submit is disabled | Google Sites has nothing like it |

Not compared with a Google product: all of it. To compare when a Google account can be read: Google Sites' Insert › Sheets dialog and its embedded range at 1440×900 and 390×844, for the dialog's width and the frame the range is shown in.



In desktop Chrome at 1440 × 900, the GAT-23 visitor test chose Arabic, Persian and English on the same published Site. The bounding boxes of its two column headers reversed horizontally in the right-to-left languages. The first and last glyphs of a Latin-first reference stayed in left-to-right order and those of a Persian-first reference stayed in right-to-left order in all three presentations. The containing workspace remained left to right. [Release qualification](../parity/release-languages.md#mixed-text-in-a-published-site)

In the editor, **Linked sheets** counts distinct source workbooks. Its dialog links each readable source to Sheets. The Sheets product mark and the first link in its header actions both return to the originating Site page. The same sheet manager is available in More. With Copilot open, **Select an element** attaches the clicked or keyboard-selected element directly to the conversation. The chip shows a short label or cell address. Choosing another page or clearing the selection removes the attachment. The composer keeps any text already entered. A generated list or form selects its authored binding container.

The editor and draft preview show the authored page without a provenance label. For a marked release, the viewer displays the organization’s disclosure in a 12 px footer outside the page frame when its policy calls for a visible label.
