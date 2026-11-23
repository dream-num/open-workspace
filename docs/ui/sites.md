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

## Not measured

The Pages and Themes tabs of the side panel, a site's settings, the published site itself, and a narrow window around the editor.
