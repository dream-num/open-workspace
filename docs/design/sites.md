# Sites: pages an agent builds, bound to sheets

Status: design, written on 2026-11-20. Nothing of it is built.

This places the Sites module of the [supplement](../requirements-copilot-sites.md) on the platform. It answers SITE-01 to SITE-14 and the scenarios SAT-06 to SAT-18. Its permissions follow [permissions.md](permissions.md).

## 1. What a site is

| Thing | Is |
| --- | --- |
| `SiteProject` | The source: HTML, CSS, JavaScript, assets, routes, and the draft being worked on |
| `SiteRelease` | A published version: the exact source, assets and binding configuration, its address and how it is published |
| `DataBinding` | A declared connection between elements of a page and data in a sheet |

A site is made and changed through public capabilities (`sites.project.create`, `sites.draft.update`, `sites.preview.create`, `sites.release.publish`), by a person, by Copilot or by an outside agent; nothing has to go through Copilot's interface (SUP-02). A project appears in Drive as a resource type of its own with the Sites editor as its opener, while its files stay in the module's own storage (DRV-05). This last point is a proposal.

Draft, preview and release are three states with three permissions (SITE-02). An agent writes to the draft. A preview is access-controlled like the site. Publishing, changing who can see the site and changing permissions are separate, authorized actions. None of it needs Worktree.

## 2. Drafts from people and from programs

*SITE-13, SAT-14, SAT-18.*

Whoever makes a Site owns it. Its access has three parts, as Google Sites shows them in one Share dialog: who can edit the draft, who can publish, and who can see the published site. Editors do not publish unless the owner lets them, as Google Sites' "Editors can publish" does. Each is a grant on the Site's resource with its own actions, so the Share dialog of client-core shows the draft's editors apart from the published site's viewers.

A draft changes through one capability, whoever calls it: the Sites editor, Copilot, an outside agent over MCP, or the command line.

| Capability | Takes | Answers |
| --- | --- | --- |
| `sites.draft.update` | The Site, the version the change is based on, and either the whole set of files or the files to add, change and remove; the files inline up to the organization's setting `sites.draftLimit` (10 MB and 500 files by default), or an upload's id for more; pictures, video and audio as references to Drive files | The new draft version and a preview link; or `conflict` with the current version |
| `sites.preview.create` | The Site and a draft version | A preview link, signed in and for people who may edit the draft or publish |
| `sites.proposal.create`, `accept`, `reject` | Branding, navigation or a binding an agent suggests | A proposal kept with the draft; accepting it applies it as the person accepting, checked as if they made it |
| `sites.release.publish`, `restore` | A draft version, or an earlier release | The release now served at the Site's address |

The organization is the one the token is for; a Site of another organization is "not found". The command line adds `openworkspace sites push <folder> --site <id>`, which reads a folder, sends it based on the last version it saw and prints the version and the preview link, and `sites publish`; both are thin wrappers over the capabilities, as every command of `apps/cli` is.

**Programs publish only where the organization allows it.** The setting `sites.programsPublish` (organization, off by default) decides whether a publish or a restore may come from an app's grant, which is what a call over MCP or from the command line carries (decision 0023). Off, such a call is refused with the reason; on, it still needs the person's publishing permission, and the audit names the app and the person (AG-03). Calls from the page, under the person's own session, are not affected.

## 3. The company home

*SITE-12, SAT-13.*

An organization designates one Site as its company home in **Admin › Sites**, a page the Sites module contributes to Admin.

| Part | Where it is kept | What it does |
| --- | --- | --- |
| Which Site | `site_home` (organization, site) | Designating moves the Site into a team Drive of the organization (W15), so that it belongs to the organization and not to a person; its administrators manage it there and in Admin › Files (W13). The person who made it keeps what an administrator grants |
| Name, logo, theme, navigation | `site_home`, the logo as a blob | Drawn by the workspace, not by the HTML. Navigation items point to a page of the Site, a resource of the workspace or an outside address; one that points to a resource is resolved for each viewer and left out where they cannot open it |
| Audience | The grants to see the published site | All members, groups, named people; guests only by name. Set from Admin, shown in the Share dialog |
| Publishers | The grants to publish | People or groups that may publish and restore |
| Landing | `sites.home.landing` (organization, on by default) | After signing in, a person in the audience starts on the company home; off, they start where they did before, and the entry stays |

**The entry.** The company home has an address of the workspace's own, `/company`, and a place in the launcher. The page there is drawn by client-core's shell: the header with the logo and name, the navigation, the theme's colors, and below them a frame that shows the published release from the Sites origin (section 4), with its bridge as for any Site. The theme's colors and the logo's address reach the HTML as CSS custom properties through the bridge, so that a page can match without being rewritten. Designating another Site, publishing and restoring change what the frame shows, never the address.

