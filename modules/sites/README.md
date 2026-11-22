# Sites

Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | S1, S2, S3, S4, G8, in the [roadmap](../../docs/roadmap.md) |
| Requirements | SITE-01 to SITE-14, GLB-053; scenarios SAT-06 to SAT-18 ([the supplement](../../docs/requirements-copilot-sites.md)) |
| Read first | [Sites](../../docs/design/sites.md), [Decision 0005](../../docs/decisions/0005-public-releases-only.md), [Google Sites, measured](../../docs/ui/sites.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/drive`; `modules/office` only for bound sites |
| Today | S1, S2 and S4 are built, and S3 in part: a list shows a sheet's changes as they are saved, changes a record in place as the visitor and tries values without saving, all through the headless engine on the server; the engine in the visitor's browser is not built. `contracts/` holds the models, addresses, the bridge's protocol and the context description for Copilot. `server/`: a Site is a Drive file of kind `site` with its source here, versions of the draft, releases, proposals, bindings and the company home, kept in both databases (steps 80 to 82); pages are served from `WORKSPACE_SITES_ORIGIN` with a ticket checked again at every request; 33 capabilities over HTTP, MCP, the command line and flows. `client/`: the Sites home, the editor (Insert, Pages, Themes, Share, Publish, Version history, Proposals, binding to sheets), the preview with device sizes, the published site, `/company` and Admin › Apps › Sites. The binding provider for spreadsheets is `modules/office/server/bindings.ts`. Tested in `apps/api/src/sites*.test.ts`, `apps/cli/src/cli.test.ts` and `tests/sites.spec.ts`. |

## Owns

- `SiteProject`, `SiteRelease`, `DataBinding`, the company home
- The separate origin, the restricted frame and the bridge
- The binding contract; Univer's sheets are its first provider, which lives in `modules/office`

## Offers to others

- `sites.project.*`, `sites.draft.update` (the supplement's `sites.project.updateFiles`: capability ids are lower case) and `versions`, `sites.file.read`, `sites.proposal.*`, `sites.preview.create`, `sites.release.publish`, `restore` and `list`, `sites.access.*`, `sites.source.describe`, `sites.binding.*`
- `sites.home.get`; `sites.home.designate`, `update` and `candidates`, administrative
- Events: `sites.project.created`, `updated`, `sites.release.published`, `restored`, `sites.proposal.created`, `decided`, `sites.binding.changed`, `sites.home.changed`
- Settings: `sites.origin` (`WORKSPACE_SITES_ORIGIN`), `sites.draftMegabytes`, `sites.draftFiles`, `sites.programsPublish`, `sites.home.landing`
- Admin › Apps › Sites; the command line's `sites push` and `sites publish`; `describeSiteSurface` for Copilot's context

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| S1 | Projects, drafts, previews, releases, static files, the bridge; drafts from programs, proposals, publishing and restoring (SAT-06, SAT-12, SAT-14, SAT-18) | done |
| S2 | Binding on the server: stable references; seeing, writing and downloading the bound range as the visitor; the list and the form (SAT-08, SAT-10, SAT-11, SAT-15 to SAT-17) | done |
| S3 | Binding in the browser, joined to collaboration (SAT-07) | in progress: live lists, changes in place and trying values are done through the server; the engine in the browser waits for the office client |
| S4 | The company home: Admin › Sites, owned by the organization, the entry in the workspace's frame, landing after sign-in (SAT-13) | done |
| Later | Grants on a binding (SAT-09), anonymous sites, snapshots, builds | planned |
| G8 | A site's languages, routing and direction; visitors negotiated within them; bindings in typed values (GAT-29) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Generated code is untrusted and holds no credentials
- Data is read as the visitor, never as the author
- Editing a site and editing its data are different permissions
- Private bound data is never written into a release
