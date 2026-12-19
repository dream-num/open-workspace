# Sites

Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | S1, S2, S3, S4, G8, BP38 (anonymous public publishing, custom domains, indexing, banners, unpublish & analytics), in the [roadmap](../../docs/roadmap.md) |
| Requirements | SITE-01 to SITE-14, GLB-053; scenarios SAT-06 to SAT-18 ([the supplement](../../docs/requirements-copilot-sites.md)) |
| Read first | [Sites](../../docs/design/sites.md), [Decision 0005](../../docs/decisions/0005-public-releases-only.md), [Google Sites, measured](../../docs/ui/sites.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/drive`; `modules/office` only for bound sites |
| Today | Static sites with Drive ownership, versioned drafts, private previews, publication and named viewers. The [template library](../../docs/design/template-library.md) includes two spreadsheet dashboards and eighteen sites for teams, portfolios, businesses and products. The Sites home lists templates and offers an editable prompt when the workspace assistant is available. An organization's administrators designate one Site as its company home in Admin › Apps › Sites (`server/home.ts`, `client/AdminSites.tsx`): the Site goes into a shared drive, so the organization owns it; its name, logo, colors and navigation are kept in `site_home` and drawn by the workspace's header around the published release at `#/company` (`client/Company.tsx`), with `/company` leading there; its audience and publishers are grants on the Site, set from Admin; people in the audience start on it after signing in unless `sites.home.landing` is off (S4). A Site's draft is bound to named ranges and tables of spreadsheets (`server/bindings.ts`, `server/binding.capabilities.ts`, `client/Bindings.tsx`): a list with paging, sorting and filtering, a form that adds one record, and a download as CSV, each answered as whoever is looking, with their own permission on the spreadsheet, through the office module's `office.range.*` capabilities; a page declares them with `data-workspace-list`, `data-workspace-form` and `data-workspace-download`, which the bridge draws (S2). An open page stays live (S3): the workspace's page around the frame listens on the live channel for the bound workbooks the visitor may read and tells the page over the bridge when one changed, and the page reads its records again as the visitor; access is asked for all the frame's bindings at once every four seconds (`client/SiteFrame.tsx`, `binding.watch`). A form with `data-workspace-try` shows the record the sheet's formulas make of the values typed before anything is saved (`sites.binding.try`, through `office.range.try`). A Site declares its languages (G8): the tags its pages are written in, a default among them and a routing, kept with the draft's version as its theme is and set in Settings › Languages or through `sites.draft.update`; each visitor is shown one of them, by their choice above the frame, else their settings, else their browser, else the default, never by the author's (`server/languages.ts`); with `prefix` a page of a language is found under a folder named by its tag and falls back to the default's; every page is served marked with the visitor's language and its direction, under the same checks as before. Bound values travel typed: a date as the plain date the workbook's own date system makes of its serial, a number as a number, with the workbook's settings as `format`; the bridge shows them in the page's language and keeps the value on the cell. |

## Owns

- `SiteProject`, `SiteRelease`, `DataBinding`, the company home
- The separate origin, the restricted frame and the bridge
- The binding contract; Univer's sheets are its first provider, which lives in `modules/office`

## Offers to others

Workspace search indexes the current published pages (SRC-002a). Each read checks the release and the caller's access to the site. Draft edits stay out of search until published.

The catalog distinguishes writing a draft, previewing it and publishing to its audience. Bindings, proposals and the company home each have their own grant resource kind (AGP-024, AGP-025).

- `sites.project.*`, `sites.proposal.*`, `sites.preview.create`, `sites.release.publish` and `restore`
- A Site's languages as `settings.languages` of `sites.draft.update` and `languages` of a project; the visitor's language in a frame's information (G8)
- `sites.binding.describe`, `query`, `try`, `mutate` and `export` for a visitor's own view of bound data; `sites.binding.list` and `validate` for a Site's editors and publishers; `sites.binding.create`, `update` and `remove` for people, over HTTP and the command line; the events `sites.binding.changed` and `sites.binding.submitted`
- A context provider, `sites.editor`, which tells a reader such as Copilot which Site, draft version and page are open and where to read the page and the bindings
- `sites.home.check` for anyone and `sites.home.get` for the audience; `sites.home.settings.get`, `designate`, `update`, `navigation.set`, `audience.set` and `publishers.set`, administrative; the events `sites.home.designated` and `sites.home.updated`
- Admin › Apps › Sites; the company home's entry, `#/company`; the command line's `sites push` and `publish`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| S1 | Projects, drafts, previews, releases, static files, the bridge; drafts from programs, proposals, publishing and restoring (SAT-06, SAT-12, SAT-14, SAT-18) | done |
| S2 | Binding on the server: stable references; seeing, writing and downloading the bound range as the visitor; the list and the form (SAT-08, SAT-10, SAT-11, SAT-15 to SAT-17, SAT-18 step 3) | done: `apps/api/src/sites-bindings.test.ts` over HTTP, MCP and the page's bridge on both databases, `modules/office/server/tools/ranges.test.ts` for what stays in a sheet, `tests/sites-bindings.spec.ts` in the browser; what is left is under "Open" in the [design](DESIGN.md#open) |
| S3 | Binding in the browser, joined to collaboration (SAT-07) | done: live values through the live channel and the bridge, records tried unsaved on the server's engine; `apps/api/src/sites-live.test.ts` on both databases, `tests/sites-live.spec.ts` in the browser; no engine in the browser and no inspection view, as the [design](DESIGN.md#open) says |
| S4 | The company home: Admin › Sites, owned by the organization, the entry in the workspace's frame, landing after sign-in (SAT-13) | done: `apps/api/src/company-home.test.ts` over HTTP and MCP on both databases, `tests/company-home.spec.ts` in the browser; what is left is under "Open" in the [design](DESIGN.md#open) |
| BP38 | Business Plus Sites parity: org `sites.publicPublishing` policy, anonymous public publishing on separate sandboxed origin (`/p/*`, `#/public-sites/*`), custom domains, search engine `noindex` control, announcement banners, immediate unpublish (`sites.release.unpublish`), and privacy-safe page view analytics (`sites.analytics.get`, migration 577) (ORG-BP-004) | done (`apps/api/src/org-region-sites-bp38.test.ts`, `tests/org-region-sites-bp38.spec.ts`) |
| Later | Grants on a binding (SAT-09), snapshots, builds | planned |
| G8 | A site's languages, routing and direction; visitors negotiated within them; bindings in typed values (GAT-29) | done: `server/languages.test.ts`, `apps/api/src/sites-languages.test.ts` over HTTP, MCP and the page's bridge on both databases; the page's test is written in `tests/sites-languages.spec.ts` and not yet run ([PLAN.md](PLAN.md#g8-a-sites-languages)) |
| BP84 | Optional `"Policies"` Site template listing in-force policies from Drive strictly under each visitor's read rights (`Z.16`) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Generated code is untrusted and holds no credentials
- Data is read as the visitor, never as the author
- Editing a site and editing its data are different permissions
- Private bound data is never written into a release

## Gallery artwork

The illustrated starters use original images generated with OpenAI image generation for distribution with this project. The ten WebP files in `server/starter-art/` show a mountain house, a triptych of still life, landscape and architecture, an aerial coast, editorial portraits, architecture, a clay puppet, a film still and a mountain valley. They contain no reference-site assets. `server/starter-art.ts` loads only the selected images into the first draft. They count toward the normal size and file limits, and the same versioned bytes serve preview and release. Uploaded media continue to require a Drive file ID. The twenty smaller WebP files in `client/covers/` are browser captures of the matching English starters using sample data. No remote image service or additional font is needed.

## Bound to sheets

An editor of the draft who may read a spreadsheet binds the Site to it from Link a sheet, or with `sites.binding.create`: the spreadsheet, a named range or a table of it, and its columns as fields by their headers. A range picked as `A5:C20` is kept as a named range of the workbook, so that a row inserted above does not move the data out of it; the binding keeps the worksheet's and the range's ids and never an address. A binding that adds records needs the binder to edit the spreadsheet. A binding is part of the draft's version: a release fixes it with the pages, and restoring a release brings its bindings back, never data or access.

An agent proposes the same binding with `sites.proposal.create`. For a read-only list named `equipment`, pass `kind: "binding"` and `content: { "name": "equipment", "source": "<spreadsheet file ID>", "target": { "range": "A1:B3" } }`. The name matches the declaration in the HTML. The proposal holds no cell values. A person accepts it in the editor, which checks their access to the source.

For a single cell use a binding such as `{ "name": "quantity", "source": "<file id>", "sheet": "<worksheet id>", "target": { "cell": "B2" }, "direction": "readwrite" }`. An editor can also pick **Single cell** in the Sheets dialog. Put `data-univer-cell-model="unitId:sheetId:B2"` on an input, or `data-univer-cell-text="unitId:sheetId:B4"` on an output with its own approved read binding. Encode both IDs separately as in [Univer's binding guide](https://docs.univer.ai/overview/features/shared/binding). Saving authored cell declarations requests the missing proposals under the author's existing permissions. Duplicate declarations share one proposal. A rejected proposal stays rejected when the same HTML is saved again. The draft response reports pending and skipped requests. A fixed address stays at that coordinate after a row insertion. Sites resolves each declaration against the draft or release and checks the visitor's source permission on every operation. Formula results are read-only. A save compares the last displayed value and returns after the workspace has persisted the change. Scripts and programs can use `sites.binding.cell.read` and `sites.binding.cell.write` through the existing bridge and capability channels.

A page declares what it shows by the binding's name, and the bridge's script draws it:

```html
<div data-workspace-list="equipment" data-fields="Device Name,Availability" data-page-size="20"></div>
<button type="button" data-workspace-download="equipment"></button>
<form data-workspace-form="requests"></form>
```

A form without fields of its own gets one for each column a visitor fills; a form that has fields names them by the column's header. A script of the page can ask itself: `window.workspace.bindings.list()`, `.query(binding, { fields, page, pageSize, sort, filters })`, `.append(binding, values, submission)`, `.try(binding, values)`, `.download(binding)` and `.check(binding)`, and `.watch(binding, notice => …)` tells it when the workbook changed (`{ type: "changed" }`) or what the visitor may do changed (`{ type: "access", access }`); the same notices are the `workspace:binding` event of the document.

An open page is live. When someone changes the sheet, in the editor, through a program or through another visitor's form, a list on the page shows it without a reload; a change the page made itself arrives the same way, once. A form declared with `data-workspace-try` shows, as the visitor types, the record the sheet would make of it, the columns its last record computes worked out by the sheet's own formulas, marked as not saved; nothing is written and nobody else sees it. Someone who may read the sheet and not edit it can try values and cannot send them. When a record is added, a column whose last record holds a formula takes that formula too.

Whoever looks at the page reads, adds and downloads with their own permission on the spreadsheet, asked at every request: to read it for the list, to edit it for the form, and to take a copy of it (Drive's setting for downloading and copying) for the download, which the binding must offer as well. Someone the Site is shared with and the spreadsheet is not sees the page, and in the list's place a sentence that says so. Access taken away ends at the next request, and an open page takes the data off within five seconds. Who submitted and when are columns the server fills; a value a page sends for them is refused. A submission carries an id the page makes once: sent again within 24 hours, the platform's time for an idempotency key, it answers with the record already added.

Before publishing, the preview and `sites.binding.validate` name the bindings that no longer resolve, because the spreadsheet, the worksheet, the named range, the table or a column's header is gone. Publishing such a version asks first (`confirmRepair`), and visitors see that part of the page as unavailable, never with what it held before. Without the office module a Site keeps its pages, and its bindings answer that spreadsheets are unavailable.

The growth and revenue starters use a read-only list binding of the same name. Select **Link a sheet** and create a sample or choose a range or table. Map the period, channel and two numeric measures. Growth aggregates visits and activations by day, revenue aggregates USD sales less refunds by month. Use dates or ISO day labels, or YYYY-MM for revenue. The sample range reserves space for as many new rows as there are examples. The report shows a clearly labelled sample while unbound and drops private data on failed reads or loss of access. Publishing never changes who may read the workbook.

## The company home

An administrator opens Admin › Apps › Sites, finds a Site by name, whoever made it, and designates it. Drive hands the Site to a shared drive: the one the company home already uses, one the administrator names, or a new one they manage. The person who made it keeps nothing on it until the administrator gives it, as a publisher or as a member of the shared drive. The same page sets the name, the logo (a PNG, JPEG, WebP or GIF, of at most 256 KB unless the organization sets another) and the header's colors, the navigation, the audience and the publishers, and under them Sites' settings, where "Start on the company home" is the landing and "Largest company home logo" the logo's limit. None of it needs a release: a release is for the page itself, which a publisher publishes from the Sites editor or with `sites.release.publish`.

People open it from the launcher, at `<WORKSPACE_URL>/company`, or by signing in without naming a page. A page of the Site reads the header's colors and logo as `--ow-home-primary`, `--ow-home-surface` and `--ow-home-logo`, and as `home` in `window.workspace.info()`. An organization has one company home: designating another Site keeps the name, logo, colors, navigation, audience, publishers and address. A company home whose Site is in Trash is not offered to anyone, and Admin says which Site to restore or replace.

## Operating static sites

Set `WORKSPACE_SITES_ORIGIN` to a dedicated hostname served by the API and `WORKSPACE_URL` to the address of the workspace. Keep the workspace session cookie host-only. On a single local machine, `http://127.0.0.1:3010` and `http://localhost:3010` can address the same process.

Without a content hostname, editors can save drafts and see the bundled example for an unchanged gallery template. The server checks the draft files against the packaged template and builds the example from the packaged files. It runs in a sandbox with sample data and no workspace bridge. Previewing edits, displaying live data and publishing require the separate hostname.

An editor creates a Site or opens it from Drive. Draft versions include HTML, CSS, JavaScript and local assets. The preview runs in an opaque sandbox. A page can read its own display metadata with `window.workspace.info()`. The bridge verifies the current visitor against the Site and release on each request. Published viewers see the released version. The Share dialog manages draft editors separately from published viewers and publishers.

From a folder with an `index.html`, run `pnpm cli sites push . --site <id> --base <version>`. Later pushes use the version recorded in the folder and report conflicts if the draft has changed. `pnpm cli sites publish .` requires publishing permission and the organization's `sites.programsPublish` setting. An agent proposes a binding to a sheet with `sites.proposal.create`; it is made when a person who may read the spreadsheet accepts it.

In Edit HTML, an editor can choose an image or video from Drive, or insert an embed. Save writes the HTML and any new media references to the same draft revision. Cancel discards both. A program can supply a media file as `{"path":"images/logo.png","driveFile":"<Drive file ID>"}`. The Publish dialog shows the audience the publisher may inspect and the Drive media revisions that will be included. Programs can request the same details with `publication: true` on `sites.preview.create` and send the returned token as `review` on `sites.release.publish`. A changed audience or media revision requires a new review. Publishing also checks each source file’s export and sharing permissions. Each release keeps the media revision it published. Publishing again takes the current Drive bytes and restoring an earlier release restores its media.

The CLI uploads pictures, audio and video from the local folder to Drive and remembers its uploads in the folder’s Site record. For a larger draft, it also uploads a UTF-8 newline-delimited JSON manifest containing one file descriptor per line. Use `sites push . --upload` to request that transport explicitly. The CLI trashes its temporary manifest after submitting. Other programs can send `site`, `baseVersion` and the manifest’s Drive ID in `upload` to `sites.draft.update`.

Editors can open a bound spreadsheet from the canvas and return to the same Site page using its logo or header link. In the draft, they can select an authored HTML element and ask Copilot to revise it. Programs can list element offsets or read one element through `sites.part.read`, then replace it through `sites.part.replace` against the same draft version (SITE-02, SITE-14).
