# Sites: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## S1: Sites without binding

Needs: W5, W6.

1. Projects, files, drafts; the separate origin and the frame; preview and release
2. The bridge with its checks
3. Drafts from programs: `sites.project.updateFiles` based on a version, with conflicts, previews and proposals; the command line's `sites push` and `publish`
4. The draft's editors, publishers and viewers in the Share dialog; publishing and restoring; `sites.programsPublish`
5. Insert pictures and videos from Drive. Review the audience and media revisions on publication; reject a stale review in the release transaction.

A publication subject to a workspace confirmation uses the same signed review. The personal Requests detail shows the selected version, release address, media revisions and audience. SQLite and PostgreSQL exercise draft changes, replacement media and wider audiences between the human decision and execution.

Needs also: W9 for the command line.

Proves: SAT-06, SAT-12, SAT-14 (its Copilot step once C1 is there), SAT-18 steps 1 and 2.

## S2: Binding on the server (done)

Needs: S1.

1. `DataBinding` with stable targets; query, mutate and export as the visitor. Done: `contracts/index.ts`, `server/bindings.ts`, through the office module's `office.range.*`
2. The list and the form: fields by header with types, the fields the server fills, appending through collaboration as the visitor, submissions once. Done: `sites.binding.query`, `mutate`, `export`; the page's components in `server/bridge.ts`
3. The validator, and publishing that names bindings to repair. Done: `sites.binding.validate`, `repair` in `sites.preview.create`, `confirmRepair` in `sites.release.publish`

Proves: SAT-08, SAT-10, SAT-11, SAT-15, SAT-16, SAT-17, SAT-18 step 3, in `apps/api/src/sites-bindings.test.ts` and `tests/sites-bindings.spec.ts`.

## S3: Binding in the browser (done, without an engine in the browser)

Needs: S2, W8.

1. An engine joined to collaboration; live values; trying values unsaved. It takes the place of two things S2 does by asking: the list read again after a submission, and the check every four seconds that the visitor may still see a binding (`BINDING_RECHECK_MS`). The contract, the capabilities and the page's declarations stay; `window.workspace.bindings` in `server/bridge.ts` is where a live source is put behind the same calls. Done: the workspace's page tells the frame of changes from the live channel (`client/SiteFrame.tsx`) and asks `binding.watch` for all its bindings at once; lists read again on a notice; `sites.binding.try` and `office.range.try` work a record out unsaved on the server's headless Univer; a record added takes the formulas its last record computes. Not built: an engine in the visitor's browser and the inspection view (DESIGN.md, Open)

Proves: SAT-07, and SAT-15 step 2 with the page open, in `apps/api/src/sites-live.test.ts` and `tests/sites-live.spec.ts`.

## S4: The company home

Needs: S1, W13, W15.

1. Admin › Sites: designate a Site, its name, logo, theme, navigation, audience and publishers (`sites.home.designate`, `update`, `navigation.set`, `audience.set`, `publishers.set`). Done
2. The Site moved into a team Drive of the organization (W15), managed there and in Admin › Files. Done, through Drive's capabilities
3. The entry: the shell's header and navigation around the release's frame, the theme passed through the bridge, items hidden from those who cannot open them. Done: `#/company`, `/company`, the launcher
4. Landing after sign-in, on by default, and its switch. Done: `sites.home.landing`

Proves: SAT-13, in `apps/api/src/company-home.test.ts` and `tests/company-home.spec.ts`.

## G8: A Site's languages

Needs: G3, G6, S2. Requirements: GLB-053, GLB-042, GLB-044, GLB-057.

1. The contracts: `SiteLanguages`, a language's direction from its tag, the visitor's language in `SiteInfo`, `BoundFormat` (`contracts/index.ts`). Done.
2. The server: languages checked and kept with the draft's version (`server/drafts.ts`), the visitor's language negotiated within the Site's and kept in the frame's ticket, a page found in its language's folder and marked with `lang` and `dir` (`server/languages.ts`, `server/origin.ts`); bound dates read by the workbook's date system, with its settings as `format` (`server/bindings.ts`); the bridge shows typed values in the page's language. Done.
3. The page: Settings › Languages, and the visitor's choice above the frame. Done, not compared with Google Sites, which has no languages for a Site.

| Id | Scenario | Held by |
| --- | --- | --- |
| GAT-29 | A multilingual site views, edits and exports bound sheet data: the author's and visitors' languages independent, data types and ranges right, static resources never bypass permissions | `apps/api/src/sites-languages.test.ts` on both databases, `server/languages.test.ts`; `tests/sites-languages.spec.ts`, written and not run |

Left: dates written into a sheet as date cells (the office module's `office.range.append` takes no number format yet, so a form's date is kept as its ISO text); translation of a Site's own texts by the workspace; G10's support matrix line for Sites.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## BP38 — Sites Business Plus parity (ORG-BP-004)

- [x] Organization `sites.publicPublishing` policy, per-site `publicAccess`, `customDomain`, `searchIndexing`, `analyticsId`, `announcementBanner`, `unpublishedAt`, and privacy-safe `site_page_views` counters (migration 577).
- [x] Anonymous public publishing on separate sandboxed Sites origin (`/p/*`, `/public/s/*`, `/workspace-api/sites/public-frame`, `#/public-sites/*` via `PublicSite.tsx`), `noindex` robots header control, `sites.release.unpublish`, `sites.analytics.get`, and Sites Editor Share/Publish/Settings UI parity (`ORG-BP-AT-04`).
