# Sites: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/sites.md`.

## Contracts

Built in S1, S2 and S4; `contracts/index.ts` holds the shapes the page and programs share, `platform/server-core/src/bindings.ts` the binding contract the office module answers.

- **A Site is a Drive file** of kind `site` ([decision 0047](../../docs/decisions/0047-sites-in-drive-on-their-own-origin.md)): Drive lists, shares, moves, trashes and hands it over; its draft's editors are the file's editors. Its source is this module's.
- **The published site is a resource of its own**, `sites.site`, by the Site's id. A viewer sees it, an editor publishes and restores, a manager decides both. A manager of the draft manages it; an editor of the draft sees it, and publishes where the Site's `editorsPublish` is on (Google Sites' "Editors can publish"); grants add viewers and publishers.
- `SiteProject`: name, address, the draft's `version`, its files, theme, navigation and logo (kept with each version), `editorsPublish`, the release served, and the caller's `access`.
- `SiteRelease`: the number, the draft version it publishes, who and through which app, `restoredFrom`, `mode: "live"`.
- `DataBinding`: name, source, `sheet: { id }`, `target: { name: { id } } | { table: { id } }`, `direction`, `operations` (`list`, `append`), `allow.download`, fields by header with type, visible, writable, required and `filledBy`.
- The company home: the Site, the team Drive that holds it, name, logo, theme and navigation; its audience and publishers are grants on `sites.site`.

## Data

In the workspace database, in both of its forms, every row with its workspace (steps 80 to 82).

- `site_projects` (draft version, address, editors publish, release served), `site_versions` (files and settings of each version), `site_blobs` (bytes by hash), `site_releases`
- `site_proposals` (kind, content, who, through which app, state)
- `site_bindings`, `site_submissions` (a form's submission ids and what they added)
- `site_home` (organization, Site, team Drive, name, logo, theme, navigation)

## How it works

- **The origin.** Pages are served from `WORKSPACE_SITES_ORIGIN`, a host apart from the workspace's pointed at the same server; requests for that host get Sites' pages and nothing else. The workspace's page asks `POST /workspace-api/sites/frame` for a frame as the signed-in person and gets an address `/t/<ticket>/<path>`: the ticket, signed with a key sealed among the secrets, names the visitor, the Site, the release or the draft version and the workspace's origin, for an hour. Every file asked for with it is served only while the visitor may still see it, asked again of authorization; only the workspace's origin may frame it (`frame-ancestors`), nothing is cached, and a page opened alone goes to the workspace's address for it.
- **The bridge.** Every page is served with `/_workspace/bridge.js`, which talks to the workspace's page by `postMessage` to that origin alone. The workspace's page answers only the frame it made, from the Site's origin, for its own Site, and only `site.info` and the binding actions, which it asks the server as the visitor. The script sets the theme as CSS custom properties and draws `data-ow-list` and `data-ow-form` components.
- **Drafts.** `sites.draft.update` makes the next version from a base version, or refuses with the current one; versions keep their files by hash. Publishing fixes a version as a release; restoring publishes an earlier release's version again. A program (an app's grant, or the MCP and flow channels) publishes only where `sites.programsPublish` is on.
- **Binding on the server.** `sites.binding.*` ask the office module's `BindingProvider` as the visitor: reads of the newest revision, and appends as a row inserted below the target and taken into it, submitted through collaboration as the visitor's change. A range picked by its cells becomes a named range of the workbook; Univer moves named ranges and tables with inserted rows and columns and keeps them through a renamed worksheet (verified on 1.5.2).
- **Live binding, through the server (S3 so far).** The workspace's page follows each bound spreadsheet on the live channel (`files.file.saved`) and tells the frame, whose list reads again; its own change arrives the same way and is only read, never written back, so nothing echoes. A list whose binding allows `update` draws writable fields as inputs: a change goes to `sites.binding.mutate` with the record's row and the values the page showed, and the office provider writes it through collaboration as the visitor only if the row still holds them; otherwise it is refused with what the row holds now. A visitor refused for want of edit access tries values instead: `sites.binding.try` copies the workbook into the headless engine, sets the values and answers the records worked out, saving nothing; the page says "Trying values: not saved." with Discard. Every 4 seconds the page asks `sites.binding.check` whether the visitor may still read and write each binding, and redraws when it changed, so access taken away ends on an open page within 5 seconds.
- **The company home.** Designating moves the Site into the organization's team Drive "Company home" through Drive's capabilities, run as the administrator in the pipeline: a hand-over to them when it is a person's, then a move. `/company` is drawn by the Sites app: the home's header over a frame of the release with the home's theme, logo and navigation through the bridge.

## Interface

The Sites home is the editors' start page with Google Sites' templates. The editor, the preview, Publish, Share and the settings follow Google Sites' arrangement; their sizes are not measured ([docs/ui/sites.md](../../docs/ui/sites.md)). The pages themselves are whatever the agent writes.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

Choices taken where the documents leave it open; each can be changed later.

- One origin for every Site, with a ticket in the path; a Site's own storage on it is shared with the other Sites the person opens. A host of its own per Site (`<site>.sites.example.com`) would keep them apart.
- Programs are told apart by an app's grant (`delegation`) or the MCP and flow channels; a person's own call over HTTP is the page's.
- A version keeps its theme, navigation and logo with its files, so a release fixes them; a binding is the Site's and not a release's, so restoring a release does not bring back an earlier binding.
- Files are sent inline up to `sites.draftMegabytes` and `sites.draftFiles` (10 MB and 500 files, the owner's numbers). Sending more through an upload, and pictures kept in Drive and served as part of a release, are not built: a larger draft is refused with the reason.
- The company home's name, logo, theme and navigation take effect when an administrator saves them, not with a release.
- Landing after signing in is done by the Sites app as it loads at the workspace's start address, since the platform has no place for it.
- A date field is read back as `YYYY-MM-DD`; the sheet keeps it as a date.
- Whether the declarations in a page use the same names as the reference's Pages: `data-ow-list` and `data-ow-form` here.
- S3 is done through the server first: the design's engine in the visitor's browser needs the office client to offer one through client-core, which does not exist, and the Sites client may not use Univer. Values on an open page change when a change is saved, not keystroke by keystroke; trying values asks the server. The engine in the browser replaces both when the office client offers it.
- An open page asks whether access stands every 4 seconds, inside the 5 seconds the requirements set; the number is not a setting.
