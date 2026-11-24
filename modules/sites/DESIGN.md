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

interface DataBinding {
  id: string; source: ResourceRef; sheet: { id: string };   // by id: renaming the worksheet changes nothing
  target: { name: { id: string } } | { table: { id: string } };   // a range picked as A5:C20 is kept as a named range, never as an address
  direction: "read" | "readwrite"; allow: { download: boolean };
  fields: { header: string; type: "text" | "number" | "date" | "boolean" | "choice"; visible: boolean; writable: boolean; required: boolean;
            filledBy?: "submitter" | "time" }[];
  operations: ("list" | "append")[];                                            // the first release
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `site_projects`, `site_files` (project, path, blob, version)
- `site_releases`
- `site_bindings`
- `site_proposals` (project, kind, content, who proposed, through which app, state)
- `site_home` (organization, site, the shared drive, name, logo, theme, navigation, a version), migration 85. The logo's bytes are in `site_blobs` by their hash. The landing is the setting `sites.home.landing`; the audience and the publishers are grants on `sites.site`

## How it works

- A page is served from a separate origin without credentials. Its bridge calls `sites.binding.query`, `mutate` and `export`, and each call checks the visitor, the site, the source and the range.
- First on the server through the office module's `BindingProvider`; later also in the browser, joined to collaboration.

## The company home (S4)

- **One row, changed from a version.** `site_home` holds an organization's company home. `sites.home.update` and `sites.home.navigation.set` name the version they read and are refused when it moved.
- **The organization as owner.** `sites.home.designate` runs Drive's own capabilities through the catalog's pipeline, as the administrator: `drive.drive.create` when the company home has no shared drive yet, `drive.admin.file.transfer` and `drive.admin.access.revoke` when someone else owns the Site, then `drive.file.update` to move it. Drive's rules decide, each step is in the audit log, and the sites module touches no table of Drive's. The steps are not one transaction: a designation that stops midway leaves the Site with the administrator, and designating again finishes it.
- **Audience and publishers** are the direct grants on the Site's published site: viewers are the audience, editors the publishers. Admin sets each as a whole list through `authorization.administerGrant` and `administerRevoke`, which need no role on the Site. A publisher is not listed in the audience and sees the company home all the same. Designating another Site copies both lists to it.
- **What the workspace draws.** `sites.home.get` answers the name, the logo as a `data:` address, the colors, and the navigation with the items that point to a resource the caller cannot read left out (`access.navigation`). The page `#/company` is an app of the sites client, `company`, which draws client-core's product bar with the organization's brand and navigation and the Site's frame under it. The bar's background must carry the workspace's text (a contrast of 4.5 to 1), since the launcher and the account stay in it.
- **What the page is handed.** The frame's information carries `home` for the company home's Site; the bridge sets `--ow-home-primary`, `--ow-home-surface` and `--ow-home-logo`.
- **Landing.** The `company` app says where a person starts (`AppManifest.landing`): `#/company` when they are in the audience, a release is published and `sites.home.landing` is on. It and the launcher ask `sites.home.check`, which answers for everyone and never refuses: a refusal is recorded in the audit log, and the launcher asks each time it opens. client-core asks when the page loads at the workspace's address without a page named, which is where signing in brings someone who asked for nothing.
- **The audit.** Designating, the look, the navigation, the audience and the publishers are five commands, so the pipeline's record says who changed which. A publish or a restore of the company home's Site adds a record `sites.home.publish` or `sites.home.restore` with the Site as its resource, beside the pipeline's own.

## Interface

The list of sites and the publish dialog follow Google Sites. The pages themselves are whatever the agent writes.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Whether a page's declarations use the same names as the reference's Pages; the domains for previews and releases
- Media kept in Drive and served as part of a release ([design](../../docs/design/sites.md#8-order-of-work))
- The company home (S4), built as said above and not settled by the documents:
  - Whether the person who made the Site keeps anything when it is designated. Built: nothing, until an administrator names them a publisher or adds them to the shared drive (SITE-12's "keeps only the access an administrator gives")
  - Whether an organization can take its company home away again. Built: no; a Site in Trash leaves the organization without one until another is designated
  - Whether someone who opens the workspace's address with a session they already have lands on the company home, as someone who has just signed in does. Built: both do, whenever no page is named; an address that names a page, `#/` included, is left alone
  - The audience when a company home is first designated. Built: nobody but the grants the Site already had; the administrator chooses
  - The logo's largest size: 256 KB unless the organization sets another (`sites.home.logoKilobytes`). Google publishes no limit for a Sites logo, so the default is the module's own number. Its kinds are PNG, JPEG, WebP and GIF; SVG is left out, since it can carry script
  - Whether the audit should say which of the name, the logo and the colors changed: they are one command, `sites.home.update`, and the event `sites.home.updated` names the fields
  - Admin › Files finds the Site and manages its access as any file's; nothing there says that a file is the company home
