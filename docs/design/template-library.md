# Template library

The owner approved all eight sets on 2026-12-18. The shipped design and its review criteria are recorded here. Extends [DOCM-001 to DOCM-004](../requirements-business-plus.md), [SITE-03 to SITE-06](../requirements-copilot-sites.md) and [configuration](../architecture.md). See also [Sites](sites.md).

## Starting point

[Office](../../modules/office/server/templates.ts) publishes organization templates for Docs, Smart Docs, Sheets and Slides. The [Office start pages](../../modules/office/client/templates.ts) and [Sites starters](../../modules/sites/server/templates.ts) also have built-in examples. The original separate lists did not provide a managed library across all eight products. Keep the existing creation checks, organization content and supported editor features.

## Collection and approval

1. Start with Sites. Seek about 100 distinct strong candidates per product, expanding the search until there are at least 20 excellent, usable designs in each. Deduplicate mirrors, recolors and variations on a layout. A page of search hits, an inaccessible preview and a broken screenshot count as zero.
2. Capture and inspect real previews. Keep a review record outside the repository for each candidate with an ID, product, use case, creator or publisher, direct URL, capture date, screenshot, rights status, score and rationale. Distinguish screenshots of live sites, captures of publisher previews and renders of our work. Keep rejected candidates and the reason for rejection. Do not infer working features from a cover.
3. Score each design out of 100. Give up to 30 for composition and hierarchy, 20 for type and legibility, 20 for imagery, color and craft, 15 for suitability across teams, and 15 for how well it can work in the target product. Record deductions. Break ties by the visual subtotal, then by distinct utility. Never lower quality or pad the selection to reach a quota.
4. Present the highest-rated set for each product in a visual gallery. Include side-by-side previews, a larger view, sources, scores, strengths and risks. Obtain owner confirmation of references before adopting designs. Record approvals and replacements by ID. Approval of a reference grants no asset rights.
5. Create original editable designs with original, generated or cleared images. Document provenance and redistribution rights for every shipped asset, including fonts. Exclude third-party preview images, remote tracking, personal data and unlicensed template files. Keep research material separate from shipped files. Re-score the actual rendered result beside its reference before making it a default.

## Acceptance by product

At least 160 distinct default templates must be usable from the appropriate start pages. Each row has its own minimum of 20. Blank starts are separate. The examples below describe coverage, not an approved list.

| Product | Required evidence for a created copy |
| --- | --- |
| Sites | Two different live Sheets dashboards, a public company site, a personal homepage and a company intranet among the defaults. Check navigation, responsive layouts, local images, editing, isolated preview and publishing. |
| Sheets | Change example inputs in budgets, forecasts, trackers and reports. Verify formulas, number formats, charts, empty states and print areas where supported. |
| Docs | Edit and paginate briefs, letters, résumés and reports. Check styles, tables, long text, images and export. |
| Smart Docs | Edit structured handbooks, plans and meeting records. Follow the outline, update action items and verify blocks survive reopening. |
| Slides | Check complete decks, including title, narrative, evidence and closing slides. Replace text and pictures, present and export. |
| Bases (smart tables) | Exercise typed fields, sample records, views and filters for pipelines, inventories and other workflows. Copies have independent records. |
| Boards | Move and edit objects in diagrams, mapping exercises and workshops. Check connections, grouping, fit and zoom. |
| PDF | Open complete, print-ready documents with selectable text and intact assets. Check all pages, zoom, print and download. Advertise form filling only when supported. |

### Dashboard checks

Create two original dashboards with different tasks, chart types and source schemas. For example, compare commercial performance over time and track operational capacity by team. Offer a fresh sample workbook or let the creator map a readable Sheet. Explain required fields, units, aggregation and date handling. Persist the real binding through Sites. Do not copy a publisher's credentials, access grants or private source IDs.

For each dashboard, edit a cell, add a row and reopen the published site. Verify totals, charts, labels and filters against the source. Test zero, missing and invalid values, reordered fields, large ranges, revoked access, missing provider and deleted source. Show unavailable or repair states without stale private values. Check access independently for site and sheet, including a viewer with only site access. No sample value may masquerade as live data.

## Maintaining the library

| Scope | Who may maintain it | Who can browse published entries |
| --- | --- | --- |
| Deployment | Deployment administrator | Eligible users across the deployment |
| Organization | Administrator of that organization | Eligible members of that organization |
| Department | Administrator delegated for that department | Eligible members of that department |

