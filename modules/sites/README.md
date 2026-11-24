# Sites

Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | S1, S2, S3, S4, G8, in the [roadmap](../../docs/roadmap.md) |
| Requirements | SITE-01 to SITE-14, GLB-053; scenarios SAT-06 to SAT-18 ([the supplement](../../docs/requirements-copilot-sites.md)) |
| Read first | [Sites](../../docs/design/sites.md), [Decision 0005](../../docs/decisions/0005-public-releases-only.md), [Google Sites, measured](../../docs/ui/sites.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/drive`; `modules/office` only for bound sites |
| Today | Static sites with Drive ownership, versioned drafts, private previews, publication and named viewers. The Sites home opens the editor and lists the available templates. An organization's administrators designate one Site as its company home in Admin › Apps › Sites (`server/home.ts`, `client/AdminSites.tsx`): the Site goes into a shared drive, so the organization owns it; its name, logo, colors and navigation are kept in `site_home` and drawn by the workspace's header around the published release at `#/company` (`client/Company.tsx`), with `/company` leading there; its audience and publishers are grants on the Site, set from Admin; people in the audience start on it after signing in unless `sites.home.landing` is off (S4). |

## Owns

- `SiteProject`, `SiteRelease`, `DataBinding`, the company home
- The separate origin, the restricted frame and the bridge
- The binding contract; Univer's sheets are its first provider, which lives in `modules/office`

## Offers to others

- `sites.project.*`, `sites.proposal.*`, `sites.preview.create`, `sites.release.publish` and `restore`, `sites.binding.*`
- `sites.home.check` for anyone and `sites.home.get` for the audience; `sites.home.settings.get`, `designate`, `update`, `navigation.set`, `audience.set` and `publishers.set`, administrative; the events `sites.home.designated` and `sites.home.updated`
- Admin › Apps › Sites; the company home's entry, `#/company`; the command line's `sites push` and `publish`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| S1 | Projects, drafts, previews, releases, static files, the bridge; drafts from programs, proposals, publishing and restoring (SAT-06, SAT-12, SAT-14, SAT-18) | done |
| S2 | Binding on the server: stable references; seeing, writing and downloading the bound range as the visitor; the list and the form (SAT-08, SAT-10, SAT-11, SAT-15 to SAT-17) | planned |
| S3 | Binding in the browser, joined to collaboration (SAT-07) | planned |
| S4 | The company home: Admin › Sites, owned by the organization, the entry in the workspace's frame, landing after sign-in (SAT-13) | done: `apps/api/src/company-home.test.ts` over HTTP and MCP on both databases, `tests/company-home.spec.ts` in the browser; what is left is under "Open" in the [design](DESIGN.md#open) |
| Later | Grants on a binding (SAT-09), anonymous sites, snapshots, builds | planned |
| G8 | A site's languages, routing and direction; visitors negotiated within them; bindings in typed values (GAT-29) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Generated code is untrusted and holds no credentials
- Data is read as the visitor, never as the author
- Editing a site and editing its data are different permissions
- Private bound data is never written into a release

## The company home

An administrator opens Admin › Apps › Sites, finds a Site by name, whoever made it, and designates it. Drive hands the Site to a shared drive: the one the company home already uses, one the administrator names, or a new one they manage. The person who made it keeps nothing on it until the administrator gives it, as a publisher or as a member of the shared drive. The same page sets the name, the logo (a PNG, JPEG, WebP or GIF, of at most 256 KB unless the organization sets another) and the header's colors, the navigation, the audience and the publishers, and under them Sites' settings, where "Start on the company home" is the landing and "Largest company home logo" the logo's limit. None of it needs a release: a release is for the page itself, which a publisher publishes from the Sites editor or with `sites.release.publish`.

People open it from the launcher, at `<WORKSPACE_URL>/company`, or by signing in without naming a page. A page of the Site reads the header's colors and logo as `--ow-home-primary`, `--ow-home-surface` and `--ow-home-logo`, and as `home` in `window.workspace.info()`. An organization has one company home: designating another Site keeps the name, logo, colors, navigation, audience, publishers and address. A company home whose Site is in Trash is not offered to anyone, and Admin says which Site to restore or replace.

## Operating static sites

Set `WORKSPACE_SITES_ORIGIN` to a dedicated hostname served by the API and `WORKSPACE_URL` to the address of the workspace. Keep the workspace session cookie host-only. On a single local machine, `http://127.0.0.1:3010` and `http://localhost:3010` can address the same process. A deployment without a content hostname supports drafts.

An editor creates a Site or opens it from Drive. Draft versions include HTML, CSS, JavaScript and local assets. The preview runs in an opaque sandbox. A page can read its own display metadata with `window.workspace.info()`. The bridge verifies the current visitor against the Site and release on each request. Published viewers see the released version. The Share dialog manages draft editors separately from published viewers and publishers.

From a folder with an `index.html`, run `pnpm cli sites push . --site <id> --base <version>`. Later pushes use the version recorded in the folder and report conflicts if the draft has changed. `pnpm cli sites publish .` requires publishing permission and the organization's `sites.programsPublish` setting. A binding proposal can be recorded and reviewed; applying sheet bindings is scheduled for S2.

The editor’s Images button selects a picture from Drive. A program can supply a media file as `{"path":"images/logo.png","driveFile":"<Drive file ID>"}`. Publishing checks the source file’s export and sharing permissions against the Site’s audience. Each release keeps the media revision it published. Publishing again takes the current Drive bytes and restoring an earlier release restores its media.

The CLI uploads pictures, audio and video from the local folder to Drive and remembers its uploads in the folder’s Site record. For a larger draft, it also uploads a UTF-8 newline-delimited JSON manifest containing one file descriptor per line. Use `sites push . --upload` to request that transport explicitly. The CLI trashes its temporary manifest after submitting. Other programs can send `site`, `baseVersion` and the manifest’s Drive ID in `upload` to `sites.draft.update`.
