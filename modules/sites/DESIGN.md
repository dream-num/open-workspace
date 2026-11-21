# Sites: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/sites.md`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface SiteProject { ref: ResourceRef; draft: { files: SiteFile[]; version: string }; bindings: DataBinding[] }
interface SiteRelease { id: string; project: ResourceRef; version: string; address: string; mode: "live" | "snapshot"; restoredFrom?: string }

interface CompanyHome {
  site: ResourceRef; name: string; logo?: BlobRef; theme: { primary: string; surface?: string };
  navigation: { label: string; target: { page: string } | { resource: ResourceRef } | { url: string } }[];
  landing: boolean;                                                             // audience and publishers are grants on the site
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
- `site_home` (organization, site, name, logo, theme, navigation, landing)

## How it works

- A page is served from a separate origin without credentials. Its bridge calls `sites.binding.query`, `mutate` and `export`, and each call checks the visitor, the site, the source and the range.
- First on the server through the office module's `BindingProvider`; later also in the browser, joined to collaboration.

## Interface

The list of sites and the publish dialog follow Google Sites. The pages themselves are whatever the agent writes.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Whether a page's declarations use the same names as the reference's Pages; the domains for previews and releases
- Media kept in Drive and served as part of a release ([design](../../docs/design/sites.md#8-order-of-work))