- Allow each administrator to create, rename, order and retire template types within their scope. A custom type groups templates and identifies a supported target editor. Adding a type cannot install code or create a new executable format. Keep scope and stable ID separate from display name. Show source scope for same-name entries. Prevent orphaned templates when retiring a type.
- In Admin, upload a supported file and images or choose a readable, unprotected source. Validate kind, size, structure, embedded resources and rights before preview. Reject unsafe paths, invalid content and active content outside the Sites isolation model. Discard failed uploads without publishing partial content.
- Preview as a member, edit metadata and content, publish a version, replace, archive, restore or remove it. Detect concurrent edits. Track actor, scope, type, revision and result. Changes affect future copies. Preserve created files and their permissions. Keep original built-ins recoverable.
- Browse, search and filter permitted published templates by product, type and scope. Preview before creating a fresh copy in an authorized location. Resolve current membership and creation policy on the server for every operation, including by ID, preview and asset reads. Never leak other tenants' thumbnails, search hits, counts or source data.
- Use the existing capability pipeline, contracts, storage and audit events. Keep each editor responsible for its content. Reuse Office's gallery and Sites' binding provider. Maintain parity for supported program channels and document administration exclusions. Localize the interface in English and Chinese.
- Ship a single English edition of each of the 160 new starters. Switching workspace language must keep gallery names, descriptions, covers, starter content, generated sample sheets and dashboard labels in English. Continue to localize editor controls and administration. Keep existing templates and uploaded material in their original language or supported locales.

## Home pages and maintenance

- Start with one horizontal row of templates, including Blank. Keep recent files immediately below it. Opening the gallery enables wrapping, search and preview. Changing products collapses the gallery. Preserve the existing hidden preference and the phone's create menu.
- The library uses each editor's page, workbook or slide frame. Preserve the renderer's crop, sheet margins, full-canvas fit and background handling. Keep the original built-in artwork. Load shared covers only near the visible area.
- Admin opens on a paginated list of built-in and shared entries. Search by title, type or source and filter by editor, origin or removal status. Use the scope selector for built-in removal and restoration. A removal at any applicable level keeps the entry out of the member gallery. The action changes discoverability only. Editing, archiving, restoring and deleting a shared entry require permission for its actual audience and the current version.
- In Admin › Apps › Files & documents, show Template library and Document branding as separate pages. Preserve `#/admin/p/office.document-management` for the library. Route branding directly to `#/admin/p/office.document-branding`. A library-only grant does not permit opening the branding page.
- Template categories groups uploads by editor and audience. The API calls a managed category a template type. For example, a Finance administrator can group monthly reports for Sheets and share them only with Finance. Upload one or more files for the selected editor. Convert and publish each separately in order. A failed file stays visible for retry, and successful siblings are skipped on retry. A Sites bundle includes `index.html` and its assets. A batch of standalone HTML files uses distinct filenames without `index.html`.
- On publication and replacement, enqueue a durable cover job for the owning workspace, template ID and version. The `template-covers` queue runs one render at a time per worker. The worker reads the frozen snapshot and uses the existing cover service. Sites supplies a static page without scripts or bindings. Do not create a Drive file for a preview.
- Configure `WORKSPACE_COVERS_URL` and run a worker with access to the same blob storage as the API. An unconfigured installation shows a miniature and a status in Admin. A transient rendering failure follows the task retry policy. Missing covers for older entries can be queued when read. A finished job whose image has disappeared permits one deduplicated repair attempt per version. Recheck scope and version on every read, including for removed members and retired types. Superseded results cannot replace newer covers. Deletion removes derived images while leaving existing copies intact.

## Release checks

- Test through project factories and dependency injection. Cover cross-organization and sibling department denial, removal of membership, demotion, unpublished content, forged scope, concurrent changes and deletion while in use. Exercise both supported databases and storage providers.
- Exercise browser creation, editing and reopening in every product. Inspect desktop and narrow layouts, keyboard focus, contrast, translated labels, realistic long content, missing images and empty results. Load previews on demand. Check gallery response, first script budget and repeated creation with the full collection.
- Keep the approval log, screenshots, source ledger, visual comparisons, test results and coverage counts with the acceptance evidence. Reconcile every approved ID with a working default. Run the repository verification suite before handover.

## Decisions

On 2026-12-18 the owner approved the 20 Sites reference directions. First priority goes to audience growth (S341), monthly revenue (S340), an architecture practice (S064), a photography portfolio (S031) and a team home (S026). The other approved directions are S029, S038, S043, S047, S058, S069, S071, S076, S086, S087, S089, S098, S101, S111 and S113. The reference IDs point to the review ledger kept with the acceptance evidence.

The owner approved the other seven sets of 20 directions on the same day. The review covered 1,790 publisher previews and public PDF samples including similar layouts. Of those, 249 received individual scores after the visual first pass. Slides finalists have four interior previews each. The PDF selection includes 14 rendered documents and six print design previews. These approvals cover the design directions. The implementation review separately scores the rendered templates on the same five criteria.

