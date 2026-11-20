# Sites: pages an agent builds, bound to sheets

Status: design, written on 2026-11-20. Nothing of it is built.

This places the Sites module of the [supplement](../requirements-copilot-sites.zh-CN.md) on the platform. It answers SITE-01 to SITE-11 and the scenarios SAT-06 to SAT-12. Its permissions follow [permissions.md](permissions.md).

## 1. What a site is

| Thing | Is |
| --- | --- |
| `SiteProject` | The source: HTML, CSS, JavaScript, assets, routes, and the draft being worked on |
| `SiteRelease` | A published version: the exact source, assets and binding configuration, its address and how it is published |
| `DataBinding` | A declared connection between elements of a page and data in a sheet |

A site is made and changed through public capabilities (`sites.project.create`, `sites.project.updateFiles`, `sites.preview.create`, `sites.release.publish`), by a person, by Copilot or by an outside agent; nothing has to go through Copilot's interface (SUP-02). A project appears in Drive as a resource type of its own with the Sites editor as its opener, while its files stay in the module's own storage (DRV-05). This last point is a proposal.

Draft, preview and release are three states with three permissions (SITE-02). An agent writes to the draft. A preview is access-controlled like the site. Publishing, changing who can see the site and changing permissions are separate, authorized actions. None of it needs Worktree.

## 2. Where generated code runs

A site's code is written by an agent and is treated as untrusted (SITE-10).

- It is served from an origin separate from the workspace's own, set by the deployment, in a restricted frame. An `iframe` alone is not counted as isolation.
- It holds no credentials: no model key, no token of its author, no token of the workspace.
- It reaches data only through a narrow bridge, which checks the calling origin, the site, the release, the visitor and the action on every call (SAT-12).
- Opening a private site means signing in first.

