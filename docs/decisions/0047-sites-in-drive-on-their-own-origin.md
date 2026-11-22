# 0047 A Site is a Drive file served from an origin of its own, bound to sheets through a provider the office module offers

Date: 2026-11-22. Status: accepted for S1 to S4; open to the owner's change.

## Context

The supplement and [design/sites.md](../design/sites.md) settle what Sites must do and leave four things to the work package: where a Site lives among the workspace's resources, how its pages reach the browser apart from the workspace, where the binding to a sheet runs, and how a company home comes to belong to the organization. Each had alternatives. The choices of detail are under "Open" in [modules/sites/DESIGN.md](../../modules/sites/DESIGN.md).

## Decision

1. **A Site is a Drive file of kind `site`, with its published site a resource of its own.** The design proposed it (DRV-05). The alternative, a resource type that only Sites knows, would have needed its own listing, sharing, trash, team Drives and Admin › Files. Drive gives all of these to the draft; the published site is `sites.site`, whose viewers see it and whose editors publish, and whose roles follow the draft's: its managers manage, its editors see it and publish where the Site lets them, as Google Sites' "Editors can publish". The Share dialog shows the draft's editors apart from the published site's viewers and publishers.
2. **Pages come from a host of their own, with a ticket in the path, and reach data through the workspace's page.** The deployment points `WORKSPACE_SITES_ORIGIN` at the same server, which answers that host with Sites' pages alone. The alternatives were a second listening port (another thing to expose and proxy) or a sandboxed opaque origin on the workspace's host (whose cookies and same-site rules would still be in play). A frame's address carries a signed ticket naming the visitor and the release; the server asks authorization again at every request, so no cookie is needed on that host and access taken away ends at the next request. The bridge is `postMessage` between the frame and the workspace's page, which checks the frame, its origin, its Site and the action, and asks the server as the visitor; the server checks again.
3. **The binding runs where the sheets are.** Sites may not use Univer, and one module may not reach another, so the contract is in `platform/server-core` (`BindingProvider`) and the office module answers it, as a module of its own (`bindings`) beside the document tools, with the headless Univer and collaboration it already has. A range picked by its cells is kept as a named range of the workbook, which Univer moves with inserted rows and columns, verified on 1.5.2.
4. **A company home is moved into a team Drive through Drive's own capabilities.** Designating runs `drive.admin.file.transfer` (when the Site is a person's) and `drive.file.update` as the administrator, through the capability pipeline, so the move is checked and audited as Drive's. The alternative, an owner of the organization's own on the Site's resource, would have left the Drive file a person's.

## Consequences

- A Site appears in Drive, in Admin › Files and in team Drives like any file; deleting it for good there removes its source.
- A deployment sets one more host and points it at the server ([installation](../guides/installation.md#sites)). Every Site shares that origin: a Site's own browser storage is shared with the other Sites a person opens; a host per Site is the step after.
- The office module carries `bindings.ts` for Sites; a second kind of data source answers the same contract.
- The binding in the browser, joined to collaboration (S3), needs the same arrangement on the page: the office client offering a sheet engine through client-core. Until it does, a list's live values, changes in place and trying values go through the server's provider (`update` and `trial` of `BindingProvider`).
