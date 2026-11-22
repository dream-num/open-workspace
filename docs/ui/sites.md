# Sites, compared with Google Sites

The Sites app ([modules/sites](../../modules/sites/README.md), [design/sites.md](../design/sites.md)) follows Google Sites. Its start page is the editors' home page with Google Sites' templates (Blank site, Event, Club, Project, Team, Help center), "Start a new site" and "Recent sites", drawn by client-core's home page with the measures of [home.md](home.md). The pages of a site are whatever the agent or the person writes.

Read from Google Sites on 2026-11-20 at sites.google.com/new, in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account.

## The start page

It has the shape of the editors' home pages ([home.md](home.md)) in an older style: a strip of templates, then the recent sites.

| Part | Google Sites |
| --- | --- |
| Top bar | 64px high, white. The product name in 22px/48px; a search field; the launcher and the account picture on the right. A drawer behind the menu button leads to Docs, Sheets, Slides, Vids and the other products, 14px/500 |
| Template strip | "Start a new site" in 16px/64px, and "Template gallery" as a button 36px high, radius 4px, `#f0f4f9`, 14px/16px/500 `#444746`, at the right of that row. Thumbnails 171×172, one every 190px, the name under each in 14px/500 `#1f1f1f`: Blank site, then five templates |
| Recent sites | "Recent sites" in 16px/24px/500, "Owned by anyone" with an arrow in 14px/16px/500 `#444746` at the right. Without sites: "Start your first site" in 18px and a line in 16px `#444746` |

## Not measured

The site editor, the preview, the publish dialog and the sharing of a site: Google Sites shows them only to a signed-in account, and none was used. They follow Google Sites' arrangement, with these values of the workspace's own until they are measured:

| Part | Here |
| --- | --- |
| Editor's top bar | 64px, as the editors' ([editor.md](editor.md)): the Sites mark at 40px, the Site's name in 18px/24px, "All changes saved in Drafts" in 13px, then Undo, Redo (greyed: every change is a version), Preview, Copy published site link, Share with others, Settings and More as 24px icons in 40px buttons, and Publish as a 36px blue button split with its menu |
| Canvas | The page in a frame from the Sites origin, on the page color with 16px 24px 24px around it, radius 8px and the editors' card shadow; a page picker and Edit HTML above it |
| Side panel | 300px on the right, tabs Insert, Pages and Themes at 48px with a 3px underline; Insert as a two-column grid of 88px tiles; Themes as 220×88 swatches of Google Sites' theme names |
| Preview | The Site across the window; the device bar at the bottom right, 48px round buttons on the inverse surface: phone 412px wide and tablet 820px wide (Chrome's device toolbar's Pixel 7 and iPad Air), large screen the whole window |
| Publish | "Publish to the web": Web address with the workspace's host and `/s/` before the name, the draft version, who can view, and Google's search setting shown greyed with why |
| Company home | The workspace's 64px header in the home's color, with the logo at 40px, the name in 22px/28px and the navigation, the launcher and the account on the right, over the frame |
| Bind to a sheet | Google Sites has no counterpart; it embeds a sheet as a picture of it. Insert › Sheets opens a dialog as the workspace's others: the spreadsheet, a range by its cells or one of its named ranges and tables, then one row per column with its type, shown, written, required and who fills it, and switches for adding records, changing records and downloads |
| A bound list in a page | Drawn by the bridge in the Site's theme: a filter field, Download CSV, the table with sortable headers, writable fields as inputs where the binding changes records, and a pager. Values being tried sit under the tools as "Trying values: not saved." with Discard |