**The first version serves static files and builds nothing.** A build step runs code and configuration an agent wrote, on the server, which needs the same isolated runtime that Workspace Script waits for ([automation.md, section 5](automation.md#5-workspace-script)). Until it exists, a site is the files as written, and the supported range is stated (SITE-01). A proposal.

## 3. Binding to a sheet

A site needs no binding and then needs no Office module (SITE-03, SAT-06). With a binding, a page shows a sheet's data, changes it where the visitor may, and offers downloads where allowed.

**The reference.** The supplement builds on "Univer's existing two-way binding". That is the Pages feature of the univer-workspace product, read in the owner's `workspace-dev` checkout on 2026-11-20. How it works there:

- A page is an HTML file kept with the other files. Its elements declare what they are bound to: a cell to show, a cell that an input edits in both directions, a cell or a range a chart subscribes to. Scripts write through a small binding object and flush. A cell is addressed by document, sheet and position.
- The page runs in a sandboxed frame with an opaque origin and no credentials. Around it sits a host that loads, for each source document, an **engine in the visitor's browser**: a workbook with the formula engine, joined to the collaboration service. A change on the page is a change in that workbook and goes out through collaboration; a change by anyone else arrives the same way; formulas are computed in the sheet and never rewritten in the page.
- The host authorizes each source document for the visitor before loading it. A visitor who may not edit stays live and read-only; a write is refused with the reason. Where the host allows it, such a visitor can still try values: the engine then leaves collaboration and the changes stay in the browser, unsaved and said to be so.
- Before a page is left, pending drafts and writes are committed and confirmed. An inspection view shows which cells each element is bound to. A validator checks a page's bindings before it is published.

The parts that do this are a pre-release on Univer's insider registry, and this project uses only public releases ([decision 0005](../decisions/0005-public-releases-only.md)). So the binding is **built here on Univer's public API**, and the reference is followed for its design.

**Two ways to serve bound data.** The reference loads the whole source document into the visitor's browser. That is right for a visitor who may read the source. It cannot serve a visitor who may see only a range (SITE-08), and it cannot keep a download to the bound fields (SITE-09), because the browser already holds everything. So there are two paths behind one contract:

| Path | For | How | Needs |
| --- | --- | --- | --- |
| On the server | Every visitor; the only path for a visitor who has a grant on the binding and not on the source | The bridge calls `sites.binding.query`, `mutate` and `export`. The server works on the sheet with the headless Univer it already has, checks the visitor, the site, the source and the range on every call, and answers with the bound cells and nothing else | Authorization (W5). Reading and downloading work on what exists today; a write goes the way the document tools write until collaboration is there |
| In the browser | A visitor who may read the whole source | The reference's way: an engine in the browser joined to collaboration, so values and formulas update as they change, and a visitor can try values without saving | The collaboration write path (W8) |

The server path comes first: it enforces the range, it uses only packages that are installed, and it is what the supplement's capabilities describe. The browser path is added for liveness. SITE-05 in full, with writes through collaboration and no echo, holds once W8 is there.

**A stable contract on top** (SITE-04). Univer addresses a cell as unit, sheet and position. The supplement forbids keeping only positions that drift when rows are inserted or sorted. So a `DataBinding` stores what stays: the source document and sheet, a named range, a table column or a record set, the field mapping, the direction, the actions allowed. It is resolved to positions when a page is served, and marked broken, with a way to repair it, when it cannot be resolved. Which of these Univer's public API can follow through edits is to be verified.

Writes carry an operation id, concurrent writes have a stated outcome, and a change that came from the page is not sent back to it (SAT-07). Not saved, saved and synced are different states. Univer is the first binding provider behind a general binding contract; the sheet engine is not imported into the core.

## 4. Permissions

Sites and bindings register their resource types and actions with the authorization service and have no accounts or sharing of their own (SITE-06). The three layers of [permissions.md](permissions.md) apply: grants, settings, policy.

| To | A person needs |
| --- | --- |
| See a site | To read the site |
| Change its pages or source | To edit the site |
| Change what it is bound to | To edit the site, and on the new source the right to read it, or to edit it for a binding that writes |
| Publish, or change who sees it | The site's publishing and sharing actions |
| See bound data | To read the site **and** to read the source, within policy and within the binding's range |
| Change bound data | To edit the source. Editing the site does not give it, and editing the sheet gives nothing on the site (SAT-08) |
| Download bound data | The source's setting for taking a copy, and the binding allowing it |

- **Data is read as the visitor** (SITE-07), never with the author's or the agent's access. The page, the bridge, caches and previews use the same rule. Private bound data is never written into the HTML, scripts or assets of a release.
- **Sharing a site does not share its sheet.** A visitor without access to the source sees the page and not the data (SAT-09). To show data to such a visitor, someone who may share the source gives a grant on the binding itself: who, which range, until when, whether writing or downloading is allowed (SITE-08). The binding is a resource of its own for this, and the grant can never exceed the source or the policy. This comes after the first version; until then the answer is a refusal that says what to set up.
- **Downloading is checked on its own** (SITE-09): at the export, not at the button; only the bound range and fields, never the workbook; again when an export made in the background is collected (SAT-10). Copying bound data into a static page or a downloadable project is an export and checked as one.
- **Anonymous sites** follow the organization's policy on links for anyone, which is off by default.
- **Administrators** manage a site's settings and access from Admin as they do a document's, without seeing its content.

## 5. Versions and withdrawal

A release fixes the source, the assets and the binding configuration, and by default still shows live data under the permissions of the moment; fixed data is a snapshot mode that says so (SITE-11). Rolling a site back does not roll back the sheet's data and does not bring back a grant that was withdrawn. When sharing, the source's permissions or a module's state change, sessions, caches and download addresses end within the bounds the platform states, and a binding that is switched off leaves no public copy of the data behind (SAT-11).

## 6. Order of work

| Step | Delivers | Needs | Passes |
| --- | --- | --- | --- |
| S1 | Projects, drafts, previews on the separate origin, releases; static sites without binding; the bridge | W5, W6 | SAT-06, SAT-12 |
| S2 | Binding on the server: the `DataBinding` contract with stable references; seeing, writing and downloading the bound range as the visitor; the validator | S1 | SAT-08, SAT-10, SAT-11 |
| S3 | Binding in the browser: an engine joined to collaboration, live values and formulas, trying values without saving, the inspection view | S2, W8 | SAT-07 |
| Later | Grants on a binding for visitors without access to the source; anonymous sites; data snapshots; builds, once an isolated runtime exists | | SAT-09 |

Open: whether the declarations in a page use the same names as the reference's, so that pages carry over; the domains for previews and published sites; which files and frameworks the first version states as supported.