- Sheets — G225, G226, G031, G068, G125, G199, G206, G213, G027, G052, G071, G094, G126, G211, G023, G157, G012, G198, G166 and G034.
- Docs — W033, W140, W043, W158, W066, W116, W048, W054, W089, W151, W040, W046, W061, W020, W077, W084, W050, W107, W006 and W039.
- Smart Docs — N039, N136, N035, N156, N003, N064, N152, N098, N127, N131, N107, N173, N124, N008, N030, N005, N002, N022, N078 and N103.
- Slides — P103, P108, P152, P191, P205, P102, P104, P132, P175, P163, P190, P109, P115, P136, P039, P127, P158, P047, P145 and P083.
- Bases — A047, A026, A107, A153, A207, A227, A155, A185, A140, A142, A164, A201, A040, A072, A075, A225, A005, A043, A058 and A115.
- Boards — M011, M077, M129, M063, M107, M120, M166, M212, M027, M076, M201, M045, M064, M017, M180, M203, M069, M015, M086 and M222.
- PDF — D118, D122, D128, D116, D083, D121, D131, D151, D126, D133, D135, D147, D148, D005, D156, D031, D096, D153, D107 and D115.

## Implemented collection

The [Sites registry](../../modules/sites/client/manifest.tsx) and [Office registry](../../modules/office/client/templates.ts) list exactly 20 built-ins per product, plus a separate blank start. Product homes and Admin read these same lists. The immutable starters and the editable admin library are separate. Open the template gallery on a product home to search, preview and create an independent copy. Use the shared tab to narrow the selection by audience or type.

- In Audience growth or Revenue report, choose **Link a sheet**. Create an independent sample workbook or map four columns of an accessible range or table. The [shared schema](../../modules/sites/contracts/dashboard.ts) defines days, channels, visits and activations for growth, and months, channels, sales and refunds for revenue. Until a binding is created, the site labels its data as a sample. A live read uses the visitor's permission. The [browser checks](../../tests/sites-starters.spec.ts) cover edits after publication, added records, remapped columns, paging, invalid values and zero totals.
- The workbook examples use formulas, conditional formatting and chart references. Docs and Smart Docs have native paragraphs, tables, lists and images. Each of the 20 slide decks has five slides. Smart Tables use typed records and multiple views. Boards use editable elements and connections. The 20 PDFs have 35 pages in all. Their decorative layers are locked and their captions, body lines and pictures are separate. PDF diagrams display example values and do not recalculate.
- For visual review, the external ledger pairs each of the 160 approved IDs with the registry key, the rendered copy, the reference URL, the five scores and notes. It includes all slide and PDF pages. The research files and exported documents stay outside the application. [Office](../../modules/office/README.md) and [Sites](../../modules/sites/README.md) describe provenance. The 160 captures and 66 source images occupy 6,997,602 bytes of WebP files in the tree. The gallery loads covers lazily. Full images are used when creating a file.
- These templates are English in every locale. Workspace controls still follow the selected language. The 19 earlier Office examples and five earlier Sites examples are retired from the gallery in every locale. Existing Office files and the sample files still resolve their original IDs. Studio offers the current Sites collection when choosing a template. A saved flow keeps its earlier selection until the author changes it. Existing Sites integrations can continue to use their original template IDs. A publisher is responsible for the language and rights of uploaded material.

## Administration and storage

The shared gallery extends `office.template.org.*`. An existing untyped entry belongs to the organization and keeps its category. A typed entry links to a versioned `office.template.type.*` record. Its editor and destination are immutable. A rename takes effect on the next read and a retired type hides its contents until restored. Updates and removal of typed entries require the version the caller read. See the [administrator runbook](../../modules/office/skills/admin-document-management/SKILL.md).

- Deployment publication requires the current deployment administrator check. Shared entries stay in the originating workspace for storage and deletion. The member list omits the originating account and source file identifiers.
- Existing organization administrators and organization grants for template management maintain organization types. The new `office.library.manage` privilege delegates library administration without granting document branding.
- A delegated administrator may manage departments covered by active assignments, including descendants only where delegated. A published department entry is available to members directly assigned there through either primary or secondary membership. Administrative visibility alone does not grant use.
- Each request checks access anew. Home pages request only metadata. The use operation checks the current type, membership and file creation permissions before creating an independent file. Sites uses its own provider to start an unbound draft in the recipient's workspace.
- Admin accepts a copyable source, a self-contained Office snapshot from the installed SDK, or an upload converted with the target editor. Sites accepts text files including a home page. Existing Office picture limits and Sites path, size and isolation checks apply. The administrator confirms redistribution rights when publishing from the upload control.
