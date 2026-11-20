# Sites

Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | S1, S2, S3, G8, in the [roadmap](../../docs/roadmap.md) |
| Requirements | SITE-01 to SITE-11, GLB-053 |
| Read first | [Sites](../../docs/design/sites.md), [Decision 0005](../../docs/decisions/0005-public-releases-only.md), [Google Sites, measured](../../docs/ui/sites.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/drive`; `modules/office` only for bound sites |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- `SiteProject`, `SiteRelease`, `DataBinding`
- The separate origin, the restricted frame and the bridge
- The binding contract; Univer's sheets are its first provider, which lives in `modules/office`

## Offers to others

- `sites.project.*`, `sites.preview.create`, `sites.release.publish`, `sites.binding.*`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| S1 | Projects, drafts, previews, releases, static files, the bridge (SAT-06, SAT-12) | planned |
| S2 | Binding on the server: stable references; seeing, writing and downloading the bound range as the visitor (SAT-08, SAT-10, SAT-11) | planned |
| S3 | Binding in the browser, joined to collaboration (SAT-07) | planned |
| Later | Grants on a binding (SAT-09), anonymous sites, snapshots, builds | planned |
| G8 | A site's languages, routing and direction; visitors negotiated within them; bindings in typed values (GAT-29) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Generated code is untrusted and holds no credentials
- Data is read as the visitor, never as the author
- Editing a site and editing its data are different permissions
- Private bound data is never written into a release
