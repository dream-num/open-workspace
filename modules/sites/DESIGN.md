# Sites: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/sites.md`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface SiteProject { ref: ResourceRef; draft: { files: SiteFile[]; version: string }; bindings: DataBinding[] }
interface SiteRelease { id: string; project: ResourceRef; version: string; address: string; mode: "live" | "snapshot"; restoredFrom?: string }

interface CompanyHome {                                                         // built (S4): contracts/index.ts
  site: string; name: string; logo: string | null;                              // the logo as a data: address
  theme: { primary: string; surface?: string };
  navigation: { label: string; target: { page: string } | { resource: ResourceRef } | { url: string } }[];
  release: number | null; landing: boolean; url: string;                        // audience and publishers are grants on the site
}

interface DataBinding {                                                         // built (S2): contracts/index.ts
  id: string; name: string;                                 // the name a page declares it by, unique in the Site
  source: ResourceRef; sheet: { id: string };               // by id: renaming the worksheet changes nothing
  target: { name: { id: string } } | { table: { id: string } };   // a range picked as A5:C20 is kept as a named range, never as an address
  direction: "read" | "readwrite"; allow: { download: boolean };
  fields: { header: string; type: "text" | "number" | "date" | "boolean" | "choice"; visible: boolean; writable: boolean; required: boolean;
            choices?: string[]; filledBy?: "submitter" | "time" }[];
  operations: ("list" | "append")[];                                            // the first release
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `site_projects`, `site_files` (project, path, blob, version)
- `site_releases`
- A draft version's bindings are kept in the version's own settings (`site_versions.settings`, as `bindings`), not in a table of their own: a release then fixes them with its pages without anything to copy, and S2 needed no migration. No bound data is kept anywhere in these tables
- `site_proposals` (project, kind, content, who proposed, through which app, state)
- `site_home` (organization, site, the shared drive, name, logo, theme, navigation, a version), migration 85. The logo's bytes are in `site_blobs` by their hash. The landing is the setting `sites.home.landing`; the audience and the publishers are grants on `sites.site`

## How it works

- A project read takes the entry and draft grants from one Drive catalog lookup. The authorization service evaluates the published resource with those inherited grants and its own grants. Approval locks and protected-browser checks still limit draft editing. The lookup lives only for this read.
- A page is served from a separate origin without credentials. Its bridge calls `sites.binding.query`, `mutate` and `export`, and each call checks the visitor, the site, the source and the range.
- First on the server, through the office module's `office.range.*` capabilities; later also in the browser, joined to collaboration.

## Bound to sheets (S2)

- **Reached through the catalog, as the visitor.** The sites module imports neither the office module nor the sheet engine. `server/bindings.ts` runs `office.range.read`, `append` and `name` through the capability registry's pipeline with the context of whoever is asking, as the company home runs Drive's capabilities. The office module's tools open the workbook's newest revision in the headless Univer and write through collaboration as a participant, on the `office-headless` queue. A new port in a core was not needed: the registry is the port, and what the office module added are capabilities any program can use.
- **Whose permission.** Before every read, write and download the module asks Drive, through the `Documents` port, whether the caller may `read`, `edit` or `export` the workbook; the office tool and the collaboration service ask again. Nothing is asked on behalf of the Site's owner, its publisher or whoever made the binding. Every way in takes a signed-in caller, so someone anonymous reaches no bound data; when anonymous Sites come, such a visitor is a principal whose only access to a workbook is what it is shared for publicly, and this code asks the same question of it.
- **What a request can name.** `sites.binding.query`, `mutate` and `export` take the Site, a binding and fields of the binding. Their schemas take nothing else, so a file, a worksheet or a range in a request is refused as an unknown field; a field the binding does not show, or does not let a form set, is refused as `forbidden`. The route of the page's bridge, `POST /workspace-api/sites/frame-data`, takes the Site and the release or draft version from the frame's ticket and the person from the session, overwrites whatever the page sent for them, and then calls the same capabilities.
- **Which bindings.** A visitor is served the bindings of the release the Site's address serves now. A frame opened on an earlier release is told to reload, so a binding taken out of the Site ends with the release that took it out. A draft version's bindings are for the people who may preview it.
- **What stays.** A binding keeps the workbook's file id, the worksheet's id and a named range's or a table's id, and columns by header. `modules/office/server/tools/ranges.ts` resolves them at each call; `ranges.test.ts` shows that Univer's named ranges and tables follow inserted rows and columns and a renamed worksheet, which was SITE-04's open point. A range picked as `A5:C20` is read first and named last (`office.range.name`), as the binder's own change of the workbook.
- **One record.** `sites.binding.mutate` checks, in order: the caller sees the Site, the binding adds records, the caller may edit the workbook, every value is for a field a form may set, required fields and types. It adds who submitted, from the organization's directory, and names the columns the office tool stamps with the server's time. The call to `office.range.append` carries the key `sites.binding:<site>:<binding>:<submission>`, so the pipeline's receipts and the queue's task make the same submission one changeset; the permission checks run before the key is looked at, so a retry by someone who lost access is refused. What a form sends is written as text and values, never as a formula.
- **Downloads.** `sites.binding.export` answers the CSV in the call, after asking for `export` on the workbook, Drive's setting for taking a copy. Nothing is kept to collect later, which is how SAT-11's "an export collected" is answered: there is no address that could outlive the permission. Text a spreadsheet would run as a formula is marked as text. In the page, the workspace's own page saves the file; the frame is told only that it was.
- **Repair.** `sites.binding.validate` resolves each binding as the caller: `ready`, `repair` with what is gone, `unknown` where the caller cannot read the workbook, `unavailable` without the office module. `sites.preview.create` and `sites.release.publish` carry the ones to repair; publishing asks for `confirmRepair` first.
- **An open page.** In S2 the bridge's script asked `binding.check` every four seconds for each binding it showed and took the data off the page when the answer changed (SITE-14's five seconds). The check answers and never refuses, so it leaves nothing in the audit log. S3 moved this to the workspace's page (below); the script still asks this way where no live values are offered.
- **The context provider.** The editor provides the surface `sites.editor` (client-core's `provideSurface`): the Site as a resource, the page and the draft version, and `sites.file.read` and `sites.binding.list` as the content a reader may ask for with its own permission.

## Live, and trying values (S3)

- **Where live values come from.** Every change of a workbook, by an editor, a program or a Site's form, is a changeset of the collaboration service; Office announces a program's change at once (`office.document.changed`) and Drive announces the saved copy a moment after any change (`files.file.saved`). Both name the workbook as their subject, so the live channel (K2) sends them only to someone who may read it, asked of authorization for every event. No new channel and no new event were needed.
- **Who listens.** The workspace's page around a frame (`client/SiteFrame.tsx`), never the Site's page, whose policy keeps `connect-src 'none'`. The Site's page asks `binding.live` over the bridge and keeps that request's port; the workspace's page subscribes to the two events while such a port is open and asks the server `binding.watch` (frame-data, the workspace's page's own action) for the frame's bindings: what the visitor may do with each, and the workbook's id for those they may read. An event whose subject is such a workbook becomes a notice `binding.changed` on the port, gathered for 250 ms; a change of access becomes `binding.access`.
- **What reaches the page.** A notice carries no data. The page's list reads its records again with `binding.query`, which the server answers as the visitor after asking Drive at that moment, exactly as in S2. So every value a page receives is asked for as the visitor when it is sent, and a visitor who loses access receives nothing more: the live channel stops sending the workbook's events at the next event, every read is refused, and `binding.watch` takes the data off the page within four seconds (SITE-14, SAT-17). Access is still asked on a clock because losing it is not an event the visitor can receive: `authorization.access.changed` goes only to administrators, and an event about a file goes only to its readers. What changed is that one request a frame asks for all its bindings, instead of one per component.
- **No echo** (SAT-07). A notice is followed only by reading, which changes nothing, so nothing a page does on a notice causes another. The page no longer reads its lists again after its own submission: that change arrives as anyone's does, once. A retried submission is the same changeset and is announced once. The live channel's own replay and deduplication (K2) cover a page that reconnects; a `reset` reads every binding again.
- **Concurrent changes** (SAT-07). The collaboration service orders the changesets of the page's form, the editors and the tools, and transforms each over what was confirmed before it; a record is added after whatever is the last row when its turn comes, and each submission answers with the record it added. The order of records is the order of their confirmation.
- **Trying values** (`sites.binding.try`, the bridge's `binding.try`). The values are checked as a submission's are, though a required one may be missing, the fields the server fills are added, and `office.range.try` adds the record in a workbook opened to read on the server's headless Univer, works the formulas out and lets the workbook go unsaved. Only the binding's own fields of that one record come back. It needs read access, so a visitor who may only look can try. A column the last record computes is computed in the tried record, and in a record really added: `office.range.append` carries such formulas down (the sheet's own formula, never what a form sent).

## The company home (S4)

- **One row, changed from a version.** `site_home` holds an organization's company home. `sites.home.update` and `sites.home.navigation.set` name the version they read and are refused when it moved.
- **The organization as owner.** `sites.home.designate` runs Drive's own capabilities through the catalog's pipeline, as the administrator: `drive.drive.create` when the company home has no shared drive yet, `drive.admin.file.transfer` and `drive.admin.access.revoke` when someone else owns the Site, then `drive.file.update` to move it. Drive's rules decide, each step is in the audit log, and the sites module touches no table of Drive's. The steps are not one transaction: a designation that stops midway leaves the Site with the administrator, and designating again finishes it.
- **Audience and publishers** are the direct grants on the Site's published site: viewers are the audience, editors the publishers. Admin sets each as a whole list through `authorization.administerGrant` and `administerRevoke`, which need no role on the Site. A publisher is not listed in the audience and sees the company home all the same. Designating another Site copies both lists to it.
- **What the workspace draws.** `sites.home.get` answers the name, the logo as a `data:` address, the colors, and the navigation with the items that point to a resource the caller cannot read left out (`access.navigation`). The page `#/company` is an app of the sites client, `company`, which draws client-core's product bar with the organization's brand and navigation and the Site's frame under it. The bar's background must carry the workspace's text (a contrast of 4.5 to 1), since the launcher and the account stay in it.
- **What the page is handed.** The frame's information carries `home` for the company home's Site; the bridge sets `--ow-home-primary`, `--ow-home-surface` and `--ow-home-logo`.
- **Landing.** The `company` app says where a person starts (`AppManifest.landing`): `#/company` when they are in the audience, a release is published and `sites.home.landing` is on. It and the launcher ask `sites.home.check`, which answers for everyone and never refuses: a refusal is recorded in the audit log, and the launcher asks each time it opens. client-core asks when the page loads at the workspace's address without a page named, which is where signing in brings someone who asked for nothing.
- **The audit.** Designating, the look, the navigation, the audience and the publishers are five commands, so the pipeline's record says who changed which. A publish or a restore of the company home's Site adds a record `sites.home.publish` or `sites.home.restore` with the Site as its resource, beside the pipeline's own.

## Languages (G8)

- **Declared with the draft.** `settings.languages` of a version: `supported` (canonical BCP 47 tags, at most 20), `default` among them and `routing`, `prefix` or `single`. It is part of the version, so a release fixes it and a restore brings it back. Without it a Site is as before: its pages say their own language.
- **The visitor's language** (GLB-053). `POST /workspace-api/sites/frame` negotiates within `supported`, by platform/intl's `negotiate`, which never crosses a script: the language the visitor chose above the frame (`language`), else their resolved interface language, else their browser's `Accept-Language`, else `default`. A language the Site lacks is passed over for the next way of asking. The ticket keeps the language and how it was arrived at, so every file of the frame and `frame-info` answer the same. The author's own settings are never asked.
- **Finding and marking a page** (GLB-044). With `prefix`, a path is looked for under `<tag>/` first, then as it is; with `single`, as it is. A page is served with `lang` and `dir` on its `html` element, unless it writes its own. A file of another language's folder is a file of the Site like any other: served only through a ticket, asked again of authorization at every request.
- **Typed values** (GLB-042). `sites.binding.query` reads the workbook's settings as the visitor (`office.document.locale.get`) and works a date's serial out by its date system, 1900 or 1904; numbers stay numbers; text stays as written, never parsed by a language. The answer carries `format`. The bridge shows a number and a plain date with `Intl` in the page's `lang`, and keeps the value in the cell's `data-value`. A form takes a date as `2026-11-24` and refuses `01/12/2026`; a download is the same canonical CSV in every language.

## Interface

The list of sites and the publish dialog follow Google Sites. The pages themselves are whatever the agent writes.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Whether a page's declarations use the same names as the reference's Pages; the domains for previews and releases. Built with S2 under names of this project's own: `data-workspace-list`, `data-workspace-form`, `data-workspace-download` and `window.workspace.bindings`
- Bound to sheets (S2), built as said above and not settled by the documents:
  - Whether agents make bindings themselves. Built: no; `sites.binding.create`, `update` and `remove` are left out of MCP and flows, an agent proposes one and a person accepts it (SITE-13's proposals). A program that uses the command line can make one as its person
  - How long a submission's id answers with the same record: 24 hours, the platform's time for an idempotency key (`IDEMPOTENCY_TTL`). After that the same id adds a record again
  - Whether restoring a release is held up by a binding to repair, as publishing is. Built: no; restoring is the way back from a release that went wrong, and its answer names the bindings to repair
  - How a date and the time of a submission are written into a sheet. Built: as ISO 8601 text; typed values in the document's locale come with G8
  - A page can add a record for its visitor without a click, since generated code calls the bridge freely; the record then names the visitor. The binder needed edit access to the workbook to make such a binding, and could have written the row, though not under another's name. Whether a submission should need a gesture the workspace's page can see is open
  - A page's script cannot fetch, post a form or open a connection (the frame's policy, S1). Whether the workspace's own page should also say where a Site's frame may be navigated to, by a `frame-src` for the Sites origin, is the platform's to decide and matters more once pages show bound data
  - Two changes of the same named range from different processes at the same moment, such as two submissions on two machines, could leave one record under the range and not in it: within one process the work on a workbook runs one at a time. To be looked at with N4
  - A read answers the whole target and the module pages, sorts and filters it, up to 200 000 cells; larger targets are refused. Whether the office tool should page is open
- Live and trying values (S3), built as said above and not settled by the documents:
  - Where the engine runs. The design sends a visitor who may read the whole workbook an engine in their browser joined to collaboration. Built instead: values computed on the server's headless Univer, with live notices from the live channel. It keeps the whole workbook out of the browser, answers only the binding's fields, and puts no SDK into the Sites client; a try costs a turn of the `office-headless` queue rather than a keystroke's time. An engine in the workspace's page (Office's client by `import()`, never in the Site's page) is not built, and whether it is still wanted is open
  - What trying means for a binding: built as the record a form would add, with the columns the last record computes; trying changes to existing records remains open. Individually approved scalar inputs and formula outputs use stable worksheet IDs and fixed A1 coordinates through the same bridge. Writes compare the displayed value inside Office's workbook change and preserve formulas and rich text
  - Whether a record added should take the formulas its last record computes. Built: yes, as a table's calculated column does, so that a submitted record and a tried one are the same
  - The inspection view, which shows which cells each element of a page is bound to, is not built
  - Losing access still shows on an open page by asking every four seconds; an event that reached the person losing access would replace it, and none exists
- Languages (G8), built as said above and not settled by the documents:
  - A date a form sends is still written into the sheet as ISO 8601 text: `office.range.append` takes text, numbers and booleans, and a serial number without the date format would show as a number. Writing a date cell needs the office module to take a number format with a value; the read side already turns a date cell into a plain date
  - A visitor's resolved interface language counts as their settings even when it is the organization's default rather than their own choice, so it comes before their browser's: after signing in, saved settings win (GLB-014)
  - Translating a Site's own texts, and translation caches, are not built; a Site's pages in each language are its author's
  - Google Sites has no languages for a Site, so the Settings section and the choice above the frame follow the workspace's own dialogs and were not compared with a Google screen
- Media kept in Drive and served as part of a release ([design](../../docs/design/sites.md#8-order-of-work))
- The company home (S4), built as said above and not settled by the documents:
  - Whether the person who made the Site keeps anything when it is designated. Built: nothing, until an administrator names them a publisher or adds them to the shared drive (SITE-12's "keeps only the access an administrator gives")
  - Whether an organization can take its company home away again. Built: no; a Site in Trash leaves the organization without one until another is designated
  - Whether someone who opens the workspace's address with a session they already have lands on the company home, as someone who has just signed in does. Built: both do, whenever no page is named; an address that names a page, `#/` included, is left alone
  - The audience when a company home is first designated. Built: nobody but the grants the Site already had; the administrator chooses
  - The logo's largest size: 256 KB unless the organization sets another (`sites.home.logoKilobytes`). Google publishes no limit for a Sites logo, so the default is the module's own number. Its kinds are PNG, JPEG, WebP and GIF; SVG is left out, since it can carry script
  - Whether the audit should say which of the name, the logo and the colors changed: they are one command, `sites.home.update`, and the event `sites.home.updated` names the fields
  - Admin › Files finds the Site and manages its access as any file's; nothing there says that a file is the company home