`sites.home.designate` and `sites.home.update` are administrative capabilities (decision 0024): the organization's administrators only, offered over MCP only where the organization opened administration there. Each change, and every publish and restore of the company home, is recorded in the audit log with who did it.

Built with S4, as [the module's design](../../modules/sites/DESIGN.md#the-company-home-s4) says: the navigation, the audience and the publishers each have a command of their own beside `update` (`sites.home.navigation.set`, `audience.set`, `publishers.set`), so that the audit log tells them apart; the people in the audience read it with `sites.home.get`; and the logo reaches the workspace and the page as a `data:` address.

## 4. Where generated code runs

A site's code is written by an agent and is treated as untrusted (SITE-10).

- It is served from an origin separate from the workspace's own, set by the deployment, in a restricted frame. An `iframe` alone is not counted as isolation.
- It holds no credentials: no model key, no token of its author, no token of the workspace.
- It reaches data only through a narrow bridge, which checks the calling origin, the site, the release, the visitor and the action on every call (SAT-12).
- Opening a private site means signing in first.

**The first version serves static files and builds nothing.** A build step runs code and configuration an agent wrote, on the server, which needs the same isolated runtime that Workspace Script waits for ([automation.md, section 5](automation.md#5-workspace-script)). Until it exists, a site is the files as written, and the supported range is stated (SITE-01). A proposal.

## 5. Binding to a sheet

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
| On the server | Every visitor; the only path for a visitor who has a grant on the binding and not on the source | The bridge calls `sites.binding.query`, `mutate` and `export`. The server works on the sheet with the headless Univer it already has, checks the visitor, the site, the source and the range on every call, and answers with the bound cells and nothing else | Authorization (W5). Reading and downloading work on what exists today; a write is the visitor's own change through collaboration (W8) |
| In the browser | A visitor who may read the whole source | The reference's way: an engine in the browser joined to collaboration, so values and formulas update as they change, and a visitor can try values without saving | The collaboration write path (W8) |

The server path comes first: it enforces the range, it uses only packages that are installed, and it is what the supplement's capabilities describe. The browser path is added for liveness. Collaboration's write path (W8) is built, so writes from the server path go through it from the start, as the visitor's change.

**A stable contract on top** (SITE-04). Univer addresses a cell as unit, sheet and position. The supplement forbids keeping only positions that drift when rows are inserted or sorted. So a `DataBinding` stores what stays: the source document and sheet, a named range, a table column or a record set, the field mapping, the direction, the actions allowed. It is resolved to positions when a page is served, and marked broken, with a way to repair it, when it cannot be resolved. Which of these Univer's public API can follow through edits is to be verified.

Writes carry an operation id, concurrent writes have a stated outcome, and a change that came from the page is not sent back to it (SAT-07). Not saved, saved and synced are different states. Univer is the first binding provider behind a general binding contract; the sheet engine is not imported into the core.

**Scalar inputs and calculated outputs.** An explicitly approved cell binding identifies one workbook, a stable worksheet ID and a fixed coordinate. A generated page may use Univer's `data-univer-cell-model` and `data-univer-cell-text` references. The bridge resolves only a cell approved in the version being viewed. Disabled or read-only controls request read access, and unsupported controls create no proposal. The visitor's workbook permission and the binding's direction govern writes. The Office module checks the expected value and preserves formulas and rich text inside the workbook change. A workbook event triggers a fresh authorized read of the result.

**Picking by addresses, keeping by name.** A person, or an agent's proposal, may pick a range as `A5:C20`. The binding does not keep that address: inserting a row above it would move the data to `A6:C21` and leave the address pointing at the wrong rows. It makes a named range of the workbook for it, through the collaboration path as the person's change, and binds to the name; the worksheet, the named range and a table are kept by their ids, so renaming them changes nothing. That Univer's named ranges and tables follow inserted and deleted rows and columns is what SITE-04's verification checks first; a binding needs repair only when its named range, table or worksheet is deleted.

**The first components: a list and a form** (SITE-14, SAT-15, SAT-16). A binding names the workbook, the sheet and a table or a named range, and lists fields: each a column named by its header, so that inserting or moving columns keeps it, with a type (text, number, date, yes or no, a choice), whether it is visible, whether it is writable and whether it is required. Its operations are `list` and `append` in the first release.

- **The list** asks `sites.binding.query` with the visible fields, a page, a sort and filters on visible fields; the server reads the target as the visitor and answers only those fields. A field outside the binding is refused, not dropped.
- **The form** asks `sites.binding.mutate` with `append`, the values and a submission id the page made. The server checks the visitor's edit access to the workbook and the binding's `append`, the required fields, the types and that only writable fields are set; adds the fields the binding fills itself, who submitted (the visitor's name and address) and when (the server's time), refusing a value the page sent for them; and appends the record as the last row of the target through collaboration, as the visitor's own change, so that it appears for anyone with the workbook open and its history names the visitor. The answer comes after collaboration saved it. The submission id is the call's idempotency key, so a retry answers with the same record and adds nothing.
- **Repair.** The validator resolves every binding of a draft; the preview names those that cannot be resolved. Publishing a release with one asks to confirm, and visitors see that component as unavailable, never with old values (SITE-03).

## 6. Permissions

Sites and bindings register their resource types and actions with the authorization service and have no accounts or sharing of their own (SITE-06). The three layers of [permissions.md](permissions.md) apply: grants, settings, policy.

| To | A person needs |
| --- | --- |
| See the published site | To view the published site |
| Change its pages or source, and see its previews | To edit the draft |
| Change what it is bound to | To edit the site, and on the new source the right to read it, or to edit it for a binding that writes |
| Publish or restore a release | The site's publishing action; from a program, also the organization's `sites.programsPublish` |
| Change who edits, publishes or sees it | The site's sharing action |
| Designate and configure the company home | To be an administrator of the organization |
| See bound data | To read the site **and** to read the source, within policy and within the binding's range |
| Change bound data | To edit the source. Editing the site does not give it, and editing the sheet gives nothing on the site (SAT-08) |
| Download bound data | The source's setting for taking a copy, and the binding allowing it |

- **Data is read as the visitor** (SITE-07), never with the author's or the agent's access. The page, the bridge, caches and previews use the same rule. Private bound data is never written into the HTML, scripts or assets of a release.
- **Sharing a site does not share its sheet.** A visitor without access to the source sees the page and not the data (SAT-09). To show data to such a visitor, someone who may share the source gives a grant on the binding itself: who, which range, until when, whether writing or downloading is allowed (SITE-08). The binding is a resource of its own for this, and the grant can never exceed the source or the policy. This comes after the first version; until then the answer is a refusal that says what to set up.
- **Downloading is checked on its own** (SITE-09): at the export, not at the button; only the bound range and fields, never the workbook; again when an export made in the background is collected (SAT-10). Copying bound data into a static page or a downloadable project is an export and checked as one.
- **Anonymous sites** follow the organization's policy on links for anyone, which is off by default.
- **Administrators** manage a site's settings and access from Admin as they do a document's, without seeing its content.

## 7. Versions and withdrawal

A release fixes the source, the assets and the binding configuration, and by default still shows live data under the permissions of the moment; fixed data is a snapshot mode that says so (SITE-11). Rolling a site back does not roll back the sheet's data and does not bring back a grant that was withdrawn. When sharing, the source's permissions or a module's state change, sessions, caches and download addresses end within the bounds the platform states, and a binding that is switched off leaves no public copy of the data behind (SAT-11).

## 8. Order of work

| Step | Delivers | Needs | Passes |
| --- | --- | --- | --- |
| S1 | Projects, drafts, previews on the separate origin, releases; static sites without binding; the bridge; drafts from programs with versions and conflicts, proposals, the command line's `sites push` and `publish`; the draft's editors, publishers and viewers in the Share dialog; publishing and restoring, and `sites.programsPublish` | W5, W6, W9 | SAT-06, SAT-12, SAT-14 (its Copilot step with C1), SAT-18 steps 1 and 2 |
| S2 | Binding on the server: the `DataBinding` contract with stable references; seeing, writing and downloading the bound range as the visitor; the list and the form, with fields by header, their types and the fields the server fills; submissions once; the validator, and publishing that names bindings to repair | S1, W8 | SAT-08, SAT-10, SAT-11, SAT-15, SAT-16, SAT-17, SAT-18 step 3 |
| S3 | Binding in the browser: an engine joined to collaboration, live values and formulas, trying values without saving, the inspection view | S2, W8 | SAT-07, SAT-15 step 2 with the page open |
| S4 | The company home: Admin › Sites, the organization as owner, the entry drawn by the shell around the release, the theme passed to the page, the audience and publishers, landing after sign-in, the audit | S1, W13, W15 | SAT-13 |
| Later | Grants on a binding for visitors without access to the source; anonymous sites; data snapshots; builds, once an isolated runtime exists | | SAT-09 |

**Media in Drive.** A Site's pictures, video and audio are Drive files the Site refers to by id, uploaded by its editors or an agent like any file; the draft holds only the references. Publishing checks that the publisher may share each referenced file with the Site's viewers (the file's `share` and `take_out` within policy), and the release records each one's version and serves it from the Sites origin to anyone who may see the Site, as a part of the release. A file changed in Drive later shows in the next release, not the published one.

Open: whether the declarations in a page use the same names as the reference's, so that pages carry over; the domains for previews and published sites; which files and frameworks the first version states as supported.
